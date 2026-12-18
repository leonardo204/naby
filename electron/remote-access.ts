// electron/remote-access.ts
//
// REMOTE ACCESS, THE ELECTRON HALF (specs/remote-access.md RA-1…RA-4, RA-7).
//
// The office PC is naby's home: the data, the projects and the provider logins
// stay on it. Home PCs, laptops and phones open its screen through Tailscale.
// This controller owns the moving parts the main process alone can hold:
//
//   * the user's switch, persisted in app.db settings (`remoteAccess.enabled`);
//   * the `tailscale serve` entry on 8443, re-pointed at this launch's port at
//     boot, on wake, and whenever the switch turns on (R1–R7, R17), and retried
//     on its own until it holds, then checked every 5 min (R17a,
//     remote-access-watch.ts);
//   * the guard's remote config — opened only once Tailscale is healthy, the
//     owner login is known and serve points here (R5, R12);
//   * the device table, hashes only, persisted (R10, R11);
//   * one reason on the shared power blocker (R16);
//   * the readouts the settings screen shows (R18–R20, R30).
//
// NEVER THROWS INTO BOOT. Every Tailscale problem becomes a `problem` on the
// status the user sees; the app opens regardless.

import { app, powerMonitor } from 'electron';
import QRCode from 'qrcode';
import { DEVICE_PAIR_QUERY_PARAM, type StoredDevice } from './hardening.js';
import type { EmbeddedServer } from './next-server.js';
import { createRemoteWatch, type WatchTimers } from './remote-access-watch.js';
import { onMachineWake, type PowerBlocker } from './telegram-power.js';
import {
  execCli,
  findTailscale,
  NABY_SERVE_HTTPS_PORT,
  parsePmsetBatt,
  parsePmsetSleepDisabled,
  parseServeStatus,
  parseTailscaleStatus,
  parseWhoisNode,
  remoteEndpoint,
  serveOffArgs,
  serveOnArgs,
  servePointsAt,
  tailnetPeerAddress,
  type CliRunner,
  type TailscaleSelf,
} from './tailscale.js';

export const REMOTE_ENABLED_KEY = 'remoteAccess.enabled';
export const REMOTE_DEVICES_KEY = 'remoteAccess.devices';

/** Shapes from src/runtime/remote-access.ts, restated structurally so this file
 *  does not import the runtime bundle's types at build time. */
export type RemoteDeviceView = {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number;
  lastNode?: string;
  expiresAt: number;
};

export type RemoteAccessProblem =
  | 'not-installed'
  | 'not-running'
  | 'logged-out'
  | 'no-magicdns'
  | 'no-https'
  | 'funnel-on'
  | 'serve-failed';

/** A live pairing: the QR link and its typed short form (R8, R8a). */
export type RemotePairOffer = { url: string; shortCode: string; expiresAt: number; qrSvg: string };

export type RemoteAccessStatus = {
  enabled: boolean;
  state: 'off' | 'on' | 'error';
  problem?: RemoteAccessProblem;
  tailscale: {
    installed: boolean;
    running: boolean;
    loginName?: string;
    dnsName?: string;
    magicDns?: boolean;
    httpsCerts?: boolean;
    keyExpiry?: string | null;
  };
  url?: string;
  serve: { httpsPort: number; localPort: number; pointsAtCurrentPort: boolean };
  power: {
    platform: string;
    blockerHeld: boolean;
    onBattery: boolean;
    isLaptop: boolean;
    sleepDisabled?: boolean;
  };
  openAtLogin: boolean;
  devices: RemoteDeviceView[];
};

/** The activity-log entries this controller writes (R31). */
export type RemoteAuditEvent =
  | { op: 'enabled' }
  | { op: 'disabled' }
  | { op: 'serve_set'; localPort: number; reason?: string }
  | { op: 'serve_removed' }
  | { op: 'serve_failed'; problem: RemoteAccessProblem; reason?: string }
  | { op: 'serve_recovered'; reason: string }
  | { op: 'pair_issued'; byDevice?: string };

export type SettingsStore = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
};

export type RemoteAccessDeps = {
  server: EmbeddedServer;
  openStore: () => Promise<SettingsStore>;
  blocker: PowerBlocker;
  log: (msg: string) => void;
  audit: (event: RemoteAuditEvent) => void;
  /** The device-table writer the server was started with. */
  devices: DevicePersistence;
  /** Test seams. */
  run?: CliRunner;
  platform?: NodeJS.Platform;
  findCli?: () => string | undefined;
  timers?: WatchTimers;
};

export type RemoteAccessController = {
  status(): Promise<RemoteAccessStatus>;
  setEnabled(on: boolean): Promise<RemoteAccessStatus>;
  /** R8: a fresh 5-minute pairing URL and its QR (SVG). Window only. */
  /** `by`: the paired device that asked (R8a), absent for the office app. */
  pairDevice(by?: { deviceId: string }): Promise<RemotePairOffer>;
  cancelPair(): void;
  listDevices(): RemoteDeviceView[];
  revokeDevice(id: string): boolean;
  revokeAllDevices(): number;
  setOpenAtLogin(on: boolean): boolean;
  /** Persist anything pending, detach wake listeners. Leaves serve as is: the
   *  entry outlives the app on purpose (R6: Tailscale answers a connection
   *  error while naby is down, which is the honest answer). */
  dispose(): Promise<void>;
};

/** How long a probe of Tailscale is reused — the settings screen polls. */
const PROBE_CACHE_MS = 2_000;
/** How often a device's last machine is looked up again. */
const WHOIS_INTERVAL_MS = 10 * 60_000;
/** Device-table writes are coalesced; lastSeen moves at most once a minute. */
const PERSIST_DEBOUNCE_MS = 2_000;

type Probe = {
  installed: boolean;
  self?: TailscaleSelf;
  serve?: { exists: boolean; pointsHere: boolean; funnel: boolean };
  at: number;
};

/** Minimum gap between reconciles kicked by a status read. */
const STATUS_HEAL_MS = 30_000;

export function createRemoteAccess(deps: RemoteAccessDeps): RemoteAccessController {
  const { server, blocker, log, audit } = deps;
  const run = deps.run ?? execCli;
  const platform = deps.platform ?? process.platform;
  const locate = deps.findCli ?? (() => findTailscale(platform));

  let enabled = false;
  let problem: RemoteAccessProblem | undefined;
  let probe: Probe | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let lastStatusHeal = 0;
  // A health check that finds a problem while serving tears down only when the
  // next look (10s later) agrees: one slow `tailscale status` must not sever
  // every open remote WebSocket.
  let suspect = false;
  // Set once a reconcile has failed while switched on; the next success is
  // logged as a recovery so a reboot race shows up in the activity log.
  let wasDown = false;

  const live = (): boolean => enabled && server.guard.remoteConfig() !== undefined;
  const watch = createRemoteWatch({
    state: () => ({ enabled, live: live() && !suspect, disposed }),
    tick: () => serial(() => reconcile('watch')),
    ...(deps.timers ? { timers: deps.timers } : {}),
  });

  // Serialise every Tailscale-touching step: a wake landing during a toggle
  // must not interleave two `serve` calls.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => {});
    return next;
  };

  const store = async (): Promise<SettingsStore | undefined> => {
    try {
      return await deps.openStore();
    } catch (err) {
      log(`[remote-access] store unavailable: ${String(err)}`);
      return undefined;
    }
  };

  // -- probing Tailscale -------------------------------------------------------

  async function probeTailscale(force = false): Promise<Probe> {
    if (!force && probe && Date.now() - probe.at < PROBE_CACHE_MS) return probe;
    const cli = locate();
    if (!cli) {
      probe = { installed: false, at: Date.now() };
      return probe;
    }
    const st = await run(cli, ['status', '--json'], 8_000);
    // `status` exits non-zero when logged out but still prints JSON.
    const self = parseTailscaleStatus(st.stdout);
    let serve: Probe['serve'];
    if (self?.dnsName) {
      const ss = await run(cli, ['serve', 'status', '--json'], 8_000);
      const entry = parseServeStatus(ss.stdout, self.dnsName, NABY_SERVE_HTTPS_PORT);
      serve = { exists: entry.exists, pointsHere: servePointsAt(entry, server.port), funnel: entry.funnel };
    }
    probe = { installed: true, ...(self ? { self } : {}), ...(serve ? { serve } : {}), at: Date.now() };
    return probe;
  }

  function diagnose(p: Probe): RemoteAccessProblem | undefined {
    if (!p.installed) return 'not-installed';
    if (!p.self) return 'not-running';
    if (p.self.backendState === 'NeedsLogin' || (!p.self.running && !p.self.loginName)) return 'logged-out';
    if (!p.self.running) return 'not-running';
    if (!p.self.dnsName || p.self.magicDns === false) return 'no-magicdns';
    if (!p.self.httpsCerts) return 'no-https';
    if (!p.self.loginName) return 'logged-out';
    if (p.serve?.funnel) return 'funnel-on';
    return undefined;
  }

  // -- the reconcile ------------------------------------------------------------
  //
  // Called at boot, on wake (R17), and on every switch flip. Idempotent: when
  // serve already points here it changes nothing.

  async function reconcile(reason: string): Promise<void> {
    try {
      await reconcileOnce(reason);
    } finally {
      watch.arm();
    }
  }

  async function reconcileOnce(reason: string): Promise<void> {
    if (disposed) return;
    blocker.want('remote-access', enabled); // R16: held while switched on
    if (!enabled) {
      server.setRemote(undefined);
      problem = undefined;
      suspect = false;
      wasDown = false;
      return;
    }
    let p = await probeTailscale(true);
    let found = diagnose(p);
    if (!found && p.self?.dnsName && !p.serve?.pointsHere) {
      const cli = locate()!;
      const res = await run(cli, serveOnArgs(NABY_SERVE_HTTPS_PORT, server.port));
      if (!res.ok) {
        log(
          `[remote-access] serve failed (${reason})${res.timedOut ? ' — timed out, tailnet consent for HTTPS/serve may be pending' : ''}: ${res.stderr.trim().slice(0, 300)}`,
        );
        found = 'serve-failed';
      } else {
        log(`[remote-access] serve :${NABY_SERVE_HTTPS_PORT} -> 127.0.0.1:${server.port} (${reason})`);
        audit({ op: 'serve_set', localPort: server.port, reason });
        p = await probeTailscale(true);
        found = diagnose(p) ?? (p.serve?.pointsHere ? undefined : 'serve-failed');
      }
    }
    if (found) {
      if (live() && !suspect && reason === 'watch') {
        suspect = true;
        log(`[remote-access] health check found ${found}; looking again before closing`);
        return;
      }
      suspect = false;
      wasDown = true;
      if (found !== problem) audit({ op: 'serve_failed', problem: found, reason });
      problem = found;
      server.setRemote(undefined); // never half-open
      log(`[remote-access] not serving (${reason}): ${found}`);
      return;
    }
    problem = undefined;
    suspect = false;
    if (wasDown) {
      wasDown = false;
      audit({ op: 'serve_recovered', reason });
    }
    const ep = remoteEndpoint(p.self!.dnsName!);
    const cur = server.guard.remoteConfig();
    if (cur && cur.hosts[0] === ep.host && cur.ownerLogin === p.self!.loginName) return; // unchanged: no log every 5 min
    server.setRemote({ hosts: [ep.host], origins: [ep.origin], ownerLogin: p.self!.loginName! });
    log(`[remote-access] open at ${ep.url} for ${p.self!.loginName} (${reason})`);
  }

  // -- power and login-item readouts ----------------------------------------------

  async function powerReadout(): Promise<RemoteAccessStatus['power']> {
    let onBattery = false;
    try {
      onBattery = powerMonitor.isOnBatteryPower();
    } catch {
      /* unknown */
    }
    let isLaptop = false;
    let sleepDisabled: boolean | undefined;
    if (platform === 'darwin') {
      const batt = await run('/usr/bin/pmset', ['-g', 'batt'], 3_000);
      if (batt.ok) {
        const parsed = parsePmsetBatt(batt.stdout);
        isLaptop = parsed.hasBattery;
        if (parsed.onBattery !== undefined) onBattery = parsed.onBattery;
      }
      const g = await run('/usr/bin/pmset', ['-g'], 3_000);
      if (g.ok) sleepDisabled = parsePmsetSleepDisabled(g.stdout);
    }
    return {
      platform,
      blockerHeld: blocker.held(),
      onBattery,
      isLaptop,
      ...(sleepDisabled !== undefined ? { sleepDisabled } : {}),
    };
  }

  const openAtLogin = (): boolean => {
    try {
      return app.getLoginItemSettings().openAtLogin;
    } catch {
      return false;
    }
  };

  async function status(): Promise<RemoteAccessStatus> {
    const p = await probeTailscale();
    const self = p.self;
    const ep = self?.dnsName ? remoteEndpoint(self.dnsName) : undefined;
    const isLive = live();
    // SELF-HEAL, the fast path. The watch (R17a) retries on its own with a
    // backoff of up to 2 min; while someone has the settings screen open, a
    // status read retries sooner, throttled so the screen cannot hammer
    // `tailscale serve`.
    if (enabled && !isLive && !disposed && Date.now() - lastStatusHeal >= STATUS_HEAL_MS) {
      lastStatusHeal = Date.now();
      void serial(() => reconcile('status'));
    }
    // A fresh diagnosis beats the stored one: the stored problem may predate the
    // user's fix. Only a serve failure (which the probe cannot see) falls back.
    return {
      enabled,
      state: !enabled ? 'off' : isLive ? 'on' : 'error',
      ...(enabled && !isLive ? { problem: diagnose(p) ?? problem ?? 'serve-failed' } : {}),
      tailscale: {
        installed: p.installed,
        running: self?.running ?? false,
        ...(self?.loginName ? { loginName: self.loginName } : {}),
        ...(self?.dnsName ? { dnsName: self.dnsName } : {}),
        ...(self?.magicDns !== undefined ? { magicDns: self.magicDns } : {}),
        ...(self ? { httpsCerts: self.httpsCerts ?? false } : {}),
        ...(self && self.keyExpiry !== undefined ? { keyExpiry: self.keyExpiry } : {}),
      },
      ...(ep ? { url: ep.url } : {}),
      serve: {
        httpsPort: NABY_SERVE_HTTPS_PORT,
        localPort: server.port,
        pointsAtCurrentPort: p.serve?.pointsHere ?? false,
      },
      power: await powerReadout(),
      openAtLogin: openAtLogin(),
      devices: server.guard.listDevices(),
    };
  }

  // -- boot ----------------------------------------------------------------------

  const ready = (async () => {
    const s = await store();
    try {
      enabled = s?.getSetting(REMOTE_ENABLED_KEY) === '1';
      const raw = s?.getSetting(REMOTE_DEVICES_KEY);
      const list = raw ? (JSON.parse(raw) as StoredDevice[]) : [];
      server.guard.loadDevices(Array.isArray(list) ? list : []);
    } catch (err) {
      log(`[remote-access] could not read saved state: ${String(err)}`);
    }
    if (enabled) await serial(() => reconcile('boot'));
  })().catch((err) => log(`[remote-access] boot failed: ${String(err)}`));

  // R17: on wake, check serve and Tailscale again (the port is the same, but
  // Tailscale may have restarted, logged out, or had its serve config reset).
  const detachWake = onMachineWake(
    'remote-access',
    (event) => {
      if (!enabled || disposed) return;
      void serial(() => reconcile(`wake:${event}`));
    },
    log,
  );

  return {
    async status() {
      await ready;
      return status();
    },
    async setEnabled(on) {
      await ready;
      if (on !== enabled) {
        enabled = on;
        const s = await store();
        try {
          s?.setSetting(REMOTE_ENABLED_KEY, on ? '1' : '0');
        } catch (err) {
          log(`[remote-access] could not save the switch: ${String(err)}`);
        }
        audit({ op: on ? 'enabled' : 'disabled' });
        log(`[remote-access] switched ${on ? 'on' : 'off'}`);
        if (!on) {
          // R6: remove only naby's entry, and only now.
          await serial(async () => {
            const cli = locate();
            if (cli) {
              const res = await run(cli, serveOffArgs(NABY_SERVE_HTTPS_PORT));
              log(`[remote-access] serve :${NABY_SERVE_HTTPS_PORT} off — ${res.ok ? 'done' : res.stderr.trim().slice(0, 200)}`);
              if (res.ok) audit({ op: 'serve_removed' });
            }
            server.guard.cancelDevicePairCodes();
          });
        }
      }
      await serial(() => reconcile(on ? 'enable' : 'disable'));
      return status();
    },
    async pairDevice(by) {
      await ready;
      const ep = server.guard.remoteConfig();
      const p = await probeTailscale();
      if (!enabled || !ep || !p.self?.dnsName) {
        throw new Error('remote access is not serving');
      }
      const { code, shortCode, expiresAt } = server.guard.mintDevicePairCode();
      const url = `${remoteEndpoint(p.self.dnsName).url}/?${DEVICE_PAIR_QUERY_PARAM}=${encodeURIComponent(code)}`;
      const qrSvg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
      audit(by ? { op: 'pair_issued', byDevice: by.deviceId } : { op: 'pair_issued' });
      log(`[remote-access] device pair code issued${by ? ` from device ${by.deviceId}` : ''}`);
      return { url, shortCode, expiresAt, qrSvg };
    },
    cancelPair() {
      server.guard.cancelDevicePairCodes();
    },
    listDevices: () => server.guard.listDevices(),
    revokeDevice: (id) => server.revokeDevice(id),
    revokeAllDevices: () => server.revokeAllDevices(),
    setOpenAtLogin(on) {
      try {
        app.setLoginItemSettings({ openAtLogin: on });
      } catch (err) {
        log(`[remote-access] login item failed: ${String(err)}`);
      }
      return openAtLogin();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      watch.stop();
      detachWake();
      blocker.want('remote-access', false);
      await deps.devices.flush();
    },
  };
}

// ---------------------------------------------------------------------------
// The device table on disk (R10, R11)
// ---------------------------------------------------------------------------
//
// Separate from the controller because the guard is created inside
// `startEmbeddedNextServer`, before the controller exists, and its
// `onDevicesChanged` must already have somewhere to write. Hashes only; writes
// are coalesced (lastSeen moves at most once a minute per device anyway).

export type DevicePersistence = {
  onDevicesChanged(devices: StoredDevice[]): void;
  flush(): Promise<void>;
};

export function createDevicePersistence(
  openStore: () => Promise<SettingsStore>,
  log: (msg: string) => void,
): DevicePersistence {
  let pending: StoredDevice[] | undefined;
  let timer: NodeJS.Timeout | undefined;
  const flush = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const list = pending;
    pending = undefined;
    if (!list) return;
    try {
      (await openStore()).setSetting(REMOTE_DEVICES_KEY, JSON.stringify(list));
    } catch (err) {
      log(`[remote-access] could not persist devices: ${String(err)}`);
    }
  };
  return {
    onDevicesChanged(list) {
      pending = list;
      if (!timer) timer = setTimeout(() => void flush(), PERSIST_DEBOUNCE_MS);
    },
    flush,
  };
}

/**
 * The last-machine lookup (R11), throttled per device. Separate from the
 * controller so next-server's `onDeviceSeen` can be wired before the
 * controller exists.
 */
export function createDeviceNodeTracker(opts: {
  server: () => EmbeddedServer | undefined;
  run?: CliRunner;
  findCli?: () => string | undefined;
}): (deviceId: string, forwardedFor: string | undefined) => void {
  const run = opts.run ?? execCli;
  const locate = opts.findCli ?? (() => findTailscale());
  const last = new Map<string, number>();
  return (deviceId, forwardedFor) => {
    const ip = tailnetPeerAddress(forwardedFor);
    if (!ip) return;
    const at = Date.now();
    if (at - (last.get(deviceId) ?? 0) < WHOIS_INTERVAL_MS) return;
    last.set(deviceId, at);
    const cli = locate();
    if (!cli) return;
    void run(cli, ['whois', '--json', ip], 5_000).then((res) => {
      const node = res.ok ? parseWhoisNode(res.stdout) : undefined;
      if (node) opts.server()?.guard.setDeviceNode(deviceId, node);
    });
  };
}
