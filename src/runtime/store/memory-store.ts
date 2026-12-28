// src/runtime/store/memory-store.ts
//
// MemoryStore — the EPHEMERAL `Store` driver. Same interface as SqliteStore,
// no disk. Tests and spikes that are not about durability use this so they
// neither touch the filesystem nor depend on `node:sqlite` being available.
//
// It is a real implementation of the seam, not a stub: swapping it for
// SqliteStore must change nothing above the interface, which is exactly the
// property spike:f105 leans on when it runs the same turns against both.
//
// THE KEYING INVARIANT, again (contract §6, SPIKE-07): the maps below are keyed
// by SESSION ID and nothing else. There is deliberately no provider or engine
// dimension in this structure — that is the property SPIKE-07 checks, and it is
// why two different engines operating on one session id read and write the same
// state.

import { decideMemoryWrite } from '../memory-gate.js';
import { decideHarnessImport, provenanceForWrite } from '../harness-gate.js';
import { buildHarnessSet, mergeHarnessSet } from './harness-set.js';
// The "is this the same claim" rule (P3-M8b §5.3) and the search-fold rule
// (P3-M10 §4) live with the type so both drivers answer them identically.
import { compareTodos, isEmptyDraft, memoryMatchesSearch, normalizeTodoDue, todoChangeEvents, sameMemoryValue, stampMessageTime, TODO_NOTE_MAX, TODO_TITLE_MAX, validatePageInput, type ScheduledTaskRow, type ScheduledTaskInput } from './store.js';
import { installMemoryRevisions } from '../memory-revisions.js';
// The strength ceiling (P3-M13b §3.2) lives with the rest of the decay model, so
// the two drivers cannot cap rehearsal at different numbers.
import { memoryStrength, STRENGTH_CAP } from '../memory-hygiene.js';
// memory-tiers (v18): the same pure rules the SQL driver applies.
import { initialMemoryTier, isStatedProvenance, startOfLocalDay } from '../memory-tiers.js';
import type { RollingSummary, RuntimeMessage, TurnStats } from '../engine.js';
import { isUserAuthored } from '../participants.js';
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
  HarnessRemoveSelector,
  HarnessScope,
  HarnessSet,
  HarnessStatus,
  MemoryDeleteSelector,
  MemoryItem,
  MemoryObservation,
  MemoryPairVerdict,
  MemoryProvenance,
  MemoryQuestion,
  MemoryQuestionInput,
  MemoryQuestionStatus,
  MemoryScope,
  MemoryStatus,
  MemorySupersededReason,
  MemoryTier,
  MemoryTierEvidence,
  MemoryTierPatch,
  MemoryVolatility,
  MemoryWriteRequest,
  McpEntry,
  PolicyRule,
  PolicyRuleInput,
  Project,
  ParticipantRecommendation,
  ParticipantRecommendationInput,
  ParticipantRecommendationStatus,
  RecommendationCandidate,
  RecommendationCursor,
  ReflectionCursor,
  ScopedMemoryQuery,
  SessionDraft,
  SessionParticipant,
  SessionParticipantAddedBy,
  SessionParticipantStatus,
  SessionRef,
  Store,
  TrustTier,
  UsageRecord,
  TodoActor,
  TodoEvent,
  Todo,
  TodoInput,
  TodoListOptions,
  TodoPatch,
} from './store.js';

type SessionState = {
  ref: SessionRef;
  messages: RuntimeMessage[];
  usage: UsageRecord[];
};

let counter = 0;
function mintSessionId(): string {
  counter += 1;
  return `s-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let memCounter = 0;
function mintMemoryId(): string {
  memCounter += 1;
  return `m-${Date.now().toString(36)}-${memCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let goldenCounter = 0;
function mintGoldenId(): string {
  goldenCounter += 1;
  return `g-${Date.now().toString(36)}-${goldenCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let harnessCounter = 0;
function mintHarnessId(): string {
  harnessCounter += 1;
  return `h-${Date.now().toString(36)}-${harnessCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

let evalCounter = 0;
function mintEvalEventId(): string {
  evalCounter += 1;
  return `ev-${Date.now().toString(36)}-${evalCounter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function cloneMemory(item: MemoryItem): MemoryItem {
  return { ...item, provenance: { ...item.provenance } };
}

/**
 * The in-memory twin of sqlite-store's `staleSql()`: last access before the
 * STRENGTH-SHIFTED cutoff (P3-M13b §3.2).
 *
 * `access < before - (strength - 1) × window` is `elapsed > strength × window`
 * rearranged. `windowMs` omitted (or 0) removes the term entirely, which is the
 * pre-M13 comparison every existing caller gets — and is why an unfiltered read
 * on either driver is unchanged.
 */
function isStaleAgainstCutoff(
  item: MemoryItem,
  before: number,
  windowMs?: number,
): boolean {
  const window = Math.max(0, Math.trunc(windowMs ?? 0));
  const cutoff = Math.trunc(before) - (memoryStrength(item) - 1) * window;
  return (item.lastInjectedAt ?? item.updatedAt) < cutoff;
}

function cloneGolden(item: GoldenItem): GoldenItem {
  return { ...item };
}

/** Deep-ish clone of a harness item so stored state never aliases a caller's
 * object (matches SqliteStore, which always returns fresh rows). */
function cloneHarness(item: HarnessItem): HarnessItem {
  const out: HarnessItem = {
    ...item,
    provenance: { ...item.provenance },
  };
  if (item.command) out.command = { ...item.command };
  if (item.skill)
    out.skill = {
      ...item.skill,
      ...(item.skill.triggers ? { triggers: [...item.skill.triggers] } : {}),
      ...(item.skill.toolRefs ? { toolRefs: [...item.skill.toolRefs] } : {}),
    };
  if (item.subagent)
    out.subagent = {
      ...item.subagent,
      ...(item.subagent.toolRefs ? { toolRefs: [...item.subagent.toolRefs] } : {}),
    };
  return out;
}

/** listAgents order by kind (multi-agent-chat §8.1) — the SQL driver's CASE. */
const AGENT_KIND_ORDER: Record<string, number> = { persona: 0, custom: 1, participant: 2 };

/** A row copy the caller may mutate freely: the profile is nested, so a spread
 *  alone would hand out the stored object. */
function cloneAgent(a: Agent): Agent {
  const out: Agent = { ...a, autonomy: { ...a.autonomy } };
  if (a.toolRefs) out.toolRefs = [...a.toolRefs];
  if (a.profile) out.profile = JSON.parse(JSON.stringify(a.profile)) as Agent['profile'];
  return out;
}

export class MemoryStore implements Store {
  private readonly sessions = new Map<string, SessionState>();
  private readonly mcp = new Map<string, McpEntry>();
  private readonly settings = new Map<string, string>();
  // Projects, keyed by cwd — a SEPARATE key space from sessions. The session↔
  // project relationship lives as SessionRef.cwd (a LINK, never a key for
  // session state), exactly as in SqliteStore.
  private readonly projects = new Map<string, Project>();
  // Scoped memory (Phase 1.5), keyed by its own id — a STORE-LEVEL collection,
  // NOT per-session: user/project/org memory outlives any one session, so it
  // cannot live inside a SessionState. The session-scoped subset is addressed
  // by (scope='session', scopeKey=sessionId). This is what makes the cascade
  // EXEMPTION expressible: dropping a SessionState no longer drops its memory,
  // deleteSession/removeProject delete only the session/project-scoped rows.
  private readonly memoryItems = new Map<string, MemoryItem>();
  /** Cross-session corroboration (P3-M8b §5.3): memoryId → sessionId →
   *  observation. The NESTED map is the composite primary key
   *  (memory_id, session_id) of the SQLite table expressed in memory — one
   *  session votes once per item, so re-stating a fact in the same conversation
   *  overwrites its own vote instead of adding another. */
  private readonly observations = new Map<string, Map<string, MemoryObservation>>();
  /** v16 (memory-auto-apply): judged pairs keyed `"<smaller id> <larger id>"`,
   *  and the questions naby is waiting to ask. */
  private readonly pairVerdicts = new Map<string, MemoryPairVerdict>();
  /** v18 twin of `memory_items.injection_log` (memory-tiers R4). */
  private readonly injectionLog = new Map<string, { s: string; at: number }[]>();
  private readonly memoryQuestions = new Map<string, MemoryQuestion>();
  /** The AI-SDK engine's folded-payload summary, per session (session-context §2.3).
   *  A map of its own rather than a `SessionState` field for the same reason the
   *  SQL driver keeps it off `SessionRef`: it is payload-assembly state, and every
   *  reader of a session ref would otherwise carry it. */
  private readonly rollingSummaries = new Map<string, RollingSummary>();
  // Golden set (Phase 1.5 P15-04), keyed by its own id — a STORE-LEVEL
  // collection, DELIBERATELY separate from memoryItems: no injection/extraction
  // path reads it, which is what makes the excluded-from-learning invariant
  // structural, exactly as the golden_items table is separate in SqliteStore.
  private readonly goldenItems = new Map<string, GoldenItem>();
  // Owned harness (Phase 1.6 HP-01), keyed by its own id — a STORE-LEVEL
  // collection (never per-session): harness has no session scope and user/org
  // harness outlives any session, so it cannot live in a SessionState. This is
  // what makes the cascade EXEMPTION expressible — deleteSession never touches
  // it, removeProject drops only scope='project' rows for the cwd.
  private readonly harnessItems = new Map<string, HarnessItem>();
  // Tool-execution policy rules (Phase 2, M1), keyed by id. Store-level, never
  // per-session and never cascaded — like harness.
  private readonly policyRules = new Map<string, PolicyRule>();
  private policyIdCounter = 0;
  // naby agents (Phase 3, P3-M1), keyed by id. Store-level, global (no scope),
  // never per-session and never cascaded — like harness/policy.
  private readonly agents = new Map<string, Agent>();
  /** Session participant rows (multi-agent-chat §8.1), keyed `sessionId\u0000agentId`
   *  — the composite primary key of the SQLite table. */
  private readonly sessionParticipants = new Map<string, SessionParticipant>();
  /** Session composer drafts (device-handoff R11), keyed by session id. */
  private readonly sessionDrafts = new Map<string, SessionDraft>();
  /** Participant recommendations (multi-agent-chat §8.13), keyed by id. */
  private readonly recommendations = new Map<string, ParticipantRecommendation>();
  /** Recommendation analysis cursors, keyed by session id. */
  private readonly recommendationCursors = new Map<string, RecommendationCursor>();
  private recommendationCounter = 0;
  /** The eval-event ledger (P3-M5). A flat list: the meter always reads an
   *  agent's rows in time order, so an array beats a keyed map here. */
  private readonly evalEvents: EvalEvent[] = [];
  /** Reflection cursors (P3-M8a), keyed by session id. Store-level rather than
   *  inside SessionState only because it is deleted on exactly the same event —
   *  keeping it here makes the delete a single line and mirrors the table. */
  private readonly reflectionCursors = new Map<string, ReflectionCursor>();
  private agentIdCounter = 0;
  private closed = false;
  // v19 (memory-pages) — same semantics as SqliteStore's four tables.
  private readonly memoryPages = new Map<string, MemoryPage>();
  private readonly memberships = new Map<string, MemoryPageMembership>();
  private readonly journal: MemoryJournalEntry[] = [];
  private readonly revisions: MemoryRevision[] = [];
  private readonly actorStack: MemoryActorContext[] = [];
  private readonly embeddings = new Map<string, MemoryEmbedding>();

  constructor() {
    // memory-pages R40 — the same recorder SqliteStore installs.
    installMemoryRevisions(this);
  }

  /** Get (creating if absent) the state for a session. The same object identity
   * is returned across calls, so two different engines operating on one session
   * id share the exact same arrays/records. */
  private state(sessionId: string, providerId = ''): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      const now = Date.now();
      s = {
        ref: { sessionId, providerId, createdAt: now, lastUsedAt: now },
        messages: [],
        usage: [],
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  // -- sessions ------------------------------------------------------------

  createSession(providerId: string, title?: string, cwd?: string, opts?: { parentSessionId?: string }): SessionRef {
    const sessionId = mintSessionId();
    const s = this.state(sessionId, providerId);
    if (title !== undefined) s.ref.title = title;
    if (opts?.parentSessionId !== undefined) s.ref.parentSessionId = opts.parentSessionId;
    // cwd is the owning-project LINK, not a key: it does not change how
    // messages/memory/usage are stored (still under this session id only).
    if (cwd !== undefined) s.ref.cwd = cwd;
    return { ...s.ref };
  }

  getSession(sessionId: string): SessionRef | undefined {
    const s = this.sessions.get(sessionId);
    return s ? { ...s.ref } : undefined;
  }

  listSessions(): SessionRef[] {
    return [...this.sessions.values()]
      .map((s) => ({ ...s.ref }))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  touchSession(sessionId: string, providerId?: string): SessionRef {
    const s = this.state(sessionId, providerId ?? '');
    s.ref.lastUsedAt = Date.now();
    // Only overwritten when a new one is supplied: it records the LAST provider
    // that answered and is never a constraint on the session.
    if (providerId !== undefined) s.ref.providerId = providerId;
    return { ...s.ref };
  }

  deleteSessionByUser(sessionId: string): void {
    // No device sync on the in-memory driver.
    this.deleteSession(sessionId);
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    // The rolling summary describes messages that just went, so it goes too — the
    // SQL driver gets this for free (the columns live on the deleted row).
    this.rollingSummaries.delete(sessionId);
    // The reflection cursor is a bookmark into the transcript that just went, so
    // it goes too (P3-M8a). The eval-event LEDGER survives — invariant 4.
    this.reflectionCursors.delete(sessionId);
    // The session's participant roster goes too; the participants survive.
    this.forgetSessionParticipants(sessionId);
    // ...and its recommendations and their cursor (§8.13).
    this.forgetSessionRecommendations(sessionId);
    // ...and its unsent composer draft (device-handoff R11).
    this.sessionDrafts.delete(sessionId);
    // CASCADE EXEMPTION (phase-1_5-memory-contracts §2/§6): remove ONLY this
    // session's scope='session' memory. user/project/org rows have no session
    // owner and MUST survive a session delete.
    for (const [id, item] of this.memoryItems) {
      if (item.scope === 'session' && item.scopeKey === sessionId) {
        this.memoryItems.delete(id);
        this.observations.delete(id);
      }
    }
    // CORROBORATION CASCADE (P3-M8b §5.3): this session's vote on every SURVIVING
    // item goes too — evidence citing a transcript that no longer exists cannot
    // be checked. The items keep their value and status; an already-confirmed row
    // never reverts because its evidence shrank.
    this.forgetObservationsFromSession(sessionId);
    // HARNESS CASCADE EXEMPTION (phase-1_6-harness-contracts §2/§6): a session
    // delete NEVER touches harness. Harness has no session scope, so there is
    // deliberately no harnessItems removal here.
  }

  // -- messages ------------------------------------------------------------

  appendMessage(sessionId: string, msg: RuntimeMessage): void {
    this.state(sessionId).messages.push(stampMessageTime(msg));
  }

  getMessages(sessionId: string): RuntimeMessage[] {
    return [...this.state(sessionId).messages];
  }

  countMessages(sessionId: string): number {
    return this.state(sessionId).messages.length;
  }

  getUserMessages(sessionId: string): RuntimeMessage[] {
    return this.state(sessionId).messages.filter((m) => m.role === 'user');
  }

  getLastAssistantText(sessionId: string): string | undefined {
    const messages = this.state(sessionId).messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== 'assistant') continue;
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      if (text) return text;
    }
    return undefined;
  }

  stampTurnEnd(sessionId: string, turn: TurnStats): boolean {
    const messages = this.state(sessionId).messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (!msg || msg.role !== 'assistant') continue;
      // Replaced, not mutated in place: `getMessages` hands out the row objects
      // themselves, so mutating one would rewrite a list a caller already holds.
      messages[i] = { ...msg, turn };
      return true;
    }
    return false;
  }

  // -- memory --------------------------------------------------------------

  // Legacy session-scoped API — now the scope='session' view of memoryItems,
  // exactly as in SqliteStore (a working/user/confirmed row, confidence 1). The
  // two drivers must stay observationally identical (spike:f105 / SPIKE-07).

  setMemory(sessionId: string, key: string, value: string): void {
    this.state(sessionId); // ensure the session exists, as before
    this.writeMemoryItem({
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
    return this.findMemoryRow('session', sessionId, key)?.value;
  }

  getAllMemory(sessionId: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const item of this.memoryItems.values()) {
      if (item.scope === 'session' && item.scopeKey === sessionId) {
        out[item.key] = item.value;
      }
    }
    return out;
  }

  // -- scoped memory (Phase 1.5) -------------------------------------------

  private findMemoryRow(
    scope: MemoryScope,
    scopeKey: string,
    key: string,
  ): MemoryItem | undefined {
    for (const item of this.memoryItems.values()) {
      if (item.scope === scope && item.scopeKey === scopeKey && item.key === key) {
        return item;
      }
    }
    return undefined;
  }

  /** Shared upsert by (scope, scopeKey, key). Preserves id/createdAt on update,
   * bumps updatedAt. Stores a defensively-cloned item and returns a clone. */
  private writeMemoryItem(fields: {
    scope: MemoryScope;
    scopeKey: string;
    type: MemoryItem['type'];
    key: string;
    value: string;
    provenance: MemoryItem['provenance'];
    confidence: number;
    status: MemoryStatus;
    volatility?: MemoryVolatility;
    reviewState?: 'pending';
  }): MemoryItem {
    const now = Date.now();
    const existing = this.findMemoryRow(fields.scope, fields.scopeKey, fields.key);
    // v16 twin of the SQL CASE: a materially changed value clears `reviewedAt`.
    const keepReviewedAt =
      existing?.reviewedAt !== undefined && sameMemoryValue(existing.value, fields.value);
    const item: MemoryItem = {
      id: existing ? existing.id : mintMemoryId(),
      scope: fields.scope,
      scopeKey: fields.scopeKey,
      type: fields.type,
      key: fields.key,
      value: fields.value,
      provenance: { ...fields.provenance },
      confidence: fields.confidence,
      status: fields.status,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      // P3-M10: ACCESS HISTORY SURVIVES AN UPSERT. This method rebuilds the item
      // from scratch, so a field it forgets to carry over is silently erased —
      // whereas the SQL driver's UPDATE simply does not name the column and
      // therefore keeps it. Re-stating a fact you already knew is not a reason to
      // forget when it was last used, and losing the stamp here (and only here)
      // would make the two drivers disagree about staleness.
      ...(existing?.lastInjectedAt !== undefined
        ? { lastInjectedAt: existing.lastInjectedAt }
        : {}),
      // P3-M13: the same rule, for the three other columns the SQL UPDATE does
      // not name. Strength is EARNED (by being injected) and supersession is
      // STAMPED (by `supersedeMemory`), so neither may be reset by a caller
      // merely re-asserting the fact.
      ...(existing?.supersededAt !== undefined ? { supersededAt: existing.supersededAt } : {}),
      ...(existing?.supersededBy !== undefined ? { supersededBy: existing.supersededBy } : {}),
      ...(existing?.supersededReason !== undefined
        ? { supersededReason: existing.supersededReason }
        : {}),
      ...(fields.volatility ? { volatility: fields.volatility } : {}),
      strength: existing?.strength ?? 1,
      ...(fields.reviewState ? { reviewState: fields.reviewState } : {}),
      ...(keepReviewedAt ? { reviewedAt: existing!.reviewedAt } : {}),
      // v18 (memory-tiers): the tier columns the SQL UPDATE does not name are
      // kept — except that writing an ARCHIVED key again brings the memory back
      // into use: unarchived, tier re-entered (the SQL CASE's twin).
      ...(existing && existing.archivedAt === undefined
        ? {
            ...(existing.tier ? { tier: existing.tier } : {}),
            ...(existing.tierSince !== undefined ? { tierSince: existing.tierSince } : {}),
          }
        : {}),
      ...(existing?.anchorOrigin ? { anchorOrigin: existing.anchorOrigin } : {}),
      ...(existing?.anchorBlocked ? { anchorBlocked: true } : {}),
      ...(existing?.anchorCandidate ? { anchorCandidate: true } : {}),
      ...(existing?.pinRequested ? { pinRequested: true } : {}),
    };
    this.memoryItems.set(item.id, item);
    this.syncMemoryTier(item, now);
    return cloneMemory(item);
  }

  /** v18 twin of SqliteStore.syncMemoryTier (memory-tiers R1). */
  private syncMemoryTier(item: MemoryItem, at: number): void {
    if (item.status === 'confirmed') {
      if (item.tier === undefined) {
        item.tier = initialMemoryTier(item);
        item.tierSince = Math.trunc(at);
      }
    } else if (item.tier !== undefined && item.tier !== 'anchored') {
      delete item.tier;
      delete item.tierSince;
    }
  }

  /** Upsert one session's observation (the SQL ON CONFLICT's twin). */
  private observe(memoryId: string, sessionId: string, at: number, createdFrom?: string, stated = false): void {
    let bySession = this.observations.get(memoryId);
    if (!bySession) {
      bySession = new Map<string, MemoryObservation>();
      this.observations.set(memoryId, bySession);
    }
    const prior = bySession.get(sessionId);
    const observation: MemoryObservation = { memoryId, sessionId, observedAt: Math.trunc(at) };
    if (createdFrom !== undefined) observation.createdFrom = createdFrom;
    if (stated || prior?.stated) observation.stated = true;
    bySession.set(sessionId, observation);
  }

  putMemory(req: MemoryWriteRequest): MemoryItem {
    const existing = this.findMemoryRow(req.scope, req.scopeKey, req.key);
    const decision = decideMemoryWrite(req, existing);
    if (decision.behavior === 'deny') {
      throw new Error(`memory write denied: ${decision.reason}`);
    }
    const valueChanged = existing ? !sameMemoryValue(existing.value, req.value) : false;
    // v18 (memory-tiers R18): the twin of SqliteStore's anchored guard.
    if (existing && existing.tier === 'anchored' && existing.archivedAt === undefined) {
      if (valueChanged) throw new Error('memory write denied: an anchored memory is changed only by a person');
      if (req.provenance.sessionId && existing.supersededAt === undefined) {
        this.observe(existing.id, req.provenance.sessionId, Date.now(), req.provenance.createdFrom, isStatedProvenance(req.provenance));
      }
      return cloneMemory(existing);
    }
    const saved = this.writeMemoryItem({
      scope: req.scope,
      scopeKey: req.scopeKey,
      type: req.type,
      key: req.key,
      value: req.value,
      provenance: req.provenance,
      confidence: req.confidence,
      status: decision.status,
      ...(req.volatility ? { volatility: req.volatility } : {}),
      ...(req.reviewState === 'pending' ? { reviewState: 'pending' as const } : {}),
    });

    // A SUPERSEDED ROW THAT IS RE-CLAIMED COMES BACK (P3-M13a §3.1) — only when
    // the value materially changed. See SqliteStore.putMemory for why the
    // asymmetry, and note that the condition is the SAME `valueChanged` the
    // corroboration reset uses, so the two cannot drift apart.
    if (existing && valueChanged && saved.supersededAt !== undefined) {
      const live = this.memoryItems.get(saved.id);
      if (live) {
        delete live.supersededAt;
        delete live.supersededBy;
        delete live.supersededReason;
      }
      delete saved.supersededAt;
      delete saved.supersededBy;
      delete saved.supersededReason;
    }

    // CORROBORATION (P3-M8b §5.3), recorded by the STORE so the reflection pass
    // and `naby_remember` fill one pool and neither can forget to. Both an
    // 'allow' and a 'hold' count — a held row still is this session asserting the
    // fact. Observationally identical to SqliteStore.
    //
    // P3-M13a: NOT for a row that is still superseded — evidence must not
    // accumulate for a belief the agent has already replaced.
    if (req.provenance.sessionId && saved.supersededAt === undefined) {
      // A materially different value is a NEW claim, so the old sessions' votes
      // for the old claim are cleared: the count always means "distinct sessions
      // that agree with what this row says now".
      if (valueChanged) {
        this.observations.delete(saved.id);
        this.injectionLog.delete(saved.id);
      }
      // Keyed by session id, so one conversation votes once however often it
      // repeats itself — the composite primary key, expressed as a nested map.
      this.observe(
        saved.id,
        req.provenance.sessionId,
        Date.now(),
        req.provenance.createdFrom,
        isStatedProvenance(req.provenance),
      );
    }
    return saved;
  }

  // -- cross-session corroboration (Phase 3 P3-M8b) -------------------------

  getMemoryById(id: string): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    return item ? cloneMemory(item) : undefined;
  }

  corroborateMemory(
    id: string,
    sessionId: string,
    opts?: { createdFrom?: string; at?: number; stated?: boolean },
  ): boolean {
    if (!id || !sessionId) return false;
    const item = this.memoryItems.get(id);
    // Refuses a superseded row, exactly as SqliteStore does: evidence must not
    // accumulate behind a belief that has already been replaced.
    if (!item || item.supersededAt !== undefined) return false;
    this.observe(id, sessionId, opts?.at ?? Date.now(), opts?.createdFrom, opts?.stated === true);
    return true;
  }

  getMemoryCorroboration(memoryIds: readonly string[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const id of memoryIds) {
      const n = this.observations.get(id)?.size ?? 0;
      // Absent rather than 0 for an unobserved item, exactly as the SQL GROUP BY
      // returns no row for one.
      if (n > 0) out[id] = n;
    }
    return out;
  }

  listCorroboratedProposed(threshold: number): MemoryItem[] {
    const min = Math.max(1, Math.trunc(threshold));
    const rows: { item: MemoryItem; n: number }[] = [];
    for (const item of this.memoryItems.values()) {
      if (item.status !== 'proposed') continue;
      // P3-M13a: a replaced proposal is not a promotion candidate — the same
      // `superseded_at IS NULL` clause the SQL driver applies.
      if (item.supersededAt !== undefined) continue;
      if (item.archivedAt !== undefined) continue;
      const n = this.observations.get(item.id)?.size ?? 0;
      if (n >= min) rows.push({ item, n });
    }
    rows.sort((a, b) => b.n - a.n || b.item.updatedAt - a.item.updatedAt);
    return rows.map((r) => cloneMemory(r.item));
  }

  /** Drop every observation of these memory ids — the cascade that follows a
   *  memory item out of the store. */
  private forgetObservationsOf(memoryIds: Iterable<string>): void {
    for (const id of memoryIds) this.observations.delete(id);
  }

  /** Drop one session's vote on every memory item (P3-M8b §5.3). The items
   *  themselves survive: only the evidence that pointed at a transcript which no
   *  longer exists goes. */
  private forgetObservationsFromSession(sessionId: string): void {
    for (const [memoryId, bySession] of this.observations) {
      bySession.delete(sessionId);
      if (bySession.size === 0) this.observations.delete(memoryId);
    }
  }

  /** The scoped read FILTER, shared by `getScopedMemory` and
   *  `countScopedMemory` so a page and its total can never disagree — the
   *  in-memory twin of sqlite-store's `scopedMemoryFilter`. */
  private matchesScopedQuery(
    item: MemoryItem,
    scope: MemoryScope,
    scopeKey: string,
    opts?: ScopedMemoryQuery,
  ): boolean {
    if (item.scope !== scope || item.scopeKey !== scopeKey) return false;
    if (opts?.status && item.status !== opts.status) return false;
    if (opts?.type && item.type !== opts.type) return false;
    if (opts?.search && !memoryMatchesSearch(item, opts.search)) return false;
    // The KEY NAMESPACE filter — a prefix on the key alone, deliberately not the
    // key-or-value substring `search` applies (see `ScopedMemoryQuery.keyPrefix`).
    if (opts?.keyPrefix && !item.key.startsWith(opts.keyPrefix)) return false;
    if (typeof opts?.staleBefore === 'number') {
      // The same two conditions the SQL WHERE applies: confirmed, and last access
      // (lastInjectedAt, falling back to updatedAt) before the strength-shifted
      // cutoff.
      if (item.status !== 'confirmed') return false;
      // memory-tiers R18: an anchored row does not decay.
      if (item.tier === 'anchored') return false;
      if (!isStaleAgainstCutoff(item, opts.staleBefore, opts.staleWindowMs)) return false;
    }
    if (typeof opts?.superseded === 'boolean') {
      if ((item.supersededAt !== undefined) !== opts.superseded) return false;
    }
    if (opts?.tier && item.tier !== opts.tier) return false;
    // v18 (memory-tiers R11): archived rows only when asked for.
    if ((item.archivedAt !== undefined) !== (opts?.archived === true)) return false;
    return true;
  }

  getScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: ScopedMemoryQuery,
  ): MemoryItem[] {
    const out: MemoryItem[] = [];
    for (const item of this.memoryItems.values()) {
      if (!this.matchesScopedQuery(item, scope, scopeKey, opts)) continue;
      out.push(cloneMemory(item));
    }
    // Relevance-agnostic (createdAt asc), as SqliteStore; ranking is the
    // injection step's job, not the store's.
    out.sort((a, b) => a.createdAt - b.createdAt);
    // Windowed only when a page was asked for — the same condition as the SQL
    // driver, so an un-paged call returns the identical array it always did.
    if (typeof opts?.limit !== 'number') return out;
    const offset = typeof opts.offset === 'number' ? Math.max(0, Math.trunc(opts.offset)) : 0;
    return out.slice(offset, offset + Math.max(0, Math.trunc(opts.limit)));
  }

  countScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: Omit<ScopedMemoryQuery, 'limit' | 'offset'>,
  ): number {
    let n = 0;
    for (const item of this.memoryItems.values()) {
      if (this.matchesScopedQuery(item, scope, scopeKey, opts)) n += 1;
    }
    return n;
  }

  listStaleConfirmedMemory(
    before: number,
    opts?: { limit?: number; windowMs?: number },
  ): MemoryItem[] {
    const rows: MemoryItem[] = [];
    for (const item of this.memoryItems.values()) {
      if (item.status !== 'confirmed') continue;
      if (item.archivedAt !== undefined || item.tier === 'anchored') continue;
      if (!isStaleAgainstCutoff(item, before, opts?.windowMs)) continue;
      rows.push(cloneMemory(item));
    }
    // Oldest access first, as SqliteStore.
    rows.sort(
      (a, b) => (a.lastInjectedAt ?? a.updatedAt) - (b.lastInjectedAt ?? b.updatedAt),
    );
    return typeof opts?.limit === 'number'
      ? rows.slice(0, Math.max(0, Math.trunc(opts.limit)))
      : rows;
  }

  confirmMemory(id: string): void {
    const item = this.memoryItems.get(id);
    if (!item || item.status === 'confirmed') return;
    const now = Date.now();
    item.status = 'confirmed';
    item.updatedAt = now;
    // AND THE TRUST TIER, the same promotion the SQL driver makes and for the
    // same reason `editMemory` gives: confirming without editing is the user
    // saying the claim is right as written, which is what the `user` tier means.
    // A row they vouched for must be able to outrank one nobody said.
    item.provenance = { ...item.provenance, source: 'user' };
    // v16: a person's yes also settles a pending review.
    delete item.reviewState;
    // P3-M10 §2.1: a confirm IS an access — a person just read the row and said
    // yes. Stamped in the same step as the status, exactly as the SQL driver
    // does it in one UPDATE.
    item.lastInjectedAt = now;
    this.syncMemoryTier(item, now);
  }

  updateMemoryValue(id: string, value: string, at: number = Date.now()): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    if (!item) return undefined;
    const now = Math.trunc(at);
    // Asked BEFORE the write, while the old value is still there — the same
    // `sameMemoryValue` test putMemory applies (P3-M8b §5.3).
    const changed = !sameMemoryValue(item.value, value);
    if (changed) delete item.summary;
    item.value = value;
    // The user typed this sentence themselves, which is what the `user` tier
    // means (§3). The promotion is why an edited row can outrank the
    // artifact-tier write it replaced.
    item.provenance = { ...item.provenance, source: 'user' };
    item.updatedAt = now;
    item.lastInjectedAt = now;
    // A new claim needs new evidence; a whitespace fix is the same claim.
    if (changed) this.observations.delete(id);
    if (changed) this.injectionLog.delete(id);
    // v16 (R14): and a claim no model has compared yet.
    if (changed) delete item.reviewedAt;
    return cloneMemory(item);
  }

  markMemoriesInjected(
    ids: readonly string[],
    at: number = Date.now(),
    opts?: { sessionId?: string },
  ): void {
    // Empty is a genuine no-op — see the Store interface: injection runs every
    // turn and a turn that injected nothing must touch nothing.
    if (ids.length === 0) return;
    const now = Math.trunc(at);
    const dayStart = startOfLocalDay(now);
    for (const id of ids) {
      const item = this.memoryItems.get(id);
      // Silently skips an id that no longer exists, exactly as the SQL UPDATE's
      // `WHERE id IN (...)` matches no row for one.
      if (!item) continue;
      // P3-M13b + memory-tiers R10: selection is rehearsal, at most once per
      // local day — the twin of the SQL CASE, reading the OLD stamp.
      if (item.lastInjectedAt === undefined || item.lastInjectedAt < dayStart) {
        item.strength = Math.min(STRENGTH_CAP, (item.strength ?? 1) + 1);
      }
      item.lastInjectedAt = now;
      // memory-tiers R4: first injection per session, short rows only.
      if (opts?.sessionId && item.tier === 'short') {
        const log = this.injectionLog.get(id) ?? [];
        if (!log.some((e) => e.s === opts.sessionId) && log.length < 8) {
          log.push({ s: opts.sessionId, at: now });
          this.injectionLog.set(id, log);
        }
      }
    }
  }

  // -- memory tiers (memory-tiers.md) — SqliteStore's twin -----------------

  setMemoryTierState(id: string, patch: MemoryTierPatch): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    if (!item) return undefined;
    if (patch.tier !== undefined) {
      if (patch.tier === null) delete item.tier;
      else item.tier = patch.tier;
    }
    if (patch.tierSince !== undefined) item.tierSince = Math.trunc(patch.tierSince);
    if (patch.anchorOrigin !== undefined) {
      if (patch.anchorOrigin === null) delete item.anchorOrigin;
      else item.anchorOrigin = patch.anchorOrigin;
    }
    const flag = (key: 'anchorBlocked' | 'anchorCandidate' | 'pinRequested', v: boolean | undefined) => {
      if (v === undefined) return;
      if (v) item[key] = true;
      else delete item[key];
    };
    flag('anchorBlocked', patch.anchorBlocked);
    flag('anchorCandidate', patch.anchorCandidate);
    flag('pinRequested', patch.pinRequested);
    return cloneMemory(item);
  }

  listTieredMemory(opts?: { tier?: MemoryTier; archived?: boolean }): MemoryItem[] {
    return [...this.memoryItems.values()]
      .filter(
        (m) =>
          m.status === 'confirmed' &&
          m.supersededAt === undefined &&
          (m.archivedAt !== undefined) === (opts?.archived === true) &&
          (!opts?.tier || m.tier === opts.tier),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneMemory);
  }

  getMemoryTierEvidence(ids: readonly string[]): Record<string, MemoryTierEvidence> {
    const out: Record<string, MemoryTierEvidence> = {};
    for (const id of ids) {
      const obs = this.observations.get(id);
      const inj = this.injectionLog.get(id);
      if (!obs?.size && !inj?.length) continue;
      out[id] = {
        observations: [...(obs?.values() ?? [])].map((o) => ({
          sessionId: o.sessionId,
          at: o.observedAt,
          stated: o.stated === true,
        })),
        injections: (inj ?? []).map((e) => ({ sessionId: e.s, at: e.at })),
      };
    }
    return out;
  }

  archiveMemory(ids: readonly string[], at: number = Date.now()): number {
    let n = 0;
    for (const id of ids) {
      const item = this.memoryItems.get(id);
      if (!item || item.archivedAt !== undefined || item.tier === 'anchored') continue;
      item.archivedAt = Math.trunc(at);
      n += 1;
    }
    return n;
  }

  restoreMemory(id: string, at: number = Date.now()): boolean {
    const item = this.memoryItems.get(id);
    if (!item || item.archivedAt === undefined) return false;
    const now = Math.trunc(at);
    delete item.archivedAt;
    item.tier = 'long';
    item.tierSince = now;
    item.lastInjectedAt = now;
    return true;
  }

  listMemoryToPurge(archivedBefore: number, supersededBefore: number): MemoryItem[] {
    return [...this.memoryItems.values()]
      .filter(
        (m) =>
          (m.archivedAt !== undefined && m.archivedAt <= archivedBefore) ||
          (m.supersededAt !== undefined && m.supersededAt <= supersededBefore),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(cloneMemory);
  }

  supersedeMemory(
    oldId: string,
    newId: string,
    at: number = Date.now(),
    reason?: MemorySupersededReason,
  ): boolean {
    if (!oldId || !newId || oldId === newId) return false;
    const older = this.memoryItems.get(oldId);
    if (!older || older.supersededAt !== undefined) return false;
    const newer = this.memoryItems.get(newId);
    if (!newer) return false;
    // The volatility guard of §3.1, identical to SqliteStore's: a transient fact
    // never retires a stable (or untagged) one.
    if (newer.volatility === 'transient' && older.volatility !== 'transient') return false;
    // memory-tiers R18, identical to SqliteStore's.
    if (older.tier === 'anchored' && reason !== 'question') return false;
    older.supersededAt = Math.trunc(at);
    older.supersededBy = newId;
    if (reason) older.supersededReason = reason;
    else delete older.supersededReason;
    this.closeQuestionsNaming(oldId);
    return true;
  }

  /** Close every OPEN question naming this memory (R25) — SqliteStore's twin. */
  private closeQuestionsNaming(memoryId: string): void {
    for (const q of this.memoryQuestions.values()) {
      if (q.status === 'open' && (q.aId === memoryId || q.bId === memoryId)) q.status = 'closed';
    }
  }

  revertSupersession(id: string, at: number = Date.now()): boolean {
    const item = this.memoryItems.get(id);
    if (!item || item.supersededAt === undefined) return false;
    delete item.supersededAt;
    delete item.supersededBy;
    delete item.supersededReason;
    // A person just chose this row — the same access stamp `confirmMemory` makes,
    // and for the same reason.
    item.lastInjectedAt = Math.trunc(at);
    return true;
  }

  deleteMemory(sel: MemoryDeleteSelector): void {
    // Observations follow their item out (P3-M8b §5.3).
    if ('id' in sel) {
      this.memoryItems.delete(sel.id);
      this.observations.delete(sel.id);
      this.injectionLog.delete(sel.id);
      this.forgetMemoryReviewOf(sel.id);
      return;
    }
    const source: TrustTier = sel.source;
    for (const [id, item] of this.memoryItems) {
      if (item.provenance.source !== source) continue;
      if (sel.sessionId !== undefined && item.provenance.sessionId !== sel.sessionId)
        continue;
      this.memoryItems.delete(id);
      this.observations.delete(id);
      this.forgetMemoryReviewOf(id);
    }
  }

  /** v16: a deleted row's verdicts go and its open questions close (R25). */
  private forgetMemoryReviewOf(id: string): void {
    for (const key of [...this.pairVerdicts.keys()]) {
      const v = this.pairVerdicts.get(key)!;
      if (v.aId === id || v.bId === id) this.pairVerdicts.delete(key);
    }
    this.closeQuestionsNaming(id);
  }

  // -- memory review (memory-auto-apply) — SqliteStore's twin ---------------

  listPendingReviewMemory(opts?: { sessionId?: string; limit?: number }): MemoryItem[] {
    const sessionId = opts?.sessionId ?? '';
    const rows = [...this.memoryItems.values()]
      .filter((m) => m.reviewState === 'pending' && m.supersededAt === undefined)
      .sort((a, b) => {
        const own = Number(b.provenance.sessionId === sessionId) - Number(a.provenance.sessionId === sessionId);
        return own !== 0 ? own : a.createdAt - b.createdAt;
      })
      .map(cloneMemory);
    return typeof opts?.limit === 'number' ? rows.slice(0, Math.max(0, Math.trunc(opts.limit))) : rows;
  }

  settleMemoryReview(
    id: string,
    outcome: { status: MemoryStatus; at?: number },
  ): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    if (!item) return undefined;
    item.status =
      outcome.status === 'confirmed' && item.provenance.source === 'external' ? 'proposed' : outcome.status;
    delete item.reviewState;
    item.reviewedAt = Math.trunc(outcome.at ?? Date.now());
    this.syncMemoryTier(item, item.reviewedAt);
    return cloneMemory(item);
  }

  markMemoryReviewed(ids: readonly string[], at: number = Date.now()): void {
    for (const id of ids) {
      const item = this.memoryItems.get(id);
      if (item) item.reviewedAt = Math.trunc(at);
    }
  }

  listMemoryToSummarize(limit: number, minChars: number, minLineBreaks: number): MemoryItem[] {
    const n = Math.max(0, Math.trunc(limit));
    return [...this.memoryItems.values()]
      .filter(
        (m) =>
          m.reviewState === undefined &&
          m.summary === undefined &&
          m.archivedAt === undefined &&
          m.provenance.source !== 'external' &&
          (m.value.length > minChars || m.value.split('\n').length > minLineBreaks),
      )
      .sort(
        (a, b) =>
          Number(a.supersededAt !== undefined) - Number(b.supersededAt !== undefined) ||
          Number(a.status !== 'proposed') - Number(b.status !== 'proposed') ||
          b.updatedAt - a.updatedAt,
      )
      .slice(0, n)
      .map(cloneMemory);
  }

  setMemorySummary(id: string, summary: string): void {
    const item = this.memoryItems.get(id);
    if (item) item.summary = summary;
  }

  listUnreviewedMemory(limit: number): MemoryItem[] {
    const n = Math.max(0, Math.trunc(limit));
    return [...this.memoryItems.values()]
      .filter(
        (m) =>
          m.status === 'confirmed' &&
          m.reviewedAt === undefined &&
          m.reviewState === undefined &&
          m.supersededAt === undefined &&
          m.archivedAt === undefined &&
          !m.key.startsWith('style/'),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, n)
      .map(cloneMemory);
  }

  reviseMemoryValue(
    id: string,
    value: string,
    provenance: MemoryProvenance,
    at: number = Date.now(),
  ): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    if (!item) return undefined;
    const now = Math.trunc(at);
    const changed = !sameMemoryValue(item.value, value);
    if (changed) delete item.summary;
    item.value = value;
    // Only the fields the SQL twin writes; the reservation (`supersedes`) is kept.
    const next: MemoryProvenance = { source: provenance.source };
    if (provenance.sessionId !== undefined) next.sessionId = provenance.sessionId;
    if (provenance.basis !== undefined) next.basis = provenance.basis;
    if (provenance.createdFrom !== undefined) next.createdFrom = provenance.createdFrom;
    if (item.provenance.supersedes !== undefined) next.supersedes = item.provenance.supersedes;
    if (provenance.evidenceQuote !== undefined) next.evidenceQuote = provenance.evidenceQuote;
    if (provenance.basisKind !== undefined) next.basisKind = provenance.basisKind;
    item.provenance = next;
    item.updatedAt = now;
    item.reviewedAt = now;
    if (changed) this.observations.delete(id);
    if (changed) this.injectionLog.delete(id);
    return cloneMemory(item);
  }

  patchMemoryProvenance(id: string, patch: Partial<MemoryProvenance>): MemoryItem | undefined {
    const item = this.memoryItems.get(id);
    if (!item) return undefined;
    item.provenance = { ...item.provenance, ...patch };
    return cloneMemory(item);
  }

  absorbMemoryEvidence(fromId: string, intoId: string): void {
    if (!fromId || !intoId || fromId === intoId) return;
    const from = this.observations.get(fromId);
    if (from) {
      let into = this.observations.get(intoId);
      if (!into) {
        into = new Map<string, MemoryObservation>();
        this.observations.set(intoId, into);
      }
      for (const [sessionId, obs] of from) {
        const kept = into.get(sessionId);
        if (!kept) into.set(sessionId, { ...obs, memoryId: intoId });
        else if (obs.stated && !kept.stated) into.set(sessionId, { ...kept, stated: true });
      }
    }
    const a = this.memoryItems.get(fromId);
    const b = this.memoryItems.get(intoId);
    if (a && b) b.strength = Math.max(b.strength ?? 1, a.strength ?? 1);
  }

  queueProposedForReview(opts: { source: TrustTier; since: number }): number {
    let n = 0;
    for (const item of this.memoryItems.values()) {
      if (
        item.status === 'proposed' &&
        item.provenance.source === opts.source &&
        item.createdAt >= opts.since &&
        item.supersededAt === undefined &&
        item.reviewState === undefined
      ) {
        item.reviewState = 'pending';
        n += 1;
      }
    }
    return n;
  }

  getMemoryPairVerdict(aId: string, bId: string): MemoryPairVerdict | undefined {
    const stored = this.pairVerdicts.get(aId < bId ? `${aId} ${bId}` : `${bId} ${aId}`);
    if (!stored) return undefined;
    return stored.aId === aId
      ? { ...stored }
      : {
          aId,
          bId,
          aUpdatedAt: stored.bUpdatedAt,
          bUpdatedAt: stored.aUpdatedAt,
          relation: stored.relation,
          judgedAt: stored.judgedAt,
        };
  }

  putMemoryPairVerdict(verdict: MemoryPairVerdict): void {
    if (!verdict.aId || !verdict.bId || verdict.aId === verdict.bId) return;
    const ordered: MemoryPairVerdict =
      verdict.aId < verdict.bId
        ? { ...verdict }
        : {
            aId: verdict.bId,
            bId: verdict.aId,
            aUpdatedAt: verdict.bUpdatedAt,
            bUpdatedAt: verdict.aUpdatedAt,
            relation: verdict.relation,
            judgedAt: verdict.judgedAt,
          };
    this.pairVerdicts.set(`${ordered.aId} ${ordered.bId}`, ordered);
  }

  putMemoryQuestion(input: MemoryQuestionInput): MemoryQuestion {
    for (const q of this.memoryQuestions.values()) {
      if (q.status !== 'open' || q.kind !== input.kind) continue;
      const same =
        input.kind === 'conflict'
          ? (q.aId === input.aId && q.bId === input.bId) || (q.aId === input.bId && q.bId === input.aId)
          : q.aId === input.aId;
      if (same) return { ...q };
    }
    const q: MemoryQuestion = {
      id: mintMemoryId(),
      kind: input.kind,
      aId: input.aId,
      ...(input.bId ? { bId: input.bId } : {}),
      ...(input.candidate ? { candidate: { ...input.candidate } } : {}),
      createdAt: Math.trunc(input.createdAt ?? Date.now()),
      status: 'open',
      shownCount: 0,
    };
    this.memoryQuestions.set(q.id, q);
    return { ...q };
  }

  getMemoryQuestion(id: string): MemoryQuestion | undefined {
    const q = this.memoryQuestions.get(id);
    return q ? { ...q } : undefined;
  }

  listMemoryQuestions(opts?: { status?: MemoryQuestionStatus }): MemoryQuestion[] {
    return [...this.memoryQuestions.values()]
      .filter((q) => !opts?.status || q.status === opts.status)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((q) => ({ ...q }));
  }

  updateMemoryQuestion(
    id: string,
    patch: Partial<Pick<MemoryQuestion, 'status' | 'answer' | 'answeredAt' | 'shownCount' | 'snoozedUntil'>>,
  ): MemoryQuestion | undefined {
    const q = this.memoryQuestions.get(id);
    if (!q) return undefined;
    Object.assign(q, patch);
    if (patch.snoozedUntil === undefined && 'snoozedUntil' in patch) delete q.snoozedUntil;
    return { ...q };
  }

  // -- memory pages, journal, revisions (memory-pages, schema v19) ---------

  listMemoryPages(opts?: { scope?: MemoryScope; scopeKey?: string; category?: string; archived?: boolean }): MemoryPage[] {
    return [...this.memoryPages.values()]
      .filter((p) => (opts?.archived ? p.archivedAt !== undefined : p.archivedAt === undefined))
      .filter((p) => !opts?.scope || p.scope === opts.scope)
      .filter((p) => opts?.scopeKey === undefined || p.scopeKey === opts.scopeKey)
      .filter((p) => !opts?.category || p.category === opts.category)
      .sort(
        (a, b) =>
          a.category.localeCompare(b.category) ||
          a.title.toLowerCase().localeCompare(b.title.toLowerCase()) ||
          a.id.localeCompare(b.id),
      )
      .map((p) => ({ ...p, aliases: [...p.aliases] }));
  }

  getMemoryPage(id: string): MemoryPage | undefined {
    const p = this.memoryPages.get(id);
    return p ? { ...p, aliases: [...p.aliases] } : undefined;
  }

  putMemoryPage(input: MemoryPageInput): MemoryPage {
    validatePageInput(input);
    const at = Math.trunc(input.at ?? Date.now());
    for (const p of this.memoryPages.values()) {
      if (
        p.id !== input.id &&
        p.archivedAt === undefined &&
        p.category === input.category &&
        p.scope === input.scope &&
        p.scopeKey === input.scopeKey &&
        p.slug === input.slug
      ) {
        throw new Error(`memory page slug '${input.slug}' is already used in ${input.category}`);
      }
    }
    const existing = input.id ? this.memoryPages.get(input.id) : undefined;
    if (input.id && !existing) throw new Error(`no memory page ${input.id}`);
    const keep = <K extends keyof MemoryPage & keyof MemoryPageInput>(k: K): MemoryPage[K] | undefined => {
      if (k in input) {
        const v = input[k];
        return (v === '' ? undefined : v) as MemoryPage[K] | undefined;
      }
      return existing?.[k];
    };
    const page: MemoryPage = {
      id: existing?.id ?? mintMemoryId(),
      category: input.category,
      slug: input.slug,
      title: input.title,
      aliases: [...(input.aliases ?? existing?.aliases ?? [])],
      scope: input.scope,
      scopeKey: input.scopeKey,
      origin: input.origin ?? existing?.origin ?? 'naby',
      userCreated: input.userCreated ?? existing?.userCreated ?? false,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      ...(existing?.archivedAt !== undefined ? { archivedAt: existing.archivedAt } : {}),
    };
    for (const k of ['description', 'userNote', 'importedBody', 'importRef', 'importSha256', 'importedAt'] as const) {
      const v = keep(k);
      if (v !== undefined) (page as Record<string, unknown>)[k] = v;
    }
    this.memoryPages.set(page.id, page);
    return this.getMemoryPage(page.id)!;
  }

  setMemoryPageArchived(id: string, archivedAt: number | undefined): MemoryPage | undefined {
    const p = this.memoryPages.get(id);
    if (!p) return undefined;
    if (archivedAt === undefined) delete p.archivedAt;
    else {
      p.archivedAt = Math.trunc(archivedAt);
      for (const m of this.memberships.values()) if (m.pageId === id) delete m.pageId;
    }
    p.updatedAt = Math.trunc(archivedAt ?? Date.now());
    return this.getMemoryPage(id);
  }

  deleteMemoryPage(id: string): void {
    for (const m of this.memberships.values()) if (m.pageId === id) delete m.pageId;
    this.memoryPages.delete(id);
  }

  setMemoryPageOf(memoryIds: readonly string[], pageId: string | undefined): void {
    for (const id of memoryIds) {
      const m = this.memberships.get(id) ?? { memoryId: id, brief: 'auto' as MemoryBriefMode };
      if (pageId) m.pageId = pageId;
      else delete m.pageId;
      this.memberships.set(id, m);
    }
  }

  setMemoryBrief(memoryId: string, mode: MemoryBriefMode): void {
    const m = this.memberships.get(memoryId) ?? { memoryId, brief: 'auto' as MemoryBriefMode };
    m.brief = mode;
    this.memberships.set(memoryId, m);
  }

  listMemoryMemberships(memoryIds?: readonly string[]): MemoryPageMembership[] {
    const all = [...this.memberships.values()];
    const picked = memoryIds ? all.filter((m) => memoryIds.includes(m.memoryId)) : all;
    return picked.map((m) => ({ ...m }));
  }

  appendMemoryJournal(entry: MemoryJournalInput): MemoryJournalEntry {
    const e: MemoryJournalEntry = {
      ...entry,
      id: mintMemoryId(),
      at: Math.trunc(entry.at),
      pageIds: [...entry.pageIds],
      memoryIds: [...entry.memoryIds],
      origin: entry.origin ?? 'naby',
    };
    this.journal.push(e);
    return { ...e };
  }

  listMemoryJournal(opts?: { day?: string; pageId?: string; since?: number; limit?: number }): MemoryJournalEntry[] {
    const out = this.journal
      .filter((e) => !opts?.day || e.day === opts.day)
      .filter((e) => opts?.since === undefined || e.at >= opts.since)
      .filter((e) => !opts?.pageId || e.pageIds.includes(opts.pageId))
      .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
      .map((e) => ({ ...e }));
    return opts?.limit !== undefined ? out.slice(0, opts.limit) : out;
  }

  deleteMemoryJournal(id: string): void {
    const i = this.journal.findIndex((e) => e.id === id);
    if (i >= 0) this.journal.splice(i, 1);
  }

  appendMemoryRevision(rev: MemoryRevisionInput): MemoryRevision {
    const r: MemoryRevision = {
      id: mintMemoryId(),
      at: Math.trunc(rev.at ?? Date.now()),
      targetKind: rev.targetKind,
      targetId: rev.targetId,
      op: rev.op,
      actor: rev.actor,
      ...(rev.reason ? { reason: rev.reason } : {}),
      ...(rev.sessionId ? { sessionId: rev.sessionId } : {}),
      ...(rev.groupId ? { groupId: rev.groupId } : {}),
      ...(rev.before ? { before: structuredClone(rev.before) } : {}),
      ...(rev.after ? { after: structuredClone(rev.after) } : {}),
    };
    this.revisions.push(r);
    return structuredClone(r);
  }

  listMemoryRevisions(opts?: {
    targetKind?: MemoryRevisionTarget;
    targetIds?: readonly string[];
    groupId?: string;
    since?: number;
    limit?: number;
  }): MemoryRevision[] {
    const out: MemoryRevision[] = [];
    for (let i = this.revisions.length - 1; i >= 0; i -= 1) {
      const r = this.revisions[i]!;
      if (opts?.targetKind && r.targetKind !== opts.targetKind) continue;
      if (opts?.targetIds && !opts.targetIds.includes(r.targetId)) continue;
      if (opts?.groupId && r.groupId !== opts.groupId) continue;
      if (opts?.since !== undefined && r.at < opts.since) continue;
      out.push(structuredClone(r));
    }
    out.sort((a, b) => b.at - a.at);
    return opts?.limit !== undefined ? out.slice(0, opts.limit) : out;
  }

  getMemoryRevision(id: string): MemoryRevision | undefined {
    const r = this.revisions.find((x) => x.id === id);
    return r ? structuredClone(r) : undefined;
  }

  clearMemoryRevisionValues(targetKind: MemoryRevisionTarget, targetId: string): void {
    for (const r of this.revisions) {
      if (r.targetKind === targetKind && r.targetId === targetId) {
        delete r.before;
        delete r.after;
      }
    }
  }

  pruneMemoryRevisions(before: number): number {
    let n = 0;
    for (let i = this.revisions.length - 1; i >= 0; i -= 1) {
      if (this.revisions[i]!.at < before) {
        this.revisions.splice(i, 1);
        n += 1;
      }
    }
    return n;
  }

  putMemoryEmbedding(e: Omit<MemoryEmbedding, 'updatedAt'> & { updatedAt?: number }): void {
    this.embeddings.set(`${e.targetKind}\u0000${e.targetId}\u0000${e.modelId}`, {
      ...e,
      vector: new Float32Array(e.vector),
      updatedAt: Math.trunc(e.updatedAt ?? Date.now()),
    });
  }

  listMemoryEmbeddings(opts: { modelId: string; targetKind?: MemoryEmbedding['targetKind'] }): MemoryEmbedding[] {
    return [...this.embeddings.values()]
      .filter((e) => e.modelId === opts.modelId && (!opts.targetKind || e.targetKind === opts.targetKind))
      .map((e) => ({ ...e, vector: new Float32Array(e.vector) }));
  }

  deleteMemoryEmbeddings(sel: { modelId?: string; exceptModelId?: string; targetKind?: MemoryEmbedding['targetKind']; targetIds?: readonly string[] }): number {
    let n = 0;
    for (const [k, e] of this.embeddings) {
      if (sel.modelId && e.modelId !== sel.modelId) continue;
      if (sel.exceptModelId && e.modelId === sel.exceptModelId) continue;
      if (sel.targetKind && e.targetKind !== sel.targetKind) continue;
      if (sel.targetIds && !sel.targetIds.includes(e.targetId)) continue;
      this.embeddings.delete(k);
      n += 1;
    }
    return n;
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
  //
  // Same semantics as SqliteStore's golden_items ops, so the two drivers stay
  // observationally identical (the property spike:f105 / spike:golden lean on).

  addGoldenItem(item: GoldenItemInput): GoldenItem {
    const now = Date.now();
    const stored: GoldenItem = {
      id: mintGoldenId(),
      scopeKey: item.scopeKey,
      taskType: item.taskType,
      input: item.input,
      expected: item.expected,
      // ALWAYS true — the invariant. GoldenItemInput has no such field, so the
      // caller cannot express false; it is stamped here.
      excludedFromLearning: true,
      consent: item.consent ?? 'pending',
      createdAt: now,
      lastScoredAt: null, // Phase 2b reserves it
    };
    this.goldenItems.set(stored.id, stored);
    return cloneGolden(stored);
  }

  listGoldenSet(scopeKey: string, opts?: { consent?: GoldenConsent }): GoldenItem[] {
    const out: GoldenItem[] = [];
    for (const item of this.goldenItems.values()) {
      if (item.scopeKey !== scopeKey) continue;
      if (opts?.consent && item.consent !== opts.consent) continue;
      out.push(cloneGolden(item));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getGoldenItem(id: string): GoldenItem | undefined {
    const item = this.goldenItems.get(id);
    return item ? cloneGolden(item) : undefined;
  }

  setGoldenConsent(id: string, consent: GoldenConsent): void {
    const item = this.goldenItems.get(id);
    if (!item) return; // no-op if absent
    item.consent = consent;
  }

  removeGoldenItem(id: string): void {
    this.goldenItems.delete(id);
  }

  // -- owned harness (Phase 1.6 HP-01) -------------------------------------
  //
  // Same semantics as SqliteStore's harness_items ops, so the two drivers stay
  // observationally identical.

  private findHarnessRow(
    scope: HarnessScope,
    scopeKey: string,
    kind: HarnessKind,
    name: string,
  ): HarnessItem | undefined {
    for (const item of this.harnessItems.values()) {
      if (
        item.scope === scope &&
        item.scopeKey === scopeKey &&
        item.kind === kind &&
        item.name === name
      ) {
        return item;
      }
    }
    return undefined;
  }

  /** Shared upsert by (scope, scopeKey, kind, name). Preserves id/createdAt on
   * update, bumps updatedAt. Stores a defensively-cloned item; returns a clone. */
  private writeHarnessItem(fields: {
    scope: HarnessScope;
    scopeKey: string;
    kind: HarnessKind;
    name: string;
    description?: string;
    status: HarnessStatus;
    provenance: HarnessItem['provenance'];
    command?: HarnessItem['command'];
    skill?: HarnessItem['skill'];
    subagent?: HarnessItem['subagent'];
  }): HarnessItem {
    const now = Date.now();
    const existing = this.findHarnessRow(
      fields.scope,
      fields.scopeKey,
      fields.kind,
      fields.name,
    );
    const item: HarnessItem = {
      id: existing ? existing.id : mintHarnessId(),
      scope: fields.scope,
      scopeKey: fields.scopeKey,
      kind: fields.kind,
      name: fields.name,
      status: fields.status,
      provenance: { ...fields.provenance },
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    if (fields.description !== undefined) item.description = fields.description;
    if (fields.command !== undefined) item.command = fields.command;
    if (fields.skill !== undefined) item.skill = fields.skill;
    if (fields.subagent !== undefined) item.subagent = fields.subagent;
    const stored = cloneHarness(item);
    this.harnessItems.set(stored.id, stored);
    return cloneHarness(stored);
  }

  putHarnessItem(req: HarnessImportRequest): HarnessItem {
    const existing = this.findHarnessRow(
      req.item.scope,
      req.item.scopeKey,
      req.item.kind,
      req.item.name,
    );
    const decision = decideHarnessImport(req, existing);
    if (decision.behavior === 'deny') {
      throw new Error(`harness import denied: ${decision.reason}`);
    }
    return this.writeHarnessItem({
      scope: req.item.scope,
      scopeKey: req.item.scopeKey,
      kind: req.item.kind,
      name: req.item.name,
      ...(req.item.description !== undefined ? { description: req.item.description } : {}),
      status: decision.status,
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
    const out: HarnessItem[] = [];
    for (const item of this.harnessItems.values()) {
      if (item.scope !== scope || item.scopeKey !== scopeKey) continue;
      if (opts?.kind && item.kind !== opts.kind) continue;
      if (opts?.status && item.status !== opts.status) continue;
      out.push(cloneHarness(item));
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getHarnessItem(id: string): HarnessItem | undefined {
    const item = this.harnessItems.get(id);
    return item ? cloneHarness(item) : undefined;
  }

  setHarnessEnabled(id: string, enabled: boolean): void {
    const item = this.harnessItems.get(id);
    if (!item) return; // no-op if absent
    // The ONLY path an imported (external) item becomes enabled (§4 invariant 1).
    // An explicit toggle also LEAVES the 'removed' tombstone — the restore path.
    item.status = enabled ? 'enabled' : 'disabled';
    item.updatedAt = Date.now();
  }

  setHarnessStatus(id: string, status: HarnessStatus): void {
    const item = this.harnessItems.get(id);
    if (!item) return; // no-op if absent
    // The tombstone path (status:'removed'); see store.ts setHarnessStatus.
    item.status = status;
    item.updatedAt = Date.now();
  }

  removeHarness(sel: HarnessRemoveSelector): void {
    if ('id' in sel) {
      this.harnessItems.delete(sel.id);
      return;
    }
    // delete-by-origin: roll back a whole imported set.
    for (const [id, item] of this.harnessItems) {
      if (item.provenance.origin === sel.origin) this.harnessItems.delete(id);
    }
  }

  exportHarnessSet(
    scope: HarnessScope,
    scopeKey: string,
    opts?: { name: string; version: string; ids?: string[] },
  ): HarnessSet {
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
    return mergeHarnessSet(set, into, opts, {
      find: (s, k, kind, name) => this.findHarnessRow(s, k, kind, name),
      put: (req) => this.putHarnessItem(req),
    });
  }

  // -- usage (F1-07) -------------------------------------------------------

  appendUsage(sessionId: string, record: UsageRecord): void {
    this.state(sessionId).usage.push(record);
  }

  listUsage(sessionId: string): UsageRecord[] {
    return [...this.state(sessionId).usage];
  }

  // -- app settings (F1-08) ------------------------------------------------

  // -- tool-execution policy (Phase 2, M1) ---------------------------------

  listPolicyRules(scope: HarnessScope, scopeKey: string): PolicyRule[] {
    return [...this.policyRules.values()]
      .filter((r) => r.scope === scope && r.scopeKey === scopeKey)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  putPolicyRule(rule: PolicyRuleInput): PolicyRule {
    const now = Date.now();
    const existing = [...this.policyRules.values()].find(
      (r) => r.scope === rule.scope && r.scopeKey === rule.scopeKey && r.toolPattern === rule.toolPattern,
    );
    const stored: PolicyRule = existing
      ? { ...existing, effect: rule.effect, updatedAt: now }
      : {
          id: `p-mem-${(this.policyIdCounter += 1)}`,
          scope: rule.scope,
          scopeKey: rule.scopeKey,
          toolPattern: rule.toolPattern,
          effect: rule.effect,
          createdAt: now,
          updatedAt: now,
        };
    this.policyRules.set(stored.id, stored);
    return { ...stored };
  }

  removePolicyRule(id: string): void {
    this.policyRules.delete(id);
  }

  // -- naby agents (Phase 3, P3-M1) ----------------------------------------

  listAgents(): Agent[] {
    return [...this.agents.values()]
      .map(cloneAgent)
      .sort((a, b) => {
        // Built-in persona first, then custom, then participants (multi-agent-
        // chat §8.1), oldest first within a kind — the SQL driver's CASE order.
        const ka = AGENT_KIND_ORDER[a.kind] ?? 3;
        const kb = AGENT_KIND_ORDER[b.kind] ?? 3;
        return ka !== kb ? ka - kb : a.createdAt - b.createdAt;
      });
  }

  getAgent(id: string): Agent | undefined {
    const a = this.agents.get(id);
    return a ? cloneAgent(a) : undefined;
  }

  getAgentByName(name: string): Agent | undefined {
    const a = [...this.agents.values()].find((x) => x.name === name);
    return a ? cloneAgent(a) : undefined;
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
   *  why the built-in persona is not editable. Mirrors sqlite-store exactly; the
   *  two drivers are asserted against each other in spike-agents. */
  private writeAgent(input: AgentInput, opts: { allowPersona: boolean }): Agent {
    const now = Date.now();
    const existing = input.id ? this.agents.get(input.id) : undefined;
    if (!opts.allowPersona) {
      if (existing?.kind === 'persona') {
        throw new Error('the built-in persona is read-only and cannot be edited');
      }
      if (input.kind === 'persona') {
        throw new Error('the built-in persona is the only kind=persona agent and it is created by naby');
      }
    }
    // Names are the @-routing handle and must be unique across agents.
    const nameHolder = [...this.agents.values()].find((x) => x.name === input.name);
    if (nameHolder && nameHolder.id !== (existing?.id ?? '')) {
      throw new Error(`agent name '${input.name}' is already in use`);
    }
    // ...and unique ignoring case, on a NEW name only (sqlite-store explains why).
    // SQLite's NOCASE folds ASCII only, so this folds ASCII only too.
    if (!opts.allowPersona && existing?.name !== input.name) {
      const fold = (n: string) => n.replace(/[A-Z]/g, (c) => c.toLowerCase());
      const foldHolder = [...this.agents.values()].find(
        (x) => x.id !== (existing?.id ?? '') && fold(x.name) === fold(input.name),
      );
      if (foldHolder) {
        throw new Error(`agent name '${input.name}' is already in use (as '${foldHolder.name}')`);
      }
    }
    const id = existing ? existing.id : input.id ?? `a-mem-${(this.agentIdCounter += 1)}`;
    const stored: Agent = {
      id,
      name: input.name,
      kind: input.kind,
      systemPrompt: input.systemPrompt,
      memoryScope: input.memoryScope,
      autonomy: { ...input.autonomy },
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    if (input.description !== undefined) stored.description = input.description;
    if (input.model !== undefined) stored.model = input.model;
    if (input.toolRefs !== undefined) stored.toolRefs = [...input.toolRefs];
    // A JSON copy, exactly what the SQL driver's column round-trip yields: the
    // caller's object can be mutated afterwards without reaching the store, and
    // `undefined` fields drop out on both drivers alike.
    if (input.profile !== undefined) {
      stored.profile = JSON.parse(JSON.stringify(input.profile)) as Agent['profile'];
    }
    this.agents.set(id, stored);
    return cloneAgent(stored);
  }

  removeAgent(id: string): void {
    // The built-in persona (kind='persona') is UNDELETABLE (spec §4).
    const a = this.agents.get(id);
    if (!a || a.kind === 'persona') return;
    // A participant's session rows go with it (multi-agent-chat §8.1).
    for (const [key, row] of this.sessionParticipants) {
      if (row.agentId === id) this.sessionParticipants.delete(key);
    }
    // An 'existing' recommendation of a participant that is gone (§8.13).
    for (const [rid, row] of this.recommendations) {
      if (row.agentId === id) this.recommendations.delete(rid);
    }
    this.agents.delete(id);
  }

  // -- session participants (multi-agent-chat §8.1, MAC-M1) ----------------

  listSessionParticipants(sessionId: string): SessionParticipant[] {
    return [...this.sessionParticipants.values()]
      .filter((r) => r.sessionId === sessionId)
      .sort((a, b) =>
        a.updatedAt !== b.updatedAt
          ? a.updatedAt - b.updatedAt
          : a.agentId < b.agentId
            ? -1
            : a.agentId > b.agentId
              ? 1
              : 0,
      )
      .map((r) => ({ ...r }));
  }

  putSessionParticipant(
    sessionId: string,
    agentId: string,
    input: { status: SessionParticipantStatus; addedBy: SessionParticipantAddedBy },
  ): SessionParticipant {
    const row: SessionParticipant = {
      sessionId,
      agentId,
      status: input.status,
      addedBy: input.addedBy,
      updatedAt: Date.now(),
    };
    this.sessionParticipants.set(`${sessionId}\u0000${agentId}`, row);
    return { ...row };
  }

  removeSessionParticipant(sessionId: string, agentId: string): void {
    const key = `${sessionId}\u0000${agentId}`;
    const row = this.sessionParticipants.get(key);
    if (!row) return;
    this.sessionParticipants.set(key, { ...row, status: 'removed', updatedAt: Date.now() });
  }

  // -- session composer drafts (device-handoff R11–R17, DH-3) ---------------

  getSessionDraft(sessionId: string): SessionDraft | undefined {
    const row = this.sessionDrafts.get(sessionId);
    return row ? { ...row, files: [...row.files] } : undefined;
  }

  putSessionDraft(
    sessionId: string,
    input: { text: string; files: string[]; screen: string },
  ): SessionDraft | undefined {
    if (isEmptyDraft(input)) {
      this.sessionDrafts.delete(sessionId);
      return undefined;
    }
    const row: SessionDraft = {
      sessionId,
      text: input.text,
      files: [...input.files],
      updatedAt: Date.now(),
      screen: input.screen,
    };
    this.sessionDrafts.set(sessionId, row);
    return { ...row, files: [...row.files] };
  }

  deleteSessionDraft(sessionId: string): void {
    this.sessionDrafts.delete(sessionId);
  }

  private forgetSessionParticipants(sessionId: string): void {
    for (const [key, row] of this.sessionParticipants) {
      if (row.sessionId === sessionId) this.sessionParticipants.delete(key);
    }
  }

  // -- participant recommendations (multi-agent-chat §8.13, MAC-M6) ---------

  private forgetSessionRecommendations(sessionId: string): void {
    for (const [id, row] of this.recommendations) {
      if (row.sessionId === sessionId) this.recommendations.delete(id);
    }
    this.recommendationCursors.delete(sessionId);
  }

  private static cloneRecommendation(r: ParticipantRecommendation): ParticipantRecommendation {
    const out: ParticipantRecommendation = { ...r, evidence: [...r.evidence] };
    if (r.draft) out.draft = { ...r.draft, avatar: { ...r.draft.avatar } };
    return out;
  }

  listParticipantRecommendations(
    sessionId: string,
    status?: ParticipantRecommendationStatus,
  ): ParticipantRecommendation[] {
    return [...this.recommendations.values()]
      .filter((r) => r.sessionId === sessionId && (status === undefined || r.status === status))
      .sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(MemoryStore.cloneRecommendation);
  }

  getParticipantRecommendation(id: string): ParticipantRecommendation | undefined {
    const r = this.recommendations.get(id);
    return r ? MemoryStore.cloneRecommendation(r) : undefined;
  }

  putParticipantRecommendation(input: ParticipantRecommendationInput): ParticipantRecommendation {
    this.recommendationCounter += 1;
    const id =
      input.id ??
      `pr-${Date.now().toString(36)}-${this.recommendationCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    const prior = this.recommendations.get(id);
    const row: ParticipantRecommendation = {
      id,
      sessionId: input.sessionId,
      kind: input.kind,
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
      specialty: input.specialty,
      reason: input.reason,
      evidence: [...(input.evidence ?? [])],
      status: input.status ?? 'pending',
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };
    this.recommendations.set(id, MemoryStore.cloneRecommendation(row));
    return MemoryStore.cloneRecommendation(row);
  }

  setParticipantRecommendationStatus(
    id: string,
    status: ParticipantRecommendationStatus,
  ): ParticipantRecommendation | undefined {
    const r = this.recommendations.get(id);
    if (!r) return undefined;
    const next = { ...r, status, updatedAt: Date.now() };
    this.recommendations.set(id, next);
    return MemoryStore.cloneRecommendation(next);
  }

  getRecommendationCursor(sessionId: string): RecommendationCursor | undefined {
    const c = this.recommendationCursors.get(sessionId);
    return c ? { ...c } : undefined;
  }

  setRecommendationCursor(sessionId: string, userMessageCount: number, analyzedAt: number): void {
    // A successful analysis clears the failure, like the SQL driver.
    this.recommendationCursors.set(sessionId, { sessionId, userMessageCount, analyzedAt });
  }

  markRecommendationFailed(sessionId: string, at: number): void {
    const prior = this.recommendationCursors.get(sessionId);
    this.recommendationCursors.set(sessionId, { ...(prior ?? { sessionId }), failedAt: at });
  }

  listSessionsForRecommendation(opts: {
    limit: number;
    minUserMessages: number;
    every?: number;
    window?: number;
    skipFailedSince?: number;
  }): RecommendationCandidate[] {
    const every = opts.every ?? RECOMMEND_EVERY;
    const window = opts.window ?? RECOMMEND_BACKFILL_LIMIT;
    if (opts.limit <= 0 || window <= 0) return [];
    // Same order as the SQL driver: last used first, then session id descending.
    const recent = [...this.sessions.values()]
      .sort((a, b) =>
        b.ref.lastUsedAt !== a.ref.lastUsedAt
          ? b.ref.lastUsedAt - a.ref.lastUsedAt
          : a.ref.sessionId < b.ref.sessionId
            ? 1
            : a.ref.sessionId > b.ref.sessionId
              ? -1
              : 0,
      )
      .slice(0, window);
    const out: RecommendationCandidate[] = [];
    for (const s of recent) {
      if (s.ref.noLearn) continue;
      const count = s.messages.filter(isUserAuthored).length;
      const row = this.recommendationCursors.get(s.ref.sessionId);
      if (opts.skipFailedSince !== undefined && row?.failedAt !== undefined && row.failedAt >= opts.skipFailedSince) {
        continue;
      }
      const cursor = row?.userMessageCount;
      const due = cursor === undefined ? count >= opts.minUserMessages : count - cursor >= every;
      if (!due) continue;
      out.push({
        sessionId: s.ref.sessionId,
        userMessageCount: count,
        ...(cursor !== undefined ? { cursor } : {}),
        lastUsedAt: s.ref.lastUsedAt,
      });
      if (out.length >= opts.limit) break;
    }
    return out;
  }

  // -- eval-event ledger (P3-M5) --------------------------------------------

  appendEvalEvent(event: EvalEventInput): EvalEvent {
    const row: EvalEvent = {
      ...event,
      id: event.id ?? mintEvalEventId(),
      at: event.at ?? Date.now(),
    };
    this.evalEvents.push(row);
    return row;
  }

  listEvalEvents(
    agentId: string,
    opts?: { kind?: EvalEventKind; taskType?: string; sessionId?: string; limit?: number },
  ): EvalEvent[] {
    let rows = this.evalEvents.filter((e) => e.agentId === agentId);
    if (opts?.kind) rows = rows.filter((e) => e.kind === opts.kind);
    if (opts?.taskType) rows = rows.filter((e) => e.taskType === opts.taskType);
    // One conversation's rows — the reflection pass's read (P3-M8a).
    if (opts?.sessionId) rows = rows.filter((e) => e.sessionId === opts.sessionId);
    // Oldest first, then take the newest `limit` — so the caller can window and
    // run change detection without re-sorting.
    rows.sort((a, b) => a.at - b.at);
    return opts?.limit != null ? rows.slice(-Math.max(0, opts.limit)) : rows;
  }

  /** The ledger's ONE permitted after-the-fact edit (checkin-contracts invariant
   *  8). Observationally identical to SqliteStore's: `autonomous` only, no write
   *  for any other kind or a missing id, idempotent. */
  markEvalEventCorrected(id: string): boolean {
    const row = this.evalEvents.find((e) => e.id === id);
    if (!row || row.kind !== 'autonomous') return false;
    row.correctedAfter = true;
    return true;
  }

  /** The ledger's SECOND permitted after-the-fact edit (P3-M8d). Observationally
   *  identical to SqliteStore's: `autonomous` only, first timestamp wins. */
  markEvalEventReviewed(id: string, reviewedAt: number): boolean {
    const row = this.evalEvents.find((e) => e.id === id);
    if (!row || row.kind !== 'autonomous') return false;
    if (typeof row.reviewedAt === 'number') return true; // first review stands
    row.reviewedAt = Math.trunc(reviewedAt);
    return true;
  }

  deleteEvalEvents(selector: EvalEventDeleteSelector): void {
    const keep = (e: EvalEvent): boolean =>
      'agentId' in selector ? e.agentId !== selector.agentId : e.sessionId !== selector.sessionId;
    const kept = this.evalEvents.filter(keep);
    this.evalEvents.length = 0;
    this.evalEvents.push(...kept);
  }

  // -- reflection cursor (Phase 3 P3-M8a) -----------------------------------

  getReflectionCursor(sessionId: string): ReflectionCursor | undefined {
    const cursor = this.reflectionCursors.get(sessionId);
    return cursor ? { ...cursor } : undefined;
  }

  setReflectionCursor(sessionId: string, lastSeq: number, reflectedAt: number): void {
    this.reflectionCursors.set(sessionId, {
      lastSeq: Math.trunc(lastSeq),
      reflectedAt: Math.trunc(reflectedAt),
    });
  }

  /** The newest reflection across every cursor; undefined before the first one
   *  (P3-M8c §6.3). */
  getLatestReflectionAt(): number | undefined {
    let latest: number | undefined;
    for (const cursor of this.reflectionCursors.values()) {
      if (latest === undefined || cursor.reflectedAt > latest) latest = cursor.reflectedAt;
    }
    return latest;
  }

  getSetting(key: string): string | undefined {
    return this.settings.get(key);
  }

  setSetting(key: string, value: string): void {
    this.settings.set(key, value);
  }

  listSettings(): Record<string, string> {
    return Object.fromEntries(this.settings);
  }

  // -- MCP registry --------------------------------------------------------

  listMcpEntries(): McpEntry[] {
    return [...this.mcp.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  upsertMcpEntry(entry: McpEntry): void {
    this.mcp.set(entry.name, entry);
  }

  removeMcpEntry(name: string): void {
    this.mcp.delete(name);
  }

  // -- projects (keyed by cwd; contract §6.1) ------------------------------

  listProjects(): Project[] {
    return [...this.projects.values()]
      .map((p) => ({ ...p }))
      .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  }

  upsertProject(
    cwd: string,
    patch?: Partial<Omit<Project, 'cwd' | 'createdAt'>>,
  ): Project {
    const now = Date.now();
    const existing = this.projects.get(cwd);
    if (!existing) {
      const created: Project = {
        cwd,
        createdAt: now,
        lastOpenedAt: patch?.lastOpenedAt ?? now,
        pinned: patch?.pinned ?? false,
      };
      if (patch?.title !== undefined) created.title = patch.title;
      this.projects.set(cwd, created);
      return { ...created };
    }
    // Apply only the patched fields; leave createdAt and (unless patched)
    // lastOpenedAt untouched. Idempotent.
    if (patch?.title !== undefined) existing.title = patch.title;
    if (patch?.pinned !== undefined) existing.pinned = patch.pinned;
    if (patch?.lastOpenedAt !== undefined) existing.lastOpenedAt = patch.lastOpenedAt;
    return { ...existing };
  }

  touchProject(cwd: string): Project {
    return this.upsertProject(cwd, { lastOpenedAt: Date.now() });
  }

  removeProject(cwd: string): void {
    // CASCADE: drop the project's sessions (and, per session, its scope='session'
    // memory) plus the project's own scope='project' memory. Sessions are NOT
    // reparented. CASCADE EXEMPTION (§2/§6): user/org memory is NOT project-owned
    // and is never touched here.
    const doomedSessions: string[] = [];
    for (const [sessionId, s] of this.sessions) {
      if (s.ref.cwd === cwd) doomedSessions.push(sessionId);
    }
    const doomed = new Set(doomedSessions);
    for (const sessionId of doomedSessions) {
      this.sessions.delete(sessionId);
      // The reflection cursor follows its transcript out (P3-M8a), and so does
      // the session's vote on every surviving memory item (P3-M8b §5.3).
      this.reflectionCursors.delete(sessionId);
      this.forgetObservationsFromSession(sessionId);
      this.forgetSessionParticipants(sessionId);
      this.forgetSessionRecommendations(sessionId);
      this.sessionDrafts.delete(sessionId);
    }
    const removedMemoryIds: string[] = [];
    for (const [id, item] of this.memoryItems) {
      const isDoomedSession =
        item.scope === 'session' && doomed.has(item.scopeKey);
      const isThisProject = item.scope === 'project' && item.scopeKey === cwd;
      if (isDoomedSession || isThisProject) {
        this.memoryItems.delete(id);
        removedMemoryIds.push(id);
      }
    }
    this.forgetObservationsOf(removedMemoryIds);
    // HARNESS CASCADE EXEMPTION (phase-1_6-harness-contracts §2/§6): drop only
    // this project's OWN scope='project' harness (scopeKey = cwd). user/org
    // harness is NOT project-owned and MUST survive; harness has no session
    // scope, so doomed sessions carry none.
    for (const [id, item] of this.harnessItems) {
      if (item.scope === 'project' && item.scopeKey === cwd) {
        this.harnessItems.delete(id);
      }
    }
    this.projects.delete(cwd);
  }

  // -- session ↔ project links ---------------------------------------------

  listSessionsByProject(cwd: string): SessionRef[] {
    return [...this.sessions.values()]
      .filter((s) => s.ref.cwd === cwd)
      .map((s) => ({ ...s.ref }))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  setSessionProject(sessionId: string, cwd: string | null): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    // Only the link moves; messages and memory are untouched.
    if (cwd === null) delete s.ref.cwd;
    else s.ref.cwd = cwd;
  }

  // -- pinned sessions -----------------------------------------------------

  setSessionPinned(sessionId: string, pinned: boolean, at: number = Date.now()): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.ref.pinned = pinned;
    if (!pinned) {
      // Cleared, so a re-pin lands at the END rather than reclaiming its old
      // slot. Mirrors the SQLite driver.
      delete s.ref.pinnedAt;
    } else if (s.ref.pinnedAt === undefined) {
      // Idempotent: an already-pinned session keeps its original stamp, so a
      // client re-sending its whole pinned set cannot reshuffle the order.
      s.ref.pinnedAt = at;
    }
  }

  // -- temporary (non-learning) sessions (P3-M10 §3) -----------------------

  setSessionNoLearn(sessionId: string, noLearn: boolean): void {
    const s = this.sessions.get(sessionId);
    if (!s) return; // no-op on a missing session, as SqliteStore
    // Deleted rather than set to false when off, so `SessionRef` comparisons see
    // the same shape the SQL driver produces (which only surfaces the field when
    // the flag is on).
    if (noLearn) s.ref.noLearn = true;
    else delete s.ref.noLearn;
  }

  // -- fast-growth (drill) sessions (P3-M12b §3.3) -------------------------

  setSessionFastGrowth(sessionId: string, fastGrowth: boolean): void {
    const s = this.sessions.get(sessionId);
    if (!s) return; // no-op on a missing session, as SqliteStore
    // Deleted rather than set to false, for the same shape-parity reason as the
    // setter above: the SQL driver only surfaces the field when the flag is on.
    if (fastGrowth) s.ref.fastGrowth = true;
    else delete s.ref.fastGrowth;
  }

  // -- handoff + rolling compaction (session-context-management §2.2/2.3) ---

  setSessionHandoff(sessionId: string, handoff: string | undefined): void {
    const s = this.sessions.get(sessionId);
    if (!s) return; // no-op on a missing session, as SqliteStore
    // Deleted when empty, for the same shape-parity reason as the flags above:
    // the SQL driver surfaces the field only when there is a handoff.
    if (handoff && handoff.length > 0) s.ref.handoff = handoff;
    else delete s.ref.handoff;
  }

  getSessionRollingSummary(sessionId: string): RollingSummary | undefined {
    const stored = this.rollingSummaries.get(sessionId);
    // A copy: the caller holds the same object the engine will later hand to
    // `save`, and an in-memory driver that returned its own record would let a
    // mutation upstream rewrite history no SQL driver would have.
    return stored ? { ...stored } : undefined;
  }

  setSessionRollingSummary(sessionId: string, summary: RollingSummary | undefined): void {
    // Kept OFF `SessionRef` (in its own map) exactly as the SQL driver keeps it off
    // the row projection: it is payload-assembly state, not something a session
    // list should carry.
    if (!this.sessions.has(sessionId)) return; // no-op on a missing session, as SqliteStore
    if (summary && summary.text) this.rollingSummaries.set(sessionId, { ...summary });
    else this.rollingSummaries.delete(sessionId);
  }

  listPinnedSessions(): SessionRef[] {
    // Pin ORDER (earliest first), with unstamped rows — pinned before the
    // pinnedAt field existed — last, then by recency among themselves.
    return [...this.sessions.values()]
      .filter((s) => s.ref.pinned === true)
      .map((s) => ({ ...s.ref }))
      .sort((a, b) => {
        const ap = a.pinnedAt;
        const bp = b.pinnedAt;
        if (ap !== undefined && bp !== undefined) return ap - bp;
        if (ap !== undefined) return -1;
        if (bp !== undefined) return 1;
        return b.lastUsedAt - a.lastUsedAt;
      });
  }

  // -- scheduled tasks (specs/scheduled-tasks.md §2.1) --------------------

  private readonly scheduledTasks = new Map<string, ScheduledTaskRow>();

  listScheduledTasks(): ScheduledTaskRow[] {
    return [...this.scheduledTasks.values()].map((r) => ({ ...r })).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  getScheduledTask(id: string): ScheduledTaskRow | undefined {
    const r = this.scheduledTasks.get(id);
    return r ? { ...r } : undefined;
  }

  putScheduledTask(input: ScheduledTaskInput): ScheduledTaskRow {
    const now = Date.now();
    const prev = this.scheduledTasks.get(input.id);
    const row: ScheduledTaskRow = {
      id: input.id,
      data: input.data,
      runOn: input.runOn ?? null,
      createdAt: prev?.createdAt ?? input.createdAt ?? now,
      updatedAt: now,
    };
    this.scheduledTasks.set(row.id, row);
    return { ...row };
  }

  deleteScheduledTask(id: string): boolean {
    return this.scheduledTasks.delete(id);
  }

  // -- todos (teams-graph §5.3) ------------------------------------------

  private readonly todos = new Map<string, Todo>();
  private todoSeq = 0;

  listTodos(opts: TodoListOptions = {}): Todo[] {
    const status = opts.status ?? 'open';
    const out = [...this.todos.values()]
      .filter((t) => (status === 'all' ? true : t.status === status))
      .filter((t) => (opts.projectCwd ? t.projectCwd === opts.projectCwd : true))
      .map((t) => ({ ...t }))
      .sort(compareTodos);
    const limit = typeof opts.limit === 'number' && opts.limit > 0 ? Math.floor(opts.limit) : undefined;
    return limit ? out.slice(0, limit) : out;
  }

  getTodo(id: string): Todo | undefined {
    const t = this.todos.get(id);
    return t ? { ...t } : undefined;
  }

  addTodo(input: TodoInput): { todo: Todo; created: boolean } {
    const title = input.title.replace(/\s+/g, ' ').trim().slice(0, TODO_TITLE_MAX);
    if (!title) throw new Error('a todo needs a title');
    const kind = input.sourceKind ?? 'manual';
    const ref = input.sourceRef?.trim() || undefined;
    if (ref) {
      for (const t of this.todos.values()) {
        if (t.sourceKind === kind && t.sourceRef === ref) return { todo: { ...t }, created: false };
      }
    }
    const now = Date.now();
    this.todoSeq += 1;
    const note = input.note?.trim().slice(0, TODO_NOTE_MAX);
    const due = normalizeTodoDue(input.dueAt);
    const todo: Todo = {
      id: `t-mem-${this.todoSeq}`,
      title,
      ...(note ? { note } : {}),
      status: 'open',
      ...(due ? { dueAt: due } : {}),
      sourceKind: kind,
      ...(ref ? { sourceRef: ref } : {}),
      ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.todos.set(todo.id, todo);
    this.todoEvents.push({ todoId: todo.id, at: now, kind: 'created', actor: input.actor ?? 'user', detail: title });
    return { todo: { ...todo }, created: true };
  }

  updateTodo(id: string, patch: TodoPatch): Todo | undefined {
    const cur = this.todos.get(id);
    if (!cur) return undefined;
    const now = Date.now();
    const next: Todo = { ...cur, updatedAt: now };
    if (patch.title !== undefined) {
      const t = patch.title.replace(/\s+/g, ' ').trim().slice(0, TODO_TITLE_MAX);
      if (t) next.title = t;
    }
    if (patch.note === null) delete next.note;
    else if (patch.note !== undefined) {
      const n = patch.note.trim().slice(0, TODO_NOTE_MAX);
      if (n) next.note = n;
      else delete next.note;
    }
    if (patch.dueAt === null) delete next.dueAt;
    else if (patch.dueAt !== undefined) {
      const d = normalizeTodoDue(patch.dueAt);
      if (d) next.dueAt = d;
    }
    if (patch.projectCwd === null) delete next.projectCwd;
    else if (patch.projectCwd !== undefined) next.projectCwd = patch.projectCwd;
    if (patch.status) next.status = patch.status;
    if (next.status === 'done') next.doneAt = cur.status === 'done' ? cur.doneAt ?? now : now;
    else delete next.doneAt;
    this.todos.set(id, next);
    this.todoEvents.push(...todoChangeEvents(cur, next, patch.actor ?? 'user', now));
    return { ...next };
  }

  deleteTodo(id: string, actor: TodoActor = 'user'): boolean {
    const cur = this.todos.get(id);
    const gone = this.todos.delete(id);
    if (gone) this.todoEvents.push({ todoId: id, at: Date.now(), kind: 'deleted', actor, ...(cur ? { detail: cur.title } : {}) });
    return gone;
  }

  private readonly todoEvents: TodoEvent[] = [];

  listTodoEvents(todoId: string): TodoEvent[] {
    return this.todoEvents.filter((e) => e.todoId === todoId).map((e) => ({ ...e }));
  }

  // -- lifecycle -----------------------------------------------------------

  close(): void {
    this.closed = true;
  }

  /** True once close() has run. Nothing enforces it — an in-memory store has no
   * handle to leak — but it keeps the two drivers observationally similar. */
  get isClosed(): boolean {
    return this.closed;
  }
}
