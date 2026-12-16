// electron/next-server.ts
//
// THE EMBEDDED NEXT SERVER — design §2, running INSIDE the Electron main
// process (design §1: everything privileged lives in main).
//
// WHY A CUSTOM SERVER AND NOT `output: 'standalone'` (design §2.1)
// The two are mutually exclusive, and standalone's generated `server.js` calls
// `process.chdir(__dirname)` — you can never set a working directory inside an
// asar archive, so standalone-inside-asar is impossible by construction. Only
// the custom server exposes the `httpServer` option we need for port readback.
//
// WHY WE DO NOT REUSE `shell/server.mjs`
// The shell is a git submodule and we want ZERO diff against it, but that is the
// smaller reason. The bigger one is that `shell/server.mjs` is a CLI server, and
// two of its behaviours are actively wrong for a desktop app:
//
//   * it starts a SECOND "share server" bound to 0.0.0.0 (LAN review sharing).
//     Binding a non-loopback interface is a direct violation of design §5.3, and
//     it would be bound by the time any of our hardening ran.
//   * its auth gate is OPT-IN and exempts every loopback peer by design, i.e.
//     precisely the "other local processes" case that design §5.4 says the
//     session token exists to cover.
//
// It also `process.exit()`s on its single-instance check and installs signal
// handlers that would fight Electron's own lifecycle. So we host Next ourselves
// with the design's own pattern, and reuse the shell as the Next APP DIR plus a
// short, explicit list of imports from its BUILT server bundle:
//
//   * its WebSocket route dispatcher (step 3). Not reusing it is what silently
//     killed chat — Next's own upgrade handler does not know `/ws/*`.
//   * the scheduled-task manager and the Telegram chat listener (step 4). Not
//     reusing THEM is what silently killed both features in every Electron
//     launch: `server.mjs` was the only caller, so timers were never rebuilt and
//     the bot never started listening. See `startBackgroundServices`.
//
// Picking imports off `server.mjs` one at a time is not an accident of style —
// each one is a post-boot side effect that lives in a CLI entry file and has no
// other home, and the pattern to follow when a third appears is the one below.
// The shell's tree is still not modified in any way.
//
// PACKAGING NOTE (what this needs when it ships inside an asar)
// This module is dev-correct today and packaging-ready in every respect but one,
// which is called out explicitly rather than left to be discovered:
//
//   * `dir` is ABSOLUTE, from `app.getAppPath()` — design §2.2. `next({dir})`
//     defaults to `process.cwd()`, which in a packaged macOS app is typically
//     `/`. Never rely on cwd here.
//   * `next` is resolved out of the SHELL's node_modules via `createRequire`,
//     not the parent's — the shell is its own npm workspace tree and pins its
//     own Next. Inside asar this still works: asar is transparent to `require`.
//   * WRITABLE CACHES are the open item. A production Next server writes ISR,
//     fetch and image caches at runtime and the install location is read-only.
//     The doc-verified fix is a `cacheHandler` (plus `cacheHandlers` for
//     `'use cache'` and `images.customCacheHandler`) in next.config — i.e. a
//     SHELL-SIDE config change, which is exactly the submodule diff this task
//     is meant to avoid. Until the shell is trimmed in F1-03 (where its config
//     is rewritten anyway) we point the env vars we can at userData and accept
//     that this is best-effort: design §2.3 records that
//     `NEXT_PRIVATE_CACHE_DIR` circulates in community answers but could NOT be
//     confirmed in Next's source, so it is set as defence in depth and NOT
//     relied upon. See `applyWritableCacheEnv` below.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  createGuard,
  DEVICE_PAIR_PATH,
  PAIR_QUERY_PARAM,
  TAILSCALE_LOGIN_HEADER,
  type Guard,
  type GuardVerdict,
  type RemoteGuardConfig,
  type StoredDevice,
} from './hardening.js';
import type { TelegramChatControl } from './telegram-power.js';

// ---------------------------------------------------------------------------
// Minimal structural types for the Next entry point.
// ---------------------------------------------------------------------------
//
// `next` is required at runtime out of the SHELL's tree, so there is no import
// the parent's TypeScript can resolve and nothing to `import type`. Declaring
// the two-method surface we actually use keeps the file strict-clean without
// adding a parent-side dependency on Next purely for types.

type NextRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
type NextUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void> | void;

/**
 * The shell's own WebSocket route dispatcher (`shell/dist/wsServer.mjs`).
 * Returns true if it claimed the upgrade, false if the path is not one of its
 * routes and Next should get it instead.
 */
type ShellUpgradeDispatcher = (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;

/** `broadcastToGlobalState` out of the same `dist/wsServer.mjs` module. */
type ShellGlobalStateBroadcast = (payload: Record<string, unknown>) => void;

/** The shape of a fired scheduled task, narrowed to what the broadcast needs. */
type FiredScheduledTask = {
  id: string;
  cwd?: string;
  tabId?: string;
  sessionId?: string;
};

/** The bits of `dist/scheduledTasks.mjs`'s singleton this file drives. */
type ShellScheduledTaskManager = {
  setOnTaskFired(cb: (task: FiredScheduledTask) => void): void;
  init(): Promise<void>;
};

/** Per-service outcome of the post-boot wiring. Reported, never thrown. */
export type BackgroundServiceStatus = 'started' | 'failed';

export type BackgroundServices = {
  /** Scheduled tasks: timers rebuilt from disk and the WS broadcast attached. */
  scheduledTasks: BackgroundServiceStatus;
  /** Telegram two-way chat: the always-on getUpdates loop (no-op when off). */
  telegramChat: BackgroundServiceStatus;
  /** The boot catch-up (`dist/bootReconcile.mjs`): memory pages migration,
   *  Aside back-fill, semantic search resume, org pages, lost jobs. */
  bootReconcile: BackgroundServiceStatus;
  /**
   * The listener's control surface, off the SAME module instance the loop runs
   * in. Handed out rather than re-imported by whoever needs it: there must be
   * exactly one bridge in this process (two getUpdates loops on one bot token is
   * a 409 that breaks both), so the single specifier imported below is the only
   * one, and `electron/telegram-power.ts` receives these instead of resolving
   * the bundle a second time.
   *
   * Absent when the bundle failed to load or predates these exports — every
   * consumer treats that as "no power management", never as an error.
   */
  telegramControl?: TelegramChatControl;
};

type NextApp = {
  prepare(): Promise<void>;
  close?(): Promise<void>;
  getRequestHandler(): NextRequestHandler;
  getUpgradeHandler(): NextUpgradeHandler;
};

type NextFactory = (opts: {
  dev: boolean;
  dir: string;
  hostname?: string;
  port?: number;
  httpServer?: Server;
  customServer?: boolean;
}) => NextApp;

export type EmbeddedServer = {
  /** The port read back off the BOUND handle — never guessed, never probed. */
  readonly port: number;
  /** `http://127.0.0.1:<port>` — no token attached. */
  readonly origin: string;
  /** The bound address, asserted to be loopback. */
  readonly address: string;
  readonly guard: Guard;
  /** Outcome of the post-boot background wiring — see `startBackgroundServices`. */
  readonly services: BackgroundServices;
  /** browser-access R1/R3: `http://127.0.0.1:<port>/?pair=<fresh code>`. Main
   *  process only — there is no HTTP route that reaches this. */
  browserPairUrl(): string;
  /** browser-access R8: revoke every browser token and sever the WebSockets
   *  they opened. Returns how many tokens were live. */
  revokeBrowserAccess(): number;
  // -- remote access (remote-access R5, R8, R14, R15) ------------------------
  /** Open or close the Tailscale path. Closing severs every remote socket. */
  setRemote(config: RemoteGuardConfig | undefined): void;
  /** Cut one paired device off: its token and its open WebSockets. */
  revokeDevice(id: string): boolean;
  /** Cut every paired device off. Returns how many there were. */
  revokeAllDevices(): number;
  /** Idempotent. Resolves once the listener is closed and Next has shut down. */
  close(): Promise<void>;
};

export type StartOptions = {
  /** Absolute path to the shell (the Next app dir). */
  shellDir: string;
  /** Per-launch session token — see hardening.ts. */
  token: string;
  /** Writable directory for runtime caches (Electron's `userData`). */
  userDataDir: string;
  dev?: boolean;
  log?: (msg: string) => void;
  /** browser-access R17: pair codes spent or refused, and revokes — for the
   *  activity log. Never carries a code or a token. */
  onBrowserAccess?: (event: BrowserAccessEvent) => void;
  /** remote-access R31: pairing, revokes and refusals — reasons only. */
  onRemoteAccess?: (event: RemoteAccessEvent) => void;
  /** remote-access R10/R11: persist the device table (hashes only). */
  onDevicesChanged?: (devices: StoredDevice[]) => void;
  /** A paired device made a request — for the last-machine whois (R11).
   *  `forwardedFor` is serve's X-Forwarded-For, untouched. */
  onDeviceSeen?: (deviceId: string, forwardedFor: string | undefined) => void;
};

export type RemoteAccessEvent =
  | { op: 'device_paired'; deviceId: string }
  | { op: 'device_pair_refused'; reason: 'unknown' | 'expired' | 'bad-name' }
  | { op: 'device_revoked'; deviceId: string }
  | { op: 'devices_revoked'; count: number }
  | { op: 'remote_refused'; reason: string };

export type BrowserAccessEvent =
  | { op: 'pair_used' }
  | { op: 'pair_refused'; reason: 'unknown' | 'expired' }
  | { op: 'revoked'; count: number };

// ---------------------------------------------------------------------------
// Writable caches (design §2.3) — best-effort, deliberately not load-bearing.
// ---------------------------------------------------------------------------

function applyWritableCacheEnv(userDataDir: string): string {
  const cacheDir = join(userDataDir, 'next-cache');
  mkdirSync(cacheDir, { recursive: true });
  // Unconfirmed in Next's source (design §2.3) — set, but never depended on.
  process.env.NEXT_PRIVATE_CACHE_DIR ??= cacheDir;
  return cacheDir;
}

// ---------------------------------------------------------------------------
// Background services the SHELL's CLI server starts, and this one must too
// ---------------------------------------------------------------------------
//
// THE HOLE THIS CLOSES. `shell/server.mjs` does two things after `app.prepare()`
// that nothing else in the system does:
//
//   1. `scheduledTaskManager.init()` — rebuilds the timers for every saved
//      scheduled task and attaches the `task-fired` WS broadcast.
//   2. `startTelegramChat()` — starts the always-on Telegram getUpdates loop
//      (telegram-chat §5), which is what makes the bot answer `/help` on a cold
//      app rather than only after someone re-saves Telegram settings.
//
// The Electron app does NOT run `server.mjs` (see the file header for why), so
// both were dead in `electron:dev` AND in the packaged artifact. The symptom for
// Telegram was exact and reproducible: fresh app, message the bot, silence —
// because `telegram.set` calling `ensureListener` was the only path that ever
// woke the loop. Scheduled tasks had the SAME hole and no symptom anyone had
// looked for yet: a task saved yesterday simply never fired today.
//
// WHY IT IS SAFE TO IMPORT THESE HERE — ONE STORE, NOT TWO.
// `dist/{wsServer,scheduledTasks,telegramChat}.mjs` come out of ONE tsup build
// with `splitting: true`, so they share their chunks: the store, the scheduled
// singleton and the Telegram bridge state resolve to a single instance across
// the three specifiers. That is the whole reason we import the BUILT entries
// rather than re-resolving the TypeScript sources — a second bundling would
// hand this process a second store and a second getUpdates loop, and two loops
// on one bot token is the 409 trap the spec calls out. Those singletons are
// additionally globalThis-pinned, which is what keeps THIS realm and the Next
// bundle's realm agreeing (same argument as the WS dispatcher above).
//
// WHY A FAILURE IS NOT FATAL, unlike the WS dispatcher.
// A missing dispatcher kills chat, the app's reason to exist, so it throws. A
// missing scheduler or Telegram bundle costs a background convenience. Refusing
// to boot over it would turn "your bot is quiet" into "your app will not open",
// which is strictly worse. So each is tried independently, failures are logged
// with the specifier that failed, and boot continues.

async function startBackgroundServices(opts: {
  shellDir: string;
  broadcast: ShellGlobalStateBroadcast | undefined;
  log: (msg: string) => void;
}): Promise<BackgroundServices> {
  const { shellDir, broadcast, log } = opts;
  const services: BackgroundServices = { scheduledTasks: 'failed', telegramChat: 'failed', bootReconcile: 'failed' };

  // -- scheduled tasks -------------------------------------------------------
  try {
    const url = pathToFileURL(join(shellDir, 'dist', 'scheduledTasks.mjs')).href;
    const mod = (await import(url)) as { scheduledTaskManager?: ShellScheduledTaskManager };
    const manager = mod.scheduledTaskManager;
    if (!manager || typeof manager.init !== 'function') {
      throw new Error(`${url} exports no usable \`scheduledTaskManager\``);
    }
    // Attach the broadcast BEFORE init(): init() rebuilds timers and an
    // already-due task can fire immediately, and a fire with no callback is a
    // task that ran while every open window was told nothing.
    if (broadcast) {
      manager.setOnTaskFired((task) => {
        broadcast({
          type: 'task-fired',
          taskId: task.id,
          cwd: task.cwd,
          tabId: task.tabId,
          sessionId: task.sessionId,
        });
      });
    } else {
      log('[services] scheduled tasks: no global-state broadcast — firing silently');
    }
    await manager.init();
    services.scheduledTasks = 'started';
    log('[services] scheduled tasks initialised');
  } catch (err) {
    log(`[services] scheduled tasks failed to start: ${String(err)} — continuing`);
  }

  // -- Telegram two-way chat -------------------------------------------------
  try {
    const url = pathToFileURL(join(shellDir, 'dist', 'telegramChat.mjs')).href;
    const mod = (await import(url)) as { startTelegramChat?: () => void } & TelegramChatControl;
    if (typeof mod.startTelegramChat !== 'function') {
      throw new Error(`${url} exports no \`startTelegramChat\``);
    }
    // Never throws by contract, and is a no-op when Telegram is off or
    // unconfigured — it logs which of the two it was.
    mod.startTelegramChat();
    // The wake/observe pair, off THIS module instance — see the field comment on
    // `telegramControl`. Picked apart rather than passed whole so an older shell
    // build missing one of them degrades to "that half is unavailable" instead
    // of to a partially-wired power handle.
    services.telegramControl = {
      ...(typeof mod.wakeTelegramChat === 'function'
        ? { wakeTelegramChat: mod.wakeTelegramChat }
        : {}),
      ...(typeof mod.observeTelegramChat === 'function'
        ? { observeTelegramChat: mod.observeTelegramChat }
        : {}),
    };
    services.telegramChat = 'started';
  } catch (err) {
    log(`[services] telegram chat failed to start: ${String(err)} — continuing`);
  }

  // -- boot reconcile (memory pages, Aside back-fill, semantic search, …) -----
  // `server.mjs` has always run this at start; this embedded server never did,
  // so in the desktop app the memory-pages migration, the Aside back-fill,
  // resuming semantic search, the org memory pages and settling jobs a crash
  // left "running" silently never happened (found 2026-12-04: a real DB with
  // no page memberships at all). Same bundle family as the two above, so it
  // shares their store. Never throws by contract; a failure here costs those
  // catch-up steps, not the app.
  try {
    const url = pathToFileURL(join(shellDir, 'dist', 'bootReconcile.mjs')).href;
    const mod = (await import(url)) as { runBootReconcile?: () => void };
    if (typeof mod.runBootReconcile !== 'function') {
      throw new Error(`${url} exports no \`runBootReconcile\``);
    }
    mod.runBootReconcile();
    services.bootReconcile = 'started';
  } catch (err) {
    log(`[services] boot reconcile failed: ${String(err)} — continuing`);
  }

  return services;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// browser-access R6. Static, no script, no external assets — it is served to a
// caller that failed authentication, so it must reveal nothing and load nothing.
const PAIR_DENIED_PAGE = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>naby</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222;line-height:1.6}</style>
</head><body>
<h1>연결 링크를 쓸 수 없습니다</h1>
<p>이미 쓴 링크이거나 1분이 지났습니다. 나비 앱의 '브라우저에서 열기'로 다시 열어 주세요.</p>
<p lang="en">This link was already used or has expired. Open it again with "Open in Browser" in the naby app.</p>
</body></html>
`;

// remote-access R8/R9. The naming form a remote device sees after opening the
// pairing link. Static, no script: the code rides a hidden field to the POST,
// which spends it. `escapeHtml` because the code is echoed back.
function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

type PairFormError = 'name' | 'code';

/**
 * Two shapes of one form. Opened from the QR link, the code rides a hidden field
 * and only the name is asked. Opened on an unpaired device (R8a), the user types
 * the short code shown on an already-paired device or in the office app.
 */
function devicePairForm(opts: { code?: string; error?: PairFormError }): string {
  const typed = opts.code === undefined;
  const err =
    opts.error === 'name'
      ? '<p style="color:#b00020">이름을 적어 주세요. (Enter a device name.)</p>'
      : opts.error === 'code'
        ? '<p style="color:#b00020">코드가 맞지 않거나 만료됐습니다. 새 코드를 만들어 다시 입력해 주세요. (Wrong or expired code.)</p>'
        : '';
  const intro = typed
    ? `<h1>이 기기는 연결돼 있지 않습니다</h1>
<p>이미 연결된 폰이나 사무실 PC의 나비에서 설정 → 원격 접속 → '기기 연결'을 누르면 8자리 코드가 나옵니다. 그 코드를 아래에 입력하세요.</p>
<p lang="en">This device is not paired. On a paired phone or the office PC, open Settings → Remote access → Pair a device and type the 8-character code here.</p>`
    : `<h1>이 기기를 나비에 연결합니다</h1>
<p>나중에 기기 목록에서 알아볼 수 있게 이름을 적어 주세요.</p>`;
  const codeField = typed
    ? `<label for="code">연결 코드 (Pairing code)</label>
<input id="code" name="code" maxlength="12" required autofocus autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" style="font-family:ui-monospace,monospace;letter-spacing:.1em">`
    : `<input type="hidden" name="code" value="${escapeHtml(opts.code ?? '')}">`;
  return `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>naby</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:12vh auto;padding:0 1.5rem;color:#222;line-height:1.6}
input{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin:.5rem 0 1rem;border:1px solid #bbb;border-radius:6px}
button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#0053db;color:#fff}</style>
</head><body>
${intro}
${err}
<form method="post" action="${DEVICE_PAIR_PATH}">
${typed ? '<input type="hidden" name="typed" value="1">' : ''}
${codeField}
<label for="name">기기 이름 (Device name)</label>
<input id="name" name="name" maxlength="60" required${typed ? '' : ' autofocus'} placeholder="예: 집 PC, 내 폰">
<button type="submit">연결</button>
</form>
</body></html>
`;
}

const DEVICE_PAIR_DENIED_PAGE = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>naby</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222;line-height:1.6}</style>
</head><body>
<h1>연결 링크를 쓸 수 없습니다</h1>
<p>이미 쓴 링크이거나 5분이 지났습니다. 사무실 PC의 나비 앱에서 설정 → 원격 접속 → '기기 연결'로 새 QR을 만들어 주세요.</p>
<p lang="en">This link was already used or has expired. Create a new one in the naby app on the office PC: Settings → Remote access → Pair a device.</p>
</body></html>
`;

const REMOTE_DENIED_PAGE = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><title>naby</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222;line-height:1.6}</style>
</head><body>
<h1>나비에 들어올 수 없습니다</h1>
<p>사무실 PC의 원격 접속이 꺼져 있거나, 이 기기가 사무실 PC와 다른 Tailscale 계정으로 로그인돼 있습니다. 같은 계정으로 로그인했는지 확인해 주세요.</p>
<p lang="en">Remote access is off on the office PC, or this device is signed in to a different Tailscale account. Sign in with the same account.</p>
</body></html>
`;

/** Read a small urlencoded body. Anything over `limit` bytes is refused. */
function readSmallForm(req: IncomingMessage, limit = 4096): Promise<URLSearchParams | undefined> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', () => resolve(undefined));
  });
}

/** The trusted principal header (src/runtime/remote-access.ts PRINCIPAL_HEADER).
 *  Overwritten on every request that passes, so a caller can never supply it. */
const PRINCIPAL_HEADER = 'x-naby-principal';
/** Which paired device (src/runtime/remote-access.ts DEVICE_HEADER). */
const DEVICE_HEADER = 'x-naby-device';

function stampPrincipal(req: IncomingMessage, verdict: GuardVerdict): void {
  delete req.headers[PRINCIPAL_HEADER];
  delete req.headers[DEVICE_HEADER];
  if (verdict.ok) req.headers[PRINCIPAL_HEADER] = verdict.principal;
  if (verdict.ok && verdict.principal === 'remote' && verdict.deviceId) req.headers[DEVICE_HEADER] = verdict.deviceId;
}

export async function startEmbeddedNextServer(opts: StartOptions): Promise<EmbeddedServer> {
  const { shellDir, token, userDataDir, dev = false } = opts;
  const log = opts.log ?? (() => {});
  const audit = (event: BrowserAccessEvent): void => {
    try {
      opts.onBrowserAccess?.(event);
    } catch {
      // auditing must never fail a request
    }
  };

  const auditRemote = (event: RemoteAccessEvent): void => {
    try {
      opts.onRemoteAccess?.(event);
    } catch {
      // auditing must never fail a request
    }
  };
  // R31 refusals, at most one line per reason per minute: a misbehaving client
  // on the tailnet must not be able to fill the activity log.
  const lastRefusalAt = new Map<string, number>();
  const auditRefusal = (reason: string): void => {
    const at = Date.now();
    if (at - (lastRefusalAt.get(reason) ?? 0) < 60_000) return;
    lastRefusalAt.set(reason, at);
    auditRemote({ op: 'remote_refused', reason });
  };
  const isRemoteRequest = (req: IncomingMessage): boolean =>
    req.headers[TAILSCALE_LOGIN_HEADER] !== undefined ||
    (guard?.remoteConfig()?.hosts.includes(String(req.headers.host)) ?? false);

  applyWritableCacheEnv(userDataDir);

  // The shell reads these to locate its own root and data dir. Setting them
  // here rather than patching the shell is what keeps the submodule diff at
  // zero — `server.mjs` sets exactly the same variables when run as a CLI.
  process.env.COCKPIT_ROOT ??= shellDir;
  process.env.COCKPIT_HOME ??= join(userDataDir, 'cockpit');
  mkdirSync(process.env.COCKPIT_HOME, { recursive: true });

  // ---- 1. Bind FIRST, then read the port off the handle (design §2.2) -----
  //
  // `listen(0)` asks the kernel for a free port and the bound handle then tells
  // us which one it got — no TOCTOU window between "find a free port" and "bind
  // it". This ordering is not a style preference: Next has NO production
  // port-collision fallback. Its EADDRINUSE retry is gated on dev mode; in
  // production it logs and exits. So the port must be one the kernel already
  // handed us, not one we hoped was free.
  //
  // The literal `127.0.0.1` (design §5.3) — never `0.0.0.0`, and never the name
  // `localhost`, which would drag in a resolver and can map to ::1 on some
  // hosts. 127.0.0.0/8 is unconditionally a secure context.

  let handle: NextRequestHandler | undefined;
  let upgrade: NextUpgradeHandler | undefined;
  let dispatchShellUpgrade: ShellUpgradeDispatcher | undefined;
  let guard: Guard | undefined;

  // A 403 says nothing about WHY. The reason is logged locally for debugging;
  // returning it would hand an attacker a probe oracle for the token.
  const deny = (res: ServerResponse, reason: string): void => {
    log(`[hardening] 403 ${reason}`);
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden\n');
  };

  // browser-access R6: a spent, expired or unknown pair code gets a page that
  // says what to do next. It is the same page for all three — WHICH one is
  // logged locally only, like every other deny reason.
  const denyPair = (res: ServerResponse): void => {
    const reason = guard?.lastPairFailure() ?? 'unknown';
    log(`[hardening] 403 bad-pair (${reason})`);
    audit({ op: 'pair_refused', reason });
    res.writeHead(403, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end(PAIR_DENIED_PAGE);
  };

  // WebSockets opened with a BROWSER token, so R8's revoke can cut them. The
  // window's own sockets are never in here.
  const browserSockets = new Set<Duplex>();
  // remote-access R15: sockets per paired device, so one revoke cuts just them.
  const remoteSockets = new Map<string, Set<Duplex>>();
  const severDevice = (id: string): void => {
    for (const socket of remoteSockets.get(id) ?? []) socket.destroy();
    remoteSockets.delete(id);
  };
  const severAllRemote = (): void => {
    for (const id of [...remoteSockets.keys()]) severDevice(id);
  };

  const denyRemote = (res: ServerResponse, reason: string): void => {
    log(`[hardening] 403 remote ${reason}`);
    auditRefusal(reason);
    // R8a: an owner's device with no (or a dead) device token gets the typed
    // code form, so pairing needs nothing from the office PC's screen. Every
    // other refusal (another login, remote off) gets the plain page.
    if (reason === 'missing-token' || reason === 'bad-token') {
      res.writeHead(403, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'same-origin', // the form POST needs a real Origin
        'x-frame-options': 'DENY',
      });
      res.end(devicePairForm({}));
      return;
    }
    res.writeHead(403, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end(reason === 'bad-device-pair' ? DEVICE_PAIR_DENIED_PAGE : REMOTE_DENIED_PAGE);
  };

  const htmlNoStore = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
  // The naming form posts back to us, and the guard REQUIRES a real Origin on
  // that POST. Under `no-referrer` the Fetch spec serialises the Origin of a
  // non-GET request as "null", so Safari's submit arrived as `Origin: null` and
  // was refused as bad-origin. `same-origin` keeps the real Origin on our own
  // POST and still sends nothing to any other site.
  const formNoStore = { ...htmlNoStore, 'referrer-policy': 'same-origin' };

  // R9: the form POST spends the code, sets the device cookie and lands on `/`.
  const completePairing = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const form = await readSmallForm(req);
    const code = form?.get('code') ?? '';
    const typed = form?.get('typed') === '1';
    const result = guard!.completeDevicePair(code, form?.get('name') ?? '');
    if (!result.ok) {
      if (result.reason === 'bad-name') {
        res.writeHead(400, formNoStore);
        // A typed code is not echoed back into the page; the user retypes it.
        res.end(devicePairForm(typed ? { error: 'name' } : { code, error: 'name' }));
        return;
      }
      log(`[hardening] device pair refused (${result.reason})`);
      auditRemote({ op: 'device_pair_refused', reason: result.reason });
      if (typed) {
        res.writeHead(403, formNoStore);
        res.end(devicePairForm({ error: 'code' }));
        return;
      }
      res.writeHead(403, htmlNoStore);
      res.end(DEVICE_PAIR_DENIED_PAGE);
      return;
    }
    log(`[hardening] device paired (${result.device.id})`);
    auditRemote({ op: 'device_paired', deviceId: result.device.id });
    res.writeHead(303, {
      location: '/',
      'set-cookie': result.setCookie,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    res.end();
  };

  // EVERY request passes through here before it can reach Next. The guard is
  // the outermost layer by construction: `handle` is not even reachable from
  // any other listener, so there is no route that can be added later that
  // bypasses it.
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!guard || !handle) {
      // Bound but not prepared yet. Cannot happen for the window (we only load
      // the URL after prepare resolves), but a local port scanner can hit this
      // window, and 503 is the honest answer.
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('503 Not Ready\n');
      return;
    }
    const verdict = guard.checkRequest(req);
    if (!verdict.ok) {
      if (verdict.reason === 'bad-pair') denyPair(res);
      else if (isRemoteRequest(req)) denyRemote(res, verdict.reason);
      else deny(res, verdict.reason);
      return;
    }
    stampPrincipal(req, verdict);
    if (verdict.principal === 'pairing') {
      if (verdict.pairSubmit) {
        void completePairing(req, res);
        return;
      }
      res.writeHead(200, formNoStore);
      res.end(devicePairForm({ code: verdict.pairForm?.code ?? '' }));
      return;
    }
    if (verdict.principal === 'remote' && verdict.deviceId) {
      try {
        const xff = req.headers['x-forwarded-for'];
        opts.onDeviceSeen?.(verdict.deviceId, typeof xff === 'string' ? xff : undefined);
      } catch {
        // observation only
      }
    }
    if (verdict.setCookie) res.setHeader('set-cookie', verdict.setCookie);
    if (verdict.redirect !== undefined) {
      // A redirect that SETS a browser cookie is a code just spent; one that
      // does not is a stale link opened by a browser already paired.
      if (verdict.principal === 'browser' && verdict.setCookie) audit({ op: 'pair_used' });
      res.writeHead(302, {
        location: verdict.redirect,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }
    void handle(req, res);
  });

  // WebSocket upgrades get the STRICTER policy (Origin mandatory). This is the
  // exact surface CVE-2025-52882 exploited: handshakes are not CORS-preflighted,
  // so if the server does not refuse them nothing else will.
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!guard || !upgrade || !dispatchShellUpgrade) {
      socket.destroy();
      return;
    }
    // THE GUARD STILL RUNS FIRST, AND UNCHANGED. Routing below only decides
    // WHICH handler serves an upgrade that has already been authorised; it can
    // never let one through that the guard refused.
    const verdict = guard.checkUpgrade(req);
    if (!verdict.ok) {
      log(`[hardening] 403 upgrade ${verdict.reason}`);
      if (isRemoteRequest(req)) auditRefusal(verdict.reason);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    stampPrincipal(req, verdict);
    if (verdict.principal === 'browser') {
      browserSockets.add(socket);
      socket.once('close', () => browserSockets.delete(socket));
    }
    if (verdict.principal === 'remote' && verdict.deviceId) {
      const id = verdict.deviceId;
      const set = remoteSockets.get(id) ?? new Set<Duplex>();
      set.add(socket);
      remoteSockets.set(id, set);
      socket.once('close', () => remoteSockets.get(id)?.delete(socket));
    }
    // The shell's WS routes (`/ws/session-stream`, `/ws/global-state`) get first
    // refusal, then Next. `shell/server.mjs` does exactly this, and omitting it
    // here is what broke chat: Next's upgrade handler does not know these paths,
    // and rather than refusing an unknown one it leaves the socket OPEN AND
    // UNANSWERED. The client therefore saw no `open`, no `close` and no error —
    // just silence until useChatStream's 15s watchdog gave up with
    // "An error occurred, please retry". Nothing was logged on either side,
    // which is precisely why this presented as a mystery rather than a 403.
    if (dispatchShellUpgrade(req, socket, head)) return;
    void upgrade(req, socket, head);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error(`embedded server bound to an unexpected address: ${String(addr)}`);
  }
  const { port, address } = addr;

  // Fail loudly rather than serving the LAN. If this ever trips, control §5.3
  // has been broken and no amount of Host/Origin/token checking makes that
  // acceptable.
  if (address !== '127.0.0.1') {
    server.close();
    throw new Error(`refusing to serve: bound to ${address}, expected 127.0.0.1`);
  }

  guard = createGuard({ token, port, onDevicesChanged: opts.onDevicesChanged });

  // ---- 2. Next, against the now-bound handle ------------------------------
  //
  // `httpServer` is what lets Next attach to the socket we already own instead
  // of opening its own. `customServer: true` keeps it out of the `next start`
  // code path (which would default the bind to 0.0.0.0).
  const shellRequire = createRequire(pathToFileURL(join(shellDir, 'package.json')).href);
  const nextModule = shellRequire('next') as NextFactory | { default: NextFactory };
  const nextFactory: NextFactory =
    typeof nextModule === 'function' ? nextModule : nextModule.default;

  const app = nextFactory({
    dev,
    dir: shellDir, // ABSOLUTE — design §2.2; cwd is `/` in a packaged mac app
    hostname: '127.0.0.1',
    port,
    httpServer: server,
    customServer: true,
  });

  await app.prepare();
  // The build this server is serving, pushed to every screen (global-state
  // `buildId`). A remote tab left open across an app update sees it change and
  // reloads instead of sitting on a white page asking for chunks that are gone.
  publishBuildId(join(shellDir, dev ? '.next' : '.next-prod', 'BUILD_ID'));

  handle = app.getRequestHandler();
  upgrade = app.getUpgradeHandler();

  // ---- 3. The shell's WebSocket routes ------------------------------------
  //
  // Loaded from the shell's BUILT server bundle, the same specifier
  // `shell/server.mjs` uses in production. It is a real ESM file on disk, so it
  // is imported (not `shellRequire`d) via a file URL — which also works inside
  // an asar, and `shell/dist/**` is in electron-builder's file list.
  //
  // TWO MODULE REALMS ARE FINE HERE, BY DESIGN. This copy of the WS server is
  // not the same module instance as the one inside `.next/server` that
  // `/api/chat` runs in. Both the run registry (`sessionRunHub`) and the socket
  // set (`globalStateClients`) are pinned to `globalThis` for exactly this
  // reason, and their comments name this topology explicitly. So the writer
  // (the API route) and the reader (this dispatcher) still meet in one registry.
  //
  // A FAILURE HERE IS FATAL, deliberately. Without this dispatcher chat is dead
  // but every other surface — sidebar, projects, engine toggle, sign-in status —
  // keeps working, so the app looks healthy while its main feature silently
  // times out. That is the bug this block fixes; it must not be able to
  // reintroduce itself quietly as a fallback.
  const wsServerUrl = pathToFileURL(join(shellDir, 'dist', 'wsServer.mjs')).href;
  const wsServerModule = (await import(wsServerUrl)) as {
    handleUpgrade?: ShellUpgradeDispatcher;
    broadcastToGlobalState?: ShellGlobalStateBroadcast;
  };
  if (typeof wsServerModule.handleUpgrade !== 'function') {
    throw new Error(
      `shell WS dispatcher missing: ${wsServerUrl} exports no \`handleUpgrade\` — ` +
        'chat cannot stream. Did `npm run build:shell` (which runs `build:server`) run?',
    );
  }
  dispatchShellUpgrade = wsServerModule.handleUpgrade;

  // ---- 4. The background services `shell/server.mjs` starts ----------------
  //
  // Deliberately AFTER the dispatcher is installed: a scheduled task that is
  // already due fires during init(), and its `task-fired` broadcast is only
  // worth anything once upgrades can be served. The broadcast comes out of the
  // wsServer module we JUST imported, so the writer here and the socket set the
  // dispatcher serves are the same object — no second realm of our own making.
  const services = await startBackgroundServices({
    shellDir,
    broadcast: wsServerModule.broadcastToGlobalState,
    log,
  });

  log(`[server] ready on http://127.0.0.1:${port} (loopback only, token required)`);

  let closed = false;
  return {
    port,
    address,
    origin: `http://127.0.0.1:${port}`,
    guard,
    services,
    browserPairUrl(): string {
      const code = guard!.mintPairCode();
      return `http://127.0.0.1:${port}/?${PAIR_QUERY_PARAM}=${encodeURIComponent(code)}`;
    },
    revokeBrowserAccess(): number {
      const revoked = guard!.revokeBrowserTokens();
      for (const socket of browserSockets) socket.destroy();
      browserSockets.clear();
      log(`[hardening] browser access revoked (${revoked} token(s))`);
      audit({ op: 'revoked', count: revoked });
      return revoked;
    },
    setRemote(config: RemoteGuardConfig | undefined): void {
      guard!.setRemote(config);
      if (!config) severAllRemote();
    },
    revokeDevice(id: string): boolean {
      const existed = guard!.revokeDevice(id);
      severDevice(id);
      if (existed) {
        log(`[hardening] device revoked (${id})`);
        auditRemote({ op: 'device_revoked', deviceId: id });
      }
      return existed;
    },
    revokeAllDevices(): number {
      const n = guard!.revokeAllDevices();
      severAllRemote();
      log(`[hardening] all devices revoked (${n})`);
      auditRemote({ op: 'devices_revoked', count: n });
      return n;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;

      // Every step is raced against a short deadline, and this is the point
      // rather than defensiveness: `close()` is awaited on the quit path, so any
      // step that never settles makes the app unquittable. Cmd+Q was doing
      // exactly that. Teardown here is best-effort by design — the SQLite handle
      // is closed separately, and WAL makes an abrupt socket close survivable —
      // so a stalled step is logged and stepped over, never waited on forever.
      const step = async (name: string, work: () => Promise<void>): Promise<void> => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 1_500);
        });
        try {
          const result = await Promise.race([work().then(() => 'done' as const), timeout]);
          if (result === 'timeout') log(`[server] close: ${name} did not settle — continuing`);
        } catch (err) {
          log(`[server] close: ${name} failed: ${String(err)} — continuing`);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };

      // Destroy sockets first. Keep-alive connections from the renderer, and
      // upgraded WebSockets the shell's dispatcher owns, would otherwise hold
      // `server.close()` open indefinitely — the shell exposes no way to close
      // its WS server, so severing the sockets is the only lever we have.
      server.closeAllConnections?.();

      await step('http listener', () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
      );
      await step('next', async () => {
        await app.close?.();
      });
    },
  };
}

/** Read the Next build id and put it where the global-state handler reads it. */
function publishBuildId(file: string): void {
  try {
    const id = readFileSync(file, 'utf8').trim();
    if (id) (globalThis as { __nabyBuildId?: string }).__nabyBuildId = id;
  } catch {
    /* no build id: screens simply never see one change */
  }
}
