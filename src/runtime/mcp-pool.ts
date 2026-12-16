// src/runtime/mcp-pool.ts
//
// MCP servers, connected WHEN NEEDED and kept between turns.
//
// WHY. `loadMcpToolset` opened every registered server at the start of every
// turn and closed them all at its end. The turn could not begin until the
// slowest handshake finished: measured 2026-12-16, one remote server
// (`mail-altimedia`) took 1.9–2.2 s every single time, and every message the user
// sent paid it, whether or not any MCP tool was used. That was most of the
// "naby is slow to start" gap against Claude Code, which keeps its MCP clients
// alive for the whole session.
//
// HOW.
//   * A process-wide POOL of live connections, keyed by the entry's full
//     configuration (a changed URL, command or header is a different key, so an
//     edited entry never reuses the old session).
//   * A TOOL-LIST CACHE per key — in memory, and in a small file under the naby
//     home so the first turn after a restart has it too. Only the tool schemas
//     and annotations are written; never headers, env or tokens.
//   * For an entry with a cached tool list and no live connection, the turn
//     gets the cached schemas immediately and executors that connect on their
//     FIRST CALL. A turn that never calls the server never waits for it.
//   * An entry with nothing cached (first ever use, or a changed entry) is
//     connected up front as before — its tool list has to come from somewhere.
//
// WHAT DOES NOT CHANGE. Every executor still sits behind the gate (the runtime
// awaits the gate before calling ANY executor), the qualified tool names are
// the same, and a server that cannot be reached is still a tool error, never a
// failed turn.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Executor, ToolOutput, ToolSchema } from './engine.js';
import type { McpEntry } from './store/store.js';
import {
  connectMcpServer,
  type McpConnectOptions,
  type McpConnection,
  type McpLoadResult,
  type McpToolAnnotations,
} from './mcp.js';
import { configuredNabyHome } from './naby-home.js';

/** A connection unused this long is closed; the next call reconnects. Long
 *  enough to span a working session, short enough not to hold a spawned stdio
 *  server for a whole day after the last use. */
export const MCP_POOL_IDLE_MS = 30 * 60_000;

type CachedTools = {
  toolSchemas: ToolSchema[];
  toolAnnotations: Record<string, McpToolAnnotations>;
  fingerprint: string;
  serverInfo: { name?: string; version?: string };
};

type PoolSlot = {
  entry: McpEntry;
  conn?: McpConnection;
  connecting?: Promise<McpConnection>;
  lastUsed: number;
};

/** The connect function, injectable so the pool is testable without servers. */
export type McpConnectFn = (entry: McpEntry, opts?: McpConnectOptions) => Promise<McpConnection>;

const pool = new Map<string, PoolSlot>();
const toolCache = new Map<string, CachedTools>();
let cacheLoadedFrom: string | undefined;
let idleTimer: ReturnType<typeof setInterval> | undefined;

/** JSON with object keys sorted at every level, so key order never changes
 *  the identity. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
}

/** The pool key: the entry's whole configuration minus its approval status.
 *  Headers and env are part of the identity, so they go into the hash — and
 *  only the hash is ever written to disk. */
export function mcpPoolKey(entry: McpEntry): string {
  const { status: _status, ...config } = entry as McpEntry & { status?: unknown };
  return `${entry.name}:${createHash('sha256').update(stableJson(config)).digest('hex').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// The tool-list cache file
// ---------------------------------------------------------------------------

/** Where the cache lives, or undefined when no naby home was configured (a
 *  spike or a test that named none must not write into the real `~/.naby`). */
function cacheFile(): string | undefined {
  const home = configuredNabyHome();
  return home ? join(home, 'cache', 'mcp-tools.json') : undefined;
}

function loadCacheFile(): void {
  const file = cacheFile();
  if (!file || cacheLoadedFrom === file) return;
  cacheLoadedFrom = file;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, CachedTools>;
    for (const [k, v] of Object.entries(parsed)) {
      if (v && Array.isArray(v.toolSchemas) && !toolCache.has(k)) toolCache.set(k, v);
    }
  } catch {
    // No file yet, or unreadable: the first connect of each server fills it.
  }
}

function saveCacheFile(): void {
  const file = cacheFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(Object.fromEntries(toolCache))}\n`, 'utf8');
  } catch {
    // A cache that cannot be written only costs the next restart one connect.
  }
}

function remember(key: string, conn: McpConnection): void {
  const prev = toolCache.get(key);
  toolCache.set(key, {
    toolSchemas: conn.toolSchemas,
    toolAnnotations: conn.toolAnnotations,
    fingerprint: conn.fingerprint,
    serverInfo: conn.serverInfo,
  });
  if (!prev || prev.fingerprint !== conn.fingerprint) saveCacheFile();
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

function ensureIdleSweep(): void {
  if (idleTimer) return;
  idleTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, slot] of pool) {
      if (slot.conn && now - slot.lastUsed > MCP_POOL_IDLE_MS) {
        const c = slot.conn;
        pool.delete(key);
        void c.close().catch(() => undefined);
      }
    }
    if (pool.size === 0 && idleTimer) {
      clearInterval(idleTimer);
      idleTimer = undefined;
    }
  }, 60_000);
  idleTimer.unref?.();
}

function connectSlot(
  key: string,
  slot: PoolSlot,
  opts: McpConnectOptions | undefined,
  connect: McpConnectFn,
): Promise<McpConnection> {
  if (slot.conn) return Promise.resolve(slot.conn);
  if (slot.connecting) return slot.connecting;
  slot.connecting = connect(slot.entry, opts).then(
    (conn) => {
      slot.conn = conn;
      slot.connecting = undefined;
      slot.lastUsed = Date.now();
      remember(key, conn);
      ensureIdleSweep();
      return conn;
    },
    (e) => {
      slot.connecting = undefined;
      throw e;
    },
  );
  return slot.connecting;
}

/** Drop a connection that failed under us; the next call reconnects. */
function invalidate(key: string, conn: McpConnection): void {
  const slot = pool.get(key);
  if (slot?.conn === conn) {
    slot.conn = undefined;
    void conn.close().catch(() => undefined);
  }
}

/** True when an executor's error looks like the CONNECTION failed (worth one
 *  reconnect), not the tool. `connectMcpServer`'s executor wraps a thrown
 *  transport error as `MCP tool "x" on server "y" failed: …`. */
function looksLikeTransportFailure(out: ToolOutput): boolean {
  return (
    out.isError === true &&
    /^MCP tool ".*" on server ".*" failed: /.test(out.content) &&
    /closed|not connected|ECONNRESET|EPIPE|socket|session|terminated|fetch failed|404/i.test(out.content)
  );
}

/** An executor that runs `toolName` on the pooled connection for `key`,
 *  connecting first if needed and reconnecting once if the connection died. */
function pooledExecutor(
  key: string,
  toolName: string,
  opts: McpConnectOptions | undefined,
  connect: McpConnectFn,
): Executor {
  return async (input, ctx) => {
    const slot = pool.get(key);
    if (!slot) {
      return { content: `MCP server for "${toolName}" is no longer registered.`, isError: true };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let conn: McpConnection;
      try {
        conn = await connectSlot(key, slot, opts, connect);
      } catch (e) {
        return {
          content: `Could not connect to MCP server "${slot.entry.name}": ${e instanceof Error ? e.message : String(e)}`,
          isError: true,
        };
      }
      slot.lastUsed = Date.now();
      const exec = conn.executors[toolName];
      if (!exec) {
        return {
          content: `MCP server "${slot.entry.name}" no longer offers "${toolName}". Its tool list changed; the next message will have the new list.`,
          isError: true,
        };
      }
      const out = await exec(input, ctx);
      if (attempt === 0 && looksLikeTransportFailure(out)) {
        invalidate(key, conn);
        continue;
      }
      return out;
    }
    return { content: `MCP server "${slot.entry.name}" could not be reached.`, isError: true };
  };
}

/**
 * The pooled, lazy equivalent of `loadMcpToolset`. Same result shape, so the
 * engine adapter swaps one call for the other.
 *
 * `connections` lists the servers that are CONNECTED right now (a lazily
 * deferred server is not yet one); `closeAll` closes nothing — the pool owns
 * the connections, and closing them per turn is exactly the cost this removes.
 */
export async function loadMcpToolsetPooled(
  entries: readonly McpEntry[],
  opts?: McpConnectOptions,
  connect: McpConnectFn = connectMcpServer,
): Promise<McpLoadResult> {
  loadCacheFile();
  const wanted = new Map(entries.map((e) => [mcpPoolKey(e), e]));

  // An entry that was removed or edited: its old connection goes.
  for (const [key, slot] of pool) {
    if (!wanted.has(key)) {
      pool.delete(key);
      if (slot.conn) void slot.conn.close().catch(() => undefined);
    }
  }

  const failures: { name: string; message: string }[] = [];
  const perEntry = await Promise.all(
    [...wanted].map(async ([key, entry]) => {
      let slot = pool.get(key);
      if (!slot) {
        slot = { entry, lastUsed: Date.now() };
        pool.set(key, slot);
      }
      // Nothing known about this server's tools yet: connect now.
      if (!slot.conn && !toolCache.has(key)) {
        try {
          await connectSlot(key, slot, opts, connect);
        } catch (e) {
          pool.delete(key);
          failures.push({ name: entry.name, message: e instanceof Error ? e.message : String(e) });
          return undefined;
        }
      }
      const tools: CachedTools = slot.conn
        ? {
            toolSchemas: slot.conn.toolSchemas,
            toolAnnotations: slot.conn.toolAnnotations,
            fingerprint: slot.conn.fingerprint,
            serverInfo: slot.conn.serverInfo,
          }
        : toolCache.get(key)!;
      const executors: Record<string, Executor> = {};
      for (const t of tools.toolSchemas) executors[t.name] = pooledExecutor(key, t.name, opts, connect);
      return { key, entry, tools, executors, conn: slot.conn };
    }),
  );

  const toolSchemas: ToolSchema[] = [];
  const executors: Record<string, Executor> = {};
  const toolAnnotations: Record<string, McpToolAnnotations> = {};
  const connections: McpConnection[] = [];
  // ENTRY order, as `loadMcpToolset` keeps it, so the tool list is stable.
  for (const r of perEntry) {
    if (!r) continue;
    toolSchemas.push(...r.tools.toolSchemas);
    Object.assign(executors, r.executors);
    Object.assign(toolAnnotations, r.tools.toolAnnotations);
    if (r.conn) connections.push(r.conn);
  }
  return {
    toolSchemas,
    executors,
    toolAnnotations,
    connections,
    failures,
    closeAll: async () => {},
  };
}

/** Close every pooled connection (app shutdown, tests). */
export async function closeMcpPool(): Promise<void> {
  const conns = [...pool.values()].flatMap((s) => (s.conn ? [s.conn] : []));
  pool.clear();
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = undefined;
  }
  await Promise.allSettled(conns.map((c) => c.close()));
}

/** Test seam: forget the pool and the cache without touching any file. */
export function resetMcpPoolForTests(): void {
  pool.clear();
  toolCache.clear();
  cacheLoadedFrom = undefined;
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = undefined;
  }
}
