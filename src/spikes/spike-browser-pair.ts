// src/spikes/spike-browser-pair.ts
//
// SPIKE-BROWSER-PAIR — browser-access BA-1 (R3–R9), the guard half.
//
// `electron/hardening.ts` imports only node:crypto and a node:http TYPE, so the
// whole policy runs here under tsx against hand-built requests. The live half
// (the 302, the 403 page, WebSocket severing on revoke) is probed inside the
// real Electron main process by electron/spike-entry.ts (spike:04).
//
// Run: npm run spike:browser-pair

import type { IncomingMessage } from 'node:http';
import {
  createGuard,
  PAIR_CODE_TTL_MS,
  PAIR_QUERY_PARAM,
  TOKEN_COOKIE,
  TOKEN_HEADER,
  TOKEN_QUERY_PARAM,
  type GuardVerdict,
} from '../../electron/hardening.js';

const PORT = 51234;
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TOKEN = 'a'.repeat(64);

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
  }
}

function req(opts: {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
}): IncomingMessage {
  return {
    url: opts.url ?? '/',
    method: opts.method ?? 'GET',
    headers: { host: HOST, ...(opts.headers ?? {}) },
  } as unknown as IncomingMessage;
}

/** The cookie value a verdict set, if any. */
function cookieValue(v: GuardVerdict): string | undefined {
  if (!v.ok || !v.setCookie) return undefined;
  const m = new RegExp(`^${TOKEN_COOKIE}=([^;]+)`).exec(v.setCookie);
  return m ? decodeURIComponent(m[1]!) : undefined;
}

const cookie = (value: string) => ({ cookie: `${TOKEN_COOKIE}=${encodeURIComponent(value)}` });

let clock = 1_000_000;
const guard = createGuard({ token: TOKEN, port: PORT, now: () => clock });

// -- Existing rules unchanged -------------------------------------------------
{
  const w = guard.checkRequest(req({ headers: { [TOKEN_HEADER]: TOKEN } }));
  check('window token via header passes as window', w.ok && w.principal === 'window', w);
  const q = guard.checkRequest(req({ url: `/?${TOKEN_QUERY_PARAM}=${TOKEN}` }));
  check('window token via query is promoted to cookie', q.ok && cookieValue(q) === TOKEN, q);
  const none = guard.checkRequest(req({}));
  check('no token -> 403 missing-token', !none.ok && none.reason === 'missing-token', none);
  const host = guard.checkRequest(req({ headers: { host: 'evil.example.com', [TOKEN_HEADER]: TOKEN } }));
  check('foreign host still 403', !host.ok && host.reason === 'bad-host', host);
}

// -- R3/R5: a code is spent once, and mints a browser token -------------------
const code = guard.mintPairCode();
check('pair code is >= 256 bits', Buffer.from(code, 'base64url').length >= 32, code.length);

const paired = guard.checkRequest(req({ url: `/sessions?x=1&${PAIR_QUERY_PARAM}=${code}` }));
const browserToken = cookieValue(paired);
check('valid code passes as browser', paired.ok && paired.principal === 'browser', paired);
check('valid code redirects without the code, keeping other params', paired.ok && paired.redirect === '/sessions?x=1', paired);
check('browser token differs from window token', browserToken !== undefined && browserToken !== TOKEN, browserToken);
check(
  'browser cookie is HttpOnly + SameSite=Strict + Path=/',
  paired.ok && /HttpOnly/.test(paired.setCookie ?? '') && /SameSite=Strict/.test(paired.setCookie ?? '') && /Path=\//.test(paired.setCookie ?? ''),
  paired,
);
check('one live browser token', guard.browserTokenCount() === 1);

const reused = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${code}` }));
check('spent code -> 403 bad-pair', !reused.ok && reused.reason === 'bad-pair', reused);

const wrong = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=nope` }));
check('unknown code -> 403 bad-pair', !wrong.ok && wrong.reason === 'bad-pair', wrong);

// -- R5: the browser token works on the cookie, and only there ----------------
{
  const b = guard.checkRequest(req({ headers: cookie(browserToken!) }));
  check('browser token via cookie passes as browser', b.ok && b.principal === 'browser' && !b.setCookie, b);
  const h = guard.checkRequest(req({ headers: { [TOKEN_HEADER]: browserToken! } }));
  check('browser token via header is refused', !h.ok, h);
  const q = guard.checkRequest(req({ url: `/?${TOKEN_QUERY_PARAM}=${browserToken}` }));
  check('browser token via query is refused', !q.ok, q);
  const up = guard.checkUpgrade(req({ headers: { ...cookie(browserToken!), origin: ORIGIN } }));
  check('browser token opens a WebSocket as browser', up.ok && up.principal === 'browser', up);
  const stale = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=old`, headers: cookie(browserToken!) }));
  check('stale code on an already-paired browser just redirects', stale.ok && stale.redirect === '/', stale);
}

// -- R3: 60-second expiry ------------------------------------------------------
{
  const c = guard.mintPairCode();
  clock += PAIR_CODE_TTL_MS;
  const late = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${c}` }));
  check('code at TTL -> 403 bad-pair', !late.ok && late.reason === 'bad-pair', late);
  check('expiry is logged as expired', guard.lastPairFailure() === 'expired', guard.lastPairFailure());

  const c2 = guard.mintPairCode();
  clock += PAIR_CODE_TTL_MS - 1;
  const inTime = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${c2}` }));
  check('code just inside TTL passes', inTime.ok && inTime.principal === 'browser', inTime);
}

// -- Pair codes never work on an upgrade or a write ---------------------------
{
  const c = guard.mintPairCode();
  const up = guard.checkUpgrade(req({ url: `/ws?${PAIR_QUERY_PARAM}=${c}`, headers: { origin: ORIGIN } }));
  check('pair code on an upgrade is ignored (403)', !up.ok, up);
  const post = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${c}`, method: 'POST' }));
  check('pair code on a POST is ignored (403)', !post.ok, post);
  const get = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${c}` }));
  check('...and the code is still unspent afterwards', get.ok && get.principal === 'browser', get);
  const badOrigin = guard.checkRequest(req({ url: `/?${PAIR_QUERY_PARAM}=${guard.mintPairCode()}`, headers: { origin: 'http://evil.example.com' } }));
  check('pair code from a foreign origin -> bad-origin', !badOrigin.ok && badOrigin.reason === 'bad-origin', badOrigin);
}

// -- R8: revoke drops every browser token, never the window -------------------
{
  const live = guard.browserTokenCount();
  const n = guard.revokeBrowserTokens();
  check('revoke reports the live count', n === live && n >= 2, { n, live });
  const after = guard.checkRequest(req({ headers: cookie(browserToken!) }));
  check('revoked browser token -> 403', !after.ok && after.reason === 'bad-token', after);
  const win = guard.checkRequest(req({ headers: { [TOKEN_HEADER]: TOKEN } }));
  check('window token survives revoke', win.ok && win.principal === 'window', win);
}

console.log(failures === 0 ? '\nspike:browser-pair PASS' : `\nspike:browser-pair FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
