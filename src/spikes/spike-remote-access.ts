// src/spikes/spike-remote-access.ts
//
// SPIKE-REMOTE-ACCESS — remote-access RA-1 (Tailscale CLI parsing), RA-2 (the
// guard's remote path: owner header + device token, R5, R8–R15) and RA-3 (the
// power-reason set, R16). Everything here is pure: `electron/hardening.ts`,
// `electron/tailscale.ts` and `electron/power-policy.ts` import nothing from
// Electron, so this runs under tsx with hand-built requests.
//
// NOT covered here, by design: a real tailnet. The Host value serve forwards,
// the identity header on a real request, and the QR flow on a phone are on the
// field-check list in specs/remote-access.md §7.
//
// Run: npm run spike:remote-access

import type { IncomingMessage } from 'node:http';
import {
  createGuard,
  DEVICE_COOKIE,
  DEVICE_IDLE_EXPIRY_MS,
  DEVICE_PAIR_CODE_TTL_MS,
  DEVICE_PAIR_MAX_FAILURES,
  DEVICE_PAIR_PATH,
  normalizePairCode,
  DEVICE_PAIR_QUERY_PARAM,
  sanitizeDeviceName,
  TAILSCALE_LOGIN_HEADER,
  TOKEN_COOKIE,
  TOKEN_HEADER,
  type GuardVerdict,
  type StoredDevice,
} from '../../electron/hardening.js';
import { blockerWanted, withReason, type PowerReason } from '../../electron/power-policy.js';
import {
  cliEnv,
  execCli,
  findTailscale,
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
} from '../../electron/tailscale.js';

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
  }
}

// ===========================================================================
// RA-1 — Tailscale CLI output
// ===========================================================================

// The macOS bundle binary opens a second GUI unless it is told to be the CLI.
// A Finder-launched app has no TERM, so the runner must always say so.
check('cliEnv forces TAILSCALE_BE_CLI and keeps the rest', (() => {
  const e = cliEnv({ PATH: '/usr/bin' });
  return e.TAILSCALE_BE_CLI === '1' && e.PATH === '/usr/bin';
})());
if (process.platform !== 'win32') {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: pjoin } = await import('node:path');
  const fake = pjoin(mkdtempSync(pjoin(tmpdir(), 'naby-ts-')), 'tailscale');
  writeFileSync(fake, '#!/bin/sh\nprintf "%s" "$TAILSCALE_BE_CLI"\n');
  chmodSync(fake, 0o755);
  const savedTerm = process.env.TERM;
  delete process.env.TERM;
  const r = await execCli(fake, ['status', '--json']);
  if (savedTerm !== undefined) process.env.TERM = savedTerm;
  check('execCli passes TAILSCALE_BE_CLI=1 to the CLI without a TERM', r.ok && r.stdout === '1', r);
}

const STATUS_OK = JSON.stringify({
  BackendState: 'Running',
  Self: {
    DNSName: 'office.tail1234.ts.net.',
    UserID: 42,
    KeyExpiry: '2027-05-01T00:00:00Z',
  },
  User: { '42': { LoginName: 'me@example.com' }, '7': { LoginName: 'other@example.com' } },
  CurrentTailnet: { Name: 'example.com', MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: true },
  CertDomains: ['office.tail1234.ts.net'],
});

{
  const s = parseTailscaleStatus(STATUS_OK);
  check('status: running, dns name without trailing dot', s?.running === true && s.dnsName === 'office.tail1234.ts.net', s);
  check('status: owner login comes from Self.UserID', s?.loginName === 'me@example.com', s);
  check('status: MagicDNS and HTTPS certs read', s?.magicDns === true && s.httpsCerts === true, s);
  check('status: key expiry read', s?.keyExpiry === '2027-05-01T00:00:00Z', s);

  const noExpiry = parseTailscaleStatus(
    JSON.stringify({ ...JSON.parse(STATUS_OK), Self: { DNSName: 'office.tail1234.ts.net.', UserID: 42 } }),
  );
  check('status: missing KeyExpiry = expiry disabled (null)', noExpiry?.keyExpiry === null, noExpiry);

  const noCerts = parseTailscaleStatus(JSON.stringify({ ...JSON.parse(STATUS_OK), CertDomains: null }));
  check('status: no CertDomains = HTTPS certs off', noCerts?.httpsCerts === false, noCerts);

  const loggedOut = parseTailscaleStatus(JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: '' } }));
  check('status: NeedsLogin is not running', loggedOut?.running === false && loggedOut.backendState === 'NeedsLogin', loggedOut);

  check('status: garbage is undefined', parseTailscaleStatus('not json') === undefined);
}

{
  const host = 'office.tail1234.ts.net';
  const serveJson = JSON.stringify({
    TCP: { '8443': { HTTPS: true }, '443': { HTTPS: true } },
    Web: {
      [`${host}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:51234' } } },
      [`${host}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
    },
  });
  const e = parseServeStatus(serveJson, host, 8443);
  check('serve: our entry found with its proxy target', e.exists && e.proxy === 'http://127.0.0.1:51234' && !e.funnel, e);
  check('serve: points at this launch port', servePointsAt(e, 51234));
  check('serve: a different port is stale (R3)', !servePointsAt(e, 50000));
  check('serve: localhost spelling and trailing slash accepted', servePointsAt({ exists: true, proxy: 'http://localhost:51234/', funnel: false }, 51234));
  check('serve: the user 443 entry is not ours', parseServeStatus(serveJson, host, 8443).proxy !== 'http://127.0.0.1:3000');

  const funnel = parseServeStatus(
    JSON.stringify({ ...JSON.parse(serveJson), AllowFunnel: { [`${host}:8443`]: true } }),
    host,
    8443,
  );
  check('serve: Funnel on our port detected (R4)', funnel.funnel);
  check('serve: empty output = no entry', !parseServeStatus('', host, 8443).exists);

  check(
    'serve: on/off args touch only 8443 (R2, R6)',
    JSON.stringify(serveOnArgs(8443, 51234)) === JSON.stringify(['serve', '--bg', '--https=8443', 'http://127.0.0.1:51234']) &&
      JSON.stringify(serveOffArgs(8443)) === JSON.stringify(['serve', '--https=8443', 'off']),
  );
  const ep = remoteEndpoint(host);
  check('endpoint: url/host/origin exact', ep.url === `https://${host}:8443` && ep.host === `${host}:8443` && ep.origin === ep.url, ep);
}

{
  check(
    'cli: macOS app bundle path first (R7)',
    findTailscale('darwin', { PATH: '/usr/bin' }, (p) => p.startsWith('/Applications/Tailscale.app')) ===
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  );
  check('cli: none found = undefined', findTailscale('darwin', { PATH: '' }, () => false) === undefined);
  check(
    'cli: Windows Program Files',
    (findTailscale('win32', { ProgramFiles: 'C:\\Program Files', Path: '' }, (p) => p.endsWith('tailscale.exe')) ?? '').includes('Tailscale'),
  );
  check('whois: computed name', parseWhoisNode(JSON.stringify({ Node: { ComputedName: 'home-pc', Name: 'home-pc.tail.ts.net.' } })) === 'home-pc');
  check('peer: CGNAT first hop accepted', tailnetPeerAddress('100.101.102.103, 127.0.0.1') === '100.101.102.103');
  check('peer: non-tailnet refused', tailnetPeerAddress('192.168.0.5') === undefined && tailnetPeerAddress('100.200.1.1') === undefined);
  check('pmset: SleepDisabled 1', parsePmsetSleepDisabled('System-wide power settings:\n SleepDisabled\t\t1\n') === true);
  check('pmset: SleepDisabled 0', parsePmsetSleepDisabled(' SleepDisabled\t\t0\n') === false);
  check('pmset: absent', parsePmsetSleepDisabled('Currently in use:\n') === undefined);
  const batt = parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging;");
  check('pmset batt: laptop on battery', batt.hasBattery && batt.onBattery === true, batt);
  const ac = parsePmsetBatt("Now drawing from 'AC Power'\n");
  check('pmset batt: desktop on AC', !ac.hasBattery && ac.onBattery === false, ac);
}

// ===========================================================================
// RA-2 — the guard's remote path
// ===========================================================================

const PORT = 51234;
const LOOP_HOST = `127.0.0.1:${PORT}`;
const TOKEN = 'a'.repeat(64);
const TS_HOST = 'office.tail1234.ts.net:8443';
const TS_ORIGIN = `https://${TS_HOST}`;
const OWNER = 'me@example.com';

function req(opts: { url?: string; method?: string; headers?: Record<string, string | string[]> }): IncomingMessage {
  return {
    url: opts.url ?? '/',
    method: opts.method ?? 'GET',
    headers: { host: LOOP_HOST, ...(opts.headers ?? {}) },
  } as unknown as IncomingMessage;
}
const remoteHeaders = (extra: Record<string, string> = {}) => ({
  host: TS_HOST,
  [TAILSCALE_LOGIN_HEADER]: OWNER,
  ...extra,
});
function deviceCookie(setCookie: string): string {
  const m = new RegExp(`^${DEVICE_COOKIE}=([^;]+)`).exec(setCookie);
  return m ? decodeURIComponent(m[1]!) : '';
}
const deny = (v: GuardVerdict, reason: string) => !v.ok && v.reason === reason;

let clock = 1_000_000;
let persisted: StoredDevice[] = [];
let persistCalls = 0;
const guard = createGuard({
  token: TOKEN,
  port: PORT,
  now: () => clock,
  onDevicesChanged: (d) => {
    persisted = d;
    persistCalls++;
  },
});

// -- remote off --------------------------------------------------------------
{
  const v = guard.checkRequest(req({ headers: remoteHeaders() }));
  check('remote off: a Tailscale request is refused (remote-off)', deny(v, 'remote-off'), v);
  const w = guard.checkRequest(req({ headers: { [TOKEN_HEADER]: TOKEN } }));
  check('loopback window path unchanged', w.ok && w.principal === 'window', w);
}

guard.setRemote({ hosts: [TS_HOST], origins: [TS_ORIGIN], ownerLogin: OWNER });

// -- identity ------------------------------------------------------------------
{
  const noLogin = guard.checkRequest(req({ headers: { host: TS_HOST } }));
  check('Tailscale host without identity header -> remote-bad-login', deny(noLogin, 'remote-bad-login'), noLogin);
  const other = guard.checkRequest(req({ headers: remoteHeaders({ [TAILSCALE_LOGIN_HEADER]: 'someone@else.com' }) }));
  check('another tailnet login -> remote-bad-login (R12)', deny(other, 'remote-bad-login'), other);
  const dup = guard.checkRequest(
    req({ headers: { host: TS_HOST, [TAILSCALE_LOGIN_HEADER]: [OWNER, OWNER] } }),
  );
  check('duplicated identity header -> refused', deny(dup, 'remote-bad-login'), dup);
  const badHost = guard.checkRequest(req({ headers: remoteHeaders({ host: 'office.tail1234.ts.net.evil.com:8443' }) }));
  check('suffix-extended host -> bad-host (R5 exact match)', deny(badHost, 'bad-host'), badHost);
  const badOrigin = guard.checkRequest(req({ headers: remoteHeaders({ origin: 'https://evil.example' }) }));
  check('foreign origin -> bad-origin', deny(badOrigin, 'bad-origin'), badOrigin);
}

// -- a window/browser token is not a device token -------------------------------
{
  const w = guard.checkRequest(req({ headers: remoteHeaders({ [TOKEN_HEADER]: TOKEN }) }));
  check('window token on the remote path -> refused', !w.ok, w);
  const c = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${TOKEN_COOKIE}=${TOKEN}` }) }));
  check('window cookie on the remote path -> refused', !c.ok, c);
  const none = guard.checkRequest(req({ headers: remoteHeaders() }));
  check('no device cookie -> missing-token', deny(none, 'missing-token'), none);
}

// -- pairing (R8, R9) --------------------------------------------------------------
const { code, expiresAt } = guard.mintDevicePairCode();
check('device pair code >= 256 bits, 5-minute TTL', Buffer.from(code, 'base64url').length >= 32 && expiresAt === clock + DEVICE_PAIR_CODE_TTL_MS);
{
  const form = guard.checkRequest(req({ url: `/?${DEVICE_PAIR_QUERY_PARAM}=${code}`, headers: remoteHeaders() }));
  check('pair link -> naming form (code not yet spent)', form.ok && form.principal === 'pairing' && form.pairForm?.code === code, form);
  const again = guard.checkRequest(req({ url: `/?${DEVICE_PAIR_QUERY_PARAM}=${code}`, headers: remoteHeaders() }));
  check('reloading the form is fine before submit', again.ok && again.principal === 'pairing', again);

  const loopPair = guard.checkRequest(req({ url: `/?${DEVICE_PAIR_QUERY_PARAM}=${code}` }));
  check('pair link over loopback (no identity) -> not a pairing', !(loopPair.ok && loopPair.principal === 'pairing'), loopPair);

  const postNoOrigin = guard.checkRequest(req({ url: DEVICE_PAIR_PATH, method: 'POST', headers: remoteHeaders() }));
  check('form POST without Origin -> refused', deny(postNoOrigin, 'bad-device-pair'), postNoOrigin);
  const post = guard.checkRequest(req({ url: DEVICE_PAIR_PATH, method: 'POST', headers: remoteHeaders({ origin: TS_ORIGIN }) }));
  check('form POST with our Origin -> pairSubmit', post.ok && post.pairSubmit === true, post);
  const getPath = guard.checkRequest(req({ url: DEVICE_PAIR_PATH, headers: remoteHeaders() }));
  check('GET on the POST path -> refused', deny(getPath, 'bad-device-pair'), getPath);
}
const blank = guard.completeDevicePair(code, '   \u0000 ');
check('blank name -> bad-name and the code stays live', !blank.ok && blank.reason === 'bad-name', blank);
const paired = guard.completeDevicePair(code, '  집 PC  ');
check('valid submit -> device minted with a clean name', paired.ok && paired.device.name === '집 PC', paired);
const devToken = paired.ok ? deviceCookie(paired.setCookie) : '';
check(
  'device cookie is Secure; HttpOnly; SameSite=Strict; persistent',
  paired.ok && /Secure/.test(paired.setCookie) && /HttpOnly/.test(paired.setCookie) && /SameSite=Strict/.test(paired.setCookie) && /Max-Age=\d+/.test(paired.setCookie),
  paired.ok ? paired.setCookie.replace(devToken, '<t>') : paired,
);
check('code is single-use', (() => { const r = guard.completeDevicePair(code, 'x'); return !r.ok && r.reason === 'unknown'; })());
check('persisted: hash only, never the token', persisted.length === 1 && !JSON.stringify(persisted).includes(devToken) && persisted[0]!.tokenHash.length === 64, persisted);
const deviceId = paired.ok ? paired.device.id : '';

{
  const ok = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('paired device passes as remote', ok.ok && ok.principal === 'remote' && ok.deviceId === deviceId, ok);
  const ws = guard.checkUpgrade(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}`, origin: TS_ORIGIN }) }));
  check('paired device WebSocket with our Origin passes', ws.ok && ws.principal === 'remote', ws);
  const wsNoOrigin = guard.checkUpgrade(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('WebSocket without Origin still refused', deny(wsNoOrigin, 'missing-origin'), wsNoOrigin);
  const loop = guard.checkRequest(req({ headers: { cookie: `${DEVICE_COOKIE}=${devToken}` } }));
  check('device token over loopback WITHOUT identity -> refused (R12)', !loop.ok, loop);
  const loopHostRemote = guard.checkRequest(
    req({ headers: { host: LOOP_HOST, [TAILSCALE_LOGIN_HEADER]: OWNER, cookie: `${DEVICE_COOKIE}=${devToken}` } }),
  );
  check('RA-1 pending: loopback Host with identity + device token passes (measure, then drop)', loopHostRemote.ok && loopHostRemote.principal === 'remote', loopHostRemote);
  const stale = guard.checkRequest(req({ url: `/x?${DEVICE_PAIR_QUERY_PARAM}=old`, headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('paired device reopening an old link -> redirect without code', stale.ok && stale.redirect === '/x', stale);
}

// -- expiry: 30 days from last use, sliding (R13) ------------------------------------
{
  const before = persistCalls;
  clock += DEVICE_IDLE_EXPIRY_MS - 1_000;
  const ok = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('used just before 30 days -> still valid, and extended', ok.ok && persistCalls > before, ok);
  clock += DEVICE_IDLE_EXPIRY_MS - 1_000;
  const ok2 = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('sliding: 59 days after pairing, 29 since last use -> valid', ok2.ok, ok2);
  clock += DEVICE_IDLE_EXPIRY_MS;
  const gone = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${devToken}` }) }));
  check('30 idle days -> bad-token and the device is dropped', deny(gone, 'bad-token') && guard.listDevices().length === 0, gone);
}

// -- expired code ------------------------------------------------------------------
{
  const c2 = guard.mintDevicePairCode().code;
  clock += DEVICE_PAIR_CODE_TTL_MS;
  const v = guard.checkRequest(req({ url: `/?${DEVICE_PAIR_QUERY_PARAM}=${c2}`, headers: remoteHeaders() }));
  check('expired pair code -> bad-device-pair', deny(v, 'bad-device-pair'), v);
  const r = guard.completeDevicePair(c2, 'late');
  check('expired code cannot be submitted', !r.ok && r.reason === 'expired', r);
  const c3 = guard.mintDevicePairCode().code;
  const c4 = guard.mintDevicePairCode().code;
  check('a new QR retires the previous code', (() => { const a = guard.completeDevicePair(c3, 'a'); return !a.ok; })() && guard.completeDevicePair(c4, 'b').ok);
}

// -- short typed code (R8a) ------------------------------------------------------------
{
  check('normalize: spaces, dash, case, O->0, I/L->1', normalizePairCode(' k7qm 3xpa ') === 'K7QM3XPA' && normalizePairCode('O1IL-ABCD') === '0111ABCD');
  check('normalize: a long QR code passes through untouched', normalizePairCode('abc_DEF-ghi123456789') === 'abc_DEF-ghi123456789');
  const offer = guard.mintDevicePairCode();
  check('short code is XXXX-XXXX in Crockford base32', /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(offer.shortCode), offer.shortCode);
  const typed = guard.completeDevicePair(offer.shortCode.toLowerCase().replace('-', ' '), '집 PC');
  check('typed short code (any spelling) pairs a device', typed.ok, typed);
  check('spending the short code also spends the QR code', (() => { const r = guard.completeDevicePair(offer.code, 'x'); return !r.ok && r.reason === 'unknown'; })());
  if (typed.ok) guard.revokeDevice(typed.device.id);

  const o2 = guard.mintDevicePairCode();
  const blankTyped = guard.completeDevicePair(o2.shortCode, ' ');
  check('typed code + blank name -> bad-name, code stays live', !blankTyped.ok && blankTyped.reason === 'bad-name' && guard.completeDevicePair(o2.shortCode, 'ok').ok);
  for (const d of guard.listDevices()) if (d.name === 'ok') guard.revokeDevice(d.id);

  const o3 = guard.mintDevicePairCode();
  for (let i = 0; i < DEVICE_PAIR_MAX_FAILURES; i++) guard.completeDevicePair('ZZZZ-ZZZZ', 'guess');
  const afterCap = guard.completeDevicePair(o3.shortCode, 'real');
  check(`${DEVICE_PAIR_MAX_FAILURES} wrong codes drop the live pairing (guess cap)`, !afterCap.ok && afterCap.reason === 'unknown', afterCap);
  const o4 = guard.mintDevicePairCode();
  for (let i = 0; i < DEVICE_PAIR_MAX_FAILURES - 1; i++) guard.completeDevicePair('ZZZZ-ZZZZ', 'guess');
  const underCap = guard.completeDevicePair(o4.shortCode, 'real');
  check('a fresh mint resets the count; one under the cap still pairs', underCap.ok, underCap);
  if (underCap.ok) guard.revokeDevice(underCap.device.id);
}

// -- revoke (R14, R15) and reload (R10) -------------------------------------------------
{
  const c = guard.mintDevicePairCode().code;
  const p2 = guard.completeDevicePair(c, '폰');
  const t2 = p2.ok ? deviceCookie(p2.setCookie) : '';
  check('two devices listed', guard.listDevices().length === 2);
  const id2 = p2.ok ? p2.device.id : '';
  check('revoke one -> true', guard.revokeDevice(id2));
  const after = guard.checkRequest(req({ headers: remoteHeaders({ cookie: `${DEVICE_COOKIE}=${t2}` }) }));
  check('revoked device -> 403 next request', deny(after, 'bad-token'), after);
  check('unknown id -> false', !guard.revokeDevice('nope'));

  // Reload from what was persisted: a fresh guard (next launch) still knows it.
  const g2 = createGuard({ token: 'b'.repeat(64), port: 50001, now: () => clock });
  g2.loadDevices(persisted);
  g2.setRemote({ hosts: [TS_HOST], origins: [TS_ORIGIN], ownerLogin: OWNER });
  const remaining = persisted.length;
  check('device table survives a restart (R10)', g2.listDevices().length === remaining && remaining === 1, persisted.length);
  check('revoke all', guard.revokeAllDevices() === 1 && guard.listDevices().length === 0);
  guard.setRemote(undefined);
  const off = guard.checkRequest(req({ headers: remoteHeaders() }));
  check('switching off closes the remote path', deny(off, 'remote-off'), off);
}

check('device name sanitised and capped', sanitizeDeviceName('a\u0007b' + 'x'.repeat(100)).length === 60 && !sanitizeDeviceName('a\u0007b').includes('\u0007'));

// ===========================================================================
// RA-3 — one blocker, a set of reasons (R16)
// ===========================================================================
{
  let r = new Set<PowerReason>();
  check('no reason -> not wanted', !blockerWanted(r));
  r = withReason(r, 'remote-access', true);
  check('remote access alone -> wanted', blockerWanted(r));
  r = withReason(r, 'telegram', true);
  r = withReason(r, 'telegram', false);
  check('telegram stopping does not release while remote access holds it', blockerWanted(r));
  r = withReason(r, 'remote-access', false);
  check('last reason gone -> released', !blockerWanted(r));
  const frozen = new Set<PowerReason>(['telegram']);
  withReason(frozen, 'remote-access', true);
  check('withReason does not mutate its input', frozen.size === 1);
}

// ===========================================================================
// R17a — the reboot race: naby starts before Tailscale, nobody opens Settings
// ===========================================================================
//
// The real controller, with `electron` swapped for a stub by a resolve hook
// (the controller only touches app/powerMonitor/powerSaveBlocker), a fake
// Tailscale CLI and a fake clock for the watch timer.
{
  const { register } = await import('node:module');
  const stub =
    'export const app={getLoginItemSettings:()=>({openAtLogin:false}),setLoginItemSettings(){}};' +
    'export const powerSaveBlocker={start:()=>1,stop(){},isStarted:()=>false};' +
    'export const powerMonitor={on(){},removeListener(){},isOnBatteryPower:()=>false};' +
    'export default {};';
  const hooks = `export async function resolve(s,c,n){ if(s==='electron') return {url:'data:text/javascript,'+encodeURIComponent(${JSON.stringify(stub)}),shortCircuit:true}; return n(s,c); }`;
  register('data:text/javascript,' + encodeURIComponent(hooks));
  const { createRemoteAccess } = await import('../../electron/remote-access.js');
  const watchMod = await import('../../electron/remote-access-watch.js');
  const { nextWatchDelay, REMOTE_HEALTH_MS, REMOTE_RETRY_FIRST_MS, REMOTE_RETRY_MAX_MS } = watchMod;

  // -- pure backoff -----------------------------------------------------------
  const delays = [0, 1, 2, 3, 4, 5, 30].map((f) => nextWatchDelay({ enabled: true, live: false, failures: f }));
  check('watch: retries back off 10s, 20s, 40s, 80s, then 2 min', JSON.stringify(delays) === JSON.stringify([10_000, 20_000, 40_000, 80_000, 120_000, 120_000, 120_000]), delays);
  check('watch: serving -> 5 min health check', nextWatchDelay({ enabled: true, live: true, failures: 3 }) === REMOTE_HEALTH_MS);
  check('watch: switched off -> no timer', nextWatchDelay({ enabled: false, live: false, failures: 0 }) === undefined);
  check('watch: constants', REMOTE_RETRY_FIRST_MS === 10_000 && REMOTE_RETRY_MAX_MS === 120_000);

  // -- fake world ---------------------------------------------------------------
  const PORT = 55_555;
  const OLD_PORT = 40_000; // the previous launch's port, left in serve by the reboot
  const ts = { running: false, servePort: OLD_PORT as number | undefined, statusFailsOnce: 0 };
  const serveCalls: string[][] = [];
  const run = async (_cli: string, args: string[]) => {
    if (args[0] === 'status') {
      if (ts.statusFailsOnce > 0) {
        ts.statusFailsOnce--;
        return { ok: false, stdout: '', stderr: '', timedOut: true };
      }
      return ts.running
        ? { ok: true, stdout: STATUS_OK, stderr: '' }
        : { ok: false, stdout: '', stderr: 'failed to connect to local tailscaled' };
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      const host = 'office.tail1234.ts.net';
      const json =
        ts.servePort === undefined
          ? '{}'
          : JSON.stringify({ TCP: { '8443': { HTTPS: true } }, Web: { [`${host}:8443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${ts.servePort}` } } } } });
      return { ok: true, stdout: json, stderr: '' };
    }
    if (args[0] === 'serve') {
      serveCalls.push(args);
      if (!ts.running) return { ok: false, stdout: '', stderr: 'not running' };
      const target = args[args.length - 1]!;
      ts.servePort = Number(target.split(':').pop());
      return { ok: true, stdout: '', stderr: '' };
    }
    return { ok: false, stdout: '', stderr: 'unexpected' };
  };

  let remote: unknown;
  let severed = 0;
  const server = {
    port: PORT,
    guard: {
      remoteConfig: () => remote,
      loadDevices() {},
      listDevices: () => [],
      cancelDevicePairCodes() {},
    },
    setRemote(cfg: unknown) {
      remote = cfg;
      if (!cfg) severed++;
    },
  };

  type Pending = { fn: () => void; at: number; id: number };
  let now = 0;
  let nextId = 1;
  let pending: Pending[] = [];
  const timers = {
    set: (fn: () => void, ms: number) => {
      const t = { fn, at: now + ms, id: nextId++ };
      pending.push(t);
      return t.id;
    },
    clear: (h: unknown) => {
      pending = pending.filter((t) => t.id !== h);
    },
  };
  const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };
  const nextDelay = () => (pending.length === 1 ? pending[0]!.at - now : pending.length === 0 ? undefined : -1);
  const advance = async (ms: number) => {
    now += ms;
    for (;;) {
      const due = pending.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      pending = pending.filter((t) => t !== due);
      due.fn();
      await settle();
    }
    await settle();
  };

  const audits: Array<Record<string, unknown>> = [];
  const settings = new Map<string, string>([['remoteAccess.enabled', '1']]);
  const ra = createRemoteAccess({
    server: server as never,
    openStore: async () => ({ getSetting: (k: string) => settings.get(k), setSetting: (k: string, v: string) => void settings.set(k, v) }),
    blocker: { want() {}, held: () => true, reasons: () => [], dispose() {} },
    log: () => {},
    audit: (e) => void audits.push({ ...e }),
    devices: { onDevicesChanged() {}, flush: async () => {} } as never,
    run,
    platform: 'linux',
    findCli: () => '/fake/tailscale',
    timers,
  });
  await settle();

  check('boot before Tailscale: not serving, serve still at the old port', remote === undefined && ts.servePort === OLD_PORT, { remote, port: ts.servePort });
  check('boot before Tailscale: a retry is planned in 10s (no Settings needed)', nextDelay() === 10_000, nextDelay());
  check('boot failure is in the activity log with its reason', audits.some((a) => a.op === 'serve_failed' && a.reason === 'boot'), audits);

  await advance(10_000);
  check('Tailscale still starting: next retry in 20s', remote === undefined && nextDelay() === 20_000, nextDelay());

  ts.running = true; // the Tailscale app finished connecting
  await advance(20_000);
  check('Tailscale up: serve re-pointed at THIS launch port', ts.servePort === PORT, ts.servePort);
  check('Tailscale up: the remote path opens on its own', remote !== undefined);
  check('recovery logged (serve_set reason watch, serve_recovered)', audits.some((a) => a.op === 'serve_set' && a.reason === 'watch') && audits.some((a) => a.op === 'serve_recovered'), audits);
  check('serving: next look is the 5-min health check', nextDelay() === REMOTE_HEALTH_MS, nextDelay());

  // Tailscale reset its serve config underneath us.
  const severedBefore = severed;
  ts.servePort = undefined;
  await advance(REMOTE_HEALTH_MS);
  check('health check: a vanished serve entry is put back', ts.servePort === PORT, ts.servePort);
  check('health check: re-pointing does not cut open connections', severed === severedBefore && remote !== undefined);

  // One slow `tailscale status` must not sever everyone.
  ts.statusFailsOnce = 1;
  await advance(REMOTE_HEALTH_MS);
  check('health check: one failed probe keeps the path open', remote !== undefined && severed === severedBefore);
  check('health check: and looks again in 10s', nextDelay() === 10_000, nextDelay());
  await advance(10_000);
  check('health check: probe fine again -> still open, back to 5 min', remote !== undefined && nextDelay() === REMOTE_HEALTH_MS, nextDelay());

  // Tailscale really went away: two looks agree -> close.
  ts.running = false;
  await advance(REMOTE_HEALTH_MS);
  check('Tailscale gone: first look keeps it open', remote !== undefined);
  await advance(10_000);
  check('Tailscale gone: second look closes the path', remote === undefined && severed === severedBefore + 1);
  check('Tailscale gone: retries resume with backoff', (nextDelay() ?? 0) >= 10_000 && (nextDelay() ?? 0) <= REMOTE_RETRY_MAX_MS, nextDelay());
  ts.running = true;
  await advance(REMOTE_RETRY_MAX_MS);
  check('Tailscale back: open again without user action', remote !== undefined);

  await ra.setEnabled(false);
  await settle();
  check('switched off: no timer left', pending.length === 0, pending.length);
  await ra.setEnabled(true);
  await settle();
  await ra.dispose();
  check('dispose: no timer left', pending.length === 0, pending.length);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
