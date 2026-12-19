// src/runtime/sync/codec.ts
//
// HOW A CONVERSATION BECOMES SYNC ITEMS (skill-hub-sync §5.2).
//
//   * CHUNKS: runs of finished messages. A chunk never changes once uploaded:
//     its id is HMAC(item-id key, "chunk" | session id | CONTENT HASH), so the
//     same id always means the same rows. (The server answers "ok" to a chunk
//     it already has; were the id not content-derived, a different chunk under
//     the same id would be accepted and silently lost.)
//   * MANIFEST: one `record` per session — the session's fields and its ordered
//     chunk list. Only the manifest's rev moves. Chunks are all uploaded BEFORE
//     the manifest that names them, so a half-finished upload never shows a
//     broken conversation.
//   * PROJECT: one `record` per project common id.
//
// Every plaintext carries `v`. A device that receives a higher `v` than it
// understands does not store the item and asks for an update (§7).

import { lp, sha256Hex } from './crypto.js';
import type { SyncMessageRow, SyncParticipantRow, SyncSessionRow, SyncUsageRow } from './store.js';

export const SYNC_FORMAT_VERSION = 1;

/** Plain bytes per chunk. gzip shrinks it well under the 2 MB ciphertext cap. */
export const CHUNK_TARGET_BYTES = 1_000_000;

export type ChunkRef = { hash: string; from: number; count: number };

export type SessionMeta = {
  providerId: string;
  title?: string;
  createdAt: number;
  lastUsedAt: number;
  pinned: boolean;
  pinnedAt?: number;
  noLearn: boolean;
  fastGrowth: boolean;
  handoff?: string;
  rollingSummary?: string;
  rollingSummaryUpto?: number;
  parentSessionId?: string;
  reflection?: { lastSeq: number; reflectedAt: number };
};

export type SessionManifest = {
  v: number;
  type: 'session';
  sessionId: string;
  /** Project common id; absent = a projectless conversation. */
  projectId?: string;
  meta: SessionMeta;
  chunks: ChunkRef[];
  /** Who takes part (session_participants). */
  participants?: SyncParticipantRow[];
  /** Token usage per turn (the `usage` table). */
  usage?: SyncUsageRow[];
};

export type ChunkBody = { v: number; type: 'chunk'; sessionId: string; rows: SyncMessageRow[] };

export type ProjectRecord = {
  v: number;
  type: 'project';
  commonId: string;
  title?: string;
  enabled: boolean;
  idKind: 'git' | 'random';
  chatOnly: boolean;
  pinned?: boolean;
  /**
   * For git projects: the normalized remote and the path inside the repo.
   * `url` (plan-naby 2.3b) is what a device without the repository clones —
   * the remote as configured, credentials removed (`cloneableGitUrl`); absent
   * for a remote no other machine can reach (a local path). `branch` is the
   * branch checked out when the record was written, for the clone's checkout.
   * Both optional: an older app neither writes nor needs them.
   */
  git?: { remote: string; relPath: string; url?: string; branch?: string };
};

/**
 * THE APPROVED DEVICES (skill-hub-sync §4.2): the public keys this account's
 * devices agreed to share keys with, and the recovery public key. Encrypted like
 * every item, so the server can neither read nor extend it. A device wraps keys
 * only for keys on this list; a new device checks its approver is on it.
 */
export type TrustRecord = {
  v: number;
  type: 'trust';
  devices: { id: string; publicKey: string }[];
  recoveryPublicKey: string;
};

/**
 * THE SIDEBAR'S ORDER AND GROUPS (plan-naby 2.3), by project common id. One
 * record for the account; the later edit wins (§5.4: settings).
 */
export type LayoutRecord = {
  v: number;
  type: 'layout';
  order: string[];
  groups: { id: string; name: string; collapsed: boolean; members: string[] }[];
};

export type SyncPlain = SessionManifest | ChunkBody | ProjectRecord | TrustRecord | LayoutRecord;

/** The hash of a run of rows: what makes a chunk's identity. */
export function rowsHash(rows: readonly SyncMessageRow[]): string {
  return sha256Hex(Buffer.concat(rows.map((r) => lp(String(r.seq), r.role, r.payload))));
}

export function metaOf(row: SyncSessionRow): SessionMeta {
  // Fixed key order: the manifest hash must not depend on how a row was built.
  return {
    providerId: row.providerId,
    ...(row.title !== undefined ? { title: row.title } : {}),
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    pinned: row.pinned,
    ...(row.pinnedAt !== undefined ? { pinnedAt: row.pinnedAt } : {}),
    noLearn: row.noLearn,
    fastGrowth: row.fastGrowth,
    ...(row.handoff !== undefined ? { handoff: row.handoff } : {}),
    ...(row.rollingSummary !== undefined ? { rollingSummary: row.rollingSummary } : {}),
    ...(row.rollingSummaryUpto !== undefined ? { rollingSummaryUpto: row.rollingSummaryUpto } : {}),
    ...(row.parentSessionId !== undefined ? { parentSessionId: row.parentSessionId } : {}),
    ...(row.reflection ? { reflection: { lastSeq: row.reflection.lastSeq, reflectedAt: row.reflection.reflectedAt } } : {}),
  };
}

export function rowFromMeta(sessionId: string, meta: SessionMeta, cwd: string | undefined): SyncSessionRow {
  return {
    sessionId,
    providerId: meta.providerId,
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    createdAt: meta.createdAt,
    lastUsedAt: meta.lastUsedAt,
    ...(cwd !== undefined ? { cwd } : {}),
    pinned: meta.pinned,
    ...(meta.pinnedAt !== undefined ? { pinnedAt: meta.pinnedAt } : {}),
    noLearn: meta.noLearn,
    fastGrowth: meta.fastGrowth,
    ...(meta.handoff !== undefined ? { handoff: meta.handoff } : {}),
    ...(meta.rollingSummary !== undefined ? { rollingSummary: meta.rollingSummary } : {}),
    ...(meta.rollingSummaryUpto !== undefined ? { rollingSummaryUpto: meta.rollingSummaryUpto } : {}),
    ...(meta.parentSessionId !== undefined ? { parentSessionId: meta.parentSessionId } : {}),
    ...(meta.reflection ? { reflection: meta.reflection } : {}),
  };
}

/** Canonical hash of a manifest's content (independent of the random nonce). */
export function manifestHash(m: SessionManifest): string {
  return sha256Hex(JSON.stringify(m));
}

export function projectHash(p: ProjectRecord): string {
  return sha256Hex(JSON.stringify(p));
}

/**
 * Cut new rows into chunks of about CHUNK_TARGET_BYTES. A single row larger
 * than the target goes alone.
 */
export function cutChunks(rows: readonly SyncMessageRow[]): SyncMessageRow[][] {
  const out: SyncMessageRow[][] = [];
  let cur: SyncMessageRow[] = [];
  let size = 0;
  for (const r of rows) {
    const n = r.payload.length + r.role.length + 16;
    if (cur.length > 0 && size + n > CHUNK_TARGET_BYTES) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(r);
    size += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * The chunk list for the rows a device holds, reusing the chunks already agreed
 * when they still match the rows. Returns the list and the rows of the chunks
 * that are new.
 */
export function chunkList(
  rows: readonly SyncMessageRow[],
  agreed: readonly ChunkRef[],
): { chunks: ChunkRef[]; fresh: { ref: ChunkRef; rows: SyncMessageRow[] }[] } {
  const chunks: ChunkRef[] = [];
  let at = 0;
  for (const c of agreed) {
    if (c.from !== at || at + c.count > rows.length) break;
    if (rowsHash(rows.slice(at, at + c.count)) !== c.hash) break;
    chunks.push(c);
    at += c.count;
  }
  const fresh: { ref: ChunkRef; rows: SyncMessageRow[] }[] = [];
  for (const part of cutChunks(rows.slice(at))) {
    const ref = { hash: rowsHash(part), from: at, count: part.length };
    chunks.push(ref);
    fresh.push({ ref, rows: part });
    at += part.length;
  }
  return { chunks, fresh };
}

export function encodePlain(p: SyncPlain): Buffer {
  return Buffer.from(JSON.stringify(p), 'utf8');
}

export class SyncFormatError extends Error {
  constructor(
    message: string,
    readonly tooNew = false,
  ) {
    super(message);
    this.name = 'SyncFormatError';
  }
}

export function decodePlain(raw: Buffer): SyncPlain {
  let j: unknown;
  try {
    j = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new SyncFormatError('item is not JSON');
  }
  const o = j as { v?: unknown; type?: unknown };
  if (typeof o.v !== 'number') throw new SyncFormatError('item has no format version');
  if (o.v > SYNC_FORMAT_VERSION) throw new SyncFormatError(`item format ${o.v} is newer than ${SYNC_FORMAT_VERSION}`, true);
  if (o.type !== 'session' && o.type !== 'chunk' && o.type !== 'project' && o.type !== 'trust' && o.type !== 'layout') throw new SyncFormatError('unknown item type');
  return j as SyncPlain;
}
