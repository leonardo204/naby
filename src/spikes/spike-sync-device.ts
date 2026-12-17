// src/spikes/spike-sync-device.ts
//
// SPIKE-SYNC-DEVICE — signing in and registering devices (plan-naby 2.2;
// skill-hub-sync §4, §9.1–9.2), against the fake Skill Hub:
//
//   (a1) a real loopback sign-in: browser → fake authorize → 127.0.0.1 callback
//        → code exchange with PKCE and the resource;
//   (a2) metadata naming another issuer, or endpoints on another origin, and a
//        callback with a wrong state or iss, are all refused;
//   (a3) refresh is single-flight; the rotated refresh token is saved before
//        use; a network failure keeps the tokens; a dead grant or a failed save
//        asks for a new sign-in;
//   (d1) a second device joins with the registration code, a third with the
//        recovery code; all three hold the same keys and can read each other;
//   (d2) a server that swaps the new device's public key, the wrapped keys, or
//        the recovery-wrapped keys is refused by the devices;
//   (d3) signing in again on the same device resumes it without approval;
//   (d4) revoking a device cuts it off; the others take the new keys and keep
//        reading the old data;
//   (d5) the database sync wrote holds no token, device secret or key.
//
// Run: npm run spike:sync-device

import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../runtime/store/sqlite-store.js';
import { SyncClient, SyncApiError } from '../runtime/sync/client.js';
import {
  checkCallback,
  discover,
  loopbackLogin,
  SKILL_HUB_SYNC,
  SyncAuthError,
  TokenKeeper,
  type AuthServerMeta,
  type SyncTokens,
} from '../runtime/sync/auth.js';
import { b64u, formatCode, importPrivateKey, newDeviceKeyPair, newKeyBundle, newRegistrationCode, parseKeyBundle, recoveryMaterial, wrapKeys } from '../runtime/sync/crypto.js';
import {
  approveDevice,
  createFirstDevice,
  prepareFirstDevice,
  receiveApproval,
  recoverDevice,
  refreshKeys,
  requestDevice,
  revokeDevice,
  submitPairingCode,
  SyncDeviceError,
  type SyncSecrets,
} from '../runtime/sync/device.js';
import { FakeSyncServer } from '../runtime/sync/fake-server.js';
import { SyncRunner } from '../runtime/sync/runner.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });
const kindOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof SyncAuthError || e instanceof SyncDeviceError) return e.kind;
    if (e instanceof SyncApiError) return `${e.status}:${e.code}`;
    return e instanceof Error ? e.message : String(e);
  }
};

const BASE = SKILL_HUB_SYNC.apiBase;

/** A device: its vault (in memory here) and a client using its tokens. */
function deviceOn(server: FakeSyncServer, token: string) {
  const vault: SyncSecrets = { v: 1, tokens: { accessToken: token, expiresAt: Date.now() + 3600_000 } };
  const client = new SyncClient({ baseUrl: BASE, fetch: server.fetch, getToken: async () => vault.tokens!.accessToken });
  return { vault, client };
}

async function main() {
  // (a1) loopback sign-in
  {
    const server = new FakeSyncServer();
    const tokens = await loopbackLogin({
      fetch: server.fetch,
      cfg: SKILL_HUB_SYNC,
      openBrowser: async (url) => {
        const back = server.authorize(url, 'u1');
        await fetch(back); // the browser following the redirect to the loopback
      },
      timeoutMs: 10_000,
    });
    const client = new SyncClient({ baseUrl: BASE, fetch: server.fetch, getToken: async () => tokens.accessToken });
    const acct = await client.account();
    record(
      '(a1) a loopback sign-in returns tokens the sync API accepts',
      !!tokens.refreshToken && acct.user_id === 'u1' && acct.exists === false,
      `user=${acct.user_id} refresh=${!!tokens.refreshToken}`,
    );
  }

  // (a4) Skill Hub's rules (2026-12-17): resource required on the authorization
  // request, offline_access required for a refresh token, iss on every answer;
  // and a local Skill Hub at another issuer works.
  {
    const server = new FakeSyncServer();
    const login = (cfg: typeof SKILL_HUB_SYNC, s = server) =>
      loopbackLogin({ fetch: s.fetch, cfg, openBrowser: async (url) => void (await fetch(s.authorize(url, 'u1'))), timeoutMs: 10_000 });
    const noResource = await kindOf(
      loopbackLogin({
        fetch: server.fetch,
        cfg: SKILL_HUB_SYNC,
        openBrowser: async (url) => {
          const u = new URL(url);
          u.searchParams.delete('resource');
          await fetch(server.authorize(u.toString(), 'u1'));
        },
        timeoutMs: 10_000,
      }),
    );
    const noOffline = await login({ ...SKILL_HUB_SYNC, scope: 'naby_sync' });
    const local = new FakeSyncServer();
    local.oauth.issuer = 'http://127.0.0.1:54390';
    const localCfg = { ...SKILL_HUB_SYNC, issuer: 'http://127.0.0.1:54390', resource: 'http://127.0.0.1:54390/api/naby', apiBase: 'http://127.0.0.1:54390/api/naby/v1' };
    const localTokens = await login(localCfg, local);
    const localAcct = await new SyncClient({ baseUrl: localCfg.apiBase, fetch: local.fetch, getToken: async () => localTokens.accessToken }).account();
    record(
      '(a4) no resource is refused (invalid_target, with iss); no offline_access means no refresh token; a local Skill Hub at 127.0.0.1:54390 works',
      noResource === 'denied' && !noOffline.refreshToken && !!localTokens.refreshToken && localAcct.user_id === 'u1',
      `noResource=${noResource} refreshWithoutOffline=${!!noOffline.refreshToken} local=${localAcct.user_id}`,
    );
  }

  // (a2) issuer and callback checks
  {
    const wrongIssuer = new FakeSyncServer();
    wrongIssuer.oauth.tamperMeta = (m) => ({ ...m, issuer: 'https://evil.example' });
    const offOrigin = new FakeSyncServer();
    offOrigin.oauth.tamperMeta = (m) => ({ ...m, token_endpoint: 'https://evil.example/token' });
    const meta: AuthServerMeta = {
      issuer: SKILL_HUB_SYNC.issuer,
      authorization_endpoint: `${SKILL_HUB_SYNC.issuer}/oauth/authorize`,
      token_endpoint: `${SKILL_HUB_SYNC.issuer}/oauth/token`,
      authorization_response_iss_parameter_supported: true,
    };
    const cb = (q: string) => kindOf(Promise.resolve().then(() => checkCallback(new URLSearchParams(q), { state: 's1', meta })));
    const r = {
      issuer: await kindOf(discover(wrongIssuer.fetch, SKILL_HUB_SYNC)),
      origin: await kindOf(discover(offOrigin.fetch, SKILL_HUB_SYNC)),
      state: await cb(`code=c&state=s2&iss=${SKILL_HUB_SYNC.issuer}`),
      iss: await cb('code=c&state=s1&iss=https://evil.example'),
      noIss: await cb('code=c&state=s1'),
      good: await cb(`code=c&state=s1&iss=${SKILL_HUB_SYNC.issuer}`),
    };
    record(
      '(a2) a different issuer, an endpoint elsewhere, a wrong state or iss, or a missing iss are refused',
      r.issuer === 'issuer' && r.origin === 'issuer' && r.state === 'state' && r.iss === 'issuer' && r.noIss === 'issuer' && r.good === 'ok',
      JSON.stringify(r),
    );
  }

  // (a3) the token keeper
  {
    const server = new FakeSyncServer();
    const first = await loopbackLogin({
      fetch: server.fetch,
      cfg: SKILL_HUB_SYNC,
      openBrowser: async (url) => void (await fetch(server.authorize(url, 'u1'))),
    });
    let stored: SyncTokens | undefined = { ...first, expiresAt: 0 }; // expired
    let saves = 0;
    let relogins = 0;
    let failSave = false;
    const tokenCalls = () => server.log.filter((l) => l.path === '/oauth/token').length;
    const keeper = new TokenKeeper({
      fetch: server.fetch,
      cfg: SKILL_HUB_SYNC,
      load: async () => stored,
      save: async (t) => {
        if (failSave) throw new Error('disk full');
        saves++;
        stored = t;
      },
      onRelogin: async () => {
        relogins++;
        stored = undefined;
      },
    });
    const before = tokenCalls();
    const got = await Promise.all([keeper.accessToken(), keeper.accessToken(), keeper.accessToken()]);
    const singleFlight = tokenCalls() - before === 1 && new Set(got).size === 1 && saves === 1 && stored!.refreshToken !== first.refreshToken;
    // Network down: tokens kept, no relogin.
    stored = { ...stored!, expiresAt: 0 };
    server.tokenEndpointDown = true;
    const down = await kindOf(keeper.accessToken());
    const kept = !!stored && relogins === 0;
    server.tokenEndpointDown = false;
    // The rotated token could not be saved: relogin.
    failSave = true;
    const failed = await kindOf(keeper.accessToken());
    const afterFail = relogins === 1 && stored === undefined;
    failSave = false;
    // A dead grant (reused refresh token): relogin.
    stored = { ...first, expiresAt: 0 }; // first refresh token was already rotated
    const dead = await kindOf(keeper.accessToken());
    record(
      '(a3) one refresh for three callers, saved before use; network down keeps tokens; unsaved or dead tokens ask for sign-in',
      singleFlight && down === 'network' && kept && failed === 'relogin' && afterFail && dead === 'relogin' && relogins === 2,
      `singleFlight=${singleFlight} down=${down} kept=${kept} failedSave=${failed} dead=${dead} relogins=${relogins}`,
    );
  }

  // (d1)–(d5) devices
  const server = new FakeSyncServer();
  const A = deviceOn(server, server.issueToken('u1'));
  const B = deviceOn(server, server.issueToken('u1'));
  const C = deviceOn(server, server.issueToken('u1'));
  // A: first device
  A.vault.setup = prepareFirstDevice();
  const recoveryCode = A.vault.setup.recoveryCode;
  const madeA = await createFirstDevice(A.client, A.vault.setup, { name: 'Office Mac', platform: 'darwin' });
  Object.assign(A.vault, { userId: madeA.userId, device: madeA.device, keys: madeA.keys });
  delete A.vault.setup;
  // B: pairing
  B.vault.userId = 'u1';
  B.vault.device = await requestDevice(B.client, { name: 'Home PC', platform: 'win32' });
  const code = newRegistrationCode(); // shown on A
  const early = await kindOf(approveDevice(A.client, A.vault, B.vault.device.id, code)); // B has not typed it yet
  await submitPairingCode(B.client, B.vault, formatCode(code).toLowerCase());
  const notYet = await kindOf(receiveApproval(B.client, B.vault, code));
  await approveDevice(A.client, A.vault, B.vault.device.id, code);
  B.vault.keys = await receiveApproval(B.client, B.vault, code);
  B.vault.device.status = 'active';
  // C: recovery code
  C.vault.userId = 'u1';
  C.vault.device = await requestDevice(C.client, { name: 'Laptop', platform: 'linux' });
  C.vault.keys = await recoverDevice(C.client, C.vault, recoveryCode);
  C.vault.device.status = 'active';
  const same = (x: SyncSecrets, y: SyncSecrets) => parseKeyBundle(x.keys!).idKey.equals(parseKeyBundle(y.keys!).idKey);
  // Data written by A readable by B and C.
  const dir = mkdtempSync(join(tmpdir(), 'naby-spike-syncdev-'));
  const stores = ['A', 'B', 'C'].map((n) => new SqliteStore({ path: join(dir, `${n}.db`) }));
  const runners = [A, B, C].map(
    (d, i) =>
      new SyncRunner({
        store: stores[i]!,
        client: d.client,
        keys: parseKeyBundle(d.vault.keys!),
        userId: 'u1',
        env: { isRunning: () => false, projectInfo: () => ({ excluded: false, chatOnly: false }) },
      }),
  );
  const sid = stores[0]!.createSession('p', 'Shared', undefined).sessionId;
  stores[0]!.appendMessage(sid, { role: 'user', content: 'hello from A' } as never);
  stores[0]!.appendMessage(sid, { role: 'assistant', content: 'hi' } as never);
  await runners[0]!.runOnce();
  await runners[1]!.runOnce();
  await runners[2]!.runOnce();
  record(
    '(d1) B joins with the registration code, C with the recovery code; all hold the same keys and read A\'s conversation',
    early === 'waiting' && notYet === 'waiting' && same(A.vault, B.vault) && same(A.vault, C.vault) &&
      stores[1]!.syncReadMessages(sid).length === 2 && stores[2]!.syncReadMessages(sid).length === 2,
    `early=${early} notYet=${notYet} B=${stores[1]!.syncReadMessages(sid).length} C=${stores[2]!.syncReadMessages(sid).length}`,
  );

  // (d2) a dishonest server
  {
    const evilKeys = newKeyBundle();
    const evil = newDeviceKeyPair();
    // 1. The server swaps the new device's public key for its own.
    const D = deviceOn(server, server.issueToken('u1'));
    D.vault.userId = 'u1';
    D.vault.device = await requestDevice(D.client, { name: 'D', platform: 'darwin' });
    const codeD = newRegistrationCode();
    await submitPairingCode(D.client, D.vault, codeD);
    server.tamper('u1', (a) => {
      a.devices.get(D.vault.device!.id)!.publicKey = evil.publicKey;
    });
    const swappedKey = await kindOf(approveDevice(A.client, A.vault, D.vault.device.id, codeD));
    // 2. The server swaps the wrapped keys on the way to the new device.
    const E = deviceOn(server, server.issueToken('u1'));
    E.vault.userId = 'u1';
    E.vault.device = await requestDevice(E.client, { name: 'E', platform: 'darwin' });
    const codeE = newRegistrationCode();
    await submitPairingCode(E.client, E.vault, codeE);
    await approveDevice(A.client, A.vault, E.vault.device.id, codeE);
    server.tamper('u1', (a) => {
      const d = a.devices.get(E.vault.device!.id)!;
      d.wrappedKeys = wrapKeys(evilKeys, readPub(E.vault));
    });
    const swappedWrap = await kindOf(receiveApproval(E.client, E.vault, codeE));
    // 3. The server forges the recovery-wrapped keys.
    const F = deviceOn(server, server.issueToken('u1'));
    F.vault.userId = 'u1';
    F.vault.device = await requestDevice(F.client, { name: 'F', platform: 'darwin' });
    let saved = '';
    server.tamper('u1', (a) => {
      saved = a.recovery.wrappedKeys;
      // The server knows the recovery PUBLIC key, so it can seal its own keys to it.
      const recPub = recoveryPublicOf(recoveryCode);
      a.recovery.wrappedKeys = wrapKeys(evilKeys, recPub);
    });
    const forgedRecovery = await kindOf(recoverDevice(F.client, F.vault, recoveryCode));
    server.tamper('u1', (a) => {
      a.recovery.wrappedKeys = saved;
    });
    record(
      '(d2) a swapped device key, swapped wrapped keys and forged recovery keys are all refused',
      swappedKey === 'tampered' && swappedWrap === 'tampered' && forgedRecovery.startsWith('recovery keys'),
      `swappedKey=${swappedKey} swappedWrap=${swappedWrap} forgedRecovery=${forgedRecovery}`,
    );
  }

  // (d3) signing in again on the same device
  {
    const fresh = server.issueToken('u1'); // a new login family, as after sign-out
    const again = new SyncClient({ baseUrl: BASE, fetch: server.fetch, getToken: async () => fresh });
    const before = await kindOf(again.changes(0));
    const resumed = await again.resumeDevice(B.vault.device!.id, B.vault.device!.secret);
    const after = await kindOf(again.changes(0));
    const wrongSecret = await kindOf(
      new SyncClient({ baseUrl: BASE, fetch: server.fetch, getToken: async () => server.issueToken('u1') }).resumeDevice(B.vault.device!.id, 'nope'),
    );
    record(
      '(d3) a new sign-in on B resumes B with its device secret, without approval; a wrong secret does not',
      before === '403:device_unregistered' && resumed.status === 'active' && after === 'ok' && wrongSecret === '403:device_unregistered',
      `before=${before} resumed=${resumed.status} after=${after} wrongSecret=${wrongSecret}`,
    );
  }

  // (d4) revoke C
  {
    A.vault.keys = await revokeDevice(A.client, A.vault, C.vault.device!.id);
    const cCut = await kindOf(C.client.changes(0));
    // B still has v1 keys: its next upload is refused as stale, it refreshes.
    stores[1]!.appendMessage(sid, { role: 'user', content: 'after revoke' } as never);
    stores[1]!.appendMessage(sid, { role: 'assistant', content: 'ok' } as never);
    const stale = (await runners[1]!.runOnce()).staleKey;
    B.vault.keys = await refreshKeys(B.client, B.vault);
    const runnerB2 = new SyncRunner({
      store: stores[1]!,
      client: B.client,
      keys: parseKeyBundle(B.vault.keys),
      userId: 'u1',
      env: { isRunning: () => false, projectInfo: () => ({ excluded: false, chatOnly: false }) },
    });
    await runnerB2.runOnce();
    const runnerA2 = new SyncRunner({
      store: stores[0]!,
      client: A.client,
      keys: parseKeyBundle(A.vault.keys),
      userId: 'u1',
      env: { isRunning: () => false, projectInfo: () => ({ excluded: false, chatOnly: false }) },
    });
    await runnerA2.runOnce();
    // A server-made "new" bundle that does not continue the old one is refused.
    server.tamper('u1', (a) => {
      a.devices.get(B.vault.device!.id)!.wrappedKeys = wrapKeys(newKeyBundle(), readPub(B.vault));
    });
    const fakeRefresh = await kindOf(refreshKeys(B.client, B.vault));
    record(
      '(d4) the revoked device is cut off; B is told its key is stale, takes the new keys and syncs; A reads it; a non-continuing bundle is refused',
      cCut === '410:device_revoked' && stale && stores[0]!.syncReadMessages(sid).length === 4 &&
        parseKeyBundle(B.vault.keys).dataKeys.size === 2 && fakeRefresh === 'tampered',
      `cCut=${cCut} stale=${stale} A=${stores[0]!.syncReadMessages(sid).length} fakeRefresh=${fakeRefresh}`,
    );
  }

  // (d6) behaviour agreed with Skill Hub (contract 0.3.2)
  {
    // A fresh account: the attempts above already used this hour's tries.
    const server2 = new FakeSyncServer();
    const first = deviceOn(server2, server2.issueToken('u2'));
    first.vault.setup = prepareFirstDevice();
    await createFirstDevice(first.client, first.vault.setup, { name: 'X', platform: 'darwin' });
    const G = deviceOn(server2, server2.issueToken('u2'));
    G.vault.userId = 'u2';
    G.vault.device = await requestDevice(G.client, { name: 'G', platform: 'darwin' });
    const wrong = recoveryMaterial(newRecoveryCodeForTest());
    const codes: string[] = [];
    let action = '';
    for (let i = 0; i < 6; i++) {
      try {
        await (i % 2 === 0 ? G.client.recoveryOpen(wrong.auth) : G.client.recoveryActivate({ recovery_auth: wrong.auth, wrapped_keys: 'x', key_version: 1 }));
        codes.push('ok');
      } catch (e) {
        if (e instanceof SyncApiError) {
          codes.push(`${e.status}:${e.code}`);
          if (i === 0) action = e.action;
        }
      }
    }
    const acct = await first.client.account();
    record(
      '(d6) a wrong recovery code is 403 recovery_denied (not a reason to stop sync); open and activate count one each, 5 an hour; epoch is a string',
      codes.slice(0, 5).every((c) => c === '403:recovery_denied') && codes[5] === '429:rate_limited' && action === 'fail' && typeof acct.epoch === 'string',
      `codes=${codes.join(',')} action=${action} epoch=${typeof acct.epoch}`,
    );
  }

  // (d7) a revoked device, over time: 410 while its token lives, then 401,
  // then 410 again when it signs in and tries to resume.
  {
    const s3 = new FakeSyncServer();
    const X = deviceOn(s3, s3.issueToken('u3'));
    X.vault.setup = prepareFirstDevice();
    const madeX = await createFirstDevice(X.client, X.vault.setup, { name: 'X', platform: 'darwin' });
    Object.assign(X.vault, { userId: madeX.userId, device: madeX.device, keys: madeX.keys });
    const Y = deviceOn(s3, s3.issueToken('u3'));
    Y.vault.userId = 'u3';
    Y.vault.device = await requestDevice(Y.client, { name: 'Y', platform: 'win32' });
    const c3 = newRegistrationCode();
    await submitPairingCode(Y.client, Y.vault, c3);
    await approveDevice(X.client, X.vault, Y.vault.device.id, c3);
    Y.vault.keys = await receiveApproval(Y.client, Y.vault, c3);
    X.vault.keys = await revokeDevice(X.client, X.vault, Y.vault.device.id);
    const whileValid = await kindOf(Y.client.changes(0));
    s3.expireAccessTokens();
    const afterExpiry = await kindOf(Y.client.changes(0));
    const again = new SyncClient({ baseUrl: BASE, fetch: s3.fetch, getToken: async () => tok3 });
    const tok3 = s3.issueToken('u3');
    const resume = await kindOf(again.resumeDevice(Y.vault.device.id, Y.vault.device.secret));
    record(
      '(d7) a revoked device gets 410 device_revoked while its token lives, 401 after, and 410 again when it signs in and resumes',
      whileValid === '410:device_revoked' && afterExpiry === '401:invalid_token' && resume === '410:device_revoked',
      `whileValid=${whileValid} afterExpiry=${afterExpiry} resume=${resume}`,
    );
  }

  // (d5) nothing secret in the databases
  {
    for (const s of stores) s.close();
    const secrets = [A, B, C].flatMap((d) => [d.vault.tokens?.accessToken ?? '', d.vault.device?.secret ?? '', d.vault.device?.privateKey ?? '', ...(d.vault.keys ? keyStrings(d.vault.keys) : [])]).filter(Boolean);
    const found = ['A', 'B', 'C'].flatMap((n) => {
      const bytes = readFileSync(join(dir, `${n}.db`)).toString('latin1');
      return secrets.filter((x) => bytes.includes(x)).map((x) => `${n}:${x.slice(0, 6)}`);
    });
    record(
      '(d5) no token, device secret, private key or data key is in any sync database',
      found.length === 0 && secrets.length >= 9,
      `checked ${secrets.length} secrets; found=${found.join(',') || 'none'}`,
    );
  }

  console.log('\n=== SPIKE-SYNC-DEVICE — sign-in and device registration ===\n');
  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  console.log(`\nSPIKE-SYNC-DEVICE: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
  process.exit(allPass ? 0 : 1);
}

function newRecoveryCodeForTest(): string {
  return '0'.repeat(32);
}
function readPub(s: SyncSecrets): string {
  return importPrivateKey(s.device!.privateKey).publicKey;
}
function recoveryPublicOf(code: string): string {
  return recoveryMaterial(code).keyPair.publicKey;
}
function keyStrings(serialized: string): string[] {
  const k = parseKeyBundle(serialized);
  return [b64u.enc(k.idKey), ...[...k.dataKeys.values()].map((x) => b64u.enc(x))];
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
