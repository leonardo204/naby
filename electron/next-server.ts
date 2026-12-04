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
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { createGuard, type Guard } from './hardening.js';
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
};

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

export async function startEmbeddedNextServer(opts: StartOptions): Promise<EmbeddedServer> {
  const { shellDir, token, userDataDir, dev = false } = opts;
  const log = opts.log ?? (() => {});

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
      deny(res, verdict.reason);
      return;
    }
    if (verdict.setCookie) res.setHeader('set-cookie', verdict.setCookie);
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
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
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

  guard = createGuard({ token, port });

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
