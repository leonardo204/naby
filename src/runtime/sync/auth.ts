// src/runtime/sync/auth.ts
//
// SIGNING IN TO SKILL HUB FOR SYNC (skill-hub-sync §4.1, §9.1; plan-naby 2.2).
//
// Its own code, not mcp-oauth.ts: that one is built on @ai-sdk/mcp's `auth()`,
// starts from an MCP URL, registers clients dynamically and stores tokens in
// app.db synchronously. Sync uses a pre-registered public client, a fixed
// issuer and resource, and keeps tokens in the safeStorage vault.
//
// THE RULES THIS FILE ENFORCES
//   * The issuer is fixed (§9.1). Discovery reads
//     `<issuer>/.well-known/oauth-authorization-server`; a document naming a
//     different issuer, or endpoints on another origin, stops the login.
//   * PKCE S256, a random `state`, and the authorization response's `iss` (when
//     present, and required when the server says it sends one) must match.
//   * The same `resource` goes on the authorization, code and refresh requests.
//   * Refreshing is single-flight. The new refresh token is SAVED before the new
//     access token is used: a crash between the two then leaves a token the
//     server still honours rather than one it has already rotated away.
//   * A network failure is never a sign-out. Only the server saying the grant is
//     dead (`invalid_grant`, `invalid_client`) asks the user to sign in again.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { SyncFetch } from './client.js';

export type SyncOAuthConfig = {
  issuer: string;
  clientId: string;
  scope: string;
  resource: string;
  apiBase: string;
};

/** The contract's values (§9.1). */
export const SKILL_HUB_SYNC: SyncOAuthConfig = {
  issuer: 'https://skills.altimedia.com',
  clientId: 'shub_oc_naby_desktop',
  scope: 'naby_sync offline_access',
  resource: 'https://skills.altimedia.com/api/naby',
  apiBase: 'https://skills.altimedia.com/api/naby/v1',
};

export type AuthServerMeta = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  authorization_response_iss_parameter_supported?: boolean;
};

export type SyncTokens = { accessToken: string; refreshToken?: string; expiresAt: number };

export type SyncAuthErrorKind = 'discovery' | 'denied' | 'state' | 'issuer' | 'relogin' | 'network' | 'timeout' | 'server';

export class SyncAuthError extends Error {
  constructor(
    readonly kind: SyncAuthErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'SyncAuthError';
  }
}

async function fetchJson(fetch: SyncFetch, url: string, init: Parameters<SyncFetch>[1]): Promise<{ status: number; json: Record<string, unknown> }> {
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new SyncAuthError('network', e instanceof Error ? e.message : String(e));
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}

export async function discover(fetch: SyncFetch, cfg: SyncOAuthConfig): Promise<AuthServerMeta> {
  const { status, json } = await fetchJson(fetch, `${cfg.issuer}/.well-known/oauth-authorization-server`, {
    method: 'GET',
    headers: { accept: 'application/json' },
  });
  if (status !== 200) throw new SyncAuthError(status >= 500 ? 'network' : 'discovery', `authorization server metadata: HTTP ${status}`);
  const m = json as Partial<AuthServerMeta>;
  if (m.issuer !== cfg.issuer) throw new SyncAuthError('issuer', `metadata names issuer ${String(m.issuer)}, expected ${cfg.issuer}`);
  const origin = new URL(cfg.issuer).origin;
  for (const k of ['authorization_endpoint', 'token_endpoint', 'revocation_endpoint'] as const) {
    const v = m[k];
    if (v === undefined && k === 'revocation_endpoint') continue;
    let u: URL;
    try {
      u = new URL(String(v));
    } catch {
      throw new SyncAuthError('discovery', `${k} is not a URL`);
    }
    if (u.origin !== origin) throw new SyncAuthError('issuer', `${k} is on ${u.origin}, not ${origin}`);
  }
  return m as AuthServerMeta;
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authorizeUrl(meta: AuthServerMeta, cfg: SyncOAuthConfig, p: { redirectUri: string; state: string; challenge: string }): string {
  const u = new URL(meta.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  u.searchParams.set('scope', cfg.scope);
  u.searchParams.set('resource', cfg.resource);
  u.searchParams.set('state', p.state);
  u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

/** The code from an authorization response, after every check. */
export function checkCallback(params: URLSearchParams, expect: { state: string; meta: AuthServerMeta }): string {
  if (params.get('state') !== expect.state) throw new SyncAuthError('state', 'state does not match');
  const iss = params.get('iss');
  if (iss !== null ? iss !== expect.meta.issuer : expect.meta.authorization_response_iss_parameter_supported === true) {
    throw new SyncAuthError('issuer', 'authorization response came from another issuer');
  }
  const err = params.get('error');
  if (err) throw new SyncAuthError('denied', params.get('error_description') ?? err);
  const code = params.get('code');
  if (!code) throw new SyncAuthError('denied', 'no authorization code');
  return code;
}

async function tokenRequest(fetch: SyncFetch, meta: AuthServerMeta, form: Record<string, string>, now: number): Promise<SyncTokens> {
  const { status, json } = await fetchJson(fetch, meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
  if (status !== 200) {
    const code = String(json.error ?? '');
    if (code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client') {
      throw new SyncAuthError('relogin', `token endpoint: ${code}`);
    }
    throw new SyncAuthError(status >= 500 || status === 429 ? 'network' : 'server', `token endpoint: HTTP ${status} ${code}`);
  }
  if (typeof json.access_token !== 'string') throw new SyncAuthError('server', 'no access_token');
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 3600;
  return {
    accessToken: json.access_token,
    ...(typeof json.refresh_token === 'string' ? { refreshToken: json.refresh_token } : {}),
    expiresAt: now + expiresIn * 1000,
  };
}

export function exchangeCode(
  fetch: SyncFetch,
  meta: AuthServerMeta,
  cfg: SyncOAuthConfig,
  p: { code: string; verifier: string; redirectUri: string },
  now = Date.now(),
): Promise<SyncTokens> {
  return tokenRequest(
    fetch,
    meta,
    {
      grant_type: 'authorization_code',
      code: p.code,
      redirect_uri: p.redirectUri,
      client_id: cfg.clientId,
      code_verifier: p.verifier,
      resource: cfg.resource,
    },
    now,
  );
}

export function refreshGrant(fetch: SyncFetch, meta: AuthServerMeta, cfg: SyncOAuthConfig, refreshToken: string, now = Date.now()): Promise<SyncTokens> {
  return tokenRequest(fetch, meta, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: cfg.clientId, resource: cfg.resource }, now).then(
    (t) => (t.refreshToken ? t : { ...t, refreshToken }),
  );
}

// ---------------------------------------------------------------------------
// The loopback login
// ---------------------------------------------------------------------------

const DONE_PAGE = (ok: boolean) =>
  `<!doctype html><meta charset="utf-8"><title>naby</title><body style="font:16px system-ui;padding:3rem">` +
  (ok ? '로그인했어요. 나비로 돌아가세요. / Signed in. You can return to naby.' : '로그인하지 못했어요. 나비에서 다시 시도해 주세요. / Sign-in failed. Try again in naby.') +
  `</body>`;

/**
 * Open the browser at Skill Hub's sign-in, wait for the redirect to
 * `http://127.0.0.1:<port>/oauth/callback`, and exchange the code.
 */
export async function loopbackLogin(o: {
  fetch: SyncFetch;
  cfg: SyncOAuthConfig;
  openBrowser: (url: string) => Promise<void>;
  timeoutMs?: number;
  now?: () => number;
}): Promise<SyncTokens> {
  const meta = await discover(o.fetch, o.cfg);
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString('base64url');
  let settle!: { ok: (p: URLSearchParams) => void; fail: (e: Error) => void };
  const callback = new Promise<URLSearchParams>((ok, fail) => (settle = { ok, fail }));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname !== '/oauth/callback') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(DONE_PAGE(!u.searchParams.get('error')));
    settle.ok(u.searchParams);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok());
  });
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  const timer = setTimeout(() => settle.fail(new SyncAuthError('timeout', 'sign-in was not finished in time')), o.timeoutMs ?? 5 * 60_000);
  try {
    await o.openBrowser(authorizeUrl(meta, o.cfg, { redirectUri, state, challenge }));
    const params = await callback;
    const code = checkCallback(params, { state, meta });
    return await exchangeCode(o.fetch, meta, o.cfg, { code, verifier, redirectUri }, o.now?.() ?? Date.now());
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

// ---------------------------------------------------------------------------
// Keeping the access token fresh
// ---------------------------------------------------------------------------

/** Refresh this long before expiry. */
const REFRESH_MARGIN_MS = 60_000;

export type TokenKeeperOptions = {
  fetch: SyncFetch;
  cfg: SyncOAuthConfig;
  load: () => Promise<SyncTokens | undefined>;
  /** Persist new tokens. Throws when they could not be saved. */
  save: (t: SyncTokens) => Promise<void>;
  /** The grant is dead: forget the tokens, ask the user to sign in again. */
  onRelogin: () => Promise<void>;
  now?: () => number;
};

export class TokenKeeper {
  private meta?: AuthServerMeta;
  private inflight?: Promise<SyncTokens>;

  constructor(private readonly o: TokenKeeperOptions) {}

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  /** A usable access token; refreshed first when it is about to expire. */
  async accessToken(): Promise<string> {
    const t = await this.o.load();
    if (!t) throw new SyncAuthError('relogin', 'not signed in');
    if (t.expiresAt - REFRESH_MARGIN_MS > this.now()) return t.accessToken;
    return (await this.refresh()).accessToken;
  }

  /** One refresh at a time; callers that arrive meanwhile share its result. */
  refresh(): Promise<SyncTokens> {
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<SyncTokens> {
    const t = await this.o.load();
    if (!t?.refreshToken) {
      await this.o.onRelogin();
      throw new SyncAuthError('relogin', 'no refresh token');
    }
    this.meta ??= await discover(this.o.fetch, this.o.cfg);
    let next: SyncTokens;
    try {
      next = await refreshGrant(this.o.fetch, this.meta, this.o.cfg, t.refreshToken, this.now());
    } catch (e) {
      if (e instanceof SyncAuthError && e.kind === 'relogin') await this.o.onRelogin();
      throw e;
    }
    try {
      await this.o.save(next);
    } catch {
      // The server rotated the refresh token and we could not keep the new one:
      // the old one is dead, so this is a sign-in, said honestly.
      await this.o.onRelogin();
      throw new SyncAuthError('relogin', 'new tokens could not be saved');
    }
    return next;
  }
}
