// src/runtime/sync/crypto.ts
//
// THE CRYPTO OF DEVICE SYNC (skill-hub-sync §4.2, §9). node:crypto only; nothing
// here is home-made cryptography, only the composition of standard parts:
//
//   * DATA: gzip, then AES-256-GCM with a fresh 96-bit nonce. The authenticated
//     data binds the ciphertext to (user id, item id, key version, item rev), so
//     the server cannot move a blob to another item, user or version unnoticed.
//   * ITEM IDS: HMAC-SHA256 under the item-id key — the server sees 64 hex chars
//     and learns neither the kind nor the local identifier.
//   * KEY WRAP: the key bundle (item-id key + every data key) is sealed to a
//     device's X25519 public key: an ephemeral X25519 key, ECDH, HKDF-SHA256,
//     AES-256-GCM.
//   * REGISTRATION CODE: 16 Crockford base32 characters (80 bits), never sent to
//     the server. Both sides prove knowledge of it with HMAC-SHA256 over
//     length-prefixed fields (`proof`, `approval_mac`).
//   * RECOVERY CODE: 160 random bits. HKDF derives a recovery X25519 key pair and
//     a separate server check value (`recovery_auth`); the server keeps only the
//     SHA-256 of the check value.
//
// Binary values cross the wire as base64url (contract §9.1).

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const b64u = {
  enc: (b: Uint8Array): string => Buffer.from(b).toString('base64url'),
  dec: (s: string): Buffer => Buffer.from(s, 'base64url'),
};

/** The keys a registered device holds (in safeStorage, never in app.db). */
export type SyncKeyBundle = {
  /** HMAC key for item ids. Never rotated. */
  idKey: Buffer;
  /** Data keys by version; the highest is used to write. */
  dataKeys: Map<number, Buffer>;
  /**
   * The MAC key that authenticates the recovery-wrapped keys (derived from the
   * recovery code on the first device, carried in the bundle so any device can
   * re-wrap on revoke). Without it a server could seal ITS OWN keys to the
   * recovery public key — which it knows — and a recovering device would
   * accept them and upload everything readable by the server.
   */
  recoveryMacKey?: Buffer;
};

export function newKeyBundle(): SyncKeyBundle {
  return { idKey: randomBytes(32), dataKeys: new Map([[1, randomBytes(32)]]) };
}

export function currentKeyVersion(k: SyncKeyBundle): number {
  return Math.max(...k.dataKeys.keys());
}

/** A new data key after a device is revoked (§4.3). Old keys stay to read old data. */
export function rotateDataKey(k: SyncKeyBundle): SyncKeyBundle {
  const next = currentKeyVersion(k) + 1;
  return { ...k, dataKeys: new Map([...k.dataKeys, [next, randomBytes(32)]]) };
}

/** The bundle as a string, for the safeStorage vault (never app.db). */
export function serializeKeyBundle(k: SyncKeyBundle): string {
  return JSON.stringify({
    id: b64u.enc(k.idKey),
    data: [...k.dataKeys].map(([v, key]) => [v, b64u.enc(key)]),
    ...(k.recoveryMacKey ? { rmac: b64u.enc(k.recoveryMacKey) } : {}),
  });
}

export function parseKeyBundle(s: string): SyncKeyBundle {
  const j = JSON.parse(s) as { id: string; data: [number, string][]; rmac?: string };
  return {
    idKey: b64u.dec(j.id),
    dataKeys: new Map(j.data.map(([v, x]) => [v, b64u.dec(x)])),
    ...(j.rmac ? { recoveryMacKey: b64u.dec(j.rmac) } : {}),
  };
}

const serializeBundle = (k: SyncKeyBundle): Buffer => Buffer.from(serializeKeyBundle(k), 'utf8');
const parseBundle = (raw: Buffer): SyncKeyBundle => parseKeyBundle(raw.toString('utf8'));

// ---------------------------------------------------------------------------
// Length-prefixed concatenation: each field preceded by its 4-byte length.
// ---------------------------------------------------------------------------

export function lp(...parts: (string | Uint8Array)[]): Buffer {
  const out: Buffer[] = [];
  for (const p of parts) {
    const b = typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    out.push(len, b);
  }
  return Buffer.concat(out);
}

// ---------------------------------------------------------------------------
// Item ids
// ---------------------------------------------------------------------------

/** The server-visible id of one item: 64 lowercase hex chars. */
export function itemId(k: SyncKeyBundle, kind: string, ...ident: string[]): string {
  return createHmac('sha256', k.idKey).update(lp(kind, ...ident)).digest('hex');
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

// ---------------------------------------------------------------------------
// Data encryption
// ---------------------------------------------------------------------------

const DATA_FORMAT = 1;

function aad(userId: string, id: string, keyVersion: number, rev: number): Buffer {
  const nums = Buffer.alloc(8);
  nums.writeUInt32BE(keyVersion, 0);
  nums.writeUInt32BE(rev, 4);
  return Buffer.concat([lp(userId, id), nums]);
}

/** gzip + AES-256-GCM. Returns base64url of `format | nonce | ciphertext | tag`. */
export function sealData(
  k: SyncKeyBundle,
  ctx: { userId: string; id: string; rev: number },
  plain: Uint8Array,
): { data: string; keyVersion: number } {
  const keyVersion = currentKeyVersion(k);
  const key = k.dataKeys.get(keyVersion)!;
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad(ctx.userId, ctx.id, keyVersion, ctx.rev));
  const body = Buffer.concat([c.update(gzipSync(plain)), c.final()]);
  return { data: b64u.enc(Buffer.concat([Buffer.from([DATA_FORMAT]), nonce, body, c.getAuthTag()])), keyVersion };
}

/**
 * `sealData`, compressing on libuv's thread pool instead of the main thread.
 * For conversation chunks: gzip of a megabyte takes tens of milliseconds, and
 * a long conversation is many of them — done synchronously, a first upload
 * held the app for 1.9 s at a time (measured on a real database). The
 * encryption itself is fast and stays inline.
 */
export async function sealDataAsync(
  k: SyncKeyBundle,
  ctx: { userId: string; id: string; rev: number },
  plain: Uint8Array,
): Promise<{ data: string; keyVersion: number }> {
  const keyVersion = currentKeyVersion(k);
  const key = k.dataKeys.get(keyVersion)!;
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(aad(ctx.userId, ctx.id, keyVersion, ctx.rev));
  const body = Buffer.concat([c.update(await gzipAsync(plain)), c.final()]);
  return { data: b64u.enc(Buffer.concat([Buffer.from([DATA_FORMAT]), nonce, body, c.getAuthTag()])), keyVersion };
}

/** `openData`, decompressing off the main thread (a received chunk can be a megabyte). */
export async function openDataAsync(
  k: SyncKeyBundle,
  ctx: { userId: string; id: string; rev: number; keyVersion: number },
  data: string,
): Promise<Buffer> {
  const raw = b64u.dec(data);
  if (raw.length < 1 + 12 + 16 || raw[0] !== DATA_FORMAT) throw new SyncCryptoError('unknown data format');
  const key = k.dataKeys.get(ctx.keyVersion);
  if (!key) throw new SyncCryptoError(`no data key for version ${ctx.keyVersion}`);
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(1, 13));
  d.setAAD(aad(ctx.userId, ctx.id, ctx.keyVersion, ctx.rev));
  d.setAuthTag(raw.subarray(raw.length - 16));
  let plain: Buffer;
  try {
    plain = Buffer.concat([d.update(raw.subarray(13, raw.length - 16)), d.final()]);
  } catch {
    throw new SyncCryptoError('data failed authentication');
  }
  return gunzipAsync(plain);
}

export class SyncCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncCryptoError';
  }
}

export function openData(
  k: SyncKeyBundle,
  ctx: { userId: string; id: string; rev: number; keyVersion: number },
  data: string,
): Buffer {
  const raw = b64u.dec(data);
  if (raw.length < 1 + 12 + 16 || raw[0] !== DATA_FORMAT) throw new SyncCryptoError('unknown data format');
  const key = k.dataKeys.get(ctx.keyVersion);
  if (!key) throw new SyncCryptoError(`no data key for version ${ctx.keyVersion}`);
  const nonce = raw.subarray(1, 13);
  const tag = raw.subarray(raw.length - 16);
  const body = raw.subarray(13, raw.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(aad(ctx.userId, ctx.id, ctx.keyVersion, ctx.rev));
  d.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([d.update(body), d.final()]);
  } catch {
    throw new SyncCryptoError('data failed authentication');
  }
  return gunzipSync(plain);
}

// ---------------------------------------------------------------------------
// X25519 keys and the key wrap
// ---------------------------------------------------------------------------

export type DeviceKeyPair = { privateKey: KeyObject; publicKey: string };

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

export function newDeviceKeyPair(): DeviceKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return { privateKey, publicKey: rawPublic(publicKey) };
}

/** A key pair from a 32-byte private scalar (the recovery code's derived key). */
export function keyPairFromSeed(seed: Uint8Array): DeviceKeyPair {
  const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(seed)]), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: rawPublic(createPublicKey(privateKey)) };
}

/** Export/import of a device private key, for the safeStorage vault. */
export function exportPrivateKey(k: KeyObject): string {
  return b64u.enc(k.export({ format: 'der', type: 'pkcs8' }));
}
export function importPrivateKey(s: string): DeviceKeyPair {
  const privateKey = createPrivateKey({ key: b64u.dec(s), format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: rawPublic(createPublicKey(privateKey)) };
}

function rawPublic(k: KeyObject): string {
  const jwk = k.export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) throw new SyncCryptoError('not an X25519 key');
  return jwk.x; // already base64url
}

function publicFromRaw(raw: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });
}

const WRAP_FORMAT = 1;

/** Seal the key bundle to one recipient's public key. */
export function wrapKeys(bundle: SyncKeyBundle, recipientPublicKey: string): string {
  const eph = generateKeyPairSync('x25519');
  const ephPub = rawPublic(eph.publicKey);
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromRaw(recipientPublicKey) });
  const key = Buffer.from(hkdfSync('sha256', shared, lp(ephPub, recipientPublicKey), 'naby-wrap-v1', 32));
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([c.update(serializeBundle(bundle)), c.final()]);
  return b64u.enc(Buffer.concat([Buffer.from([WRAP_FORMAT]), b64u.dec(ephPub), nonce, body, c.getAuthTag()]));
}

export function unwrapKeys(wrapped: string, own: DeviceKeyPair): SyncKeyBundle {
  const raw = b64u.dec(wrapped);
  if (raw.length < 1 + 32 + 12 + 16 || raw[0] !== WRAP_FORMAT) throw new SyncCryptoError('unknown wrap format');
  const ephPub = b64u.enc(raw.subarray(1, 33));
  const nonce = raw.subarray(33, 45);
  const tag = raw.subarray(raw.length - 16);
  const body = raw.subarray(45, raw.length - 16);
  const shared = diffieHellman({ privateKey: own.privateKey, publicKey: publicFromRaw(ephPub) });
  const key = Buffer.from(hkdfSync('sha256', shared, lp(ephPub, own.publicKey), 'naby-wrap-v1', 32));
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  try {
    return parseBundle(Buffer.concat([d.update(body), d.final()]));
  } catch {
    throw new SyncCryptoError('wrapped keys failed authentication');
  }
}

// ---------------------------------------------------------------------------
// Crockford base32 — registration and recovery codes
// ---------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function crockfordEncode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out;
}

/** What the user typed, made canonical: case, separators and look-alikes forgiven. */
export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
}

function crockfordDecode(code: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of code) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) throw new SyncCryptoError('not a valid code');
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

/** Show a code in groups of four, e.g. `7K2M-9QXR-…`. */
export function formatCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1-');
}

// ---------------------------------------------------------------------------
// Registration code (§4.3, §9.2)
// ---------------------------------------------------------------------------

export const REGISTRATION_CODE_LENGTH = 16;

/** 80 random bits as 16 Crockford characters. Shown on the approving device. */
export function newRegistrationCode(): string {
  return crockfordEncode(randomBytes(10));
}

function codeKey(code: string): Buffer {
  const c = normalizeCode(code);
  if (c.length !== REGISTRATION_CODE_LENGTH) throw new SyncCryptoError('a registration code has 16 characters');
  return Buffer.from(c, 'utf8');
}

export function pairingProof(code: string, f: { userId: string; deviceId: string; newPublicKey: string }): string {
  return b64u.enc(createHmac('sha256', codeKey(code)).update(lp('naby-pair-new', f.userId, f.deviceId, f.newPublicKey)).digest());
}

export function approvalMac(
  code: string,
  f: { userId: string; deviceId: string; newPublicKey: string; approverPublicKey: string; wrappedKeys: string },
): string {
  return b64u.enc(
    createHmac('sha256', codeKey(code))
      .update(lp('naby-pair-approve', f.userId, f.deviceId, f.newPublicKey, f.approverPublicKey, f.wrappedKeys))
      .digest(),
  );
}

export function macEquals(a: string, b: string): boolean {
  const x = b64u.dec(a);
  const y = b64u.dec(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// Recovery code (§4.2)
// ---------------------------------------------------------------------------

/** 160 random bits as 32 Crockford characters. Shown once on the first device. */
export function newRecoveryCode(): string {
  return crockfordEncode(randomBytes(20));
}

export type RecoveryMaterial = {
  keyPair: DeviceKeyPair;
  /** Authenticates the recovery-wrapped keys (see SyncKeyBundle.recoveryMacKey). */
  macKey: Buffer;
  /** Sent to the server to open the recovery-wrapped keys. */
  auth: string;
  /** What the server stores: SHA-256 hex of `auth`. */
  authHash: string;
};

export function recoveryMaterial(code: string): RecoveryMaterial {
  const c = normalizeCode(code);
  const secret = crockfordDecode(c);
  if (secret.length !== 20) throw new SyncCryptoError('a recovery code has 32 characters');
  const seed = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'naby-recovery-key-v1', 32));
  const auth = b64u.enc(Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'naby-recovery-auth-v1', 32)));
  const macKey = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'naby-recovery-mac-v1', 32));
  return { keyPair: keyPairFromSeed(seed), macKey, auth, authHash: sha256Hex(auth) };
}

/**
 * The keys sealed to the recovery public key, AND a MAC under the recovery MAC
 * key: `<wrap>.<mac>`. Opaque to the server (the contract's
 * `recovery_wrapped_keys`); only a holder of the code, or of the bundle, can
 * produce a value a recovering device accepts.
 */
export function wrapForRecovery(bundle: SyncKeyBundle, recoveryPublicKey: string, macKey: Buffer): string {
  const w = wrapKeys(bundle, recoveryPublicKey);
  return `${w}.${b64u.enc(createHmac('sha256', macKey).update(lp('naby-recovery-wrap', recoveryPublicKey, w)).digest())}`;
}

export function unwrapRecovery(value: string, rec: RecoveryMaterial): SyncKeyBundle {
  const [w, mac] = value.split('.');
  if (!w || !mac) throw new SyncCryptoError('recovery keys are not authenticated');
  const expect = b64u.enc(createHmac('sha256', rec.macKey).update(lp('naby-recovery-wrap', rec.keyPair.publicKey, w)).digest());
  if (!macEquals(mac, expect)) throw new SyncCryptoError('recovery keys failed authentication');
  return unwrapKeys(w, rec.keyPair);
}

/** 32 random bytes proving a re-login is the same device (`device_secret`). */
export function newDeviceSecret(): string {
  return b64u.enc(randomBytes(32));
}
