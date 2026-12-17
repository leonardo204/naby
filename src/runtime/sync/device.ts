// src/runtime/sync/device.ts
//
// REGISTERING DEVICES (skill-hub-sync §4.2, §4.3, §9.2; plan-naby 2.2).
//
// The server stores public keys and opaque wrapped keys and passes them on. It
// is not trusted to pass them on faithfully, so every step checks what it got:
//
//   * PAIRING: the approver shows a 16-char code that never reaches the server.
//     The new device proves the code over ITS public key (`proof`); the approver
//     checks that proof before wrapping keys to that key, and MACs what it sends
//     (`approval_mac`); the new device checks the MAC before using the keys, and
//     then finds its approver on the encrypted trust list. A server that swaps
//     either public key or the wrapped keys is refused on both sides.
//   * RECOVERY: the recovery-wrapped keys carry a MAC only the code (or a device
//     holding the bundle) can make, so the server cannot hand a recovering
//     device keys of its own.
//   * KEY REFRESH (after another device revoked one): the new bundle must keep
//     the item-id key and every old data key, which the server never had.
//   * REVOKE: new keys go only to devices on the trust list.

import type { SyncClient } from './client.js';
import { SYNC_FORMAT_VERSION, decodePlain, encodePlain, type TrustRecord } from './codec.js';
import {
  approvalMac,
  currentKeyVersion,
  exportPrivateKey,
  importPrivateKey,
  itemId,
  macEquals,
  newDeviceKeyPair,
  newKeyBundle,
  newRecoveryCode,
  openData,
  pairingProof,
  parseKeyBundle,
  recoveryMaterial,
  rotateDataKey,
  sealData,
  serializeKeyBundle,
  unwrapKeys,
  unwrapRecovery,
  wrapForRecovery,
  wrapKeys,
  type DeviceKeyPair,
  type SyncKeyBundle,
} from './crypto.js';
import type { SyncTokens } from './auth.js';

/** Everything secret a device keeps — in the safeStorage vault, never app.db. */
export type SyncSecrets = {
  v: 1;
  tokens?: SyncTokens;
  userId?: string;
  email?: string;
  device?: { id: string; secret: string; privateKey: string; status: 'pending' | 'active' };
  /** serializeKeyBundle() */
  keys?: string;
  /**
   * The first device's setup, kept until the user confirms the recovery code is
   * stored: if the app stops mid-setup, the same code is shown again, and an
   * account created with an unseen code can still be recovered.
   */
  setup?: { recoveryCode: string; keys: string; privateKey: string };
  /** Another device removed this one (410 device_revoked); shown until it asks to join again. */
  revokedAt?: number;
};

export class SyncDeviceError extends Error {
  constructor(
    readonly kind: 'tampered' | 'waiting' | 'state',
    message: string,
  ) {
    super(message);
    this.name = 'SyncDeviceError';
  }
}

export function deviceKeyPairOf(s: SyncSecrets): DeviceKeyPair {
  if (!s.device) throw new SyncDeviceError('state', 'no device');
  return importPrivateKey(s.device.privateKey);
}
export function keysOf(s: SyncSecrets): SyncKeyBundle {
  if (!s.keys) throw new SyncDeviceError('state', 'no keys');
  return parseKeyBundle(s.keys);
}

// ---------------------------------------------------------------------------
// The trust list
// ---------------------------------------------------------------------------

const trustId = (k: SyncKeyBundle) => itemId(k, 'trust', 'devices');

export async function readTrust(client: SyncClient, keys: SyncKeyBundle, userId: string): Promise<{ trust: TrustRecord; rev: number } | undefined> {
  const id = trustId(keys);
  const res = await client.getObjects([id]);
  const it = res.items[0];
  if (!it) return undefined;
  const plain = decodePlain(openData(keys, { userId, id, rev: it.rev, keyVersion: it.key_version }, it.data));
  if (plain.type !== 'trust') throw new SyncDeviceError('tampered', 'trust item is not a trust list');
  return { trust: plain, rev: it.rev };
}

export async function writeTrust(client: SyncClient, keys: SyncKeyBundle, userId: string, trust: TrustRecord, baseRev: number): Promise<void> {
  const id = trustId(keys);
  const { data, keyVersion } = sealData(keys, { userId, id, rev: baseRev + 1 }, encodePlain(trust));
  const r = (await client.putObjects([{ id, kind: 'record', base_rev: baseRev, key_version: keyVersion, data }])).results[0];
  if (r?.status !== 'ok') throw new SyncDeviceError('state', `trust list not saved: ${r?.status ?? 'no answer'}`);
}

async function updateTrust(
  client: SyncClient,
  keys: SyncKeyBundle,
  userId: string,
  change: (t: TrustRecord) => TrustRecord,
): Promise<TrustRecord> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await readTrust(client, keys, userId);
    if (!cur) throw new SyncDeviceError('tampered', 'the trust list is missing');
    const next = change(cur.trust);
    try {
      await writeTrust(client, keys, userId, next, cur.rev);
      return next;
    } catch (e) {
      if (attempt === 2) throw e;
    }
  }
  throw new SyncDeviceError('state', 'trust list not saved');
}

// ---------------------------------------------------------------------------
// First device
// ---------------------------------------------------------------------------

/** Prepare (or resume) the first device's setup. Store the result BEFORE `createFirstDevice`. */
export function prepareFirstDevice(prev?: SyncSecrets['setup']): NonNullable<SyncSecrets['setup']> {
  if (prev) return prev;
  const recoveryCode = newRecoveryCode();
  const keys = newKeyBundle();
  keys.recoveryMacKey = recoveryMaterial(recoveryCode).macKey;
  return { recoveryCode, keys: serializeKeyBundle(keys), privateKey: exportPrivateKey(newDeviceKeyPair().privateKey) };
}

export async function createFirstDevice(
  client: SyncClient,
  setup: NonNullable<SyncSecrets['setup']>,
  device: { name: string; platform: string },
): Promise<{ userId: string; device: NonNullable<SyncSecrets['device']>; keys: string }> {
  const acct = await client.account();
  const keys = parseKeyBundle(setup.keys);
  const kp = importPrivateKey(setup.privateKey);
  const rec = recoveryMaterial(setup.recoveryCode);
  const res = await client.createAccount({
    device: { ...device, public_key: kp.publicKey },
    wrapped_keys: wrapKeys(keys, kp.publicKey),
    recovery_public_key: rec.keyPair.publicKey,
    recovery_wrapped_keys: wrapForRecovery(keys, rec.keyPair.publicKey, rec.macKey),
    recovery_auth_hash: rec.authHash,
  });
  await writeTrust(
    client,
    keys,
    acct.user_id,
    { v: SYNC_FORMAT_VERSION, type: 'trust', devices: [{ id: res.device_id, publicKey: kp.publicKey }], recoveryPublicKey: rec.keyPair.publicKey },
    0,
  );
  return { userId: acct.user_id, device: { id: res.device_id, secret: res.device_secret, privateKey: setup.privateKey, status: 'active' }, keys: setup.keys };
}

// ---------------------------------------------------------------------------
// A new device
// ---------------------------------------------------------------------------

export async function requestDevice(
  client: SyncClient,
  device: { name: string; platform: string },
): Promise<NonNullable<SyncSecrets['device']>> {
  const kp = newDeviceKeyPair();
  const res = await client.registerDevice({ ...device, public_key: kp.publicKey });
  return { id: res.device_id, secret: res.device_secret, privateKey: exportPrivateKey(kp.privateKey), status: 'pending' };
}

/** The new device, after the user typed the code its approver shows. */
export async function submitPairingCode(client: SyncClient, s: SyncSecrets, code: string): Promise<void> {
  if (!s.device || !s.userId) throw new SyncDeviceError('state', 'no pending device');
  const kp = deviceKeyPairOf(s);
  await client.putProof(pairingProof(code, { userId: s.userId, deviceId: s.device.id, newPublicKey: kp.publicKey }));
}

/** The new device, waiting for its approver. Throws `waiting` until it has keys it trusts. */
export async function receiveApproval(client: SyncClient, s: SyncSecrets, code: string): Promise<string> {
  if (!s.device || !s.userId) throw new SyncDeviceError('state', 'no pending device');
  const me = await client.me();
  if (me.status !== 'active' || !me.wrapped_keys || !me.approver_public_key || !me.approval_mac) {
    throw new SyncDeviceError('waiting', 'not approved yet');
  }
  const kp = deviceKeyPairOf(s);
  const expect = approvalMac(code, {
    userId: s.userId,
    deviceId: s.device.id,
    newPublicKey: kp.publicKey,
    approverPublicKey: me.approver_public_key,
    wrappedKeys: me.wrapped_keys,
  });
  if (!macEquals(me.approval_mac, expect)) throw new SyncDeviceError('tampered', 'the approval does not match the code');
  const keys = unwrapKeys(me.wrapped_keys, kp);
  const t = await readTrust(client, keys, s.userId);
  const listed = (pub: string) => !!t?.trust.devices.some((d) => d.publicKey === pub);
  if (!t || !listed(me.approver_public_key) || !listed(kp.publicKey)) {
    throw new SyncDeviceError('tampered', 'the approver or this device is not on the trust list');
  }
  return serializeKeyBundle(keys);
}

/** The approving device: check the new device's proof, list it, wrap keys to it. */
export async function approveDevice(client: SyncClient, s: SyncSecrets, targetId: string, code: string): Promise<void> {
  if (!s.device || !s.userId) throw new SyncDeviceError('state', 'not registered');
  const keys = keysOf(s);
  const own = deviceKeyPairOf(s);
  const target = (await client.devices()).devices.find((d) => d.id === targetId);
  if (!target || target.status !== 'pending') throw new SyncDeviceError('state', 'no such pending device');
  if (!target.proof) throw new SyncDeviceError('waiting', 'the new device has not entered the code yet');
  const expect = pairingProof(code, { userId: s.userId, deviceId: target.id, newPublicKey: target.public_key });
  if (!macEquals(target.proof, expect)) throw new SyncDeviceError('tampered', 'the new device\'s proof does not match the code');
  await updateTrust(client, keys, s.userId, (t) => {
    if (!t.devices.some((d) => d.publicKey === own.publicKey)) throw new SyncDeviceError('tampered', 'this device is not on its own trust list');
    return { ...t, devices: [...t.devices.filter((d) => d.id !== target.id), { id: target.id, publicKey: target.public_key }] };
  });
  const wrapped = wrapKeys(keys, target.public_key);
  await client.approve(target.id, {
    wrapped_keys: wrapped,
    approver_public_key: own.publicKey,
    approval_mac: approvalMac(code, { userId: s.userId, deviceId: target.id, newPublicKey: target.public_key, approverPublicKey: own.publicKey, wrappedKeys: wrapped }),
    key_version: currentKeyVersion(keys),
  });
}

/** The new device, with the recovery code instead of an approver. */
export async function recoverDevice(client: SyncClient, s: SyncSecrets, recoveryCode: string): Promise<string> {
  if (!s.device || !s.userId) throw new SyncDeviceError('state', 'no pending device');
  const rec = recoveryMaterial(recoveryCode);
  const opened = await client.recoveryOpen(rec.auth);
  const keys = unwrapRecovery(opened.recovery_wrapped_keys, rec); // throws when forged
  const kp = deviceKeyPairOf(s);
  await client.recoveryActivate({ recovery_auth: rec.auth, wrapped_keys: wrapKeys(keys, kp.publicKey), key_version: currentKeyVersion(keys) });
  await updateTrust(client, keys, s.userId, (t) => {
    if (t.recoveryPublicKey !== rec.keyPair.publicKey) throw new SyncDeviceError('tampered', 'the trust list names another recovery key');
    return { ...t, devices: [...t.devices.filter((d) => d.id !== s.device!.id), { id: s.device!.id, publicKey: kp.publicKey }] };
  });
  return serializeKeyBundle(keys);
}

// ---------------------------------------------------------------------------
// Keys changed elsewhere; revoking
// ---------------------------------------------------------------------------

/** After another device revoked one: take the new bundle if it is a true successor. */
export async function refreshKeys(client: SyncClient, s: SyncSecrets): Promise<string> {
  const me = await client.me();
  if (!me.wrapped_keys) throw new SyncDeviceError('state', 'no keys for this device');
  const old = keysOf(s);
  const next = unwrapKeys(me.wrapped_keys, deviceKeyPairOf(s));
  const keeps = next.idKey.equals(old.idKey) && [...old.dataKeys].every(([v, k]) => next.dataKeys.get(v)?.equals(k));
  if (!keeps) throw new SyncDeviceError('tampered', 'the new keys do not continue the old ones');
  return serializeKeyBundle(next);
}

export async function revokeDevice(client: SyncClient, s: SyncSecrets, targetId: string): Promise<string> {
  if (!s.device || !s.userId) throw new SyncDeviceError('state', 'not registered');
  const keys = keysOf(s);
  if (!keys.recoveryMacKey) throw new SyncDeviceError('state', 'the key bundle has no recovery MAC key');
  const t = await readTrust(client, keys, s.userId);
  if (!t) throw new SyncDeviceError('tampered', 'the trust list is missing');
  const listed = new Map(t.trust.devices.map((d) => [d.id, d.publicKey]));
  const active = (await client.devices()).devices.filter((d) => d.status === 'active' && d.id !== targetId);
  const next = rotateDataKey(keys);
  const wrapped: Record<string, string> = {};
  for (const d of active) {
    // A device the server lists but the trust list does not is not given keys;
    // the server then refuses the revoke, which is the right outcome.
    if (listed.get(d.id) === d.public_key) wrapped[d.id] = wrapKeys(next, d.public_key);
  }
  await client.revoke(targetId, {
    base_key_version: currentKeyVersion(keys),
    device_wrapped_keys: wrapped,
    recovery_wrapped_keys: wrapForRecovery(next, t.trust.recoveryPublicKey, keys.recoveryMacKey),
  });
  await updateTrust(client, next, s.userId, (tr) => ({ ...tr, devices: tr.devices.filter((d) => d.id !== targetId) }));
  return serializeKeyBundle(next);
}

