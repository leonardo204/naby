// src/runtime/sync/fake-server.ts
//
// THE CONTRACT, IN MEMORY (skill-hub-sync §9). Development and tests run
// against this until Skill Hub serves /api/naby/v1; it is a `SyncFetch`, so the
// real client talks to it unchanged.
//
// It keeps what the real server keeps and no more: opaque blobs, revs, a
// per-user commit sequence, devices with their public keys and wrapped keys,
// and the recovery check value's hash. It can also misbehave on purpose:
//   * `faults.failBefore(n, path)`  — the request never arrives (network drop);
//   * `faults.dropAfter(n, path)`   — the request commits, the response is lost;
//   * `resetEpoch()`                — the server lost its data (§7 backup rule).

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SyncFetch, SyncFetchResponse } from './client.js';
import { SYNC_LIMITS } from './client.js';

type Device = {
  id: string;
  name: string;
  platform: string;
  publicKey: string;
  status: 'pending' | 'active' | 'revoked';
  proof: string | null;
  secretHash: string;
  families: Set<string>;
  wrappedKeys: string | null;
  approverPublicKey: string | null;
  approvalMac: string | null;
  createdAt: string;
  lastSyncAt: string | null;
};
type Obj = { id: string; kind: 'chunk' | 'record'; rev: number; keyVersion: number; data: string | null; size: number; seq: number };
type Account = {
  epoch: string;
  seq: number;
  keyVersion: number;
  quotaBytes: number;
  recovery: { publicKey: string; wrappedKeys: string; authHash: string };
  devices: Map<string, Device>;
  objects: Map<string, Obj>;
  recoveryAttempts: number[];
};
type User = { email: string; account?: Account; deletedFamilies: Set<string> };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64len = (s: string) => Math.floor((s.length * 3) / 4);

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

export type FakeFaults = {
  failBefore?: (n: number, method: string, path: string) => boolean;
  dropAfter?: (n: number, method: string, path: string) => boolean;
};

/** What the fake authorization server pretends to be (overridable for the issuer tests). */
export type FakeOAuthOptions = {
  issuer: string;
  /** Change the metadata, to test what a client must refuse. */
  tamperMeta?: (m: Record<string, unknown>) => Record<string, unknown>;
};

export class FakeSyncServer {
  oauth: FakeOAuthOptions = { issuer: 'https://skills.altimedia.com' };
  private codes = new Map<string, { userId: string; challenge: string; redirectUri: string; resource: string; clientId: string; offline: boolean }>();
  private refreshTokens = new Map<string, { userId: string; familyId: string; used: boolean }>();
  /** Simulate a temporarily unreachable token endpoint. */
  tokenEndpointDown = false;
  /** Skill Hub's disk is full: data writes answer 503 disabled, Retry-After 300. */
  serverFull = false;
  private users = new Map<string, User>();
  private tokens = new Map<string, { userId: string; familyId: string }>();
  private requests = 0;
  faults: FakeFaults = {};
  quotaBytes = 300 * 1024 * 1024;
  /** Every request, for assertions: method, path, and the raw body. */
  readonly log: { method: string; path: string; body?: string }[] = [];

  /** A signed-in session for a user: a token in a new login family. */
  issueToken(userId: string, email = `${userId}@example.com`): string {
    if (!this.users.has(userId)) this.users.set(userId, { email, deletedFamilies: new Set() });
    const token = `shub_oat_${randomBytes(12).toString('hex')}`;
    this.tokens.set(token, { userId, familyId: randomUUID() });
    return token;
  }

  /**
   * The user signing in at the authorize URL: checks what the client sent and
   * returns the redirect the browser would follow (code, state, iss).
   */
  authorize(authorizeUrl: string, userId: string, email = `${userId}@example.com`): string {
    const u = new URL(authorizeUrl);
    const q = u.searchParams;
    if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256') throw new Error('bad authorize request');
    if (!q.get('code_challenge') || !q.get('state') || !q.get('redirect_uri')?.startsWith('http://127.0.0.1:')) throw new Error('bad authorize request');
    const back = new URL(q.get('redirect_uri')!);
    back.searchParams.set('state', q.get('state')!);
    back.searchParams.set('iss', this.oauth.issuer);
    // Skill Hub: no resource on the authorization request → invalid_target,
    // answered on the redirect with iss like every response.
    if (q.get('resource') !== `${this.oauth.issuer}/api/naby`) {
      back.searchParams.set('error', 'invalid_target');
      return back.toString();
    }
    if (!this.users.has(userId)) this.users.set(userId, { email, deletedFamilies: new Set() });
    const code = randomBytes(16).toString('base64url');
    this.codes.set(code, {
      userId,
      challenge: q.get('code_challenge')!,
      redirectUri: q.get('redirect_uri')!,
      resource: q.get('resource') ?? '',
      clientId: q.get('client_id') ?? '',
      offline: (q.get('scope') ?? '').split(' ').includes('offline_access'),
    });
    back.searchParams.set('code', code);
    return back.toString();
  }

  private issueFor(userId: string, familyId: string, offline = true) {
    const access = `shub_oat_${randomBytes(12).toString('hex')}`;
    this.tokens.set(access, { userId, familyId });
    if (!offline) return { access_token: access, token_type: 'Bearer', expires_in: 3600, scope: 'naby_sync' };
    const refresh = `shub_ort_${randomBytes(12).toString('hex')}`;
    this.refreshTokens.set(refresh, { userId, familyId, used: false });
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope: 'naby_sync offline_access' };
  }

  private oauthHandle(method: string, path: string, raw?: string): { status: number; body: unknown } {
    const origin = this.oauth.issuer;
    if (method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      const m: Record<string, unknown> = {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        authorization_response_iss_parameter_supported: true,
      };
      return { status: 200, body: this.oauth.tamperMeta ? this.oauth.tamperMeta(m) : m };
    }
    if (method === 'POST' && path === '/oauth/token') {
      if (this.tokenEndpointDown) return { status: 503, body: { error: 'temporarily_unavailable' } };
      const f = new URLSearchParams(raw ?? '');
      if (f.get('client_id') !== 'shub_oc_naby_desktop' || f.get('resource') !== `${this.oauth.issuer}/api/naby`) {
        return { status: 400, body: { error: 'invalid_target' } };
      }
      if (f.get('grant_type') === 'authorization_code') {
        const c = this.codes.get(f.get('code') ?? '');
        this.codes.delete(f.get('code') ?? '');
        const challenge = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
        if (!c || c.challenge !== challenge || c.redirectUri !== f.get('redirect_uri') || c.resource !== f.get('resource')) {
          return { status: 400, body: { error: 'invalid_grant' } };
        }
        return { status: 200, body: this.issueFor(c.userId, randomUUID(), c.offline) };
      }
      if (f.get('grant_type') === 'refresh_token') {
        const r = this.refreshTokens.get(f.get('refresh_token') ?? '');
        if (!r) return { status: 400, body: { error: 'invalid_grant' } };
        if (r.used) {
          // Reuse of a rotated token: the whole family is revoked.
          for (const [k, v] of this.refreshTokens) if (v.familyId === r.familyId) this.refreshTokens.delete(k);
          return { status: 400, body: { error: 'invalid_grant' } };
        }
        r.used = true;
        return { status: 200, body: this.issueFor(r.userId, r.familyId) };
      }
      return { status: 400, body: { error: 'unsupported_grant_type' } };
    }
    return { status: 404, body: { error: 'not_found' } };
  }

  /** Act as a dishonest server: change what it stores for a user. */
  tamper(userId: string, fn: (a: { devices: Map<string, { publicKey: string; wrappedKeys: string | null; status: string }>; recovery: { wrappedKeys: string } }) => void): void {
    const a = this.users.get(userId)?.account;
    if (a) fn(a as never);
  }

  /** Thirty days pass: deletion records are gone for good (contract §5.1). */
  purgeDeleted(userId: string): void {
    const a = this.users.get(userId)?.account;
    if (!a) return;
    for (const [id, o] of a.objects) if (o.data === null) a.objects.delete(id);
  }

  /** Expire every access token, as time passing would. */
  expireAccessTokens(): void {
    this.tokens.clear();
  }

  get requestCount(): number {
    return this.requests;
  }

  /** The server lost its data: new epoch, no objects. Accounts and devices stay. */
  resetEpoch(userId: string): void {
    const a = this.users.get(userId)?.account;
    if (!a) return;
    a.epoch = randomUUID();
    a.objects.clear();
  }

  /** Everything stored for a user, for "the server cannot read it" checks. */
  dump(userId: string): string {
    const a = this.users.get(userId)?.account;
    if (!a) return '';
    return JSON.stringify({ objects: [...a.objects.values()], devices: [...a.devices.values()].map((d) => ({ ...d, families: [...d.families] })) });
  }

  readonly fetch: SyncFetch = async (url, init) => {
    const n = ++this.requests;
    const u = new URL(url);
    if (u.pathname.startsWith('/.well-known/') || u.pathname.startsWith('/oauth/')) {
      this.log.push({ method: init.method, path: u.pathname });
      const r = this.oauthHandle(init.method, u.pathname, init.body);
      const text = JSON.stringify(r.body);
      return { status: r.status, headers: { get: () => null }, text: async () => text };
    }
    const path = u.pathname.replace(/^.*\/api\/naby\/v1/, '');
    this.log.push({ method: init.method, path, ...(init.body ? { body: init.body } : {}) });
    if (this.faults.failBefore?.(n, init.method, path)) throw new Error('fake network failure');
    let status = 200;
    let body: unknown;
    let retryAfter: number | undefined;
    try {
      body = this.handle(init.method, path, u.searchParams, init.headers, init.body);
      if (body === undefined) status = 204;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      status = e.status;
      retryAfter = e.retryAfter;
      body = { error: { code: e.code, message: e.code } };
    }
    if (this.faults.dropAfter?.(n, init.method, path)) throw new Error('fake response lost');
    const text = body === undefined ? '' : JSON.stringify(body);
    const res: SyncFetchResponse = {
      status,
      headers: { get: (n: string) => (n.toLowerCase() === 'retry-after' && retryAfter !== undefined ? String(retryAfter) : null) },
      text: async () => text,
    };
    return res;
  };

  private handle(method: string, path: string, q: URLSearchParams, headers: Record<string, string>, raw?: string): unknown {
    if (headers['x-naby-protocol'] !== '1') throw new HttpError(426, 'client_too_old');
    if (raw && raw.length > SYNC_LIMITS.bodyBytes) throw new HttpError(413, 'payload_too_large');
    const tok = this.tokens.get((headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!tok) throw new HttpError(401, 'invalid_token');
    const user = this.users.get(tok.userId)!;
    const b = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
    const acct = user.account;
    const dev = acct ? [...acct.devices.values()].find((d) => d.families.has(tok.familyId)) : undefined;
    const needAccount = (): Account => {
      if (acct) return acct;
      if (user.deletedFamilies.has(tok.familyId)) throw new HttpError(410, 'account_deleted');
      throw new HttpError(404, 'account_not_found');
    };
    const needDevice = (...ok: Device['status'][]): Device => {
      needAccount();
      if (!dev) throw new HttpError(403, 'device_unregistered');
      if (dev.status === 'revoked') throw new HttpError(410, 'device_revoked');
      if (!ok.includes(dev.status)) throw new HttpError(403, dev.status === 'pending' ? 'device_pending' : 'insufficient_scope');
      return dev;
    };
    const now = new Date().toISOString();
    const m = (re: RegExp) => re.exec(path);

    if (method === 'GET' && path === '/account') {
      if (!acct)
        return { user_id: tok.userId, email: user.email, exists: false, epoch: null, cursor: null, key_version: null, used_bytes: null, quota_bytes: null, device: null };
      const used = [...acct.objects.values()].reduce((s, o) => s + o.size, 0);
      return {
        user_id: tok.userId,
        email: user.email,
        exists: true,
        epoch: acct.epoch,
        cursor: acct.seq,
        key_version: acct.keyVersion,
        used_bytes: used,
        quota_bytes: acct.quotaBytes,
        device: dev ? { id: dev.id, status: dev.status } : null,
      };
    }
    if (method === 'POST' && path === '/account') {
      if (acct) throw new HttpError(409, 'account_exists');
      const d = b.device as { name: string; platform: string; public_key: string };
      const secret = randomBytes(32).toString('base64url');
      const device: Device = {
        id: `dev_${randomBytes(6).toString('hex')}`,
        name: d.name,
        platform: d.platform,
        publicKey: d.public_key,
        status: 'active',
        proof: null,
        secretHash: sha(secret),
        families: new Set([tok.familyId]),
        wrappedKeys: String(b.wrapped_keys),
        approverPublicKey: null,
        approvalMac: null,
        createdAt: now,
        lastSyncAt: null,
      };
      user.account = {
        epoch: randomUUID(),
        seq: 0,
        keyVersion: 1,
        quotaBytes: this.quotaBytes,
        recovery: { publicKey: String(b.recovery_public_key), wrappedKeys: String(b.recovery_wrapped_keys), authHash: String(b.recovery_auth_hash) },
        devices: new Map([[device.id, device]]),
        objects: new Map(),
        recoveryAttempts: [],
      };
      user.deletedFamilies.clear();
      return { device_id: device.id, device_secret: secret, epoch: user.account.epoch };
    }
    if (method === 'DELETE' && path === '/account') {
      const a = needAccount();
      if (b.confirm !== 'DELETE') throw new HttpError(400, 'invalid_request');
      for (const d of a.devices.values()) for (const f of d.families) user.deletedFamilies.add(f);
      user.account = undefined;
      return undefined;
    }
    if (method === 'GET' && path === '/devices') {
      const a = needAccount();
      needDevice('active');
      return {
        devices: [...a.devices.values()].map((d) => ({
          id: d.id,
          name: d.name,
          platform: d.platform,
          public_key: d.publicKey,
          status: d.status,
          proof: d.proof,
          created_at: d.createdAt,
          last_sync_at: d.lastSyncAt,
        })),
      };
    }
    if (method === 'POST' && path === '/devices') {
      const a = needAccount();
      if (dev) throw new HttpError(409, 'account_exists');
      const secret = randomBytes(32).toString('base64url');
      const device: Device = {
        id: `dev_${randomBytes(6).toString('hex')}`,
        name: String(b.name),
        platform: String(b.platform),
        publicKey: String(b.public_key),
        status: 'pending',
        proof: null,
        secretHash: sha(secret),
        families: new Set([tok.familyId]),
        wrappedKeys: null,
        approverPublicKey: null,
        approvalMac: null,
        createdAt: now,
        lastSyncAt: null,
      };
      a.devices.set(device.id, device);
      return { device_id: device.id, device_secret: secret, status: 'pending' };
    }
    let r = m(/^\/devices\/([^/]+)\/session$/);
    if (method === 'POST' && r) {
      const a = needAccount();
      const d = a.devices.get(decodeURIComponent(r[1]!));
      if (!d || sha(String(b.device_secret)) !== d.secretHash) throw new HttpError(403, 'device_unregistered');
      if (d.status === 'revoked') throw new HttpError(410, 'device_revoked');
      d.families.add(tok.familyId);
      return { status: d.status };
    }
    if (method === 'PUT' && path === '/devices/me/proof') {
      const d = needDevice('pending');
      d.proof = String(b.proof);
      return undefined;
    }
    r = m(/^\/devices\/([^/]+)\/approve$/);
    if (method === 'POST' && r) {
      const a = needAccount();
      needDevice('active');
      const t = a.devices.get(decodeURIComponent(r[1]!));
      if (!t || t.status !== 'pending') throw new HttpError(409, 'key_version_conflict');
      if (Number(b.key_version) !== a.keyVersion) throw new HttpError(409, 'key_version_conflict');
      t.wrappedKeys = String(b.wrapped_keys);
      t.approverPublicKey = String(b.approver_public_key);
      t.approvalMac = String(b.approval_mac);
      t.status = 'active';
      return undefined;
    }
    if (method === 'GET' && path === '/devices/me') {
      const d = needDevice('pending', 'active');
      return { id: d.id, status: d.status, wrapped_keys: d.wrappedKeys, approver_public_key: d.approverPublicKey, approval_mac: d.approvalMac };
    }
    if (method === 'POST' && path === '/devices/me/sign-out') {
      if (dev) dev.families.delete(tok.familyId);
      this.tokens.delete((headers.authorization ?? '').replace(/^Bearer /, ''));
      return undefined;
    }
    r = m(/^\/devices\/([^/]+)\/revoke$/);
    if (method === 'POST' && r) {
      const a = needAccount();
      needDevice('active');
      const t = a.devices.get(decodeURIComponent(r[1]!));
      if (!t) throw new HttpError(404, 'account_not_found');
      if (Number(b.base_key_version) !== a.keyVersion) throw new HttpError(409, 'key_version_conflict');
      const wrapped = (b.device_wrapped_keys ?? {}) as Record<string, string>;
      const others = [...a.devices.values()].filter((d) => d.status === 'active' && d.id !== t.id);
      if (others.some((d) => !wrapped[d.id])) throw new HttpError(409, 'key_version_conflict');
      // The device's logins stay known so it is told `device_revoked` (410),
      // not mistaken for an unregistered one.
      t.status = 'revoked';
      a.keyVersion += 1;
      for (const d of others) d.wrappedKeys = wrapped[d.id]!;
      a.recovery.wrappedKeys = String(b.recovery_wrapped_keys);
      return { key_version: a.keyVersion };
    }
    if (method === 'POST' && (path === '/recovery/open' || path === '/recovery/activate')) {
      const a = needAccount();
      const d = needDevice('pending');
      const hour = Date.now() - 3600_000;
      a.recoveryAttempts = a.recoveryAttempts.filter((t) => t > hour);
      if (a.recoveryAttempts.length >= 5) throw new HttpError(429, 'rate_limited');
      a.recoveryAttempts.push(Date.now());
      if (sha(String(b.recovery_auth)) !== a.recovery.authHash) throw new HttpError(403, 'recovery_denied');
      if (path === '/recovery/open') return { recovery_wrapped_keys: a.recovery.wrappedKeys, key_version: a.keyVersion };
      if (Number(b.key_version) !== a.keyVersion) throw new HttpError(409, 'key_version_conflict');
      d.wrappedKeys = String(b.wrapped_keys);
      d.status = 'active';
      return { status: 'active' };
    }

    // ---- data (§9.3) ----
    if (method === 'GET' && path === '/changes') {
      const a = needAccount();
      const d = needDevice('active');
      const since = Number(q.get('since') ?? 0);
      const limit = Math.min(SYNC_LIMITS.changesPage, Math.max(1, Number(q.get('limit') ?? SYNC_LIMITS.changesPage)));
      const all = [...a.objects.values()].filter((o) => o.seq > since).sort((x, y) => x.seq - y.seq);
      const page = all.slice(0, limit);
      d.lastSyncAt = now;
      return {
        epoch: a.epoch,
        items: page.map((o) => ({ id: o.id, kind: o.kind, rev: o.rev, size: o.size, seq: o.seq, deleted: o.data === null })),
        next: page.length ? page[page.length - 1]!.seq : since,
        has_more: all.length > page.length,
      };
    }
    if (method === 'POST' && path === '/objects/get') {
      const a = needAccount();
      needDevice('active');
      const ids = (b.ids as string[]) ?? [];
      if (ids.length > SYNC_LIMITS.batchItems) throw new HttpError(400, 'invalid_request');
      const items: { id: string; rev: number; key_version: number; data: string }[] = [];
      const remaining: string[] = [];
      const missing: string[] = [];
      let size = 0;
      for (const id of ids) {
        const o = a.objects.get(id);
        if (!o || o.data === null) {
          missing.push(id);
          continue;
        }
        if (items.length > 0 && size + o.data.length > SYNC_LIMITS.bodyBytes - 64 * 1024) {
          remaining.push(id);
          continue;
        }
        size += o.data.length;
        items.push({ id, rev: o.rev, key_version: o.keyVersion, data: o.data });
      }
      return { items, remaining, missing };
    }
    if (method === 'POST' && path === '/objects/put') {
      if (this.serverFull) throw new HttpError(503, 'disabled', 300);
      const a = needAccount();
      const d = needDevice('active');
      const items = (b.items as Record<string, unknown>[]) ?? [];
      if (items.length > SYNC_LIMITS.batchItems) throw new HttpError(400, 'invalid_request');
      for (const it of items) if (typeof it.data === 'string' && b64len(it.data) > SYNC_LIMITS.itemBytes) throw new HttpError(413, 'payload_too_large');
      const used = () => [...a.objects.values()].reduce((s, o) => s + o.size, 0);
      const results = items.map((it) => {
        const id = String(it.id);
        if (!/^[0-9a-f]{64}$/.test(id)) throw new HttpError(400, 'invalid_request');
        const kind = it.kind === 'chunk' ? 'chunk' : 'record';
        const baseRev = Number(it.base_rev);
        const cur = a.objects.get(id);
        if (it.deleted === true) {
          if (!cur) return { id, status: 'ok', rev: 0 };
          if (cur.rev !== baseRev) return { id, status: 'conflict', rev: cur.rev };
          cur.rev += 1;
          cur.data = null;
          cur.size = 0;
          cur.seq = ++a.seq;
          return { id, status: 'ok', rev: cur.rev, seq: cur.seq };
        }
        const data = String(it.data);
        const keyVersion = Number(it.key_version);
        if (kind === 'chunk' && cur && cur.data !== null) return { id, status: 'ok', rev: cur.rev, seq: cur.seq };
        if ((cur?.rev ?? 0) !== baseRev) return { id, status: 'conflict', rev: cur?.rev ?? 0 };
        if (keyVersion !== a.keyVersion) return { id, status: 'stale_key', rev: cur?.rev ?? 0 };
        const size = b64len(data);
        if (used() - (cur?.size ?? 0) + size > a.quotaBytes) return { id, status: 'quota_exceeded', rev: cur?.rev ?? 0 };
        const o: Obj = { id, kind, rev: baseRev + 1, keyVersion, data, size, seq: ++a.seq };
        a.objects.set(id, o);
        return { id, status: 'ok', rev: o.rev, seq: o.seq };
      });
      d.lastSyncAt = now;
      return { results };
    }
    throw new HttpError(400, 'invalid_request');
  }
}
