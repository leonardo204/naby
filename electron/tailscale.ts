// electron/tailscale.ts
//
// TAILSCALE, THE DECIDABLE HALF (remote-access RA-1, R1–R7, R18c, R20).
//
// IMPORTS NOTHING FROM ELECTRON, deliberately — same device as
// `power-policy.ts`: every rule that is arithmetic over CLI output lives here
// and is asserted by `src/spikes/spike-remote-access.ts` under tsx. The one
// side effect (running the CLI) takes an injectable runner.
//
// WHAT NABY DOES WITH TAILSCALE, AND WHAT IT NEVER DOES
//
//   * `tailscale serve --bg --https=8443 http://127.0.0.1:<port>` — one entry,
//     on its own HTTPS port, so whatever the user serves on 443 is untouched
//     (R2). The naby port changes every launch (browser-access decision 1), so
//     the entry is re-pointed at boot and on wake (R3, R17); the outside URL
//     `https://<machine>.<tailnet>.ts.net:8443` never changes.
//   * `tailscale serve --https=8443 off` — only when the user switches remote
//     access off (R6), and only naby's port.
//   * Never Funnel. If 8443 is funnelled, naby refuses to start (R4).
//   * Never `tailscale up`, login, or any setting of the user's tailnet.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The HTTPS port naby's serve entry listens on (R2). */
export const NABY_SERVE_HTTPS_PORT = 8443;

/** A serve call that needs tailnet consent prints a URL and WAITS for it. Never
 *  let that hang the main process. */
export const TAILSCALE_CLI_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------------------
// Locating the CLI (R7)
// ---------------------------------------------------------------------------

/** Where to look, in order. The macOS app bundle's binary doubles as the CLI. */
export function tailscaleCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const fromPath = (name: string): string[] =>
    (env.PATH ?? env.Path ?? '')
      .split(platform === 'win32' ? ';' : ':')
      .filter(Boolean)
      .map((dir) => join(dir, name));
  if (platform === 'darwin') {
    return [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      ...fromPath('tailscale'),
    ];
  }
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    return [join(pf, 'Tailscale', 'tailscale.exe'), ...fromPath('tailscale.exe')];
  }
  return ['/usr/bin/tailscale', '/usr/local/bin/tailscale', ...fromPath('tailscale')];
}

export function findTailscale(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  return tailscaleCandidates(platform, env).find((p) => {
    try {
      return exists(p);
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// `tailscale status --json`
// ---------------------------------------------------------------------------

export type TailscaleSelf = {
  /** BackendState === 'Running'. */
  running: boolean;
  backendState?: string;
  /** `machine.tailnet.ts.net`, trailing dot removed. */
  dnsName?: string;
  /** The Self node's user LoginName — the owner for R12. */
  loginName?: string;
  magicDns?: boolean;
  /** HTTPS certificates enabled: CertDomains lists our DNS name. */
  httpsCerts?: boolean;
  /** ISO expiry; null when key expiry is disabled. */
  keyExpiry?: string | null;
};

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function stripDot(name: string): string {
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

export function parseTailscaleStatus(raw: string): TailscaleSelf | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const root = asRecord(json);
  if (!root) return undefined;
  const backendState = typeof root.BackendState === 'string' ? root.BackendState : undefined;
  const self = asRecord(root.Self);
  const dnsName =
    self && typeof self.DNSName === 'string' && self.DNSName ? stripDot(self.DNSName) : undefined;

  let loginName: string | undefined;
  const userId = self?.UserID;
  const users = asRecord(root.User);
  if (users && (typeof userId === 'number' || typeof userId === 'string')) {
    const u = asRecord(users[String(userId)]);
    if (u && typeof u.LoginName === 'string') loginName = u.LoginName;
  }

  const tailnet = asRecord(root.CurrentTailnet);
  const magicDns = typeof tailnet?.MagicDNSEnabled === 'boolean' ? tailnet.MagicDNSEnabled : undefined;

  const certDomains = Array.isArray(root.CertDomains)
    ? root.CertDomains.filter((d): d is string => typeof d === 'string').map(stripDot)
    : [];
  const httpsCerts = dnsName ? certDomains.includes(dnsName) : certDomains.length > 0;

  // KeyExpiry is omitted when expiry is disabled for the node.
  let keyExpiry: string | null | undefined;
  if (self) {
    keyExpiry =
      typeof self.KeyExpiry === 'string' && self.KeyExpiry && !self.KeyExpiry.startsWith('0001-')
        ? self.KeyExpiry
        : null;
  }

  return {
    running: backendState === 'Running',
    ...(backendState ? { backendState } : {}),
    ...(dnsName ? { dnsName } : {}),
    ...(loginName ? { loginName } : {}),
    ...(magicDns !== undefined ? { magicDns } : {}),
    httpsCerts,
    ...(keyExpiry !== undefined ? { keyExpiry } : {}),
  };
}

// ---------------------------------------------------------------------------
// `tailscale serve status --json`
// ---------------------------------------------------------------------------

export type ServeEntry = {
  /** Something is served on `<dnsName>:<httpsPort>`. */
  exists: boolean;
  /** The `/` handler's proxy target, e.g. `http://127.0.0.1:51234`. */
  proxy?: string;
  /** Funnel is on for that host:port (R4). */
  funnel: boolean;
};

export function parseServeStatus(raw: string, dnsName: string, httpsPort: number): ServeEntry {
  let json: unknown;
  try {
    json = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { exists: false, funnel: false };
  }
  const root = asRecord(json) ?? {};
  const hostPort = `${dnsName}:${httpsPort}`;
  const funnel = asRecord(root.AllowFunnel)?.[hostPort] === true;
  const web = asRecord(asRecord(root.Web)?.[hostPort]);
  const handlers = asRecord(web?.Handlers);
  const rootHandler = asRecord(handlers?.['/']);
  const proxy = typeof rootHandler?.Proxy === 'string' ? rootHandler.Proxy : undefined;
  const tcp = asRecord(asRecord(root.TCP)?.[String(httpsPort)]);
  return { exists: Boolean(web || tcp), ...(proxy ? { proxy } : {}), funnel };
}

/** Does the entry proxy to THIS launch's port? Accepts `127.0.0.1` and
 *  `localhost` spellings and a trailing slash — the CLI normalises differently
 *  across versions. */
export function servePointsAt(entry: ServeEntry, localPort: number): boolean {
  if (!entry.proxy) return false;
  const p = entry.proxy.replace(/\/+$/, '');
  return p === `http://127.0.0.1:${localPort}` || p === `http://localhost:${localPort}`;
}

export function serveOnArgs(httpsPort: number, localPort: number): string[] {
  return ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`];
}

export function serveOffArgs(httpsPort: number): string[] {
  return ['serve', `--https=${httpsPort}`, 'off'];
}

/** `https://<dnsName>:8443` and the exact Host the guard accepts. */
export function remoteEndpoint(dnsName: string, httpsPort: number = NABY_SERVE_HTTPS_PORT): {
  url: string;
  host: string;
  origin: string;
} {
  const host = `${dnsName}:${httpsPort}`;
  return { url: `https://${host}`, host, origin: `https://${host}` };
}

// ---------------------------------------------------------------------------
// `tailscale whois --json <ip>` — the machine a device came from (R11)
// ---------------------------------------------------------------------------

export function parseWhoisNode(raw: string): string | undefined {
  try {
    const root = asRecord(JSON.parse(raw));
    const node = asRecord(root?.Node);
    const name =
      (typeof node?.ComputedName === 'string' && node.ComputedName) ||
      (typeof node?.Name === 'string' && node.Name.split('.')[0]) ||
      (typeof asRecord(node?.Hostinfo)?.Hostname === 'string' && (asRecord(node?.Hostinfo)!.Hostname as string));
    return name || undefined;
  } catch {
    return undefined;
  }
}

/** First address of `X-Forwarded-For`, if it is a Tailscale CGNAT (100.64/10)
 *  or ULA (fd7a:115c:a1e0::/48) address. Anything else is not whois-able. */
export function tailnetPeerAddress(forwardedFor: string | undefined): string | undefined {
  const first = forwardedFor?.split(',')[0]?.trim();
  if (!first) return undefined;
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(first);
  if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return first;
  if (/^fd7a:115c:a1e0:/i.test(first)) return first;
  return undefined;
}

// ---------------------------------------------------------------------------
// macOS power readouts (R18, R18a, R18c) — read only, no admin rights
// ---------------------------------------------------------------------------

/** `pmset -g` → SleepDisabled. Undefined when the line is absent. */
export function parsePmsetSleepDisabled(output: string): boolean | undefined {
  const m = /^\s*SleepDisabled\s+(\d)\s*$/m.exec(output);
  return m ? m[1] === '1' : undefined;
}

/** `pmset -g batt` → on battery, and whether there is an internal battery. */
export function parsePmsetBatt(output: string): { onBattery?: boolean; hasBattery: boolean } {
  const hasBattery = /InternalBattery/i.test(output);
  const m = /drawing from '([^']+)'/.exec(output);
  return { hasBattery, ...(m ? { onBattery: /battery/i.test(m[1]!) } : {}) };
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

export type CliResult = { ok: boolean; stdout: string; stderr: string; timedOut?: boolean };
export type CliRunner = (file: string, args: string[], timeoutMs?: number) => Promise<CliResult>;

/**
 * The macOS app bundle's binary only acts as the CLI when it thinks a terminal
 * started it; launched from a Finder-started app (no TERM) it tries to open a
 * second GUI instead and prints "The Tailscale GUI failed to start". Every probe
 * then reads as "not running". TAILSCALE_BE_CLI=1 is Tailscale's own switch for
 * this; other builds ignore it.
 */
export function cliEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, TAILSCALE_BE_CLI: '1' };
}

export const execCli: CliRunner = (file, args, timeoutMs = TAILSCALE_CLI_TIMEOUT_MS) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: cliEnv() },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        resolve({
          ok: !e,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          ...(e?.killed ? { timedOut: true } : {}),
        });
      },
    );
  });
