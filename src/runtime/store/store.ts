// src/runtime/store/store.ts
//
// THE PERSISTENCE SEAM (contract §6: "we own persistence").
//
// The runtime depends on this interface and NOTHING below it. Two drivers
// implement it today — SqliteStore (durable, `node:sqlite`) and MemoryStore
// (ephemeral, for tests and spikes) — and the driver is chosen at the app's
// composition root, never named by the runtime.
//
// The interface is deliberately NARROW. It is the whole of what the runtime is
// allowed to ask of storage, which is what keeps the driver swappable: if
// `node:sqlite` turns out to be unavailable inside Electron (see the note in
// sqlite-store.ts — F1-02 / SPIKE-04 must verify this), swapping in another
// driver is a new file here, not a change to the runtime.
//
// THE KEYING INVARIANT (contract §6, proven by SPIKE-07 and spike:f105):
// sessions, messages and memory are keyed by SESSION ID ONLY. Nothing in this
// interface — and nothing in any implementation's schema — may be keyed by
// provider or engine. The single exception is `SessionRef.providerId`, which is
// explicitly "the LAST provider used — a hint, not a constraint": it records
// what answered last, and switching it mid-session changes nothing else.

import type { RollingSummary, RuntimeMessage, TurnStats } from '../engine.js';
import type { ParticipantProfile } from '../participants.js';

// ---------------------------------------------------------------------------
// Session index (contract §6)
// ---------------------------------------------------------------------------

/** A child session (a nested run's own transcript), not a user conversation.
 *  Session lists leave these out; see `SessionRef.parentSessionId`. */
export function isChildSession(ref: Pick<SessionRef, 'parentSessionId'>): boolean {
  return ref.parentSessionId !== undefined;
}

export type SessionRef = {
  /** UUID we mint. The ONLY key for messages and memory. */
  sessionId: string;
  /** last provider used — a hint, not a constraint; switchable any turn. */
  providerId: string;
  title?: string;
  /** epoch ms */
  createdAt: number;
  /** epoch ms */
  lastUsedAt: number;
  /**
   * Owning project (its `cwd`), when the session belongs to one. This is a
   * LINK, not a key: it is consistent with the keying invariant above — nothing
   * looks a message/memory/usage row up by `cwd`, they stay keyed by
   * `sessionId` only. A projectless session (`cwd` absent) is fully valid.
   */
  cwd?: string;
  /** Whether the session is pinned in the browsing list. */
  pinned?: boolean;
  /**
   * WHEN it was pinned (epoch ms), or absent when it is not pinned — and also
   * absent for a session pinned before schema v7, which never recorded it.
   *
   * This is what orders pinned tabs: earliest pin sits leftmost. Recency cannot
   * stand in for it, which is why the field exists — sorting pinned tabs by
   * last use made them swap places the moment the user typed in one of them.
   */
  pinnedAt?: number;
  /**
   * THE TEMPORARY (NON-LEARNING) SESSION (Phase 3 P3-M10, memory-hygiene §3).
   * True = nothing this conversation says is learned from: no `naby_remember`,
   * no learning instruction, no growth observation, no check-in, and the
   * reflection sweep skips the session entirely.
   *
   * Absent reads as FALSE, which is the only safe default direction: a session
   * that predates schema v10 was learned from, and pretending otherwise would
   * silently claim a privacy property the data never had.
   *
   * INJECTION IS UNTOUCHED by it — the same asymmetry as `memory.learningEnabled`
   * (§3): "do not learn from this" is not "forget what you know".
   */
  noLearn?: boolean;
  /**
   * THE FAST-GROWTH (DRILL) SESSION (Phase 3 P3-M12b, fast-evolution §3.3).
   * True = a session the USER opened from the growth panel to help naby learn
   * faster. In it naby interviews them and runs practice check-ins, and every
   * check-in row it writes carries `drill: true`.
   *
   * THE FLAG IS SET BY A HUMAN ACTION AND ONLY BY ONE. No tool, no prompt and no
   * API path lets a turn switch its own session into (or out of) this mode: the
   * flag decides how the ledger WEIGHS what follows, and a model that could set
   * it could file its real misses as practice — or its practice as real work
   * (checkin-contracts §4, invariant 9).
   *
   * Absent reads as FALSE, which is the safe direction: a session that predates
   * schema v11 was ordinary work, and counting old rows as practice would quietly
   * discount a record the user actually earned.
   */
  fastGrowth?: boolean;
  /**
   * THE CONVERSATION THIS SESSION WORKS FOR (v25). Present = a CHILD session: a
   * nested run (the Agent tool, a background task, an independent check, a review
   * loop) that naby opened to do one piece of work for another conversation. Its
   * transcript is kept, it can still be opened by id, but it is machinery, not a
   * conversation the user had, so the session lists leave it out.
   *
   * The value is the parent's session id. An EMPTY STRING means "child, parent
   * unknown": a delegated session created before v25, recognised by its title when
   * the column arrived. Absent = an ordinary conversation.
   */
  parentSessionId?: string;
  /**
   * THE HANDOFF THIS SESSION WAS OPENED WITH (session-context-management §2.2).
   *
   * When a conversation got long and the user chose "continue in a new tab", the
   * old session was compressed into a short summary — agreed decisions, work in
   * progress, open questions — and it lives here, on the NEW session. Every turn
   * of this session injects it as one labelled block of the system prompt.
   *
   * IT IS NOT A TRANSCRIPT AND MUST NOT BECOME ONE. Memory injection is automatic
   * and covers what naby knows about the user in general; this covers only what
   * was true INSIDE the conversation it continues — which is precisely the thing
   * a new session would otherwise lose.
   *
   * Absent = this session was not continued from another, which is true of every
   * session that predates schema v13.
   */
  handoff?: string;
  /** Coarse lifecycle state, e.g. 'active' | 'ended'; absent = unknown. */
  status?: string;
};

// ---------------------------------------------------------------------------
// Projects (Naby-owned; keyed by cwd) — contract §6.1
// ---------------------------------------------------------------------------

/**
 * A project is a working directory the user opens. Projects are keyed by `cwd`
 * (the directory is the project's identity), which is a DIFFERENT key space
 * from sessions/messages/memory/usage (keyed by `sessionId`). The session↔
 * project relationship is a LINK on the session (`SessionRef.cwd`), never a key
 * for session state — the keying invariant at the top of this file is intact.
 */
export type Project = {
  /** The working directory: the project's identity and primary key. */
  cwd: string;
  /** Display name; defaults (at the call site) to the cwd basename. */
  title?: string;
  /** epoch ms */
  createdAt: number;
  /** epoch ms — drives MRU ordering of the project list. */
  lastOpenedAt: number;
  pinned: boolean;
};

// ---------------------------------------------------------------------------
// MCP registry (contract §5, stored per §6)
// ---------------------------------------------------------------------------

/**
 * Whether an MCP entry is active (`enabled`) or a not-yet-trusted PROPOSAL
 * (`proposed`). Absent = `enabled` — every entry a user added by hand through
 * Settings is trusted and active, and old rows without the field stay active.
 * A proposal is one the CHAT AGENT added on the user's behalf (`naby_add_mcp`):
 * it is STORED and shown in Settings but NEVER loaded into the toolset until the
 * user explicitly approves it, mirroring the trust rule that external-origin
 * harness/memory lands disabled (trust.ts / harness-gate.ts).
 */
/** `disabled` (2026-12-18, specs/harness-map.md): the user turned the server
 *  off in the harness map. Kept with its settings and sign-in; not loaded. */
export type McpStatus = 'enabled' | 'proposed' | 'disabled';

export type McpEntry =
  | {
      name: string;
      transport: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      status?: McpStatus;
    }
  | {
      name: string;
      transport: 'http' | 'sse';
      url: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
      status?: McpStatus;
      /** `oauth` = the server signs in through the browser (org-harness-sync
       *  §3.8). The tokens are NOT in this row: they live in the runtime's OAuth
       *  store (`mcp-oauth.ts`), keyed by `name`, and `loadMcpToolset` attaches
       *  them per connect. Absent = static `headers` only, as before. */
      auth?: 'oauth';
    };

/** True when an MCP entry should be loaded into the live toolset — everything
 *  except an agent PROPOSAL awaiting user approval and a server the user turned
 *  off. */
export function isMcpEntryActive(entry: McpEntry): boolean {
  return entry.status !== 'proposed' && entry.status !== 'disabled';
}

// ---------------------------------------------------------------------------
// Per-turn usage (F1-07)
// ---------------------------------------------------------------------------

/**
 * What one answered turn consumed. Written once per `result` event.
 *
 * WHY PER-TURN AND NOT A RUNNING TOTAL: a session's provider and model can
 * change on any turn (contract §6 — `providerId` is a hint, and switching it
 * mid-session is explicitly supported). A single accumulated counter could
 * therefore only ever be priced against ONE model, which would be wrong for
 * exactly the sessions the provider-independence property exists to enable. Per
 * turn, each row is priced against the model that actually ran, and the total
 * is a sum of correct parts.
 *
 * IT IS STILL KEYED BY SESSION ID ONLY. `providerId`/`model`/`engine` are
 * recorded as PROPERTIES OF THE TURN, not as keys — nothing looks a session up
 * by them, and the keying invariant at the top of this file is intact.
 */
export type UsageRecord = {
  /** epoch ms */
  at: number;
  /** which backend answered: 'ai-sdk' | 'dev-claude'. Recorded, never keyed on. */
  engine: string;
  /** provider that answered this turn. */
  providerId: string;
  /** model id that answered this turn — what the price lookup is keyed to. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /**
   * Whether these tokens are BILLED to the user (see engines/select.ts).
   * 'subscription' turns ran on a local Claude sign-in and cost nothing per
   * message; presenting them as dollars would be inventing a charge.
   */
  costBasis: 'metered' | 'subscription';
  /**
   * A cost the ENGINE itself reported, when it reports one (the Agent SDK
   * does). Kept distinct from our own priced figure because it means something
   * different on a subscription: it is what the tokens WOULD have cost on the
   * metered API, not what was charged.
   */
  reportedCostUsd?: number;
};

// ---------------------------------------------------------------------------
// Scoped memory (Phase 1.5) — phase-1_5-memory-contracts §2–§6
// ---------------------------------------------------------------------------
//
// Phase 1 stored memory as `memory(session_id, key, value)` — session-scoped,
// keyed by sessionId only. Phase 1.5 KEEPS that behaviour working (the legacy
// setMemory/getMemory/getAllMemory below still read/write session-scoped rows)
// and ADDS user-, project-, and org-scoped memory with provenance so that a
// learned preference can outlive the session it was learned in.
//
// THE LOAD-BEARING NEW RULE (contract §2/§6): deleting a session deletes only
// scope='session' memory for that id; deleting a project cascades scope='project'
// memory (for that cwd) plus its sessions' scope='session' memory — but NEVER
// user/org memory. user/org memory survives session AND project deletes; it is
// removed only by an explicit deleteMemory. This is the cascade EXEMPTION.

/** The four memory scopes (contract §2). `scopeKey` is sessionId | cwd | userId
 * | orgId respectively. */
export type MemoryScope = 'session' | 'project' | 'user' | 'org';

/** Memory taxonomy (contract §3). Drives per-type retention/injection priority
 * (the priority itself is a §7-open tunable, not a contract). */
export type MemoryType = 'working' | 'episodic' | 'semantic' | 'procedural';

/** Trust tier of a memory's ORIGIN (contract §3/§4). Fixed ordering
 * user > artifact > external; it is what the write gate keys on. */
export type TrustTier = 'user' | 'artifact' | 'external';

/** proposed = auto-extracted below threshold OR external-origin awaiting
 * confirm; confirmed = user-verified or above threshold from a trusted tier.
 * Only `confirmed` memory is injected by default (contract §5). */
export type MemoryStatus = 'proposed' | 'confirmed';

/**
 * How long a remembered fact is expected to hold (P3-M13a,
 * conversational-learning-hardening §3.1).
 *
 * `stable` is the standing shape of a person ("lives in Lisbon", "wants
 * conclusions first"). `transient` is true right now and expected to stop being
 * true ("in Berlin this week"). The distinction exists for exactly ONE rule: a
 * transient fact may never SUPERSEDE a stable one. Without it the documented
 * failure of every supersession implementation happens — the trip erases the
 * home address.
 *
 * ABSENT READS AS `stable`. Every row written before v12 has no tag, and the
 * conservative reading of an untagged fact is the one that cannot be quietly
 * deleted by a passing detail.
 */
export type MemoryVolatility = 'stable' | 'transient';

/** Where a memory came from — the rollback/provenance handle (contract §3). */
export type MemoryProvenance = {
  /** WHICH trust tier this came from — drives the write gate (§4). */
  source: TrustTier;
  /** The session it was learned in — for delete-by-source rollback. */
  sessionId?: string;
  /** Short human-readable "why this was written" (e.g. an edit-diff id). */
  basis?: string;
  /** eval_event id or message id it was extracted from, if any. */
  createdFrom?: string;
  /**
   * THE SUPERSESSION RESERVATION (P3-M13a §3.1): the id of the memory this row
   * will replace IF AND WHEN it becomes `confirmed`.
   *
   * IT IS A RESERVATION, NOT AN EFFECT. A `proposed` row supersedes nothing —
   * the old fact keeps living, keeps injecting and keeps being the agent's
   * belief until a person (or the opt-in corroboration path) agrees to the new
   * one. `supersedeMemory` is what turns the reservation into the two stamps,
   * and it is called from exactly the two places a row becomes confirmed.
   *
   * IT LIVES IN PROVENANCE, AND EXPLICITLY, because that is what it is: a fact
   * about where this row came from and what it was written to answer. Encoding
   * it as a marker inside `value` would put it in the text the model reads and
   * the user edits — one accidental rewrite and the reservation silently means
   * something else.
   */
  supersedes?: string;
  /**
   * THE USER'S OWN WORDS this memory was read out of (memory-auto-apply R1/R30),
   * stored only when the quote was FOUND verbatim in a message the user typed in
   * this session (R2). A quote that failed the check is not evidence, and showing
   * it beside the memory as if it were would be the fabrication the check exists
   * to catch. Absent on every row written before v16.
   */
  evidenceQuote?: string;
  /** Whether the user STATED this or naby INFERRED it (R1/R7). Used for ranking
   *  and the "just said" rule (R17a) only — never for eligibility. Absent reads as
   *  "unknown", which is every row written before v16. */
  basisKind?: MemoryBasisKind;
};

/** How a memory came to be known (memory-auto-apply R1). */
export type MemoryBasisKind = 'stated' | 'inferred';

/**
 * The model-review state of a row (memory-auto-apply R36).
 *
 * `pending` is the ONLY value: a row that cleared the evidence rule (§2) and now
 * waits for the one review call after its turn. It is `proposed` meanwhile, so it
 * is not injected. Absent = not waiting (reviewed, held for a person, or written
 * before v16).
 */
export type MemoryReviewState = 'pending';

/** Who retired a superseded row (memory-auto-apply R19). Free text in the table;
 *  these are the values this codebase writes. Absent = the P3-M13a reservation
 *  path or a row superseded before v16. */
export type MemorySupersededReason =
  | 'tidy-equivalent'
  | 'tidy-refines'
  | 'tidy-contradicts'
  | 'review-contradicts'
  | 'question'
  /** memory-tiers R19: a new memory contradicted an ANCHORED one; the new row is
   *  kept but the anchored row wins, so the NEW row is the one retired. */
  | 'anchored-wins';

/**
 * The lifetime tier of a memory IN USE (specs/memory-tiers.md §2, R1).
 *
 *   short    — just learned, confirmed once; archived if not promoted in time (R8)
 *   long     — restated, said by the user, or used across days (R4); archived
 *              after `min(90d × S, 365d)` unused (R9)
 *   anchored — emphasized by the user (R5); injected every turn (R15), never
 *              changed, decayed or archived by naby (R18)
 *
 * Absent = no tier: a `proposed` row, a row waiting for its review, or a row
 * whose status has not reached `confirmed` yet (R1).
 */
export type MemoryTier = 'short' | 'long' | 'anchored';

/** How a row became anchored (memory-tiers R5/R6): `auto` = three sessions of
 *  the user's own restatement, `explicit` = a verified "always remember this",
 *  `user` = the pin button in the memory screen. */
export type MemoryAnchorOrigin = 'auto' | 'explicit' | 'user';

/** The tier bookkeeping a caller may set (memory-tiers §3). Every field is
 *  optional; `null` clears. The rules that decide WHEN to set what are the
 *  runtime's (memory-tiers.ts) — the store records them. */
export type MemoryTierPatch = {
  tier?: MemoryTier | null;
  /** When the row entered its tier — the clock R8/R11/R20 restart. */
  tierSince?: number;
  anchorOrigin?: MemoryAnchorOrigin | null;
  /** R6: an anchoring the user undid is never made automatically again. */
  anchorBlocked?: boolean;
  /** R17: met the anchoring rule while the anchored budget was full. */
  anchorCandidate?: boolean;
  /** R5: the user asked for this to be anchored (`naby_remember` pin) and the
   *  row was still waiting for its review. */
  pinRequested?: boolean;
};

/** The evidence promotion counts (memory-tiers R4/R5): one entry per distinct
 *  session, with WHEN it agreed / was injected. */
export type MemoryTierEvidence = {
  /** Corroborating writes — `stated` when the write carried the user's verified
   *  quote and was marked stated (R5 counts only these). */
  observations: { sessionId: string; at: number; stated: boolean }[];
  /** First injection per session (R4 third bullet). */
  injections: { sessionId: string; at: number }[];
};

/** One scoped memory row (contract §3). `(scope, scopeKey, key)` is the upsert
 * identity; `id` is the provenance/rollback handle. */
export type MemoryItem = {
  /** UUID — the row's own key and the delete-by-id / provenance handle. */
  id: string;
  scope: MemoryScope;
  /** sessionId | cwd | userId | orgId, per scope (§2). */
  scopeKey: string;
  type: MemoryType;
  /** Stable slug within (scope, scopeKey) — the upsert target. */
  key: string;
  value: string;
  provenance: MemoryProvenance;
  /** 0–1 auto-extraction confidence (1 for user-confirmed). */
  confidence: number;
  status: MemoryStatus;
  /** epoch ms */
  createdAt: number;
  /** epoch ms — enables latest-wins / supersede policy (§7-open). */
  updatedAt: number;
  /**
   * WHEN THIS MEMORY WAS LAST USED (Phase 3 P3-M10, memory-hygiene §2.1). Absent
   * = never — which is the honest reading for every row written before schema
   * v10, and the reason there is no backfill.
   *
   * "USED" MEANS THREE THINGS, and they are all the same thing: the injection
   * step SELECTED it for a turn (selection IS access — the retrieval decided this
   * memory was worth spending budget on), a person CONFIRMED it, or a person
   * EDITED it. All three are evidence that the memory is still live.
   *
   * It only ever moves the DECAY signal (`memoryLastAccessAt` falls back to
   * `updatedAt`, so the field's absence changes nothing), and decay only ever
   * breaks a RELEVANCE TIE — see memory-inject `rankCandidates`. Nothing is ever
   * deleted because of it (§2.2: deletion is always a person's act).
   */
  lastInjectedAt?: number;
  /**
   * WHEN THIS ROW WAS REPLACED by a newer, contradicting memory (P3-M13a §3.1).
   * Absent = still current, which is every row written before v12.
   *
   * SUPERSESSION IS NOT DELETION. The row stays, whole, with its provenance and
   * its evidence; it is only excluded from INJECTION (see memory-inject's
   * `selectMemoryForInjection`) and from accruing further corroboration. The
   * memory browser shows the chain and a person can undo it — a machine that
   * decides on its own which of a user's beliefs to erase is not one they can
   * trust with the rest (memory-hygiene §2.2, same posture as decay).
   */
  supersededAt?: number;
  /** The id of the memory that replaced this one (P3-M13a §3.1) — the other half
   *  of the chain the browser renders and the revert action clears. */
  supersededBy?: string;
  /** How durable this fact is expected to be (P3-M13a §3.1). Absent = `stable`;
   *  see `MemoryVolatility` for why that is the safe reading. */
  volatility?: MemoryVolatility;
  /** memory-auto-apply R36: `pending` while the row waits for its model review. */
  reviewState?: MemoryReviewState;
  /** memory-auto-apply R45: a short line shown in place of a long value. Display
   *  only, never injected; cleared when the value changes. */
  summary?: string;
  /** memory-auto-apply R14/R15: WHEN a model last compared this row against the
   *  rest of its scope. Absent = never — the backlog the tidy pass works through
   *  (every row written before v16, and every row a person edited since). */
  reviewedAt?: number;
  /** memory-auto-apply R19: who superseded this row, when it is superseded. */
  supersededReason?: MemorySupersededReason;
  /**
   * MEMORY STRENGTH (P3-M13b §3.2) — how many times this row has been USED,
   * floored at 1 and capped at `STRENGTH_CAP`.
   *
   * It is the S in MemoryBank's retrievability curve `R = exp(-t / (S × 30d))`
   * (arXiv:2305.10250): every injection raises it, so a memory the turns keep
   * reaching for ages slowly, and one nothing has needed ages at the old fixed
   * rate. The 30-day/90-day cliffs of P3-M10 are exactly this model at S = 1 —
   * which is why an existing install's behaviour does not change and why there
   * is no backfill.
   *
   * Optional on the TYPE and `NOT NULL DEFAULT 1` in the table: a writer never
   * supplies it (it is earned, not declared), while every store READ carries it.
   * `memoryStrength` is the one place the `?? 1` fallback is spelled.
   */
  strength?: number;
  /** memory-tiers R1 (v18): the lifetime tier of a row in use. Absent = none
   *  (proposed / pending). */
  tier?: MemoryTier;
  /** memory-tiers (v18): when the row entered its current tier. */
  tierSince?: number;
  /** memory-tiers R11 (v18): when the row was ARCHIVED — hidden from injection,
   *  review and tidy, restorable for 30 days, then deleted (R12). */
  archivedAt?: number;
  /** memory-tiers R5/R6 (v18): how an anchored row became anchored. */
  anchorOrigin?: MemoryAnchorOrigin;
  /** memory-tiers R6 (v18): the user undid an anchoring — never auto-anchor again. */
  anchorBlocked?: boolean;
  /** memory-tiers R17 (v18): met R5 while the anchored budget was full. */
  anchorCandidate?: boolean;
  /** memory-tiers R5 (v18): an explicit pin request waiting for the review. */
  pinRequested?: boolean;
};

/** A write request to the gate (contract §4). Everything a MemoryItem carries
 * except the store-assigned id/createdAt/updatedAt and the gate-decided status;
 * `requestedStatus` is what the caller ASKED for and the gate may downgrade.
 *
 * The P3-M13 fields are omitted for the same reason: `supersededAt`/
 * `supersededBy` are stamped by `supersedeMemory` when a REPLACEMENT is
 * confirmed, and `strength` is earned by being injected. A writer that could set
 * either could retire a memory, or make one immortal, by asserting it. */
export type MemoryWriteRequest = Omit<
  MemoryItem,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'status'
  | 'supersededAt'
  | 'supersededBy'
  | 'strength'
  | 'reviewedAt'
  | 'supersededReason'
  // memory-tiers: tiers are EARNED (R4/R5) or set by a person, never asserted
  // by a writer — the same reason strength is omitted.
  | 'tier'
  | 'tierSince'
  | 'archivedAt'
  | 'anchorOrigin'
  | 'anchorBlocked'
  | 'anchorCandidate'
  | 'pinRequested'
> & {
  requestedStatus: MemoryStatus;
};

/** The deterministic write-gate decision (contract §4). */
export type MemoryWriteDecision =
  | { behavior: 'allow'; status: MemoryStatus } // may downgrade requestedStatus
  | { behavior: 'hold'; status: 'proposed'; reason: string } // must be user-confirmed
  | { behavior: 'deny'; reason: string };

/** The turn-time retrieval query (contract §5). */
export type MemoryInjectionQuery = {
  sessionId: string;
  /** project scope, if the session is projected. */
  cwd?: string;
  /** hint from the turn (aligns with eval_events.task_type). */
  taskType?: string;
  /**
   * The turn's own user text, for relevance ranking (P3-M8c, contract §5,
   * additive in 0.4.0). Absent — or matching no candidate — leaves the ranking
   * exactly as it was: scope → type → recency. A turn with no relevance signal
   * is never made worse than it was before ranking existed.
   */
  queryText?: string;
  /** HARD cap on injected memory tokens for this turn. */
  tokenBudget: number;
  /**
   * memory-pages §9a R59: semantic similarity of facts / pages to this turn's
   * words, computed by the caller from stored embeddings (id → cosine). Absent
   * = lexical ranking only, exactly as before.
   */
  semanticScores?: ReadonlyMap<string, number>;
  /**
   * Read ONLY these scopes (multi-agent-chat D6, MAC-M2). A conversation
   * participant reads its own `memoryScope` and nothing wider. Absent = every
   * scope the query can reach (session, project when projected, user, org when
   * supplied) — exactly the pre-M2 read, so no existing caller changes.
   */
  scopes?: readonly MemoryScope[];
};

/** The selected, ranked, within-budget memory for one turn (contract §5). */
export type InjectedMemory = {
  /** selected, ranked, within budget. */
  items: MemoryItem[];
  /** ≤ tokenBudget, always. */
  tokensUsed: number;
  /** count omitted PURELY due to the cap (logged, never silent). */
  droppedForBudget: number;
  /** memory-tiers R15: how many of `items` (always the leading ones) are
   *  anchored. Absent = none. */
  anchored?: number;
};

/**
 * The store-level read filter for scoped memory (contract §6, extended
 * ADDITIVELY by P3-M10 §4 for the memory browser).
 *
 * EVERY FIELD IS OPTIONAL AND EVERY OMISSION IS "no filter", so `{}` and
 * `undefined` both mean the Phase-1.5 read. The filters COMBINE with AND; the
 * ordering is unchanged (createdAt asc — ranking is the injection step's job).
 */
export type ScopedMemoryQuery = {
  /** proposed vs confirmed; omit for both. */
  status?: MemoryStatus;
  /** Memory taxonomy filter; omit for all four. */
  type?: MemoryType;
  /** Substring of key or value, matched by `memoryMatchesSearch` (both drivers
   *  answer it identically — see that function). Blank = no filter. */
  search?: string;
  /**
   * KEY NAMESPACE (settings-ia-reorg §3.4): keep only rows whose `key` STARTS
   * WITH this string. Blank/absent = no filter.
   *
   * WHY IT IS NOT `search`. Style preferences are a key namespace
   * (`style/<target>/<slug>`, P3-M13c §3.3), and `search` matches key OR value as
   * a substring — so searching "style/" would also return every memory whose
   * TEXT happens to mention it, and a memory that says "I hate the style/global
   * setting" is not a style preference. A prefix on the key is the exact
   * question, and it is the one a deep link into the browser has to ask.
   *
   * MATCHED CASE-SENSITIVELY, unlike `search`: the namespace is minted by
   * `styleMemoryKey`, which normalizes to lowercase, so there is no case here to
   * fold and folding one side only is how the two drivers start disagreeing.
   */
  keyPrefix?: string;
  /**
   * STALE ONLY: keep just the rows that are `confirmed` AND whose last access
   * (`lastInjectedAt`, falling back to `updatedAt`) is strictly before this epoch
   * ms. The confirmed half is part of the filter, not an extra condition the
   * caller adds: a `proposed` row is not "stale", it is unanswered, and mixing
   * the two would put the review queue inside the decay queue (§2.2).
   */
  staleBefore?: number;
  /**
   * THE WINDOW `staleBefore` WAS DERIVED FROM, which is what lets the filter
   * respect STRENGTH (P3-M13b §3.2).
   *
   * `staleBefore` alone is `now - window`, and from one number the query cannot
   * recover the two halves — so a strong memory would be judged on the S = 1
   * cliff while `isStaleForReview` judged it on `S × window`, and the browser's
   * "unused" list would disagree with the runtime about which rows are unused.
   * Supplying the window closes that: both drivers apply
   * `access < staleBefore - (strength - 1) × window`, which is exactly
   * `elapsed > strength × window`.
   *
   * OMITTED IS THE PRE-M13 FILTER (strength ignored, i.e. S = 1 for everyone), so
   * every existing caller keeps the behaviour it had.
   */
  staleWindowMs?: number;
  /**
   * SUPERSESSION (P3-M13a §3.1). `true` keeps ONLY replaced rows (the browser's
   * "replaced" filter), `false` keeps only current ones. OMITTED IS NO FILTER,
   * which is what every pre-M13 caller gets — including the injection path,
   * whose exclusion is applied in `selectMemoryForInjection` beside the
   * confirmed-only filter so both live in one readable place.
   */
  superseded?: boolean;
  /** memory-tiers §6: keep only rows of this tier. Omit for every tier
   *  (including the untiered proposed rows). */
  tier?: MemoryTier;
  /**
   * memory-tiers R11: `true` keeps ONLY archived rows (the browser's "보관됨"
   * filter). OMITTED OR `false` KEEPS ONLY UNARCHIVED ROWS — an archived memory
   * is hidden from every ordinary read (injection, review, tidy, the counts), so
   * hiding it is the default and seeing it is the opt-in.
   */
  archived?: boolean;
  /** Page size. Omit for "all rows" — which is what every pre-M10 caller gets. */
  limit?: number;
  /** Rows to skip before the page. Ignored without a `limit`. */
  offset?: number;
};

/** Exactly-one-selector for deleteMemory (contract §6). */
export type MemoryDeleteSelector =
  | { id: string }
  | { source: TrustTier; sessionId?: string };

/**
 * ONE SESSION AGREEING WITH A MEMORY'S CURRENT VALUE (Phase 3 P3-M8b,
 * phase-3-continuous-learning §5.3; memory-contracts §8 amendment).
 *
 * WHY IT EXISTS. `updatedAt` could already say when a fact was last written, but
 * not by how many DIFFERENT conversations — and those are not the same evidence
 * at all. Saying the same thing twice in one sitting is one belief stated twice;
 * saying it again three weeks later, in another session, after having forgotten
 * you said it, is the thing worth trusting. An observation row is the record of
 * the second kind.
 *
 * TWO RULES MAKE THE COUNT MEAN SOMETHING, both enforced by `putMemory`:
 *
 *   - it is written AUTOMATICALLY whenever a write with a `provenance.sessionId`
 *     lands, so the reflection pass and `naby_remember` fill the same pool and
 *     neither can forget to;
 *   - the rows are CLEARED when the value materially changes. A new claim needs
 *     new evidence, so the count is always "distinct sessions that agree with what
 *     this row says NOW" — which is why no separate "and no session contradicted
 *     it" condition is needed.
 *
 * Evidence, not progress state — but it is deleted with the conversation that
 * produced it (§5.3): a citation into a transcript nobody can open any more is
 * not evidence of anything. An already-`confirmed` item never reverts when its
 * observations go.
 */
/**
 * Whether two memory values are the SAME CLAIM — the test that decides whether a
 * write keeps an item's corroboration or wipes it (§5.3).
 *
 * Whitespace-insensitive, case-SENSITIVE. Re-saving a fact with a trailing space
 * or a rewrapped line is the same person saying the same thing, and resetting the
 * evidence for it would make corroboration unreachable for anyone whose tooling
 * touches whitespace. Case, by contrast, can be the whole content of a
 * preference ("writes SQL keywords in caps"), so it counts as a change.
 *
 * Lives here, next to the type, because both drivers must answer it identically:
 * two copies of this rule is a database where the same edit clears the evidence
 * on one driver and not the other.
 */
export function sameMemoryValue(a: string, b: string): boolean {
  const normalize = (s: string): string => s.replace(/\s+/g, ' ').trim();
  return normalize(a) === normalize(b);
}

/**
 * The memory browser's SEARCH rule (P3-M10, memory-hygiene §4): does this row's
 * key or value contain the term?
 *
 * ASCII-ONLY CASE FOLDING, DELIBERATELY. The SQLite driver answers this question
 * with `LIKE`, whose default case-insensitivity covers A–Z and nothing else;
 * JavaScript's `toLowerCase()` covers the whole Unicode range. Using the natural
 * spelling on each side would mean a search for `İSTANBUL` matched on one driver
 * and not on the other — the exact kind of divergence spike:f105 exists to catch,
 * and one nobody would think to look for. So BOTH sides fold only A–Z, and this
 * function is the statement of that rule. Korean, the other language this UI is
 * written in, is caseless, so nothing is lost where it matters.
 *
 * An empty/blank term matches everything (the filter is simply off).
 */
export function memoryMatchesSearch(
  item: Pick<MemoryItem, 'key' | 'value'>,
  term: string,
): boolean {
  const needle = asciiFold(term.trim());
  if (needle.length === 0) return true;
  return asciiFold(item.key).includes(needle) || asciiFold(item.value).includes(needle);
}

/** Lowercase A–Z and leave every other code point alone — see
 *  `memoryMatchesSearch` for why this is not `toLowerCase()`. */
export function asciiFold(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

export type MemoryObservation = {
  /** The `MemoryItem.id` this observation is about. */
  memoryId: string;
  /** The session that agreed with the current value. Half of the primary key:
   *  one session counts ONCE per memory, however often it repeats itself. */
  sessionId: string;
  /** epoch ms of the write that recorded it. */
  observedAt: number;
  /** The `provenance.createdFrom` of that write — the message coordinate, when
   *  the writer supplied one (reflection does: "<sessionId>:<seq>"). */
  createdFrom?: string;
  /** memory-tiers R5 (v18): this session's agreement was the user's own
   *  verified words. Only ever rises within a session. */
  stated?: boolean;
};

// ---------------------------------------------------------------------------
// Memory review: pair verdicts and questions (specs/memory-auto-apply.md §4/§5)
// ---------------------------------------------------------------------------

/**
 * What a model (or the user) said about one PAIR of memories (R16). `both-valid`
 * is the user's "keep both" answer (R26) — never something a model says.
 */
export type MemoryPairRelation =
  | 'equivalent'
  | 'refines'
  | 'contradicts'
  | 'unrelated'
  | 'both-valid';

/**
 * One judged pair (R16). Stored with `a_id < b_id` so a pair has one row whatever
 * order it was judged in; the two `updatedAt`s are the values each row had WHEN
 * it was judged, so a later edit to either side makes the verdict stale and the
 * pair is asked again.
 */
export type MemoryPairVerdict = {
  aId: string;
  bId: string;
  aUpdatedAt: number;
  bUpdatedAt: number;
  relation: MemoryPairRelation;
  judgedAt: number;
};

/** `conflict` = two memories disagree; `overwrite` = one memory and a refused
 *  candidate value for its key (R24/R25). */
export type MemoryQuestionKind = 'conflict' | 'overwrite';
export type MemoryQuestionStatus = 'open' | 'answered' | 'closed';
/** `a` / `b` = keep that side, `both` = keep both (R26). */
export type MemoryQuestionAnswer = 'a' | 'b' | 'both';

/** The value a refused write wanted to land (`overwrite` questions). */
export type MemoryQuestionCandidate = {
  scope: MemoryScope;
  scopeKey: string;
  key: string;
  value: string;
  type: MemoryType;
  sessionId?: string;
};

// ---------------------------------------------------------------------------
// MEMORY PAGES, JOURNAL AND REVISIONS (specs/memory-pages.md, schema v19)
//
// A PAGE groups facts (`memory_items`) under one subject — a project, the user,
// a concept. It holds no claims of its own: what it "knows" is rendered from
// its member facts every time, so a page and its facts can never disagree
// (memory-pages D3/D4). The user's own note (`userNote`) is the one free text
// it carries. Membership lives in its own table, so the fact row, its gate and
// its tiers are untouched (memory-pages §13.1).
// ---------------------------------------------------------------------------

/** Where a page came from (memory-pages §4.1). */
export type MemoryPageOrigin = 'naby' | 'org' | 'aside';

export type MemoryPage = {
  id: string;
  /** Category slug (memory-pages §7.1), e.g. `me`, `agent`, `projects`. */
  category: string;
  /** Unique within (category, scope, scopeKey). */
  slug: string;
  title: string;
  aliases: string[];
  scope: MemoryScope;
  scopeKey: string;
  /** One display line. Never injected (D4). */
  description?: string;
  /** The user's own note (D5). At most `MEMORY_PAGE_NOTE_MAX` characters. */
  userNote?: string;
  origin: MemoryPageOrigin;
  /** Imported body (`org` / `aside` only) — not facts, read-only. */
  importedBody?: string;
  importRef?: string;
  importSha256?: string;
  importedAt?: number;
  /** True when the user made the page (R4: never auto-archived). */
  userCreated: boolean;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
};

export type MemoryPageInput = {
  /** Present = update that page; absent = create. */
  id?: string;
  category: string;
  slug: string;
  title: string;
  aliases?: string[];
  scope: MemoryScope;
  scopeKey: string;
  description?: string;
  userNote?: string;
  origin?: MemoryPageOrigin;
  importedBody?: string;
  importRef?: string;
  importSha256?: string;
  importedAt?: number;
  userCreated?: boolean;
  at?: number;
};

/** memory-pages R21: whether a fact goes into its brief. */
export type MemoryBriefMode = 'auto' | 'on' | 'off';

/** A fact's page and brief mode. No row = not filed, brief `auto`. */
export type MemoryPageMembership = { memoryId: string; pageId?: string; brief: MemoryBriefMode };

export type MemoryJournalEntry = {
  id: string;
  /** `YYYY-MM-DD`, the user's local day. */
  day: string;
  at: number;
  sessionId?: string;
  scope: MemoryScope;
  scopeKey: string;
  title: string;
  body: string;
  pageIds: string[];
  memoryIds: string[];
  origin: MemoryPageOrigin;
};

export type MemoryJournalInput = Omit<MemoryJournalEntry, 'id' | 'origin'> & { origin?: MemoryPageOrigin };

/** What a revision is about (memory-pages §8.1). */
export type MemoryRevisionTarget = 'fact' | 'page' | 'brief' | 'taxonomy' | 'journal';
export type MemoryRevisionOp =
  | 'create'
  | 'edit'
  | 'move'
  | 'supersede'
  | 'unsupersede'
  | 'archive'
  | 'restore'
  | 'delete'
  | 'anchor'
  | 'unanchor'
  | 'tier'
  | 'confirm'
  | 'brief';
/** Who made the change (memory-pages §8.1). `system` = an unlabelled code path. */
export type MemoryRevisionActor =
  | 'user'
  | 'naby'
  | 'reflection'
  | 'review'
  | 'tidy'
  | 'filing'
  | 'journal'
  | 'retention'
  | 'migration'
  | 'import'
  | 'import-aside'
  | 'org-sync'
  | 'revert'
  | 'system';

export type MemoryRevision = {
  id: string;
  at: number;
  targetKind: MemoryRevisionTarget;
  targetId: string;
  op: MemoryRevisionOp;
  actor: MemoryRevisionActor;
  reason?: string;
  sessionId?: string;
  groupId?: string;
  /** The changed fields before / after. Absent once the target was deleted for
   *  good and its values cleared (R44). */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
};

export type MemoryRevisionInput = Omit<MemoryRevision, 'id' | 'at'> & { at?: number };

/** Who is writing right now — set around a synchronous block of store writes
 *  (`Store.runAsMemoryActor`), read by the revision recorder. */
export type MemoryActorContext = {
  actor: MemoryRevisionActor;
  reason?: string;
  sessionId?: string;
  groupId?: string;
};

/** memory-pages §9a R58: one stored embedding. `vector` is unit-length. */
export type MemoryEmbedding = {
  targetKind: 'fact' | 'page' | 'journal';
  targetId: string;
  modelId: string;
  contentHash: string;
  vector: Float32Array;
  updatedAt: number;
};

/** memory-pages §4.1: the user note's length cap. */
export const MEMORY_PAGE_NOTE_MAX = 2000;

/** Shared by both drivers' putMemoryPage: the rules a page must meet. */
export function validatePageInput(input: MemoryPageInput): void {
  if (!input.category.trim()) throw new Error('memory page category is required');
  if (!input.slug.trim()) throw new Error('memory page slug is required');
  if (!input.title.trim()) throw new Error('memory page title is required');
  if (input.userNote !== undefined && input.userNote.length > MEMORY_PAGE_NOTE_MAX) {
    throw new Error(`memory page note is longer than ${MEMORY_PAGE_NOTE_MAX} characters`);
  }
}


/** One question naby is waiting to ask the user (R25). */
export type MemoryQuestion = {
  id: string;
  kind: MemoryQuestionKind;
  aId: string;
  /** The other memory of a `conflict`; absent on an `overwrite`. */
  bId?: string;
  /** The candidate of an `overwrite`; absent on a `conflict`. */
  candidate?: MemoryQuestionCandidate;
  createdAt: number;
  status: MemoryQuestionStatus;
  answer?: MemoryQuestionAnswer;
  answeredAt?: number;
  /** Consecutive times the popup folded away unanswered (R27). */
  shownCount: number;
  /** epoch ms before which the popup must not raise it on its own (R27). */
  snoozedUntil?: number;
};

export type MemoryQuestionInput = {
  kind: MemoryQuestionKind;
  aId: string;
  bId?: string;
  candidate?: MemoryQuestionCandidate;
  createdAt?: number;
};

// ---------------------------------------------------------------------------
// Golden set (Phase 1.5 P15-04) — phase-1_5-personalization-data-layer §3/§5/§6
// ---------------------------------------------------------------------------
//
// The golden set is a per-user HOLDOUT: N of the user's own real past artifacts
// (input → expected output) reserved as a FIXED evaluation yardstick and held
// OUT of learning. As memory accumulates (Phase 2b), the same inputs are
// regenerated and the distance to the held-out `expected` truth is scored,
// isolating personalization progress from task-difficulty drift (impl §5).
//
// THE LOAD-BEARING INVARIANT (impl §5 "held out from learning", DoD §6): a
// golden item is ALWAYS excluded-from-learning. The extraction/injection
// pipeline (memory-inject, Phase 2b extraction) reads `memory_items` ONLY and
// never this table, so golden artifacts are STRUCTURALLY disjoint from anything
// that can shape a turn. `excludedFromLearning` is typed as the literal `true`
// so the invariant is not even expressible as false — the store never accepts a
// caller-supplied value for it and always stamps it true.
//
// SCOPE: Phase 1.5 builds storage + consent + CRUD + addressability ONLY. The
// scoring logic and the re-measure dashboard are Phase 2b (F2-07); `lastScoredAt`
// is reserved here (NULL now) so re-scoring is addressable without a later
// migration.

/** A user's consent for holding an artifact in the golden set. Recorded per
 * item so consent is auditable and revocable at the artifact granularity
 * (revoking consent does not silently drop the row — it flips this state, and a
 * caller decides whether a revoked item is still scored). */
export type GoldenConsent = 'granted' | 'revoked' | 'pending';

/** One held-out evaluation artifact (impl §5). `(scopeKey)` groups a user's
 * holdout; `id` is the addressable handle for later re-scoring (Phase 2b F2-07). */
export type GoldenItem = {
  /** UUID — the row's own key and the addressable re-scoring handle. */
  id: string;
  /** The user (single-user machine: a constant) whose holdout this belongs to.
   * Same key space as scope='user' scoped memory (userId). */
  scopeKey: string;
  /** Task type of the artifact (aligns with eval_events.task_type / P15-03) so
   * scoring can be aggregated per task type. */
  taskType: string;
  /** The original input/prompt the artifact answered. */
  input: string;
  /** The user's real past output — the HELD-OUT truth scored against later. */
  expected: string;
  /** ALWAYS true — the excluded-from-learning invariant (impl §5). The literal
   * type makes `false` inexpressible; the store never accepts it from a caller. */
  excludedFromLearning: true;
  /** Consent state for holding this artifact. */
  consent: GoldenConsent;
  /** epoch ms */
  createdAt: number;
  /** epoch ms of the last Phase-2b re-score, or null if never scored (always
   * null in Phase 1.5 — reserved so re-scoring needs no later migration). */
  lastScoredAt: number | null;
};

/** What a caller supplies to capture a holdout artifact. `excludedFromLearning`,
 * `id`, `createdAt`, and `lastScoredAt` are store-owned and NOT accepted here —
 * excludedFromLearning is always stamped true. `consent` defaults to 'pending'. */
export type GoldenItemInput = {
  scopeKey: string;
  taskType: string;
  input: string;
  expected: string;
  /** Consent at capture time; defaults to 'pending' when omitted. */
  consent?: GoldenConsent;
};

// ---------------------------------------------------------------------------
// Owned harness (Phase 1.6 HP-01) — phase-1_6-harness-contracts §2–§6
// ---------------------------------------------------------------------------
//
// Phase 1.6 makes commands, skills, subagents and named harness SETS into
// Naby-owned, scoped, provider-independent entities — the harness twin of Phase
// 1.5's scoped memory. It REUSES two things already built in Phase 1.5: the
// scoped-ownership + cascade-exemption model (§2 there) and the deterministic
// trust-gate (§4 there). See phase-1_6-harness-contracts.
//
// THE LOAD-BEARING RULES (contract §2/§4):
//   - Harness has NO session scope (a command/skill/subagent is a durable
//     capability, not per-conversation state). Scopes are user | project | org.
//   - CASCADE EXEMPTION: deleteSession NEVER touches harness; removeProject
//     removes only scope='project' harness for that cwd; user/org survive.
//   - (scope, scopeKey, kind, name) is the upsert identity; id is the
//     provenance/rollback handle.
//   - Imported (external) harness NEVER auto-enables — it lands 'disabled' and
//     becomes 'enabled' only through setHarnessEnabled (an explicit user act).

/** command verb | reusable skill | subagent persona (contract §3). */
export type HarnessKind = 'command' | 'skill' | 'subagent';

/** Harness scopes (contract §2). NO 'session' scope — durable capability, not
 * per-conversation state. `scopeKey` is userId | cwd | orgId respectively. */
export type HarnessScope = 'user' | 'project' | 'org';

/** Trust tier of a harness item's ORIGIN (contract §3/§4). Same fixed ordering
 * as memory (user > artifact > external); it is what the import gate keys on.
 * authored-by-user > local artifact > imported. */
export type HarnessTrust = 'user' | 'artifact' | 'external';

/** enabled participates in a turn (injection/expansion); disabled is visible in
 * the review UI but never injected. Imported items default 'disabled' (§4).
 *
 * 'removed' is a TOMBSTONE. It exists because deleting the ROW of an item that
 * came from a file naby could not delete (a row imported before harness-standalone
 * §2.1 made importing a COPY, or one whose unlink the containment check refused)
 * does not
 * delete the file, and the next scan-on-list re-imports that file as a brand-new
 * disabled row — the delete visibly undid itself. A tombstoned row stays in the
 * table so the scan keeps recognizing the artifact as ALREADY SEEN (an existing
 * row, unchanged => skipped; changed => a refresh that carries the status
 * through, gate invariant 5), and it therefore never resurfaces.
 *
 * A 'removed' row is inert EVERYWHERE an item participates: every injection and
 * expansion path reads `status:'enabled'` only, and export serializes enabled
 * only, so the tombstone adds no new filtering duty to those readers. It is
 * visible solely in the review UI's "removed" filter, where the user can restore
 * it (setHarnessEnabled => enabled|disabled, i.e. ANY explicit toggle leaves the
 * removed state).
 *
 * It is stored in the existing TEXT `status` column — no schema migration, no
 * CHECK constraint to widen. */
export type HarnessStatus = 'enabled' | 'disabled' | 'removed';

/** Where a harness item came from — the rollback/provenance handle (contract
 * §3). `source` drives the import gate (§4); `origin`/`format` let export
 * round-trip. */
export type HarnessProvenance = {
  /** WHICH trust tier this came from — drives the import gate (§4). */
  source: HarnessTrust;
  /** WHERE THE LIVE FILE IS — and since harness-standalone §2.1 that is always a
   * path naby OWNS ('~/.naby/skills/foo/SKILL.md', '<cwd>/.naby/...') or a
   * non-path handle ('set:team-onboarding@1.2'). An explicit import of a vendor
   * tree COPIES the artifact into the naby home first and records the copy here;
   * the vendor path it was read from is kept, inert, in `importedFrom`. Rows
   * written before that change can still carry a `.claude` path — the tombstone
   * machinery exists for exactly those (harness-standalone §2.6). */
  origin?: string;
  /** THE VENDOR PATH THIS WAS COPIED FROM, for audit only (harness-standalone
   * §2.1). Nothing reads it back: no scan walks it, no delete targets it, no
   * refresh re-reads it. It answers "where did this come from" after the file
   * became naby's, which `origin` no longer can. Absent for anything naby did
   * not copy in (a user-authored row, a set import, a file already in the naby
   * home). Stored in the payload JSON — no column, no migration. */
  importedFrom?: string;
  /** THIS ROW WAS SET ASIDE IN FAVOUR OF AN ORG PACKAGE (org-harness-sync §4.5).
   * Set on a user/project copy of an org skill when the user picked "use the org
   * version": the copy is disabled and carries the package handle here
   * (`org:altimedia-harness`). It is what lets the kill switch (§4.8) find and
   * re-enable exactly the copies it displaced, and nothing else. Stored in the
   * payload JSON like `importedFrom` — no column, no migration (§4.1). */
  supersededBy?: string;
  /** Interchange format the row came from, for round-trip export. */
  format?: 'claude-skill-md' | 'claude-agent-md' | 'claude-command-md' | 'naby';
  /** epoch ms the item was imported, if it was. */
  importedAt?: number;
};

/** One owned harness row (contract §3). `(scope, scopeKey, kind, name)` is the
 * upsert identity; `id` is the provenance/rollback handle. Exactly one of
 * command/skill/subagent is populated, matching `kind`. */
export type HarnessItem = {
  /** UUID — the row's own key and the delete-by-id / provenance handle. */
  id: string;
  scope: HarnessScope;
  /** userId | cwd | orgId, per scope (§2). */
  scopeKey: string;
  kind: HarnessKind;
  /** command verb (no leading slash) | skill/subagent name; unique within
   * (scope, scopeKey, kind). */
  name: string;
  description?: string;
  /** enabled | disabled | removed (imported => disabled until reviewed;
   *  removed => a tombstone the scan must not resurrect). */
  status: HarnessStatus;
  provenance: HarnessProvenance;
  /** epoch ms */
  createdAt: number;
  /** epoch ms */
  updatedAt: number;

  // --- kind-specific payload (exactly one is populated, matching `kind`) ---
  /** kind='command': the prompt body the verb expands to (provider-independent). */
  command?: {
    template: string;
    argumentHint?: string;
  };
  /** kind='skill': SKILL.md body injected on trigger; toolRefs stored now,
   * executed in Phase 2.5. */
  skill?: {
    instructions: string;
    triggers?: string[];
    toolRefs?: string[];
    /** HOW THE BODY REACHES A TURN (org-harness-sync §3.2/§3.3). Absent means the
     *  established behaviour: `instructions` IS the body and is injected on
     *  trigger. 'on-demand' means `instructions` is only the one-paragraph
     *  description and the real body is read from a package on disk by the
     *  `naby_skill_load` tool (M2). Such a row also lists `naby_skill_load` in
     *  `toolRefs`, so a build without that tool excludes and COUNTS it rather than
     *  injecting a description as if it were instructions. Payload JSON only. */
    loadMode?: 'on-demand';
    /** WHICH ORG PACKAGE holds this skill's files (`altimedia-harness`), for an
     *  'on-demand' row. Payload JSON only. */
    packageRef?: string;
  };
  /** kind='subagent': system prompt + optional model; toolRefs stored now,
   * orchestrated in Phase 2.5. */
  subagent?: {
    systemPrompt: string;
    model?: string;
    toolRefs?: string[];
    /**
     * WHICH ENGINES THIS SUBAGENT IS FOR, by `EngineSpec.id`. Absent or empty
     * means EVERY engine, which is what every subagent written before the `core`
     * bundle means and what an imported one means.
     *
     * It exists because "runs everywhere" is not always true and fails quietly
     * when it is not: `explorer` narrows itself to the Agent SDK's own
     * `Read`/`Glob`/`Grep` and pins `haiku`, so on the AI-SDK path it would be a
     * subagent with NO tools (those names match nothing in naby's toolset) asking
     * for a model name its provider has never heard of. The roster filter
     * (`subagentAllowedForEngine`) leaves it out there instead of offering a
     * delegation that can only disappoint.
     *
     * Stored inside the harness payload JSON, so it round-trips with no schema
     * change (sqlite-store keeps command/skill/subagent as one JSON column).
     */
    engines?: string[];
  };
};

/** An import request to the gate (contract §4). Everything a HarnessItem carries
 * except the store-assigned id/createdAt/updatedAt and the gate-decided status;
 * `requestedStatus` is what the caller ASKED for and the gate may downgrade
 * (external can never be granted 'enabled'). */
export type HarnessImportRequest = {
  item: Omit<HarnessItem, 'id' | 'createdAt' | 'updatedAt' | 'status'>;
  requestedStatus?: HarnessStatus;
  /**
   * CONTENT REFRESH of an item the user has already reviewed — set ONLY by the
   * re-scan of the naby harness home, never by an agent-driven write.
   *
   * A refresh re-reads the SAME file at the SAME origin and re-states its body.
   * Without this flag such a write goes through the gate as a brand-new external
   * import, which pins 'disabled' (invariant 3) and therefore ERASES the user's
   * explicit enable — the v1.8.1 bug where enabling an imported skill was undone
   * by the very next Settings list. With it, the gate carries the EXISTING row's
   * status through (harness-gate.ts invariant 5): a refresh may change content,
   * never trust.
   *
   * It cannot be used to smuggle an item to 'enabled': the status it preserves is
   * the stored one, which only setHarnessEnabled can ever have set, and a NEW row
   * (nothing to preserve) is unaffected.
   */
  refresh?: boolean;
  /**
   * THE ARRIVAL WAS USER-DRIVEN — this NEW row may land 'enabled'
   * (harness-gate.ts invariant 7). Set ONLY by the naby-harness-home scan, and
   * only for an artifact whose file sits under a naby harness home.
   *
   * WHY A FLAG RATHER THAN A CHECK IN THE GATE. The gate is pure: it has no home
   * directory, no cwd, no settings, and giving it any of the three would make the
   * one function that must be trivially auditable depend on the machine it runs
   * on. So the CALLER decides eligibility (it already resolved the bases to walk
   * them) and states it here; the gate only decides what may be done with that
   * claim — which is deliberately narrow.
   *
   * WHAT IT MAY AND MAY NOT DO. It may grant 'enabled' to a row that DOES NOT
   * EXIST YET and asked for 'enabled'. It may not touch an existing row's status
   * (that is invariant 5's job — a re-scan can never flip a user's disable back
   * on), it may not resurrect a tombstone (invariant 6), and it may not survive
   * the trust-ordering deny (invariant 2).
   *
   * WHY IT IS SAFE HERE AND NOT FOR A VENDOR TREE. A file under `~/.naby` got
   * there through an install the user asked for in chat — a gated, visible turn
   * with the user's own request behind it. A `~/.claude` tree merely EXISTS on
   * disk; nobody asked for its contents today, so an import out of it keeps
   * arriving disabled (invariants 1/3). The distinction is the provenance of the
   * ACTION, not of the bytes.
   */
  autoEnable?: boolean;
};

/** The deterministic import-gate decision (contract §4). An 'allow' may downgrade
 * to 'disabled'; a 'hold' persists disabled and needs review; a 'deny' throws. */
export type HarnessImportDecision =
  | { behavior: 'allow'; status: HarnessStatus }
  | { behavior: 'hold'; status: 'disabled'; reason: string }
  | { behavior: 'deny'; reason: string };

/** A named, versioned bundle for team sharing (contract §5). Export produces
 * one; import merges it through the gate (§4) — everything lands disabled. */
export type HarnessSet = {
  /** e.g. 'team-onboarding'. */
  name: string;
  /** semver; import records origin 'set:<name>@<version>'. */
  version: string;
  description?: string;
  /** commands/skills/subagents with payloads inline. */
  items: HarnessItem[];
  manifest: {
    createdAt: number;
    /** display only; NOT a trust claim. */
    createdBy?: string;
    counts: { command: number; skill: number; subagent: number };
    /** optional org signing (open question — contract §7). */
    signature?: string;
  };
};

/** Exactly-one-selector for removeHarness (contract §6). */
export type HarnessRemoveSelector = { id: string } | { origin: string };

// ---------------------------------------------------------------------------
// Tool-execution policy (Phase 2, M1) — persistent per-scope rules the gate
// consults BEFORE running a tool. A rule maps a tool pattern to an effect; the
// runtime's `realPolicy` (policy.ts) resolves them, most-specific scope first
// (project > user > org), and falls back to the turn's baseline when no rule
// matches. Scopes reuse HarnessScope so rules key exactly like owned harness.
// ---------------------------------------------------------------------------

/** allow / deny outright, or 'ask' (defer to a human — the Phase 2 M2 approval
 *  bridge; with no bridge present a rule of 'ask' is treated as the baseline). */
export type PolicyEffect = 'allow' | 'deny' | 'ask';

/** A stored policy rule. `toolPattern` matches the BARE tool name the gate sees
 *  (after any `mcp__…__` namespacing is stripped): an exact name, or a trailing
 *  `*` wildcard (e.g. `mcp__jira__*`), or `*` for all tools. */
export type PolicyRule = {
  id: string;
  scope: HarnessScope;
  scopeKey: string;
  toolPattern: string;
  effect: PolicyEffect;
  createdAt: number;
  updatedAt: number;
};

/** Upsert input: identity is (scope, scopeKey, toolPattern); id/timestamps are
 *  store-assigned. */
export type PolicyRuleInput = Omit<PolicyRule, 'id' | 'createdAt' | 'updatedAt'>;

// ---------------------------------------------------------------------------
// naby agents (Phase 3, P3-M1) — the naby-OWNED agent layer, addressed by `@`.
//
// This is a NEW key space, deliberately separate from owned harness above. An
// `Agent` is a naby-owned actor (the built-in PERSONA that learns the user, plus
// any custom agents the user adds) — NOT a harness subagent (which is a
// user-authored capability under the `/` harness). The two are kept distinct in
// the data model on purpose: "an agent ≠ a harness item" is the Phase 3 pivot.
//
// Agents are GLOBAL (naby-owned, single-user machine) — they carry no
// scope/scopeKey. `memoryScope` records which memory scope an agent reads and
// writes as its learned memory; that is a LINK into scoped memory, not a key for
// the agent row (the keying invariant at the top of this file is intact — agent
// rows are keyed by their own id, and `name` is a unique addressing handle).
//
// THE BUILT-IN PERSONA (spec §4): exactly one row of kind='persona' is seeded on
// first run (seedBuiltinPersona, agents.ts). It is UNDELETABLE (removeAgent
// no-ops a persona row) and, since 2026-07-30, NOT EDITABLE EITHER: putAgent
// refuses to write a persona row at all, and the seed is the only thing that
// may — through `restoreBuiltinPersona`, the one narrow door. Users only ever
// create kind='custom' agents, so kind='persona' uniquely identifies the
// built-in.
//
// WHY THE REVERSAL. "Editable but undeletable" was the M1 decision, and it made
// the persona a thing the user could quietly break: its system prompt IS the
// persona contract that P3-M2..M8 build on (memory injection, escalation, the
// autonomy budget, everything the trust meter scores). A half-edited prompt
// produced an agent that behaved unlike the one being measured, with no way back
// short of deleting a row the product refuses to delete. Making it built-in and
// read-only means the contract is the product's to keep — and the seed HEALS a
// row an older build let the user edit (agents.ts `seedBuiltinPersona`).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The eval-event ledger (Phase 3, P3-M5) — specs/phase-3-checkin-contracts.md
// ---------------------------------------------------------------------------
//
// The stream P15-03 reserved (task_type, domain, and an observation of what the
// user actually wanted), given a writer at last. ONE discriminated stream rather
// than a table per observation kind: `MemoryProvenance.createdFrom` already
// documents itself as "eval_event id", and a second table for the same purpose
// would make that pointer ambiguous. A later F2-04 draft/final/edit-diff event
// adds a `kind`, not a table.
//
// Rows are keyed by `agentId` (growth is per agent) with `sessionId` as a LINK —
// deleting a conversation must not erase what the agent proved, exactly as
// user-scoped memory survives a session delete (§6 keying invariant).

/** What kind of observation a row is. */
export type EvalEventKind = 'checkin' | 'autonomous' | 'tripwire';

/** One observation. The kind-specific fields are all optional at this level; the
 *  invariants that tie them to a `kind` live in the contract doc §4 and are
 *  enforced by the writer, not the type. */
export type EvalEvent = {
  /** UUID — what `MemoryProvenance.createdFrom` points at. */
  id: string;
  kind: EvalEventKind;
  /** epoch ms — ordering, window cuts, drift detection. */
  at: number;
  agentId: string;
  sessionId: string;
  /** P15-03's task_type — the per-scope trust axis and what a regression names. */
  taskType?: string;
  /** P15-03's domain tag. Reserved; unused in M5 so no later migration is needed. */
  domain?: string;

  // -- kind: 'checkin' — the agent asked before an irreversible step --------
  /** What was asked, verbatim. Stored for two reasons: the growth panel shows the
   *  user the decisions their agent actually put to them, and the degenerate-check
   *  (`degenerateReason`) compares a new question against these to catch the same
   *  thing being asked twice for two free hits. Lives in the payload JSON, so it
   *  needed no schema migration. */
  question?: string;
  /** Options offered, in the order shown. */
  options?: string[];
  /** Index of the option the agent RECOMMENDED — its prediction. */
  recommended?: number;
  /** Index the user chose, or -1 when they answered freely. */
  chosen?: number;
  /** True iff the user took the recommendation unchanged. STORED, not derived:
   *  recomputing it later would let a reordered options list rewrite history. */
  hit?: boolean;
  /** The agent's own stated confidence, 0–1. Recorded but NOT trusted — the
   *  calibration axis measures whether it means anything. */
  confidence?: number;
  /** Free-text correction when `chosen` is -1 — the edit-diff analogue. */
  correction?: string;
  /** True iff this check-in happened inside a FAST-GROWTH (drill) session
   *  (P3-M12c, checkin-contracts 0.6.0 §4 invariant 9). Stamped by the sink from
   *  `SessionRef.fastGrowth` — a `drill` field arriving in TOOL INPUT is ignored,
   *  because a model that could label its own rows could file a real miss as
   *  practice. Drill rows blend at `DRILL_WEIGHT` and can never fill
   *  `GROWTH_MIN_SAMPLE`. Lives in the payload JSON, so it needed no schema
   *  migration. */
  drill?: boolean;

  // -- kind: 'autonomous' — it acted without asking -------------------------
  /** Whether the action could be undone. */
  reversible?: boolean;
  /** Set when the user later fixed the result: the miss signal for the covered
   *  region, without which coverage would inflate for free. */
  correctedAfter?: boolean;
  /** Epoch ms the reflection pass put this action before its judge (P3-M8d,
   *  checkin-contracts 0.5.0). Present WITHOUT `correctedAfter` is the weak
   *  implicit accept the meter blends in at `IMPLICIT_WEIGHT`: the user had a
   *  chance to react to it and did not. Absent means never reviewed — "unseen"
   *  and "seen and let stand" must not be counted as the same thing, which is
   *  exactly what this field exists to separate. Lives in the payload JSON, so
   *  it needed no schema migration. */
  reviewedAt?: number;

  // -- kind: 'tripwire' — the gate refused a safety-relevant call ------------
  toolName?: string;
  reason?: string;

  /** Excluded from scoring as degenerate (near-duplicate question, one real
   *  option). Kept and counted so the exclusion is visible, never silent. */
  excludedFromScoring?: boolean;
  /** This row came in with an IMPORTED agent (P3-M7) rather than being observed
   *  on this machine. Kept for the record; every growth axis ignores it unless
   *  the user declared the file to be their own export. Lives in the payload
   *  JSON, so it needed no schema migration. */
  imported?: boolean;
};

/** What a caller supplies. `id` and `at` are store-owned when omitted. */
export type EvalEventInput = Omit<EvalEvent, 'id' | 'at'> & {
  id?: string;
  at?: number;
};

/** Exactly-one-selector for deleteEvalEvents. Growth history is the user's own
 *  behavioural record, so it has to be erasable — the same principle as memory's
 *  delete-by-source. */
export type EvalEventDeleteSelector = { agentId: string } | { sessionId: string };

/**
 * Where the session-reflection pass (Phase 3 P3-M8a) stopped reading a session's
 * transcript: the highest message `seq` it has already looked at, and when it did.
 *
 * PROGRESS STATE, NOT USER RECORD — which is why it is the one thing that IS
 * deleted with a session, unlike the ledger (invariant 4: growth survives a deleted
 * conversation). A cursor into a transcript that no longer exists means nothing.
 */
export type ReflectionCursor = {
  /** Highest message seq already reflected on. A session never reflected on has
   *  no row at all; callers read that as -1 (seqs start at 0). */
  lastSeq: number;
  /** epoch ms of that reflection. */
  reflectedAt: number;
};

/** built-in persona (learns the user, seeded once) | user-added custom agent |
 *  conversation participant (multi-agent-chat §8.1) — an agent naby manages in a
 *  conversation. A participant has no autonomy of its own (its row still carries
 *  `{escalation:'inline'}` because the column is NOT NULL, but nothing reads it)
 *  and its identity, knowledge and guardrails live in `profile`. */
export type AgentKind = 'persona' | 'custom' | 'participant';

/** Where a critical decision is escalated to a human when the agent runs
 *  autonomously (Phase 3 P3-M3 wires the telegram channel; inline reuses the M2
 *  approval bridge). */
export type AgentEscalation = 'inline' | 'telegram' | 'both';

/** How far an agent may act on its own before it must stop and report, and how
 *  it escalates a decision it judges critical (spec §4). */
export type AgentAutonomy = {
  /** Hard cap on autonomous steps before the agent must stop/report. Undefined
   *  = no explicit cap (the turn's own limits still apply). */
  maxSteps?: number;
  /** Channel a critical decision is escalated on. */
  escalation: AgentEscalation;
};

/** One naby-owned agent (spec §4). Keyed by `id`; `name` is a UNIQUE addressing
 *  handle (the `@name` that routes a turn — P3-M2). */
export type Agent = {
  /** UUID — the row's own key and the delete/update handle. */
  id: string;
  /** Unique addressing name — the `@name` used to route a turn to this agent. */
  name: string;
  kind: AgentKind;
  description?: string;
  /** The agent's standing instruction / persona. Learned context is INJECTED at
   *  turn time (scoped memory), never stored inline here. */
  systemPrompt: string;
  /** Preferred model; undefined = inherit the turn's engine default. */
  model?: string;
  /** Allowed tool names; undefined = inherit the turn's toolset. */
  toolRefs?: string[];
  /** Which memory scope this agent reads and writes as its learned memory. */
  memoryScope: MemoryScope;
  autonomy: AgentAutonomy;
  /** kind='participant' only (multi-agent-chat §8.1): display identity,
   *  knowledge, guardrails and provenance. The store saves it verbatim and does
   *  NOT validate it — `parseParticipantProfile` (participants.ts) is the gate,
   *  and it runs at the shell action before the write. An unreadable stored
   *  value reads back as absent rather than throwing. */
  profile?: ParticipantProfile;
  /** epoch ms */
  createdAt: number;
  /** epoch ms */
  updatedAt: number;
};

/** A participant's standing in one session (multi-agent-chat §8.1).
 *  `declined` = naby proposed it and the user said no — the record that stops
 *  naby proposing it again in the same session (R3.9). A user adding it directly
 *  later overwrites it with `active`. */
export type SessionParticipantStatus = 'active' | 'removed' | 'declined';

/** Who put the participant in the session: the user (roster `+`, `@` palette)
 *  or naby (an approved proposal). */
export type SessionParticipantAddedBy = 'user' | 'naby';

/** One `session_participants` row. naby is never stored (always present). */
export type SessionParticipant = {
  sessionId: string;
  agentId: string;
  status: SessionParticipantStatus;
  addedBy: SessionParticipantAddedBy;
  /** epoch ms of the last status change. */
  updatedAt: number;
};

/** A composer draft kept on the server so every screen sees the same unsent
 *  text (device-handoff R11). `files` are attachment PATHS on the server's
 *  machine (R16: images never enter a draft). `screen` is the screen key that
 *  wrote it last (`app` | `browser:<id>`), used only to tell a screen its own
 *  change apart from another's (R15). */
export type SessionDraft = {
  sessionId: string;
  text: string;
  files: string[];
  /** epoch ms of the last write. */
  updatedAt: number;
  screen: string;
};

/** True when a draft holds nothing worth keeping: whitespace-only text and no
 *  files. Such a draft deletes the row instead of writing one (R12). */
export function isEmptyDraft(input: { text: string; files: readonly string[] }): boolean {
  return input.text.trim() === '' && input.files.length === 0;
}

/** A participant recommendation's kind (multi-agent-chat §8.13, R9.2):
 *  `existing` = a registered participant that is not in the session;
 *  `new` = a draft of a participant nobody has made yet. */
export type ParticipantRecommendationKind = 'existing' | 'new';

/** `pending` waits on the user (a dashed roster chip); `accepted` = saved and/or
 *  added; `dismissed` = the user threw it away — never made again for the same
 *  target in the same session (R9.5). */
export type ParticipantRecommendationStatus = 'pending' | 'accepted' | 'dismissed';

/** A `new` recommendation's draft — the same fields as the shell's `DraftFields`
 *  (§8.12 R8.1). Tools, MCP servers, skills and the model are NOT here: a saved
 *  draft starts with none, and `memoryScope: 'session'` (R9.2). */
export type ParticipantRecommendationDraft = {
  name: string;
  displayName: string;
  description: string;
  instructions: string;
  guardrailsPolicy: string;
  greeting: string;
  avatar: ParticipantProfile['avatar'];
  color: string;
};

/** One `participant_recommendations` row (§8.13, schema v15). */
export type ParticipantRecommendation = {
  id: string;
  sessionId: string;
  kind: ParticipantRecommendationKind;
  /** `existing` only. */
  agentId?: string;
  /** `new` only. */
  draft?: ParticipantRecommendationDraft;
  /** The specialty naby named (R9.1a). Never empty. */
  specialty: string;
  /** naby's one-line reason, shown on the chip and the editor banner. */
  reason: string;
  /** The user-message numbers (1-based, user-authored only) the
   *  recommendation rests on (R9.1). */
  evidence: number[];
  status: ParticipantRecommendationStatus;
  /** epoch ms */
  createdAt: number;
  /** epoch ms of the last status change. */
  updatedAt: number;
};

/** Upsert input: `id` omitted = mint one; `status` omitted = `pending`.
 *  Timestamps are store-owned (`createdAt` survives an upsert). */
export type ParticipantRecommendationInput = Omit<
  ParticipantRecommendation,
  'id' | 'status' | 'createdAt' | 'updatedAt'
> & { id?: string; status?: ParticipantRecommendationStatus };

/** The analysis cursor of one session (§8.13 R9.4): how many user-authored
 *  messages the last analysis saw. */
export type RecommendationCursor = {
  sessionId: string;
  /** User-authored messages the last SUCCESSFUL analysis saw; absent = the
   *  session was never analysed (the row only records a failure). */
  userMessageCount?: number;
  /** epoch ms of the last successful analysis. */
  analyzedAt?: number;
  /** epoch ms of the last FAILED analysis (the judge threw), cleared by the
   *  next successful one. The sweep skips the session for
   *  `RECOMMEND_FAILURE_COOLDOWN_MS` after it. */
  failedAt?: number;
};

/** A session due for analysis, as `listSessionsForRecommendation` returns it. */
export type RecommendationCandidate = {
  sessionId: string;
  /** User-authored messages in the session now. */
  userMessageCount: number;
  /** The cursor's count; absent = never analysed. */
  cursor?: number;
  /** epoch ms */
  lastUsedAt: number;
};

/** Upsert input. `id` is OPTIONAL: omit to mint a new agent, or supply an
 *  existing id to update that row. createdAt/updatedAt are store-owned. Name
 *  uniqueness is enforced by the store (a different row with the same name is
 *  rejected). */
export type AgentInput = Omit<Agent, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
};

// ---------------------------------------------------------------------------
// The interface
// ---------------------------------------------------------------------------

export interface Store {
  // -- sessions ------------------------------------------------------------

  /** Mint a new session. `providerId` records the provider expected to answer
   * first; it is a hint and may change on any later turn. `cwd`, when supplied,
   * links the new session to an owning project — a LINK, not a key (§6 keying
   * invariant); it is optional so existing callers are unaffected.
   * `opts.parentSessionId` marks a child session (see `SessionRef.parentSessionId`). */
  createSession(providerId: string, title?: string, cwd?: string, opts?: { parentSessionId?: string }): SessionRef;

  getSession(sessionId: string): SessionRef | undefined;

  /** Most-recently-used first. */
  listSessions(): SessionRef[];

  /** Mark the session used now, optionally recording the provider that just
   * answered. Creates the session if it does not exist, so a caller may drive a
   * session by a well-known id without minting one first. */
  touchSession(sessionId: string, providerId?: string): SessionRef;

  /** Remove the session and everything keyed to it (messages + usage +
   * scope='session' memory). Phase 1.5 CASCADE EXEMPTION: user/project/org
   * memory is NOT touched — a session delete removes only that session's
   * session-scoped memory (phase-1_5-memory-contracts §2/§6).
   *
   * P3-M8b: its MEMORY OBSERVATIONS go too. A surviving user-scope row keeps its
   * value and its status; it simply loses the vote of a conversation that no
   * longer exists to be checked against (§5.3). An already-confirmed row does not
   * revert. */
  deleteSession(sessionId: string): void;

  /** The USER deleting a conversation (session list delete, popup discard).
   *  Same as `deleteSession`, plus — on a durable store with device sync's
   *  deletes turned on — a tombstone in the same transaction, so the deletion
   *  reaches the other devices. Rollbacks and remote deletes use `deleteSession`. */
  deleteSessionByUser(sessionId: string): void;

  // -- messages ------------------------------------------------------------

  /** Append one message to the session's transcript. Append order is the replay
   * order and is preserved exactly (implementations keep an explicit seq). */
  appendMessage(sessionId: string, msg: RuntimeMessage): void;

  /** The session's full transcript, in append order. */
  getMessages(sessionId: string): RuntimeMessage[];

  /** Only the `user` rows, in append order. For views that need what the user
   *  typed (titles, previews, search): the full transcript of a long session is
   *  tens of MB of assistant and tool payloads, and reading it on the main
   *  thread on every store write is what froze the app (the recent-sessions
   *  snapshot read ~30 MB to keep ~0.3 MB). */
  getUserMessages(sessionId: string): RuntimeMessage[];

  /** How many messages the session holds, without reading any of them. */
  countMessages(sessionId: string): number;

  /** The text of the session's last assistant message that has any, or
   *  undefined. Reads from the end and stops at the first one, so the desktop
   *  banner can name what a finished run did without loading the transcript. */
  getLastAssistantText(sessionId: string): string | undefined;

  /**
   * Record how the just-finished turn went, on the LAST assistant row of the
   * session.
   *
   * A WRITE-BACK, not an append, and the only one in this interface. It exists
   * because the measurement is not known until after the rows are written: the
   * runtime appends each text run and each tool call as it happens, and the
   * turn's length is only a number once the turn is over. Appending a row for it
   * instead would mint a message that says nothing — `RuntimeMessage` has a
   * closed three-variant contract and every row is replayed to a provider.
   *
   * Idempotent and last-writer-wins: calling it twice leaves the second reading.
   * Returns false and writes NOTHING when the session has no assistant row yet
   * (a turn that failed preflight), so a caller may call it unconditionally.
   */
  stampTurnEnd(sessionId: string, turn: TurnStats): boolean;

  // -- memory --------------------------------------------------------------

  setMemory(sessionId: string, key: string, value: string): void;
  getMemory(sessionId: string, key: string): string | undefined;
  getAllMemory(sessionId: string): Record<string, string>;

  // -- scoped memory (Phase 1.5) -------------------------------------------
  //
  // These extend the session-scoped legacy ops above with user/project/org
  // scope, provenance, type, confidence and status. The legacy three keep
  // working as the scope='session' view (they read/write the same rows). See
  // phase-1_5-memory-contracts §6.
  //
  // NOTE ON NAMING: the contract §6 names the scoped reader `getMemory(scope,
  // scopeKey)`. That exact name is already taken by the legacy
  // `getMemory(sessionId, key): string | undefined` above, and the two
  // signatures are ambiguous (both `(string, string)`) with incompatible return
  // types — a TS overload would silently pick the wrong one. To PRESERVE the
  // legacy read path (contract requirement, spikes depend on it) the scoped
  // reader is named `getScopedMemory`; it is the contract's §6 getMemory.

  /** Upsert by (scope, scopeKey, key). Passes through the write gate (§4): a
   * 'deny' THROWS, a 'hold' persists with status:'proposed', an 'allow' persists
   * with the gate-decided status. Returns the resulting row. */
  putMemory(req: MemoryWriteRequest): MemoryItem;

  /** Read memory for injection/review. `status` filters proposed vs confirmed;
   * omit for all. Ordering here is relevance-agnostic (createdAt asc) — ranking
   * happens in the injection step (§5), not the store. (Contract §6 getMemory.)
   *
   * P3-M10 (memory-hygiene §4) adds the BROWSER's read shape — `type`, `search`,
   * `staleBefore`, `limit`, `offset` — ADDITIVELY: every option is optional and
   * omitting them all is byte-for-byte the Phase-1.5 read, which is why no
   * existing call site changed. `countScopedMemory` answers the same filter
   * WITHOUT the window, so a paginated list can say "51–100 of 340". */
  getScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: ScopedMemoryQuery,
  ): MemoryItem[];

  /** How many rows `getScopedMemory` would return for this filter IGNORING
   *  `limit`/`offset` — the page count behind the browser's pagination (§4).
   *  Reads exactly the same predicate, so a filter can never mean one thing to
   *  the list and another to its total. */
  countScopedMemory(
    scope: MemoryScope,
    scopeKey: string,
    opts?: Omit<ScopedMemoryQuery, 'limit' | 'offset'>,
  ): number;

  /** One memory row by id, or undefined. The addressable read every by-id action
   *  needs — confirming, reverting a supersession, activating a reservation —
   *  and the reason none of them has to scan a scope to find one row. */
  getMemoryById(id: string): MemoryItem | undefined;

  /**
   * RECORD THAT A SESSION AGREED with a memory's current value, changing nothing
   * else (P3-M13a §3.1, the `equivalent` → NOOP operation).
   *
   * WHY THIS EXISTS WHEN P3-M8b DELIBERATELY REFUSED TO ADD IT. That refusal was
   * about WRITES: an observation must never be something a writer could forget to
   * record, so `putMemory` records it and there is no second way to write memory.
   * A NOOP is not a write. Routing "the user said this again, identically"
   * through `putMemory` would re-run the write gate (which can DENY an
   * artifact-tier restatement of a user-tier fact) and re-apply the requested
   * status (which would demote a confirmed row back to `proposed`) — two
   * destructive side effects in service of recording that nothing changed.
   *
   * REFUSES A SUPERSEDED ROW, for the same reason `putMemory` does: evidence must
   * not pile up behind a belief that has already been replaced. Returns whether
   * the observation landed.
   */
  corroborateMemory(
    id: string,
    sessionId: string,
    opts?: {
      createdFrom?: string;
      at?: number;
      /** memory-tiers R5: this agreement is the user's own verified words. */
      stated?: boolean;
    },
  ): boolean;

  /** Every CONFIRMED item nobody has used since `before`, across ALL scopes —
   *  the consolidation step's stale-review read (P3-M10 §2.2). Oldest access
   *  first.
   *
   *  IT DECIDES NOTHING AND STORES NOTHING. "Stale" is DERIVED on every read from
   *  `COALESCE(lastInjectedAt, updatedAt) < before`; there is deliberately no
   *  stale flag in the table, because a flag would have to be maintained and a
   *  derivation cannot go out of date. Nothing here deletes anything — the user
   *  chooses, in the browser's "stale" filter, between deleting a row and keeping
   *  it alive (`markMemoriesInjected`). */
  listStaleConfirmedMemory(
    before: number,
    opts?: {
      limit?: number;
      /** The window `before` was derived from — see `ScopedMemoryQuery.staleWindowMs`
       *  for why one number is not enough once strength exists (P3-M13b). */
      windowMs?: number;
    },
  ): MemoryItem[];

  /** Confirm a proposed item — the ONLY path external-origin memory becomes
   * confirmed (§4 invariant 1). No-op if already confirmed or absent.
   *
   * IT ALSO PROMOTES `provenance.source` TO `'user'`, for the reason `editMemory`
   * states: a person reading the claim and saying it is right is exactly what the
   * `user` trust tier means, whether or not they changed a word. Without it the
   * vouching went nowhere — a confirmed instruction still lost to `artifact`-tier
   * text a model had inferred (memory-inject.ts `TRUST_RANK`).
   *
   * P3-M10: a confirm also STAMPS ACCESS (§2.1). A person just read this row and
   * said yes to it, which is the strongest "still live" signal there is — without
   * the stamp a memory could be confirmed today and count as 30 days stale
   * tomorrow, purely because nothing had injected it yet. */
  confirmMemory(id: string): void;

  /**
   * EDIT one memory's value — the sovereignty control of P3-M10 (§3). Returns the
   * updated row, or undefined when there is no such id.
   *
   * IT DOES FOUR THINGS, and each one is load-bearing:
   *   1. writes the new value;
   *   2. PROMOTES `provenance.source` to `'user'`. The user typing the sentence
   *      themselves is exactly what the `user` trust tier means, so an edited row
   *      must be able to win against the `artifact`-tier row it replaced;
   *   3. RESETS corroboration when the value materially changed — the SAME
   *      `sameMemoryValue` rule `putMemory` applies (P3-M8b §5.3). A new claim
   *      needs new evidence; a whitespace fix is not a new claim;
   *   4. STAMPS ACCESS, for the same reason `confirmMemory` does.
   *
   * `status` is deliberately UNTOUCHED. Editing the wording of a proposal is not
   * agreeing to it, and quietly confirming rows as a side effect of a text change
   * is precisely the silent promotion contract §4 invariant 1 forbids.
   */
  updateMemoryValue(id: string, value: string, at?: number): MemoryItem | undefined;

  /**
   * Stamp `lastInjectedAt` on these ids (P3-M10 §2.1) — "these memories were just
   * used". Called by the injection step with what it selected, and by the
   * browser's "keep this" action, which is the same claim made by a person.
   *
   * A BATCH, and an empty list is a NO-OP that touches nothing. Injection runs on
   * every single turn, so this must cost one statement rather than one per item —
   * and a turn that injected nothing must leave the database completely alone, or
   * the "empty is a no-op" invariant (contract §5) would hold for the prompt and
   * quietly fail for the store.
   */
  markMemoriesInjected(
    ids: readonly string[],
    at?: number,
    /** memory-tiers R4: the session the injection happened in — recorded once
     *  per (memory, session) so promotion can count distinct days/sessions. */
    opts?: { sessionId?: string },
  ): void;

  // -- memory tiers (specs/memory-tiers.md, v18) ---------------------------
  //
  // The store RECORDS tiers and REFUSES what must never happen to an anchored
  // row (supersession by naby, an upsert over its value, archival). Which row
  // gets which tier, and when, is decided by the pure rules in memory-tiers.ts.

  /** Set tier bookkeeping on one row. Returns the row, or undefined. */
  setMemoryTierState(id: string, patch: MemoryTierPatch): MemoryItem | undefined;
  /** Every CONFIRMED, current (not superseded) row, across scopes — the
   *  promotion and retention pass's read. `archived` as in ScopedMemoryQuery
   *  (omitted = unarchived only). `tier` narrows. */
  listTieredMemory(opts?: { tier?: MemoryTier; archived?: boolean }): MemoryItem[];
  /** The promotion evidence for these ids (R4/R5). Absent ids have none. */
  getMemoryTierEvidence(ids: readonly string[]): Record<string, MemoryTierEvidence>;
  /** Archive these rows (R8/R9). An ANCHORED row is never archived, an
   *  archived row is not re-stamped. Returns how many were archived. */
  archiveMemory(ids: readonly string[], at?: number): number;
  /** Bring an archived row back (R11): unarchived, `long`, clock restarted.
   *  Returns whether anything changed. */
  restoreMemory(id: string, at?: number): boolean;
  /** Rows due for deletion (R12/R14): archived before `archivedBefore`, or
   *  superseded before `supersededBefore`. */
  listMemoryToPurge(archivedBefore: number, supersededBefore: number): MemoryItem[];

  // -- supersession (Phase 3 P3-M13a) --------------------------------------

  /**
   * Record that `newId` REPLACED `oldId` as of `at` (P3-M13a §3.1). Stamps
   * `superseded_at`/`superseded_by` on the OLD row and nothing else.
   *
   * THREE RULES, ENFORCED HERE SO NEITHER DRIVER CAN DISAGREE:
   *   1. The old row must exist and must not already be superseded. Re-stamping
   *      would rewrite history to name the newest claimant rather than the one
   *      that actually replaced it.
   *   2. A row never supersedes itself, which is what an UPDATE-in-place looks
   *      like from the caller's side.
   *   3. A `transient` replacement never supersedes a `stable` (or untagged)
   *      row. This is the trip-erases-the-home-address guard of §3.1, and it
   *      belongs in the store because it must hold however the reservation was
   *      created.
   *
   * Returns whether the stamp landed, so a caller can count real supersessions
   * rather than attempts. NEVER deletes: see `MemoryItem.supersededAt`.
   */
  supersedeMemory(
    oldId: string,
    newId: string,
    at?: number,
    /** memory-auto-apply R19: who did it. Cleared again by `revertSupersession`.
     *  A supersession also CLOSES every open question naming the old row (R25). */
    reason?: MemorySupersededReason,
  ): boolean;

  /**
   * UNDO a supersession — clear `superseded_at`/`superseded_by` so the row is a
   * live memory again (P3-M13a §3.1, "대체는 삭제가 아니다").
   *
   * The sovereignty half of the feature, and the reason supersession is allowed
   * to be automatic at all: the machine's guess about which of two beliefs is
   * current is reversible by the person whose beliefs they are. Returns whether
   * anything changed; also stamps access, because a person just looked at the
   * row and said "no, keep this one".
   */
  revertSupersession(id: string, at?: number): boolean;

  /** Delete one item by id, or every item matching a provenance source
   * (poisoning rollback / delete-by-source). Exactly one selector. Takes the
   * items' observation rows with it (P3-M8b): evidence for a row that no longer
   * exists is unreachable by definition. */
  deleteMemory(sel: MemoryDeleteSelector): void;

  // -- cross-session corroboration (Phase 3 P3-M8b) ------------------------
  //
  // How many DISTINCT sessions agree with each item's CURRENT value
  // (phase-3-continuous-learning §5.3). The rows themselves are written by
  // `putMemory` — there is deliberately no public "record an observation" method,
  // because a caller that could forget to call it would produce a corroboration
  // count that silently under-reports.

  /** Distinct-session counts for the given item ids, keyed by id. Ids with no
   * observations are ABSENT from the result rather than present with 0, so a
   * caller reads `counts[id] ?? 0` and cannot mistake "never observed" for a real
   * zero. An empty input returns an empty record without touching the database. */
  getMemoryCorroboration(memoryIds: readonly string[]): Record<string, number>;

  /** Every `proposed` item corroborated by at least `threshold` distinct
   * sessions, across ALL scopes — the consolidation step's read (§5.4). Most
   * corroborated first.
   *
   * IT DOES NOT DECIDE ANYTHING. Whether such a row may be promoted is policy
   * (`shouldAutoConfirmMemory`: artifact-tier only, never `external`, and only
   * when the user opted in) and lives in the runtime where it can be read,
   * not inside a store method where it would be invisible. */
  listCorroboratedProposed(threshold: number): MemoryItem[];

  // -- memory review (specs/memory-auto-apply.md) --------------------------
  //
  // The store records and refuses; it decides nothing. Which row a review
  // confirms, which pair a tidy pass retires and when a question is asked are
  // the runtime's pure functions (memory-consolidation.ts) executed by the shell.

  /** Rows waiting for their model review (R36), oldest first, never superseded
   *  ones. `sessionId` puts that session's rows first (the turn that just ended);
   *  the others follow, which is how a failed review is retried by the next turn
   *  of any session (R42). */
  listPendingReviewMemory(opts?: { sessionId?: string; limit?: number }): MemoryItem[];

  /**
   * Record a review's outcome on a pending row: set `status`, clear
   * `review_state`, stamp `reviewed_at`. Returns the row, or undefined.
   *
   * REFUSES TO CONFIRM AN EXTERNAL ROW (contract §4 invariant 1, spec R40): such a
   * row is left `proposed` whatever the caller asked. Unlike `confirmMemory` this
   * does NOT promote the trust tier — a model agreeing with naby is not a person
   * vouching for the claim.
   */
  settleMemoryReview(
    id: string,
    outcome: { status: MemoryStatus; at?: number },
  ): MemoryItem | undefined;

  /** Stamp `reviewed_at` on rows a tidy pass compared (R15). Empty = no-op. */
  markMemoryReviewed(ids: readonly string[], at?: number): void;
  /** Rows whose value is taller than three lines and has no summary yet (R46). */
  listMemoryToSummarize(limit: number, minChars: number, minLineBreaks: number): MemoryItem[];
  setMemorySummary(id: string, summary: string): void;

  /** CONFIRMED, current, non-pending rows no model has compared yet (R14),
   *  oldest first, `style/` keys excluded (R15). */
  listUnreviewedMemory(limit: number): MemoryItem[];

  /**
   * Rewrite one row's value AND provenance in place — the `refines` operation of
   * a review (R41) and the undo of one (R10). Corroboration resets when the value
   * materially changed (the putMemory rule); status is untouched; `reviewed_at`
   * is stamped. Returns the row, or undefined.
   */
  reviseMemoryValue(
    id: string,
    value: string,
    provenance: MemoryProvenance,
    at?: number,
  ): MemoryItem | undefined;

  /** Merge provenance fields into a row without touching anything else — raising
   *  a kept row's tier and evidence when an equivalent, better-sourced write was
   *  folded into it (R41). Returns the row, or undefined. */
  patchMemoryProvenance(id: string, patch: Partial<MemoryProvenance>): MemoryItem | undefined;

  /** Fold one row's corroboration into another and keep the stronger strength
   *  (R17 `equivalent`). The source row itself is not touched. */
  absorbMemoryEvidence(fromId: string, intoId: string): void;

  /** Queue `proposed` rows of one tier created since `since` for review (R33).
   *  Superseded and already-pending rows are skipped. Returns how many moved. */
  queueProposedForReview(opts: { source: TrustTier; since: number }): number;

  /** The stored verdict for a pair, in either order, or undefined (R16). */
  getMemoryPairVerdict(aId: string, bId: string): MemoryPairVerdict | undefined;
  /** Record a verdict for a pair, replacing any earlier one (R16). */
  putMemoryPairVerdict(verdict: MemoryPairVerdict): void;

  /** Add a question, or return the OPEN one already asked about the same pair /
   *  the same memory and key (R25: one open question per pair). */
  putMemoryQuestion(input: MemoryQuestionInput): MemoryQuestion;
  getMemoryQuestion(id: string): MemoryQuestion | undefined;
  /** Questions, oldest first; `status` filters. */
  listMemoryQuestions(opts?: { status?: MemoryQuestionStatus }): MemoryQuestion[];
  /** Change a question's bookkeeping (answer, shown count, snooze, status). */
  updateMemoryQuestion(
    id: string,
    patch: Partial<Pick<MemoryQuestion, 'status' | 'answer' | 'answeredAt' | 'shownCount' | 'snoozedUntil'>>,
  ): MemoryQuestion | undefined;

  // -- memory pages, journal, revisions (memory-pages, schema v19) ---------

  /** Pages, ordered by category then title. `archived` true lists only
   *  archived ones; default lists only live ones. */
  listMemoryPages(opts?: {
    scope?: MemoryScope;
    scopeKey?: string;
    category?: string;
    archived?: boolean;
  }): MemoryPage[];
  getMemoryPage(id: string): MemoryPage | undefined;
  /** Create or update a page. Throws on a slug another live page of the same
   *  (category, scope, scopeKey) holds, or an over-long note. */
  putMemoryPage(input: MemoryPageInput): MemoryPage;
  /** Archive (or un-archive with `undefined`) a page. Archiving files its
   *  facts out of it (R5). */
  setMemoryPageArchived(id: string, archivedAt: number | undefined): MemoryPage | undefined;
  /** Delete a page for good; its facts become unfiled (R5). */
  deleteMemoryPage(id: string): void;
  /** File facts into a page (or out of any page with `undefined`). The scope
   *  rule (R2) is the caller's; the store only writes. */
  setMemoryPageOf(memoryIds: readonly string[], pageId: string | undefined): void;
  setMemoryBrief(memoryId: string, mode: MemoryBriefMode): void;
  /** Memberships for the given facts, or every stored one when omitted. */
  listMemoryMemberships(memoryIds?: readonly string[]): MemoryPageMembership[];

  appendMemoryJournal(entry: MemoryJournalInput): MemoryJournalEntry;
  listMemoryJournal(opts?: { day?: string; pageId?: string; since?: number; limit?: number }): MemoryJournalEntry[];
  deleteMemoryJournal(id: string): void;

  /** Append a revision row. Normally called by the recorder installed on every
   *  store (`installMemoryRevisions`), not by feature code. */
  appendMemoryRevision(rev: MemoryRevisionInput): MemoryRevision;
  /** Newest first. */
  listMemoryRevisions(opts?: {
    targetKind?: MemoryRevisionTarget;
    targetIds?: readonly string[];
    groupId?: string;
    since?: number;
    limit?: number;
  }): MemoryRevision[];
  getMemoryRevision(id: string): MemoryRevision | undefined;
  /** R44: clear the stored values of a deleted target's revisions. */
  clearMemoryRevisionValues(targetKind: MemoryRevisionTarget, targetId: string): void;
  /** R44: drop revisions older than `before`. Returns how many. */
  pruneMemoryRevisions(before: number): number;

  /** memory-pages §9a R58: store / read / drop embeddings. */
  putMemoryEmbedding(e: Omit<MemoryEmbedding, 'updatedAt'> & { updatedAt?: number }): void;
  listMemoryEmbeddings(opts: { modelId: string; targetKind?: MemoryEmbedding['targetKind'] }): MemoryEmbedding[];
  /** Drop embeddings: of other models (`exceptModelId`), of a model, or of given targets. */
  deleteMemoryEmbeddings(sel: { modelId?: string; exceptModelId?: string; targetKind?: MemoryEmbedding['targetKind']; targetIds?: readonly string[] }): number;

  /** Run `fn` with every revision it causes labelled `ctx` (memory-pages §8.1).
   *  Store writes are synchronous, so the label cannot leak to another caller. */
  runAsMemoryActor<T>(ctx: MemoryActorContext, fn: () => T): T;
  /** The label in force (default `{ actor: 'system' }`). */
  currentMemoryActor(): MemoryActorContext;

  // -- golden set (Phase 1.5 P15-04) ---------------------------------------
  //
  // A per-user HOLDOUT of real artifacts, held OUT of learning and reserved as
  // a fixed evaluation set (impl §5). These are STRUCTURALLY separate from the
  // scoped-memory ops above — they live in their own store (a distinct table /
  // map) that no injection or extraction path reads — which is what enforces the
  // excluded-from-learning invariant. Phase 1.5 is storage + consent + CRUD +
  // addressability; scoring is Phase 2b (F2-07).

  /** Capture a held-out artifact into the user's golden set. `excludedFromLearning`
   * is always stamped true (never accepted from the caller); `consent` defaults
   * to 'pending'; `lastScoredAt` is null. Returns the stored row (with its id —
   * the addressable re-scoring handle). */
  addGoldenItem(item: GoldenItemInput): GoldenItem;

  /** The user's holdout, oldest first. `consent` filters by consent state; omit
   * for all. */
  listGoldenSet(scopeKey: string, opts?: { consent?: GoldenConsent }): GoldenItem[];

  /** Fetch one held-out artifact by id — the addressability the re-scoring in
   * Phase 2b F2-07 selects on. Undefined if absent. */
  getGoldenItem(id: string): GoldenItem | undefined;

  /** Record/change consent for one held-out artifact. No-op if absent. */
  setGoldenConsent(id: string, consent: GoldenConsent): void;

  /** Remove one held-out artifact by id. */
  removeGoldenItem(id: string): void;

  // -- owned harness (Phase 1.6 HP-01) -------------------------------------
  //
  // Naby-owned commands/skills/subagents; scoped (user/project/org); cascade-
  // exempt for user/org exactly like scoped memory. The import gate
  // (decideHarnessImport, harness-gate.ts) mirrors decideMemoryWrite: external
  // origin NEVER auto-enables. See phase-1_6-harness-contracts §6.

  /** Insert/update by (scope, scopeKey, kind, name). Import requests pass the
   *  gate (§4): a 'deny' THROWS, a 'hold' persists as status:'disabled', an
   *  'allow' persists with the gate-decided status (external is always
   *  'disabled'). Returns the resulting row. */
  putHarnessItem(req: HarnessImportRequest): HarnessItem;

  /** Items for a scope, optionally filtered by kind and/or status. Ranking /
   *  trigger-matching for injection happens ABOVE the store (impl), not here;
   *  ordering is relevance-agnostic (createdAt asc). */
  listHarness(
    scope: HarnessScope,
    scopeKey: string,
    opts?: { kind?: HarnessKind; status?: HarnessStatus },
  ): HarnessItem[];

  getHarnessItem(id: string): HarnessItem | undefined;

  /** Enable/disable — the ONLY path an imported (external) item becomes enabled
   *  (§4 invariant 1). No-op if absent.
   *
   *  ON A TOMBSTONE ('removed'): an explicit toggle LEAVES the removed state —
   *  true lands 'enabled', false lands 'disabled'. That is the restore action,
   *  and it is deliberately the same call: a user pressing enable/restore on a
   *  row they can see has made exactly the explicit decision this method exists
   *  to record, and inventing a second "un-tombstone" verb would only create a
   *  state where a row is both restored and still hidden. */
  setHarnessEnabled(id: string, enabled: boolean): void;

  /** Set a row's status directly — the TOMBSTONE path (status:'removed').
   *
   *  Separate from setHarnessEnabled because a tombstone is not an enablement
   *  decision: it records "the user deleted this, and the file it came from is
   *  not ours to delete", which is what stops scan-on-list from re-importing the
   *  artifact as a fresh row. Like setHarnessEnabled this is a USER-ACTION path,
   *  not an import path: it never runs the gate, and nothing agent-driven calls
   *  it (imports go through putHarnessItem). No-op if absent. */
  setHarnessStatus(id: string, status: HarnessStatus): void;

  /** Delete one item by id, or every item from a provenance origin (rollback of
   *  a bad imported set). Exactly one selector. */
  removeHarness(sel: HarnessRemoveSelector): void;

  /** Serialize a scope's ENABLED items (optionally a subset by id) into a
   *  portable HarnessSet. */
  exportHarnessSet(
    scope: HarnessScope,
    scopeKey: string,
    opts?: { name: string; version: string; ids?: string[] },
  ): HarnessSet;

  /** Merge a HarnessSet through the gate; returns what landed (all disabled,
   *  provenance source:'external', origin:'set:<name>@<version>'). `ids` selects
   *  a subset; a conflict never overwrites an ENABLED local item — it lands as a
   *  separate disabled candidate (contract §5). */
  importHarnessSet(
    set: HarnessSet,
    into: { scope: HarnessScope; scopeKey: string },
    opts?: { ids?: string[] },
  ): HarnessItem[];

  // -- tool-execution policy (Phase 2, M1) ---------------------------------
  //
  // Persistent per-scope rules the gate consults before running a tool. Keyed
  // like harness (scope, scopeKey), addressable by id for removal. Ordering is
  // createdAt asc; scope precedence is applied ABOVE the store (policy.ts).

  /** Rules for one scope, oldest first. */
  listPolicyRules(scope: HarnessScope, scopeKey: string): PolicyRule[];

  /** Insert/update by (scope, scopeKey, toolPattern). Returns the stored row. */
  putPolicyRule(rule: PolicyRuleInput): PolicyRule;

  /** Delete one rule by id. No-op if absent. */
  removePolicyRule(id: string): void;

  // -- naby agents (Phase 3, P3-M1) ----------------------------------------
  //
  // The naby-owned agent layer (built-in persona + custom agents), addressed by
  // `@`. Global (no scope); keyed by id; `name` is a UNIQUE addressing handle.
  // See the type block above for the built-in-persona invariant.

  /** All agents. Ordered by kind — the built-in persona (kind='persona') FIRST,
   *  then custom agents, then conversation participants (multi-agent-chat §8.1)
   *  — and by createdAt asc within a kind. */
  listAgents(): Agent[];

  getAgent(id: string): Agent | undefined;

  /** Look an agent up by its unique `name` — the `@name` routing path (P3-M2).
   *  Undefined if no agent has that name. */
  getAgentByName(name: string): Agent | undefined;

  /** Insert (no `id`) or update (existing `id`) an agent. THROWS if `name`
   *  collides with a DIFFERENT agent (names are unique — they address turns).
   *
   *  ALSO THROWS on any attempt to write the built-in persona: an update whose
   *  target row is kind='persona', or an insert asking for kind='persona'. The
   *  persona is built-in and read-only, and this is where that is enforced —
   *  below every caller, so a shell route, an import plan or a future feature
   *  cannot reach around it. The seed uses `restoreBuiltinPersona` instead.
   *
   *  Returns the stored row. */
  putAgent(input: AgentInput): Agent;

  /** THE ONLY WRITE PATH TO THE BUILT-IN PERSONA, and it exists for exactly one
   *  caller: `seedBuiltinPersona` (agents.ts). It inserts the seed when the
   *  persona is absent and OVERWRITES the stored row back to the seed when it is
   *  present but has drifted — which is how a persona edited by an older build
   *  heals on the next boot. `id` and `createdAt` are preserved; everything else
   *  becomes the seed.
   *
   *  It is a separate method rather than a flag on `putAgent` so the exception is
   *  named, greppable and impossible to pass by accident. THROWS if `input.kind`
   *  is not 'persona', or if a DIFFERENT agent already holds `input.name`. */
  restoreBuiltinPersona(input: AgentInput): Agent;

  /** Delete one agent by id. NO-OP for the built-in persona (kind='persona' is
   *  undeletable, spec §4) and no-op if absent. Deleting a participant also
   *  deletes its `session_participants` rows (multi-agent-chat §8.1). */
  removeAgent(id: string): void;

  // -- session participants (multi-agent-chat §8.1, MAC-M1) ----------------
  //
  // Which participants a session holds. naby itself is NEVER stored — it is
  // always in the roster (R2.1). The per-session cap (R2.4) is a SETTING, so the
  // shell action counts it; the store only records state.

  /** Every row for the session (any status), oldest update first. */
  listSessionParticipants(sessionId: string): SessionParticipant[];

  /** Upsert the (session, agent) row's status and who set it. Returns the row. */
  putSessionParticipant(
    sessionId: string,
    agentId: string,
    input: { status: SessionParticipantStatus; addedBy: SessionParticipantAddedBy },
  ): SessionParticipant;

  /** Mark the (session, agent) row `removed` (the row is kept, so the history of
   *  who was in the conversation survives). No-op when there is no row. */
  removeSessionParticipant(sessionId: string, agentId: string): void;

  // -- session composer drafts (device-handoff R11–R17, DH-3) ---------------
  //
  // One row per session: the unsent composer text and attached file paths.
  // Session state: deleted with the session (and the project that owns it).

  /** The session's draft, or undefined when there is none. */
  getSessionDraft(sessionId: string): SessionDraft | undefined;

  /** Upsert the session's draft. A draft with empty (whitespace-only) text and
   *  no files is not a draft: the row is DELETED and undefined is returned (R12). */
  putSessionDraft(
    sessionId: string,
    input: { text: string; files: string[]; screen: string },
  ): SessionDraft | undefined;

  /** Drop the session's draft (R13: after send/enqueue). No-op when absent. */
  deleteSessionDraft(sessionId: string): void;

  // -- participant recommendations (multi-agent-chat §8.13, MAC-M6) ---------
  //
  // naby's background suggestions of a participant for a session. Session
  // state: deleted with the session (and the project that owns it). Removing a
  // participant drops the `existing` rows that name it.

  /** The session's recommendations, oldest first; `status` narrows. */
  listParticipantRecommendations(
    sessionId: string,
    status?: ParticipantRecommendationStatus,
  ): ParticipantRecommendation[];

  /** One recommendation by id. */
  getParticipantRecommendation(id: string): ParticipantRecommendation | undefined;

  /** Insert or replace a recommendation. Returns the row as stored. */
  putParticipantRecommendation(row: ParticipantRecommendationInput): ParticipantRecommendation;

  /** Move a recommendation to `status`. Returns the updated row, or undefined
   *  when there is no such id. */
  setParticipantRecommendationStatus(
    id: string,
    status: ParticipantRecommendationStatus,
  ): ParticipantRecommendation | undefined;

  /** The session's analysis cursor, or undefined when it was never analysed. */
  getRecommendationCursor(sessionId: string): RecommendationCursor | undefined;

  /** Upsert the session's analysis cursor (a successful analysis). Clears
   *  `failedAt`. */
  setRecommendationCursor(sessionId: string, userMessageCount: number, analyzedAt: number): void;

  /** Record a FAILED analysis at `at`, leaving the cursor's count as it was
   *  (or absent). */
  markRecommendationFailed(sessionId: string, at: number): void;

  /**
   * Sessions due for analysis, most recently used first: no cursor and at
   * least `minUserMessages` user-authored messages, or a cursor at least
   * `every` messages behind. Only the `window` most recently used sessions are
   * considered at all (D18 — older sessions are never back-filled), temporary
   * sessions (`noLearn`) never. At most `limit` are returned. User-authored =
   * a `user` row with no `speaker` and no `routing` (`isUserAuthored`).
   */
  listSessionsForRecommendation(opts: {
    limit: number;
    minUserMessages: number;
    /** default `RECOMMEND_EVERY` (8) */
    every?: number;
    /** default `RECOMMEND_BACKFILL_LIMIT` (30) */
    window?: number;
    /** Leave out sessions whose last failed analysis is at or after this
     *  epoch ms (the failure cooldown). Absent = failures are not considered. */
    skipFailedSince?: number;
  }): RecommendationCandidate[];

  // -- eval-event ledger (Phase 3 P3-M5, realizing P15-03) -----------------

  /** Append one observation. `id`/`at` are store-owned when omitted. */
  appendEvalEvent(event: EvalEventInput): EvalEvent;

  /** An agent's observations, OLDEST FIRST so the caller can window and run
   *  change detection without re-sorting. `limit` takes the newest N.
   *  `sessionId` narrows to one conversation — what the reflection pass reads
   *  (P3-M8a); the rows stay keyed by agent, this is a filter on the LINK. */
  listEvalEvents(
    agentId: string,
    opts?: { kind?: EvalEventKind; taskType?: string; sessionId?: string; limit?: number },
  ): EvalEvent[];

  /**
   * Flip `correctedAfter` on one `autonomous` row — THE ONLY after-the-fact
   * mutation the ledger allows (checkin-contracts invariant 8). Written by the
   * session-reflection pass (P3-M8a), never by an agent turn.
   *
   * Returns false and writes NOTHING for a missing id or any other `kind`. The
   * narrowness is the point: every additional field that can be rewritten later is
   * another way to make a past score look better than it was, so the exception is
   * one field on one kind and the type of the return value is what makes a refused
   * write observable rather than silent.
   */
  markEvalEventCorrected(id: string): boolean;

  /**
   * Stamp `reviewedAt` on one `autonomous` row — the SECOND (and last) mutation
   * the ledger allows (checkin-contracts 0.5.0 invariant 8, P3-M8d). Written by
   * the session-reflection pass for every action it actually put before its
   * judge, corrected or not.
   *
   * Returns false and writes NOTHING for a missing id or any other `kind`, and
   * KEEPS THE FIRST timestamp when one is already recorded (returning true). The
   * first review is when the user's chance to object began; letting a later sweep
   * push that forward would slide an old action into a recent window, which is
   * the one way this field could be used to flatter the meter.
   */
  markEvalEventReviewed(id: string, reviewedAt: number): boolean;

  /** Erase growth history for an agent or a session. */
  deleteEvalEvents(selector: EvalEventDeleteSelector): void;

  // -- reflection cursor (Phase 3 P3-M8a) ----------------------------------
  //
  // How far the reflection pass has read each session's transcript. Deleted WITH
  // the session (see the type's note) — the only session-keyed state that is,
  // apart from messages/usage/session-scoped memory.

  /** Undefined when the session has never been reflected on. */
  getReflectionCursor(sessionId: string): ReflectionCursor | undefined;

  /** Record how far reflection got. Upsert by session id. */
  setReflectionCursor(sessionId: string, lastSeq: number, reflectedAt: number): void;

  /**
   * When the reflection pass last ran on ANY session, or undefined if it never
   * has (P3-M8c §6.3 — the learning-depth block's "last looked back" line).
   *
   * A MAX over the cursors rather than a new column: the cursors already record
   * every reflection, so a second record of the same fact could disagree with
   * them, and "the newest cursor" is exactly what the panel means.
   */
  getLatestReflectionAt(): number | undefined;

  // -- usage (F1-07) -------------------------------------------------------

  /** Record what one answered turn consumed. Called once per `result` event. */
  appendUsage(sessionId: string, record: UsageRecord): void;

  /** Every recorded turn for the session, oldest first. */
  listUsage(sessionId: string): UsageRecord[];

  // -- app settings (F1-08) ------------------------------------------------
  //
  // APP-WIDE, not session-keyed: "which provider answers" is a preference the
  // user sets once, not a property of one conversation. It lives here rather
  // than in `providers.json` (which main owns and which holds credential
  // handles) because it is provider-INDEPENDENT configuration, exactly like the
  // MCP registry above — and because the runtime must be able to read it
  // without importing electron.
  //
  // NOTE this does NOT weaken the keying invariant. The invariant is that
  // SESSION state (messages, memory, usage) is keyed by session id and nothing
  // else. These are not session state; there is no per-session settings scope,
  // and switching this value changes only which model answers next — which is
  // the provider-independence property, not a violation of it.

  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  listSettings(): Record<string, string>;

  // -- MCP registry (provider-independent; contract §5) --------------------

  listMcpEntries(): McpEntry[];
  /** Insert or replace by `name`. */
  upsertMcpEntry(entry: McpEntry): void;
  removeMcpEntry(name: string): void;

  // -- projects (Naby-owned; keyed by cwd; contract §6.1) ------------------

  /** All projects, MOST-RECENTLY-OPENED FIRST (ORDER BY last_opened_at DESC). */
  listProjects(): Project[];

  /** Insert or update by `cwd`. Creates the row if absent (sets createdAt AND
   * lastOpenedAt = now); otherwise applies `patch` and leaves lastOpenedAt
   * untouched unless the patch sets it. Idempotent. */
  upsertProject(
    cwd: string,
    patch?: Partial<Omit<Project, 'cwd' | 'createdAt'>>,
  ): Project;

  /** Mark the project opened now (bumps lastOpenedAt → front of the MRU list).
   * Creates it if absent, so opening a new directory needs no prior upsert. */
  touchProject(cwd: string): Project;

  /** Delete the project AND CASCADE: every session whose `cwd` = this, each of
   * those sessions' messages + usage + scope='session' memory, AND the
   * project's own scope='project' memory (scopeKey = cwd). Never leaves orphaned
   * session state; sessions are NOT reparented. Phase 1.5 CASCADE EXEMPTION:
   * user/org memory is NOT cascaded and MUST survive
   * (phase-1_5-memory-contracts §2/§6). */
  removeProject(cwd: string): void;

  // -- session ↔ project links (§6.1) -------------------------------------

  /** Sessions owned by this project, MOST-RECENTLY-USED FIRST. */
  listSessionsByProject(cwd: string): SessionRef[];

  /** Link an existing session to a project (or pass null to unlink). Touches
   * neither messages nor memory — only the owning-project link. */
  setSessionProject(sessionId: string, cwd: string | null): void;

  // -- pinned sessions (§6.1) ---------------------------------------------

  /** Pin/unpin a session in the browsing list. */
  /** Pin or unpin. Pinning stamps `pinnedAt` (idempotent — re-pinning an
   *  already-pinned session keeps its original stamp, so a client re-sending its
   *  whole pinned set cannot reshuffle the order); unpinning clears it. */
  setSessionPinned(sessionId: string, pinned: boolean, at?: number): void;

  /** Pinned sessions, MOST-RECENTLY-USED FIRST. */
  listPinnedSessions(): SessionRef[];

  // -- temporary (non-learning) sessions (P3-M10 §3) -----------------------

  /** Mark this session as one nothing is learned from, or clear the mark. No-op
   *  when the session does not exist, exactly like `setSessionPinned`. The flag
   *  is read back through `SessionRef.noLearn` — there is no second reader, so a
   *  caller cannot ask the question two ways and get two answers. */
  setSessionNoLearn(sessionId: string, noLearn: boolean): void;

  // -- fast-growth (drill) sessions (P3-M12b, fast-evolution §3.3) ----------

  /** Mark this session as a fast-growth one, or clear the mark. No-op when the
   *  session does not exist, exactly like `setSessionNoLearn`. Read back through
   *  `SessionRef.fastGrowth`, which the check-in sink stamps its rows from — so
   *  "is this practice" has exactly one answer, and it is the user's. */
  setSessionFastGrowth(sessionId: string, fastGrowth: boolean): void;

  // -- continuing in a new tab (session-context-management §2.2) -----------

  /**
   * Store (or clear) the HANDOFF this session was opened with: a compact summary
   * of the conversation it continues from. Read back through `SessionRef.handoff`
   * and injected into every turn of this session as one labelled block.
   *
   * No-op when the session does not exist, exactly like the setters above it.
   * Passing `undefined` clears it, so a mistaken handoff is removable without a
   * second method.
   */
  setSessionHandoff(sessionId: string, handoff: string | undefined): void;

  // -- rolling compaction (session-context-management §2.3) ----------------

  /**
   * The rolling summary the AI-SDK engine folded this session's older turns into,
   * with the range it covers — or undefined when nothing has ever been folded (or
   * when a stored summary carries no range, which is not reusable and therefore
   * not a summary).
   *
   * ITS OWN ACCESSOR RATHER THAN A FIELD ON `SessionRef`: it is read at exactly
   * one moment by exactly one caller (payload assembly), and it is large enough
   * that carrying it on every row of every session list would be paid for on every
   * screen that draws one.
   */
  getSessionRollingSummary(sessionId: string): RollingSummary | undefined;

  /** Persist (or clear) the rolling summary. No-op on a missing session. */
  setSessionRollingSummary(sessionId: string, summary: RollingSummary | undefined): void;

  // -- todos (teams-graph §5.3) ------------------------------------------

  /**
   * Todos, open ones first by due date (undated last) then newest; done and
   * dropped ones newest-finished first. Default: open only.
   */
  listTodos(opts?: TodoListOptions): Todo[];

  getTodo(id: string): Todo | undefined;

  /**
   * Add a todo. When `sourceRef` is given and a todo with the same
   * (sourceKind, sourceRef) exists, that one is returned with `created: false`
   * — extracting the same Teams message twice must not make two todos.
   */
  addTodo(input: TodoInput): { todo: Todo; created: boolean };

  /** Patch a todo. Moving to 'done' stamps `doneAt`; leaving it clears it. */
  updateTodo(id: string, patch: TodoPatch): Todo | undefined;

  deleteTodo(id: string, actor?: TodoActor): boolean;

  /** A todo's history, oldest first. Survives the todo's deletion. */
  listTodoEvents(todoId: string): TodoEvent[];

  // -- scheduled tasks (specs/scheduled-tasks.md §2.1) --------------------

  /** Every scheduled task, oldest first. */
  listScheduledTasks(): ScheduledTaskRow[];

  getScheduledTask(id: string): ScheduledTaskRow | undefined;

  /** Insert or replace one task. `createdAt` is kept on replace; `updatedAt` is now. */
  putScheduledTask(row: ScheduledTaskInput): ScheduledTaskRow;

  deleteScheduledTask(id: string): boolean;

  // -- lifecycle -----------------------------------------------------------

  /** Release the underlying handle. Safe to call twice. */
  close(): void;
}

// ---------------------------------------------------------------------------
// Todos (specs/teams-graph.md §5.3) — a checkable list naby and the user share.
// ---------------------------------------------------------------------------

export type TodoStatus = 'open' | 'done' | 'dropped';
export type TodoSourceKind = 'manual' | 'chat' | 'teams';

export type Todo = {
  id: string;
  title: string;
  note?: string;
  status: TodoStatus;
  /** Calendar date `YYYY-MM-DD`, or absent. A date, not an instant: "due Friday". */
  dueAt?: string;
  sourceKind: TodoSourceKind;
  /** Where it came from: a Teams `chatId/messageId`, a session id. Unique per kind. */
  sourceRef?: string;
  projectCwd?: string;
  createdAt: number;
  updatedAt: number;
  doneAt?: number;
};

/** Who made a change to a todo: the user (sidebar), naby (a tool), or the
 *  Teams room-note pass that filed a promise. */
export type TodoActor = 'user' | 'naby' | 'teams';

export type TodoEventKind = 'created' | 'edited' | 'due' | 'done' | 'reopened' | 'dropped' | 'deleted';

/** One line of a todo's history (2026-12-16 user request: "TODO 히스토리"). */
export type TodoEvent = {
  todoId: string;
  at: number;
  kind: TodoEventKind;
  actor: TodoActor;
  /** What changed, for `edited` / `due` (before → after), or the title at
   *  creation and deletion so the line still reads after the row is gone. */
  detail?: string;
};

export type TodoInput = {
  actor?: TodoActor;
  title: string;
  note?: string;
  dueAt?: string;
  sourceKind?: TodoSourceKind;
  sourceRef?: string;
  projectCwd?: string;
};

/** `null` clears an optional field; `undefined` leaves it alone. */
export type TodoPatch = {
  actor?: TodoActor;
  title?: string;
  note?: string | null;
  status?: TodoStatus;
  dueAt?: string | null;
  projectCwd?: string | null;
};

export type TodoListOptions = {
  /** Default 'open'. 'all' lists every status. */
  status?: TodoStatus | 'all';
  projectCwd?: string;
  limit?: number;
};

/**
 * Stamp a user/assistant row with the time it was written (`RuntimeMessage.at`)
 * unless the caller already did. Tool rows are left alone: the transcript never
 * draws a time for them. Shared with the in-memory store so both read back the
 * same shape.
 */
export function stampMessageTime(msg: RuntimeMessage, now: number = Date.now()): RuntimeMessage {
  if (msg.role === 'tool' || typeof msg.at === 'number') return msg;
  return { ...msg, at: now };
}

/** A `YYYY-MM-DD` that is a real calendar date, or undefined. */
export function normalizeTodoDue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return undefined;
  return m[0];
}

/** Longest title kept; a todo is a line, not a document. */
export const TODO_TITLE_MAX = 200;
/** Longest note kept. */
export const TODO_NOTE_MAX = 4000;

/**
 * One scheduled task as the store keeps it (specs/scheduled-tasks.md §2.1).
 *
 * THE RUNTIME DOES NOT READ `data`. It is the shell's `ScheduledTask` as JSON:
 * the shape belongs to the scheduler, and the store only keeps it — which is
 * also what device sync uploads, encrypted, as one record per task. `runOn` is
 * the local id of the one device that runs it; null = this device (a task made
 * before devices were named).
 */
export type ScheduledTaskRow = {
  id: string;
  data: string;
  runOn: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ScheduledTaskInput = {
  id: string;
  data: string;
  runOn?: string | null;
  /** Only for an import that knows when the task was made. */
  createdAt?: number;
};

/** The order both drivers return todos in (see `Store.listTodos`). */
export function compareTodos(a: Todo, b: Todo): number {
  const ao = a.status === 'open' ? 0 : 1;
  const bo = b.status === 'open' ? 0 : 1;
  if (ao !== bo) return ao - bo;
  if (ao === 0) {
    if (a.dueAt && b.dueAt && a.dueAt !== b.dueAt) return a.dueAt < b.dueAt ? -1 : 1;
    if (a.dueAt && !b.dueAt) return -1;
    if (!a.dueAt && b.dueAt) return 1;
    return b.createdAt - a.createdAt;
  }
  return (b.doneAt ?? b.updatedAt) - (a.doneAt ?? a.updatedAt);
}

/** The history lines one update writes, from the todo before and after. */
export function todoChangeEvents(before: Todo, after: Todo, actor: TodoActor, at: number): TodoEvent[] {
  const out: TodoEvent[] = [];
  const ev = (kind: TodoEventKind, detail?: string) => out.push({ todoId: after.id, at, kind, actor, ...(detail ? { detail } : {}) });
  if (before.title !== after.title) ev('edited', `${before.title} → ${after.title}`);
  if ((before.note ?? '') !== (after.note ?? '')) ev('edited', 'note');
  if ((before.dueAt ?? '') !== (after.dueAt ?? '')) ev('due', `${before.dueAt ?? '-'} → ${after.dueAt ?? '-'}`);
  if (before.status !== after.status) {
    ev(after.status === 'done' ? 'done' : after.status === 'dropped' ? 'dropped' : 'reopened');
  }
  return out;
}
