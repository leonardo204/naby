// src/spikes/spike-sync-crypto.ts
//
// SPIKE-SYNC-CRYPTO — the crypto and id rules of device sync (skill-hub-sync
// §4.2, §9; plan-naby 2.1). node:crypto only; no network, no database.
//
// Run: npm run spike:sync-crypto

import {
  approvalMac,
  formatCode,
  itemId,
  macEquals,
  newDeviceKeyPair,
  newKeyBundle,
  newRecoveryCode,
  newRegistrationCode,
  normalizeCode,
  openData,
  pairingProof,
  recoveryMaterial,
  rotateDataKey,
  sealData,
  unwrapKeys,
  wrapKeys,
  exportPrivateKey,
  importPrivateKey,
} from '../runtime/sync/crypto.js';
import { chunkList, cutChunks, rowsHash, CHUNK_TARGET_BYTES } from '../runtime/sync/codec.js';
import { gitCommonId, normalizeGitRemote } from '../runtime/sync/project-map.js';
import { mergeMeta, relate } from '../runtime/sync/merge.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });
const throws = (fn: () => unknown) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

// (c1) data round trip, and the AAD binds user, item, key version and rev
{
  const k = newKeyBundle();
  const ctx = { userId: 'u1', id: 'a'.repeat(64), rev: 3 };
  const { data, keyVersion } = sealData(k, ctx, Buffer.from('hello'));
  const back = openData(k, { ...ctx, keyVersion }, data).toString();
  const wrongUser = throws(() => openData(k, { ...ctx, userId: 'u2', keyVersion }, data));
  const wrongItem = throws(() => openData(k, { ...ctx, id: 'b'.repeat(64), keyVersion }, data));
  const wrongRev = throws(() => openData(k, { ...ctx, rev: 4, keyVersion }, data));
  const again = sealData(k, ctx, Buffer.from('hello')).data;
  record(
    '(c1) data opens only with the same user, item and rev; every seal has a fresh nonce',
    back === 'hello' && wrongUser && wrongItem && wrongRev && again !== data,
    `back=${back} wrongUser=${wrongUser} wrongItem=${wrongItem} wrongRev=${wrongRev}`,
  );
}

// (c2) key rotation: new data uses the new key, old data still opens
{
  const k1 = newKeyBundle();
  const old = sealData(k1, { userId: 'u', id: 'c'.repeat(64), rev: 1 }, Buffer.from('old'));
  const k2 = rotateDataKey(k1);
  const fresh = sealData(k2, { userId: 'u', id: 'c'.repeat(64), rev: 2 }, Buffer.from('new'));
  record(
    '(c2) after rotation new data is sealed with v2 and v1 data still opens',
    fresh.keyVersion === 2 && openData(k2, { userId: 'u', id: 'c'.repeat(64), rev: 1, keyVersion: 1 }, old.data).toString() === 'old',
    `versions ${old.keyVersion}→${fresh.keyVersion}`,
  );
}

// (c3) key wrap to a device; another device cannot open it; private key export
{
  const k = newKeyBundle();
  const dev = newDeviceKeyPair();
  const other = newDeviceKeyPair();
  const w = wrapKeys(k, dev.publicKey);
  const back = unwrapKeys(w, importPrivateKey(exportPrivateKey(dev.privateKey)));
  record(
    '(c3) wrapped keys open on the device they were sealed to, not on another',
    back.idKey.equals(k.idKey) && back.dataKeys.get(1)!.equals(k.dataKeys.get(1)!) && throws(() => unwrapKeys(w, other)),
    `public key length ${dev.publicKey.length}`,
  );
}

// (c4) item ids: 64 hex, stable, and different per kind
{
  const k = newKeyBundle();
  const a = itemId(k, 'session', 's-1');
  record(
    '(c4) item ids are 64 lowercase hex, stable, and depend on kind and key',
    /^[0-9a-f]{64}$/.test(a) && a === itemId(k, 'session', 's-1') && a !== itemId(k, 'chunk', 's-1') && a !== itemId(newKeyBundle(), 'session', 's-1'),
    a.slice(0, 12),
  );
}

// (c5) registration code: 16 Crockford chars, forgiving input, proof and approval MACs
{
  const code = newRegistrationCode();
  const typed = formatCode(code).toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o');
  const f = { userId: 'u', deviceId: 'dev_1', newPublicKey: 'pk-new' };
  const p1 = pairingProof(code, f);
  const p2 = pairingProof(typed, f);
  const swapped = pairingProof(code, { ...f, newPublicKey: 'pk-attacker' });
  const mac = approvalMac(code, { ...f, approverPublicKey: 'pk-old', wrappedKeys: 'w' });
  const macSwapped = approvalMac(code, { ...f, approverPublicKey: 'pk-old', wrappedKeys: 'w2' });
  record(
    '(c5) a 16-char code survives case, dashes and look-alikes; a swapped key or wrap changes the MAC',
    code.length === 16 && /^[0-9A-HJKMNP-TV-Z]+$/.test(code) && macEquals(p1, p2) && !macEquals(p1, swapped) && !macEquals(mac, macSwapped) && normalizeCode(typed) === code,
    `code=${formatCode(code)} typed=${typed}`,
  );
}

// (c6) recovery code: 32 chars, deterministic material, wrong code differs
{
  const code = newRecoveryCode();
  const a = recoveryMaterial(code);
  const b = recoveryMaterial(formatCode(code).toLowerCase());
  const other = recoveryMaterial(newRecoveryCode());
  const k = newKeyBundle();
  const w = wrapKeys(k, a.keyPair.publicKey);
  record(
    '(c6) the recovery code always yields the same key pair and check value; the keys open with it',
    code.length === 32 && a.keyPair.publicKey === b.keyPair.publicKey && a.auth === b.auth && a.authHash !== a.auth &&
      other.keyPair.publicKey !== a.keyPair.publicKey && unwrapKeys(w, b.keyPair).idKey.equals(k.idKey),
    `code=${formatCode(code)}`,
  );
}

// (c7) git remotes: SSH and HTTPS spellings meet
{
  const forms = [
    'git@github.com:Org/Repo.git',
    'ssh://git@github.com/Org/Repo',
    'https://user:token@GitHub.com/Org/Repo.git/',
    'https://github.com:443/org/repo',
  ].map(normalizeGitRemote);
  const id1 = gitCommonId('github.com/org/repo', 'apps/web');
  const id2 = gitCommonId('github.com/org/repo', './apps/web/');
  record(
    '(c7) every spelling of one remote normalizes alike; the repo-relative path is part of the id',
    forms.every((f) => f === 'github.com/org/repo') && id1 === id2 && id1 !== gitCommonId('github.com/org/repo', ''),
    forms.join(' | '),
  );
}

// (c8) chunks: content-addressed, reused when unchanged, cut by size
{
  const rows = Array.from({ length: 5 }, (_, i) => ({ seq: i, role: i % 2 ? 'assistant' : 'user', payload: `{"m":${i}}` }));
  const first = chunkList(rows.slice(0, 3), []);
  const second = chunkList(rows, first.chunks);
  const big = cutChunks(Array.from({ length: 3 }, (_, i) => ({ seq: i, role: 'user', payload: 'x'.repeat(CHUNK_TARGET_BYTES / 2) })));
  record(
    '(c8) appending reuses the agreed chunk and adds one; large rows split into several chunks',
    second.chunks.length === 2 && second.chunks[0]!.hash === first.chunks[0]!.hash && second.fresh.length === 1 &&
      second.fresh[0]!.ref.from === 3 && big.length === 3 && rowsHash(rows.slice(0, 3)) === first.chunks[0]!.hash,
    `chunks=${second.chunks.length} big=${big.length}`,
  );
}

// (c9) merge: relation of transcripts and the three-way field merge
{
  const r = (n: number, tag = '') => Array.from({ length: n }, (_, i) => ({ seq: i, role: 'user', payload: `${i}${i >= 2 ? tag : ''}` }));
  const base = { providerId: 'p', title: 'T', createdAt: 1, lastUsedAt: 5, pinned: false, noLearn: false, fastGrowth: false };
  const merged = mergeMeta(base, { ...base, title: 'Mine', lastUsedAt: 9 }, { ...base, pinned: true, lastUsedAt: 7 });
  const both = mergeMeta(base, { ...base, title: 'Mine' }, { ...base, title: 'Theirs' });
  record(
    '(c9) diverged/ahead/same are told apart; one-sided edits merge, both-sided edits take the server',
    relate(r(3), r(3)).kind === 'same' && relate(r(4), r(3)).kind === 'local-ahead' && relate(r(2), r(4)).kind === 'remote-ahead' &&
      relate(r(4, 'a'), r(4, 'b')).kind === 'diverged' && merged.title === 'Mine' && merged.pinned === true && merged.lastUsedAt === 9 &&
      both.title === 'Theirs',
    `merged=${JSON.stringify(merged)}`,
  );
}

// (c10) wrapped_keys against Skill Hub's 64 KB limit: one data key per
// device removal, all kept (old data stays readable).
{
  const dev = newDeviceKeyPair();
  let k = newKeyBundle();
  k.recoveryMacKey = recoveryMaterial(newRecoveryCode()).macKey;
  const size = (b: typeof k) => wrapKeys(b, dev.publicKey).length;
  const one = size(k);
  for (let i = 0; i < 49; i++) k = rotateDataKey(k);
  const fifty = size(k);
  const perKey = (fifty - one) / 49;
  const maxVersions = Math.floor((64 * 1024 - one) / perKey) + 1;
  record(
    '(c10) wrapped_keys stays far under 64 KB: about 70 bytes per data key version',
    one < 400 && fifty < 8 * 1024 && maxVersions > 400,
    `1 version=${one} B, 50 versions=${fifty} B, ~${perKey.toFixed(0)} B per version, 64 KB holds ~${maxVersions} versions`,
  );
}

console.log('\n=== SPIKE-SYNC-CRYPTO — device sync crypto, ids and merge rules ===\n');
let allPass = true;
for (const c of checks) {
  if (!c.pass) allPass = false;
  console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
  console.log(`        evidence: ${c.evidence}`);
}
console.log(`\nSPIKE-SYNC-CRYPTO: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
process.exit(allPass ? 0 : 1);
