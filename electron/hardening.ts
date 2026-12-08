// electron/hardening.ts
//
// LOCALHOST HARDENING — design §5, all four controls.
//
// A local HTTP server inside a desktop app is a proven CVE class. CVE-2025-52882
// (CVSS 8.8) was exactly this shape in Anthropic's own VS Code extension: a
// localhost WebSocket with no auth and no Origin validation, so any web page the
// user visited could read files and execute code. Vite's CVE-2025-24010 was a
// missing Host check. Electron EXEMPTS localhost from its renderer security
// warnings, so a vulnerable app's webPreferences look perfectly clean while the
// hole sits in the server — which is why this file exists as an explicit,
// testable unit rather than as a few `if`s sprinkled through the boot path.
//
// THE FOUR CONTROLS (design §5) AND WHERE EACH LIVES
//
//   1. Host  — validated here. This is the DNS-rebinding kill switch: a rebound
//      request still carries the ATTACKER's hostname in `Host`, so an exact
//      match against `127.0.0.1:<port>` refuses it even though the packet
//      arrived on loopback.
//   2. Origin — validated here, and STRICTLY on WebSocket upgrades. Handshakes
//      carry `Origin` and are NOT CORS-preflighted, so the server is the only
//      place that can refuse a cross-origin socket.
//   3. Bind 127.0.0.1 — enforced in next-server.ts (`listen(0, '127.0.0.1')`),
//      never 0.0.0.0. Note Next's own `next start` defaults to 0.0.0.0.
//   4. Per-launch random session token — minted here, required here on EVERY
//      request. This is the only control that covers OTHER LOCAL PROCESSES:
//      loopback is not an authentication boundary, and every other user-level
//      process on the machine can reach the port.
//
// THE ONE WAIVER. `GET /manifest.webmanifest` is served without a token,
// because a browser fetches the web-app manifest with credentials omitted and
// therefore cannot present one. Host and Origin still apply, the match is on the
// exact pathname, and nothing else is exempt — see the block above
// `isPublicManifestRequest` for the full argument.
//
// PORT RANDOMIZATION IS NOT A MITIGATION and is not treated as one. The Claude
// Code attack defeated it by scanning from the attacker's page. The ephemeral
// port exists to avoid a collision (design §2.2), not to hide.
//
// WHY THE GUARD RETURNS A VERDICT INSTEAD OF WRITING THE RESPONSE
// It is called from two places with incompatible response mechanics — an
// `http.ServerResponse` for requests and a raw `Duplex` for upgrades. Returning
// data keeps the policy in ONE function that both paths must pass through, so a
// future handler cannot accidentally acquire its own softer copy of the rules.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

// ---------------------------------------------------------------------------
// Wire names
// ---------------------------------------------------------------------------
//
// Three carriers, because one is not enough for a browser:
//
//   * QUERY PARAM — the FIRST navigation only. `loadURL()` is a top-level
//     navigation; there is no way to attach a header to it, so the token has to
//     ride the URL exactly once.
//   * COOKIE — every request after that. The guard sets it (HttpOnly, SameSite=
//     Strict, Path=/) the first time it sees a valid query token, so Next's own
//     asset/RSC/fetch traffic and the WebSocket handshake authenticate with no
//     cooperation from page code at all. SameSite=Strict is what stops a foreign
//     page from riding the cookie; the Origin check is the belt to its braces.
//   * HEADER — for code that explicitly authenticates (the renderer's own fetch
//     via the preload bridge, and non-browser callers such as the spike).
//
// HttpOnly is deliberate: the cookie is the ambient credential and script must
// not be able to read it. The renderer gets the token separately, through
// contextBridge, which is a channel a foreign page cannot reach.

export const TOKEN_QUERY_PARAM = '__naby_token';
export const TOKEN_HEADER = 'x-naby-session-token';
export const TOKEN_COOKIE = '__naby_session';

// ---------------------------------------------------------------------------
// Browser pairing (browser-access R3–R8)
// ---------------------------------------------------------------------------
//
// The same machine's web browser gets in through a ONE-TIME PAIR CODE, never
// through the window's session token. A URL lands in browser history and in
// whatever syncs that history, so the window token must never ride one into
// an external browser. Instead:
//
//   * The MAIN PROCESS mints a code (`mintPairCode`) — 256 bits, 60 s, single
//     use. There is deliberately no HTTP route that mints one: a second wall
//     behind the token, so another local process cannot obtain a code even if
//     it found a way to call the API (R4).
//   * The first GET carrying `?pair=<code>` consumes it. The guard mints a
//     BROWSER token — a different value from the window token — sets it as the
//     same HttpOnly/SameSite=Strict cookie, and redirects to the URL without
//     the code, so a spent code is not left in the address bar (R5).
//   * Browser tokens live for this launch only (R7) and can all be revoked at
//     once (R8). Only their SHA-256 is kept, and codes are looked up by hash
//     too, so no lookup compares a secret byte-by-byte.
//
// A browser token is accepted ONLY from the cookie. The header carrier is the
// preload bridge's and the query carrier is the window's first navigation;
// neither is a path a browser token has any business taking.

export const PAIR_QUERY_PARAM = 'pair';
export const PAIR_CODE_TTL_MS = 60_000;

// ---------------------------------------------------------------------------
// Remote devices (remote-access R5, R8–R15)
// ---------------------------------------------------------------------------
//
// The office PC is reached from home and on the road through `tailscale serve`,
// which terminates TLS on `https://<machine>.<tailnet>.ts.net:8443` and proxies
// to this loopback server. A request on that path must pass THREE things:
//
//   1. it names this machine's Tailscale host (Host) and origin (Origin) —
//      exact values, never a suffix match (R5);
//   2. it carries `Tailscale-User-Login` equal to the owner's login. serve sets
//      it and strips a client-sent copy, so a remote caller cannot forge it;
//   3. it presents a DEVICE token from the `__naby_device` cookie (R9).
//
// (2) alone is not enough: any process on this PC can reach 127.0.0.1 and type
// that header itself. (3) closes that path, and is also why a device token is
// refused on a request WITHOUT the header (R12): the loopback route is the
// window's and the same-PC browser's, and stays exactly as it was.
//
// Device tokens outlive a launch (R10) — only their SHA-256 is kept, persisted
// by the caller through `onDevicesChanged` — and expire 30 days after the last
// accepted request (R13). Pairing starts in the app window only (R8): the main
// process mints a 5-minute single-use code, the remote device opens
// `?device-pair=<code>`, names itself on a static form, and the POST spends the
// code and sets the cookie.

export const DEVICE_COOKIE = '__naby_device';
export const DEVICE_PAIR_QUERY_PARAM = 'device-pair';
/** The form on the pairing page posts here. Remote path only. */
export const DEVICE_PAIR_PATH = '/__naby/device-pair';
export const DEVICE_PAIR_CODE_TTL_MS = 5 * 60_000;
/** R13: a device that has not been seen for this long must pair again. */
export const DEVICE_IDLE_EXPIRY_MS = 30 * 24 * 60 * 60_000;
/** Browsers cap cookie lifetime around 400 days; the server's 30-day sliding
 *  window is the real limit, so the cookie itself just needs to outlast it. */
const DEVICE_COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
/** serve's identity header (lower-cased, as Node delivers it). */
export const TAILSCALE_LOGIN_HEADER = 'tailscale-user-login';
/** How stale `lastSeenAt` may get before a request moves it (and persists). */
const DEVICE_TOUCH_INTERVAL_MS = 60_000;
const DEVICE_NAME_MAX = 60;

/** What the remote path accepts this launch. Undefined = remote access off. */
export type RemoteGuardConfig = {
  /** Exact `Host` values, e.g. `office.tailnet.ts.net:8443`. */
  hosts: string[];
  /** Exact `Origin` values, e.g. `https://office.tailnet.ts.net:8443`. */
  origins: string[];
  /** The office PC's own Tailscale login (`Self` user's LoginName). */
  ownerLogin: string;
};

/** One paired device as persisted: the public record plus its token hash. */
export type StoredDevice = {
  id: string;
  name: string;
  pairedAt: number;
  lastSeenAt: number;
  lastNode?: string;
  /** sha256(token), hex. Never the token. */
  tokenHash: string;
};

/** The public view of a device — no hash. */
export type DeviceView = Omit<StoredDevice, 'tokenHash'> & { expiresAt: number };

export type DevicePairFailure = 'unknown' | 'expired' | 'bad-name';

/** Wrong codes allowed against one live pairing before it is dropped (R8a). */
export const DEVICE_PAIR_MAX_FAILURES = 5;
// Crockford base32: no I, L, O or U, so a code read off a phone is not misread.
const SHORT_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function mintShortPairCode(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += SHORT_CODE_ALPHABET[b & 31];
  return out;
}

/** A typed short code in any spelling (`k7qm 3xpa`, `K7QM-3XPA`, O for 0)
 *  becomes its canonical 8 characters; anything else (the long QR code) passes
 *  through untouched. */
export function normalizePairCode(input: string): string {
  const compact = input.replace(/[\s-]/g, '').toUpperCase();
  if (!/^[0-9A-Z]{8}$/.test(compact)) return input;
  return compact.replace(/O/g, '0').replace(/[IL]/g, '1');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 256 bits — comfortably above the ≥128-bit floor the design requires. */
export function mintSessionToken(): string {
  return randomBytes(32).toString('hex');
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

/** Who a passing request authenticated as. `public` is the manifest waiver;
 *  `remote` is a paired device through Tailscale; `pairing` is a remote request
 *  on its way to becoming one (the form GET or its POST). */
export type GuardPrincipal = 'window' | 'browser' | 'remote' | 'pairing' | 'public';

export type GuardVerdict =
  | {
      ok: true;
      principal: GuardPrincipal;
      setCookie?: string;
      /** Answer with a 302 to this same-origin path instead of serving. Set only
       *  after a pair code was spent, to drop the code from the address bar. */
      redirect?: string;
      /** Remote principal only: which device. */
      deviceId?: string;
      /** Pairing only: serve the naming form for this (still unspent) code. */
      pairForm?: { code: string };
      /** Pairing only: this is the form's POST; read the body and call
       *  `completeDevicePair`. */
      pairSubmit?: true;
    }
  | { ok: false; status: 403; reason: GuardDenyReason };

export type GuardDenyReason =
  | 'bad-host'
  | 'bad-origin'
  | 'missing-origin'
  | 'missing-token'
  | 'bad-token'
  /** A `?pair=` code that is unknown, expired or already spent. The three are
   *  told apart in the local log only; the caller sees one page. */
  | 'bad-pair'
  /** A Tailscale request while remote access is off or not set up. */
  | 'remote-off'
  /** `Tailscale-User-Login` missing (remote host), duplicated, or not the owner. */
  | 'remote-bad-login'
  /** A `?device-pair=` code that is unknown, expired or spent. */
  | 'bad-device-pair';

export type Guard = {
  /** The exact `Host` value every request must carry. */
  readonly expectedHost: string;
  /** The exact `Origin` value every cross-checked request must carry. */
  readonly expectedOrigin: string;
  /** Policy for a normal HTTP request. */
  checkRequest(req: IncomingMessage): GuardVerdict;
  /** Policy for a WebSocket upgrade — strictly stronger (Origin is mandatory). */
  checkUpgrade(req: IncomingMessage): GuardVerdict;
  /** Main process only (R4): a fresh one-time pair code for the browser. */
  mintPairCode(): string;
  /** Drop every browser token (R8). Returns how many were live. */
  revokeBrowserTokens(): number;
  /** How many browser tokens are live — for the settings row. */
  browserTokenCount(): number;
  /** Why the last `bad-pair` was refused — local log only, never sent. */
  lastPairFailure(): PairFailure | undefined;

  // -- remote access ---------------------------------------------------------
  /** Open (config) or close (undefined) the Tailscale path. */
  setRemote(config: RemoteGuardConfig | undefined): void;
  remoteConfig(): RemoteGuardConfig | undefined;
  /** Replace the device table with what was persisted. Expired rows drop. */
  loadDevices(devices: StoredDevice[]): void;
  /** Main process only (R8). One live code at a time: minting drops the last.
   *  `code` rides the QR link; `shortCode` (XXXX-XXXX) is the same pairing typed
   *  by hand on a device that cannot scan, e.g. a home PC reading it off a phone. */
  mintDevicePairCode(): { code: string; shortCode: string; expiresAt: number };
  /** Drop any unspent device pair code. */
  cancelDevicePairCodes(): void;
  /** Spend a code from the pairing form's POST and mint the device token. */
  completeDevicePair(
    code: string,
    name: string,
  ): { ok: true; device: DeviceView; setCookie: string } | { ok: false; reason: DevicePairFailure };
  listDevices(): DeviceView[];
  revokeDevice(id: string): boolean;
  revokeAllDevices(): number;
  /** Record the Tailscale machine a device last came from. */
  setDeviceNode(id: string, node: string): void;
};

export type PairFailure = 'unknown' | 'expired';

export type GuardOptions = {
  token: string;
  port: number;
  /** Always the literal loopback address; parameterised only for tests. */
  host?: string;
  /** Clock seam for the pair-code TTL; tests only. */
  now?: () => number;
  /** Called with the whole table whenever a device is added, removed, expired,
   *  renamed or its lastSeen moved. The caller persists it (R10, R11). */
  onDevicesChanged?: (devices: StoredDevice[]) => void;
};

// ---------------------------------------------------------------------------
// Constant-time comparison
// ---------------------------------------------------------------------------
//
// `timingSafeEqual` throws on a length mismatch, which would itself leak length
// through an exception path, so length is checked first and equal-length buffers
// are then compared in constant time. Token comparison is the one place in this
// file where a naive `===` would be a (small, local) real weakness.

function tokensMatch(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Header extraction
// ---------------------------------------------------------------------------
//
// Node lower-cases header names but a duplicated header arrives as an array.
// A request carrying two `Host` headers is either a proxy bug or an attempt at
// request smuggling; either way we refuse rather than pick one, so `first()`
// returns undefined for the array case instead of `[0]`.

function single(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return undefined;
  return value;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

/** Pull the token out of a URL's query string without needing a valid base. */
function readQueryToken(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const q = url.indexOf('?');
  if (q === -1) return undefined;
  const params = new URLSearchParams(url.slice(q + 1));
  return params.get(TOKEN_QUERY_PARAM) ?? undefined;
}

function readQueryParam(url: string | undefined, name: string): string | undefined {
  if (!url) return undefined;
  const q = url.indexOf('?');
  if (q === -1) return undefined;
  return new URLSearchParams(url.slice(q + 1)).get(name) ?? undefined;
}

/** The same path and query with `name` removed — the post-pair redirect. */
function withoutQueryParam(url: string, name: string): string {
  const q = url.indexOf('?');
  if (q === -1) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  params.delete(name);
  const rest = params.toString();
  const path = url.slice(0, q) || '/';
  return rest ? `${path}?${rest}` : path;
}

// ---------------------------------------------------------------------------
// The one unauthenticated path
// ---------------------------------------------------------------------------
//
// A browser fetches `<link rel="manifest">` with credentials OMITTED — it is a
// CORS request in "same-origin-credentials-off" mode, and no attribute we can
// set through Next's Metadata API changes that. So the session COOKIE is not
// attached, the token check fails, and every launch logs a 403 for
// /manifest.webmanifest. Nothing breaks (the manifest only supplies an install
// name and icons), but a permanent 403 in a security log is worse than useless:
// it trains whoever reads it to ignore the very line that would matter.
//
// The exemption is drawn as narrowly as it can be:
//   * EXACT pathname — not a prefix. `/manifest.webmanifest.evil` and
//     `/x/manifest.webmanifest` are not it.
//   * GET only — nothing is written through this path.
//   * HTTP only — never upgrades (see the call site: `requireOrigin` marks a
//     WebSocket handshake, and a socket is never exempt).
//   * Host and Origin are STILL enforced. Only the token is waived, so a
//     DNS-rebound page still cannot reach even this.
//
// What leaks is the app's own name and icon list, which is shipped in the
// artifact anyway. Nothing else may be added here without the same argument.

const PUBLIC_MANIFEST_PATH = '/manifest.webmanifest';

function isPublicManifestRequest(req: IncomingMessage): boolean {
  if ((req.method ?? '').toUpperCase() !== 'GET') return false;
  const url = req.url ?? '';
  const q = url.indexOf('?');
  const pathname = q === -1 ? url : url.slice(0, q);
  return pathname === PUBLIC_MANIFEST_PATH;
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

/** Trim, drop control characters, cap. Empty after that is refused. */
export function sanitizeDeviceName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, DEVICE_NAME_MAX);
}

export function createGuard({
  token,
  port,
  host = '127.0.0.1',
  now = Date.now,
  onDevicesChanged,
}: GuardOptions): Guard {
  const expectedHost = `${host}:${port}`;
  const expectedOrigin = `http://${host}:${port}`;

  // sha256(code) -> expiry (epoch ms). Spent codes are deleted, so "already
  // used" and "never issued" look the same here, which is all R6 needs.
  const pairCodes = new Map<string, number>();
  // sha256(browser token). Launch-scoped: nothing here is persisted.
  const browserTokens = new Set<string>();
  let lastFailure: PairFailure | undefined;

  // -- remote state ------------------------------------------------------------
  let remote: RemoteGuardConfig | undefined;
  // sha256(device token) -> record. The id is what the UI and revoke use.
  const devices = new Map<string, StoredDevice>();
  // sha256(device pair code) -> expiry. One live pairing at a time, held under
  // two keys: the long QR code and its short typed form. Spending either clears
  // both.
  const devicePairCodes = new Map<string, number>();
  // Wrong codes against the live pairing. The short code is 40 bits, so it is
  // the attempt cap, not the entropy, that bounds guessing (R8a).
  let devicePairFailures = 0;
  const failDevicePair = (): void => {
    if (devicePairCodes.size === 0) return;
    devicePairFailures += 1;
    if (devicePairFailures >= DEVICE_PAIR_MAX_FAILURES) devicePairCodes.clear();
  };

  const deviceCookieFor = (value: string): string =>
    `${DEVICE_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_COOKIE_MAX_AGE_S}`;

  const viewOf = (d: StoredDevice): DeviceView => {
    const { tokenHash: _hash, ...rest } = d;
    return { ...rest, expiresAt: d.lastSeenAt + DEVICE_IDLE_EXPIRY_MS };
  };

  const devicesChanged = (): void => {
    try {
      onDevicesChanged?.([...devices.values()].map((d) => ({ ...d })));
    } catch {
      // persistence must never fail a request
    }
  };

  /** Drop devices idle past R13. True when anything was dropped. */
  function purgeExpiredDevices(at: number): boolean {
    let dropped = false;
    for (const [hash, d] of devices) {
      if (d.lastSeenAt + DEVICE_IDLE_EXPIRY_MS <= at) {
        devices.delete(hash);
        dropped = true;
      }
    }
    return dropped;
  }

  function peekDevicePairCode(code: string): DevicePairFailure | undefined {
    const expires = devicePairCodes.get(sha256(normalizePairCode(code)));
    if (expires === undefined) {
      failDevicePair();
      return 'unknown';
    }
    if (expires <= now()) return 'expired';
    return undefined;
  }

  // The remote path (see the block comment above DEVICE_COOKIE). Reached only
  // when the request carries serve's identity header or names the Tailscale
  // host; everything else takes the loopback path below, unchanged.
  function checkRemote(
    req: IncomingMessage,
    requireOrigin: boolean,
    login: string | string[] | undefined,
  ): GuardVerdict {
    if (!remote) return { ok: false, status: 403, reason: 'remote-off' };

    // -- 2. identity --------------------------------------------------------
    // Missing (a request that names the Tailscale host but did not come through
    // serve, or came from a tagged node serve sends no identity for),
    // duplicated, or someone else's tailnet login: all refused.
    const who = single(login);
    if (who === undefined || who !== remote.ownerLogin) {
      return { ok: false, status: 403, reason: 'remote-bad-login' };
    }

    // -- 1. Host / Origin -----------------------------------------------------
    // RA-1 NOTE: serve is documented to forward the client's Host unchanged
    // (`<machine>.<tailnet>.ts.net:8443`). Until that is measured on a real
    // tailnet the loopback Host is also accepted ON THIS PATH ONLY — it still
    // needs the owner header AND a device token, so it opens nothing the
    // loopback path does not already guard. Drop it once measured.
    const h = single(req.headers.host);
    if (h === undefined || !(remote.hosts.includes(h) || h === expectedHost)) {
      return { ok: false, status: 403, reason: 'bad-host' };
    }
    const origin = single(req.headers.origin);
    if (origin !== undefined && !remote.origins.includes(origin)) {
      return { ok: false, status: 403, reason: 'bad-origin' };
    }
    if (origin === undefined && requireOrigin) {
      return { ok: false, status: 403, reason: 'missing-origin' };
    }

    if (!requireOrigin && isPublicManifestRequest(req)) {
      return { ok: true, principal: 'public' };
    }

    const method = (req.method ?? '').toUpperCase();
    const url = req.url ?? '/';
    const q = url.indexOf('?');
    const pathname = q === -1 ? url : url.slice(0, q);

    // -- pairing (R8, R9) -----------------------------------------------------
    // The form POST. Origin is MANDATORY here (a browser always sends it on a
    // form POST), which is what keeps a cross-site page from submitting it.
    if (!requireOrigin && pathname === DEVICE_PAIR_PATH) {
      if (method !== 'POST' || origin === undefined) {
        return { ok: false, status: 403, reason: 'bad-device-pair' };
      }
      return { ok: true, principal: 'pairing', pairSubmit: true };
    }

    const cookieToken = readCookie(single(req.headers.cookie), DEVICE_COOKIE);
    let device: StoredDevice | undefined;
    if (cookieToken !== undefined) {
      const hash = sha256(cookieToken);
      const found = devices.get(hash);
      if (found) {
        const at = now();
        if (found.lastSeenAt + DEVICE_IDLE_EXPIRY_MS <= at) {
          devices.delete(hash);
          devicesChanged();
        } else {
          device = found;
          if (at - found.lastSeenAt >= DEVICE_TOUCH_INTERVAL_MS) {
            found.lastSeenAt = at; // R13: every use extends the window
            devicesChanged();
          }
        }
      }
    }

    const pairCode =
      !requireOrigin && method === 'GET' ? readQueryParam(url, DEVICE_PAIR_QUERY_PARAM) : undefined;
    if (pairCode !== undefined) {
      // An already-paired device reopening an old link: just drop the code.
      if (device) {
        return { ok: true, principal: 'remote', deviceId: device.id, redirect: withoutQueryParam(url, DEVICE_PAIR_QUERY_PARAM) };
      }
      const failure = peekDevicePairCode(pairCode);
      if (failure) {
        lastFailure = failure === 'expired' ? 'expired' : 'unknown';
        return { ok: false, status: 403, reason: 'bad-device-pair' };
      }
      return { ok: true, principal: 'pairing', pairForm: { code: pairCode } };
    }

    if (!device) {
      return {
        ok: false,
        status: 403,
        reason: cookieToken === undefined ? 'missing-token' : 'bad-token',
      };
    }
    return { ok: true, principal: 'remote', deviceId: device.id };
  }

  const cookieFor = (value: string): string =>
    `${TOKEN_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict`;

  function purgeExpired(at: number): void {
    for (const [hash, expires] of pairCodes) if (expires <= at) pairCodes.delete(hash);
  }

  /** Spend a code. True exactly once per minted code, within its TTL. */
  function consumePairCode(code: string): boolean {
    const hash = sha256(code);
    const expires = pairCodes.get(hash);
    if (expires === undefined) {
      lastFailure = 'unknown';
      return false;
    }
    pairCodes.delete(hash);
    if (expires <= now()) {
      lastFailure = 'expired';
      return false;
    }
    return true;
  }

  // Order matters for diagnosis, not for security — all four are mandatory, so
  // any single failure is a 403 and the reason is only ever logged locally,
  // never returned to the caller (see the 403 body in next-server.ts).
  function checkCommon(req: IncomingMessage, requireOrigin: boolean): GuardVerdict {
    // -- 0. Which path ---------------------------------------------------------
    // serve's identity header, or the Tailscale Host, routes to the remote
    // rules. Neither is a credential on its own; the remote path demands both
    // plus a device token.
    const login = req.headers[TAILSCALE_LOGIN_HEADER];
    const hostHeader = single(req.headers.host);
    if (login !== undefined || (hostHeader !== undefined && remote?.hosts.includes(hostHeader))) {
      return checkRemote(req, requireOrigin, login);
    }

    // -- 1. Host ------------------------------------------------------------
    // Exact match. NOT a `startsWith`/`includes` test: `127.0.0.1:8080.evil.com`
    // contains the expected string, and a rebound DNS name resolving to
    // loopback is precisely the attack this check exists to stop.
    if (single(req.headers.host) !== expectedHost) {
      return { ok: false, status: 403, reason: 'bad-host' };
    }

    // -- 2. Origin ----------------------------------------------------------
    // Present-and-wrong is always fatal. Absent is fatal only for upgrades:
    // browsers ALWAYS send Origin on a WebSocket handshake, so a missing one
    // there means a non-browser caller and there is no reason to allow it. For
    // plain HTTP, the app's own top-level navigation legitimately has no Origin,
    // so absence falls through to the token check, which still gates it.
    const origin = single(req.headers.origin);
    if (origin !== undefined && origin !== expectedOrigin) {
      return { ok: false, status: 403, reason: 'bad-origin' };
    }
    if (origin === undefined && requireOrigin) {
      return { ok: false, status: 403, reason: 'missing-origin' };
    }

    // -- The manifest exemption (numbered nowhere: it is a WAIVER, not a
    //    control) ----------------------------------------------------------
    // AFTER Host and Origin, so those two still gate it; before the token,
    // which is the only control this waives. Upgrades are excluded outright.
    if (!requireOrigin && isPublicManifestRequest(req)) {
      return { ok: true, principal: 'public' };
    }

    // -- 4. Session token ---------------------------------------------------
    const headerToken = single(req.headers[TOKEN_HEADER]);
    const cookieToken = readCookie(single(req.headers.cookie), TOKEN_COOKIE);
    const queryToken = readQueryToken(req.url);
    const presented = headerToken ?? cookieToken ?? queryToken;

    // Window token on any carrier; a browser token on the cookie only.
    let principal: 'window' | 'browser' | undefined;
    if (presented !== undefined && tokensMatch(token, presented)) principal = 'window';
    else if (
      headerToken === undefined &&
      cookieToken !== undefined &&
      browserTokens.has(sha256(cookieToken))
    ) {
      principal = 'browser';
    }

    // -- 4b. Pair code (browser-access R5) ----------------------------------
    // Plain GET navigations only — never an upgrade, never a write. A request
    // that already authenticates simply has the stale code stripped: reopening
    // an old pair link in a browser that is already paired is not an error.
    const pairCode =
      !requireOrigin && (req.method ?? '').toUpperCase() === 'GET'
        ? readQueryParam(req.url, PAIR_QUERY_PARAM)
        : undefined;
    if (pairCode !== undefined) {
      const redirect = withoutQueryParam(req.url ?? '/', PAIR_QUERY_PARAM);
      if (principal !== undefined) return { ok: true, principal, redirect };
      if (!consumePairCode(pairCode)) return { ok: false, status: 403, reason: 'bad-pair' };
      const browserToken = mintSessionToken();
      browserTokens.add(sha256(browserToken));
      return { ok: true, principal: 'browser', redirect, setCookie: cookieFor(browserToken) };
    }

    if (principal === undefined) {
      return {
        ok: false,
        status: 403,
        reason: presented === undefined ? 'missing-token' : 'bad-token',
      };
    }

    // Promote a URL-borne window token to a cookie so the rest of the session
    // needs no URL rewriting. Only on the query path: re-setting it on every
    // request would be pointless churn on an HttpOnly cookie that cannot be
    // cleared by script anyway.
    if (principal === 'window' && headerToken === undefined && cookieToken === undefined) {
      return { ok: true, principal, setCookie: cookieFor(token) };
    }
    return { ok: true, principal };
  }

  return {
    expectedHost,
    expectedOrigin,
    checkRequest: (req) => checkCommon(req, false),
    checkUpgrade: (req) => checkCommon(req, true),
    mintPairCode(): string {
      const at = now();
      purgeExpired(at);
      const code = randomBytes(32).toString('base64url');
      pairCodes.set(sha256(code), at + PAIR_CODE_TTL_MS);
      return code;
    },
    revokeBrowserTokens(): number {
      const n = browserTokens.size;
      browserTokens.clear();
      return n;
    },
    browserTokenCount: () => browserTokens.size,
    lastPairFailure: () => lastFailure,

    setRemote(config) {
      remote = config
        ? { hosts: [...config.hosts], origins: [...config.origins], ownerLogin: config.ownerLogin }
        : undefined;
    },
    remoteConfig: () => remote,
    loadDevices(list) {
      devices.clear();
      for (const d of list) {
        if (!d || typeof d.tokenHash !== 'string' || typeof d.id !== 'string') continue;
        devices.set(d.tokenHash, { ...d });
      }
      if (purgeExpiredDevices(now())) devicesChanged();
    },
    mintDevicePairCode() {
      devicePairCodes.clear(); // one live code: a new QR retires the old one
      devicePairFailures = 0;
      const code = randomBytes(32).toString('base64url');
      const short = mintShortPairCode();
      const expiresAt = now() + DEVICE_PAIR_CODE_TTL_MS;
      devicePairCodes.set(sha256(code), expiresAt);
      devicePairCodes.set(sha256(short), expiresAt);
      return { code, shortCode: `${short.slice(0, 4)}-${short.slice(4)}`, expiresAt };
    },
    cancelDevicePairCodes() {
      devicePairCodes.clear();
    },
    completeDevicePair(code, rawName) {
      const failure = peekDevicePairCode(code);
      if (failure) {
        if (failure === 'expired') devicePairCodes.clear();
        return { ok: false, reason: failure };
      }
      const name = sanitizeDeviceName(rawName);
      // A blank name leaves the code live so the form can be resubmitted.
      if (!name) return { ok: false, reason: 'bad-name' };
      devicePairCodes.clear(); // spent: the QR and the short form go together
      const at = now();
      const deviceToken = mintSessionToken();
      const record: StoredDevice = {
        id: randomBytes(9).toString('base64url'),
        name,
        pairedAt: at,
        lastSeenAt: at,
        tokenHash: sha256(deviceToken),
      };
      devices.set(record.tokenHash, record);
      devicesChanged();
      return { ok: true, device: viewOf(record), setCookie: deviceCookieFor(deviceToken) };
    },
    listDevices() {
      if (purgeExpiredDevices(now())) devicesChanged();
      return [...devices.values()].map(viewOf).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    },
    revokeDevice(id) {
      for (const [hash, d] of devices) {
        if (d.id === id) {
          devices.delete(hash);
          devicesChanged();
          return true;
        }
      }
      return false;
    },
    revokeAllDevices() {
      const n = devices.size;
      devices.clear();
      devicePairCodes.clear();
      if (n > 0) devicesChanged();
      return n;
    },
    setDeviceNode(id, node) {
      for (const d of devices.values()) {
        if (d.id === id && d.lastNode !== node) {
          d.lastNode = node;
          devicesChanged();
        }
      }
    },
  };
}
