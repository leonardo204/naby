// src/runtime/sync/client.ts
//
// THE SKILL HUB SYNC API, version 1 (skill-hub-sync §9), as typed calls.
//
// The transport is an injected `fetch`, so the same client talks to the real
// server, a local Skill Hub, or the in-process fake (fake-server.ts). Field
// names stay snake_case, as on the wire.
//
// ERRORS are classified once, here, into what the caller does about them
// (contract §9.1's table): `retry` (network, 429, 503: try again after
// `retryAfterMs`), `auth` (401 after one refresh), `stop` (403/410: sync stops
// and the reason is shown), `register` (device not registered or pending),
// `update` (426), `split` (413), and `fail` (400 and the rest).

export const SYNC_PROTOCOL = '1';

export type SyncFetchResponse = {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};
export type SyncFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<SyncFetchResponse>;

export type SyncErrorAction = 'retry' | 'auth' | 'stop' | 'register' | 'update' | 'split' | 'reload' | 'fail';

export class SyncApiError extends Error {
  constructor(
    readonly action: SyncErrorAction,
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'SyncApiError';
  }
}

function classify(status: number, code: string): SyncErrorAction {
  if (status === 401) return 'auth';
  if (status === 403 && (code === 'device_unregistered' || code === 'device_pending')) return 'register';
  // A wrong recovery code is the user's typo, not a reason to stop sync (§9.1).
  if (status === 403 && code === 'recovery_denied') return 'fail';
  if (status === 403 || status === 410) return 'stop';
  if (status === 404 || status === 409) return 'reload';
  if (status === 413) return 'split';
  if (status === 426) return 'update';
  if (status === 429 || status === 503 || status >= 500) return 'retry';
  return 'fail';
}

// ---- wire types (§9.2, §9.3) ------------------------------------------------

export type AccountInfo = {
  user_id: string;
  email: string;
  exists: boolean;
  epoch: string | null;
  cursor: number | null;
  key_version: number | null;
  used_bytes: number | null;
  quota_bytes: number | null;
  device: { id: string; status: DeviceStatus } | null;
};
export type DeviceStatus = 'pending' | 'active' | 'revoked';
export type DeviceInfo = {
  id: string;
  name: string;
  platform: string;
  public_key: string;
  status: DeviceStatus;
  proof: string | null;
  created_at: string;
  last_sync_at: string | null;
};
export type ChangeItem = { id: string; kind: 'chunk' | 'record'; rev: number; size: number; seq: number; deleted: boolean };
export type ChangesPage = { epoch: string; items: ChangeItem[]; next: number; has_more: boolean };
export type StoredObject = { id: string; rev: number; key_version: number; data: string };
export type PutItem =
  | { id: string; kind: 'chunk' | 'record'; base_rev: number; key_version: number; data: string }
  | { id: string; kind: 'chunk' | 'record'; base_rev: number; deleted: true };
export type PutResult = { id: string; status: 'ok' | 'conflict' | 'quota_exceeded' | 'stale_key'; rev: number; seq?: number };

export type SyncClientOptions = {
  baseUrl: string;
  fetch: SyncFetch;
  /** The current access token. */
  getToken: () => Promise<string>;
  /** Called once on a 401; true when a new token is available. */
  refreshToken?: () => Promise<boolean>;
};

export class SyncClient {
  constructor(private readonly o: SyncClientOptions) {}

  private async call<T>(method: string, path: string, body?: unknown, retriedAuth = false): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.o.getToken()}`,
      'x-naby-protocol': SYNC_PROTOCOL,
      accept: 'application/json',
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res: SyncFetchResponse;
    try {
      res = await this.o.fetch(`${this.o.baseUrl.replace(/\/+$/, '')}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
    } catch (e) {
      throw new SyncApiError('retry', 0, 'network', e instanceof Error ? e.message : String(e));
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (res.status >= 200 && res.status < 300) return (text ? JSON.parse(text) : undefined) as T;
    let code = 'unknown';
    let message = `HTTP ${res.status}`;
    try {
      const e = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
      if (e?.code) code = e.code;
      if (e?.message) message = e.message;
    } catch {
      /* not JSON */
    }
    if (res.status === 401 && !retriedAuth && this.o.refreshToken && (await this.o.refreshToken())) {
      return this.call<T>(method, path, body, true);
    }
    const ra = Number(res.headers.get('retry-after'));
    throw new SyncApiError(classify(res.status, code), res.status, code, message, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
  }

  // §9.2 account and devices
  account = () => this.call<AccountInfo>('GET', '/account');
  createAccount = (b: {
    device: { name: string; platform: string; public_key: string };
    wrapped_keys: string;
    recovery_public_key: string;
    recovery_wrapped_keys: string;
    recovery_auth_hash: string;
  }) => this.call<{ device_id: string; device_secret: string; epoch: string }>('POST', '/account', b);
  deleteAccount = () => this.call<void>('DELETE', '/account', { confirm: 'DELETE' });
  devices = () => this.call<{ devices: DeviceInfo[] }>('GET', '/devices');
  registerDevice = (b: { name: string; platform: string; public_key: string }) =>
    this.call<{ device_id: string; device_secret: string; status: 'pending' }>('POST', '/devices', b);
  resumeDevice = (id: string, deviceSecret: string) =>
    this.call<{ status: DeviceStatus }>('POST', `/devices/${encodeURIComponent(id)}/session`, { device_secret: deviceSecret });
  putProof = (proof: string) => this.call<void>('PUT', '/devices/me/proof', { proof });
  approve = (id: string, b: { wrapped_keys: string; approver_public_key: string; approval_mac: string; key_version: number }) =>
    this.call<void>('POST', `/devices/${encodeURIComponent(id)}/approve`, b);
  me = () =>
    this.call<{ id: string; status: DeviceStatus; wrapped_keys: string | null; approver_public_key: string | null; approval_mac: string | null }>(
      'GET',
      '/devices/me',
    );
  signOut = () => this.call<void>('POST', '/devices/me/sign-out');
  revoke = (id: string, b: { base_key_version: number; device_wrapped_keys: Record<string, string>; recovery_wrapped_keys: string }) =>
    this.call<{ key_version: number }>('POST', `/devices/${encodeURIComponent(id)}/revoke`, b);
  recoveryOpen = (recoveryAuth: string) =>
    this.call<{ recovery_wrapped_keys: string; key_version: number }>('POST', '/recovery/open', { recovery_auth: recoveryAuth });
  recoveryActivate = (b: { recovery_auth: string; wrapped_keys: string; key_version: number }) =>
    this.call<{ status: 'active' }>('POST', '/recovery/activate', b);

  // §9.3 data
  changes = (since: number, limit = 500) => this.call<ChangesPage>('GET', `/changes?since=${since}&limit=${limit}`);
  getObjects = (ids: string[]) => this.call<{ items: StoredObject[]; remaining: string[]; missing: string[] }>('POST', '/objects/get', { ids });
  putObjects = (items: PutItem[]) => this.call<{ results: PutResult[] }>('POST', '/objects/put', { items });
}

/** Contract limits (§9.1, §9.3). */
export const SYNC_LIMITS = {
  itemBytes: 2 * 1024 * 1024,
  bodyBytes: 4 * 1024 * 1024,
  batchItems: 200,
  changesPage: 500,
} as const;
