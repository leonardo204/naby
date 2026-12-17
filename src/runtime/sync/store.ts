// src/runtime/sync/store.ts
//
// What device sync needs from the database, and nothing more. SqliteStore
// implements it (schema v26: sync_meta, sync_state, sync_tombstones,
// sync_project_map). It is NOT part of the general `Store` interface: only the
// durable driver syncs, and the shell never calls these.
//
// RAW ROWS ON PURPOSE. A message crosses devices as the exact payload text it
// was stored with, so its hash is the same on every device and re-inserting it
// reproduces the row byte for byte.
//
// No key material is ever stored here. Item ids are computed by the runner from
// local identifiers with the item-id key, which lives in the safeStorage vault.

export type SyncMessageRow = { seq: number; role: string; payload: string };

export type SyncSessionRow = {
  sessionId: string;
  providerId: string;
  title?: string;
  createdAt: number;
  lastUsedAt: number;
  cwd?: string;
  pinned: boolean;
  pinnedAt?: number;
  noLearn: boolean;
  fastGrowth: boolean;
  handoff?: string;
  rollingSummary?: string;
  rollingSummaryUpto?: number;
  /** v25: '' = child with unknown parent; absent = a conversation. */
  parentSessionId?: string;
  /** Where learning stopped (reflection_state), so no device learns it twice. */
  reflection?: { lastSeq: number; reflectedAt: number };
};

/** One participant of a conversation (session_participants). */
export type SyncParticipantRow = { agentId: string; status: string; addedBy: string; updatedAt: number };
/** One usage record (the `usage` table's columns, by name). */
export type SyncUsageRow = { seq: number } & Record<string, string | number | null>;

export type SyncItemKind = 'session' | 'chunk' | 'project';

export type SyncStateRow = {
  itemId: string;
  kind: SyncItemKind;
  /** Session id, project common id, or `<sessionId>:<chunkHash>` for a chunk. */
  localRef: string;
  /** The server rev this device last agreed with. */
  rev: number;
  /** Hash of the content last agreed with. */
  hash: string;
  /** The content last agreed with (JSON), for three-way merges. */
  base?: string;
};

export type SyncTombstone = { kind: 'session' | 'project'; localRef: string; deletedAt: number };

export type SyncProjectRow = {
  commonId: string;
  /** The folder on THIS device; absent = not linked here yet (read only). */
  localCwd?: string;
  /** Account-wide on/off (§5.5). */
  enabled: boolean;
  title?: string;
  /** `git` ids are derived from the remote; `random` ids are minted once. */
  idKind: 'git' | 'random';
  chatOnly: boolean;
  /** The user removed it from this device: not received again here (plan-naby 2.1). */
  dismissed?: boolean;
};

export interface SyncStore {
  /** Run `fn` in one transaction. Nothing inside may open its own. */
  syncTransaction<T>(fn: () => T): T;

  syncGetMeta(key: string): string | undefined;
  syncSetMeta(key: string, value: string | undefined): void;

  syncGetState(itemId: string): SyncStateRow | undefined;
  syncGetStateByRef(kind: SyncItemKind, localRef: string): SyncStateRow | undefined;
  syncListState(kind: SyncItemKind): SyncStateRow[];
  syncPutState(row: SyncStateRow): void;
  syncDeleteState(itemId: string): void;
  /** The server lost its data (new epoch): forget every agreement, keep the data. */
  syncResetState(): void;

  syncListTombstones(): SyncTombstone[];
  syncAddTombstone(t: SyncTombstone): void;
  syncClearTombstone(kind: SyncTombstone['kind'], localRef: string): void;

  syncListProjects(): SyncProjectRow[];
  syncPutProject(row: SyncProjectRow): void;

  syncListSessions(): SyncSessionRow[];
  syncReadSession(sessionId: string): SyncSessionRow | undefined;
  /** Upsert a session's row from a received manifest. Messages untouched. */
  syncWriteSession(row: SyncSessionRow): void;
  syncReadMessages(sessionId: string, fromSeq?: number): SyncMessageRow[];
  /** Whether a finished turn exists (one indexed row read). */
  syncHasAssistant(sessionId: string): boolean;
  /** Row count and last seq, without reading payloads: the cheap "did it change". */
  syncMessageTail(sessionId: string): { count: number; lastSeq: number };
  /** Insert rows at their given seqs (they must not exist yet). */
  syncInsertMessages(sessionId: string, rows: readonly SyncMessageRow[]): void;
  /** Delete the rows from `fromSeq` on (a diverged tail being replaced). */
  syncTruncateMessages(sessionId: string, fromSeq: number): void;
  /** Delete a session because another device's user deleted it. No tombstone. */
  syncDeleteSessionFromRemote(sessionId: string): void;
  /** Forget the engine resume handles of a session whose transcript another
   *  device changed; the next turn replays the transcript instead (§2.3). */
  syncClearResume(sessionId: string): void;
  /** Point a project's sessions at a cwd (placeholder → folder, or back). */
  syncRelinkSessions(fromCwd: string, toCwd: string): void;

  syncReadParticipants(sessionId: string): SyncParticipantRow[];
  syncWriteParticipants(sessionId: string, rows: readonly SyncParticipantRow[]): void;
  syncReadUsage(sessionId: string): SyncUsageRow[];
  /** Replace a session's usage records with these. */
  syncReplaceUsage(sessionId: string, rows: readonly SyncUsageRow[]): void;
  /** Cheap change marker for participants and usage (for the fingerprint). */
  syncExtrasTail(sessionId: string): string;

  /**
   * Move a project from one folder path to another everywhere it is named
   * (plan-naby 2.3): the project row, its sessions, project-scoped memory,
   * memory pages and journal, harness items, todos, the sidebar order and
   * groups, and the active-session keys. One transaction. `memory_revisions`
   * keeps its history as written. Refuses when `toCwd` is already a project.
   */
  syncMoveProject(fromCwd: string, toCwd: string): void;
}

/** Meta keys. */
export const SYNC_META = {
  cursor: 'cursor',
  epoch: 'epoch',
  userId: 'user_id',
  /** 'on' once tab close no longer deletes (plan-naby 2.1/2.4): user deletes then travel. */
  deletes: 'deletes',
} as const;

/** The cwd given to a received project's sessions until a folder is linked. */
export function placeholderCwd(commonId: string): string {
  return `naby-sync:${commonId}`;
}
export function isPlaceholderCwd(cwd: string | undefined): boolean {
  return !!cwd && cwd.startsWith('naby-sync:');
}
