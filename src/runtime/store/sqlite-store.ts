// src/runtime/store/sqlite-store.ts
//
// SqliteStore — the DURABLE `Store` driver (F1-05, contract §6).
//
// WHY `node:sqlite` AND NOT better-sqlite3
// ----------------------------------------
// better-sqlite3 is a NATIVE module. Shipping one inside Electron drags back
// the entire burden we just paid to remove by moving production off the Claude
// Agent SDK: an `electron-rebuild` step against Electron's own ABI, an
// `asar-unpack` rule so the .node binary is loadable from the packaged app, and
// a per-OS prebuild matrix (three OSes, and the rebuild must happen on each).
// `node:sqlite` is BUILT INTO Node 24 — no native dependency, no rebuild step,
// no unpack rule, nothing added to the installer.
//
// THE CAVEAT, STATED PLAINLY
// --------------------------
// `node:sqlite` is EXPERIMENTAL in Node 24: it emits an ExperimentalWarning on
// load and its API may change in a future Node major. More sharply for us, its
// availability inside ELECTRON is not yet verified — Electron ships its own
// Node build and can compile out or lag a built-in module.
//
//   ==> F1-02 / SPIKE-04 MUST verify `require('node:sqlite')` resolves and
//       opens a database inside the Electron main process, on all three OSes.
//
// That unverified assumption is precisely why `Store` (store.ts) exists as an
// interface rather than this class being the runtime's direct dependency. If
// SPIKE-04 comes back negative, the fallback is a new driver file implementing
// the same interface — better-sqlite3 with the rebuild burden accepted, or a
// WASM build — and the runtime above does not change at all.

import { createRequire } from 'node:module';
// TYPE-ONLY import: `import type` is erased, so it does NOT load node:sqlite —
// which matters, because loading it is what emits the experimental warning, and
// a static ESM import is hoisted above any code that could suppress it. The
// actual load happens lazily inside openSilently() below.
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import { logActivity, registerActivityLogStore, SECRET_SETTING_KEY_RE } from '../activity-log.js';
import { decideMemoryWrite } from '../memory-gate.js';
import { decideHarnessImport, provenanceForWrite } from '../harness-gate.js';
import { buildHarnessSet, mergeHarnessSet } from './harness-set.js';
// The "is this the same claim" rule (P3-M8b §5.3) lives with the type so both
// drivers reset corroboration on exactly the same edits.
import { compareTodos, isEmptyDraft, normalizeTodoDue, todoChangeEvents, sameMemoryValue, stampMessageTime, TODO_NOTE_MAX, TODO_TITLE_MAX, validatePageInput, type ScheduledTaskRow, type ScheduledTaskInput } from './store.js';
import { installMemoryRevisions } from '../memory-revisions.js';
// The strength ceiling (P3-M13b §3.2) lives with the rest of the decay model in
// memory-hygiene, so the SQL that raises strength and the predicate that reads it
// can never disagree about the cap.
import { STRENGTH_CAP } from '../memory-hygiene.js';
// memory-tiers (v18): the tier a row enters use in (R1–R3), the migration's
// assignment (R21) and the once-a-day strength rule (R10) are the runtime's pure
// rules — the store applies them so neither driver can skip them.
import {
  initialMemoryTier,
  isStatedProvenance,
  migratedMemoryTier,
  MEMORY_TIERS_MIGRATED_AT_KEY,
  startOfLocalDay,
} from '../memory-tiers.js';
import type { RollingSummary, RuntimeMessage, TurnStats } from '../engine.js';
import type { ParticipantProfile } from '../participants.js';
import {
  SYNC_META,
  type SyncItemKind,
  type SyncMessageRow,
  type SyncParticipantRow,
  type SyncUsageRow,
  type SyncProjectRow,
  type SyncSessionRow,
  type SyncStateRow,
  type SyncStore,
  type SyncTombstone,
} from '../sync/store.js';
import { RECOMMEND_BACKFILL_LIMIT, RECOMMEND_EVERY } from '../participant-recommend.js';
import type {
  MemoryActorContext,
  MemoryEmbedding,
  MemoryBriefMode,
  MemoryJournalEntry,
  MemoryJournalInput,
  MemoryPage,
  MemoryPageInput,
  MemoryPageMembership,
  MemoryPageOrigin,
  MemoryRevision,
  MemoryRevisionInput,
  MemoryRevisionTarget,
  Agent,
  AgentInput,
  EvalEvent,
  EvalEventDeleteSelector,
  EvalEventInput,
  EvalEventKind,
  GoldenConsent,
  GoldenItem,
  GoldenItemInput,
  HarnessImportRequest,
  HarnessItem,
  HarnessKind,
  HarnessProvenance,
  HarnessRemoveSelector,
  HarnessScope,
  HarnessSet,
  HarnessStatus,
  HarnessTrust,
  MemoryDeleteSelector,
  MemoryItem,
  MemoryPairRelation,
  MemoryPairVerdict,
  MemoryProvenance,
  MemoryQuestion,
  MemoryQuestionAnswer,
  MemoryQuestionCandidate,
  MemoryQuestionInput,
  MemoryQuestionKind,
  MemoryQuestionStatus,
  MemoryScope,
  MemoryStatus,
  MemorySupersededReason,
  MemoryAnchorOrigin,
  MemoryTier,
  MemoryTierEvidence,
  MemoryTierPatch,
  MemoryType,
  MemoryVolatility,
  MemoryWriteRequest,
  McpEntry,
  PolicyRule,
  PolicyRuleInput,
  Project,
  ParticipantRecommendation,
  ParticipantRecommendationDraft,
  ParticipantRecommendationInput,
  ParticipantRecommendationKind,
  ParticipantRecommendationStatus,
  RecommendationCandidate,
  RecommendationCursor,
  ReflectionCursor,
  SessionDraft,
  SessionParticipant,
  SessionParticipantAddedBy,
  SessionParticipantStatus,
  ScopedMemoryQuery,
  SessionRef,
  Store,
  TrustTier,
  UsageRecord,
  TodoActor,
  TodoEvent,
  TodoEventKind,
  Todo,
  TodoInput,
  TodoListOptions,
  TodoPatch,
  TodoSourceKind,
  TodoStatus,
} from './store.js';

// ---------------------------------------------------------------------------
// Experimental-warning suppression — TARGETED, not blanket.
// ---------------------------------------------------------------------------
//
// LOADING node:sqlite emits `ExperimentalWarning: SQLite is an experimental
// feature...`. In a desktop app that fires on every launch and trains the user
// (and us) to ignore stderr. We suppress EXACTLY that one warning, for EXACTLY
// the duration of the module load, by delegating everything else to the
// original `process.emitWarning`. A blanket
// `process.removeAllListeners('warning')` or a `--no-warnings` flag would also
// hide deprecations and real problems, so neither is used.
//
// The load is deliberately LAZY (createRequire, not a static import): a static
// ESM import is hoisted above every statement in this module, so the warning
// would already have been emitted before any suppression could be installed.

type SqliteModule = { DatabaseSync: new (path: string) => DatabaseSyncType };

const nodeRequire = createRequire(import.meta.url);
let sqliteModule: SqliteModule | undefined;

function loadSqlite(): SqliteModule {
  if (sqliteModule) return sqliteModule;
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]): void => {
    const message = typeof warning === 'string' ? warning : (warning?.message ?? '');
    const first = rest[0];
    const type =
      typeof first === 'string'
        ? first
        : ((first as { type?: string } | undefined)?.type ?? '');
    if (type === 'ExperimentalWarning' && /SQLite/i.test(message)) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqliteModule = nodeRequire('node:sqlite') as SqliteModule;
    return sqliteModule;
  } finally {
    process.emitWarning = original;
  }
}

function openSilently(path: string): DatabaseSyncType {
  return new (loadSqlite().DatabaseSync)(path);
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
//
// SCHEMA VERSION lives in SQLite's `user_version` pragma so a future migration
// can branch on it. Bump it whenever the DDL below changes and add the matching
// migration step in `migrate()`.
//
// KEYING (contract §6, load-bearing): every table is keyed by SESSION ID. There
// is no provider or engine column ANYWHERE except `sessions.provider_id`, which
// is documented in the contract as "last provider used — a hint, not a
// constraint". Nothing reads it to decide what a session may do; it exists so
// the UI can show what answered last and pre-select it. Adding a provider or
// engine dimension to messages/memory would break the provider-switch property
// that F1-05 and SPIKE-07 exist to protect.

// v2 adds the `usage` table (F1-07) and the `settings` table (F1-08). Both are
// additive and every statement is IF NOT EXISTS, so an existing v1 database
// picks them up on next open with no data migration — the version is stamped to
// record that it happened.
//
// v3 adds the `projects` table (Naby-owned, keyed by cwd) and three columns on
// `sessions` — cwd (the owning-project LINK, not a key), pinned, status. The
// table and its index are IF NOT EXISTS so a fresh open is a no-op, and the
// three session columns are declared directly in the CREATE TABLE below so a
// BRAND-NEW database (current === 0) already has them. Because SQLite's
// `ALTER TABLE ... ADD COLUMN` cannot be IF NOT EXISTS-guarded, an EXISTING v1/
// v2 database instead picks the columns up through the version-gated ALTERs in
// migrate() (run only when 0 < current < 3). Additive: no backfill, no loss.
//
// v4 (Phase 1.5) replaces the session-scoped `memory(session_id, key, value)`
// table with the SCOPED `memory_items` table (user/project/session/org scope,
// provenance, type, confidence, status — phase-1_5-memory-contracts §3). The
// migration is LOSSLESS: every existing `memory` row is back-filled as
// {scope:'session', scopeKey:session_id, type:'working', provenance.source:
// 'user', status:'confirmed', confidence:1} and the old table is dropped, so the
// legacy setMemory/getMemory/getAllMemory path keeps behaving exactly as before
// (it now reads/writes the scope='session' view of memory_items).
//
// v5 (Phase 1.5 P15-04) adds the `golden_items` table — a per-user HOLDOUT of
// real artifacts, held OUT of learning and reserved as a fixed evaluation set
// (phase-1_5-personalization-data-layer §5). It is purely ADDITIVE: the table
// and its index are IF NOT EXISTS in the DDL, so a brand-new database gets it on
// first open and an existing v4 database picks it up on next open with NO data
// migration and NO loss (memory_items, sessions, everything else untouched). The
// version is bumped only to record that it happened. The excluded-from-learning
// invariant is structural: no injection or extraction path reads this table.
//
// v6 (Phase 1.6 HP-01) adds the `harness_items` table — Naby-owned, scoped
// commands/skills/subagents with provenance (phase-1_6-harness-contracts §2/§3).
// Purely ADDITIVE, exactly like v5: the table and its indexes are IF NOT EXISTS
// in the DDL, so a brand-new database gets it on first open and an existing v5
// database picks it up on next open with NO data migration and NO loss
// (memory_items, golden_items, sessions, everything else untouched). NO BACKFILL.
// The version is bumped only to record that it happened. Self-healing:
// re-opening is a no-op. (scope, scope_key, kind, name) is the upsert identity;
// the kind-specific payload is stored as a JSON column (a store-internal detail
// — the interface exposes typed command/skill/subagent). CASCADE EXEMPTION
// (§2): deleteSession never touches harness; removeProject removes only
// scope='project' harness for that cwd; user/org survive — enforced in the
// methods, not by any FK.
//
// v8 (Phase 3 P3-M8a) adds the `reflection_state` table — one row per session
// recording how far the session-reflection pass has read its transcript
// (specs/phase-3-continuous-learning.md §4.5). Purely ADDITIVE, exactly like v5
// and v6: the table is IF NOT EXISTS in the DDL, so a brand-new database gets it
// on first open and an existing v7 database picks it up on next open with NO data
// migration and NO loss (a session with no row simply reads as "never reflected
// on"). The version is bumped only to record that it happened. UNLIKE every other
// session-linked table this one IS deleted with its session — the cursor is
// progress state, not the user's record (see `ReflectionCursor` in store.ts).
//
// v9 (Phase 3 P3-M8b) adds the `memory_observations` table — which DISTINCT
// sessions agree with a memory item's CURRENT value
// (specs/phase-3-continuous-learning.md §5.3). Purely ADDITIVE, exactly like v5,
// v6 and v8: the table and its index are IF NOT EXISTS in the DDL, so a brand-new
// database gets them on first open and an existing v8 database picks them up on
// next open with NO data migration and NO loss. NO BACKFILL — and the absence of
// one is correct rather than lazy: an existing row's history of which sessions
// agreed with it was never recorded, so inventing observations for it would mean
// inventing evidence, and the honest reading of a pre-v9 row is "corroborated by
// nobody yet". Rows are written only by putMemory and are cascade-deleted with
// their memory item AND with the session that produced them.
/**
 * Exported so tests and spikes can assert "stamped to the CURRENT version"
 * instead of hardcoding a number that goes stale on the next migration — which
 * is exactly what happened when v7 landed and spike:harness started failing on
 * a lossless migration it had verified correctly.
 */
//
// v10 (Phase 3 P3-M10) adds TWO COLUMNS and no tables
// (specs/phase-3-memory-hygiene.md §2.1/§3): `memory_items.last_injected_at`
// (epoch ms, NULL = never used) and `sessions.no_learn` (0/1, DEFAULT 0). Both
// are added by `ALTER TABLE ... ADD COLUMN`, which — unlike CREATE TABLE — has no
// IF NOT EXISTS form, so each one is gated on the COLUMN being absent rather than
// on the version number. That is deliberate and it is what makes the migration
// self-healing: a database that skipped versions, or one whose user_version was
// stamped before a crash, still lands with exactly the right columns and never
// throws "duplicate column name" on a second open. NO BACKFILL, and its absence
// is again the honest reading rather than laziness: no row has an access history
// we never recorded (NULL means "never used", and `memoryLastAccessAt` falls back
// to updated_at so nothing is treated as stale for lack of data), and no existing
// session was a non-learning one.
//
// v11 (Phase 3 P3-M12b) adds ONE COLUMN and no tables: `sessions.fast_growth`
// (0/1, DEFAULT 0), the flag that marks a session the user opened to help naby
// learn faster (specs/phase-3-fast-evolution.md §3.3). Added the same way v10's
// two were — an `ALTER TABLE ... ADD COLUMN` gated on the COLUMN being absent
// rather than on the version number, so a database that skipped versions or was
// stamped before a crash still self-heals and never throws "duplicate column
// name". NO BACKFILL, and again that is the honest reading rather than laziness:
// every session that existed before this flag was ordinary work, and marking any
// of them as practice would retroactively discount a record the user earned.
//
// v12 (Phase 3 P3-M13) adds FIVE COLUMNS to `memory_items` and no tables
// (specs/phase-3-conversational-learning-hardening.md §3.1/§3.2):
// `superseded_at` (epoch ms, NULL = still current), `superseded_by` (the id of
// the memory that replaced it), `prov_supersedes` (the RESERVATION: which row
// this one will replace once it is confirmed), `volatility` (stable | transient;
// NULL = stable) and `strength` (REAL NOT NULL DEFAULT 1 — the S of the
// retrievability curve). Added exactly the way v10's and v11's were: an
// `ALTER TABLE ... ADD COLUMN` gated on the COLUMN being absent rather than on
// the version number, so a database that skipped versions or was stamped before
// a crash self-heals and never throws "duplicate column name".
//
// NO BACKFILL, and every default is the honest reading rather than a convenient
// one. NULL `superseded_at` says "nothing has replaced this", which is true of
// every row that existed before supersession did. NULL `volatility` reads as
// `stable`, which is the reading that cannot cause harm — an untagged fact can
// therefore never be erased by a passing detail that claims to contradict it.
// And `strength` DEFAULT 1 is not a placeholder: S = 1 makes the continuous
// decay curve reproduce the old 30-day/90-day cliffs EXACTLY, so an existing
// install's stale set is byte-for-byte what it was the day before the upgrade,
// and every row earns its slower ageing from its own use afterwards.
// v13 (session-context-management §2.2/§2.3) adds THREE COLUMNS to `sessions` and
// no tables: `handoff` (the previous session's summary, injected into every turn of
// this one — NULL = this session was not continued from another), `rolling_summary`
// (what the AI-SDK engine folded the older turns of THIS session into) and
// `rolling_summary_upto` (how many leading messages that summary covers, which is
// what makes reusing it safe rather than hopeful).
//
// COLUMNS AND NOT SETTINGS, deliberately. Both are read on the HOT PATH — the
// handoff on every turn of the session while the system prompt is assembled, the
// rolling summary on every AI-SDK payload build — which is precisely the shape
// `sessions.fast_growth` has, and it is read the same way: one row the engine
// already loads (`getSession`), no second lookup. `session.customTitle.*` is the
// counter-example and rightly so — a title is read when a LIST is drawn, not when
// a turn runs.
//
// Added the same way v10-v12's were: an `ALTER TABLE ... ADD COLUMN` gated on the
// COLUMN being absent rather than on the version number, so a database that
// skipped versions or was stamped before a crash self-heals and never throws
// "duplicate column name". NO BACKFILL, and NULL is the honest reading in all
// three cases: no session that predates this was continued from another one, and
// none of them ever folded a payload.
//
// v14 — CONVERSATION PARTICIPANTS (multi-agent-chat §8.1, MAC-M1). Two additive
// changes. `agents.profile` (TEXT, JSON ParticipantProfile) holds a participant's
// identity, knowledge and guardrails in ONE column, so both drivers and `toAgent`
// change once rather than per field; it is NULL for persona/custom rows. Added by
// the same column-absence-gated ALTER as v10-v13 (and present in the CREATE for a
// fresh database). `session_participants` is a new table (IF NOT EXISTS), keyed
// (session_id, agent_id), recording which participants a session holds and
// whether the user declined one — naby itself is never a row. No backfill: no
// session had participants before this.
//
// v15 — PARTICIPANT RECOMMENDATIONS (multi-agent-chat §8.13, MAC-M6). Two new
// tables, both IF NOT EXISTS and both session state: `participant_recommendations`
// (naby's background suggestions — an `existing` participant by `agent_id`, or a
// `new` draft as JSON — with their pending/accepted/dismissed status) and
// `participant_recommendation_cursor` (how many user messages the last analysis
// of each session saw). Purely additive, no ALTER, no backfill: an upgraded
// database simply has no recommendations and no cursors, which is exactly what
// lets the boot sweep back-fill it (D18).
//
// v16 — MEMORY AUTO-APPLY (specs/memory-auto-apply.md §7 R35). Two tables and
// five `memory_items` columns. The columns: `prov_evidence_quote` (the user's own
// words a memory was read out of, kept only when found verbatim), `prov_basis_kind`
// (stated | inferred), `superseded_reason` (who retired a row: tidy-* / review /
// question), `review_state` ('pending' while a row waits for its model review) and
// `reviewed_at` (when a model last compared the row with its scope). Added by the
// same column-absence-gated ALTER as v10-v14, and present in the CREATE for a fresh
// database. The tables, both IF NOT EXISTS: `memory_pair_verdicts` (a judged pair
// is never asked again until one side changes, R16) and `memory_questions` (what
// naby is waiting to ask, R25).
//
// NO BACKFILL, and every NULL is the honest reading: an existing row has no quote
// (none was ever asked for), no basis, no review pending, and was never compared
// — which is exactly what puts it in the tidy backlog (R14). An existing
// `confirmed` row keeps injecting; nothing about it changes until a review looks.
//
// v17 (memory-auto-apply R45): `memory_items.summary`, the short line shown when
// showing a long value. Same column-absence-gated ALTER; NULL = not summarized yet.
//
// v18 — MEMORY TIERS (specs/memory-tiers.md). Eight `memory_items` columns and one
// `memory_observations` column, by the same column-absence-gated ALTER:
// `memory_tier` (short | long | anchored; NULL for a row not in use), `tier_since`
// (when it entered that tier — the retention clock), `archived_at` (R11),
// `anchor_origin` (auto | explicit | user), `anchor_blocked` (R6: the user undid an
// anchoring — never automatically again), `anchor_candidate` (R17: met R5 while the
// anchored budget was full), `pin_requested` (R5: an explicit pin waiting for the
// review) and `injection_log` (R4: the first injection per session, as a small
// JSON list — only short rows need it, so it is a column rather than a table);
// `memory_observations.stated` marks an agreement that was the user's own
// verified words (R5).
//
// THE ONE BACKFILL IN THIS SERIES (R21): when `memory_tier` is added to an
// existing table, every confirmed row gets a tier — long for a user-tier stated
// row or one corroborated in two or more sessions, short otherwise — and the
// migration instant is written to settings so nothing is archived for 30 days
// (R22). Strength is kept (R23).
// v19 (memory-pages §13.1): four new tables — memory_pages, memory_page_members,
// memory_journal, memory_revisions. All additive; membership lives in its own
// table so memory_items (and every gate and tier rule on it) is untouched. No
// backfill here: filing existing facts into pages is a one-time runtime step
// (`migrateMemoryToPages`) that records its own revisions.
// v20 (memory-pages §9a R58): memory_embeddings — one vector per (target, model).
// v21 (device-handoff R11, DH-3): session_drafts — one unsent composer draft per
// session (text + attached file paths + the screen that wrote it). A new table
// (IF NOT EXISTS), purely additive, no backfill: no draft was ever persisted.
// Session state: deleted with its session and with the project that owns it.
// v22 (performance, 2026-12-08): eval_events_by_agent_kind — the ledger reads
// one kind at a time (growthRead `readLedgerByKind`), newest first. With only
// (agent_id, at) SQLite walked every row of the agent (60k autonomous rows on a
// real DB) and sorted them to return 200 check-ins; the "/" palette pays this
// for every open composer on window focus. An index only, IF NOT EXISTS.
// v25 (child sessions): `sessions.parent_session_id`. A nested run's session
// (Agent tool, background task, independent check, review loop) names the
// conversation it worked for, and the session lists leave it out. Column-gated
// ALTER; the one backfill marks the delegated sessions that already exist, which
// carry the `[delegated] @` title, with '' ("child, parent unknown").
// v26 (device sync, plan-naby 2.1): four additive tables — sync_meta (cursor,
// epoch), sync_state (what this device last agreed with the server, per item),
// sync_tombstones (what the USER deleted, to send) and sync_project_map
// (project common id ↔ this device's folder). IF NOT EXISTS, no backfill. No key
// material: item ids are computed from local identifiers by the runner.
// v27 (specs/scheduled-tasks.md §2.1): scheduled_tasks — the scheduler's tasks,
// moved out of ~/.cockpit/scheduled-tasks.json so device sync can carry them.
// `data` is the shell's task as JSON (the runtime does not read it); `run_on`
// names the one device that runs it. IF NOT EXISTS, no backfill here — the
// shell imports the JSON file once on its first start.
export const SCHEMA_VERSION = 27;

const DDL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id   TEXT PRIMARY KEY,
  provider_id  TEXT NOT NULL,          -- last provider used: a HINT, not a constraint
  title        TEXT,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  cwd          TEXT,                          -- owning project (a LINK, not a key); NULL = projectless
  pinned       INTEGER NOT NULL DEFAULT 0,    -- 0/1
  pinned_at    INTEGER,                       -- WHEN it was pinned; NULL = not pinned
  status       TEXT,                          -- e.g. 'active' | 'ended'; NULL = unknown
  no_learn     INTEGER NOT NULL DEFAULT 0,    -- v10: 1 = temporary session, nothing is learned from it
  fast_growth  INTEGER NOT NULL DEFAULT 0,    -- v11: 1 = fast-growth session; its check-ins are drills
  handoff      TEXT,                          -- v13: previous session's handoff summary; NULL = not continued from one
  rolling_summary      TEXT,                  -- v13: what the older turns of THIS session were folded into
  rolling_summary_upto INTEGER,               -- v13: how many leading messages that summary covers
  parent_session_id    TEXT                   -- v25: child session's parent; '' = unknown; NULL = a conversation
);

CREATE TABLE IF NOT EXISTS messages (
  session_id TEXT NOT NULL,
  seq        INTEGER NOT NULL,          -- explicit ordering; never rely on rowid
  role       TEXT NOT NULL,             -- 'user' | 'assistant' | 'tool'
  payload    TEXT NOT NULL,             -- the RuntimeMessage, as JSON
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS messages_by_session ON messages (session_id, seq);

-- v4 (Phase 1.5). SCOPED memory with provenance (phase-1_5-memory-contracts
-- §3). Replaces the session-scoped memory(session_id, key, value) table; the
-- legacy rows are back-filled into this one by migrate() and the old table is
-- dropped. (scope, scope_key, key) is the upsert identity; id is the
-- provenance/rollback handle. The CASCADE EXEMPTION (§2/§6) is enforced in
-- deleteSession/removeProject, not by any FK — user/org rows have no session or
-- project owner and are never cascaded.
CREATE TABLE IF NOT EXISTS memory_items (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL,   -- session | project | user | org
  scope_key         TEXT NOT NULL,   -- sessionId | cwd | userId | orgId
  type              TEXT NOT NULL,   -- working | episodic | semantic | procedural
  key               TEXT NOT NULL,   -- stable slug within (scope, scope_key)
  value             TEXT NOT NULL,
  prov_source       TEXT NOT NULL,   -- user | artifact | external (trust tier)
  prov_session_id   TEXT,            -- session it was learned in (rollback)
  prov_basis        TEXT,            -- short "why this was written"
  prov_created_from TEXT,            -- eval_event / message id, if any
  confidence        REAL NOT NULL,   -- 0..1 (1 for user-confirmed)
  status            TEXT NOT NULL,   -- proposed | confirmed
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_injected_at  INTEGER,         -- v10: last USE (injected/confirmed/edited); NULL = never
  superseded_at     INTEGER,         -- v12: WHEN a newer memory replaced this; NULL = current
  superseded_by     TEXT,            -- v12: the memory_items.id that replaced it
  prov_supersedes   TEXT,            -- v12: RESERVATION — the row this one replaces once confirmed
  volatility        TEXT,            -- v12: stable | transient; NULL reads as stable
  strength          REAL NOT NULL DEFAULT 1,  -- v12: S of R = exp(-t / (S x 30d)); 1..STRENGTH_CAP
  prov_evidence_quote TEXT,          -- v16: the user's verbatim words, when found in the session
  prov_basis_kind   TEXT,            -- v16: stated | inferred; NULL = unknown
  superseded_reason TEXT,            -- v16: who superseded it (tidy-* | review-contradicts | question)
  review_state      TEXT,            -- v16: 'pending' while waiting for the model review; NULL = not waiting
  summary           TEXT,            -- v17: short line shown in place of a long value; never injected
  reviewed_at       INTEGER,         -- v16: when a model last compared it with its scope; NULL = never
  memory_tier       TEXT,            -- v18: short | long | anchored; NULL = not in use (proposed / pending)
  tier_since        INTEGER,         -- v18: when it entered its tier (the retention clock)
  archived_at       INTEGER,         -- v18: archived (hidden; restorable 30 days); NULL = live
  anchor_origin     TEXT,            -- v18: auto | explicit | user, when anchored
  anchor_blocked    INTEGER NOT NULL DEFAULT 0,  -- v18: 1 = the user undid an anchoring (R6)
  anchor_candidate  INTEGER NOT NULL DEFAULT 0,  -- v18: 1 = met R5 while the anchored budget was full (R17)
  pin_requested     INTEGER NOT NULL DEFAULT 0,  -- v18: 1 = explicit pin waiting for the review (R5)
  injection_log     TEXT,            -- v18: JSON [{s, at}] first injection per session (R4)
  UNIQUE (scope, scope_key, key)
);

CREATE INDEX IF NOT EXISTS memory_items_by_scope ON memory_items (scope, scope_key);
CREATE INDEX IF NOT EXISTS memory_items_by_source ON memory_items (prov_source);
-- NOTE: the v10 memory_items_by_access index is NOT declared here. It names
-- last_injected_at, and on an UPGRADING database this DDL runs BEFORE the ALTER
-- that adds that column — CREATE INDEX would throw "no such column", and because
-- the whole DDL is executed as ONE statement batch the throw would abort the
-- migration mid-way and take every later statement with it. It is created in
-- migrate() instead, after the column is guaranteed to exist; a fresh database
-- gets it from that same line, so both end up identical.

-- v9 (Phase 3 P3-M8b). CROSS-SESSION CORROBORATION: which distinct sessions
-- agree with a memory item's CURRENT value (phase-3-continuous-learning §5.3).
--
-- THE COMPOSITE PRIMARY KEY IS THE WHOLE MECHANISM. (memory_id, session_id) means
-- one session votes ONCE per memory however many times it restates the fact, so
-- the count is "how many conversations independently said this" rather than "how
-- chatty was the user" — the distinction the trust meter exists to keep (§2, the
-- decision not to count volume). Written ONLY by putMemory, cleared for an item
-- whose value materially changes, and cascade-deleted with the memory item and
-- with the session (both explicit in the methods, like every other cascade here —
-- foreign_keys is ON but no FK is declared, because memory items outlive the
-- sessions that taught them).
CREATE TABLE IF NOT EXISTS memory_observations (
  memory_id    TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  observed_at  INTEGER NOT NULL,   -- epoch ms of the write that recorded it
  created_from TEXT,               -- "<sessionId>:<seq>" of the evidence, if any
  stated       INTEGER NOT NULL DEFAULT 0,  -- v18: 1 = the user's own verified words (memory-tiers R5)
  PRIMARY KEY (memory_id, session_id)
);
CREATE INDEX IF NOT EXISTS memory_observations_by_session ON memory_observations (session_id);

-- v16 (memory-auto-apply R16). One row per judged PAIR, stored a_id < b_id. The
-- two updated_at values are what each side said when it was judged: a later edit
-- to either makes the verdict stale and the pair is asked again. 'both-valid' is
-- the user's "keep both" answer and is never re-asked.
CREATE TABLE IF NOT EXISTS memory_pair_verdicts (
  a_id         TEXT NOT NULL,
  b_id         TEXT NOT NULL,
  a_updated_at INTEGER NOT NULL,
  b_updated_at INTEGER NOT NULL,
  relation     TEXT NOT NULL,   -- equivalent | refines | contradicts | unrelated | both-valid
  judged_at    INTEGER NOT NULL,
  PRIMARY KEY (a_id, b_id)
);

-- v16 (memory-auto-apply R25). What naby is waiting to ask the user. One OPEN
-- question per pair is enforced by putMemoryQuestion; a question closes when
-- either memory is deleted or superseded.
CREATE TABLE IF NOT EXISTS memory_questions (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,   -- conflict | overwrite
  a_id           TEXT NOT NULL,
  b_id           TEXT,            -- conflict only
  candidate_json TEXT,            -- overwrite only: the refused value
  created_at     INTEGER NOT NULL,
  status         TEXT NOT NULL,   -- open | answered | closed
  answer         TEXT,            -- a | b | both
  answered_at    INTEGER,
  shown_count    INTEGER NOT NULL DEFAULT 0,
  snoozed_until  INTEGER
);
CREATE INDEX IF NOT EXISTS memory_questions_by_status ON memory_questions (status);

-- v19 (memory-pages §4.1). A page groups facts under one subject; it holds no
-- claims of its own (D3/D4). aliases_json is a JSON string array.
CREATE TABLE IF NOT EXISTS memory_pages (
  id             TEXT PRIMARY KEY,
  category       TEXT NOT NULL,
  slug           TEXT NOT NULL,
  title          TEXT NOT NULL,
  aliases_json   TEXT NOT NULL DEFAULT '[]',
  scope          TEXT NOT NULL,
  scope_key      TEXT NOT NULL,
  description    TEXT,
  user_note      TEXT,
  origin         TEXT NOT NULL DEFAULT 'naby',   -- naby | org | aside
  imported_body  TEXT,
  import_ref     TEXT,
  import_sha256  TEXT,
  imported_at    INTEGER,
  user_created   INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  archived_at    INTEGER
);
CREATE INDEX IF NOT EXISTS memory_pages_by_scope ON memory_pages (scope, scope_key, category);

-- v19 (memory-pages D3, R21). One row per fact that is filed or has a brief
-- mode other than auto. page_id NULL = not filed.
CREATE TABLE IF NOT EXISTS memory_page_members (
  memory_id  TEXT PRIMARY KEY,
  page_id    TEXT,
  brief      TEXT NOT NULL DEFAULT 'auto'   -- auto | on | off
);
CREATE INDEX IF NOT EXISTS memory_page_members_by_page ON memory_page_members (page_id);

-- v19 (memory-pages §5.1). Append-only date-grouped notes.
CREATE TABLE IF NOT EXISTS memory_journal (
  id               TEXT PRIMARY KEY,
  day              TEXT NOT NULL,
  at               INTEGER NOT NULL,
  session_id       TEXT,
  scope            TEXT NOT NULL,
  scope_key        TEXT NOT NULL,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  page_ids_json    TEXT NOT NULL DEFAULT '[]',
  memory_ids_json  TEXT NOT NULL DEFAULT '[]',
  origin           TEXT NOT NULL DEFAULT 'naby'
);
CREATE INDEX IF NOT EXISTS memory_journal_by_day ON memory_journal (day, at);

-- v19 (memory-pages §8.1). Every change to a fact, page, brief, taxonomy or
-- journal entry, with the changed fields before and after.
CREATE TABLE IF NOT EXISTS memory_revisions (
  id           TEXT PRIMARY KEY,
  at           INTEGER NOT NULL,
  target_kind  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  op           TEXT NOT NULL,
  actor        TEXT NOT NULL,
  reason       TEXT,
  session_id   TEXT,
  group_id     TEXT,
  before_json  TEXT,
  after_json   TEXT
);
CREATE INDEX IF NOT EXISTS memory_revisions_by_target ON memory_revisions (target_kind, target_id, at);
CREATE INDEX IF NOT EXISTS memory_revisions_by_at ON memory_revisions (at);
CREATE INDEX IF NOT EXISTS memory_revisions_by_group ON memory_revisions (group_id);

-- v20 (memory-pages §9a R58). Unit-length float32 vectors as BLOBs.
CREATE TABLE IF NOT EXISTS memory_embeddings (
  target_kind   TEXT NOT NULL,   -- fact | page | journal
  target_id     TEXT NOT NULL,
  model_id      TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  vector        BLOB NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (target_kind, target_id, model_id)
);
CREATE INDEX IF NOT EXISTS memory_embeddings_by_model ON memory_embeddings (model_id, target_kind);

-- v21 (device-handoff R11). The composer draft of one session, shared by every
-- screen. Images are never stored (R16); files are server-side paths (JSON).
CREATE TABLE IF NOT EXISTS session_drafts (
  session_id  TEXT PRIMARY KEY,
  text        TEXT NOT NULL,
  files       TEXT NOT NULL,            -- JSON string[]
  updated_at  INTEGER NOT NULL,
  screen      TEXT NOT NULL             -- screen key of the last writer
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  name    TEXT PRIMARY KEY,
  payload TEXT NOT NULL                 -- the McpEntry, as JSON
);

-- F1-07. One row per ANSWERED TURN. Keyed by session id like everything else;
-- engine/provider/model are recorded as properties of the turn so each row can
-- be priced against the model that actually ran (a session may switch model or
-- provider on any turn).
CREATE TABLE IF NOT EXISTS usage (
  session_id          TEXT NOT NULL,
  seq                 INTEGER NOT NULL,   -- explicit ordering, as with messages
  at                  INTEGER NOT NULL,
  engine              TEXT NOT NULL,
  provider_id         TEXT NOT NULL,
  model               TEXT NOT NULL,
  input_tokens        INTEGER NOT NULL,
  output_tokens       INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cost_basis          TEXT NOT NULL,      -- 'metered' | 'subscription'
  reported_cost_usd   REAL,               -- NULL when the engine reported none
  PRIMARY KEY (session_id, seq)
);

CREATE INDEX IF NOT EXISTS usage_by_session ON usage (session_id, seq);

-- F1-08. App-wide, provider-independent preferences (e.g. which provider
-- answers). Deliberately NOT session-keyed: see the note on Store.getSetting.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- v3. Naby-owned projects, keyed by cwd (the directory IS the project's
-- identity). A SEPARATE key space from sessions/messages/memory/usage (keyed by
-- session id); the session↔project relationship lives as sessions.cwd, a LINK
-- and never a key for session state, so the keying invariant is intact.
CREATE TABLE IF NOT EXISTS projects (
  cwd            TEXT PRIMARY KEY,
  title          TEXT,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL,       -- drives MRU ordering of the project list
  pinned         INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS projects_by_opened ON projects (last_opened_at DESC);

-- v5 (Phase 1.5 P15-04). Per-user golden-set HOLDOUT: N of the user's real past
-- artifacts (input -> expected output), held OUT of learning and reserved as a
-- fixed evaluation yardstick (phase-1_5-personalization-data-layer §5). A
-- DELIBERATELY SEPARATE table from memory_items: no injection/extraction path
-- reads it, which is what makes the excluded-from-learning invariant structural
-- rather than a flag someone must remember to check. excluded_from_learning is
-- stored (DEFAULT 1, always 1) as an auditable record of the invariant; id is
-- the addressable handle Phase 2b re-scoring (F2-07) selects on; last_scored_at
-- is NULL until that re-scoring runs (reserved so it needs no later migration).
CREATE TABLE IF NOT EXISTS golden_items (
  id                     TEXT PRIMARY KEY,
  scope_key              TEXT NOT NULL,   -- the user (userId); single-user machine: a constant
  task_type              TEXT NOT NULL,   -- aligns with eval_events.task_type (P15-03)
  input                  TEXT NOT NULL,   -- the original prompt/input
  expected               TEXT NOT NULL,   -- the held-out real output, scored against later
  excluded_from_learning INTEGER NOT NULL DEFAULT 1,  -- ALWAYS 1 (the invariant, recorded)
  consent                TEXT NOT NULL,   -- granted | revoked | pending
  created_at             INTEGER NOT NULL,
  last_scored_at         INTEGER          -- NULL until Phase 2b re-scoring (F2-07)
);

CREATE INDEX IF NOT EXISTS golden_items_by_scope ON golden_items (scope_key);

-- v6 (Phase 1.6 HP-01). Naby-owned harness: commands/skills/subagents, scoped
-- (user/project/org — NO session scope), with provenance
-- (phase-1_6-harness-contracts §2/§3). Purely ADDITIVE: this table + its indexes
-- are IF NOT EXISTS, so a brand-new db gets it on first open and an existing v5
-- db picks it up with NO backfill and NO loss. (scope, scope_key, kind, name) is
-- the upsert identity; id is the provenance/rollback handle. The kind-specific
-- payload (command|skill|subagent) is stored as a single JSON column — a
-- store-internal detail; the interface exposes it as typed fields. The CASCADE
-- EXEMPTION (§2) is enforced in deleteSession/removeProject, not by any FK:
-- deleteSession never touches this table; removeProject deletes only
-- scope='project' rows for that cwd; user/org rows have no session/project owner
-- and are never cascaded.
CREATE TABLE IF NOT EXISTS harness_items (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL,   -- user | project | org
  scope_key         TEXT NOT NULL,   -- userId | cwd | orgId
  kind              TEXT NOT NULL,   -- command | skill | subagent
  name              TEXT NOT NULL,   -- verb / skill / subagent name (upsert target within scope+kind)
  description       TEXT,
  status            TEXT NOT NULL,   -- enabled | disabled | removed (imported => disabled; removed = user-deleted tombstone, no migration: free-text column, no CHECK)
  prov_source       TEXT NOT NULL,   -- user | artifact | external (trust tier)
  prov_origin       TEXT,            -- '~/.claude/...' | 'set:name@ver' (rollback)
  prov_format       TEXT,            -- claude-skill-md | claude-agent-md | claude-command-md | naby
  prov_imported_at  INTEGER,         -- epoch ms it was imported, if it was
  payload           TEXT NOT NULL,   -- kind-specific payload, as JSON (store-internal)
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (scope, scope_key, kind, name)
);

CREATE INDEX IF NOT EXISTS harness_items_by_scope ON harness_items (scope, scope_key);
CREATE INDEX IF NOT EXISTS harness_items_by_origin ON harness_items (prov_origin);

-- Tool-execution policy rules (Phase 2, M1). Additive table: an existing DB
-- picks it up on next open with NO data migration and NO loss. Keyed like
-- harness (scope, scope_key); identity for upsert is (scope, scope_key,
-- tool_pattern). Never session-keyed and never cascaded on session delete.
CREATE TABLE IF NOT EXISTS policy_rules (
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,   -- user | project | org
  scope_key    TEXT NOT NULL,   -- userId | cwd | orgId
  tool_pattern TEXT NOT NULL,   -- bare tool name, trailing-* wildcard, or '*'
  effect       TEXT NOT NULL,   -- allow | deny | ask
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (scope, scope_key, tool_pattern)
);
CREATE INDEX IF NOT EXISTS policy_rules_by_scope ON policy_rules (scope, scope_key);

-- The eval-event ledger (Phase 3, P3-M5) — the stream P15-03 RESERVED, finally
-- given a writer. Additive table: an existing DB picks it up on next open with NO
-- data migration and NO loss.
--
-- ONE stream, discriminated by kind, deliberately: memory provenance already
-- points here (MemoryProvenance.createdFrom = "eval_event id"), and a second
-- table for the same purpose would make that pointer ambiguous. A later F2-04
-- draft/final/edit-diff observation adds a kind, not a table.
--
-- Keyed by its own id and indexed by agent_id, because the trust meter reads
-- "this agent's recent rows". session_id is a LINK, not a key — deleting a
-- conversation must not erase what the agent proved (the same reasoning as the
-- memory keying invariant, phase-1-contracts §6). The agent NEVER reads this
-- table: no tool and no injection exposes it, or it would optimize its own score.
CREATE TABLE IF NOT EXISTS eval_events (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,          -- checkin | autonomous | tripwire
  at           INTEGER NOT NULL,
  agent_id     TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  task_type    TEXT,                   -- P15-03 task_type — the per-scope trust axis
  domain       TEXT,                   -- P15-03 domain tag (reserved; unused in M5)
  payload      TEXT NOT NULL,          -- JSON: kind-specific fields (options, hit, …)
  excluded     INTEGER NOT NULL DEFAULT 0  -- 1 = degenerate, kept but not scored
);
CREATE INDEX IF NOT EXISTS eval_events_by_agent ON eval_events (agent_id, at);
CREATE INDEX IF NOT EXISTS eval_events_by_agent_kind ON eval_events (agent_id, kind, at, id);
CREATE INDEX IF NOT EXISTS eval_events_by_session ON eval_events (session_id);

-- v8 (Phase 3 P3-M8a). How far the session-reflection pass has read each
-- session's transcript (specs/phase-3-continuous-learning.md §4.5). Additive: an
-- existing DB picks it up on next open with NO data migration and NO loss — an
-- absent row means "never reflected on", which is the correct reading for every
-- session that predates this table.
--
-- THE ONE SESSION-KEYED TABLE THAT IS CASCADE-DELETED WITH ITS SESSION. The
-- ledger deliberately survives a deleted conversation (checkin-contracts
-- invariant 4: what the agent proved is not erased by tidying up chats), but a
-- cursor is not a record of anything the user or the agent did — it is a
-- bookmark into a transcript. Keeping bookmarks for deleted transcripts would
-- only leave rows nothing can ever read.
CREATE TABLE IF NOT EXISTS reflection_state (
  session_id   TEXT PRIMARY KEY,
  last_seq     INTEGER NOT NULL,   -- highest message seq already reflected on
  reflected_at INTEGER NOT NULL    -- epoch ms of that reflection
);

-- naby agents (Phase 3, P3-M1). Additive table: an existing DB picks it up on
-- next open with NO data migration and NO loss. The naby-OWNED agent layer
-- (built-in persona + custom agents), addressed by the @ prefix. Global — NO
-- scope; keyed by id, with name UNIQUE (it is the @-routing handle). Never
-- session-keyed and never cascaded on session/project delete.
CREATE TABLE IF NOT EXISTS agents (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,   -- @-routing handle, unique across agents
  kind          TEXT NOT NULL,          -- persona | custom
  description   TEXT,
  system_prompt TEXT NOT NULL,
  model         TEXT,
  tool_refs     TEXT,                   -- JSON string[] | null (inherit toolset)
  memory_scope  TEXT NOT NULL,          -- session | project | user | org
  autonomy      TEXT NOT NULL,          -- JSON AgentAutonomy
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  profile       TEXT                    -- v14: JSON ParticipantProfile (kind=participant only)
);
CREATE INDEX IF NOT EXISTS agents_by_kind ON agents (kind);

-- conversation participants per session (multi-agent-chat §8.1, v14). naby is
-- never stored (always in the roster). Session-keyed: deleted with its session,
-- and with its agent when a participant is removed.
CREATE TABLE IF NOT EXISTS session_participants (
  session_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- 'active' | 'removed' | 'declined'
  added_by TEXT NOT NULL,          -- 'user' | 'naby'
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id));

-- participant recommendations (multi-agent-chat §8.13, v15). Session state:
-- deleted with the session; an 'existing' row goes with its participant.
CREATE TABLE IF NOT EXISTS participant_recommendations (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,            -- 'existing' | 'new'
  agent_id      TEXT,                     -- existing
  draft         TEXT,                     -- new: DraftFields JSON
  specialty     TEXT NOT NULL,
  reason        TEXT NOT NULL,
  evidence      TEXT NOT NULL,            -- JSON number[]
  status        TEXT NOT NULL,            -- 'pending' | 'accepted' | 'dismissed'
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prec_session ON participant_recommendations(session_id, status);
CREATE TABLE IF NOT EXISTS participant_recommendation_cursor (
  session_id          TEXT PRIMARY KEY,
  user_message_count  INTEGER,            -- NULL = never analysed (a failure-only row)
  analyzed_at         INTEGER,            -- last successful analysis
  failed_at           INTEGER             -- last failed analysis (cooldown); NULL = none
);
-- v23 (teams-graph §5.3): a checkable todo list naby and the user share.
-- due_at is a calendar date (YYYY-MM-DD), not an instant. The partial unique
-- index makes "the same Teams message extracted twice" one row.
CREATE TABLE IF NOT EXISTS todos (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'open',   -- open | done | dropped
  due_at       TEXT,
  source_kind  TEXT NOT NULL DEFAULT 'manual', -- manual | chat | teams
  source_ref   TEXT,
  project_cwd  TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  done_at      INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_todos_source ON todos(source_kind, source_ref)
  WHERE source_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status, due_at);
-- v24: a todo's history (created / edited / due / done / reopened / dropped /
-- deleted), kept after the todo itself is deleted.
CREATE TABLE IF NOT EXISTS todo_events (
  todo_id  TEXT NOT NULL,
  at       INTEGER NOT NULL,
  kind     TEXT NOT NULL,
  actor    TEXT NOT NULL,
  detail   TEXT
);
CREATE INDEX IF NOT EXISTS idx_todo_events ON todo_events(todo_id, at);
-- v26: device sync (src/runtime/sync). No secrets in any of these.
CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_state (
  item_id   TEXT PRIMARY KEY,   -- server-visible id (HMAC)
  kind      TEXT NOT NULL,      -- session | chunk | project
  local_ref TEXT NOT NULL,
  rev       INTEGER NOT NULL,
  hash      TEXT NOT NULL,
  base      TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_state_ref ON sync_state(kind, local_ref);
CREATE TABLE IF NOT EXISTS sync_tombstones (
  kind       TEXT NOT NULL,     -- session | project
  local_ref  TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  PRIMARY KEY (kind, local_ref)
);
CREATE TABLE IF NOT EXISTS sync_project_map (
  common_id TEXT PRIMARY KEY,
  local_cwd TEXT UNIQUE,        -- NULL = not linked on this device
  enabled   INTEGER NOT NULL DEFAULT 1,
  title     TEXT,
  id_kind   TEXT NOT NULL,      -- git | random
  chat_only INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0  -- removed from this device by the user
);
-- v27: scheduled tasks (specs/scheduled-tasks.md §2.1).
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id         TEXT PRIMARY KEY,
  data       TEXT NOT NULL,        -- the shell's ScheduledTask, JSON
  run_on     TEXT,                 -- local device id; NULL = this device
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// ---------------------------------------------------------------------------
// Row shapes as they come back from node:sqlite (null-prototype objects).
// ---------------------------------------------------------------------------

type ScheduledTaskSqlRow = { id: string; data: string; run_on: string | null; created_at: number; updated_at: number };

function scheduledTaskFromRow(r: ScheduledTaskSqlRow): ScheduledTaskRow {
  return { id: r.id, data: r.data, runOn: r.run_on ?? null, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) };
}

type SessionRow = {
  session_id: string;
  provider_id: string;
  title: string | null;
  created_at: number;
  last_used_at: number;
  // v3 additions. Optional on the type because a row read from a db that has
  // just migrated (or a partial SELECT) may not carry them.
  cwd?: string | null;
  pinned?: number | null;
  status?: string | null;
  // v7. Orders the pinned tabs: earliest pin sits leftmost. `last_used_at` used
  // to stand in for this and could not express it — a pinned tab jumped around
  // as soon as the user typed in another one.
  pinned_at?: number | null;
  // v10 (P3-M10). 1 = a temporary session nothing is learned from. Optional on
  // the type for the same reason as the v3 columns: a partial SELECT, or a row
  // read from a database mid-migration, may not carry it.
  no_learn?: number | null;
  // v11 (P3-M12b). 1 = a fast-growth session, whose check-ins are drills.
  // Optional on the type for the same reason as every column above it.
  fast_growth?: number | null;
  // v13 (session-context-management §2.2). The previous session's handoff summary.
  // NULL = this session was not continued from another one.
  handoff?: string | null;
  // v25. The parent conversation of a child session; '' = parent unknown.
  parent_session_id?: string | null;
};

function toSessionRef(row: SessionRow): SessionRef {
  const ref: SessionRef = {
    sessionId: row.session_id,
    providerId: row.provider_id,
    createdAt: Number(row.created_at),
    lastUsedAt: Number(row.last_used_at),
  };
  if (row.title !== null && row.title !== undefined) ref.title = row.title;
  // cwd is a LINK, surfaced when present; it is never a key for session state.
  if (row.cwd !== null && row.cwd !== undefined) ref.cwd = row.cwd;
  if (row.pinned !== null && row.pinned !== undefined) ref.pinned = Number(row.pinned) !== 0;
  if (row.pinned_at !== null && row.pinned_at !== undefined) ref.pinnedAt = Number(row.pinned_at);
  // v10. Surfaced ONLY when it is on: `noLearn: false` and an absent field mean
  // the same thing everywhere that reads it (`=== true`), and leaving the field
  // off keeps every existing SessionRef comparison — and every stored JSON
  // snapshot of one — byte-for-byte what it was.
  if (row.no_learn !== null && row.no_learn !== undefined && Number(row.no_learn) !== 0) {
    ref.noLearn = true;
  }
  // v11. Surfaced only when it is on, for the same reason `noLearn` is: absent
  // and false must mean the same thing to every reader, and a field that appears
  // on every SessionRef would change what a stored snapshot of one looks like.
  if (row.fast_growth !== null && row.fast_growth !== undefined && Number(row.fast_growth) !== 0) {
    ref.fastGrowth = true;
  }
  // v13. Surfaced only when there is one, for the same reason the two flags above
  // are: absent must read as "no handoff" everywhere, and a field present on every
  // SessionRef would change what a stored snapshot of one looks like.
  //
  // The ROLLING SUMMARY is deliberately NOT here. It is read by exactly one caller
  // at exactly one moment (the AI-SDK engine, while sizing a payload), and it can
  // be thousands of characters — carrying it on every row of every session LIST
  // would spend that on every screen that draws one. It has its own accessor.
  if (row.handoff !== null && row.handoff !== undefined && row.handoff !== '') {
    ref.handoff = row.handoff;
  }
  if (row.status !== null && row.status !== undefined) ref.status = row.status;
  // v25. Surfaced only on a child session, like the flags above.
  if (row.parent_session_id !== null && row.parent_session_id !== undefined) {
    ref.parentSessionId = row.parent_session_id;
  }
  return ref;
}

type ProjectRow = {
  cwd: string;
  title: string | null;
  created_at: number;
  last_opened_at: number;
  pinned: number;
};

function toProject(row: ProjectRow): Project {
  const project: Project = {
    cwd: row.cwd,
    createdAt: Number(row.created_at),
    lastOpenedAt: Number(row.last_opened_at),
    pinned: Number(row.pinned) !== 0,
  };
  if (row.title !== null && row.title !== undefined) project.title = row.title;
  return project;
}

// Row shape for memory_items as it comes back from node:sqlite.
type MemoryRow = {
  id: string;
  scope: string;
  scope_key: string;
  type: string;
  key: string;
  value: string;
  prov_source: string;
  prov_session_id: string | null;
  prov_basis: string | null;
  prov_created_from: string | null;
  confidence: number;
  status: string;
  created_at: number;
  updated_at: number;
  // v10 (P3-M10). Epoch ms of the last USE; NULL = never used. Optional on the
  // type because a partial SELECT (or a pre-migration read) may not carry it.
  last_injected_at?: number | null;
  // v12 (P3-M13). All optional on the type for the same reason.
  superseded_at?: number | null;
  superseded_by?: string | null;
  prov_supersedes?: string | null;
  volatility?: string | null;
  strength?: number | null;
  // v16 (memory-auto-apply). Optional for the same reason.
  prov_evidence_quote?: string | null;
  prov_basis_kind?: string | null;
  superseded_reason?: string | null;
  review_state?: string | null;
  summary?: string | null;
  reviewed_at?: number | null;
  // v18 (memory-tiers). Optional for the same reason.
  memory_tier?: string | null;
  tier_since?: number | null;
  archived_at?: number | null;
  anchor_origin?: string | null;
  anchor_blocked?: number | null;
  anchor_candidate?: number | null;
  pin_requested?: number | null;
  injection_log?: string | null;
};

function toMemoryItem(row: MemoryRow): MemoryItem {
  const provenance: MemoryProvenance = { source: row.prov_source as TrustTier };
  if (row.prov_session_id !== null && row.prov_session_id !== undefined)
    provenance.sessionId = row.prov_session_id;
  if (row.prov_basis !== null && row.prov_basis !== undefined)
    provenance.basis = row.prov_basis;
  if (row.prov_created_from !== null && row.prov_created_from !== undefined)
    provenance.createdFrom = row.prov_created_from;
  if (row.prov_supersedes !== null && row.prov_supersedes !== undefined)
    provenance.supersedes = row.prov_supersedes;
  if (row.prov_evidence_quote !== null && row.prov_evidence_quote !== undefined)
    provenance.evidenceQuote = row.prov_evidence_quote;
  if (row.prov_basis_kind === 'stated' || row.prov_basis_kind === 'inferred')
    provenance.basisKind = row.prov_basis_kind;
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    scopeKey: row.scope_key,
    type: row.type as MemoryType,
    key: row.key,
    value: row.value,
    provenance,
    confidence: Number(row.confidence),
    status: row.status as MemoryStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    // Absent rather than null when never used (P3-M10) — `memoryLastAccessAt`
    // reads `?? updatedAt`, and a literal null would satisfy `!== undefined`
    // checks while being useless arithmetic.
    ...(row.last_injected_at !== null && row.last_injected_at !== undefined
      ? { lastInjectedAt: Number(row.last_injected_at) }
      : {}),
    // v12 (P3-M13). Absent rather than null for the same reason as above: a
    // literal null satisfies `!== undefined` while being useless arithmetic, and
    // "this row was never superseded" is an ABSENCE, not a value.
    ...(row.superseded_at !== null && row.superseded_at !== undefined
      ? { supersededAt: Number(row.superseded_at) }
      : {}),
    ...(row.superseded_by !== null && row.superseded_by !== undefined
      ? { supersededBy: row.superseded_by }
      : {}),
    ...(row.volatility === 'stable' || row.volatility === 'transient'
      ? { volatility: row.volatility }
      : {}),
    // Strength is NOT NULL in the table, so a read always has it — the fallback
    // covers only a partial SELECT and a row read mid-migration, where 1 (the
    // column's own DEFAULT) is the right answer.
    strength: row.strength === null || row.strength === undefined ? 1 : Number(row.strength),
    // v16. Absent rather than null, for the reason every optional above is.
    ...(row.review_state === 'pending' ? { reviewState: 'pending' as const } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.reviewed_at !== null && row.reviewed_at !== undefined
      ? { reviewedAt: Number(row.reviewed_at) }
      : {}),
    ...(row.superseded_reason !== null && row.superseded_reason !== undefined && row.superseded_at != null
      ? { supersededReason: row.superseded_reason as MemorySupersededReason }
      : {}),
    // v18 (memory-tiers). Absent rather than null/false, like every optional above.
    ...(row.memory_tier === 'short' || row.memory_tier === 'long' || row.memory_tier === 'anchored'
      ? { tier: row.memory_tier as MemoryTier }
      : {}),
    ...(row.tier_since != null ? { tierSince: Number(row.tier_since) } : {}),
    ...(row.archived_at != null ? { archivedAt: Number(row.archived_at) } : {}),
    ...(row.anchor_origin === 'auto' || row.anchor_origin === 'explicit' || row.anchor_origin === 'user'
      ? { anchorOrigin: row.anchor_origin as MemoryAnchorOrigin }
      : {}),
    ...(Number(row.anchor_blocked ?? 0) === 1 ? { anchorBlocked: true } : {}),
    ...(Number(row.anchor_candidate ?? 0) === 1 ? { anchorCandidate: true } : {}),
    ...(Number(row.pin_requested ?? 0) === 1 ? { pinRequested: true } : {}),
  };
}

/** v18: the injection log column (R4) — `[{ s: sessionId, at }]`, one entry per
 *  session, capped. Unreadable reads as empty: it is evidence, not state. */
const INJECTION_LOG_CAP = 8;
function parseInjectionLog(raw: string | null | undefined): { s: string; at: number }[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (e): e is { s: string; at: number } =>
            !!e && typeof e === 'object' && typeof (e as { s?: unknown }).s === 'string' &&
            typeof (e as { at?: unknown }).at === 'number',
        )
      : [];
  } catch {
    return [];
  }
}

// Row shapes for the two v16 tables.
type PairVerdictRow = {
  a_id: string;
  b_id: string;
  a_updated_at: number;
  b_updated_at: number;
  relation: string;
  judged_at: number;
};

type QuestionRow = {
  id: string;
  kind: string;
  a_id: string;
  b_id: string | null;
  candidate_json: string | null;
  created_at: number;
  status: string;
  answer: string | null;
  answered_at: number | null;
  shown_count: number;
  snoozed_until: number | null;
};

function toMemoryQuestion(row: QuestionRow): MemoryQuestion {
  let candidate: MemoryQuestionCandidate | undefined;
  if (row.candidate_json) {
    try {
      candidate = JSON.parse(row.candidate_json) as MemoryQuestionCandidate;
    } catch {
      candidate = undefined;
    }
  }
  return {
    id: row.id,
    kind: row.kind as MemoryQuestionKind,
    aId: row.a_id,
    ...(row.b_id ? { bId: row.b_id } : {}),
    ...(candidate ? { candidate } : {}),
    createdAt: Number(row.created_at),
    status: row.status as MemoryQuestionStatus,
    ...(row.answer ? { answer: row.answer as MemoryQuestionAnswer } : {}),
    ...(row.answered_at !== null && row.answered_at !== undefined
      ? { answeredAt: Number(row.answered_at) }
      : {}),
    shownCount: Number(row.shown_count ?? 0),
    ...(row.snoozed_until !== null && row.snoozed_until !== undefined
      ? { snoozedUntil: Number(row.snoozed_until) }
      : {}),
  };
}

/** A pair's storage order — the smaller id first, so one pair is one row. */
function orderPair(aId: string, bId: string): [string, string, boolean] {
  return aId < bId ? [aId, bId, false] : [bId, aId, true];
}

// ---------------------------------------------------------------------------
// The scoped-memory read filter, as SQL (P3-M10 §4).
// ---------------------------------------------------------------------------

/**
 * Build the WHERE fragment + bound parameters shared by `getScopedMemory` and
 * `countScopedMemory`.
 *
 * ONE BUILDER FOR BOTH, deliberately: a list and its total that computed their
 * predicates separately would eventually disagree, and the symptom — a page
 * saying "showing 12 of 40" while holding 12 of 12 — is the kind of bug that gets
 * blamed on the UI for a week.
 *
 * `search` is matched with LIKE over key and value. The term is ESCAPED first:
 * `%` and `_` are LIKE wildcards, so an un-escaped search for "50%" would quietly
 * match everything containing "50". LIKE's default case-insensitivity is
 * ASCII-only, which is exactly what `memoryMatchesSearch` implements on the
 * in-memory side — see that function for why both sides fold only A–Z.
 */
/**
 * The staleness comparison, as one SQL fragment taking `(staleBefore, windowMs)`
 * in that order — used by the scoped filter and by `listStaleConfirmedMemory`, so
 * the browser's "unused" chip and the sweep's review queue cannot describe
 * different sets.
 *
 * `COALESCE(last_injected_at, updated_at)` is the `lastInjectedAt ?? updatedAt`
 * fallback: a pre-v10 row is judged on when it was last WRITTEN rather than
 * treated as infinitely old.
 *
 * THE STRENGTH TERM (P3-M13b §3.2). `access < before - (strength - 1) × window`
 * is `elapsed > strength × window` rearranged, which is exactly `R < e^-3` for
 * the review window. It is written as a SHIFT OF THE CUTOFF rather than as an
 * exponential because SQLite has no `exp()` — and because a shift is index-
 * friendly arithmetic on the same column the cutoff already compares. With
 * `windowMs = 0` (every pre-M13 caller) the term vanishes and the fragment is
 * byte-for-byte the P3-M10 comparison.
 */
function staleSql(): string {
  return 'COALESCE(last_injected_at, updated_at) < ? - (COALESCE(strength, 1) - 1) * ?';
}

function scopedMemoryFilter(
  scope: MemoryScope,
  scopeKey: string,
  opts?: ScopedMemoryQuery,
): {
  sql: string;
  params: (string | number)[];
} {
  const clauses: string[] = ['scope = ?', 'scope_key = ?'];
  // Bound in the same order the clauses are appended — which is why the scope
  // pair is pushed here rather than left for the caller to remember.
  const params: (string | number)[] = [scope, scopeKey];
  if (opts?.status) {
    clauses.push('status = ?');
    params.push(opts.status);
  }
  if (opts?.type) {
    clauses.push('type = ?');
    params.push(opts.type);
  }
  const term = opts?.search?.trim();
  if (term) {
    const escaped = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    clauses.push("(key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\')");
    params.push(escaped, escaped);
  }
  const prefix = opts?.keyPrefix?.trim();
  if (prefix) {
    // KEY NAMESPACE, not a search: anchored at the start and on the key only
    // (see `ScopedMemoryQuery.keyPrefix`). `%` and `_` are escaped for the same
    // reason the search term is — `style_` would otherwise match `styleX`.
    // GLOB, not LIKE, because LIKE is case-insensitive over A–Z and the
    // in-memory twin compares with `startsWith`; two answers to "does this key
    // begin with style/" is exactly the divergence spike:f105 exists to catch.
    clauses.push("key GLOB ?");
    params.push(`${prefix.replace(/[[\]*?]/g, (c) => `[${c}]`)}*`);
  }
  if (typeof opts?.staleBefore === 'number') {
    // The `isStaleForReview` predicate, in SQL: confirmed AND last access before
    // the cutoff. COALESCE is the `lastInjectedAt ?? updatedAt` fallback, so a
    // pre-v10 row (last_injected_at NULL) is judged on when it was last written
    // rather than being treated as infinitely old.
    // The `isStaleForReview` predicate, in SQL — see `staleSql` for the strength
    // term and why it is expressed as a shift of the cutoff.
    // memory-tiers R18: an anchored row does not decay, so it is never "unused".
    clauses.push("status = 'confirmed'", staleSql(), "(memory_tier IS NULL OR memory_tier != 'anchored')");
    params.push(Math.trunc(opts.staleBefore), Math.max(0, Math.trunc(opts.staleWindowMs ?? 0)));
  }
  if (typeof opts?.superseded === 'boolean') {
    // NULL-vs-NOT-NULL, not a boolean column: supersession is a TIMESTAMP, so
    // "was it replaced" and "when" are the same fact and cannot drift apart.
    clauses.push(opts.superseded ? 'superseded_at IS NOT NULL' : 'superseded_at IS NULL');
  }
  if (opts?.tier) {
    clauses.push('memory_tier = ?');
    params.push(opts.tier);
  }
  // v18 (memory-tiers R11): archived rows are hidden unless asked for.
  clauses.push(opts?.archived === true ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
  return { sql: clauses.join(' AND '), params };
}

let memoryIdCounter = 0;
function mintMemoryId(): string {
  memoryIdCounter += 1;
  return `m-${Date.now().toString(36)}-${memoryIdCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

// -- v19 rows (memory-pages) ------------------------------------------------

type PageRow = {
  id: string;
  category: string;
  slug: string;
  title: string;
  aliases_json: string;
  scope: string;
  scope_key: string;
  description: string | null;
  user_note: string | null;
  origin: string;
  imported_body: string | null;
  import_ref: string | null;
  import_sha256: string | null;
  imported_at: number | null;
  user_created: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
};

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function toMemoryPage(r: PageRow): MemoryPage {
  return {
    id: r.id,
    category: r.category,
    slug: r.slug,
    title: r.title,
    aliases: parseStringArray(r.aliases_json),
    scope: r.scope as MemoryScope,
    scopeKey: r.scope_key,
    ...(r.description ? { description: r.description } : {}),
    ...(r.user_note ? { userNote: r.user_note } : {}),
    origin: r.origin === 'org' || r.origin === 'aside' ? r.origin : 'naby',
    ...(r.imported_body != null ? { importedBody: r.imported_body } : {}),
    ...(r.import_ref ? { importRef: r.import_ref } : {}),
    ...(r.import_sha256 ? { importSha256: r.import_sha256 } : {}),
    ...(r.imported_at != null ? { importedAt: Number(r.imported_at) } : {}),
    userCreated: Number(r.user_created) === 1,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    ...(r.archived_at != null ? { archivedAt: Number(r.archived_at) } : {}),
  };
}

/** An update keeps a field the input did not mention; an explicit '' clears it. */
function pick<K extends keyof MemoryPageInput>(input: MemoryPageInput, key: K, current: unknown): string | number | null {
  if (key in input) {
    const v = input[key];
    return v === undefined || v === '' ? null : (v as string | number);
  }
  return (current as string | number | undefined) ?? null;
}

type JournalRow = {
  id: string;
  day: string;
  at: number;
  session_id: string | null;
  scope: string;
  scope_key: string;
  title: string;
  body: string;
  page_ids_json: string;
  memory_ids_json: string;
  origin: string;
};

function toJournalEntry(r: JournalRow): MemoryJournalEntry {
  return {
    id: r.id,
    day: r.day,
    at: Number(r.at),
    ...(r.session_id ? { sessionId: r.session_id } : {}),
    scope: r.scope as MemoryScope,
    scopeKey: r.scope_key,
    title: r.title,
    body: r.body,
    pageIds: parseStringArray(r.page_ids_json),
    memoryIds: parseStringArray(r.memory_ids_json),
    origin: r.origin === 'org' || r.origin === 'aside' ? r.origin : 'naby',
  };
}

type RevisionRow = {
  id: string;
  at: number;
  target_kind: string;
  target_id: string;
  op: string;
  actor: string;
  reason: string | null;
  session_id: string | null;
  group_id: string | null;
  before_json: string | null;
  after_json: string | null;
};

function parseObject(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function toMemoryRevision(r: RevisionRow): MemoryRevision {
  const before = parseObject(r.before_json);
  const after = parseObject(r.after_json);
  return {
    id: r.id,
    at: Number(r.at),
    targetKind: r.target_kind as MemoryRevision['targetKind'],
    targetId: r.target_id,
    op: r.op as MemoryRevision['op'],
    actor: r.actor as MemoryRevision['actor'],
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.session_id ? { sessionId: r.session_id } : {}),
    ...(r.group_id ? { groupId: r.group_id } : {}),
    ...(before ? { before } : {}),
    ...(after ? { after } : {}),
  };
}

// Row shape for golden_items as it comes back from node:sqlite.
type GoldenRow = {
  id: string;
  scope_key: string;
  task_type: string;
  input: string;
  expected: string;
  excluded_from_learning: number;
  consent: string;
  created_at: number;
  last_scored_at: number | null;
};

function toGoldenItem(row: GoldenRow): GoldenItem {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    taskType: row.task_type,
    input: row.input,
    expected: row.expected,
    // The excluded-from-learning invariant: always true, regardless of the
    // stored int. The column records the invariant for audit; the read never
    // surfaces it as false (nothing should ever write a 0, but a defensive read
    // makes tampering unobservable to the learning pipeline).
    excludedFromLearning: true,
    consent: row.consent as GoldenConsent,
    createdAt: Number(row.created_at),
    lastScoredAt:
      row.last_scored_at === null || row.last_scored_at === undefined
        ? null
        : Number(row.last_scored_at),
  };
}

let goldenIdCounter = 0;
function mintGoldenId(): string {
  goldenIdCounter += 1;
  return `g-${Date.now().toString(36)}-${goldenIdCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

// Row shape for harness_items as it comes back from node:sqlite. The
// kind-specific payload lives in the `payload` JSON column (store-internal).
type HarnessRow = {
  id: string;
  scope: string;
  scope_key: string;
  kind: string;
  name: string;
  description: string | null;
  status: string;
  prov_source: string;
  prov_origin: string | null;
  prov_format: string | null;
  prov_imported_at: number | null;
  payload: string;
  created_at: number;
  updated_at: number;
};

/** The payload JSON as stored — the three optional kind-specific fields of
 * HarnessItem (one populated), plus `importedFrom`.
 *
 * WHY importedFrom RIDES IN THE JSON. It is an audit-only string added by
 * harness-standalone §2.1, and nothing queries or indexes it — so it earns a
 * JSON key, not a column. Adding a column would mean an ALTER on a table shipped
 * installations already have; the payload column is already free-form and
 * forward-compatible, which is the same trick eval_events uses for its
 * kind-specific fields. A row written before this existed simply has no key. */
type HarnessPayload = Pick<HarnessItem, 'command' | 'skill' | 'subagent'> & {
  importedFrom?: string;
  /** `provenance.supersededBy` (org-harness-sync §4.5) — same reasoning as
   *  importedFrom: an inert marker nothing indexes, so a JSON key, not a column. */
  supersededBy?: string;
};

function toHarnessItem(row: HarnessRow): HarnessItem {
  const provenance: HarnessProvenance = { source: row.prov_source as HarnessTrust };
  if (row.prov_origin !== null && row.prov_origin !== undefined)
    provenance.origin = row.prov_origin;
  if (row.prov_format !== null && row.prov_format !== undefined)
    provenance.format = row.prov_format as HarnessProvenance['format'];
  if (row.prov_imported_at !== null && row.prov_imported_at !== undefined)
    provenance.importedAt = Number(row.prov_imported_at);

  const payload = JSON.parse(row.payload) as HarnessPayload;
  if (typeof payload.importedFrom === 'string' && payload.importedFrom.length > 0)
    provenance.importedFrom = payload.importedFrom;
  if (typeof payload.supersededBy === 'string' && payload.supersededBy.length > 0)
    provenance.supersededBy = payload.supersededBy;

  const item: HarnessItem = {
    id: row.id,
    scope: row.scope as HarnessScope,
    scopeKey: row.scope_key,
    kind: row.kind as HarnessKind,
    name: row.name,
    status: row.status as HarnessStatus,
    provenance,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
  if (row.description !== null && row.description !== undefined)
    item.description = row.description;
  if (payload.command !== undefined) item.command = payload.command;
  if (payload.skill !== undefined) item.skill = payload.skill;
  if (payload.subagent !== undefined) item.subagent = payload.subagent;
  return item;
}

/** Extract the JSON-stored slice: the kind-specific payload plus the audit-only
 *  `provenance.importedFrom` (see HarnessPayload for why it lives here). */
function harnessPayloadOf(item: {
  command?: HarnessItem['command'];
  skill?: HarnessItem['skill'];
  subagent?: HarnessItem['subagent'];
  provenance?: HarnessProvenance;
}): HarnessPayload {
  const payload: HarnessPayload = {};
  if (item.command !== undefined) payload.command = item.command;
  if (item.skill !== undefined) payload.skill = item.skill;
  if (item.subagent !== undefined) payload.subagent = item.subagent;
  if (item.provenance?.importedFrom !== undefined)
    payload.importedFrom = item.provenance.importedFrom;
  if (item.provenance?.supersededBy !== undefined && item.provenance.supersededBy.length > 0)
    payload.supersededBy = item.provenance.supersededBy;
  return payload;
}

let harnessIdCounter = 0;
function mintHarnessId(): string {
  harnessIdCounter += 1;
  return `h-${Date.now().toString(36)}-${harnessIdCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let policyIdCounter = 0;
function mintPolicyId(): string {
  policyIdCounter += 1;
  return `p-${Date.now().toString(36)}-${policyIdCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

type PolicyRow = {
  id: string;
  scope: string;
  scope_key: string;
  tool_pattern: string;
  effect: string;
  created_at: number;
  updated_at: number;
};

function toPolicyRule(row: PolicyRow): PolicyRule {
  return {
    id: row.id,
    scope: row.scope as PolicyRule['scope'],
    scopeKey: row.scope_key,
    toolPattern: row.tool_pattern,
    effect: row.effect as PolicyRule['effect'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

let agentIdCounter = 0;
function mintAgentId(): string {
  agentIdCounter += 1;
  return `a-${Date.now().toString(36)}-${agentIdCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

type AgentRow = {
  id: string;
  name: string;
  kind: string;
  description: string | null;
  system_prompt: string;
  model: string | null;
  tool_refs: string | null;
  memory_scope: string;
  autonomy: string;
  created_at: number;
  updated_at: number;
  // v14. Optional on the type for the same reason as the session columns: a row
  // read mid-migration or through a partial SELECT may not carry it.
  profile?: string | null;
};

/** The stored profile JSON, or undefined. An unreadable value (hand edit, a
 *  truncated write) reads as ABSENT rather than throwing: one bad row must not
 *  take down `listAgents`, and with it every turn that resolves an agent. */
function parseStoredProfile(raw: string | null | undefined): ParticipantProfile | undefined {
  if (raw == null || raw === '') return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as ParticipantProfile) : undefined;
  } catch {
    return undefined;
  }
}

type SessionDraftRow = {
  session_id: string;
  text: string;
  files: string;
  updated_at: number;
  screen: string;
};

function toSessionDraft(row: SessionDraftRow): SessionDraft {
  let files: string[] = [];
  try {
    const v = JSON.parse(row.files) as unknown;
    if (Array.isArray(v)) files = v.filter((f): f is string => typeof f === 'string');
  } catch {
    // An unreadable files column reads as no files rather than throwing.
  }
  return {
    sessionId: row.session_id,
    text: row.text,
    files,
    updatedAt: Number(row.updated_at),
    screen: row.screen,
  };
}

type SessionParticipantRow = {
  session_id: string;
  agent_id: string;
  status: string;
  added_by: string;
  updated_at: number;
};

function toSessionParticipant(row: SessionParticipantRow): SessionParticipant {
  return {
    sessionId: row.session_id,
    agentId: row.agent_id,
    status: row.status as SessionParticipantStatus,
    addedBy: row.added_by as SessionParticipantAddedBy,
    updatedAt: Number(row.updated_at),
  };
}

type RecommendationRow = {
  id: string;
  session_id: string;
  kind: string;
  agent_id: string | null;
  draft: string | null;
  specialty: string;
  reason: string;
  evidence: string;
  status: string;
  created_at: number;
  updated_at: number;
};

/** A stored row back to the type. Unreadable JSON reads as absent / empty — a
 *  damaged row must not break the roster read. */
function toRecommendation(row: RecommendationRow): ParticipantRecommendation {
  const out: ParticipantRecommendation = {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind as ParticipantRecommendationKind,
    specialty: row.specialty,
    reason: row.reason,
    evidence: [],
    status: row.status as ParticipantRecommendationStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
  if (row.agent_id) out.agentId = row.agent_id;
  if (row.draft) {
    try {
      out.draft = JSON.parse(row.draft) as ParticipantRecommendationDraft;
    } catch {
      /* unreadable draft: absent */
    }
  }
  try {
    const ev = JSON.parse(row.evidence) as unknown;
    if (Array.isArray(ev)) out.evidence = ev.filter((n): n is number => typeof n === 'number');
  } catch {
    /* unreadable evidence: empty */
  }
  return out;
}

let recommendationCounter = 0;
function mintRecommendationId(): string {
  recommendationCounter += 1;
  return `pr-${Date.now().toString(36)}-${recommendationCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function toAgent(row: AgentRow): Agent {
  const agent: Agent = {
    id: row.id,
    name: row.name,
    kind: row.kind as Agent['kind'],
    systemPrompt: row.system_prompt,
    memoryScope: row.memory_scope as Agent['memoryScope'],
    autonomy: JSON.parse(row.autonomy) as Agent['autonomy'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
  if (row.description != null) agent.description = row.description;
  if (row.model != null) agent.model = row.model;
  if (row.tool_refs != null) agent.toolRefs = JSON.parse(row.tool_refs) as string[];
  const profile = parseStoredProfile(row.profile);
  if (profile) agent.profile = profile;
  return agent;
}

let todoCounter = 0;
function mintTodoId(): string {
  todoCounter += 1;
  return `t-${Date.now().toString(36)}-${todoCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type TodoRow = {
  id: string;
  title: string;
  note: string | null;
  status: string;
  due_at: string | null;
  source_kind: string;
  source_ref: string | null;
  project_cwd: string | null;
  created_at: number;
  updated_at: number;
  done_at: number | null;
};

function todoFromRow(r: TodoRow): Todo {
  const status: TodoStatus = r.status === 'done' || r.status === 'dropped' ? r.status : 'open';
  const kind: TodoSourceKind = r.source_kind === 'chat' || r.source_kind === 'teams' ? r.source_kind : 'manual';
  return {
    id: r.id,
    title: r.title,
    ...(r.note ? { note: r.note } : {}),
    status,
    ...(r.due_at ? { dueAt: r.due_at } : {}),
    sourceKind: kind,
    ...(r.source_ref ? { sourceRef: r.source_ref } : {}),
    ...(r.project_cwd ? { projectCwd: r.project_cwd } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    ...(r.done_at !== null && r.done_at !== undefined ? { doneAt: Number(r.done_at) } : {}),
  };
}

let uuidCounter = 0;
function mintSessionId(): string {
  // randomUUID would do; this keeps the bundle free of a node:crypto import for
  // one call and is still collision-safe for our single-process use.
  uuidCounter += 1;
  return `s-${Date.now().toString(36)}-${uuidCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let evalEventCounter = 0;
function mintEvalEventId(): string {
  // Same reasoning as mintSessionId: no node:crypto import for one call.
  evalEventCounter += 1;
  return `ev-${Date.now().toString(36)}-${evalEventCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// The driver
// ---------------------------------------------------------------------------

export type SqliteStoreOptions = {
  /** File path, or ':memory:'. The directory must already exist. */
  path: string;
};

export class SqliteStore implements Store, SyncStore {
  private readonly db: DatabaseSyncType;
  private closed = false;

  constructor(options: SqliteStoreOptions | string) {
    const path = typeof options === 'string' ? options : options.path;
    this.db = openSilently(path);
    // THE ACTIVITY LOG LIVES BESIDE THE DATABASE (naby-activity-log §2). Said
    // here rather than resolved independently by the logger, because this is the
    // only place that knows which file was actually opened: a spike that points a
    // store at a temp directory gets its logs there, and the user's real
    // `~/.naby` is not touched by a test that never named it. An environment-
    // configured home still wins — see activity-log.ts `activityLogDir`.
    if (path !== ':memory:') registerActivityLogStore(path);
    // Durability + concurrency posture for a desktop app: WAL survives a hard
    // kill of the renderer, and FK enforcement is off by design (we cascade
    // deletes explicitly, so a partially-written session is never referenced).
    //
    // A WRITE THAT MEETS A LOCK WAITS, IT DOES NOT FAIL (memory-worker R3). There
    // is more than one connection to this file: the memory process opens its own
    // (R1), and inside the app server the Next route bundle and the WebSocket
    // bundle each hold one. WAL keeps readers and the writer out of each other's
    // way, but two WRITERS still take turns, and without a busy timeout the second
    // one throws SQLITE_BUSY at once. Five seconds is far longer than any write
    // here holds the lock — the memory process commits in small batches — and set
    // FIRST, because switching to WAL is itself a write that can meet a lock.
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
    // memory-pages R40: every memory write leaves a revision, whichever code
    // path made it. Installed on the instance so both drivers share one recorder.
    installMemoryRevisions(this);
  }

  private readonly actorStack: MemoryActorContext[] = [];

  /** Idempotent: creating the schema on every open is a no-op after the first
   * (CREATE TABLE IF NOT EXISTS), so opening an existing DB is safe. */
  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as
      | { user_version: number }
      | undefined;
    const current = Number(row?.user_version ?? 0);

    this.db.exec(DDL);

    // v0 -> v1 is just "the schema now exists". v1/v2 -> v3 needs real column
    // work: the `projects` table and its index are already handled by the DDL
    // above (IF NOT EXISTS), and a BRAND-NEW db (current === 0) got the three
    // new session columns directly from the CREATE TABLE. But SQLite's
    // `ALTER TABLE ... ADD COLUMN` is NOT IF NOT EXISTS-guarded, so for an
    // EXISTING v1/v2 db we must add those columns exactly once — gated on the
    // version so a re-open (current === 3) never re-runs them. Additive only:
    // every column is nullable or carries a DEFAULT, so existing session rows
    // stay valid with no backfill and no data is touched.
    // v?->v7: pin ORDER. Adding the column is enough for correctness — a row
    // pinned before this migration has pinned_at NULL and sorts last, which is
    // the only honest answer since the moment it was pinned was never recorded.
    // Gated on the column being absent rather than on the version, so a database
    // that skipped versions self-heals; ALTER TABLE ADD COLUMN has no
    // IF NOT EXISTS and throws on a second run.
    const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as {
      name: string;
    }[];
    if (sessionCols.length > 0 && !sessionCols.some((c) => c.name === 'pinned_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned_at INTEGER');
    }

    // v?->v10 (P3-M10): the two hygiene columns. Gated on the COLUMN, not the
    // version, for the reason spelled out at SCHEMA_VERSION — ADD COLUMN has no
    // IF NOT EXISTS and throws on a second run, so a version-gated migration that
    // ever half-ran would brick every subsequent open. Additive and backfill-free:
    // `last_injected_at` is nullable ("never used", which is true) and
    // `no_learn` carries a DEFAULT 0 ("this session was learned from", which is
    // also true of every session that existed before the flag).
    if (sessionCols.length > 0 && !sessionCols.some((c) => c.name === 'no_learn')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN no_learn INTEGER NOT NULL DEFAULT 0');
    }

    // v?->v11 (P3-M12b): the fast-growth flag. Column-gated for the same reason,
    // additive, and backfill-free — DEFAULT 0 says "this was ordinary work", which
    // is true of every session that existed before the fast-growth session did.
    if (sessionCols.length > 0 && !sessionCols.some((c) => c.name === 'fast_growth')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN fast_growth INTEGER NOT NULL DEFAULT 0');
    }

    // v?->v13 (session-context-management): the handoff and the rolling summary.
    // Column-gated like every ALTER above, additive, and backfill-free — NULL says
    // "this session was not continued from another" and "nothing has been folded",
    // both of which are true of every session that existed before this landed.
    // Driven off a list for the same reason v12's five were.
    if (sessionCols.length > 0) {
      for (const [name, decl] of [
        ['handoff', 'TEXT'],
        ['rolling_summary', 'TEXT'],
        ['rolling_summary_upto', 'INTEGER'],
      ] as [string, string][]) {
        if (!sessionCols.some((c) => c.name === name)) {
          this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${decl}`);
        }
      }
    }

    // v?->v25 (child sessions). Column-gated like every ALTER above. The backfill
    // runs only in the same step that adds the column, so it happens once: a
    // session titled by `delegatedSessionTitle` before v25 is a child whose parent
    // was never recorded, and '' says exactly that.
    if (sessionCols.length > 0 && !sessionCols.some((c) => c.name === 'parent_session_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT');
      this.db.exec("UPDATE sessions SET parent_session_id = '' WHERE title LIKE '[delegated] @%'");
    }
    const memoryCols = this.db.prepare('PRAGMA table_info(memory_items)').all() as {
      name: string;
    }[];
    if (memoryCols.length > 0 && !memoryCols.some((c) => c.name === 'last_injected_at')) {
      this.db.exec('ALTER TABLE memory_items ADD COLUMN last_injected_at INTEGER');
    }

    // v?->v12 (P3-M13): supersession, volatility and strength. Column-gated for
    // the same reason as every ALTER above, and driven off a LIST so five
    // near-identical guards do not become five places to forget one.
    //
    // ORDER MATTERS ONLY IN ONE WAY: `strength` is the sole NOT NULL addition, and
    // SQLite accepts that only because it carries a DEFAULT — which is also what
    // makes the migration backfill-free, since DEFAULT 1 is the value that
    // reproduces the pre-M13 decay behaviour exactly (see SCHEMA_VERSION).
    // v18 (memory-tiers R21): adding the tier column to an EXISTING table is the
    // migration that assigns tiers. Read before the ALTER loop adds it.
    const tiersArriving = memoryCols.length > 0 && !memoryCols.some((c) => c.name === 'memory_tier');
    if (memoryCols.length > 0) {
      const additions: [string, string][] = [
        ['superseded_at', 'INTEGER'],
        ['superseded_by', 'TEXT'],
        ['prov_supersedes', 'TEXT'],
        ['volatility', 'TEXT'],
        ['strength', 'REAL NOT NULL DEFAULT 1'],
        // v16 (memory-auto-apply R35): all nullable, so no backfill — see
        // SCHEMA_VERSION for why NULL is the honest reading of each.
        ['prov_evidence_quote', 'TEXT'],
        ['prov_basis_kind', 'TEXT'],
        ['superseded_reason', 'TEXT'],
        ['review_state', 'TEXT'],
        ['reviewed_at', 'INTEGER'],
        ['summary', 'TEXT'],
        // v18 (memory-tiers): nullable or DEFAULT 0 — see SCHEMA_VERSION.
        ['memory_tier', 'TEXT'],
        ['tier_since', 'INTEGER'],
        ['archived_at', 'INTEGER'],
        ['anchor_origin', 'TEXT'],
        ['anchor_blocked', 'INTEGER NOT NULL DEFAULT 0'],
        ['anchor_candidate', 'INTEGER NOT NULL DEFAULT 0'],
        ['pin_requested', 'INTEGER NOT NULL DEFAULT 0'],
        ['injection_log', 'TEXT'],
      ];
      for (const [name, decl] of additions) {
        if (!memoryCols.some((c) => c.name === name)) {
          this.db.exec(`ALTER TABLE memory_items ADD COLUMN ${name} ${decl}`);
        }
      }
    }
    // v?->v18 (memory-tiers R5): the observation's `stated` mark. DEFAULT 0 is the
    // honest reading of every existing agreement — none was recorded as the
    // user's verified words, so none counts toward anchoring (R21: migration
    // never anchors).
    const obsCols = this.db.prepare('PRAGMA table_info(memory_observations)').all() as { name: string }[];
    if (obsCols.length > 0 && !obsCols.some((c) => c.name === 'stated')) {
      this.db.exec('ALTER TABLE memory_observations ADD COLUMN stated INTEGER NOT NULL DEFAULT 0');
    }
    if (tiersArriving) this.assignMigratedTiers();

    // v?->v14 (multi-agent-chat §8.1): the participant profile column. Column-
    // gated for the same reason as every ALTER above; nullable and backfill-free —
    // NULL is the truth for every persona and custom row.
    const agentCols = this.db.prepare('PRAGMA table_info(agents)').all() as { name: string }[];
    if (agentCols.length > 0 && !agentCols.some((c) => c.name === 'profile')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN profile TEXT');
    }

    // v15 (pre-release shape): the recommendation cursor first had NOT NULL
    // count/analyzed columns and no `failed_at`. Rebuilt once, rows kept, so a
    // development database made before the cooldown existed can record a
    // failure for a session that was never analysed.
    const curCols = this.db.prepare('PRAGMA table_info(participant_recommendation_cursor)').all() as {
      name: string;
      notnull: number;
    }[];
    if (
      curCols.length > 0 &&
      (!curCols.some((c) => c.name === 'failed_at') ||
        curCols.some((c) => c.name === 'user_message_count' && Number(c.notnull) === 1))
    ) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(`
          ALTER TABLE participant_recommendation_cursor RENAME TO participant_recommendation_cursor_old;
          CREATE TABLE participant_recommendation_cursor (
            session_id TEXT PRIMARY KEY, user_message_count INTEGER, analyzed_at INTEGER, failed_at INTEGER);
          INSERT INTO participant_recommendation_cursor (session_id, user_message_count, analyzed_at)
            SELECT session_id, user_message_count, analyzed_at FROM participant_recommendation_cursor_old;
          DROP TABLE participant_recommendation_cursor_old;
        `);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }

    // The stale-review index, created HERE rather than in the DDL because it names
    // the column added just above — see the note where the other memory_items
    // indexes are declared. IF NOT EXISTS, so it is a no-op on every later open,
    // and unconditional, so a fresh database and an upgraded one end up identical
    // (an upgraded install is the one with the rows that need the index).
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS memory_items_by_access ON memory_items (status, last_injected_at, updated_at)',
    );

    if (current > 0 && current < 3) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN cwd TEXT');
      this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
      this.db.exec('ALTER TABLE sessions ADD COLUMN status TEXT');
    }

    // v?->v4 (Phase 1.5): back-fill the legacy session-scoped `memory` table
    // into `memory_items`, LOSSLESSLY, then drop it. Gated on the legacy table
    // actually existing (rather than only the version) so it is self-healing and
    // never runs twice: after the first migration the `memory` table is gone, so
    // this is a no-op on every subsequent open and on any brand-new database.
    // Each row becomes {scope:'session', scopeKey:session_id, type:'working',
    // provenance.source:'user', status:'confirmed', confidence:1}, exactly as
    // phase-1_5-memory-contracts §3 requires. The id is a random hex handle;
    // (scope='session', session_id, key) is unique because the legacy PK was
    // (session_id, key). Wrapped in a transaction so a crash cannot half-migrate.
    const legacyMemory = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory'")
      .get() as { name: string } | undefined;
    if (legacyMemory) {
      const now = Date.now();
      this.db.exec('BEGIN');
      try {
        this.db.exec(
          `INSERT INTO memory_items
             (id, scope, scope_key, type, key, value,
              prov_source, confidence, status, created_at, updated_at)
           SELECT lower(hex(randomblob(16))), 'session', session_id, 'working', key, value,
                  'user', 1, 'confirmed', ${now}, ${now}
           FROM memory`,
        );
        this.db.exec('DROP TABLE memory');
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }

    if (current !== SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
  }

  /**
   * v18 (memory-tiers R21–R23): give every existing row in use its tier, in one
   * transaction, and record the migration instant so nothing is archived for
   * the grace window (R22). Strength is not touched (R23). Never anchors.
   */
  private assignMigratedTiers(): void {
    const now = Date.now();
    const rows = this.db
      .prepare("SELECT * FROM memory_items WHERE status = 'confirmed'")
      .all() as MemoryRow[];
    const counts = new Map<string, number>();
    for (const r of this.db
      .prepare('SELECT memory_id, COUNT(DISTINCT session_id) AS n FROM memory_observations GROUP BY memory_id')
      .all() as { memory_id: string; n: number }[]) {
      counts.set(r.memory_id, Number(r.n));
    }
    this.db.exec('BEGIN');
    try {
      const update = this.db.prepare('UPDATE memory_items SET memory_tier = ?, tier_since = ? WHERE id = ?');
      for (const row of rows) {
        update.run(migratedMemoryTier(toMemoryItem(row), counts.get(row.id) ?? 0), now, row.id);
      }
      this.db
        .prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(MEMORY_TIERS_MIGRATED_AT_KEY, String(now));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    logActivity('memory_tiers_migrated', { rows: rows.length });
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('SqliteStore: use after close()');
  }

  // -- sessions ------------------------------------------------------------

  createSession(providerId: string, title?: string, cwd?: string, opts?: { parentSessionId?: string }): SessionRef {
    this.assertOpen();
    const now = Date.now();
    const ref: SessionRef = {
      sessionId: mintSessionId(),
      providerId,
      createdAt: now,
      lastUsedAt: now,
    };
    if (title !== undefined) ref.title = title;
    // cwd is the owning-project LINK, not a key: recording it here never
    // changes how messages/memory/usage are keyed (still session id only).
    if (cwd !== undefined) ref.cwd = cwd;
    const parent = opts?.parentSessionId;
    if (parent !== undefined) ref.parentSessionId = parent;
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, provider_id, title, created_at, last_used_at, cwd, parent_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ref.sessionId, providerId, title ?? null, now, now, cwd ?? null, parent ?? null);
    return ref;
  }

  getSession(sessionId: string): SessionRef | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as SessionRow | undefined;
    return row ? toSessionRef(row) : undefined;
  }

  listSessions(): SessionRef[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM sessions ORDER BY last_used_at DESC')
      .all() as SessionRow[];
    return rows.map(toSessionRef);
  }

  touchSession(sessionId: string, providerId?: string): SessionRef {
    this.assertOpen();
    const now = Date.now();
    const existing = this.getSession(sessionId);
    if (!existing) {
      // Implicit creation: a caller may drive a session by a well-known id
      // (spikes, the shell's resumed ctx.sessionId) without minting one first.
      this.db
        .prepare(
          `INSERT INTO sessions (session_id, provider_id, title, created_at, last_used_at)
           VALUES (?, ?, NULL, ?, ?)`,
        )
        .run(sessionId, providerId ?? '', now, now);
      return { sessionId, providerId: providerId ?? '', createdAt: now, lastUsedAt: now };
    }
    // providerId is only OVERWRITTEN when a new one is supplied — it records
    // the last provider that answered and is never used as a constraint.
    const nextProvider = providerId ?? existing.providerId;
    this.db
      .prepare('UPDATE sessions SET last_used_at = ?, provider_id = ? WHERE session_id = ?')
      .run(now, nextProvider, sessionId);
    return { ...existing, providerId: nextProvider, lastUsedAt: now };
  }

  deleteSession(sessionId: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    // CASCADE EXEMPTION (phase-1_5-memory-contracts §2/§6): delete ONLY this
    // session's scope='session' memory. user/project/org memory has no session
    // owner and MUST survive a session delete — that is the exact break the
    // personalization strategy requires. A scopeKey match alone is not enough:
    // it is qualified by scope='session' so a project whose cwd happened to
    // equal this sessionId (it cannot, but the guard makes the intent legible)
    // is never touched.
    // The doomed session-scoped items' observations first, while the rows they
    // point at still exist to be selected.
    this.db
      .prepare(
        `DELETE FROM memory_observations WHERE memory_id IN
           (SELECT id FROM memory_items WHERE scope = 'session' AND scope_key = ?)`,
      )
      .run(sessionId);
    this.db
      .prepare("DELETE FROM memory_items WHERE scope = 'session' AND scope_key = ?")
      .run(sessionId);
    // CORROBORATION CASCADE (P3-M8b §5.3): this session's vote on every SURVIVING
    // memory item goes too — a citation into a transcript that no longer exists
    // cannot be checked, so it may not keep counting as evidence. The item itself
    // is untouched: a user-scope fact keeps its value and its status, and an
    // already-confirmed row never reverts because its evidence shrank.
    this.db.prepare('DELETE FROM memory_observations WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
    // HARNESS CASCADE EXEMPTION (phase-1_6-harness-contracts §2/§6): a session
    // delete NEVER touches harness. Harness has no session scope (a
    // command/skill/subagent is a durable capability, not per-conversation
    // state), so there is deliberately no harness_items delete here.
    //
    // The reflection CURSOR, by contrast, does go (P3-M8a): it is a bookmark into
    // the transcript being deleted, not a record of anything. The eval-event
    // LEDGER still survives (invariant 4) — deleting a chat must not erase what
    // the agent proved.
    this.db.prepare('DELETE FROM reflection_state WHERE session_id = ?').run(sessionId);
    // The session's participant roster (multi-agent-chat §8.1) is session state,
    // not a record of the agents — the participants themselves survive.
    this.db.prepare('DELETE FROM session_participants WHERE session_id = ?').run(sessionId);
    // Its recommendations and their cursor are session state too (§8.13).
    this.db.prepare('DELETE FROM participant_recommendations WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM participant_recommendation_cursor WHERE session_id = ?').run(sessionId);
    // The unsent composer draft is session state too (device-handoff R11).
    this.db.prepare('DELETE FROM session_drafts WHERE session_id = ?').run(sessionId);
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  }

  // -- messages ------------------------------------------------------------

  appendMessage(sessionId: string, msg: RuntimeMessage): void {
    this.assertOpen();
    // Ensure the session row exists so a transcript is never orphaned.
    if (!this.getSession(sessionId)) this.touchSession(sessionId);
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), -1) AS m FROM messages WHERE session_id = ?')
      .get(sessionId) as { m: number } | undefined;
    const seq = Number(row?.m ?? -1) + 1;
    this.db
      .prepare('INSERT INTO messages (session_id, seq, role, payload) VALUES (?, ?, ?, ?)')
      .run(sessionId, seq, msg.role, JSON.stringify(stampMessageTime(msg)));
  }

  getMessages(sessionId: string): RuntimeMessage[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT payload FROM messages WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as RuntimeMessage);
  }

  countMessages(sessionId: string): number {
    this.assertOpen();
    const row = this.db.prepare('SELECT count(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as
      | { n: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  getLastAssistantText(sessionId: string): string | undefined {
    this.assertOpen();
    // A turn ends with its answer, but tool-call rows (empty content) sit just
    // before it; a few rows back is always enough to find text.
    const rows = this.db
      .prepare("SELECT payload FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 20")
      .all(sessionId) as { payload: string }[];
    for (const r of rows) {
      try {
        const msg = JSON.parse(r.payload) as RuntimeMessage;
        const text = 'content' in msg && typeof msg.content === 'string' ? msg.content.trim() : '';
        if (text) return text;
      } catch {
        /* a row that does not parse names nothing */
      }
    }
    return undefined;
  }

  getUserMessages(sessionId: string): RuntimeMessage[] {
    this.assertOpen();
    // `role` sits before `payload` in the row, so the big payloads of the
    // other rows are never materialised.
    const rows = this.db
      .prepare("SELECT payload FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq ASC")
      .all(sessionId) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as RuntimeMessage);
  }

  stampTurnEnd(sessionId: string, turn: TurnStats): boolean {
    this.assertOpen();
    // NO SCHEMA CHANGE, so no migration: `payload` is the RuntimeMessage as
    // JSON, and this adds one key to it. Rows written before this existed keep
    // parsing exactly as they did, with `turn` simply absent.
    const row = this.db
      .prepare(
        "SELECT seq, payload FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
      )
      .get(sessionId) as { seq: number; payload: string } | undefined;
    if (!row) return false;
    let msg: RuntimeMessage;
    try {
      msg = JSON.parse(row.payload) as RuntimeMessage;
    } catch {
      // An unreadable row is a transcript problem, not a reason to fail a turn
      // that has already succeeded.
      return false;
    }
    this.db
      .prepare('UPDATE messages SET payload = ? WHERE session_id = ? AND seq = ?')
      .run(JSON.stringify({ ...msg, turn }), sessionId, row.seq);
    return true;
  }

  // -- memory --------------------------------------------------------------

  // -- memory: legacy session-scoped view of memory_items ------------------
  //
  // These three are the Phase-1 API, preserved EXACTLY (spikes and the shell
  // depend on them). They are now the scope='session' view of memory_items: a
  // legacy write is a session-scoped, working, user-provenance, confirmed row
  // with confidence 1 — the same mapping the v4 migration applied to existing
  // rows, so an in-place migration and a fresh legacy write are indistinguishable.
  // A direct user session write does not need the gate (source 'user', scope
  // 'session', confirmed is exactly what the gate would allow); writing directly
  // keeps the legacy semantics byte-identical.

  setMemory(sessionId: string, key: string, value: string): void {
    this.assertOpen();
    if (!this.getSession(sessionId)) this.touchSession(sessionId);
    this.writeMemoryRow({
      scope: 'session',
      scopeKey: sessionId,
      type: 'working',
      key,
      value,
      provenance: { source: 'user', sessionId },
      confidence: 1,
      status: 'confirmed',
    });
  }

  getMemory(sessionId: string, key: string): string | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(
        "SELECT value FROM memory_items WHERE scope = 'session' AND scope_key = ? AND key = ?",
      )
      .get(sessionId, key) as { value: string } | undefined;
    return row?.value;
  }

  getAllMemory(sessionId: string): Record<string, string> {
    this.assertOpen();
    const rows = this.db
      .prepare(
        "SELECT key, value FROM memory_items WHERE scope = 'session' AND scope_key = ? ORDER BY key ASC",
      )
      .all(sessionId) as { key: string; value: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  // -- scoped memory (Phase 1.5) -------------------------------------------

  /** The shared upsert by (scope, scopeKey, key). Preserves createdAt on update
   * and bumps updatedAt; returns the resulting row. Does NOT gate — callers that
   * must gate (putMemory) decide first and pass the resolved status. */
  private writeMemoryRow(fields: {
    scope: MemoryScope;
    scopeKey: string;
    type: MemoryType;
    key: string;
    value: string;
    provenance: MemoryProvenance;
    confidence: number;
    status: MemoryStatus;
    volatility?: MemoryVolatility;
    reviewState?: 'pending';
  }): MemoryItem {
    const now = Date.now();
    const existing = this.db
      .prepare(
        'SELECT * FROM memory_items WHERE scope = ? AND scope_key = ? AND key = ?',
      )
      .get(fields.scope, fields.scopeKey, fields.key) as MemoryRow | undefined;

    const id = existing ? existing.id : mintMemoryId();
    const createdAt = existing ? Number(existing.created_at) : now;
    const prov = fields.provenance;

    if (existing) {
      // v16: a MATERIALLY changed value is a claim no model has compared yet, so
      // `reviewed_at` is cleared (R14); a restatement keeps it. `review_state` is
      // whatever this write asked for — a write that is not itself pending is not
      // waiting for anything.
      const valueChanged = !sameMemoryValue(existing.value, fields.value);
      this.db
        .prepare(
          `UPDATE memory_items SET
             type = ?, value = ?, prov_source = ?, prov_session_id = ?,
             prov_basis = ?, prov_created_from = ?, prov_supersedes = ?,
             prov_evidence_quote = ?, prov_basis_kind = ?, review_state = ?,
             reviewed_at = CASE WHEN ? THEN NULL ELSE reviewed_at END,
             summary = CASE WHEN ? THEN NULL ELSE summary END,
             volatility = ?, confidence = ?, status = ?,
             updated_at = ?,
             -- v18 (memory-tiers R11): writing an archived key again is the
             -- memory coming back into use — unarchived, tier re-entered.
             memory_tier = CASE WHEN archived_at IS NOT NULL THEN NULL ELSE memory_tier END,
             tier_since = CASE WHEN archived_at IS NOT NULL THEN NULL ELSE tier_since END,
             archived_at = NULL
           WHERE id = ?`,
        )
        .run(
          fields.type,
          fields.value,
          prov.source,
          prov.sessionId ?? null,
          prov.basis ?? null,
          prov.createdFrom ?? null,
          prov.supersedes ?? null,
          prov.evidenceQuote ?? null,
          prov.basisKind ?? null,
          fields.reviewState ?? null,
          valueChanged ? 1 : 0,
          valueChanged ? 1 : 0,
          fields.volatility ?? null,
          fields.confidence,
          fields.status,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO memory_items
             (id, scope, scope_key, type, key, value,
              prov_source, prov_session_id, prov_basis, prov_created_from,
              prov_supersedes, prov_evidence_quote, prov_basis_kind, review_state,
              volatility,
              confidence, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          fields.scope,
          fields.scopeKey,
          fields.type,
          fields.key,
          fields.value,
          prov.source,
          prov.sessionId ?? null,
          prov.basis ?? null,
          prov.createdFrom ?? null,
          prov.supersedes ?? null,
          prov.evidenceQuote ?? null,
          prov.basisKind ?? null,
          fields.reviewState ?? null,
          fields.volatility ?? null,
          fields.confidence,
          fields.status,
          createdAt,
          now,
        );
    }

    // v18 (memory-tiers R1): a row that is now in use has a tier.
    this.syncMemoryTier(id, now);

    // Re-read rather than reconstruct. The row now carries columns this method
    // never writes (`last_injected_at`, `superseded_at`, `strength`), and a
    // hand-built return value is exactly how the in-memory twin once dropped the
    // access stamp on an upsert — one field forgotten, two drivers disagreeing.
    const saved = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    if (saved) return toMemoryItem(saved);

    const provenance: MemoryProvenance = { source: prov.source };
    if (prov.sessionId !== undefined) provenance.sessionId = prov.sessionId;
    if (prov.basis !== undefined) provenance.basis = prov.basis;
    if (prov.createdFrom !== undefined) provenance.createdFrom = prov.createdFrom;
    if (prov.supersedes !== undefined) provenance.supersedes = prov.supersedes;
    if (prov.evidenceQuote !== undefined) provenance.evidenceQuote = prov.evidenceQuote;
    if (prov.basisKind !== undefined) provenance.basisKind = prov.basisKind;
    return {
      id,
      scope: fields.scope,
      scopeKey: fields.scopeKey,
      type: fields.type,
      key: fields.key,
      value: fields.value,
      provenance,
      confidence: fields.confidence,
      status: fields.status,
      createdAt,
      updatedAt: now,
      ...(fields.volatility ? { volatility: fields.volatility } : {}),
      strength: 1,
    };
  }

  putMemory(req: MemoryWriteRequest): MemoryItem {
    this.assertOpen();
    const existingRow = this.db
      .prepare(
        'SELECT * FROM memory_items WHERE scope = ? AND scope_key = ? AND key = ?',
      )
      .get(req.scope, req.scopeKey, req.key) as MemoryRow | undefined;
    const decision = decideMemoryWrite(
      req,
      existingRow ? toMemoryItem(existingRow) : undefined,
    );
    if (decision.behavior === 'deny') {
      // A deny THROWS (contract §6): the caller must not treat a refused write
      // as a silent no-op — memory poisoning is exactly the thing that must be
      // loud.
      //
      // It is also the single most interesting thing this method does, from a
      // debugging seat: the agent tried to learn something and the memory gate
      // refused. Logged before the throw so the record exists even though the
      // caller is about to unwind.
      logActivity('memory_write', {
        scope: req.scope,
        scopeKey: req.scopeKey,
        key: req.key,
        decision: 'deny',
        reason: decision.reason,
        ...(req.provenance.sessionId ? { sessionId: req.provenance.sessionId } : {}),
      });
      throw new Error(`memory write denied: ${decision.reason}`);
    }
    const valueChanged = existingRow ? !sameMemoryValue(existingRow.value, req.value) : false;
    // v18 (memory-tiers R18): NAIBY NEVER CHANGES AN ANCHORED ROW. An upsert over
    // one with a different value is refused (loudly, like every deny); the same
    // value is a restatement that only adds this session's agreement. A person
    // changes an anchored row through `updateMemoryValue`, never through here.
    if (existingRow && existingRow.memory_tier === 'anchored' && existingRow.archived_at == null) {
      if (valueChanged) {
        logActivity('memory_write', {
          scope: req.scope,
          scopeKey: req.scopeKey,
          key: req.key,
          decision: 'deny',
          reason: 'anchored',
        });
        throw new Error('memory write denied: an anchored memory is changed only by a person');
      }
      if (req.provenance.sessionId && existingRow.superseded_at == null) {
        this.recordMemoryObservation(
          existingRow.id,
          req.provenance.sessionId,
          false,
          req.provenance.createdFrom,
          undefined,
          isStatedProvenance(req.provenance),
        );
      }
      return toMemoryItem(existingRow);
    }
    // 'allow' carries the (possibly downgraded) status; 'hold' pins 'proposed'.
    const saved = this.writeMemoryRow({
      scope: req.scope,
      scopeKey: req.scopeKey,
      type: req.type,
      key: req.key,
      value: req.value,
      provenance: req.provenance,
      confidence: req.confidence,
      status: decision.status,
      ...(req.volatility ? { volatility: req.volatility } : {}),
      // v16 (R36): a pending review is a HOLD, never an elevation — the row is
      // `proposed` whatever it says here, so a writer asking for it can only make
      // its own write wait.
      ...(req.reviewState === 'pending' ? { reviewState: 'pending' as const } : {}),
    });

    // A SUPERSEDED ROW THAT IS RE-CLAIMED COMES BACK (P3-M13a §3.1). Only when
    // the value MATERIALLY changed, and the asymmetry is the point: what was
    // retired is a CLAIM, not a key. Re-stating the retired sentence verbatim
    // must leave it retired (otherwise a stray re-extraction would undo the
    // user's history), while writing a genuinely different sentence at that key
    // is a new claim — and a new claim that could never inject, because a stamp
    // about its predecessor still sat on the row, would be an invisible memory
    // nobody could explain. The rule is the same `sameMemoryValue` test
    // corroboration already turns on, so the two cannot drift apart.
    if (existingRow && valueChanged && existingRow.superseded_at != null) {
      this.db
        .prepare(
          'UPDATE memory_items SET superseded_at = NULL, superseded_by = NULL, superseded_reason = NULL WHERE id = ?',
        )
        .run(saved.id);
      delete saved.supersededAt;
      delete saved.supersededBy;
      delete saved.supersededReason;
    }

    // CORROBORATION (P3-M8b, §5.3). Recorded HERE rather than by the caller so a
    // write through the reflection pass and a write through `naby_remember` land
    // in the same pool, and neither can forget to. Both an 'allow' and a 'hold'
    // count: a held row still IS this session asserting the fact.
    //
    // P3-M13a: NOT for a row that is still superseded. Corroboration exists to
    // decide whether a proposal is worth confirming, and confirming a memory
    // that has already been replaced would promote the agent's OLD belief on the
    // strength of evidence for a sentence nobody is injecting.
    if (req.provenance.sessionId && saved.supersededAt === undefined) {
      this.recordMemoryObservation(
        saved.id,
        req.provenance.sessionId,
        valueChanged,
        req.provenance.createdFrom,
        undefined,
        isStatedProvenance(req.provenance),
      );
    }
    // WHAT THE AGENT LEARNED, AND ON WHOSE SAY-SO. `status` distinguishes a
    // proposal from a confirmed write, `valueChanged` says whether this replaced
    // a claim or merely restated one.
    logActivity('memory_write', {
      id: saved.id,
      scope: req.scope,
      scopeKey: req.scopeKey,
      type: req.type,
      key: req.key,
      value: req.value,
      status: saved.status,
      decision: decision.behavior,
      valueChanged,
      createdFrom: req.provenance.createdFrom,
      ...(req.provenance.sessionId ? { sessionId: req.provenance.sessionId } : {}),
    });
    return saved;
  }

  supersedeMemory(
    oldId: string,
    newId: string,
    at: number = Date.now(),
    reason?: MemorySupersededReason,
  ): boolean {
    this.assertOpen();
    if (!oldId || !newId || oldId === newId) return false;
    const older = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(oldId) as MemoryRow | undefined;
    if (!older || older.superseded_at != null) return false;
    const newer = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(newId) as MemoryRow | undefined;
    if (!newer) return false;
    // THE VOLATILITY GUARD (§3.1). A `transient` fact never retires a `stable`
    // (or untagged) one — "in Berlin this week" must not erase "lives in
    // Lisbon". Asked here rather than at the call site because it has to hold
    // however the reservation was made.
    if (newer.volatility === 'transient' && older.volatility !== 'transient') return false;
    // memory-tiers R18: naby never retires an anchored row. The one supersession
    // that may is a person's answer to a question ('question').
    if (older.memory_tier === 'anchored' && reason !== 'question') return false;
    this.db
      .prepare(
        'UPDATE memory_items SET superseded_at = ?, superseded_by = ?, superseded_reason = ? WHERE id = ?',
      )
      .run(Math.trunc(at), newId, reason ?? null, oldId);
    // A retired memory is no longer a side of anything worth asking about (R25).
    this.closeQuestionsNaming(oldId);
    logActivity('memory_superseded', {
      oldId,
      newId,
      key: older.key,
      scope: older.scope,
      ...(reason ? { reason } : {}),
    });
    return true;
  }

  /** Close every OPEN question that names this memory (R25). */
  private closeQuestionsNaming(memoryId: string): void {
    this.db
      .prepare(
        `UPDATE memory_questions SET status = 'closed'
          WHERE status = 'open' AND (a_id = ? OR b_id = ?)`,
      )
      .run(memoryId, memoryId);
  }

  revertSupersession(id: string, at: number = Date.now()): boolean {
    this.assertOpen();
    const now = Math.trunc(at);
    const row = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    if (!row || row.superseded_at == null) return false;
    // ACCESS IS STAMPED TOO, for the reason `confirmMemory` stamps it: a person
    // just read this row and said it is the one they want. Without it a memory
    // rescued from supersession would immediately look like something nothing
    // had touched in months.
    this.db
      .prepare(
        `UPDATE memory_items
            SET superseded_at = NULL, superseded_by = NULL, superseded_reason = NULL,
                last_injected_at = ?
          WHERE id = ?`,
      )
      .run(now, id);
    return true;
  }

  /**
   * Upsert one session's observation of a memory item, clearing the item's other
   * observations first when the value MATERIALLY changed.
   *
   * WHY THE CLEAR IS THE IMPORTANT HALF. Without it, "three sessions corroborate
   * this" would survive the fact being rewritten into something the other two
   * sessions never said — a count of agreement with a claim nobody agreed to.
   * Wiping on a real change makes the number mean exactly one thing, always:
   * distinct sessions that agree with the value stored RIGHT NOW. It is also why
   * the spec needs no separate "and nothing contradicted it" test (§5.3).
   */
  private recordMemoryObservation(
    memoryId: string,
    sessionId: string,
    valueChanged: boolean,
    createdFrom?: string,
    at?: number,
    stated = false,
  ): void {
    if (valueChanged) {
      this.db.prepare('DELETE FROM memory_observations WHERE memory_id = ?').run(memoryId);
      // v18 (R4): the injection evidence was for the old claim too.
      this.db.prepare('UPDATE memory_items SET injection_log = NULL WHERE id = ?').run(memoryId);
    }
    // `stated` only ever rises within a session (R5): one verified restatement
    // in a conversation is enough for that conversation to count.
    this.db
      .prepare(
        `INSERT INTO memory_observations (memory_id, session_id, observed_at, created_from, stated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id, session_id) DO UPDATE SET
           observed_at = excluded.observed_at,
           created_from = excluded.created_from,
           stated = MAX(stated, excluded.stated)`,
      )
      .run(memoryId, sessionId, Math.trunc(at ?? Date.now()), createdFrom ?? null, stated ? 1 : 0);
  }

  /**
   * v18 (memory-tiers R1): keep `memory_tier` in step with `status`. A row in use
   * without a tier gets the one it enters in (`initialMemoryTier`, clock started
   * now); a row that left use loses its tier — never an anchored one, which no
   * write can demote (putMemory refuses the write first).
   */
  private syncMemoryTier(id: string, at: number = Date.now()): void {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as MemoryRow | undefined;
    if (!row) return;
    if (row.status === 'confirmed') {
      if (row.memory_tier == null) {
        this.db
          .prepare('UPDATE memory_items SET memory_tier = ?, tier_since = ? WHERE id = ?')
          .run(initialMemoryTier(toMemoryItem(row)), Math.trunc(at), id);
      }
    } else if (row.memory_tier != null && row.memory_tier !== 'anchored') {
      this.db.prepare('UPDATE memory_items SET memory_tier = NULL, tier_since = NULL WHERE id = ?').run(id);
    }
  }

  getMemoryById(id: string): MemoryItem | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    return row ? toMemoryItem(row) : undefined;
  }

  corroborateMemory(
    id: string,
    sessionId: string,
    opts?: { createdFrom?: string; at?: number; stated?: boolean },
  ): boolean {
    this.assertOpen();
    if (!id || !sessionId) return false;
    const row = this.db
      .prepare('SELECT id, superseded_at FROM memory_items WHERE id = ?')
      .get(id) as { id: string; superseded_at?: number | null } | undefined;
    if (!row || row.superseded_at != null) return false;
    // `valueChanged: false` — the whole point of this method is that nothing
    // changed, so the existing evidence is kept and this session is added to it.
    this.recordMemoryObservation(id, sessionId, false, opts?.createdFrom, opts?.at, opts?.stated === true);
    return true;
  }

  getMemoryCorroboration(memoryIds: readonly string[]): Record<string, number> {
    this.assertOpen();
    const out: Record<string, number> = {};
    if (memoryIds.length === 0) return out;
    // ONE query, not one per id: the review panel asks about every row it just
    // listed, and a per-id round trip would turn a page render into N statements.
    const placeholders = memoryIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT memory_id, COUNT(DISTINCT session_id) AS n
           FROM memory_observations
          WHERE memory_id IN (${placeholders})
          GROUP BY memory_id`,
      )
      .all(...memoryIds) as { memory_id: string; n: number }[];
    for (const row of rows) out[row.memory_id] = Number(row.n);
    return out;
  }

  listCorroboratedProposed(threshold: number): MemoryItem[] {
    this.assertOpen();
    const min = Math.max(1, Math.trunc(threshold));
    const rows = this.db
      .prepare(
        `SELECT m.*, COUNT(DISTINCT o.session_id) AS n
           FROM memory_items m
           JOIN memory_observations o ON o.memory_id = m.id
          WHERE m.status = 'proposed' AND m.superseded_at IS NULL AND m.archived_at IS NULL
          GROUP BY m.id
         HAVING n >= ?
          ORDER BY n DESC, m.updated_at DESC`,
      )
      .all(min) as (MemoryRow & { n: number })[];
    return rows.map(toMemoryItem);
  }

  getScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: ScopedMemoryQuery,
  ): MemoryItem[] {
    this.assertOpen();
    const filter = scopedMemoryFilter(scope, scopeKey, opts);
    // LIMIT/OFFSET only when a page was ASKED for. A bare `LIMIT -1` would work
    // in SQLite but would put a window clause on the injection path's read, and
    // "the query is literally the one it always was" is a cheaper thing to
    // verify than "the window happens to be unbounded".
    const limit = typeof opts?.limit === 'number' ? Math.max(0, Math.trunc(opts.limit)) : undefined;
    const offset =
      typeof opts?.offset === 'number' ? Math.max(0, Math.trunc(opts.offset)) : 0;
    const window = limit === undefined ? '' : ` LIMIT ${limit} OFFSET ${offset}`;
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items WHERE ${filter.sql} ORDER BY created_at ASC${window}`,
      )
      .all(...filter.params) as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  countScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: Omit<ScopedMemoryQuery, 'limit' | 'offset'>,
  ): number {
    this.assertOpen();
    const filter = scopedMemoryFilter(scope, scopeKey, opts);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM memory_items WHERE ${filter.sql}`)
      .get(...filter.params) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  listStaleConfirmedMemory(
    before: number,
    opts?: { limit?: number; windowMs?: number },
  ): MemoryItem[] {
    this.assertOpen();
    // OLDEST ACCESS FIRST: the review queue should open on the memory that has
    // been ignored longest, which is the one most likely to be genuinely dead.
    const limit =
      typeof opts?.limit === 'number' ? ` LIMIT ${Math.max(0, Math.trunc(opts.limit))}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
          WHERE status = 'confirmed' AND ${staleSql()}
            AND archived_at IS NULL AND (memory_tier IS NULL OR memory_tier != 'anchored')
          ORDER BY COALESCE(last_injected_at, updated_at) ASC${limit}`,
      )
      .all(Math.trunc(before), Math.max(0, Math.trunc(opts?.windowMs ?? 0))) as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  confirmMemory(id: string): void {
    this.assertOpen();
    // The ONLY path external-origin memory becomes confirmed (§4 invariant 1).
    // No-op if already confirmed or absent.
    //
    // P3-M10: the same statement stamps ACCESS. A person just looked at this row
    // and said yes to it — recording that in a second UPDATE would be two writes
    // for one act, and one of them could fail alone.
    //
    // AND IT PROMOTES THE TRUST TIER, for the same reason `editMemory` does. That
    // method's own argument is that "the user typing the sentence themselves is
    // exactly what the `user` trust tier means" — and confirming without editing
    // is the same act with fewer keystrokes: the person read the claim and said
    // it was right. A row they vouched for must be able to outrank one nobody
    // said (memory-inject.ts `TRUST_RANK`).
    //
    // Without this the vouching went nowhere. A user who asked to be answered in
    // Korean, and confirmed that memory, still lost to `artifact`-tier text a
    // model had inferred from a project's code — so agreeing changed nothing they
    // could see, and asking again could not have helped either.
    //
    // `prov_source` ONLY. Status, corroboration and the rest of the provenance
    // are untouched: this records who now stands behind the claim, not a new
    // claim.
    const now = Date.now();
    this.db
      .prepare(
        // v16: a person's yes also settles a pending review — there is nothing
        // left for a model to decide about a row the user vouched for.
        `UPDATE memory_items SET status = 'confirmed', prov_source = 'user',
            updated_at = ?, last_injected_at = ?, review_state = NULL
          WHERE id = ? AND status = 'proposed'`,
      )
      .run(now, now, id);
    this.syncMemoryTier(id, now);
    // The one act that turns a proposal into something that will shape future
    // turns. Logged unconditionally — a confirm of an already-confirmed row is a
    // no-op in SQL, and knowing it was attempted is worth a line.
    logActivity('memory_confirmed', { id });
  }

  updateMemoryValue(id: string, value: string, at: number = Date.now()): MemoryItem | undefined {
    this.assertOpen();
    const existing = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    if (!existing) return undefined;
    const now = Math.trunc(at);
    // The SAME "is this the same claim" test putMemory applies (P3-M8b §5.3),
    // asked BEFORE the write while the old value is still readable.
    const changed = !sameMemoryValue(existing.value, value);
    if (changed) this.db.prepare('UPDATE memory_items SET summary = NULL WHERE id = ?').run(id);
    // v16 (R14): a person's edit is a claim no model has compared with the rest
    // of the scope, so a material change puts the row back in the tidy backlog.
    this.db
      .prepare(
        `UPDATE memory_items
            SET value = ?, prov_source = 'user', updated_at = ?, last_injected_at = ?,
                reviewed_at = CASE WHEN ? THEN NULL ELSE reviewed_at END
          WHERE id = ?`,
      )
      .run(value, now, now, changed ? 1 : 0, id);
    // A materially different value is a NEW claim, so the sessions that agreed
    // with the OLD one no longer agree with anything — the identical rule, and
    // the identical statement, as `recordMemoryObservation`'s clear. A pure
    // whitespace/format fix keeps the evidence, because it is the same claim.
    if (changed) {
      this.db.prepare('DELETE FROM memory_observations WHERE memory_id = ?').run(id);
      this.db.prepare('UPDATE memory_items SET injection_log = NULL WHERE id = ?').run(id);
    }
    // BOTH VALUES. An edit is the one memory event whose "before" is otherwise
    // unrecoverable — the row now holds only the "after".
    logActivity('memory_updated', {
      id,
      key: existing.key,
      previousValue: existing.value,
      value,
      changed,
    });
    const row = this.db
      .prepare('SELECT * FROM memory_items WHERE id = ?')
      .get(id) as MemoryRow | undefined;
    return row ? toMemoryItem(row) : undefined;
  }

  markMemoriesInjected(
    ids: readonly string[],
    at: number = Date.now(),
    opts?: { sessionId?: string },
  ): void {
    this.assertOpen();
    // NOTHING AT ALL for an empty list — not even a prepared statement. This runs
    // on every turn, and a turn that injected no memory must leave the database
    // untouched (contract §5's no-op invariant, extended to writes).
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    const now = Math.trunc(at);
    // P3-M13b (§3.2): SELECTION IS REHEARSAL — the same statement that records
    // WHEN a memory was used raises HOW STRONGLY it is held, capped at
    // STRENGTH_CAP. memory-tiers R10: AT MOST ONCE PER LOCAL CALENDAR DAY. The
    // CASE reads the OLD `last_injected_at` (SQLite evaluates every SET against
    // the pre-update row), so a second use on the same day stamps the time and
    // leaves the strength alone. The day boundary is computed in JS by the same
    // `startOfLocalDay` the in-memory twin uses.
    this.db
      .prepare(
        `UPDATE memory_items
            SET strength = CASE WHEN last_injected_at IS NULL OR last_injected_at < ?
                                THEN MIN(COALESCE(strength, 1) + 1, ${STRENGTH_CAP})
                                ELSE strength END,
                last_injected_at = ?
          WHERE id IN (${placeholders})`,
      )
      .run(startOfLocalDay(now), now, ...ids);
    // memory-tiers R4: the first injection per session, for SHORT rows only —
    // the only ones whose promotion can still turn on it. Usually no row.
    const sessionId = opts?.sessionId;
    if (!sessionId) return;
    const shortRows = this.db
      .prepare(
        `SELECT id, injection_log FROM memory_items
          WHERE id IN (${placeholders}) AND memory_tier = 'short'`,
      )
      .all(...ids) as { id: string; injection_log: string | null }[];
    for (const row of shortRows) {
      const log = parseInjectionLog(row.injection_log);
      if (log.some((e) => e.s === sessionId) || log.length >= INJECTION_LOG_CAP) continue;
      log.push({ s: sessionId, at: now });
      this.db.prepare('UPDATE memory_items SET injection_log = ? WHERE id = ?').run(JSON.stringify(log), row.id);
    }
  }

  // -- memory tiers (memory-tiers.md, v18) ---------------------------------

  setMemoryTierState(id: string, patch: MemoryTierPatch): MemoryItem | undefined {
    this.assertOpen();
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.tier !== undefined) {
      sets.push('memory_tier = ?');
      params.push(patch.tier);
    }
    if (patch.tierSince !== undefined) {
      sets.push('tier_since = ?');
      params.push(Math.trunc(patch.tierSince));
    }
    if (patch.anchorOrigin !== undefined) {
      sets.push('anchor_origin = ?');
      params.push(patch.anchorOrigin);
    }
    if (patch.anchorBlocked !== undefined) {
      sets.push('anchor_blocked = ?');
      params.push(patch.anchorBlocked ? 1 : 0);
    }
    if (patch.anchorCandidate !== undefined) {
      sets.push('anchor_candidate = ?');
      params.push(patch.anchorCandidate ? 1 : 0);
    }
    if (patch.pinRequested !== undefined) {
      sets.push('pin_requested = ?');
      params.push(patch.pinRequested ? 1 : 0);
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE memory_items SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
      if (patch.tier !== undefined) logActivity('memory_tier', { id, tier: patch.tier, origin: patch.anchorOrigin ?? null });
    }
    return this.getMemoryById(id);
  }

  listTieredMemory(opts?: { tier?: MemoryTier; archived?: boolean }): MemoryItem[] {
    this.assertOpen();
    const clauses = ["status = 'confirmed'", 'superseded_at IS NULL'];
    const params: string[] = [];
    clauses.push(opts?.archived === true ? 'archived_at IS NOT NULL' : 'archived_at IS NULL');
    if (opts?.tier) {
      clauses.push('memory_tier = ?');
      params.push(opts.tier);
    }
    const rows = this.db
      .prepare(`SELECT * FROM memory_items WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`)
      .all(...params) as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  getMemoryTierEvidence(ids: readonly string[]): Record<string, MemoryTierEvidence> {
    this.assertOpen();
    const out: Record<string, MemoryTierEvidence> = {};
    if (ids.length === 0) return out;
    const entry = (id: string): MemoryTierEvidence => (out[id] ??= { observations: [], injections: [] });
    // Chunked: a full pass can name every row in use, and SQLite caps bound
    // parameters per statement.
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const o of this.db
        .prepare(
          `SELECT memory_id, session_id, observed_at, stated FROM memory_observations
            WHERE memory_id IN (${placeholders})`,
        )
        .all(...chunk) as { memory_id: string; session_id: string; observed_at: number; stated: number }[]) {
        entry(o.memory_id).observations.push({
          sessionId: o.session_id,
          at: Number(o.observed_at),
          stated: Number(o.stated ?? 0) === 1,
        });
      }
      for (const r of this.db
        .prepare(`SELECT id, injection_log FROM memory_items WHERE id IN (${placeholders}) AND injection_log IS NOT NULL`)
        .all(...chunk) as { id: string; injection_log: string | null }[]) {
        for (const e of parseInjectionLog(r.injection_log)) entry(r.id).injections.push({ sessionId: e.s, at: e.at });
      }
    }
    return out;
  }

  archiveMemory(ids: readonly string[], at: number = Date.now()): number {
    this.assertOpen();
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    // R18: never an anchored row. R11: never re-stamped.
    const result = this.db
      .prepare(
        `UPDATE memory_items SET archived_at = ?
          WHERE id IN (${placeholders}) AND archived_at IS NULL
            AND (memory_tier IS NULL OR memory_tier != 'anchored')`,
      )
      .run(Math.trunc(at), ...ids) as { changes?: number | bigint };
    const n = Number(result.changes ?? 0);
    // R13: a count, never which memories.
    if (n > 0) logActivity('memory_archived', { count: n });
    return n;
  }

  restoreMemory(id: string, at: number = Date.now()): boolean {
    this.assertOpen();
    const now = Math.trunc(at);
    const result = this.db
      .prepare(
        `UPDATE memory_items
            SET archived_at = NULL, memory_tier = 'long', tier_since = ?, last_injected_at = ?
          WHERE id = ? AND archived_at IS NOT NULL`,
      )
      .run(now, now, id) as { changes?: number | bigint };
    return Number(result.changes ?? 0) > 0;
  }

  listMemoryToPurge(archivedBefore: number, supersededBefore: number): MemoryItem[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
          WHERE (archived_at IS NOT NULL AND archived_at <= ?)
             OR (superseded_at IS NOT NULL AND superseded_at <= ?)
          ORDER BY created_at ASC`,
      )
      .all(Math.trunc(archivedBefore), Math.trunc(supersededBefore)) as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  deleteMemory(sel: MemoryDeleteSelector): void {
    this.assertOpen();
    // A DELETION IS THE ONE EVENT THE DATABASE CANNOT TESTIFY ABOUT AFTERWARDS.
    // The selector is logged (not the rows): a source-wide rollback can be tens of
    // thousands of rows, and the selector is what actually explains the event.
    logActivity('memory_deleted', { ...sel });
    // The observations go with the items (P3-M8b §5.3). Deleted through the same
    // WHERE clause rather than by collecting ids first, so a rollback of ten
    // thousand poisoned rows stays two statements.
    if ('id' in sel) {
      this.db.prepare('DELETE FROM memory_observations WHERE memory_id = ?').run(sel.id);
      this.db.prepare('DELETE FROM memory_items WHERE id = ?').run(sel.id);
      // v16: the row's verdicts and open questions go with it (R25) — a verdict
      // about a memory that no longer exists can only ever be wrong.
      this.db
        .prepare('DELETE FROM memory_pair_verdicts WHERE a_id = ? OR b_id = ?')
        .run(sel.id, sel.id);
      this.closeQuestionsNaming(sel.id);
      return;
    }
    // Bulk delete-by-source: close the questions first, while the ids are still
    // readable.
    {
      const ids = (
        sel.sessionId !== undefined
          ? this.db
              .prepare('SELECT id FROM memory_items WHERE prov_source = ? AND prov_session_id = ?')
              .all(sel.source, sel.sessionId)
          : this.db.prepare('SELECT id FROM memory_items WHERE prov_source = ?').all(sel.source)
      ) as { id: string }[];
      for (const { id } of ids) {
        this.db.prepare('DELETE FROM memory_pair_verdicts WHERE a_id = ? OR b_id = ?').run(id, id);
        this.closeQuestionsNaming(id);
      }
    }
    // delete-by-source (poisoning rollback): drop every row from one trust tier,
    // optionally narrowed to the session it was learned in.
    const source: TrustTier = sel.source;
    if (sel.sessionId !== undefined) {
      this.db
        .prepare(
          `DELETE FROM memory_observations WHERE memory_id IN
             (SELECT id FROM memory_items WHERE prov_source = ? AND prov_session_id = ?)`,
        )
        .run(source, sel.sessionId);
      this.db
        .prepare(
          'DELETE FROM memory_items WHERE prov_source = ? AND prov_session_id = ?',
        )
        .run(source, sel.sessionId);
    } else {
      this.db
        .prepare(
          `DELETE FROM memory_observations WHERE memory_id IN
             (SELECT id FROM memory_items WHERE prov_source = ?)`,
        )
        .run(source);
      this.db
        .prepare('DELETE FROM memory_items WHERE prov_source = ?')
        .run(source);
    }
  }

  // -- memory review (memory-auto-apply) -----------------------------------

  listPendingReviewMemory(opts?: { sessionId?: string; limit?: number }): MemoryItem[] {
    this.assertOpen();
    const limit =
      typeof opts?.limit === 'number' ? ` LIMIT ${Math.max(0, Math.trunc(opts.limit))}` : '';
    // The session's own rows first (the turn that just ended), then the rest by
    // age — a review that failed elsewhere is retried by whichever turn ends next.
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
          WHERE review_state = 'pending' AND superseded_at IS NULL
          ORDER BY CASE WHEN prov_session_id = ? THEN 0 ELSE 1 END, created_at ASC${limit}`,
      )
      .all(opts?.sessionId ?? '') as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  settleMemoryReview(
    id: string,
    outcome: { status: MemoryStatus; at?: number },
  ): MemoryItem | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as
      | MemoryRow
      | undefined;
    if (!row) return undefined;
    // Contract §4 invariant 1, restated where it can be enforced: a review can
    // never be the path an external row becomes confirmed (spec R40).
    const status: MemoryStatus =
      outcome.status === 'confirmed' && row.prov_source === 'external' ? 'proposed' : outcome.status;
    const at = Math.trunc(outcome.at ?? Date.now());
    this.db
      .prepare(
        `UPDATE memory_items SET status = ?, review_state = NULL, reviewed_at = ?
          WHERE id = ?`,
      )
      .run(status, at, id);
    this.syncMemoryTier(id, at);
    logActivity('memory_reviewed', { id, key: row.key, scope: row.scope, status });
    return this.getMemoryById(id);
  }

  markMemoryReviewed(ids: readonly string[], at: number = Date.now()): void {
    this.assertOpen();
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .prepare(`UPDATE memory_items SET reviewed_at = ? WHERE id IN (${placeholders})`)
      .run(Math.trunc(at), ...ids);
  }

  listMemoryToSummarize(limit: number, minChars: number, minLineBreaks: number): MemoryItem[] {
    this.assertOpen();
    const n = Math.max(0, Math.trunc(limit));
    if (n === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
          WHERE review_state IS NULL AND summary IS NULL AND prov_source != 'external'
            AND archived_at IS NULL
            AND (length(value) > ? OR length(value) - length(replace(value, char(10), '')) >= ?)
          ORDER BY superseded_at IS NOT NULL, status != 'proposed', updated_at DESC LIMIT ${n}`,
      )
      .all(Math.trunc(minChars), Math.trunc(minLineBreaks)) as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  setMemorySummary(id: string, summary: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE memory_items SET summary = ? WHERE id = ?').run(summary, id);
  }

  listUnreviewedMemory(limit: number): MemoryItem[] {
    this.assertOpen();
    const n = Math.max(0, Math.trunc(limit));
    if (n === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_items
          WHERE status = 'confirmed' AND reviewed_at IS NULL AND review_state IS NULL
            AND superseded_at IS NULL AND archived_at IS NULL AND key NOT GLOB 'style/*'
          ORDER BY created_at ASC LIMIT ${n}`,
      )
      .all() as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  reviseMemoryValue(
    id: string,
    value: string,
    provenance: MemoryProvenance,
    at: number = Date.now(),
  ): MemoryItem | undefined {
    this.assertOpen();
    const existing = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as
      | MemoryRow
      | undefined;
    if (!existing) return undefined;
    const now = Math.trunc(at);
    const changed = !sameMemoryValue(existing.value, value);
    if (changed) this.db.prepare('UPDATE memory_items SET summary = NULL WHERE id = ?').run(id);
    this.db
      .prepare(
        `UPDATE memory_items SET
           value = ?, prov_source = ?, prov_session_id = ?, prov_basis = ?,
           prov_created_from = ?, prov_evidence_quote = ?, prov_basis_kind = ?,
           updated_at = ?, reviewed_at = ?
         WHERE id = ?`,
      )
      .run(
        value,
        provenance.source,
        provenance.sessionId ?? null,
        provenance.basis ?? null,
        provenance.createdFrom ?? null,
        provenance.evidenceQuote ?? null,
        provenance.basisKind ?? null,
        now,
        now,
        id,
      );
    // The putMemory rule: a new claim needs new evidence.
    if (changed) {
      this.db.prepare('DELETE FROM memory_observations WHERE memory_id = ?').run(id);
      this.db.prepare('UPDATE memory_items SET injection_log = NULL WHERE id = ?').run(id);
    }
    logActivity('memory_updated', {
      id,
      key: existing.key,
      previousValue: existing.value,
      value,
      changed,
      via: 'review',
    });
    return this.getMemoryById(id);
  }

  patchMemoryProvenance(id: string, patch: Partial<MemoryProvenance>): MemoryItem | undefined {
    this.assertOpen();
    const current = this.getMemoryById(id);
    if (!current) return undefined;
    const next: MemoryProvenance = { ...current.provenance, ...patch };
    this.db
      .prepare(
        `UPDATE memory_items SET
           prov_source = ?, prov_session_id = ?, prov_basis = ?, prov_created_from = ?,
           prov_evidence_quote = ?, prov_basis_kind = ?
         WHERE id = ?`,
      )
      .run(
        next.source,
        next.sessionId ?? null,
        next.basis ?? null,
        next.createdFrom ?? null,
        next.evidenceQuote ?? null,
        next.basisKind ?? null,
        id,
      );
    return this.getMemoryById(id);
  }

  absorbMemoryEvidence(fromId: string, intoId: string): void {
    this.assertOpen();
    if (!fromId || !intoId || fromId === intoId) return;
    // Every session that agreed with the retired twin agrees with the survivor
    // too — they said the same thing. One vote per session still holds (the PK).
    this.db
      .prepare(
        `INSERT INTO memory_observations (memory_id, session_id, observed_at, created_from, stated)
           SELECT ?, session_id, observed_at, created_from, stated
             FROM memory_observations WHERE memory_id = ?
         ON CONFLICT(memory_id, session_id) DO UPDATE SET stated = MAX(stated, excluded.stated)`,
      )
      .run(intoId, fromId);
    this.db
      .prepare(
        `UPDATE memory_items SET strength = MAX(COALESCE(strength, 1),
           COALESCE((SELECT strength FROM memory_items WHERE id = ?), 1))
          WHERE id = ?`,
      )
      .run(fromId, intoId);
  }

  queueProposedForReview(opts: { source: TrustTier; since: number }): number {
    this.assertOpen();
    const result = this.db
      .prepare(
        `UPDATE memory_items SET review_state = 'pending'
          WHERE status = 'proposed' AND prov_source = ? AND created_at >= ?
            AND superseded_at IS NULL AND review_state IS NULL`,
      )
      .run(opts.source, Math.trunc(opts.since)) as { changes?: number | bigint };
    return Number(result.changes ?? 0);
  }

  getMemoryPairVerdict(aId: string, bId: string): MemoryPairVerdict | undefined {
    this.assertOpen();
    const [first, second, swapped] = orderPair(aId, bId);
    const row = this.db
      .prepare('SELECT * FROM memory_pair_verdicts WHERE a_id = ? AND b_id = ?')
      .get(first, second) as PairVerdictRow | undefined;
    if (!row) return undefined;
    // Handed back in the CALLER's order, so `aUpdatedAt` always belongs to `aId`.
    return swapped
      ? {
          aId,
          bId,
          aUpdatedAt: Number(row.b_updated_at),
          bUpdatedAt: Number(row.a_updated_at),
          relation: row.relation as MemoryPairRelation,
          judgedAt: Number(row.judged_at),
        }
      : {
          aId,
          bId,
          aUpdatedAt: Number(row.a_updated_at),
          bUpdatedAt: Number(row.b_updated_at),
          relation: row.relation as MemoryPairRelation,
          judgedAt: Number(row.judged_at),
        };
  }

  putMemoryPairVerdict(verdict: MemoryPairVerdict): void {
    this.assertOpen();
    if (!verdict.aId || !verdict.bId || verdict.aId === verdict.bId) return;
    const [first, second, swapped] = orderPair(verdict.aId, verdict.bId);
    this.db
      .prepare(
        `INSERT INTO memory_pair_verdicts (a_id, b_id, a_updated_at, b_updated_at, relation, judged_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(a_id, b_id) DO UPDATE SET
           a_updated_at = excluded.a_updated_at, b_updated_at = excluded.b_updated_at,
           relation = excluded.relation, judged_at = excluded.judged_at`,
      )
      .run(
        first,
        second,
        Math.trunc(swapped ? verdict.bUpdatedAt : verdict.aUpdatedAt),
        Math.trunc(swapped ? verdict.aUpdatedAt : verdict.bUpdatedAt),
        verdict.relation,
        Math.trunc(verdict.judgedAt),
      );
  }

  putMemoryQuestion(input: MemoryQuestionInput): MemoryQuestion {
    this.assertOpen();
    // ONE OPEN QUESTION PER PAIR (R25), in either order; for an `overwrite`, one
    // per (memory, key) — re-trying the same refused write must not stack copies.
    const open = this.listMemoryQuestions({ status: 'open' }).find((q) => {
      if (q.kind !== input.kind) return false;
      if (input.kind === 'conflict') {
        return (
          (q.aId === input.aId && q.bId === input.bId) ||
          (q.aId === input.bId && q.bId === input.aId)
        );
      }
      return q.aId === input.aId;
    });
    if (open) return open;
    const id = mintMemoryId();
    const createdAt = Math.trunc(input.createdAt ?? Date.now());
    this.db
      .prepare(
        `INSERT INTO memory_questions
           (id, kind, a_id, b_id, candidate_json, created_at, status, shown_count)
         VALUES (?, ?, ?, ?, ?, ?, 'open', 0)`,
      )
      .run(
        id,
        input.kind,
        input.aId,
        input.bId ?? null,
        input.candidate ? JSON.stringify(input.candidate) : null,
        createdAt,
      );
    logActivity('memory_question', { id, kind: input.kind });
    return this.getMemoryQuestion(id)!;
  }

  getMemoryQuestion(id: string): MemoryQuestion | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM memory_questions WHERE id = ?').get(id) as
      | QuestionRow
      | undefined;
    return row ? toMemoryQuestion(row) : undefined;
  }

  listMemoryQuestions(opts?: { status?: MemoryQuestionStatus }): MemoryQuestion[] {
    this.assertOpen();
    const rows = (
      opts?.status
        ? this.db
            .prepare('SELECT * FROM memory_questions WHERE status = ? ORDER BY created_at ASC, id ASC')
            .all(opts.status)
        : this.db.prepare('SELECT * FROM memory_questions ORDER BY created_at ASC, id ASC').all()
    ) as QuestionRow[];
    return rows.map(toMemoryQuestion);
  }

  updateMemoryQuestion(
    id: string,
    patch: Partial<Pick<MemoryQuestion, 'status' | 'answer' | 'answeredAt' | 'shownCount' | 'snoozedUntil'>>,
  ): MemoryQuestion | undefined {
    this.assertOpen();
    const current = this.getMemoryQuestion(id);
    if (!current) return undefined;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE memory_questions SET status = ?, answer = ?, answered_at = ?,
           shown_count = ?, snoozed_until = ?
          WHERE id = ?`,
      )
      .run(
        next.status,
        next.answer ?? null,
        next.answeredAt ?? null,
        Math.max(0, Math.trunc(next.shownCount ?? 0)),
        next.snoozedUntil ?? null,
        id,
      );
    return this.getMemoryQuestion(id);
  }

  // -- memory pages, journal, revisions (memory-pages, schema v19) ---------

  listMemoryPages(opts?: { scope?: MemoryScope; scopeKey?: string; category?: string; archived?: boolean }): MemoryPage[] {
    this.assertOpen();
    const clauses: string[] = [opts?.archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'];
    const params: (string | number)[] = [];
    if (opts?.scope) {
      clauses.push('scope = ?');
      params.push(opts.scope);
    }
    if (opts?.scopeKey !== undefined) {
      clauses.push('scope_key = ?');
      params.push(opts.scopeKey);
    }
    if (opts?.category) {
      clauses.push('category = ?');
      params.push(opts.category);
    }
    const rows = this.db
      .prepare(`SELECT * FROM memory_pages WHERE ${clauses.join(' AND ')} ORDER BY category, title COLLATE NOCASE, id`)
      .all(...params) as PageRow[];
    return rows.map(toMemoryPage);
  }

  getMemoryPage(id: string): MemoryPage | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM memory_pages WHERE id = ?').get(id) as PageRow | undefined;
    return row ? toMemoryPage(row) : undefined;
  }

  putMemoryPage(input: MemoryPageInput): MemoryPage {
    this.assertOpen();
    validatePageInput(input);
    const at = Math.trunc(input.at ?? Date.now());
    const clash = this.db
      .prepare(
        `SELECT id FROM memory_pages WHERE category = ? AND scope = ? AND scope_key = ? AND slug = ?
           AND archived_at IS NULL AND id != ?`,
      )
      .get(input.category, input.scope, input.scopeKey, input.slug, input.id ?? '') as { id: string } | undefined;
    if (clash) throw new Error(`memory page slug '${input.slug}' is already used in ${input.category}`);
    const existing = input.id ? this.getMemoryPage(input.id) : undefined;
    if (input.id && !existing) throw new Error(`no memory page ${input.id}`);
    const id = existing?.id ?? mintMemoryId();
    const origin: MemoryPageOrigin = input.origin ?? existing?.origin ?? 'naby';
    const userCreated = input.userCreated ?? existing?.userCreated ?? false;
    if (existing) {
      this.db
        .prepare(
          `UPDATE memory_pages SET category = ?, slug = ?, title = ?, aliases_json = ?, scope = ?, scope_key = ?,
             description = ?, user_note = ?, origin = ?, imported_body = ?, import_ref = ?, import_sha256 = ?,
             imported_at = ?, user_created = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.category,
          input.slug,
          input.title,
          JSON.stringify(input.aliases ?? existing.aliases),
          input.scope,
          input.scopeKey,
          pick(input, 'description', existing.description),
          pick(input, 'userNote', existing.userNote),
          origin,
          pick(input, 'importedBody', existing.importedBody),
          pick(input, 'importRef', existing.importRef),
          pick(input, 'importSha256', existing.importSha256),
          pick(input, 'importedAt', existing.importedAt),
          userCreated ? 1 : 0,
          at,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO memory_pages (id, category, slug, title, aliases_json, scope, scope_key, description,
             user_note, origin, imported_body, import_ref, import_sha256, imported_at, user_created, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.category,
          input.slug,
          input.title,
          JSON.stringify(input.aliases ?? []),
          input.scope,
          input.scopeKey,
          input.description ?? null,
          input.userNote ?? null,
          origin,
          input.importedBody ?? null,
          input.importRef ?? null,
          input.importSha256 ?? null,
          input.importedAt ?? null,
          userCreated ? 1 : 0,
          at,
          at,
        );
    }
    return this.getMemoryPage(id)!;
  }

  setMemoryPageArchived(id: string, archivedAt: number | undefined): MemoryPage | undefined {
    this.assertOpen();
    if (!this.getMemoryPage(id)) return undefined;
    this.db.prepare('UPDATE memory_pages SET archived_at = ?, updated_at = ? WHERE id = ?').run(
      archivedAt ?? null,
      Math.trunc(archivedAt ?? Date.now()),
      id,
    );
    if (archivedAt !== undefined) this.db.prepare('UPDATE memory_page_members SET page_id = NULL WHERE page_id = ?').run(id);
    return this.getMemoryPage(id);
  }

  deleteMemoryPage(id: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE memory_page_members SET page_id = NULL WHERE page_id = ?').run(id);
    this.db.prepare('DELETE FROM memory_pages WHERE id = ?').run(id);
  }

  setMemoryPageOf(memoryIds: readonly string[], pageId: string | undefined): void {
    this.assertOpen();
    const upsert = this.db.prepare(
      `INSERT INTO memory_page_members (memory_id, page_id, brief) VALUES (?, ?, 'auto')
       ON CONFLICT(memory_id) DO UPDATE SET page_id = excluded.page_id`,
    );
    for (const id of memoryIds) upsert.run(id, pageId ?? null);
  }

  setMemoryBrief(memoryId: string, mode: MemoryBriefMode): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO memory_page_members (memory_id, page_id, brief) VALUES (?, NULL, ?)
         ON CONFLICT(memory_id) DO UPDATE SET brief = excluded.brief`,
      )
      .run(memoryId, mode);
  }

  listMemoryMemberships(memoryIds?: readonly string[]): MemoryPageMembership[] {
    this.assertOpen();
    const rows = (
      memoryIds
        ? memoryIds.length === 0
          ? []
          : this.db
              .prepare(
                `SELECT * FROM memory_page_members WHERE memory_id IN (${memoryIds.map(() => '?').join(',')})`,
              )
              .all(...memoryIds)
        : this.db.prepare('SELECT * FROM memory_page_members').all()
    ) as { memory_id: string; page_id: string | null; brief: string }[];
    return rows.map((r) => ({
      memoryId: r.memory_id,
      ...(r.page_id ? { pageId: r.page_id } : {}),
      brief: r.brief === 'on' || r.brief === 'off' ? r.brief : 'auto',
    }));
  }

  appendMemoryJournal(entry: MemoryJournalInput): MemoryJournalEntry {
    this.assertOpen();
    const id = mintMemoryId();
    this.db
      .prepare(
        `INSERT INTO memory_journal (id, day, at, session_id, scope, scope_key, title, body, page_ids_json,
           memory_ids_json, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.day,
        Math.trunc(entry.at),
        entry.sessionId ?? null,
        entry.scope,
        entry.scopeKey,
        entry.title,
        entry.body,
        JSON.stringify(entry.pageIds),
        JSON.stringify(entry.memoryIds),
        entry.origin ?? 'naby',
      );
    return this.listMemoryJournal().find((e) => e.id === id)!;
  }

  listMemoryJournal(opts?: { day?: string; pageId?: string; since?: number; limit?: number }): MemoryJournalEntry[] {
    this.assertOpen();
    const clauses: string[] = ['1 = 1'];
    const params: (string | number)[] = [];
    if (opts?.day) {
      clauses.push('day = ?');
      params.push(opts.day);
    }
    if (opts?.since !== undefined) {
      clauses.push('at >= ?');
      params.push(opts.since);
    }
    const rows = this.db
      .prepare(`SELECT * FROM memory_journal WHERE ${clauses.join(' AND ')} ORDER BY at DESC, id DESC`)
      .all(...params) as JournalRow[];
    let out = rows.map(toJournalEntry);
    if (opts?.pageId) out = out.filter((e) => e.pageIds.includes(opts.pageId!));
    return opts?.limit !== undefined ? out.slice(0, opts.limit) : out;
  }

  deleteMemoryJournal(id: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM memory_journal WHERE id = ?').run(id);
  }

  appendMemoryRevision(rev: MemoryRevisionInput): MemoryRevision {
    this.assertOpen();
    const id = mintMemoryId();
    const at = Math.trunc(rev.at ?? Date.now());
    this.db
      .prepare(
        `INSERT INTO memory_revisions (id, at, target_kind, target_id, op, actor, reason, session_id, group_id,
           before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        at,
        rev.targetKind,
        rev.targetId,
        rev.op,
        rev.actor,
        rev.reason ?? null,
        rev.sessionId ?? null,
        rev.groupId ?? null,
        rev.before ? JSON.stringify(rev.before) : null,
        rev.after ? JSON.stringify(rev.after) : null,
      );
    return this.getMemoryRevision(id)!;
  }

  listMemoryRevisions(opts?: {
    targetKind?: MemoryRevisionTarget;
    targetIds?: readonly string[];
    groupId?: string;
    since?: number;
    limit?: number;
  }): MemoryRevision[] {
    this.assertOpen();
    const clauses: string[] = ['1 = 1'];
    const params: (string | number)[] = [];
    if (opts?.targetKind) {
      clauses.push('target_kind = ?');
      params.push(opts.targetKind);
    }
    if (opts?.targetIds) {
      if (opts.targetIds.length === 0) return [];
      clauses.push(`target_id IN (${opts.targetIds.map(() => '?').join(',')})`);
      params.push(...opts.targetIds);
    }
    if (opts?.groupId) {
      clauses.push('group_id = ?');
      params.push(opts.groupId);
    }
    if (opts?.since !== undefined) {
      clauses.push('at >= ?');
      params.push(opts.since);
    }
    const limit = opts?.limit !== undefined ? ` LIMIT ${Math.max(0, Math.trunc(opts.limit))}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM memory_revisions WHERE ${clauses.join(' AND ')} ORDER BY at DESC, rowid DESC${limit}`)
      .all(...params) as RevisionRow[];
    return rows.map(toMemoryRevision);
  }

  getMemoryRevision(id: string): MemoryRevision | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM memory_revisions WHERE id = ?').get(id) as RevisionRow | undefined;
    return row ? toMemoryRevision(row) : undefined;
  }

  clearMemoryRevisionValues(targetKind: MemoryRevisionTarget, targetId: string): void {
    this.assertOpen();
    this.db
      .prepare('UPDATE memory_revisions SET before_json = NULL, after_json = NULL WHERE target_kind = ? AND target_id = ?')
      .run(targetKind, targetId);
  }

  pruneMemoryRevisions(before: number): number {
    this.assertOpen();
    const r = this.db.prepare('DELETE FROM memory_revisions WHERE at < ?').run(Math.trunc(before));
    return Number(r.changes ?? 0);
  }

  putMemoryEmbedding(e: Omit<MemoryEmbedding, 'updatedAt'> & { updatedAt?: number }): void {
    this.assertOpen();
    const bytes = new Uint8Array(e.vector.buffer, e.vector.byteOffset, e.vector.byteLength);
    this.db
      .prepare(
        `INSERT INTO memory_embeddings (target_kind, target_id, model_id, content_hash, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id, model_id) DO UPDATE SET
           content_hash = excluded.content_hash, vector = excluded.vector, updated_at = excluded.updated_at`,
      )
      .run(e.targetKind, e.targetId, e.modelId, e.contentHash, bytes, Math.trunc(e.updatedAt ?? Date.now()));
  }

  listMemoryEmbeddings(opts: { modelId: string; targetKind?: MemoryEmbedding['targetKind'] }): MemoryEmbedding[] {
    this.assertOpen();
    const rows = (
      opts.targetKind
        ? this.db.prepare('SELECT * FROM memory_embeddings WHERE model_id = ? AND target_kind = ?').all(opts.modelId, opts.targetKind)
        : this.db.prepare('SELECT * FROM memory_embeddings WHERE model_id = ?').all(opts.modelId)
    ) as { target_kind: string; target_id: string; model_id: string; content_hash: string; vector: Uint8Array; updated_at: number }[];
    return rows.map((r) => {
      const buf = r.vector;
      const copy = new Uint8Array(buf.byteLength);
      copy.set(buf);
      return {
        targetKind: r.target_kind as MemoryEmbedding['targetKind'],
        targetId: r.target_id,
        modelId: r.model_id,
        contentHash: r.content_hash,
        vector: new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4)),
        updatedAt: Number(r.updated_at),
      };
    });
  }

  deleteMemoryEmbeddings(sel: { modelId?: string; exceptModelId?: string; targetKind?: MemoryEmbedding['targetKind']; targetIds?: readonly string[] }): number {
    this.assertOpen();
    const clauses: string[] = ['1 = 1'];
    const params: string[] = [];
    if (sel.modelId) {
      clauses.push('model_id = ?');
      params.push(sel.modelId);
    }
    if (sel.exceptModelId) {
      clauses.push('model_id != ?');
      params.push(sel.exceptModelId);
    }
    if (sel.targetKind) {
      clauses.push('target_kind = ?');
      params.push(sel.targetKind);
    }
    if (sel.targetIds) {
      if (sel.targetIds.length === 0) return 0;
      clauses.push(`target_id IN (${sel.targetIds.map(() => '?').join(',')})`);
      params.push(...sel.targetIds);
    }
    const r = this.db.prepare(`DELETE FROM memory_embeddings WHERE ${clauses.join(' AND ')}`).run(...params);
    return Number(r.changes ?? 0);
  }

  runAsMemoryActor<T>(ctx: MemoryActorContext, fn: () => T): T {
    this.actorStack.push(ctx);
    try {
      return fn();
    } finally {
      this.actorStack.pop();
    }
  }

  currentMemoryActor(): MemoryActorContext {
    return this.actorStack[this.actorStack.length - 1] ?? { actor: 'system' };
  }

  // -- golden set (Phase 1.5 P15-04) ---------------------------------------

  addGoldenItem(item: GoldenItemInput): GoldenItem {
    this.assertOpen();
    const now = Date.now();
    const id = mintGoldenId();
    const consent: GoldenConsent = item.consent ?? 'pending';
    // excluded_from_learning is ALWAYS 1 — the invariant. The caller cannot set
    // it (GoldenItemInput has no such field); it is stamped here and read back
    // as the literal `true`. last_scored_at is NULL (Phase 2b reserves it).
    this.db
      .prepare(
        `INSERT INTO golden_items
           (id, scope_key, task_type, input, expected,
            excluded_from_learning, consent, created_at, last_scored_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
      )
      .run(id, item.scopeKey, item.taskType, item.input, item.expected, consent, now);
    return {
      id,
      scopeKey: item.scopeKey,
      taskType: item.taskType,
      input: item.input,
      expected: item.expected,
      excludedFromLearning: true,
      consent,
      createdAt: now,
      lastScoredAt: null,
    };
  }

  listGoldenSet(scopeKey: string, opts?: { consent?: GoldenConsent }): GoldenItem[] {
    this.assertOpen();
    const rows = (
      opts?.consent
        ? this.db
            .prepare(
              'SELECT * FROM golden_items WHERE scope_key = ? AND consent = ? ORDER BY created_at ASC',
            )
            .all(scopeKey, opts.consent)
        : this.db
            .prepare(
              'SELECT * FROM golden_items WHERE scope_key = ? ORDER BY created_at ASC',
            )
            .all(scopeKey)
    ) as GoldenRow[];
    return rows.map(toGoldenItem);
  }

  getGoldenItem(id: string): GoldenItem | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM golden_items WHERE id = ?')
      .get(id) as GoldenRow | undefined;
    return row ? toGoldenItem(row) : undefined;
  }

  setGoldenConsent(id: string, consent: GoldenConsent): void {
    this.assertOpen();
    // No-op if absent (UPDATE simply matches no row).
    this.db
      .prepare('UPDATE golden_items SET consent = ? WHERE id = ?')
      .run(consent, id);
  }

  removeGoldenItem(id: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM golden_items WHERE id = ?').run(id);
  }

  // -- owned harness (Phase 1.6 HP-01) -------------------------------------

  /** Find one harness row by its upsert identity (scope, scopeKey, kind, name). */
  private findHarnessRow(
    scope: HarnessScope,
    scopeKey: string,
    kind: HarnessKind,
    name: string,
  ): HarnessItem | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM harness_items WHERE scope = ? AND scope_key = ? AND kind = ? AND name = ?',
      )
      .get(scope, scopeKey, kind, name) as HarnessRow | undefined;
    return row ? toHarnessItem(row) : undefined;
  }

  /** The shared upsert by (scope, scopeKey, kind, name). Preserves id/createdAt
   * on update and bumps updatedAt. Does NOT gate — callers that must gate
   * (putHarnessItem) decide first and pass the resolved status. */
  private writeHarnessRow(fields: {
    scope: HarnessScope;
    scopeKey: string;
    kind: HarnessKind;
    name: string;
    description?: string;
    status: HarnessStatus;
    provenance: HarnessProvenance;
    command?: HarnessItem['command'];
    skill?: HarnessItem['skill'];
    subagent?: HarnessItem['subagent'];
  }): HarnessItem {
    const now = Date.now();
    const existing = this.db
      .prepare(
        'SELECT * FROM harness_items WHERE scope = ? AND scope_key = ? AND kind = ? AND name = ?',
      )
      .get(fields.scope, fields.scopeKey, fields.kind, fields.name) as
      | HarnessRow
      | undefined;

    const id = existing ? existing.id : mintHarnessId();
    const createdAt = existing ? Number(existing.created_at) : now;
    const prov = fields.provenance;
    const payloadJson = JSON.stringify(harnessPayloadOf(fields));

    if (existing) {
      this.db
        .prepare(
          `UPDATE harness_items SET
             description = ?, status = ?, prov_source = ?, prov_origin = ?,
             prov_format = ?, prov_imported_at = ?, payload = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          fields.description ?? null,
          fields.status,
          prov.source,
          prov.origin ?? null,
          prov.format ?? null,
          prov.importedAt ?? null,
          payloadJson,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO harness_items
             (id, scope, scope_key, kind, name, description, status,
              prov_source, prov_origin, prov_format, prov_imported_at,
              payload, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          fields.scope,
          fields.scopeKey,
          fields.kind,
          fields.name,
          fields.description ?? null,
          fields.status,
          prov.source,
          prov.origin ?? null,
          prov.format ?? null,
          prov.importedAt ?? null,
          payloadJson,
          createdAt,
          now,
        );
    }

    const stored = this.db
      .prepare('SELECT * FROM harness_items WHERE id = ?')
      .get(id) as HarnessRow;
    return toHarnessItem(stored);
  }

  putHarnessItem(req: HarnessImportRequest): HarnessItem {
    this.assertOpen();
    const existing = this.findHarnessRow(
      req.item.scope,
      req.item.scopeKey,
      req.item.kind,
      req.item.name,
    );
    const decision = decideHarnessImport(req, existing);
    if (decision.behavior === 'deny') {
      // A deny THROWS: an import that violates the trust ordering must be loud,
      // never a silent no-op (the harness twin of memory-poisoning defense).
      logActivity('harness_change', {
        action: 'import',
        decision: 'deny',
        reason: decision.reason,
        kind: req.item.kind,
        name: req.item.name,
        scope: req.item.scope,
        scopeKey: req.item.scopeKey,
      });
      throw new Error(`harness import denied: ${decision.reason}`);
    }
    // WHAT ARRIVED IN THE HARNESS AND IN WHAT STATE. A skill the agent installed
    // during a turn is a capability change, and "when did this thing appear" is
    // the first question about behaviour that changed without a release.
    logActivity('harness_change', {
      action: 'import',
      decision: decision.behavior,
      status: decision.status,
      kind: req.item.kind,
      name: req.item.name,
      scope: req.item.scope,
      scopeKey: req.item.scopeKey,
      origin: req.item.provenance.origin,
      source: req.item.provenance.source,
      replacing: existing?.id,
    });
    // 'allow' carries the (possibly downgraded) status; 'hold' pins 'disabled'.
    return this.writeHarnessRow({
      scope: req.item.scope,
      scopeKey: req.item.scopeKey,
      kind: req.item.kind,
      name: req.item.name,
      ...(req.item.description !== undefined ? { description: req.item.description } : {}),
      status: decision.status,
      // A refresh keeps the user's `supersededBy` decision (harness-gate.ts).
      provenance: provenanceForWrite(req, existing),
      ...(req.item.command !== undefined ? { command: req.item.command } : {}),
      ...(req.item.skill !== undefined ? { skill: req.item.skill } : {}),
      ...(req.item.subagent !== undefined ? { subagent: req.item.subagent } : {}),
    });
  }

  listHarness(
    scope: HarnessScope,
    scopeKey: string,
    opts?: { kind?: HarnessKind; status?: HarnessStatus },
  ): HarnessItem[] {
    this.assertOpen();
    const clauses = ['scope = ?', 'scope_key = ?'];
    const params: unknown[] = [scope, scopeKey];
    if (opts?.kind) {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts?.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM harness_items WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC`,
      )
      .all(...(params as [])) as HarnessRow[];
    return rows.map(toHarnessItem);
  }

  getHarnessItem(id: string): HarnessItem | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM harness_items WHERE id = ?')
      .get(id) as HarnessRow | undefined;
    return row ? toHarnessItem(row) : undefined;
  }

  setHarnessEnabled(id: string, enabled: boolean): void {
    this.assertOpen();
    // The ONLY path an imported (external) item becomes enabled (§4 invariant 1).
    // No-op if absent. An explicit toggle also LEAVES the 'removed' tombstone —
    // that is the restore action (store.ts setHarnessEnabled).
    this.db
      .prepare('UPDATE harness_items SET status = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 'enabled' : 'disabled', Date.now(), id);
    logActivity('harness_change', {
      action: enabled ? 'enable' : 'disable',
      id,
      name: this.getHarnessItem(id)?.name,
    });
  }

  setHarnessStatus(id: string, status: HarnessStatus): void {
    this.assertOpen();
    // The tombstone path. `status` is a TEXT column with no CHECK constraint, so
    // 'removed' needs no migration — an older build reading such a row simply
    // sees a status it never treats as enabled, which is the safe direction.
    this.db
      .prepare('UPDATE harness_items SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
    logActivity('harness_change', { action: 'status', id, status });
  }

  removeHarness(sel: HarnessRemoveSelector): void {
    this.assertOpen();
    logActivity('harness_change', { action: 'remove', ...sel });
    if ('id' in sel) {
      this.db.prepare('DELETE FROM harness_items WHERE id = ?').run(sel.id);
      return;
    }
    // delete-by-origin: roll back a whole imported set.
    this.db.prepare('DELETE FROM harness_items WHERE prov_origin = ?').run(sel.origin);
  }

  exportHarnessSet(
    scope: HarnessScope,
    scopeKey: string,
    opts?: { name: string; version: string; ids?: string[] },
  ): HarnessSet {
    this.assertOpen();
    // Export only ENABLED items (contract §5/§6), optionally a subset by id.
    let items = this.listHarness(scope, scopeKey, { status: 'enabled' });
    if (opts?.ids) {
      const wanted = new Set(opts.ids);
      items = items.filter((it) => wanted.has(it.id));
    }
    return buildHarnessSet(items, opts);
  }

  importHarnessSet(
    set: HarnessSet,
    into: { scope: HarnessScope; scopeKey: string },
    opts?: { ids?: string[] },
  ): HarnessItem[] {
    this.assertOpen();
    return mergeHarnessSet(set, into, opts, {
      find: (s, k, kind, name) => this.findHarnessRow(s, k, kind, name),
      put: (req) => this.putHarnessItem(req),
    });
  }

  // -- usage (F1-07) -------------------------------------------------------

  appendUsage(sessionId: string, record: UsageRecord): void {
    this.assertOpen();
    if (!this.getSession(sessionId)) this.touchSession(sessionId);
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), -1) AS m FROM usage WHERE session_id = ?')
      .get(sessionId) as { m: number } | undefined;
    const seq = Number(row?.m ?? -1) + 1;
    this.db
      .prepare(
        `INSERT INTO usage (
           session_id, seq, at, engine, provider_id, model,
           input_tokens, output_tokens, cached_input_tokens,
           cost_basis, reported_cost_usd
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        seq,
        record.at,
        record.engine,
        record.providerId,
        record.model,
        record.inputTokens,
        record.outputTokens,
        record.cachedInputTokens,
        record.costBasis,
        record.reportedCostUsd ?? null,
      );
  }

  listUsage(sessionId: string): UsageRecord[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM usage WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId) as {
      at: number;
      engine: string;
      provider_id: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      cost_basis: string;
      reported_cost_usd: number | null;
    }[];
    return rows.map((r) => {
      const record: UsageRecord = {
        at: Number(r.at),
        engine: r.engine,
        providerId: r.provider_id,
        model: r.model,
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        cachedInputTokens: Number(r.cached_input_tokens),
        costBasis: r.cost_basis === 'subscription' ? 'subscription' : 'metered',
      };
      if (r.reported_cost_usd !== null && r.reported_cost_usd !== undefined) {
        record.reportedCostUsd = Number(r.reported_cost_usd);
      }
      return record;
    });
  }

  // -- app settings (F1-08) ------------------------------------------------

  getSetting(key: string): string | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.assertOpen();
    // An unchanged value is not a change: no write, no log line. The UI re-saves
    // some keys with the same value hundreds of times a day (the sidebar order,
    // the usage cache), and every write also wakes the database-change watchers.
    const current = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (current?.value === value) return;
    // A settings row is a CONFIGURATION CHANGE — the answer to "it worked
    // yesterday" often enough to be worth a line each.
    //
    // THE VALUE IS PASSED THROUGH THE MASKER BY KEY NAME (`value` under a key
    // like `telegram.botToken`). The masker keys on the FIELD name, and the field
    // here is always literally `value`, so the setting's own key is what has to be
    // consulted: this is the one call site that has to do the masking itself.
    logActivity('setting_change', {
      key,
      value: SECRET_SETTING_KEY_RE.test(key) ? '[redacted]' : value,
    });
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  listSettings(): Record<string, string> {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT key, value FROM settings ORDER BY key ASC')
      .all() as { key: string; value: string }[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  // -- tool-execution policy (Phase 2, M1) ---------------------------------

  listPolicyRules(scope: HarnessScope, scopeKey: string): PolicyRule[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM policy_rules WHERE scope = ? AND scope_key = ? ORDER BY created_at ASC`,
      )
      .all(scope, scopeKey) as PolicyRow[];
    return rows.map(toPolicyRule);
  }

  putPolicyRule(rule: PolicyRuleInput): PolicyRule {
    this.assertOpen();
    const now = Date.now();
    const existing = this.db
      .prepare(
        `SELECT * FROM policy_rules WHERE scope = ? AND scope_key = ? AND tool_pattern = ?`,
      )
      .get(rule.scope, rule.scopeKey, rule.toolPattern) as PolicyRow | undefined;
    const id = existing ? existing.id : mintPolicyId();
    this.db
      .prepare(
        `INSERT INTO policy_rules (id, scope, scope_key, tool_pattern, effect, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope, scope_key, tool_pattern)
         DO UPDATE SET effect = excluded.effect, updated_at = excluded.updated_at`,
      )
      .run(
        id,
        rule.scope,
        rule.scopeKey,
        rule.toolPattern,
        rule.effect,
        existing ? Number(existing.created_at) : now,
        now,
      );
    const row = this.db
      .prepare(`SELECT * FROM policy_rules WHERE id = ?`)
      .get(id) as PolicyRow;
    return toPolicyRule(row);
  }

  removePolicyRule(id: string): void {
    this.assertOpen();
    this.db.prepare(`DELETE FROM policy_rules WHERE id = ?`).run(id);
  }

  // -- naby agents (Phase 3, P3-M1) ----------------------------------------

  listAgents(): Agent[] {
    this.assertOpen();
    // Built-in persona first, then custom agents, then participants (multi-
    // agent-chat §8.1), oldest first within a kind. An unknown kind (a newer
    // build's row) sorts last rather than disappearing.
    const rows = this.db
      .prepare(
        `SELECT * FROM agents
         ORDER BY CASE kind WHEN 'persona' THEN 0 WHEN 'custom' THEN 1 WHEN 'participant' THEN 2 ELSE 3 END ASC,
                  created_at ASC`,
      )
      .all() as AgentRow[];
    return rows.map(toAgent);
  }

  getAgent(id: string): Agent | undefined {
    this.assertOpen();
    const row = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as
      | AgentRow
      | undefined;
    return row ? toAgent(row) : undefined;
  }

  getAgentByName(name: string): Agent | undefined {
    this.assertOpen();
    const row = this.db.prepare(`SELECT * FROM agents WHERE name = ?`).get(name) as
      | AgentRow
      | undefined;
    return row ? toAgent(row) : undefined;
  }

  putAgent(input: AgentInput): Agent {
    return this.writeAgent(input, { allowPersona: false });
  }

  restoreBuiltinPersona(input: AgentInput): Agent {
    if (input.kind !== 'persona') {
      throw new Error('restoreBuiltinPersona only writes a kind=persona row');
    }
    return this.writeAgent(input, { allowPersona: true });
  }

  /** The single agent write. `allowPersona` is the ONE door to a kind='persona'
   *  row, and only `restoreBuiltinPersona` opens it — see the Store interface for
   *  why the built-in persona is not editable. */
  private writeAgent(input: AgentInput, opts: { allowPersona: boolean }): Agent {
    this.assertOpen();
    const now = Date.now();
    const existing = input.id
      ? (this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(input.id) as
          | AgentRow
          | undefined)
      : undefined;
    if (!opts.allowPersona) {
      // Two ways to touch the built-in, both refused: editing the row that IS the
      // persona, and minting a second one. Checked on the STORED kind, not on the
      // id, so a renamed or hand-migrated persona is still protected.
      if (existing?.kind === 'persona') {
        throw new Error('the built-in persona is read-only and cannot be edited');
      }
      if (input.kind === 'persona') {
        throw new Error('the built-in persona is the only kind=persona agent and it is created by naby');
      }
    }
    // Names are the @-routing handle and must be unique. Reject a name already
    // held by a DIFFERENT agent (same-row rename is fine).
    const nameHolder = this.db
      .prepare(`SELECT id FROM agents WHERE name = ?`)
      .get(input.name) as { id: string } | undefined;
    if (nameHolder && nameHolder.id !== (existing?.id ?? '')) {
      throw new Error(`agent name '${input.name}' is already in use`);
    }
    // ...and unique IGNORING CASE, since `@Name` and `@name` address the same
    // agent (parseMentions folds case). Enforced here rather than by changing the
    // column to `UNIQUE COLLATE NOCASE`: that would need a table rebuild, and an
    // existing DB may already hold two rows differing only in case. So the check
    // runs only on a NEW name (a create or a rename) through `putAgent` — an
    // unchanged legacy name and the persona restore (boot) are never refused.
    if (!opts.allowPersona && existing?.name !== input.name) {
      const foldHolder = this.db
        .prepare(`SELECT id, name FROM agents WHERE name = ? COLLATE NOCASE AND id <> ?`)
        .get(input.name, existing?.id ?? '') as { id: string; name: string } | undefined;
      if (foldHolder) {
        throw new Error(`agent name '${input.name}' is already in use (as '${foldHolder.name}')`);
      }
    }
    const id = existing ? existing.id : input.id ?? mintAgentId();
    this.db
      .prepare(
        `INSERT INTO agents
           (id, name, kind, description, system_prompt, model, tool_refs, memory_scope, autonomy, created_at, updated_at, profile)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           description = excluded.description,
           system_prompt = excluded.system_prompt,
           model = excluded.model,
           tool_refs = excluded.tool_refs,
           memory_scope = excluded.memory_scope,
           autonomy = excluded.autonomy,
           updated_at = excluded.updated_at,
           profile = excluded.profile`,
      )
      .run(
        id,
        input.name,
        input.kind,
        input.description ?? null,
        input.systemPrompt,
        input.model ?? null,
        input.toolRefs ? JSON.stringify(input.toolRefs) : null,
        input.memoryScope,
        JSON.stringify(input.autonomy),
        existing ? Number(existing.created_at) : now,
        now,
        // Saved verbatim, NOT validated — parseParticipantProfile is the gate and
        // it runs above the store (§8.1).
        input.profile !== undefined ? JSON.stringify(input.profile) : null,
      );
    const row = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as AgentRow;
    return toAgent(row);
  }

  removeAgent(id: string): void {
    this.assertOpen();
    // The built-in persona (kind='persona') is UNDELETABLE (spec §4) — no-op it.
    const row = this.db.prepare(`SELECT kind FROM agents WHERE id = ?`).get(id) as
      | { kind: string }
      | undefined;
    if (!row || row.kind === 'persona') return;
    // A participant's session rows go with it (multi-agent-chat §8.1), FIRST, so
    // a crash between the two leaves a live agent with no roster rows rather than
    // roster rows pointing at nothing. Run for every kind: only participants ever
    // have rows, and a stray one is junk.
    this.db.prepare(`DELETE FROM session_participants WHERE agent_id = ?`).run(id);
    // An 'existing' recommendation of a participant that is gone recommends
    // nothing (§8.13).
    this.db.prepare(`DELETE FROM participant_recommendations WHERE agent_id = ?`).run(id);
    this.db.prepare(`DELETE FROM agents WHERE id = ?`).run(id);
  }

  // -- session participants (multi-agent-chat §8.1, MAC-M1) ----------------

  listSessionParticipants(sessionId: string): SessionParticipant[] {
    this.assertOpen();
    const rows = this.db
      .prepare(
        `SELECT * FROM session_participants WHERE session_id = ?
         ORDER BY updated_at ASC, agent_id ASC`,
      )
      .all(sessionId) as SessionParticipantRow[];
    return rows.map(toSessionParticipant);
  }

  putSessionParticipant(
    sessionId: string,
    agentId: string,
    input: { status: SessionParticipantStatus; addedBy: SessionParticipantAddedBy },
  ): SessionParticipant {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO session_participants (session_id, agent_id, status, added_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, agent_id) DO UPDATE SET
           status = excluded.status,
           added_by = excluded.added_by,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, agentId, input.status, input.addedBy, Date.now());
    const row = this.db
      .prepare(`SELECT * FROM session_participants WHERE session_id = ? AND agent_id = ?`)
      .get(sessionId, agentId) as SessionParticipantRow;
    return toSessionParticipant(row);
  }

  removeSessionParticipant(sessionId: string, agentId: string): void {
    this.assertOpen();
    this.db
      .prepare(
        `UPDATE session_participants SET status = 'removed', updated_at = ?
         WHERE session_id = ? AND agent_id = ?`,
      )
      .run(Date.now(), sessionId, agentId);
  }

  // -- session composer drafts (device-handoff R11–R17, DH-3) ---------------

  getSessionDraft(sessionId: string): SessionDraft | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT * FROM session_drafts WHERE session_id = ?')
      .get(sessionId) as SessionDraftRow | undefined;
    return row ? toSessionDraft(row) : undefined;
  }

  putSessionDraft(
    sessionId: string,
    input: { text: string; files: string[]; screen: string },
  ): SessionDraft | undefined {
    this.assertOpen();
    if (isEmptyDraft(input)) {
      this.deleteSessionDraft(sessionId);
      return undefined;
    }
    const updatedAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO session_drafts (session_id, text, files, updated_at, screen)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           text = excluded.text,
           files = excluded.files,
           updated_at = excluded.updated_at,
           screen = excluded.screen`,
      )
      .run(sessionId, input.text, JSON.stringify(input.files), updatedAt, input.screen);
    return { sessionId, text: input.text, files: [...input.files], updatedAt, screen: input.screen };
  }

  deleteSessionDraft(sessionId: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM session_drafts WHERE session_id = ?').run(sessionId);
  }

  // -- participant recommendations (multi-agent-chat §8.13, MAC-M6) ---------

  listParticipantRecommendations(
    sessionId: string,
    status?: ParticipantRecommendationStatus,
  ): ParticipantRecommendation[] {
    this.assertOpen();
    const rows = (
      status
        ? this.db
            .prepare(
              `SELECT * FROM participant_recommendations WHERE session_id = ? AND status = ?
               ORDER BY created_at ASC, id ASC`,
            )
            .all(sessionId, status)
        : this.db
            .prepare(
              `SELECT * FROM participant_recommendations WHERE session_id = ?
               ORDER BY created_at ASC, id ASC`,
            )
            .all(sessionId)
    ) as RecommendationRow[];
    return rows.map(toRecommendation);
  }

  getParticipantRecommendation(id: string): ParticipantRecommendation | undefined {
    this.assertOpen();
    const row = this.db.prepare(`SELECT * FROM participant_recommendations WHERE id = ?`).get(id) as
      | RecommendationRow
      | undefined;
    return row ? toRecommendation(row) : undefined;
  }

  putParticipantRecommendation(input: ParticipantRecommendationInput): ParticipantRecommendation {
    this.assertOpen();
    const id = input.id ?? mintRecommendationId();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO participant_recommendations
           (id, session_id, kind, agent_id, draft, specialty, reason, evidence, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           session_id = excluded.session_id,
           kind = excluded.kind,
           agent_id = excluded.agent_id,
           draft = excluded.draft,
           specialty = excluded.specialty,
           reason = excluded.reason,
           evidence = excluded.evidence,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.sessionId,
        input.kind,
        input.agentId ?? null,
        input.draft ? JSON.stringify(input.draft) : null,
        input.specialty,
        input.reason,
        JSON.stringify(input.evidence ?? []),
        input.status ?? 'pending',
        now,
        now,
      );
    return this.getParticipantRecommendation(id)!;
  }

  setParticipantRecommendationStatus(
    id: string,
    status: ParticipantRecommendationStatus,
  ): ParticipantRecommendation | undefined {
    this.assertOpen();
    this.db
      .prepare(`UPDATE participant_recommendations SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, Date.now(), id);
    return this.getParticipantRecommendation(id);
  }

  getRecommendationCursor(sessionId: string): RecommendationCursor | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(`SELECT * FROM participant_recommendation_cursor WHERE session_id = ?`)
      .get(sessionId) as
      | { session_id: string; user_message_count: number | null; analyzed_at: number | null; failed_at: number | null }
      | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      ...(row.user_message_count !== null ? { userMessageCount: Number(row.user_message_count) } : {}),
      ...(row.analyzed_at !== null ? { analyzedAt: Number(row.analyzed_at) } : {}),
      ...(row.failed_at !== null ? { failedAt: Number(row.failed_at) } : {}),
    };
  }

  markRecommendationFailed(sessionId: string, at: number): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO participant_recommendation_cursor (session_id, failed_at) VALUES (?, ?)
         ON CONFLICT (session_id) DO UPDATE SET failed_at = excluded.failed_at`,
      )
      .run(sessionId, at);
  }

  setRecommendationCursor(sessionId: string, userMessageCount: number, analyzedAt: number): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO participant_recommendation_cursor (session_id, user_message_count, analyzed_at, failed_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT (session_id) DO UPDATE SET
           user_message_count = excluded.user_message_count,
           analyzed_at = excluded.analyzed_at,
           failed_at = NULL`,
      )
      .run(sessionId, userMessageCount, analyzedAt);
  }

  listSessionsForRecommendation(opts: {
    limit: number;
    minUserMessages: number;
    every?: number;
    window?: number;
    skipFailedSince?: number;
  }): RecommendationCandidate[] {
    this.assertOpen();
    const every = opts.every ?? RECOMMEND_EVERY;
    const window = opts.window ?? RECOMMEND_BACKFILL_LIMIT;
    if (opts.limit <= 0 || window <= 0) return [];
    // The window is the `window` most recently used sessions, temporary ones
    // included (they are still "recent"), and only then are temporary sessions
    // left out — so turning a session temporary never pulls an older one in.
    // User-authored = `isUserAuthored`: a user row with no speaker, no routing
    // and no cross-session marker.
    const rows = this.db
      .prepare(
        `WITH recent AS (
           SELECT session_id, last_used_at, no_learn FROM sessions
           ORDER BY last_used_at DESC, session_id DESC LIMIT ?
         )
         SELECT r.session_id AS session_id, r.last_used_at AS last_used_at,
                (SELECT COUNT(*) FROM messages m
                  WHERE m.session_id = r.session_id AND m.role = 'user'
                    AND json_extract(m.payload, '$.speaker') IS NULL
                    AND json_extract(m.payload, '$.routing') IS NULL
                    AND json_extract(m.payload, '$.crossSession') IS NULL
                    AND json_extract(m.payload, '$.harness') IS NULL) AS user_count,
                c.user_message_count AS cursor,
                c.failed_at AS failed_at
         FROM recent r
         LEFT JOIN participant_recommendation_cursor c ON c.session_id = r.session_id
         WHERE r.no_learn = 0
         ORDER BY r.last_used_at DESC, r.session_id DESC`,
      )
      .all(window) as {
      session_id: string;
      last_used_at: number;
      user_count: number;
      cursor: number | null;
      failed_at: number | null;
    }[];
    const out: RecommendationCandidate[] = [];
    for (const r of rows) {
      if (
        opts.skipFailedSince !== undefined &&
        r.failed_at !== null &&
        r.failed_at !== undefined &&
        Number(r.failed_at) >= opts.skipFailedSince
      ) {
        continue;
      }
      const count = Number(r.user_count);
      const cursor = r.cursor === null || r.cursor === undefined ? undefined : Number(r.cursor);
      const due = cursor === undefined ? count >= opts.minUserMessages : count - cursor >= every;
      if (!due) continue;
      out.push({
        sessionId: r.session_id,
        userMessageCount: count,
        ...(cursor !== undefined ? { cursor } : {}),
        lastUsedAt: Number(r.last_used_at),
      });
      if (out.length >= opts.limit) break;
    }
    return out;
  }

  // -- eval-event ledger (Phase 3 P3-M5, realizing P15-03) ------------------
  //
  // The kind-specific fields ride in a JSON `payload` column rather than twenty
  // sparse columns: only the meter's hot filters (agent, time, kind, task type)
  // need to be queryable, and a JSON blob means a later F2-04 observation kind
  // adds no migration. Same trick the harness rows use for their kind payload.

  appendEvalEvent(event: EvalEventInput): EvalEvent {
    this.assertOpen();
    const { id, at, kind, agentId, sessionId, taskType, domain, excludedFromScoring, ...rest } =
      event;
    const row: EvalEvent = {
      ...event,
      id: id ?? mintEvalEventId(),
      at: at ?? Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO eval_events (id, kind, at, agent_id, session_id, task_type, domain, payload, excluded)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        kind,
        row.at,
        agentId,
        sessionId,
        taskType ?? null,
        domain ?? null,
        JSON.stringify(rest),
        excludedFromScoring ? 1 : 0,
      );
    // THE GROWTH LEDGER, IN THE LOG. Every kind lands here — a scored check-in
    // (question, options, recommended, chosen, hit, drill), an `autonomous` row
    // for a consequential call the agent made without asking, a `tripwire` for one
    // the gate refused — so this single hook covers all three rather than three
    // hooks in the shell that could each be forgotten. Logged AFTER the insert, so
    // a line in the file means a row in the database.
    logActivity('ledger_event', {
      id: row.id,
      at: row.at,
      ledgerKind: kind,
      agentId,
      sessionId,
      ...(taskType !== undefined ? { taskType } : {}),
      ...(domain !== undefined ? { domain } : {}),
      ...(excludedFromScoring ? { excludedFromScoring: true } : {}),
      ...rest,
    });
    return row;
  }

  listEvalEvents(
    agentId: string,
    opts?: { kind?: EvalEventKind; taskType?: string; sessionId?: string; limit?: number },
  ): EvalEvent[] {
    this.assertOpen();
    const where: string[] = ['agent_id = ?'];
    const args: unknown[] = [agentId];
    if (opts?.kind) {
      where.push('kind = ?');
      args.push(opts.kind);
    }
    if (opts?.taskType) {
      where.push('task_type = ?');
      args.push(opts.taskType);
    }
    // One conversation's rows — what the reflection pass reads (P3-M8a). The
    // eval_events_by_session index already exists for it.
    if (opts?.sessionId) {
      where.push('session_id = ?');
      args.push(opts.sessionId);
    }
    // Newest-first in SQL so `limit` takes the most RECENT rows, then reversed so
    // the caller gets oldest-first (what windowing and change detection expect).
    const limit = opts?.limit != null ? ` LIMIT ${Math.max(0, Math.floor(opts.limit))}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, kind, at, agent_id, session_id, task_type, domain, payload, excluded
           FROM eval_events WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC${limit}`,
      )
      .all(...(args as never[])) as Array<{
      id: string;
      kind: string;
      at: number;
      agent_id: string;
      session_id: string;
      task_type: string | null;
      domain: string | null;
      payload: string;
      excluded: number;
    }>;
    return rows.reverse().map((r) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.payload) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        /* a corrupt payload must not break the meter — treat it as an empty row */
      }
      return {
        ...payload,
        id: r.id,
        kind: r.kind as EvalEventKind,
        at: Number(r.at),
        agentId: r.agent_id,
        sessionId: r.session_id,
        ...(r.task_type != null ? { taskType: r.task_type } : {}),
        ...(r.domain != null ? { domain: r.domain } : {}),
        ...(r.excluded ? { excludedFromScoring: true } : {}),
      } as EvalEvent;
    });
  }

  /**
   * The ledger's ONE permitted after-the-fact edit (checkin-contracts invariant
   * 8): mark an `autonomous` row as having been corrected by the user afterwards.
   *
   * The `kind` is re-read from the row rather than trusted from the caller, so a
   * check-in's stored `hit` can never be reached through this door — the flag that
   * decides accuracy stays fixed at record time (invariant 1). Everything else in
   * the payload is preserved: only `correctedAfter` is added.
   */
  markEvalEventCorrected(id: string): boolean {
    this.assertOpen();
    const row = this.db.prepare('SELECT kind, payload FROM eval_events WHERE id = ?').get(id) as
      | { kind: string; payload: string }
      | undefined;
    if (!row || row.kind !== 'autonomous') return false;
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      /* a corrupt payload is rewritten as just the flag rather than blocking it */
    }
    if (payload.correctedAfter === true) return true; // idempotent: already recorded
    payload.correctedAfter = true;
    this.db
      .prepare('UPDATE eval_events SET payload = ? WHERE id = ?')
      .run(JSON.stringify(payload), id);
    return true;
  }

  /**
   * The ledger's SECOND permitted after-the-fact edit (checkin-contracts 0.5.0
   * invariant 8, P3-M8d): record WHEN the reflection pass put this autonomous
   * action before its judge.
   *
   * FIRST WRITE WINS. A row already carrying `reviewedAt` is left exactly as it
   * is and reported as marked, so a re-sweep cannot move an old action's review
   * time forward into the current window. Same narrowness as the corrected
   * marker: the `kind` is re-read from the row, and nothing else in the payload
   * is touched.
   */
  markEvalEventReviewed(id: string, reviewedAt: number): boolean {
    this.assertOpen();
    const row = this.db.prepare('SELECT kind, payload FROM eval_events WHERE id = ?').get(id) as
      | { kind: string; payload: string }
      | undefined;
    if (!row || row.kind !== 'autonomous') return false;
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      /* a corrupt payload is rewritten as just the stamp rather than blocking it */
    }
    if (typeof payload.reviewedAt === 'number') return true; // the first review stands
    payload.reviewedAt = Math.trunc(reviewedAt);
    this.db
      .prepare('UPDATE eval_events SET payload = ? WHERE id = ?')
      .run(JSON.stringify(payload), id);
    return true;
  }

  deleteEvalEvents(selector: EvalEventDeleteSelector): void {
    this.assertOpen();
    if ('agentId' in selector) {
      this.db.prepare(`DELETE FROM eval_events WHERE agent_id = ?`).run(selector.agentId);
    } else {
      this.db.prepare(`DELETE FROM eval_events WHERE session_id = ?`).run(selector.sessionId);
    }
  }

  // -- reflection cursor (Phase 3 P3-M8a) -----------------------------------

  getReflectionCursor(sessionId: string): ReflectionCursor | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT last_seq, reflected_at FROM reflection_state WHERE session_id = ?')
      .get(sessionId) as { last_seq: number; reflected_at: number } | undefined;
    return row ? { lastSeq: Number(row.last_seq), reflectedAt: Number(row.reflected_at) } : undefined;
  }

  setReflectionCursor(sessionId: string, lastSeq: number, reflectedAt: number): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO reflection_state (session_id, last_seq, reflected_at) VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET last_seq = excluded.last_seq,
                                                reflected_at = excluded.reflected_at`,
      )
      .run(sessionId, Math.trunc(lastSeq), Math.trunc(reflectedAt));
  }

  /** The newest reflection across every cursor; undefined before the first one
   *  (P3-M8c §6.3). MAX() over an empty table returns a row holding NULL, which
   *  is why the null is checked rather than the row. */
  getLatestReflectionAt(): number | undefined {
    this.assertOpen();
    const row = this.db
      .prepare('SELECT MAX(reflected_at) AS latest FROM reflection_state')
      .get() as { latest: number | null } | undefined;
    return row?.latest == null ? undefined : Number(row.latest);
  }

  // -- MCP registry --------------------------------------------------------

  listMcpEntries(): McpEntry[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT payload FROM mcp_servers ORDER BY name ASC')
      .all() as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload) as McpEntry);
  }

  upsertMcpEntry(entry: McpEntry): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO mcp_servers (name, payload) VALUES (?, ?)
         ON CONFLICT (name) DO UPDATE SET payload = excluded.payload`,
      )
      .run(entry.name, JSON.stringify(entry));
  }

  removeMcpEntry(name: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM mcp_servers WHERE name = ?').run(name);
  }

  // -- projects (keyed by cwd; contract §6.1) ------------------------------

  listProjects(): Project[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY last_opened_at DESC')
      .all() as ProjectRow[];
    return rows.map(toProject);
  }

  upsertProject(
    cwd: string,
    patch?: Partial<Omit<Project, 'cwd' | 'createdAt'>>,
  ): Project {
    this.assertOpen();
    const now = Date.now();
    const existing = this.db
      .prepare('SELECT * FROM projects WHERE cwd = ?')
      .get(cwd) as ProjectRow | undefined;

    if (!existing) {
      // Insert: createdAt AND lastOpenedAt = now unless the patch overrides
      // lastOpenedAt. title/pinned come from the patch or default.
      const title = patch?.title ?? null;
      const pinned = patch?.pinned ? 1 : 0;
      const lastOpenedAt = patch?.lastOpenedAt ?? now;
      this.db
        .prepare(
          `INSERT INTO projects (cwd, title, created_at, last_opened_at, pinned)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(cwd, title, now, lastOpenedAt, pinned);
      return toProject({
        cwd,
        title,
        created_at: now,
        last_opened_at: lastOpenedAt,
        pinned,
      });
    }

    // Update: apply only the fields present in the patch; leave createdAt and
    // (unless the patch sets it) lastOpenedAt untouched. Idempotent.
    const title = patch?.title !== undefined ? patch.title : existing.title;
    const pinned =
      patch?.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
    const lastOpenedAt =
      patch?.lastOpenedAt !== undefined
        ? patch.lastOpenedAt
        : existing.last_opened_at;
    this.db
      .prepare(
        'UPDATE projects SET title = ?, pinned = ?, last_opened_at = ? WHERE cwd = ?',
      )
      .run(title ?? null, pinned, lastOpenedAt, cwd);
    return toProject({
      cwd,
      title: title ?? null,
      created_at: existing.created_at,
      last_opened_at: lastOpenedAt,
      pinned,
    });
  }

  touchProject(cwd: string): Project {
    this.assertOpen();
    return this.upsertProject(cwd, { lastOpenedAt: Date.now() });
  }

  removeProject(cwd: string): void {
    this.assertOpen();
    // CASCADE, explicit and in the right order — mirrors deleteSession. FK
    // enforcement is off (see constructor), so orphans would otherwise linger:
    // first every session-keyed row for the project's sessions, then the
    // sessions, then the project itself. Wrapped in a transaction so a crash
    // mid-cascade can never leave a half-deleted project.
    const sessionRows = this.db
      .prepare('SELECT session_id FROM sessions WHERE cwd = ?')
      .all(cwd) as { session_id: string }[];
    this.db.exec('BEGIN');
    try {
      for (const { session_id } of sessionRows) {
        this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(session_id);
        // CASCADE EXEMPTION (§2/§6): a session's scope='session' memory only.
        this.db
          .prepare(
            `DELETE FROM memory_observations WHERE memory_id IN
               (SELECT id FROM memory_items WHERE scope = 'session' AND scope_key = ?)`,
          )
          .run(session_id);
        this.db
          .prepare("DELETE FROM memory_items WHERE scope = 'session' AND scope_key = ?")
          .run(session_id);
        // This session's vote on every surviving item goes too (P3-M8b §5.3) —
        // same reasoning as in deleteSession.
        this.db.prepare('DELETE FROM memory_observations WHERE session_id = ?').run(session_id);
        this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(session_id);
        // The reflection cursor follows its transcript out (P3-M8a) — same
        // reasoning as in deleteSession.
        this.db.prepare('DELETE FROM reflection_state WHERE session_id = ?').run(session_id);
        // The roster follows its session out (multi-agent-chat §8.1).
        this.db
          .prepare('DELETE FROM session_participants WHERE session_id = ?')
          .run(session_id);
        // ...and so do its recommendations and their cursor (§8.13).
        this.db.prepare('DELETE FROM participant_recommendations WHERE session_id = ?').run(session_id);
        this.db.prepare('DELETE FROM participant_recommendation_cursor WHERE session_id = ?').run(session_id);
        // ...and its composer draft (device-handoff R11).
        this.db.prepare('DELETE FROM session_drafts WHERE session_id = ?').run(session_id);
      }
      // The project's OWN scope='project' memory (scopeKey = cwd) goes with it.
      // user/org memory is NOT project-owned and MUST survive — it is never
      // touched here (phase-1_5-memory-contracts §2/§6).
      this.db
        .prepare(
          `DELETE FROM memory_observations WHERE memory_id IN
             (SELECT id FROM memory_items WHERE scope = 'project' AND scope_key = ?)`,
        )
        .run(cwd);
      this.db
        .prepare("DELETE FROM memory_items WHERE scope = 'project' AND scope_key = ?")
        .run(cwd);
      // HARNESS CASCADE EXEMPTION (phase-1_6-harness-contracts §2/§6): the
      // project's OWN scope='project' harness (scopeKey = cwd) goes with it;
      // user/org harness is NOT project-owned and MUST survive. Harness has no
      // session scope, so a doomed session carries none.
      this.db
        .prepare("DELETE FROM harness_items WHERE scope = 'project' AND scope_key = ?")
        .run(cwd);
      this.db.prepare('DELETE FROM sessions WHERE cwd = ?').run(cwd);
      this.db.prepare('DELETE FROM projects WHERE cwd = ?').run(cwd);
      // Device sync (plan-naby 2.1): removed from THIS device only — no
      // deletion is sent, and the project is not received here again.
      const ph = cwd.startsWith('naby-sync:') ? cwd.slice('naby-sync:'.length) : null;
      this.db
        .prepare('UPDATE sync_project_map SET local_cwd = NULL, dismissed = 1 WHERE local_cwd = ? OR common_id = ?')
        .run(cwd, ph ?? '');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // -- session ↔ project links ---------------------------------------------

  listSessionsByProject(cwd: string): SessionRef[] {
    this.assertOpen();
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE cwd = ? ORDER BY last_used_at DESC')
      .all(cwd) as SessionRow[];
    return rows.map(toSessionRef);
  }

  setSessionProject(sessionId: string, cwd: string | null): void {
    this.assertOpen();
    // Only the owning-project link moves; messages and memory are untouched.
    this.db
      .prepare('UPDATE sessions SET cwd = ? WHERE session_id = ?')
      .run(cwd, sessionId);
  }

  // -- pinned sessions -----------------------------------------------------

  /**
   * Pin or unpin, STAMPING WHEN. The timestamp is what orders the pinned tabs
   * (earliest first); unpinning clears it so a re-pin goes to the end rather
   * than reclaiming its old position.
   *
   * Re-pinning an already-pinned session does NOT restamp — the call is
   * idempotent, so a client that re-sends its full pinned set (which
   * /api/pinned-sessions does on every change) cannot silently reshuffle the
   * order it is trying to preserve.
   */
  setSessionPinned(sessionId: string, pinned: boolean, at: number = Date.now()): void {
    this.assertOpen();
    if (!pinned) {
      this.db
        .prepare('UPDATE sessions SET pinned = 0, pinned_at = NULL WHERE session_id = ?')
        .run(sessionId);
      return;
    }
    this.db
      .prepare(
        `UPDATE sessions
            SET pinned = 1,
                pinned_at = COALESCE(pinned_at, ?)
          WHERE session_id = ?`,
      )
      .run(at, sessionId);
  }

  listPinnedSessions(): SessionRef[] {
    this.assertOpen();
    const rows = this.db
      // Pin ORDER, not recency: the tab bar stacks pinned tabs left-to-right in
      // the order they were pinned. Rows pinned before v7 have no stamp and
      // sort last, then by recency among themselves.
      .prepare(
        `SELECT * FROM sessions
          WHERE pinned = 1
          ORDER BY pinned_at IS NULL, pinned_at ASC, last_used_at DESC`,
      )
      .all() as SessionRow[];
    return rows.map(toSessionRef);
  }

  // -- temporary (non-learning) sessions (P3-M10 §3) -----------------------

  setSessionNoLearn(sessionId: string, noLearn: boolean): void {
    this.assertOpen();
    // No-op on a missing session, exactly like setSessionPinned: the UI can only
    // reach this through a tab that has one, and an UPDATE matching no row is the
    // right shape for "there is nothing to mark".
    this.db
      .prepare('UPDATE sessions SET no_learn = ? WHERE session_id = ?')
      .run(noLearn ? 1 : 0, sessionId);
  }

  // -- fast-growth (drill) sessions (P3-M12b §3.3) -------------------------

  setSessionFastGrowth(sessionId: string, fastGrowth: boolean): void {
    this.assertOpen();
    // No-op on a missing session, exactly like the two setters above it.
    this.db
      .prepare('UPDATE sessions SET fast_growth = ? WHERE session_id = ?')
      .run(fastGrowth ? 1 : 0, sessionId);
  }

  // -- continuing in a new tab, and rolling compaction (session-context §2.2/2.3)

  setSessionHandoff(sessionId: string, handoff: string | undefined): void {
    this.assertOpen();
    // No-op on a missing session, exactly like the setters above it.
    this.db
      .prepare('UPDATE sessions SET handoff = ? WHERE session_id = ?')
      .run(handoff && handoff.length > 0 ? handoff : null, sessionId);
  }

  getSessionRollingSummary(sessionId: string): RollingSummary | undefined {
    this.assertOpen();
    const row = this.db
      .prepare(
        'SELECT rolling_summary, rolling_summary_upto FROM sessions WHERE session_id = ?',
      )
      .get(sessionId) as
      | { rolling_summary?: string | null; rolling_summary_upto?: number | null }
      | undefined;
    const text = row?.rolling_summary;
    if (!row || text === null || text === undefined || text === '') return undefined;
    // A summary with no range is not reusable — the range is what says WHICH
    // messages it describes — so it reads as "nothing stored" rather than as a
    // summary that could be applied to the wrong prefix.
    const upto = row.rolling_summary_upto;
    if (upto === null || upto === undefined) return undefined;
    return { text, foldedCount: Number(upto) };
  }

  setSessionRollingSummary(sessionId: string, summary: RollingSummary | undefined): void {
    this.assertOpen();
    this.db
      .prepare(
        'UPDATE sessions SET rolling_summary = ?, rolling_summary_upto = ? WHERE session_id = ?',
      )
      .run(
        summary && summary.text ? summary.text : null,
        summary && summary.text ? summary.foldedCount : null,
        sessionId,
      );
  }

  // -- todos (teams-graph §5.3) ------------------------------------------

  listTodos(opts: TodoListOptions = {}): Todo[] {
    this.assertOpen();
    const status = opts.status ?? 'open';
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }
    if (opts.projectCwd) {
      where.push('project_cwd = ?');
      args.push(opts.projectCwd);
    }
    const rows = this.db
      .prepare(`SELECT * FROM todos${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`)
      .all(...args) as TodoRow[];
    const todos = rows.map(todoFromRow).sort(compareTodos);
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? Math.floor(opts.limit) : undefined;
    return limit ? todos.slice(0, limit) : todos;
  }

  getTodo(id: string): Todo | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as TodoRow | undefined;
    return row ? todoFromRow(row) : undefined;
  }

  addTodo(input: TodoInput): { todo: Todo; created: boolean } {
    this.assertOpen();
    const title = input.title.replace(/\s+/g, ' ').trim().slice(0, TODO_TITLE_MAX);
    if (!title) throw new Error('a todo needs a title');
    const kind: TodoSourceKind = input.sourceKind ?? 'manual';
    const ref = input.sourceRef?.trim() || undefined;
    if (ref) {
      const existing = this.db
        .prepare('SELECT * FROM todos WHERE source_kind = ? AND source_ref = ?')
        .get(kind, ref) as TodoRow | undefined;
      if (existing) return { todo: todoFromRow(existing), created: false };
    }
    const now = Date.now();
    const id = mintTodoId();
    const note = input.note?.trim().slice(0, TODO_NOTE_MAX) || null;
    this.db
      .prepare(
        `INSERT INTO todos (id, title, note, status, due_at, source_kind, source_ref, project_cwd, created_at, updated_at, done_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(id, title, note, normalizeTodoDue(input.dueAt) ?? null, kind, ref ?? null, input.projectCwd ?? null, now, now);
    this.putTodoEvent({ todoId: id, at: now, kind: 'created', actor: input.actor ?? 'user', detail: title });
    return { todo: this.getTodo(id)!, created: true };
  }

  updateTodo(id: string, patch: TodoPatch): Todo | undefined {
    this.assertOpen();
    const cur = this.getTodo(id);
    if (!cur) return undefined;
    const now = Date.now();
    const title =
      patch.title !== undefined ? patch.title.replace(/\s+/g, ' ').trim().slice(0, TODO_TITLE_MAX) || cur.title : cur.title;
    const note =
      patch.note === null ? null : patch.note !== undefined ? patch.note.trim().slice(0, TODO_NOTE_MAX) || null : cur.note ?? null;
    const due = patch.dueAt === null ? null : patch.dueAt !== undefined ? normalizeTodoDue(patch.dueAt) ?? cur.dueAt ?? null : cur.dueAt ?? null;
    const cwd = patch.projectCwd === null ? null : patch.projectCwd ?? cur.projectCwd ?? null;
    const status = patch.status ?? cur.status;
    const doneAt = status === 'done' ? (cur.status === 'done' ? cur.doneAt ?? now : now) : null;
    this.db
      .prepare(
        'UPDATE todos SET title = ?, note = ?, status = ?, due_at = ?, project_cwd = ?, updated_at = ?, done_at = ? WHERE id = ?',
      )
      .run(title, note, status, due, cwd, now, doneAt, id);
    const after = this.getTodo(id)!;
    for (const e of todoChangeEvents(cur, after, patch.actor ?? 'user', now)) this.putTodoEvent(e);
    return after;
  }

  deleteTodo(id: string, actor: TodoActor = 'user'): boolean {
    this.assertOpen();
    const cur = this.getTodo(id);
    const gone = Number(this.db.prepare('DELETE FROM todos WHERE id = ?').run(id).changes) > 0;
    if (gone) this.putTodoEvent({ todoId: id, at: Date.now(), kind: 'deleted', actor, ...(cur ? { detail: cur.title } : {}) });
    return gone;
  }

  private putTodoEvent(e: TodoEvent): void {
    this.db
      .prepare('INSERT INTO todo_events (todo_id, at, kind, actor, detail) VALUES (?, ?, ?, ?, ?)')
      .run(e.todoId, e.at, e.kind, e.actor, e.detail ?? null);
  }

  listTodoEvents(todoId: string): TodoEvent[] {
    this.assertOpen();
    return (this.db
      .prepare('SELECT todo_id, at, kind, actor, detail FROM todo_events WHERE todo_id = ? ORDER BY at, rowid')
      .all(todoId) as { todo_id: string; at: number; kind: string; actor: string; detail: string | null }[]).map((r) => ({
      todoId: r.todo_id,
      at: Number(r.at),
      kind: r.kind as TodoEventKind,
      actor: (r.actor === 'naby' || r.actor === 'teams' ? r.actor : 'user') as TodoActor,
      ...(r.detail ? { detail: r.detail } : {}),
    }));
  }

  // -- scheduled tasks (specs/scheduled-tasks.md §2.1) --------------------

  listScheduledTasks(): ScheduledTaskRow[] {
    this.assertOpen();
    return (this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY created_at, id').all() as ScheduledTaskSqlRow[]).map(scheduledTaskFromRow);
  }

  getScheduledTask(id: string): ScheduledTaskRow | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTaskSqlRow | undefined;
    return row ? scheduledTaskFromRow(row) : undefined;
  }

  putScheduledTask(input: ScheduledTaskInput): ScheduledTaskRow {
    this.assertOpen();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (id, data, run_on, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, run_on = excluded.run_on, updated_at = excluded.updated_at`,
      )
      .run(input.id, input.data, input.runOn ?? null, input.createdAt ?? now, now);
    return this.getScheduledTask(input.id)!;
  }

  deleteScheduledTask(id: string): boolean {
    this.assertOpen();
    return Number(this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id).changes) > 0;
  }

  // -- device sync (SyncStore, schema v26) ---------------------------------

  private syncTxDepth = 0;

  /** One transaction; a nested call joins the outer one (a received page may
   *  move a project, which is itself transactional). */
  syncTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.syncTxDepth > 0) {
      this.syncTxDepth++;
      try {
        return fn();
      } finally {
        this.syncTxDepth--;
      }
    }
    this.db.exec('BEGIN');
    this.syncTxDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.syncTxDepth = 0;
    }
  }

  syncGetMeta(key: string): string | undefined {
    this.assertOpen();
    const row = this.db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  syncSetMeta(key: string, value: string | undefined): void {
    this.assertOpen();
    if (value === undefined) this.db.prepare('DELETE FROM sync_meta WHERE key = ?').run(key);
    else
      this.db
        .prepare('INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value);
  }

  private syncStateFromRow(r: { item_id: string; kind: string; local_ref: string; rev: number; hash: string; base: string | null }): SyncStateRow {
    return {
      itemId: r.item_id,
      kind: r.kind as SyncItemKind,
      localRef: r.local_ref,
      rev: Number(r.rev),
      hash: r.hash,
      ...(r.base !== null && r.base !== undefined ? { base: r.base } : {}),
    };
  }

  syncGetState(itemId: string): SyncStateRow | undefined {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM sync_state WHERE item_id = ?').get(itemId) as Parameters<SqliteStore['syncStateFromRow']>[0] | undefined;
    return r ? this.syncStateFromRow(r) : undefined;
  }

  syncGetStateByRef(kind: SyncItemKind, localRef: string): SyncStateRow | undefined {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM sync_state WHERE kind = ? AND local_ref = ?').get(kind, localRef) as
      | Parameters<SqliteStore['syncStateFromRow']>[0]
      | undefined;
    return r ? this.syncStateFromRow(r) : undefined;
  }

  syncListState(kind: SyncItemKind): SyncStateRow[] {
    this.assertOpen();
    return (this.db.prepare('SELECT * FROM sync_state WHERE kind = ?').all(kind) as Parameters<SqliteStore['syncStateFromRow']>[0][]).map(
      (r) => this.syncStateFromRow(r),
    );
  }

  syncPutState(row: SyncStateRow): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO sync_state (item_id, kind, local_ref, rev, hash, base) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET kind = excluded.kind, local_ref = excluded.local_ref,
           rev = excluded.rev, hash = excluded.hash, base = excluded.base`,
      )
      .run(row.itemId, row.kind, row.localRef, row.rev, row.hash, row.base ?? null);
  }

  syncDeleteState(itemId: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM sync_state WHERE item_id = ?').run(itemId);
  }

  syncResetState(): void {
    this.assertOpen();
    this.db.exec('DELETE FROM sync_state');
  }

  syncListTombstones(): SyncTombstone[] {
    this.assertOpen();
    return (this.db.prepare('SELECT kind, local_ref, deleted_at FROM sync_tombstones').all() as {
      kind: string;
      local_ref: string;
      deleted_at: number;
    }[]).map((r) => ({ kind: r.kind as SyncTombstone['kind'], localRef: r.local_ref, deletedAt: Number(r.deleted_at) }));
  }

  syncAddTombstone(t: SyncTombstone): void {
    this.assertOpen();
    this.db
      .prepare('INSERT OR REPLACE INTO sync_tombstones (kind, local_ref, deleted_at) VALUES (?, ?, ?)')
      .run(t.kind, t.localRef, t.deletedAt);
  }

  syncClearTombstone(kind: SyncTombstone['kind'], localRef: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM sync_tombstones WHERE kind = ? AND local_ref = ?').run(kind, localRef);
  }

  syncListProjects(): SyncProjectRow[] {
    this.assertOpen();
    return (this.db.prepare('SELECT * FROM sync_project_map').all() as {
      common_id: string;
      local_cwd: string | null;
      enabled: number;
      title: string | null;
      id_kind: string;
      chat_only: number;
      dismissed?: number;
    }[]).map((r) => ({
      commonId: r.common_id,
      ...(r.local_cwd ? { localCwd: r.local_cwd } : {}),
      enabled: Number(r.enabled) !== 0,
      ...(r.title ? { title: r.title } : {}),
      idKind: r.id_kind === 'git' ? 'git' : 'random',
      chatOnly: Number(r.chat_only) !== 0,
      ...(Number(r.dismissed ?? 0) !== 0 ? { dismissed: true } : {}),
    }));
  }

  syncPutProject(row: SyncProjectRow): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO sync_project_map (common_id, local_cwd, enabled, title, id_kind, chat_only, dismissed) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(common_id) DO UPDATE SET local_cwd = excluded.local_cwd, enabled = excluded.enabled,
           title = excluded.title, id_kind = excluded.id_kind, chat_only = excluded.chat_only, dismissed = excluded.dismissed`,
      )
      .run(row.commonId, row.localCwd ?? null, row.enabled ? 1 : 0, row.title ?? null, row.idKind, row.chatOnly ? 1 : 0, row.dismissed ? 1 : 0);
  }

  private syncSessionFromRow(r: SessionRow & { rolling_summary?: string | null; rolling_summary_upto?: number | null }): SyncSessionRow {
    const ref = toSessionRef(r);
    const refl = this.db.prepare('SELECT last_seq, reflected_at FROM reflection_state WHERE session_id = ?').get(r.session_id) as
      | { last_seq: number; reflected_at: number }
      | undefined;
    return {
      sessionId: ref.sessionId,
      providerId: ref.providerId,
      ...(ref.title !== undefined ? { title: ref.title } : {}),
      createdAt: ref.createdAt,
      lastUsedAt: ref.lastUsedAt,
      ...(ref.cwd !== undefined ? { cwd: ref.cwd } : {}),
      pinned: ref.pinned === true,
      ...(ref.pinnedAt !== undefined ? { pinnedAt: ref.pinnedAt } : {}),
      noLearn: ref.noLearn === true,
      fastGrowth: ref.fastGrowth === true,
      ...(ref.handoff !== undefined ? { handoff: ref.handoff } : {}),
      ...(r.rolling_summary ? { rollingSummary: r.rolling_summary } : {}),
      ...(r.rolling_summary_upto !== null && r.rolling_summary_upto !== undefined ? { rollingSummaryUpto: Number(r.rolling_summary_upto) } : {}),
      ...(ref.parentSessionId !== undefined ? { parentSessionId: ref.parentSessionId } : {}),
      ...(refl ? { reflection: { lastSeq: Number(refl.last_seq), reflectedAt: Number(refl.reflected_at) } } : {}),
    };
  }

  syncListSessions(): SyncSessionRow[] {
    this.assertOpen();
    return (this.db.prepare('SELECT * FROM sessions ORDER BY last_used_at DESC').all() as SessionRow[]).map((r) =>
      this.syncSessionFromRow(r),
    );
  }

  syncReadSession(sessionId: string): SyncSessionRow | undefined {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as SessionRow | undefined;
    return r ? this.syncSessionFromRow(r) : undefined;
  }

  syncWriteSession(row: SyncSessionRow): void {
    this.assertOpen();
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, provider_id, title, created_at, last_used_at, cwd, pinned, pinned_at,
           no_learn, fast_growth, handoff, rolling_summary, rolling_summary_upto, parent_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET provider_id = excluded.provider_id, title = excluded.title,
           created_at = excluded.created_at, last_used_at = excluded.last_used_at, cwd = excluded.cwd,
           pinned = excluded.pinned, pinned_at = excluded.pinned_at, no_learn = excluded.no_learn,
           fast_growth = excluded.fast_growth, handoff = excluded.handoff, rolling_summary = excluded.rolling_summary,
           rolling_summary_upto = excluded.rolling_summary_upto, parent_session_id = excluded.parent_session_id`,
      )
      .run(
        row.sessionId,
        row.providerId,
        row.title ?? null,
        row.createdAt,
        row.lastUsedAt,
        row.cwd ?? null,
        row.pinned ? 1 : 0,
        row.pinnedAt ?? null,
        row.noLearn ? 1 : 0,
        row.fastGrowth ? 1 : 0,
        row.handoff ?? null,
        row.rollingSummary ?? null,
        row.rollingSummaryUpto ?? null,
        row.parentSessionId ?? null,
      );
    if (row.reflection) {
      // Learning only moves forward: never rewind what this device reflected on.
      this.db
        .prepare(
          `INSERT INTO reflection_state (session_id, last_seq, reflected_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             last_seq = MAX(reflection_state.last_seq, excluded.last_seq),
             reflected_at = MAX(reflection_state.reflected_at, excluded.reflected_at)`,
        )
        .run(row.sessionId, row.reflection.lastSeq, row.reflection.reflectedAt);
    }
  }

  syncReadMessages(sessionId: string, fromSeq = 0): SyncMessageRow[] {
    this.assertOpen();
    return (this.db
      .prepare('SELECT seq, role, payload FROM messages WHERE session_id = ? AND seq >= ? ORDER BY seq ASC')
      .all(sessionId, fromSeq) as { seq: number; role: string; payload: string }[]).map((r) => ({
      seq: Number(r.seq),
      role: r.role,
      payload: r.payload,
    }));
  }

  syncHasAssistant(sessionId: string): boolean {
    this.assertOpen();
    return !!this.db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'assistant' LIMIT 1").get(sessionId);
  }

  syncMessageTail(sessionId: string): { count: number; lastSeq: number } {
    this.assertOpen();
    const r = this.db.prepare('SELECT count(*) AS n, COALESCE(MAX(seq), -1) AS m FROM messages WHERE session_id = ?').get(sessionId) as
      | { n: number; m: number }
      | undefined;
    return { count: Number(r?.n ?? 0), lastSeq: Number(r?.m ?? -1) };
  }

  syncInsertMessages(sessionId: string, rows: readonly SyncMessageRow[]): void {
    this.assertOpen();
    const ins = this.db.prepare('INSERT INTO messages (session_id, seq, role, payload) VALUES (?, ?, ?, ?)');
    for (const r of rows) ins.run(sessionId, r.seq, r.role, r.payload);
  }

  syncTruncateMessages(sessionId: string, fromSeq: number): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM messages WHERE session_id = ? AND seq >= ?').run(sessionId, fromSeq);
  }

  syncDeleteSessionFromRemote(sessionId: string): void {
    this.deleteSession(sessionId);
  }

  syncClearResume(sessionId: string): void {
    this.assertOpen();
    this.db
      .prepare("DELETE FROM settings WHERE key = ? OR key LIKE ? ESCAPE '\\'")
      .run(`engine.resume.${sessionId}`, `engine.resume.${sessionId.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`);
  }

  syncReadParticipants(sessionId: string): SyncParticipantRow[] {
    this.assertOpen();
    return (this.db
      .prepare('SELECT agent_id, status, added_by, updated_at FROM session_participants WHERE session_id = ? ORDER BY agent_id')
      .all(sessionId) as { agent_id: string; status: string; added_by: string; updated_at: number }[]).map((r) => ({
      agentId: r.agent_id,
      status: r.status,
      addedBy: r.added_by,
      updatedAt: Number(r.updated_at),
    }));
  }

  syncWriteParticipants(sessionId: string, rows: readonly SyncParticipantRow[]): void {
    this.assertOpen();
    const up = this.db.prepare(
      `INSERT INTO session_participants (session_id, agent_id, status, added_by, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, agent_id) DO UPDATE SET status = excluded.status, added_by = excluded.added_by, updated_at = excluded.updated_at
       WHERE excluded.updated_at >= session_participants.updated_at`,
    );
    for (const r of rows) up.run(sessionId, r.agentId, r.status, r.addedBy, r.updatedAt);
  }

  syncReadUsage(sessionId: string): SyncUsageRow[] {
    this.assertOpen();
    return (this.db.prepare('SELECT * FROM usage WHERE session_id = ? ORDER BY seq').all(sessionId) as Record<string, string | number | null>[]).map(
      (r) => {
        const { session_id: _s, ...rest } = r;
        void _s;
        return { ...rest, seq: Number(rest.seq) } as SyncUsageRow;
      },
    );
  }

  syncReplaceUsage(sessionId: string, rows: readonly SyncUsageRow[]): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
    const cols = (this.db.prepare('PRAGMA table_info(usage)').all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'session_id');
    const ins = this.db.prepare(`INSERT INTO usage (session_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`);
    for (const r of rows) ins.run(sessionId, ...cols.map((c) => (r[c] === undefined ? null : r[c]) as string | number | null));
  }

  syncExtrasTail(sessionId: string): string {
    this.assertOpen();
    const p = this.db.prepare('SELECT count(*) AS n, COALESCE(MAX(updated_at), 0) AS m FROM session_participants WHERE session_id = ?').get(sessionId) as
      | { n: number; m: number }
      | undefined;
    const u = this.db.prepare('SELECT count(*) AS n, COALESCE(MAX(seq), -1) AS m FROM usage WHERE session_id = ?').get(sessionId) as
      | { n: number; m: number }
      | undefined;
    return `${p?.n ?? 0}:${p?.m ?? 0}:${u?.n ?? 0}:${u?.m ?? -1}`;
  }

  syncMoveProject(fromCwd: string, toCwd: string): void {
    this.assertOpen();
    if (fromCwd === toCwd) return;
    if (this.db.prepare('SELECT 1 FROM projects WHERE cwd = ?').get(toCwd)) throw new Error('that folder is already a project');
    const swap = (v: unknown): unknown =>
      v === fromCwd ? toCwd : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
    this.syncTransaction(() => {
      this.db.prepare('UPDATE projects SET cwd = ? WHERE cwd = ?').run(toCwd, fromCwd);
      this.db.prepare('UPDATE sessions SET cwd = ? WHERE cwd = ?').run(toCwd, fromCwd);
      for (const t of ['memory_items', 'memory_pages', 'memory_journal', 'harness_items']) {
        this.db.prepare(`UPDATE ${t} SET scope_key = ? WHERE scope = 'project' AND scope_key = ?`).run(toCwd, fromCwd);
      }
      this.db.prepare('UPDATE todos SET project_cwd = ? WHERE project_cwd = ?').run(toCwd, fromCwd);
      this.db
        .prepare("UPDATE scheduled_tasks SET data = json_set(data, '$.cwd', ?) WHERE json_valid(data) AND json_extract(data, '$.cwd') = ?")
        .run(toCwd, fromCwd);
      this.db.prepare('UPDATE sync_project_map SET local_cwd = ? WHERE local_cwd = ?').run(toCwd, fromCwd);
      for (const key of ['sidebar.projectOrder', 'sidebar.projectGroups']) {
        const raw = this.getSetting(key);
        if (!raw || !raw.includes(fromCwd)) continue;
        try {
          this.setSetting(key, JSON.stringify(swap(JSON.parse(raw))));
        } catch {
          /* a broken value stays as it was */
        }
      }
      const active = this.db
        .prepare("SELECT key, value FROM settings WHERE key LIKE 'ui.activeSession.%'")
        .all() as { key: string; value: string }[];
      for (const r of active) {
        if (!r.key.endsWith(`.${fromCwd}`) && r.key !== `ui.activeSession.${fromCwd}`) continue;
        const next = r.key.slice(0, r.key.length - fromCwd.length) + toCwd;
        this.db.prepare('DELETE FROM settings WHERE key = ?').run(r.key);
        this.setSetting(next, r.value);
      }
    });
  }

  syncRelinkSessions(fromCwd: string, toCwd: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE sessions SET cwd = ? WHERE cwd = ?').run(toCwd, fromCwd);
    // A received project's placeholder row has done its job once its
    // conversations sit in a real folder's project.
    if (fromCwd.startsWith('naby-sync:')) this.db.prepare('DELETE FROM projects WHERE cwd = ?').run(fromCwd);
  }

  /**
   * The USER deleted a conversation (the session list's delete, the popup's
   * discard) — not a rollback, not a remote delete. Recorded as a tombstone in
   * the same transaction once deletes travel (`sync_meta.deletes = 'on'`), so a
   * crash cannot leave a deletion that is never sent, or one sent for a session
   * still here.
   */
  deleteSessionByUser(sessionId: string): void {
    this.syncTransaction(() => {
      this.deleteSession(sessionId);
      if (this.syncGetMeta(SYNC_META.deletes) === 'on') {
        this.syncAddTombstone({ kind: 'session', localRef: sessionId, deletedAt: Date.now() });
      }
    });
  }

  // -- lifecycle -----------------------------------------------------------

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
