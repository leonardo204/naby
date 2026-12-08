// electron/spike-entry.ts
//
// SPIKE-04's payload — the code that runs INSIDE the Electron main process.
//
// It is a thin harness over the REAL boot path (`boot()` / `createMainWindow()`
// from boot.ts), not a re-implementation of it. That distinction is the whole
// point: a spike that stands up its own server would prove that the spike's
// server works. Every probe below runs against the same objects `main.ts`
// constructs, in the same process, in the same order.
//
// It emits one NDJSON line per observation on stdout, prefixed so the driver
// (`src/spikes/spike-04-electron.ts`) can pick them out of Electron's own
// chatter, and then quits. Nothing here decides PASS/FAIL — the driver does, so
// that a silently-missing probe is a FAIL rather than an absent assertion.
//
// Headless: hardware acceleration is disabled and the window is never shown, so
// this runs unattended. No human ever has to look at a window for it to pass.

import { app } from 'electron';
import { request as httpRequest } from 'node:http';
import { existsSync, readFileSync, statSync, writeSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { connect, getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { boot, createMainWindow } from './boot.js';
import {
  DEVICE_COOKIE,
  DEVICE_PAIR_PATH,
  DEVICE_PAIR_QUERY_PARAM,
  TAILSCALE_LOGIN_HEADER,
  TOKEN_COOKIE,
  TOKEN_HEADER,
} from './hardening.js';
import type { Store } from '../dist/naby-runtime.mjs';

const MARK = '##SPIKE04##';

function emit(event: string, data: Record<string, unknown>): void {
  // writeSync, not process.stdout.write. On a pipe, the async write's callback
  // fires when libuv ACCEPTS the buffer, not when the OS has it — so a flush
  // guard built on that callback returns before the data has actually left the
  // process, and the following app.exit() discards it. That lost the final
  // observation roughly one run in five and made assertion (f) look flaky when
  // teardown was in fact clean. writeSync goes to the fd and does not return
  // until the kernel has taken the bytes.
  writeSync(1, `${MARK}${JSON.stringify({ event, ...data })}\n`);
}

// Electron's GPU process is pure overhead here and is the usual reason a
// headless/CI run hangs or spews. Must be called before `ready`.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');

// ---------------------------------------------------------------------------
// DO NOT LET ELECTRON QUIT THE MOMENT THE WINDOW GOES AWAY.
// ---------------------------------------------------------------------------
//
// This is the fourth load-dependent race in this spike's teardown, and it is
// the one that made assertion (f) report `storeClosed=undefined` — the whole
// `shutdown` observation missing, exit code 0, no timeout — on roughly two runs
// in three on a busy machine.
//
// Assertion (f) is ABOUT teardown, so it necessarily runs AFTER `win.destroy()`:
// race `shutdown()` (up to 10s), then probe the store, then probe the port (up
// to 2s). But `win.destroy()` closes the last window, and Electron's DEFAULT
// `window-all-closed` behaviour is `app.quit()` — so the process was racing its
// own observation and usually winning. Nothing was actually broken about the
// teardown; the evidence for it was being killed mid-flight.
//
// Registering ANY listener for the event replaces that default (Electron quits
// on window-all-closed only when the event has no listeners), so this no-op is
// the whole fix. The spike still exits deterministically via the explicit
// `app.exit(0)` at the end of `run()` — and a genuine HANG remains detectable,
// because the driver's own timeout is what catches it.
//
// The comment in spike-f104-entry.ts warning that suppressing this quit makes
// `server.close()` never resolve is STALE: `next-server.ts` now calls
// `server.closeAllConnections()` before `close()`, so the listener no longer
// depends on the quit sequence to reap the renderer's keep-alive sockets.
app.on('window-all-closed', () => {
  /* deliberately empty — see above */
});

// ---------------------------------------------------------------------------
// Probe helper — a raw HTTP request with fully controlled headers.
// ---------------------------------------------------------------------------
//
// `fetch` cannot do this: it forbids setting `Host` and rewrites `Origin`. The
// hardening rules are ABOUT those two headers, so the probe has to speak the
// wire protocol directly. `setHeader`-level control is exactly what an attacker
// on another local process has, which is the threat model being tested.

type ProbeResult = {
  status: number | null;
  error?: string;
  location?: string;
  setCookie?: string[];
  referrerPolicy?: string;
  /** The page offers the typed-code form (remote-access R8a). */
  typedForm?: boolean;
};

function probe(
  port: number,
  headers: Record<string, string>,
  path = '/',
  method = 'GET',
  body?: string,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers, setHost: false },
      (res) => {
        // Drain, or the socket lingers and the process will not exit cleanly —
        // which assertion (f) would then catch as a hang.
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          if (text.length < 20_000) text += c;
        });
        res.on('end', () =>
          resolve({
            typedForm: text.includes('name="typed"'),
            status: res.statusCode ?? null,
            location: res.headers.location,
            setCookie: res.headers['set-cookie'],
            referrerPolicy: res.headers['referrer-policy'] as string | undefined,
          }),
        );
      },
    );
    req.on('error', (err) => resolve({ status: null, error: err.message }));
    req.setTimeout(10_000, () => {
      req.destroy(new Error('probe timeout'));
    });
    req.end(body);
  });
}

/** Open a WebSocket handshake and report whether it upgraded and later closed. */
function openWs(
  port: number,
  headers: Record<string, string>,
): Promise<{ opened: boolean; closed: () => boolean }> {
  return new Promise((resolve) => {
    let closed = false;
    const r = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/ws/global-state',
      setHost: false,
      headers: {
        ...headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('naby-spike-r-key').toString('base64'),
      },
    });
    r.on('upgrade', (_res, socket) => {
      socket.on('close', () => {
        closed = true;
      });
      resolve({ opened: true, closed: () => closed });
    });
    r.on('response', (res) => {
      res.resume();
      resolve({ opened: false, closed: () => closed });
    });
    r.on('error', () => resolve({ opened: false, closed: () => closed }));
    r.setTimeout(5_000, () => {
      r.destroy();
      resolve({ opened: false, closed: () => closed });
    });
    r.end();
  });
}

/** First non-internal IPv4 address, i.e. how the rest of the LAN sees us. */
function lanAddress(): string | null {
  for (const iface of Object.values(networkInterfaces())) {
    for (const alias of iface ?? []) {
      if (alias.family === 'IPv4' && !alias.internal) return alias.address;
    }
  }
  return null;
}

/** Resolves to the connection outcome; a REFUSAL is the passing result. */
function tryConnect(host: string, port: number, timeoutMs = 4000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (r: ProbeResult): void => {
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () => done({ status: null, error: 'ETIMEDOUT' }));
    socket.on('connect', () => done({ status: 200 }));
    socket.on('error', (err: NodeJS.ErrnoException) =>
      done({ status: null, error: err.code ?? err.message }),
    );
  });
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function run(): Promise<void> {
  await app.whenReady();

  const bootResult = await boot({ log: () => {} });
  const { server, token } = bootResult;

  // -- (a) the server booted, and the port came off the BOUND HANDLE --------
  // `address` and `port` are both read from `server.address()` in
  // next-server.ts. Reporting them together is what lets the driver check that
  // the port is a kernel-assigned ephemeral one and not a hardcoded guess.
  emit('server', {
    port: server.port,
    address: server.address,
    origin: server.origin,
  });

  // -- (i) the background services `shell/server.mjs` starts ---------------
  // Scheduled-task timers and the always-on Telegram listener were wired ONLY
  // in the CLI server, so neither ran in Electron. This reports what the
  // embedded boot path actually managed to start, from inside the real main
  // process — the source assertions in spike:boot-services can only prove the
  // call is written, not that it survives packaging and runs.
  emit('services', { ...server.services });

  // -- (c) hardening ------------------------------------------------------
  // Run BEFORE the window loads, so the probes cannot be confused with the
  // window's own (legitimate) traffic.
  const goodHost = `127.0.0.1:${server.port}`;
  const goodOrigin = `http://127.0.0.1:${server.port}`;

  emit('harden', {
    case: 'foreign-host',
    expect: 403,
    ...(await probe(server.port, {
      // A DNS-rebinding request arrives on loopback but still carries the
      // attacker's hostname. This is the exact shape control §5.1 stops.
      host: 'evil.example.com',
      [TOKEN_HEADER]: token,
    })),
  });

  emit('harden', {
    case: 'foreign-origin',
    expect: 403,
    ...(await probe(server.port, {
      host: goodHost,
      origin: 'http://evil.example.com',
      [TOKEN_HEADER]: token,
    })),
  });

  emit('harden', {
    case: 'no-token',
    expect: 403,
    ...(await probe(server.port, { host: goodHost, origin: goodOrigin })),
  });

  emit('harden', {
    case: 'bad-token',
    expect: 403,
    ...(await probe(server.port, {
      host: goodHost,
      origin: goodOrigin,
      [TOKEN_HEADER]: 'f'.repeat(token.length),
    })),
  });

  emit('harden', {
    case: 'all-correct',
    expect: 200,
    ...(await probe(server.port, {
      host: goodHost,
      origin: goodOrigin,
      [TOKEN_HEADER]: token,
    })),
  });

  // -- (c) the ONE unauthenticated path, and its edges ---------------------
  //
  // A browser fetches `<link rel="manifest">` with credentials omitted, so the
  // session cookie is not attached and every launch logged a 403 for
  // /manifest.webmanifest. The manifest is a name and an icon list, so the token
  // is waived for it — and the next three probes are the reason that is a
  // narrow exemption rather than a hole: a lookalike path, a write method, and
  // a rebound Host all still get 403.
  emit('harden', {
    case: 'manifest-no-token',
    expect: 200,
    ...(await probe(
      server.port,
      { host: goodHost, origin: goodOrigin },
      '/manifest.webmanifest',
    )),
  });

  emit('harden', {
    case: 'manifest-lookalike-no-token',
    expect: 403,
    ...(await probe(
      server.port,
      { host: goodHost, origin: goodOrigin },
      // Prefix-matching would let this through; the exemption matches the whole
      // pathname, so it is refused before Next ever sees it.
      '/manifest.webmanifest.evil',
    )),
  });

  emit('harden', {
    case: 'manifest-post-no-token',
    expect: 403,
    ...(await probe(
      server.port,
      { host: goodHost, origin: goodOrigin },
      '/manifest.webmanifest',
      'POST',
    )),
  });

  emit('harden', {
    case: 'manifest-foreign-host',
    expect: 403,
    ...(await probe(
      server.port,
      // Host is checked BEFORE the exemption, so a DNS-rebound page cannot even
      // read the manifest.
      { host: 'evil.example.com', origin: goodOrigin },
      '/manifest.webmanifest',
    )),
  });

  // -- (c) browser pairing (browser-access BA-1) ---------------------------
  //
  // The same machine's browser gets in through a one-time code minted in THIS
  // process (`server.browserPairUrl()`), never through the window token. The
  // pure rules are covered by spike:browser-pair; these probes prove the wiring:
  // the 302 that drops the code, the cookie that follows, the single use, and
  // that revoke both 403s the cookie and severs a browser WebSocket.
  {
    const url = new URL(server.browserPairUrl());
    const path = url.pathname + url.search;

    const first = await probe(server.port, { host: goodHost }, path);
    const cookieLine = (first.setCookie ?? []).find((c) => c.startsWith(`${TOKEN_COOKIE}=`));
    const browserCookie = cookieLine?.split(';')[0];
    emit('harden', {
      case: 'pair-redirect',
      expect: 302,
      ...first,
      setCookie: undefined,
      locationHasCode: first.location?.includes('pair=') ?? null,
      cookieDiffersFromWindow: browserCookie ? !browserCookie.includes(token) : null,
    });
    emit('harden', {
      case: 'pair-reuse',
      expect: 403,
      ...(await probe(server.port, { host: goodHost }, path)),
      setCookie: undefined,
    });
    emit('harden', {
      case: 'pair-cookie',
      expect: 200,
      ...(browserCookie
        ? await probe(server.port, { host: goodHost, cookie: browserCookie })
        : { status: null, error: 'no browser cookie was set' }),
      setCookie: undefined,
    });

    // A browser WebSocket, then revoke: the socket must close and the cookie
    // must stop working.
    let wsClosed = false;
    let wsOpened = false;
    if (browserCookie) {
      await new Promise<void>((resolve) => {
        const r = httpRequest({
          host: '127.0.0.1',
          port: server.port,
          path: '/ws/global-state',
          setHost: false,
          headers: {
            host: goodHost,
            origin: goodOrigin,
            cookie: browserCookie,
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': Buffer.from('naby-spike04-key').toString('base64'),
          },
        });
        r.on('upgrade', (_res, socket) => {
          wsOpened = true;
          socket.on('close', () => {
            wsClosed = true;
          });
          resolve();
        });
        r.on('response', (res) => {
          res.resume();
          resolve();
        });
        r.on('error', () => resolve());
        r.setTimeout(5_000, () => {
          r.destroy();
          resolve();
        });
        r.end();
      });
    }
    const revoked = server.revokeBrowserAccess();
    await new Promise((r) => setTimeout(r, 300));
    emit('harden', {
      case: 'pair-revoke',
      expect: 403,
      revoked,
      wsOpened,
      wsClosed,
      ...(browserCookie
        ? await probe(server.port, { host: goodHost, cookie: browserCookie })
        : { status: null, error: 'no browser cookie was set' }),
      setCookie: undefined,
    });

    // browser-access R17: the same events, in the activity log, with no code or
    // token value anywhere in the line. Written asynchronously through the
    // runtime bundle, so give it a moment.
    await new Promise((r) => setTimeout(r, 500));
    const rt = (await bootResult.loadRuntime()) as unknown as { activityLogFile(): string | undefined };
    const file = rt.activityLogFile();
    const lines = file && existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"browser_access"'))
      : [];
    const ops = lines.map((l) => {
      try {
        return (JSON.parse(l) as { op?: string }).op ?? '?';
      } catch {
        return '?';
      }
    });
    const code = url.searchParams.get('pair') ?? '';
    emit('browser-audit', {
      ops,
      leaksSecret: lines.some((l) => (code && l.includes(code)) || l.includes(token)),
    });
  }

  // -- (c2) remote devices (remote-access RA-2) ---------------------------
  //
  // No tailnet here: the remote path is opened by hand with a fake Tailscale
  // host and owner, and the identity header is typed in — exactly what serve
  // would add. The pure rules are spike:remote-access; these prove the wiring:
  // the naming form, the POST that sets the device cookie, R12 (no identity →
  // no entry, cookie or not), and R15 (revoke 403s and severs the socket).
  {
    const tsHost = 'office.spike.ts.net:8443';
    const tsOrigin = `https://${tsHost}`;
    const owner = 'owner@spike.test';
    server.setRemote({ hosts: [tsHost], origins: [tsOrigin], ownerLogin: owner });
    const id = { host: tsHost, [TAILSCALE_LOGIN_HEADER]: owner };
    const { code } = server.guard.mintDevicePairCode();

    emit('harden', {
      case: 'remote-form',
      expect: 200,
      ...(await probe(server.port, id, `/?${DEVICE_PAIR_QUERY_PARAM}=${encodeURIComponent(code)}`)),
      setCookie: undefined,
    });
    emit('harden', {
      case: 'remote-other-login',
      expect: 403,
      ...(await probe(server.port, { ...id, [TAILSCALE_LOGIN_HEADER]: 'intruder@spike.test' }, `/?${DEVICE_PAIR_QUERY_PARAM}=${encodeURIComponent(code)}`)),
      setCookie: undefined,
    });
    const body = new URLSearchParams({ code, name: 'spike phone' }).toString();
    const post = await probe(
      server.port,
      { ...id, origin: tsOrigin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) },
      DEVICE_PAIR_PATH,
      'POST',
      body,
    );
    const deviceCookie = (post.setCookie ?? []).find((c) => c.startsWith(`${DEVICE_COOKIE}=`))?.split(';')[0];
    emit('harden', { case: 'remote-pair-post', expect: 303, ...post, setCookie: undefined, hasDeviceCookie: Boolean(deviceCookie) });
    // R8a: an owner's unpaired device gets the typed-code form, and the short
    // code typed into it pairs — nothing read off the office screen.
    const unpaired = await probe(server.port, id);
    emit('harden', { case: 'remote-typed-form', expect: 403, ...unpaired, setCookie: undefined });
    const offer = server.guard.mintDevicePairCode();
    const typedBody = new URLSearchParams({ typed: '1', code: offer.shortCode.toLowerCase(), name: 'spike home PC' }).toString();
    const typedPost = await probe(
      server.port,
      { ...id, origin: tsOrigin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(typedBody)) },
      DEVICE_PAIR_PATH,
      'POST',
      typedBody,
    );
    const typedCookie = (typedPost.setCookie ?? []).find((c) => c.startsWith(`${DEVICE_COOKIE}=`))?.split(';')[0];
    emit('harden', { case: 'remote-typed-post', expect: 303, ...typedPost, setCookie: undefined, hasDeviceCookie: Boolean(typedCookie) });
    for (const d of server.guard.listDevices()) if (d.name === 'spike home PC') server.revokeDevice(d.id);
    emit('harden', {
      case: 'remote-device-ok',
      expect: 200,
      ...(deviceCookie ? await probe(server.port, { ...id, cookie: deviceCookie }) : { status: null, error: 'no device cookie' }),
      setCookie: undefined,
    });
    emit('harden', {
      case: 'remote-device-no-identity',
      expect: 403,
      ...(deviceCookie ? await probe(server.port, { host: goodHost, cookie: deviceCookie }) : { status: null, error: 'no device cookie' }),
      setCookie: undefined,
    });
    const ws = deviceCookie
      ? await openWs(server.port, { ...id, origin: tsOrigin, cookie: deviceCookie })
      : { opened: false, closed: () => false };
    const deviceId = server.guard.listDevices()[0]?.id ?? '';
    const revoked = server.revokeDevice(deviceId);
    await new Promise((r) => setTimeout(r, 300));
    emit('harden', {
      case: 'remote-revoke',
      expect: 403,
      revoked,
      wsOpened: ws.opened,
      wsClosed: ws.closed(),
      ...(deviceCookie ? await probe(server.port, { ...id, cookie: deviceCookie }) : { status: null, error: 'no device cookie' }),
      setCookie: undefined,
    });
    server.setRemote(undefined);
    emit('harden', {
      case: 'remote-off',
      expect: 403,
      ...(await probe(server.port, id)),
      setCookie: undefined,
    });

    await new Promise((r) => setTimeout(r, 500));
    const rt = (await bootResult.loadRuntime()) as unknown as { activityLogFile(): string | undefined };
    const file = rt.activityLogFile();
    const lines = file && existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('"remote_access"'))
      : [];
    const ops = lines.map((l) => {
      try {
        return (JSON.parse(l) as { op?: string }).op ?? '?';
      } catch {
        return '?';
      }
    });
    const tokenValue = deviceCookie?.split('=')[1] ?? '';
    emit('remote-audit', {
      ops,
      leaksSecret: lines.some((l) => l.includes(code) || (tokenValue && l.includes(tokenValue)) || l.includes(token)),
    });
  }

  // -- (h) outbound connect timeout ---------------------------------------
  //
  // Read from INSIDE the real Electron main process, after boot() — so this is
  // the runtime half of the Happy Eyeballs fix (the source half is
  // src/spikes/spike-net-timeout.ts). 250ms, the Node default, is the value
  // that made Telegram sends fail intermittently on a network whose IPv4
  // handshake straddles it while IPv6 is unreachable.
  emit('net', {
    attemptTimeoutMs:
      typeof getDefaultAutoSelectFamilyAttemptTimeout === 'function'
        ? getDefaultAutoSelectFamilyAttemptTimeout()
        : null,
  });

  // -- (d) loopback only ---------------------------------------------------
  // The definitive test is a connection attempt from the machine's own LAN
  // address: if the listener were on 0.0.0.0 this would connect. A refusal
  // (ECONNREFUSED) is the pass. `boundAddress` is reported alongside so the
  // driver can still assert something meaningful on a host with no LAN
  // interface at all.
  const lan = lanAddress();
  emit('loopback', {
    boundAddress: server.address,
    lanAddress: lan,
    ...(lan ? await tryConnect(lan, server.port) : { status: null, error: 'no-lan-interface' }),
  });

  // -- (e) node:sqlite in the Electron main process ------------------------
  // The open question sqlite-store.ts flags in writing: `node:sqlite` is built
  // into Node 24, but Electron ships its own Node build and could compile out
  // or lag a built-in. This is the check that closes it.
  let sqlite: Record<string, unknown>;
  // Hoisted so assertion (f) can prove the SAME handle is unusable after
  // shutdown, rather than reporting a hardcoded `true`.
  let openedStore: Store | undefined;
  try {
    const store = await bootResult.openStore();
    openedStore = store;
    const ref = store.createSession('spike-04', 'SPIKE-04 session');
    store.appendMessage(ref.sessionId, { role: 'user', content: 'spike-04 round trip' });
    store.setMemory(ref.sessionId, 'spike', '04');
    const messages = store.getMessages(ref.sessionId);
    const dbPath = process.env.NABY_DB_PATH ?? '';
    sqlite = {
      ok: true,
      sessionId: ref.sessionId,
      messageCount: messages.length,
      dbPath,
      dbExists: existsSync(dbPath),
      dbBytes: existsSync(dbPath) ? statSync(dbPath).size : 0,
      userDataDir: bootResult.userDataDir,
      underUserData: dbPath.startsWith(bootResult.userDataDir),
    };
  } catch (err) {
    sqlite = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  emit('sqlite', sqlite);

  // -- (b) the window loads ------------------------------------------------
  const win = createMainWindow(bootResult, { show: false });

  let mainFrameFailure: { code: number; description: string } | null = null;
  win.webContents.on('did-fail-load', (_e, code, description, _url, isMainFrame) => {
    if (isMainFrame) mainFrameFailure = { code, description };
  });

  // `did-navigate` carries the main frame's HTTP status. `did-finish-load` alone
  // is not enough: it also fires for a 500 error page, which is a load but not a
  // success.
  let httpStatus: number | null = null;
  win.webContents.on('did-navigate', (_e, _url, code) => {
    httpStatus = code;
  });

  // Listeners are attached BEFORE the navigation starts, or a fast load could
  // finish before anything is listening and the spike would report a false
  // negative.
  const loaded = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 90_000);
    win.webContents.once('did-finish-load', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

  // The token rides this first navigation; the guard converts it to an HttpOnly
  // cookie, so every subresource the page then requests authenticates itself.
  // That is the real assertion here — a page that loads but whose assets 403
  // would be a broken app, and it would show up as a failed load.
  await win.loadURL(bootResult.windowUrl('/'));

  const finished = await loaded;

  emit('window', {
    finished,
    httpStatus,
    mainFrameFailure,
    url: win.webContents.getURL().split('?')[0],
  });

  // -- (g) the renderer can actually talk to the server --------------------
  //
  // `did-finish-load` is necessary but NOT sufficient: a page whose every
  // subresource and API call got a 403 still finishes loading. Control §5.4 is
  // only really proven if the page's OWN traffic authenticates, so both carriers
  // are exercised from inside the sandboxed renderer:
  //
  //   * plain `fetch` → relies on the HttpOnly cookie the guard set during the
  //     first navigation. This is the path Next's own RSC/asset traffic uses.
  //   * `window.naby.fetch` → the preload bridge attaching the token header
  //     explicitly. This also proves contextBridge exposed what it should.
  //
  // And it confirms the renderer did NOT get anything it shouldn't: `require`
  // and `process` must both be absent under contextIsolation + sandbox.
  const bridge = (await win.webContents.executeJavaScript(
    `(async () => {
       const naby = window.naby;
       const out = {
         bridgePresent: !!naby,
         tokenLength: naby && typeof naby.sessionToken === 'string' ? naby.sessionToken.length : 0,
         nodeLeaked: typeof window.require !== 'undefined' || typeof window.process !== 'undefined',
         cookieFetchStatus: null,
         bridgeFetchStatus: null,
         error: null,
       };
       try {
         out.cookieFetchStatus = (await fetch('/api/health', { credentials: 'same-origin' })).status;
         out.bridgeFetchStatus = (await naby.fetch('/api/health')).status;
       } catch (e) { out.error = String(e && e.message ? e.message : e); }
       return out;
     })()`,
  )) as Record<string, unknown>;
  emit('bridge', bridge);

  // -- (f) clean teardown --------------------------------------------------
  win.destroy();

  // Observe the teardown rather than asserting it: shutdown() closes the store
  // and the server, so prove each one independently instead of reporting a
  // hardcoded `true`. A store that is genuinely closed rejects further use.
  //
  // shutdown() is RACED against a timeout rather than simply awaited. It was
  // observed not to resolve on roughly one run in five — and because the emit
  // below sits after it, the whole observation went missing and the driver saw
  // `undefined`, i.e. a flaky-looking FAIL with no evidence. An assertion must
  // either pass or fail with evidence; it must never vanish. If shutdown does
  // stall, the independent checks below still run and `shutdownStalled` says so,
  // which turns a mystery into a finding.
  const shutdownStalled = await Promise.race([
    bootResult.shutdown().then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 10_000)),
  ]);

  let storeClosed: boolean;
  if (!openedStore) {
    storeClosed = false; // (e) failed to open one — nothing was proven here.
  } else {
    try {
      // Any query against a closed DatabaseSync throws. If this SUCCEEDS the
      // store is still open and the assertion must fail.
      openedStore.listSessions();
      storeClosed = false;
    } catch {
      storeClosed = true;
    }
  }

  // The listener is gone only if the port genuinely refuses a connection.
  const serverClosed = await new Promise<boolean>((resolve) => {
    const sock = connect({ host: '127.0.0.1', port: bootResult.server.port });
    const done = (closed: boolean) => {
      sock.destroy();
      resolve(closed);
    };
    sock.once('connect', () => done(false)); // still accepting → NOT closed
    sock.once('error', () => done(true)); // ECONNREFUSED → closed
    sock.setTimeout(2000, () => done(false));
  });

  emit('shutdown', { storeClosed, serverClosed, shutdownStalled });

  // stdout is a pipe here, so writes are asynchronous. `app.exit()` terminates
  // without flushing, which silently drops this last event and made assertion
  // (f) report `undefined` even on a clean teardown. Wait for the flush, then
  // exit.
  //
  // The guard must wait on a WRITE CALLBACK, not on the return value of
  // `write('')`. `write()` returns false only when the internal buffer exceeds
  // highWaterMark (64 KiB for a pipe); the `emit('shutdown', …)` line above is
  // ~60 bytes, so it sits queued-but-under-watermark and `write('')` returns
  // TRUE — we resolved immediately and exited before the kernel took the data,
  // losing the event. That made assertion (f) report `storeClosed=undefined`
  // intermittently (~1 run in 3) even though teardown was clean. The callback
  // form fires only once the write has actually been handed off, which is the
  // condition we actually need. Same fix as shell/bin/cock.mjs's flushAndExit.
  //
  // `app.exit(0)` rather than `app.quit()`: quit runs the `before-quit` handler,
  // which belongs to main.ts and is not loaded here. Teardown has already been
  // done explicitly above, so exiting directly is both correct and the thing
  // that makes a HANG (assertion f) detectable rather than masked by a forced
  // kill in the driver.
  // No flush guard needed: emit() is writeSync to fd 1, so every observation
  // is already in the kernel before we get here.
  app.exit(0);
}

run().catch((err: unknown) => {
  emit('fatal', { error: err instanceof Error ? `${err.message}\n${err.stack}` : String(err) });
  app.exit(1);
});
