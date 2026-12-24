// src/runtime-entry.ts
//
// THE PUBLIC SURFACE OF THE NABY RUNTIME.
//
// This barrel exists for exactly one consumer: the shell (our OpenCockpit fork,
// `shell/` — a git submodule). The shell is a separate npm workspace tree with
// its OWN node_modules, and it pins `ai@6` while we pin `ai@7`. Letting the
// shell resolve our imports through ITS node_modules would silently hand our
// engine the wrong `ai` major.
//
// So the linkage is: `npm run build:runtime` bundles this file — and every
// dependency it pulls in, including `ai@7` and the five provider adapters —
// into ONE self-contained ESM file, `dist/naby-runtime.mjs`. The shell imports
// that single artifact by relative path. It contains no bare imports other than
// node builtins, so there is nothing left for the shell's node_modules to
// resolve, and therefore nothing to get wrong.
//
// Nothing key-dependent lives here. `makeModelResolver` is re-exported because
// the shell's engine boundary is where a credential is read; the credential
// itself never crosses this barrel.

export type {
  Engine,
  EngineEvent,
  EngineRunInput,
  ExecCtx,
  Executor,
  Gate,
  GateDecision,
  JsonSchema,
  ModelSelection,
  RollingSummary,
  RollingSummaryPort,
  CompactionPort,
  RuntimeMessage,
  // Who spoke a row and how the round moved there (multi-agent-chat §8.1).
  MessageSpeaker,
  MessageRouting,
  MessageRoutingBlocked,
  SubagentSpec,
  ToolCall,
  ToolOutput,
  ToolSchema,
  TurnStats,
  HarnessUserOrigin,
  SpeechInputMeta,
  Usage,
  VoicePort,
  VoiceRenderRequest,
} from './runtime/engine.js';

// WHICH WINDOW THIS TURN IS FILLING (session-context-management §2.1). The shell
// reads it to label the status-bar gauge; the AI-SDK engine reads it to size its
// own payload. ONE table, so the number the user sees and the number compaction
// folds against can never disagree.
export {
  contextWindowFor,
  CLAUDE_CONTEXT_WINDOW,
  CLAUDE_1M_CONTEXT_WINDOW,
  CONTEXT_1M_BETA,
  FALLBACK_CONTEXT_WINDOW,
  // The live 1M signal — "the tier we ASKED for is the tier this run is on" —
  // exported on its own so the shell can assert the same-model rule that keeps a
  // requested tier off a model the run swapped to (contextWindow.test.ts).
  requestedOneMTier,
  // The tier marker the catalog and the SDK append to a model name. Shared rather
  // than re-declared, because the Agent SDK engine matches `modelUsage` keys with
  // it and two copies would be two answers to one question.
  TIER_SUFFIX,
  // A catalog VALUE sized through its row's `resolvedModel` — how `auto` sizes
  // plain `opus` (→ `claude-opus-5-5`, 1M by default) instead of as a 200k alias.
  contextWindowForCatalogValue,
  ONE_M_DEFAULT_CLAUDE_MODELS,
  type ContextWindowEngine,
} from './runtime/context-window.js';

// WHICH MODEL ANSWERS A TURN THE USER LEFT ON `auto`
// (specs/model-auto-routing.md §4.2–§4.4). Pure: the shell's `resolveAutoModel`
// gathers the signals — the usage cache, the live catalog, the history estimate —
// and this decides. It crosses the barrel because the decision has to be made in
// `engines/naby.ts`, one statement before the init event goes out, and a copy of
// the table living on the shell side is a copy that drifts from the spike that
// proves it.
//
// WHAT IS NOT HERE IS THE POINT. The keyword lists, the thresholds and the
// order-arithmetic (`containsKeyword`, `tierRank`, `TIER_ORDER`, …) are the
// DECISION's own parts, and the decision is not the shell's to take apart: a
// shell that can read `BUILD_KEYWORDS` is a shell that can grow a second rule
// beside the router's. The spike that pins those parts imports
// `runtime/model-router.js` directly — it lives in this tree, so it needs no
// barrel — which is why keeping them out costs no coverage.
export {
  routeModelTier,
  pickCatalogValue,
  tierOfModelId,
  estimateContextTokens,
  windowsForTiers,
  type CatalogRow,
  type ContextTextSource,
  type ModelTier,
  type RouteDecision,
  type RouteReason,
  type RouteSignals,
} from './runtime/model-router.js';

// The rolling-compaction primitives. Exported for the shell's tests and for a
// caller that wants to size a payload the same way the engine does.
export {
  // Renamed on the way out: `estimateTokens` is already the memory-injection
  // budgeter's export, and two functions with one name across the barrel is how a
  // caller ends up budgeting a payload with the memory heuristic.
  estimateTokens as estimatePayloadTokens,
  planFold,
  FOLD_THRESHOLD,
  SUMMARY_MAX_CHARS,
  type FoldPlan,
} from './runtime/compaction.js';

export {
  makeGate,
  phase1HarnessFloor,
  readOnlyCause,
  readOnlyDenyReason,
  readOnlyTurnNotice,
  type ReadOnlyCause,
  type ReadOnlyDetail,
  scriptedPolicy,
  OBSERVATION_BUILTINS,
  DANGEROUS_BUILTINS,
  type DecisionPolicy,
  type GateLogEntry,
  type MakeGateResult,
  type ScriptRule,
} from './runtime/gate.js';

// Phase 2 (M1) — the real tool-execution decision policy. `realPolicy` resolves
// the user's stored PolicyRules and falls back to a baseline; the shell swaps it
// in for the interim `allowChanges ? allow-all : floor` ternary.
export {
  realPolicy,
  protectedWriteRefusal,
  PATH_WRITING_TOOLS,
  resolvePolicyEffect,
  matchToolPattern,
  normalizeToolName,
} from './runtime/policy.js';

// What kind of "no" a gate refusal is (checkin-contracts §2). A `capability`
// refusal is not a growth tripwire; an unclassified one is `safety`.
export {
  isSafetyRefusal,
  isLegacyCapabilityTripwire,
  LEGACY_CAPABILITY_TRIPWIRE_PREFIXES,
  type RefusalKind,
} from './runtime/refusal.js';

export {
  buildToolset,
  withoutTestTools,
  TEST_ONLY_TOOL_NAMES,
  echoNote,
  echoNoteSchema,
  makeSendMessage,
  Outbox,
  sendMessageSchema,
  // naby_add_mcp — the agent registers an MCP server (as a proposal).
  makeAddMcp,
  addMcpSchema,
  ADD_MCP_TOOL_NAME,
  type McpProposalSink,
  // naby_remember — the agent captures what it learned about the user (P3-M4a).
  // Every capture lands `proposed`; since memory-auto-apply an ELIGIBLE one is
  // confirmed by the review after its turn, the rest by a person.
  makeRemember,
  rememberSchema,
  REMEMBER_TOOL_NAME,
  MEMORY_VALUE_MAX,
  normalizeMemoryKey,
  looksLikeSecret,
  resolveMemoryScopeKey,
  validateRememberInput,
  type MemoryLearningSink,
  type MemoryActivationSink,
  type MemoryPinOutcome,
  // naby_checkin — the agent pauses and asks how to proceed (P3-M5). The answer
  // is the trust meter's label; the agent is never told how it scored.
  makeCheckin,
  checkinSchema,
  type CheckinSink,
  type CheckinLedgerRow,
  // fetch_url — the model reads a public web page/API.
  makeFetchUrl,
  fetchUrlSchema,
  isBlockedFetchHost,
  htmlToText,
  type OutboxEntry,
} from './runtime/tools.js';

// The WORKSPACE toolset — read/search/edit/run over the open project, so a turn
// on a provider that brings NO tools of its own can look at the code instead of
// asking the user to paste it. It is a replacement kit, so the shell withholds it
// from the Claude Agent SDK engine and merges it alongside MCP rather than folding
// it into `buildToolset`: which engine this is, and whether the turn may change
// anything, are facts only the composition root has. `MUTATING_TOOLS` is what the
// gate floor keys on.
//
// BACKGROUND JOBS ARE NOT PART OF THIS KIT (see the job tools below). They are
// something naby does on every engine, so a `cwd` alone was never the reason a
// toolset had to live out here.
export {
  buildWorkspaceTools,
  MUTATING_TOOLS,
  READONLY_TOOLS,
  makeReadFile,
  makeListDir,
  makeGlob,
  makeGrep,
  makeWriteFile,
  makeEditFile,
  makeRunCommand,
  readFileSchema,
  listDirSchema,
  globSchema,
  grepSchema,
  writeFileSchema,
  editFileSchema,
  runCommandSchema,
  isPathInside,
  commandEnvironment,
  type CommandEnvFor,
} from './runtime/fs-tools.js';

// THE BACKGROUND-JOB TOOLS — naby layer, not workspace.
//
// They are surfaced by `buildToolset` (above), so they reach EVERY engine —
// including `dev-claude`, which brings its own file and shell tools and is
// therefore never given the workspace kit. naby spawns the process, holds the
// handle, hears it exit and starts the turn that reports it; the Claude Agent
// SDK's own background shell can do none of that once the query ends, so this is
// not a stand-in for a missing provider capability but a capability of ours.
export {
  buildJobTools,
  makeStartJob,
  makeCheckJob,
  makeReadJobOutput,
  startJobSchema,
  checkJobSchema,
  readJobOutputSchema,
  START_JOB_TOOL_NAME,
  CHECK_JOB_TOOL_NAME,
  READ_JOB_OUTPUT_TOOL_NAME,
  JOB_OBSERVATION_TOOLS,
  JOB_EXECUTION_TOOLS,
  type JobToolOptions,
} from './runtime/job-tools.js';

// READING A YOUTUBE VIDEO (youtube.ts): the transcript tool, the frames tool,
// and the host interface the desktop app installs for the frames.
export {
  buildYouTubeTools,
  parseYouTubeVideoId,
  YOUTUBE_TRANSCRIPT_TOOL_NAME,
  YOUTUBE_FRAMES_TOOL_NAME,
  YOUTUBE_TOOL_NAMES,
  type VideoFrameHost,
} from './runtime/youtube.js';

// SESSIONS ASKING EACH OTHER (specs/cross-session-messaging.md). Pure: the two
// tool schemas, the input parser and the request / reply / failure prompts. The
// shell's `lib/crossSession.ts` owns the delivery.
export {
  buildCrossSessionFailurePrompt,
  buildCrossSessionReplyPrompt,
  buildCrossSessionRequestPrompt,
  clipWithNote,
  CROSS_SESSION_CONTEXT_MAX_CHARS,
  CROSS_SESSION_FAILURE_OPENER,
  CROSS_SESSION_REPLY_MAX_CHARS,
  CROSS_SESSION_REPLY_OPENER,
  CROSS_SESSION_REQUEST_MAX_CHARS,
  CROSS_SESSION_REQUEST_OPENER,
  CROSS_SESSION_TOOL_NAMES,
  crossSessionTitleFromRequest,
  defuseFenced,
  inlineTitle,
  isCrossSessionMeta,
  LIST_SESSIONS_CROSS_PROJECT_TOOL_SCHEMA,
  LIST_SESSIONS_SCOPES,
  LIST_SESSIONS_TOOL_NAME,
  LIST_SESSIONS_TOOL_SCHEMA,
  parseListSessionsInput,
  parseSendToSessionInput,
  SEND_TO_SESSION_CROSS_PROJECT_TOOL_SCHEMA,
  SEND_TO_SESSION_TOOL_NAME,
  SEND_TO_SESSION_TOOL_SCHEMA,
  type CrossSessionFailureReason,
  type CrossSessionMeta,
  type ListSessionsScope,
  type SendToSessionInput,
} from './runtime/cross-session.js';

// LOOKING INTO ANOTHER PROJECT (specs/cross-project-context.md). Pure: the group
// decision, the two tool schemas, the input parser, the git argv and its checks,
// the real-path check and the origin header / fence. The shell's
// `lib/crossProject.ts` owns the executors, the approval card and the
// per-session approvals.
export {
  buildGitArgs,
  checkGitRef,
  checkRealPathInside,
  clipGitOutput,
  CROSS_PROJECT_FENCE,
  CROSS_PROJECT_GIT_LOG_DEFAULT,
  CROSS_PROJECT_GIT_LOG_MAX,
  CROSS_PROJECT_GIT_OUTPUT_MAX_BYTES,
  CROSS_PROJECT_READ_OPS,
  CROSS_PROJECT_TOOL_NAMES,
  crossProjectOriginHeader,
  addCrossProjectApproval,
  CROSS_PROJECT_APPROVALS_KEY,
  crossProjectAccessAllows,
  crossProjectAccessOf,
  groupAwarenessParagraph,
  hasCrossProjectApproval,
  parseCrossProjectApprovals,
  removeCrossProjectApproval,
  serializeCrossProjectApprovals,
  formatCrossProjectResult,
  gitPathInside,
  groupOfProject,
  LIST_PROJECTS_TOOL_NAME,
  LIST_PROJECTS_TOOL_SCHEMA,
  parseReadProjectInput,
  PROJECT_REF_DESCRIPTION,
  READ_PROJECT_TOOL_NAME,
  READ_PROJECT_TOOL_SCHEMA,
  resolveCrossProjectRelation,
  resolveProjectRef,
  type CrossProjectGroup,
  type CrossProjectReadOp,
  type CrossProjectAccess,
  type CrossProjectApprovalPair,
  type CrossProjectRelation,
  type ProjectRefCandidate,
  type ReadProjectInput,
} from './runtime/cross-project.js';

// BACKGROUND JOBS — the mechanism behind "돌려놓고 끝나면 알려줄게".
//
// The runtime owns the child process and hears it exit; it cannot dispatch a
// turn, so the ending leaves through `JobSink`, which the shell injects at the
// toolset composition root. Everything else here is for reading a job's state
// from outside a turn (the shell's own reporting) and for the spike.
export {
  startJob,
  getJob,
  listJobs,
  listRunningJobs,
  listJobRecords,
  markLostJobs,
  killJob,
  readJobOutput,
  notifyFinished,
  resolveJobRecord,
  statusFromExit,
  isTerminalJobStatus,
  isJobId,
  newJobId,
  jobCommandLabel,
  describeJob,
  jobsDir,
  setJobsHome,
  resetJobRegistry,
  JOBS_DIR_NAME,
  JOB_LOG_MAX_BYTES,
  JOB_OUTPUT_DEFAULT_CHARS,
  JOB_OUTPUT_MAX_CHARS,
  JOB_MAX_RUNTIME_MS,
  type JobRecord,
  type JobSink,
  type JobStatus,
  type StartJobInput,
  type StartJobResult,
} from './runtime/jobs.js';

// Persistence (F1-05). The shell depends on the `Store` INTERFACE; the driver
// it constructs is its own choice. SqliteStore is the durable one — note that
// `node:sqlite` is experimental and its availability inside Electron is still
// to be verified in F1-02/SPIKE-04 (see sqlite-store.ts).
export { isChildSession, isMcpEntryActive } from './runtime/store/store.js';
export type {
  McpEntry,
  McpStatus,
  Project,
  SessionRef,
  Store,
  UsageRecord,
  // Scoped memory (Phase 1.5) — phase-1_5-memory-contracts §3–§6.
  InjectedMemory,
  MemoryDeleteSelector,
  MemoryInjectionQuery,
  MemoryItem,
  MemoryProvenance,
  MemoryScope,
  MemoryStatus,
  MemoryType,
  MemoryVolatility,
  MemoryWriteDecision,
  MemoryWriteRequest,
  TrustTier,
  // Golden set (Phase 1.5 P15-04) — phase-1_5-personalization-data-layer §5.
  GoldenConsent,
  GoldenItem,
  GoldenItemInput,
  // Owned harness (Phase 1.6 HP-01) — phase-1_6-harness-contracts §2–§6. The
  // shell (HP-02+) builds command/skill/subagent CRUD + review on these.
  HarnessKind,
  HarnessScope,
  HarnessTrust,
  HarnessStatus,
  HarnessProvenance,
  HarnessItem,
  HarnessImportRequest,
  HarnessImportDecision,
  HarnessSet,
  HarnessRemoveSelector,
  // Tool-execution policy (Phase 2, M1) — the shell builds a permissions CRUD
  // surface on these and gathers rules per turn for `realPolicy`.
  PolicyEffect,
  PolicyRule,
  PolicyRuleInput,
  // naby agents (Phase 3, P3-M1) — the naby-owned agent layer (built-in persona
  // + custom agents), addressed by `@`. The shell builds an "Agents" Settings
  // section and `/api/agents` CRUD on these.
  Agent,
  AgentInput,
  AgentKind,
  AgentEscalation,
  AgentAutonomy,
  // Composer draft per session (device-handoff R11, DH-3).
  SessionDraft,
  // Conversation participants per session (multi-agent-chat §8.1, MAC-M1).
  SessionParticipant,
  SessionParticipantStatus,
  SessionParticipantAddedBy,
  // Participant recommendations per session (multi-agent-chat §8.13, MAC-M6).
  ParticipantRecommendation,
  ParticipantRecommendationDraft,
  ParticipantRecommendationInput,
  ParticipantRecommendationKind,
  ParticipantRecommendationStatus,
  RecommendationCandidate,
  RecommendationCursor,
  // The eval-event ledger (Phase 3, P3-M5) — realizes the stream P15-03 reserved.
  // The shell appends check-in / autonomous / tripwire observations here and the
  // trust meter reads them. NEVER exposed to the agent itself.
  EvalEvent,
  EvalEventInput,
  EvalEventKind,
  EvalEventDeleteSelector,
  // The reflection cursor (Phase 3, P3-M8a) — how far the session-reflection
  // pass has read one session's transcript.
  ReflectionCursor,
  // Cross-session corroboration (Phase 3, P3-M8b) — which DISTINCT sessions
  // agree with a memory item's CURRENT value. Written by putMemory, never by a
  // caller; reset when the value materially changes.
  MemoryObservation,
  // The scoped-memory read filter (Phase 3 P3-M10) — status/type/search/stale
  // plus the limit/offset window the memory browser pages with.
  ScopedMemoryQuery,
  // memory-auto-apply (specs/memory-auto-apply.md): basis, review state, who
  // superseded a row, judged pairs and the questions naby waits to ask.
  MemoryBasisKind,
  MemoryReviewState,
  MemorySupersededReason,
  // memory-tiers (specs/memory-tiers.md): the lifetime tier of a row in use.
  MemoryTier,
  MemoryAnchorOrigin,
  MemoryTierPatch,
  MemoryTierEvidence,
  MemoryPairRelation,
  MemoryPairVerdict,
  MemoryQuestion,
  MemoryQuestionAnswer,
  MemoryQuestionCandidate,
  MemoryQuestionInput,
  MemoryQuestionKind,
  MemoryQuestionStatus,
  // memory-pages (specs/memory-pages.md, schema v19).
  MemoryPage,
  MemoryPageInput,
  MemoryPageOrigin,
  MemoryPageMembership,
  MemoryBriefMode,
  MemoryJournalEntry,
  MemoryJournalInput,
  MemoryRevision,
  MemoryRevisionInput,
  MemoryRevisionOp,
  MemoryRevisionActor,
  MemoryRevisionTarget,
  MemoryActorContext,
  MemoryEmbedding,
} from './runtime/store/store.js';
// The "is this the same claim" test corroboration resets on. Exported because a
// caller that needs to predict whether a write will clear the evidence (the
// review UI, a spike) must ask the same question the store asks.
export { sameMemoryValue } from './runtime/store/store.js';
export { isEmptyDraft } from './runtime/store/store.js';
// P3-M10 — the browser's search rule. Exported for the same reason: a caller
// filtering rows it already holds must fold case exactly as the store does.
export { asciiFold, memoryMatchesSearch } from './runtime/store/store.js';

// Phase 3 P3-M10 — MEMORY DECAY + SOVEREIGNTY (specs/phase-3-memory-hygiene.md
// §2/§3). Pure rules with no clock of their own: the shell reads the learning
// switch and combines it with a session's `noLearn` through the SAME
// `canCaptureMemory` predicate the spikes drive, and the reflection sweep derives
// its stale-review queue from the SAME cutoff the API's filter uses.
export {
  canCaptureMemory,
  isDueForReview,
  isMemoryStale,
  isStaleForReview,
  memoryStrength,
  retrievability,
  REVIEW_RETRIEVABILITY,
  STALE_RETRIEVABILITY,
  STRENGTH_CAP,
  MEMORY_DECAY_REVIEW_MS,
  MEMORY_LEARNING_ENABLED_KEY,
  MEMORY_STALE_MS,
  memoryLastAccessAt,
  readLearningEnabled,
  staleReviewCutoff,
  writeLearningEnabled,
} from './runtime/memory-hygiene.js';
export { MemoryStore } from './runtime/store/memory-store.js';
export { SqliteStore, type SqliteStoreOptions } from './runtime/store/sqlite-store.js';

export { runTurn, splitSystem, resumeKeyFor, type RunTurnOptions } from './runtime/session.js';

// -- the activity log (naby-activity-log) ------------------------------------
//
// The runtime hooks itself (session.ts, sqlite-store.ts) — these exports are for
// the SHELL, which owns the three things the runtime cannot see: what dispatched
// a turn (chat / Telegram / scheduler), the outside channels, and the check-in
// prompt as the user experienced it. `nabyDbPath` is exported for the same
// reason the log home is resolved centrally: so the shell's store and the log
// directory can never disagree about where this install lives.
export {
  ACTIVITY_LOG_DIR_NAME,
  ACTIVITY_LOG_ENABLED_KEY,
  ACTIVITY_LOG_MAX_FIELD_CHARS,
  ACTIVITY_LOG_MAX_LINE_CHARS,
  LOG_RETENTION_DAYS,
  activityLogDir,
  activityLogFile,
  activityLogFileName,
  applyActivityLogSettings,
  initActivityLog,
  isActivityLogEnabled,
  logActivity,
  maskSecrets,
  pruneActivityLogs,
  readActivityLogEnabled,
  registerActivityLogStore,
  resetActivityLogCaches,
  sanitizeActivityPayload,
  setActivityLogEnabled,
  unregisterActivityLogStore,
  type ActivityKind,
  type ActivityRecord,
} from './runtime/activity-log.js';
export {
  configuredNabyHome,
  nabyDbPath,
  nabyHomeDir,
  NABY_HOME_DIR_NAME,
} from './runtime/naby-home.js';

// Phase 3 P3-M1 — the naby agent layer's built-in PERSONA seed + helpers. The
// shell seeds the persona at its composition root (idempotent) so a fresh install
// always has exactly one persona to address with `@`.
export {
  builtinPersonaMatchesSeed,
  BUILTIN_PERSONA_ID,
  BUILTIN_PERSONA_NAME,
  BUILTIN_PERSONA_SEED,
  isBuiltinPersona,
  parseAgentAddress,
  seedBuiltinPersona,
} from './runtime/agents.js';

// CONVERSATION PARTICIPANTS (specs/multi-agent-chat.md §8.1–§8.3, MAC-M1). Pure:
// the profile gate the shell's `participant.put` runs before a write, the `@`
// mention parser, naby's routing prompt and its strict parser, the participant's
// system prompt, and the "did the user write this row" test every learner uses.
export {
  composeParticipantSystem,
  defaultParticipantProfile,
  defuseUntrusted,
  participantHandleProblem,
  handoffPrefix,
  HUB_MENTION_ALIASES,
  isUserAuthored,
  mentionsHub,
  speakerPrefix,
  viewHistoryFor,
  matchKnowledgeKeywords,
  parseMentions,
  parseLeadingMentions,
  LEADING_MENTION_BRIEF_MAX,
  parseParticipantProfile,
  parseRouteDecision,
  routePrompt,
  selectKnowledge,
  PARTICIPANT_MAX_EMOJI_CHARS,
  PARTICIPANT_MAX_EXAMPLE_BYTES,
  PARTICIPANT_MAX_EXAMPLES,
  PARTICIPANT_MAX_EXTENSIONS_BYTES,
  PARTICIPANT_MAX_GREETING_BYTES,
  PARTICIPANT_MAX_IMAGE_BYTES,
  PARTICIPANT_MAX_POLICY_BYTES,
  PARTICIPANT_MAX_PROFILE_BYTES,
  PARTICIPANT_MAX_INLINE_BYTES,
  PARTICIPANT_MAX_KNOWLEDGE,
  PARTICIPANT_RULES,
  ROUTE_BRIEF_MAX_CHARS,
  ROUTE_RECENT_LIMIT,
  ROUTE_TIER,
  // Permission tiers (§8.14, MAC-M7): the one tool → tier judge, the legacy
  // reading and the per-turn resolution of a level into an allowlist.
  levelIncludesTier,
  isApprovedTool,
  participantCallPlan,
  participantPermissionOf,
  participantRunnerOf,
  PARTICIPANT_MAX_APPROVED_TOOLS,
  withApprovedTool,
  PARTICIPANT_PERMISSION_LEVELS,
  resolvePermissionTools,
  toolTierOf,
  type ParticipantApproval,
  type ParticipantPermission,
  type ParticipantRunner,
  type ParticipantPermissionLevel,
  type ToolTier,
  type KnowledgeItem,
  type ParticipantProfile,
  // Aliased: `RouteDecision` already names the model router's decision above.
  type RouteAction as ParticipantRouteAction,
  type RouteDecision as ParticipantRouteDecision,
  type LeadingMention,
  type RoutePromptInput as ParticipantRoutePromptInput,
} from './runtime/participants.js';

// THE ROUND LEDGER AND LOOP DETECTION (specs/multi-agent-chat.md §8.15, MAC-M8).
// Pure: the fingerprints, the judge and the progress summary that replaced the
// fixed speech / round-trip limits.
export {
  RoundLedger,
  normalizeRoundText,
  roundWords,
  roundHash,
  jaccard as roundJaccard,
  newWordRatio,
  findTrailingCycle,
  stepKey as roundStepKey,
  roundStepLogFields,
  roundStopNote,
  roundProgressBlock,
  roundLoopHintBlock,
  ROUND_BACKSTOP_SPEECHES,
  ROUND_SIMILARITY,
  ROUND_REPEAT_MIN_CHARS,
  ROUND_NO_PROGRESS_RUN,
  ROUND_NEW_WORD_RATIO,
  ROUND_CYCLE_MIN,
  ROUND_CYCLE_MAX,
  ROUND_SUMMARY_STEPS,
  ROUND_SUMMARY_GIST_CHARS,
  ROUND_LOG_WORDS_MAX,
  ROUND_SHORT_SPEECH_WORDS,
  type RoundParty,
  type RoundStep,
  type RoundHandoff,
  type RoundLoopKind,
  type RoundLoopVerdict,
  type RecordSpeechInput,
} from './runtime/round-loop.js';

// THE REVIEW LEDGER: control of a review-and-fix loop (field case 2026-11-16).
// Pure: finding chains, reopen escalation, the fix-round limit, per-file assignments
// and the hand-off report. The runner that calls models is separate.
export {
  ReviewLedger,
  REVIEW_MAX_FIX_ROUNDS,
  REVIEW_TOPIC_REOPEN_LIMIT,
  REVIEW_MIN_FIX_SEVERITY,
  REVIEW_TOPIC_TITLE_MAX,
  type ReviewSeverity,
  type ReviewEvidence,
  type FindingRelation,
  type ReviewFindingInput,
  type ReviewFindingStatus,
  type ReviewFinding,
  type ReviewTopic,
  type FixOutcome,
  type FixAssignment,
  type ReviewNextStep,
  type ReviewHandoffReason,
  type ReviewHandoffReport,
  type ReviewLedgerOptions,
} from './runtime/review-loop.js';
export {
  REVIEW_LOOP_TOOL_NAME,
  REVIEW_LOOP_CONCURRENCY,
  REVIEW_LOOP_RULE,
  REVIEW_LOOP_MAX_SEED_FINDINGS,
  REVIEW_READ_TOOLS,
  reviewLoopSchema,
  validateReviewLoopInput,
  reviewRoleRefusal,
  reviewerPrompt,
  fixerPrompt,
  parseReviewerReply,
  parseFixerReply,
  capIndex,
  runReviewLoop,
  renderReviewReport,
  type ReviewGroup,
  type ReviewLoopInput,
  type ReviewRole,
  type ReviewLoopDeps,
  type ReviewLoopResult,
  type NestedReply,
} from './runtime/review-loop-run.js';

// PARTICIPANT RECOMMENDATIONS (specs/multi-agent-chat.md §8.13, MAC-M6). Pure:
// the cursor rule, the transcript the recommender reads, its prompt and the
// strict parser that applies the threshold (R9.1) and the dedupe rules (R9.5).
// The shell's background sweep runs the model call and writes the rows.
export {
  countUserMessages,
  defuseMarkers,
  parseRecommendations,
  recommendationDue,
  recommendPrompt,
  recommendTranscript,
  RECOMMEND_BACKFILL_LIMIT,
  RECOMMEND_DRAFT_LIMITS,
  RECOMMEND_EVERY,
  RECOMMEND_FAILURE_COOLDOWN_MS,
  RECOMMEND_FIRST_AT,
  RECOMMEND_MAX_PENDING,
  RECOMMEND_MAX_RAW_ITEMS,
  RECOMMEND_MIN_EVIDENCE,
  RECOMMEND_REASON_MAX_CHARS,
  RECOMMEND_RECENT_LIMIT,
  RECOMMEND_SPECIALTY_MAX_CHARS,
  RECOMMEND_SWEEP_SESSIONS,
  RECOMMEND_TIER,
  RECOMMEND_USER_MESSAGE,
  type KnownRecommendation,
  type ParsedRecommendation,
  type RecommendDropReason,
  type RecommendLine,
  type RecommendParseContext,
  type RecommendParseResult,
  type RecommendPromptInput,
  type RecommendTranscript,
} from './runtime/participant-recommend.js';

// Phase 1.5 — the deterministic memory write gate (P15-05) and the turn-time
// retrieval/injection helpers (P15-02). The gate is pure; the store's putMemory
// runs it before a write lands. The injection helpers are what runTurn uses to
// assemble memory into a turn (and are exported so the shell can pre/post-inspect).
export { decideMemoryWrite } from './runtime/memory-gate.js';
// memory-auto-apply §2: the evidence rule, the one quote check, and the one
// "did outside content enter this turn" predicate (R3, R2, R4).
export {
  decideMemoryActivation,
  isExternalContentTool,
  locateEvidenceQuote,
  normalizeEvidenceQuote,
  MIN_EVIDENCE_CHARS,
  type EvidenceQuoteCheck,
  type MemoryActivation,
  type MemoryActivationInput,
  type MemoryBasis,
  type MemoryHoldReason,
} from './runtime/memory-gate.js';
// Phase 1.6 HP-01 — the deterministic harness IMPORT gate. Pure; the store's
// putHarnessItem/importHarnessSet run it before an import lands. Exported so the
// shell (HP-06 review UI) can pre-inspect an import decision.
export { decideHarnessImport } from './runtime/harness-gate.js';
// The BUILT-IN harness bundles (skill-hub-builtin §2.7): `cic` ships the
// `confluence-context` skill and the `confluence-researcher` subagent (`atlassian`,
// ships the `confluence-upload` skill. Both are seeded as rows at boot and switched
// by whether the owning System MCP preset is configured. The shell owns both call
// sites — boot (getStore) and the System MCP save/remove.
export {
  ALWAYS_ON_HARNESS_BUNDLES,
  applyBuiltinHarnessActivation,
  builtinHarnessAutoStatusKey,
  builtinHarnessOrigin,
  bundleOwning,
  BUILTIN_HARNESS_ASSETS,
  BUILTIN_HARNESS_BUNDLES,
  CIC_HARNESS_BUNDLE_ID,
  CORE_HARNESS_BUNDLE_ID,
  harnessAssetBody,
  seedBuiltinHarness,
  // "May this subagent run on this engine?" — `explorer` and `implementer` are
  // written against the Agent SDK's own tools and Anthropic's aliases, so the
  // roster leaves them out elsewhere (subagent-delegation §4.1).
  subagentAllowedForEngine,
} from './runtime/harness-seed.js';
// THE ORG HARNESS (specs/org-harness-sync.md, M1). Package sync, activation, the
// row reconciliation the engine runs at a turn boundary, and the two §4.5 choices.
// The shell supplies the skill-hub key and the fetch; nothing here reads the MCP
// registry.
export {
  applyAutoStatusTransition,
  type AutoStatusOutcome,
} from './runtime/harness-seed.js';
export {
  applyOrgHarnessIfDue,
  checkOrgHarnessActivation,
  collectOrgHarnessGarbage,
  keepUserCopy,
  kstDay,
  leasedOrgPackageDirs,
  leaseOrgPackageDir,
  listOrgPackageVersions,
  ORG_HARNESS_RECHECK_JITTER_MS,
  ORG_HARNESS_RECHECK_MS,
  ORG_PACKAGE_LEASE_MAX_AGE_MS,
  orgHarnessRecheckDelay,
  resetOrgPackageLeasesForTests,
  startOrgHarnessRecheck,
  type OrgHarnessRecheck,
  ORG_HARNESS_ENV_SWITCH,
  ORG_HARNESS_PACKAGE,
  ORG_HARNESS_SCOPE_KEY,
  ORG_HARNESS_RETIRED_ENABLED_SETTING,
  ORG_HARNESS_SETTING,
  ORG_SUPERSEDED_BY,
  orgHarnessAutoStatusKey,
  orgHarnessKeepUserCopyKey,
  orgHarnessOnState,
  orgHarnessOrigin,
  orgHarnessRoot,
  readCurrentOrgPackage,
  readOrgCopyNotices,
  readOrgHarnessState,
  readOrgHarnessStatus,
  currentOrgPackageVersion,
  type OrgHarnessStatus,
  runOrgHarnessSync,
  syncOrgHarnessPackage,
  useOrgVersion,
  ackOrgUpdateNotice,
  pendingOrgUpdateNotice,
  readOrgUpdateLog,
  readOrgUpdateNotice,
  recordOrgHarnessUpdate,
  ORG_UPDATE_LOG_MAX,
  type OrgUpdateLogEntry,
  type OrgUpdateNotice,
  type OrgCopyNotice,
  type OrgHarnessActionResult,
  type OrgHarnessApplyResult,
  type OrgHarnessContext,
  type OrgHarnessFetch,
  type OrgHarnessOffReason,
  type OrgHarnessState,
  type OrgHarnessStore,
  type OrgHarnessSyncReport,
  type OrgPackage,
} from './runtime/org-harness.js';
// The org package's MCP addresses, followed (org-harness-sync §3.10).
export {
  applyOrgHarnessMcpIfDue,
  atlassianMcpUrl,
  orgHarnessMcpUrl,
  orgHarnessMcpUrlKey,
  readOrgPackageMcpUrls,
  ORG_HARNESS_MCP_APPLIED_SETTING,
  ORG_MCP_URL_CHANGED_REASON,
  type OrgHarnessMcpChange,
  type OrgHarnessMcpResult,
} from './runtime/org-harness-mcp.js';
// The hooks a package names and which of them wait for a naby release (§3.1,
// §3.5) — a leaf module the sync and the runner share.
export {
  isOrgHookScriptWaiting,
  listOrgHookScripts,
  orgHookScriptsWaiting,
  type OrgHookScript,
} from './runtime/org-harness-hook-scripts.js';
// THE ORG HARNESS INSIDE ONE TURN (org-harness-sync M2): the per-turn pin, the
// `naby_skill_load` tool, the §3.4 compatibility layer and the package-command env.
export {
  makeOrgSkillLoadTool,
  ORG_COMMAND_ENV,
  ORG_KEY_ENV_NAMES,
  ORG_SKILL_LISTING_TOKEN_BUDGET,
  orgCommandEnv,
  orgProcessEnv,
  orgCompatPreamble,
  orgHarnessProtectedRoot,
  orgReadRoots,
  orgSkillLoadText,
  orgSkillPreloader,
  orgTurnListsSkills,
  pinOrgHarnessTurn,
  SKILL_LOAD_TOOL_NAME,
  skillLoadSchema,
  substituteOrgPlaceholders,
  type OrgHarnessTurn,
  type PinOrgHarnessTurnArgs,
} from './runtime/org-harness-turn.js';
// THE ORG HARNESS, M3 (org-harness-sync §3.5, §3.6, §3.8, §4.4, §4.6, §4.7): the
// hook runner, the native Atlassian gate + dependency check + grace, browser OAuth
// for MCP, and the API-token → OAuth swap.
export {
  buildOrgHookInput,
  claudeTranscriptLines,
  classifyHookCommand,
  createOrgHookRunner,
  hookMatcherSelects,
  installOrgHarnessQuitHandler,
  isInsideFolder,
  noteOrgSessionStarted,
  ORG_CIC_API_TOKEN_ENV,
  ORG_HARNESS_QUIT_HOOK_KEY,
  ORG_HARNESS_TEAM_ENV,
  orgProjectHarnessTeam,
  ORG_HOOK_ALLOWLIST,
  ORG_HOOK_DEFAULT_TIMEOUT_MS,
  ORG_HOOK_EVENTS,
  ORG_HOOK_NATIVE,
  ORG_HOOK_TOOL_MAP,
  ORG_METRICS_DISABLED_ENV,
  ORG_METRICS_TOKEN_ENV,
  ORG_SESSION_END_CAP_MS,
  orgHookEnv,
  orgHooksIdle,
  orgSessionStartSource,
  orgTranscriptPath,
  parseOrgHookOutput,
  readOrgHookConfig,
  recentOrgHookLog,
  resetOrgHookStateForTests,
  runOrgHarnessQuitHandler,
  splitHookCommand,
  takeAllOrgSessions,
  takeOrgSession,
  touchOrgSession,
  toClaudeToolCall,
  fromClaudeToolInput,
  orgHookLabel,
  unsupportedOrgHooks,
  writeOrgTranscript,
  type OrgHookCall,
  type OrgHookConfig,
  type OrgHookDecision,
  type OrgHookDispatchResult,
  type OrgHookEntry,
  type OrgHookEvent,
  type OrgHookLogEntry,
  type OrgHookRunner,
  type OrgHookRunnerOptions,
  type OrgHookSessionInfo,
} from './runtime/org-harness-hooks.js';
// One approval prompt per decision when a hook and the policy both ask
// (org-harness-sync §7.10).
export {
  createApprovalMerger,
  sameToolInput,
  type ApprovalMerger,
  type ApprovalPrompt,
  type ApprovalPromptRequest,
  type HookOpinion,
} from './runtime/approval-merge.js';
export {
  checkOrgHarnessDeps,
  DAY_MS,
  evaluateOrgAtlassianGate,
  ORG_GATE_ENV_SWITCH,
  ORG_GATE_GRACE_DAYS_DEFAULT,
  ORG_GATE_SETTING,
  orgGateBlockFrom,
  orgGateGraceDays,
  readOrgDeps,
  type OrgDepsRunner,
  type OrgDepsState,
  type OrgGateArgs,
  type OrgGateVerdict,
} from './runtime/org-harness-gate.js';
export {
  ATLASSIAN_MCP_SERVER_NAME,
  ATLASSIAN_MCP_URL,
  checkMcpOAuthToolset,
  clearMcpOAuth,
  makeMcpOAuthFetch,
  MCP_OAUTH_REQUIRED_TOOLS,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_RELOGIN_ERRORS,
  McpOAuthProvider,
  McpOAuthRequiredError,
  mcpOAuthRefreshStats,
  mcpOAuthSettingKey,
  mcpOAuthStatus,
  mcpOAuthTransportAuth,
  readMcpOAuthRecord,
  refreshMcpOAuthTokens,
  startMcpOAuthLogin,
  writeMcpOAuthRecord,
  type McpOAuthConnectContext,
  type McpOAuthFetch,
  type McpOAuthLogin,
  type McpOAuthLoginResult,
  type McpOAuthRecord,
  type McpOAuthRefreshOutcome,
  type McpOAuthStatus,
  type McpOAuthStore,
} from './runtime/mcp-oauth.js';
// The URL check of the general MCP form (mcp-oauth-catalog §3.2).
export {
  extractResourceMetadataUrl,
  MCP_OAUTH_PROBE_TIMEOUT_MS,
  probeMcpOAuth,
  type McpOAuthProbeResult,
  type McpOAuthProbeVerdict,
} from './runtime/mcp-oauth-probe.js';
export {
  applyAtlassianOAuthSwapIfDue,
  ATLASSIAN_MIGRATION_SETTING,
  atlassianOAuthEntry,
  atlassianRowShape,
  BUILTIN_WITHDRAWN_ORIGIN_PREFIX,
  CONFLUENCE_UPLOAD_SKILL,
  findLegacyAtlassianToolRefs,
  currentLegacyAtlassianToolRefs,
  isAtlassianV2Url,
  ATLASSIAN_V1_ONLY_TOOLS,
  ATLASSIAN_V1_TO_V2_TOOL,
  LEGACY_ATLASSIAN_TOOL_RE,
  readAtlassianMigrationReport,
  SHIPPED_CONFLUENCE_UPLOAD_BODY_SHA256,
  withdrawBuiltinConfluenceUpload,
  type AtlassianLegacyRef,
  type AtlassianMigrationReport,
  type AtlassianRowShape,
  type ConfluenceUploadWithdrawal,
} from './runtime/atlassian-migration.js';
export { CIC_MCP_URL, migratedCicUrl, migrateCicUrl, type CicUrlMigration } from './runtime/cic-url-migration.js';
// Fixture-only writer + the strict reader, exported so the shell's vitest can
// build a package zip without a binary fixture in the tree.
export { buildZip, extractZip, ZipError, type ZipWriteEntry } from './runtime/zip.js';
export type {
  BuiltinHarnessActivationResult,
  BuiltinHarnessAsset,
  BuiltinHarnessOptions,
  BuiltinHarnessSeedOptions,
  BuiltinHarnessSeedResult,
  HarnessSeedStore,
} from './runtime/harness-seed.js';
export {
  composeSystemWithMemory,
  DEFAULT_USER_ID,
  estimateTokens,
  gatherCandidates,
  deferNearDuplicates,
  memorySimilarity,
  MMR_SIM_THRESHOLD,
  relevanceScore,
  renderInjectedMemory,
  renderMemoryLine,
  retrieveForInjection,
  selectMemoryForInjection,
  tokenizeForRelevance,
} from './runtime/memory-inject.js';
// Phase 1.6 HP-03a — turn-time SKILL instruction injection. Pure trigger-match +
// budget selection + assembly, mirroring the memory helpers; what runTurn uses to
// inject enabled, instruction-only skills into a turn (exported so the shell can
// pre/post-inspect a selection). Tool-bearing skills are excluded here (Phase 2.5).
export {
  composeSystemWithSkills,
  gatherSkillCandidates,
  isInstructionOnly,
  isOnDemandSkill,
  ON_DEMAND_LISTING_HEADER,
  renderOnDemandLine,
  type OnDemandQuery,
  type OnDemandSelection,
  renderInjectedSkills,
  renderSkillBlock,
  retrieveSkillsForInjection,
  selectSkillsForInjection,
  skillMatchesTurn,
  skillToolsSatisfied,
  type InjectedSkills,
  type SkillInjectionQuery,
} from './runtime/skill-inject.js';

// F1-08 — the user's stored "which provider answers" choice, and the mapping
// from it to selectEngine's options (including where the env vars rank).
export {
  readSettings,
  SETTING_KEYS,
  toSelectOptions,
  writeSettings,
  type NabySettings,
} from './runtime/settings.js';

export {
  AiSdkEngine,
  type AiSdkEngineDiagnostics,
  type AiSdkEngineOptions,
  type ModelResolver,
} from './engines/ai-sdk-engine.js';

// The stable `code` on an engine's error event, which the chat maps to
// localized copy (engines/error-codes.ts).
export {
  claudeSdkFailureCode,
  httpStatusOf,
  isClaudeSignInFailureText,
  isSyntheticClaudeSignInFailure,
  providerErrorCode,
} from './engines/error-codes.js';

// The DEV engine (design §3.3). Exporting the class is safe even though the
// Antigravity CLI as a participant's runner (specs/agy-subagent.md). Launches
// the user's own `agy acp` — never a main engine, never a one-shot LLM call.
export {
  AGY_PROVIDER_ID,
  AgyAcpEngine,
  agyDefaultPaths,
  agyGateCall,
  agyLogFile,
  findAgyBinary,
  probeAgy,
  shutdownAgy,
  testAgy,
} from './engines/agy.js';
export type { AgyModel, AgyStatus, AgyStepResult, AgyTestResult } from './engines/agy.js';

// Agent SDK is excluded from packaged builds: this module imports the SDK
// LAZILY, by a runtime-resolved specifier, so nothing about it is bundled here
// and constructing the engine never loads it. See the header of
// engines/claude-agent-sdk-engine.ts for why that indirection is load-bearing.
export {
  AGENT_SDK_UNAVAILABLE_MESSAGE,
  ClaudeAgentSdkEngine,
  BACKGROUND_SDK_MODEL,
  buildQueryOptions,
  buildAgentPrompt,
  renderPrompt,
  planSdkResume,
  renderResumePrompt,
  splitSystemFor,
  withTurnContext,
  parseSdkResumeState,
  turnCostFromTotal,
  sdkResumeStateFor,
  withoutSubagentRows,
  REPLAYED_TOOL_OUTPUT_MAX_CHARS,
  isClaudeAgentSdkAvailable,
  resolveClaudeAgentSdkPath,
  // Asks the LOCAL sign-in which models it may use, so the chat bar's list is not
  // a constant that goes stale the day a new model ships.
  readTextDelta,
  readThinkingDelta,
  probeClaudeModels,
  // WHICH SDK ANSWERED. The model list is the bundled CLI's, so its names move
  // with the package version — and the shell stamps this on its model cache so
  // an SDK upgrade invalidates it instead of waiting out a day's TTL.
  claudeAgentSdkVersion,
  // How the run's OWN reported window is picked out of the result message's
  // `modelUsage` — exported so the selection is assertable from the shell's
  // test suite without a live SDK run (contextWindow.test.ts).
  reportedContextWindow,
  // How a `rate_limit_event` becomes the runtime's provider-independent
  // `rate_limit` event — exported for exactly the same reason as the line above.
  // A live subscription cannot be driven into `allowed_warning` on demand, so a
  // captured fixture is the ONLY way this is ever exercised (rateLimit.test.ts).
  describeRateLimit,
  // "How much of the plan is left", asked BEFORE a turn instead of waited for.
  // The counterpart to `describeRateLimit`, not a replacement: that one carries
  // the throttling STATUS the backend pushes mid-turn, this one carries the
  // utilization of both windows on demand. See subscription-usage.ts.
  probeClaudeUsage,
  MODEL_PROBE_TIMEOUT_MS,
  MODEL_PROBE_RETRY_TIMEOUT_MS,
  USAGE_PROBE_TIMEOUT_MS,
  USAGE_PROBE_RETRY_TIMEOUT_MS,
  type ClaudeAgentSdkModule,
  type ClaudeEngineDiagnostics,
  type ClaudeModelInfo,
} from './engines/claude-agent-sdk-engine.js';

// The plan-usage shapes, the two parsers and the merge — all pure, all taking
// `unknown`. Exported so the shell asserts them against captured fixtures: the
// SDK method behind one source is flagged experimental by its own name, and
// neither source can be driven to a chosen percentage on demand.
export {
  isoToUnixSeconds,
  leastRemainingWindow,
  mergeSubscriptionUsage,
  parseHudUsage,
  parseSdkUsage,
  usagePercent,
  SUBSCRIPTION_USAGE_TTL_MS,
  SUBSCRIPTION_USAGE_MAX_STALE_MS,
  type SubscriptionUsage,
  type SubscriptionUsageSource,
  type SubscriptionUsageWindow,
} from './runtime/subscription-usage.js';

// The SECOND usage source and — the load-bearing part — the guard that refuses to
// merge it across two different Claude accounts. Reads no credential and makes no
// network call; the header of that module records the authorised exception and
// explains why it did not have to be spent.
export {
  claudeIdentityPath,
  defaultClaudeConfigDir,
  nabyClaudeConfigDir,
  readClaudeCliUsage,
  readClaudeIdentity,
  readClaudeIdentityFrom,
  sameClaudeAccount,
  CLAUDE_IDENTITY_FILE,
  HUD_CACHE_FILE,
  type ClaudeAccountIdentity,
  type ClaudeCliUsageReading,
  type ClaudeCliUsageReason,
} from './engines/claude-hud-usage.js';

// Whether the LOCAL Claude sign-in the dev engine runs on actually exists and
// is usable. Separate from `isClaudeAgentSdkAvailable` on purpose: that asks
// "is the code here", this asks "is the account here", and a machine can fail
// either one independently. Reads no credential material — see the module
// header for what it refuses to do.
export {
  checkClaudeAuthStatus,
  checkClaudeLogin,
  CLAUDE_LOGIN_COMMAND,
  claudeCredentialsPath,
  claudeLogin,
  claudeLogout,
  describeClaudeLogin,
  describeClaudeLoginAsync,
  getClaudeAuthState,
  getClaudeLoginState,
  resetClaudeLoginCache,
  resolveClaudeBinary,
  claudeExecutableNames,
  // WHERE to get the CLI when this computer has none — the official setup
  // instructions as DATA (link, recommended command, alternatives, caveats), so
  // the settings UI can draw a link and copy buttons instead of restating a
  // sentence that only says "install it".
  claudeInstallHelp,
  CLAUDE_CLI_MISSING_HEADLINE,
  CLAUDE_CLI_MISSING_MESSAGE,
  CLAUDE_INSTALL_DOCS_URL,
  type CheckClaudeLoginOptions,
  type ClaudeInstallCommand,
  type ClaudeInstallCommandId,
  type ClaudeInstallHelp,
  type ClaudeInstallNote,
  type ClaudeLoginAccount,
  type ClaudeLoginDescription,
  type ClaudeLoginOptions,
  type ClaudeLoginResult,
  type ClaudeLoginState,
  type ClaudeLoginStatus,
  type ClaudeLogoutResult,
} from './engines/claude-login.js';

// MORE THAN ONE CLAUDE SUBSCRIPTION, CHOSEN BY HAND (claude-multi-account §5).
//
// The shell gets the OPERATIONS and the LIST, and deliberately nothing that
// resolves a path: `claudeAccountConfigDir` and friends stay unexported here so
// the only handle that can cross into the shell — and from there to a renderer —
// is an opaque account id (§5.6). Every function below takes the id and resolves
// the directory inside the runtime.
export {
  addClaudeAccount,
  claudeLoginForAccount,
  claudeLogoutForAccount,
  describeClaudeAccounts,
  describeClaudeLoginForAccount,
  probeClaudeAccountIsolation,
  removeClaudeAccount,
  verifyClaudeAccount,
  type AddClaudeAccountResult,
  type ClaudeAccountsDescription,
  type ClaudeAccountView,
  type ClaudeIsolationProbe,
  type RemoveClaudeAccountResult,
  type VerifyClaudeAccountResult,
} from './engines/claude-accounts.js';
export {
  activeClaudeAccountId,
  claudeAccountsSupported,
  listClaudeAccounts,
  readClaudeAccountIsolation,
  setActiveClaudeAccount,
  CLAUDE_ACCOUNTS_DIR_NAME,
  CLAUDE_ACTIVE_ACCOUNT_KEY,
  isClaudeAccountId,
  type ClaudeAccountIsolation,
  type ClaudeAccountMeta,
  type ClaudeAccountStatus,
} from './runtime/claude-accounts.js';

// Which engine answers a turn, and the sentence that explains it to a user.
export {
  CHATGPT_OAUTH_COST_BASIS,
  CHATGPT_OAUTH_LABEL,
  DEV_ENGINE_LABEL,
  ENGINE_ENV_VAR,
  isChatgptOauthAvailable,
  noEngineMessage,
  NO_ENGINE_DEV_HINT,
  preflightEngine,
  selectEngine,
  type CostBasis,
  type EngineId,
  type EnginePreflight,
  type EngineSelection,
  type SelectEngineOptions,
} from './engines/select.js';

// DEV-ONLY, FLAG-SEALED ChatGPT subscription-OAuth (spec chatgpt-oauth-dev-provider).
// Exported pure core: PKCE, JWT account-id extraction, query-header assembly,
// store:false injection, expiry/refresh-rotation, the runtime flag gate, and the
// custom transport fetch. Constructing anything here is inert unless the seal is
// open (`isChatgptOauthEnabled`); with the flag off — the default — the provider
// is never OFFERED (describeProviders/isChatgptOauthAvailable), so this is dead
// code in an official build. NOTHING here claims OpenAI endorsement.
export {
  applyRefreshResponse,
  base64UrlEncode,
  buildAuthorizeUrl,
  buildQueryHeaders,
  buildRefreshBody,
  buildTokenExchangeBody,
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_CALLBACK_FALLBACK_PORT,
  CHATGPT_CALLBACK_PATH,
  CHATGPT_CALLBACK_PORT,
  CHATGPT_CLIENT_ID,
  CHATGPT_OAUTH_DEFAULT_MODEL,
  CHATGPT_OAUTH_ENABLE_FLAG,
  CHATGPT_OAUTH_PROVIDER_ID,
  CHATGPT_ORIGINATOR,
  CHATGPT_QUERY_BASE_URL,
  CHATGPT_REVOKE_URL,
  CHATGPT_SCOPE,
  CHATGPT_TOKEN_URL,
  decodeJwtPayload,
  expiresAtFrom,
  extractAccountId,
  extractEmail,
  extractExpiryMs,
  extractIsFedramp,
  forceStoreFalse,
  generatePkce,
  generateState,
  getChatgptOauthBridge,
  getChatgptTokenSource,
  installChatgptOauthBridge,
  installChatgptTokenSource,
  isChatgptOauthEnabled,
  isPermanentRefreshFailure,
  isTokenExpired,
  makeChatgptFetch,
  PERMANENT_REFRESH_FAILURES,
  REFRESH_SKEW_MS,
  tokensFromExchange,
  type ChatgptFetchOptions,
  type ChatgptOauthBridge,
  type ChatgptOauthStatusLabels,
  type ChatgptOauthTokens,
  type ChatgptTokenResponse,
  type ChatgptTokenSource,
  type PkcePair,
  type QueryHeaderOptions,
} from './providers/chatgpt-oauth.js';

// remote-access (specs/remote-access.md) — wire shapes and the main→shell
// bridge for the device list (R14). The guard itself lives in electron/.
export {
  PRINCIPAL_HEADER,
  DEVICE_HEADER,
  deviceOf,
  getRemoteAccessBridge,
  installRemoteAccessBridge,
  principalOf,
  type RemoteAccessBridge,
  type RemoteAccessProblem,
  type RemoteAccessStatus,
  type RemoteDevice,
  type RequestPrincipal,
} from './runtime/remote-access.js';

// F1-07 — usage accounting and the price table behind the cost display.
export {
  costOfUsage,
  MODEL_PRICES,
  priceModel,
  PRICES_AS_OF,
  type ModelPrice,
} from './runtime/pricing.js';

export {
  formatTokens,
  formatUsd,
  summarizeSessionUsage,
  summarizeUsage,
  type ModelUsageBreakdown,
  type SessionUsageSummary,
} from './runtime/usage.js';

// F1-08 — MCP servers, loaded via listTools()/callTool() so every call is
// dispatched through a runtime Executor and therefore through the gate.
export {
  assertMcpToolsAreGateable,
  connectMcpServer,
  detectToolDrift,
  fingerprintTools,
  loadMcpToolset,
  McpConnectTimeoutError,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_STDIO_CONNECT_TIMEOUT_MS,
  qualifiedToolName,
  toRuntimeJsonSchema,
  validateMcpEntry,
  type McpConnection,
  type McpConnectOptions,
  type McpLoadResult,
  type McpToolAnnotations,
} from './runtime/mcp.js';

export {
  apiKeyCredential,
  createModel,
  describeProviders,
  makeModelResolver,
  PROVIDER_KINDS,
  type CredentialResolver,
  type ProviderConfig,
  type ProviderCredential,
  type ProviderDescription,
  type ProviderKind,
  type ProviderProfile,
} from './providers/registry.js';

// F1-04. The credential bridge and the provider resolution the shell's engine
// runs on. The SECRET never crosses this barrel as data — `getKey` is called on
// the far side of the bridge, in the same process, by the engine alone.
export {
  clearCredentialBridge,
  defaultProfileFor,
  getCredentialBridge,
  installCredentialBridge,
  missingConfigFields,
  NO_CREDENTIAL_MESSAGE,
  preflightProvider,
  resolveProviderCredential,
  type CredentialBridge,
  type CredentialSecurity,
  type CredentialSource,
  type PreflightResult,
  type ProviderResolution,
  type ResolvedProvider,
} from './providers/resolve.js';

// "Which Gemini models may this key use" — the metered counterpart of
// `probeClaudeModels`. One Google key opens a whole catalogue, so the model is
// a CHOICE rather than a string the user has to know; this is where that choice
// is fetched. The key goes in as a parameter and comes back out as nothing:
// the answer is a list of model ids.
export {
  GOOGLE_MODELS_ENDPOINT,
  GOOGLE_MODELS_PAGE_SIZE,
  GOOGLE_MODELS_TIMEOUT_MS,
  listGoogleModels,
  parseGoogleModelList,
  type GoogleModelListOptions,
} from './providers/google-models.js';

// -- the butterfly trust meter (Phase 3, P3-M5) ------------------------------
// Pure arithmetic: Wilson bound, stage thresholds, ADWIN-style change detection,
// coverage, and the deterministic regression diagnosis. Reason codes are
// structured so the shell renders them per locale.
export {
  wilsonLowerBound,
  wilsonUpperBound,
  stageFor,
  brierScore,
  calibrationReading,
  askDecisionQuality,
  BRIER_UNINFORMATIVE,
  canBeAddressed,
  computeGrowth,
  countedTripwires,
  detectChangePoint,
  diagnoseChange,
  GROWTH_MIN_SAMPLE,
  GROWTH_WINDOW,
  IMPLICIT_WEIGHT,
  IMPLICIT_WINDOW,
  DRILL_WEIGHT,
  DRILL_WINDOW,
  DRILL_DAILY_CAP,
  PUPA_THRESHOLD,
  BUTTERFLY_THRESHOLD,
  type GrowthStage,
  type GrowthState,
  type GrowthChange,
  type GrowthReasonCode,
  type AskQuality,
  type CalibrationReading,
  type CalibrationVerdict,
  type CheckinRecord,
  type LedgerKind,
} from './runtime/growth.js';

// -- the stage capability contract (Phase 3, P3-M12a) ------------------------
// What an agent may DO at the stage it has earned. The butterfly line stopped
// being a MENTION gate (an agent nobody may call never gets the conversations it
// would grow from) and became an ACTION-RANGE gate: keyed on the mechanical
// consequence classification the ledger already uses, never on the model's own
// estimate of whether a request is "at its level".
export {
  stageContract,
  stageRefusalReason,
  stageProgressSummary,
  type StageContract,
  type StageProgress,
} from './runtime/stage-contract.js';

// -- cold start (Phase 1.5, P15-07) ------------------------------------------
// The onboarding interview: four durable questions whose answers become CONFIRMED
// user-tier memory, because the user typed them in answer to a direct question.
// Path B of the strategy's three, chosen for coverage — C needs an org someone
// curated and A needs artifacts, while a genuinely new user has neither.
export {
  BOOTSTRAP_QUESTIONS,
  BOOTSTRAP_DONE_KEY,
  BOOTSTRAP_ANSWER_MAX,
  answersToMemory,
  shouldOfferBootstrap,
  type BootstrapQuestion,
  type BootstrapWriteSet,
  type BootstrapSkipReason,
} from './runtime/bootstrap.js';

// -- naby_delegate (Phase 2.5, M4b) ------------------------------------------
// Subagents on an engine with no native ones: the AI-SDK path IGNORED
// SubagentSpec, so which engine was selected silently changed what the app could
// do. The nested turn runs behind the SAME gate, `toolRefs` only ever narrows, and
// depth is capped.
export {
  makeDelegate,
  delegateSchema,
  canDelegate,
  findSubagent,
  validateDelegateInput,
  DELEGATE_TOOL_NAME,
  MAX_DELEGATION_DEPTH,
  DELEGATE_TASK_MAX,
  // How a subagent's `tools:` list matches real tool names. Exported because the
  // shell's `restrictToolset` filters with the SAME function the Agent SDK engine
  // re-qualifies with — `mcp__cic__find_docs` in a spec file and `cic__find_docs`
  // in naby are one tool, and only one place is allowed to say so.
  parseToolRefs,
  toolRefsAllow,
  resolveToolRefs,
  type ToolAllowList,
  type DelegationSink,
  type DelegationResult,
} from './runtime/delegate.js';

// -- when to delegate (subagent-delegation §4.2) -----------------------------
// One policy string, two call sites: the shell appends it to the dev-claude turn
// system prompt, and `delegateSchema` appends it to the tool description on every
// other engine. Conditional on the roster — and the `implementer` half is
// conditional on the turn permitting changes.
export {
  DELEGATION_POLICY,
  delegationPolicyFor,
  PROGRESS_NARRATION_RULE,
  EXPLORER_SUBAGENT,
  IMPLEMENTER_SUBAGENT,
  type DelegationPolicyOptions,
} from './runtime/delegation-policy.js';

// -- what the shell environment is doing to the engine (§4.4) ----------------
// naby neither reads nor writes the variables that pick a model, but the CLI it
// launches inherits them — so the one honest answer is to SHOW the ones that are
// set. The list is a fact about the bundled CLI build and must be re-checked when
// the SDK moves (§4.5).
export {
  engineEnvironmentNotes,
  type EngineEnvNote,
} from './runtime/engine-env.js';

// -- taking a grown agent with you (Phase 3, P3-M6) --------------------------
// Pure packaging: a stock Claude Code subagent `.md` (learned facts inlined, so
// one file is enough) plus a lossless `.naby.json` sidecar. `proposed`, `session`
// and credential-shaped rows never leave, and every drop is counted for the user.
export {
  buildAgentExport,
  exportBasename,
  memoryDropReason,
  yamlScalar,
  AGENT_EXPORT_FORMAT_VERSION,
  LEARNED_HEADING,
  REDACTED,
  type AgentExportInput,
  type AgentExportReport,
  type AgentExportResult,
  type MemoryDropReason,
} from './runtime/agent-export.js';

// -- bringing an agent in (Phase 3, P3-M7) -----------------------------------
// The other half of the export, and the place its central claim is enforced: a
// file cannot declare trust. An imported ledger lands flagged `imported` (which
// every growth axis ignores) unless the user says the file is their own export.
// Memory always arrives external-tier and proposed, whatever the file says.
export {
  parseAgentSidecar,
  freeAgentName,
  type AgentImportOptions,
  type AgentImportPlan,
  type AgentImportReport,
  type AgentImportResult,
} from './runtime/agent-import.js';

// -- participants in and out (multi-agent-chat MAC-M4, agent-import-adapters) --
// Adapters turn a foreign agent definition (Claude Code `.md`, a naby sidecar
// v1/v2, a character card V2/V3 as JSON or PNG) into a participant PLAN; the
// common pipeline (`finalizePlan`) owns every trust rule. Pure — the shell's
// `participant.import` applies a plan on a second request. The export writes
// the `.md` + sidecar v2 pair, or a zip of several.
export {
  importParticipant,
  detectImportFormat,
  runtimeToolNames,
  finalizePlan,
  freeParticipantName,
  sha256Hex,
  parseFrontmatter,
  parseSubagentArtifact,
  subagentFromFrontmatter,
  claudeColorName,
  parseMesExample,
  buildPng,
  readPngTextChunks,
  stripPngTextChunks,
  loadYamlLite,
  PARTICIPANT_ADAPTERS,
  DETECT_THRESHOLD,
  CLAUDE_AGENT_COLORS,
  CLAUDE_BUILTIN_TOOLS,
  CARD_USER_LABEL,
  EMPTY_IMPORT_ENV,
  IMPORT_IGNORED_KEYS,
  IMPORT_MAX_SYSTEM_PROMPT_BYTES,
  SUBAGENT_CORE_KEYS,
  type FinalizeEnv,
  type FrontmatterParser,
  type ImportDraft,
  type ImportEnv,
  type ImportFormat,
  type ImportInput,
  type ImportLoss,
  type ImportPlan,
  type ImportResult,
  type ParsedSubagent,
  type ParticipantAdapter,
  type PngTextChunk,
} from './runtime/import/index.js';
export {
  buildParticipantExport,
  buildParticipantBundle,
  GUARDRAILS_HEADING,
  PARTICIPANT_EXPORT_FORMAT_VERSION,
  type ParticipantBundle,
  type ParticipantExportReport,
  type ParticipantExportResult,
} from './runtime/participant-export.js';

// -- the check-in itself (Phase 3, P3-M5) ------------------------------------
// What the meter measures: the agent's own proposal, the user's pick, and the
// deterministic rules that keep a padded or repeated question from counting.
// `classifyToolConsequence` is the classifier the gate path shares, so "when a
// check-in was owed" is decided by the action, never by the agent.
export {
  CHECKIN_TOOL_NAME,
  CHECKIN_MIN_OPTIONS,
  CHECKIN_MAX_OPTIONS,
  CHECKIN_QUESTION_MAX,
  CONSEQUENTIAL_RUNTIME_TOOLS,
  OBSERVATION_RUNTIME_TOOLS,
  DEGENERATE_SIMILARITY,
  classifyToolConsequence,
  isConsequentialTool,
  isReversibleAction,
  validateCheckinInput,
  normalizeCheckinQuestion,
  questionSimilarity,
  degenerateReason,
  scoreCheckin,
  shouldRecord,
  type CheckinQuestion,
  type CheckinAnswer,
  type DegenerateCode,
  type ToolConsequence,
  type ToolConsequenceSignals,
} from './runtime/checkin.js';

// -- session reflection (Phase 3, P3-M8a) ------------------------------------
// The pure half of the pass that finally WRITES `correctedAfter`: which idle
// session is worth looking back at, which autonomous actions to put to a judge,
// and the validator that throws away any verdict whose evidence the user did not
// actually type. The model can lower the agent's score, never invent a reason to.
//
// M8b adds the second task the same call performs: memory PROPOSALS, held to the
// same standard (a quote the user really typed, then the very guards
// `naby_remember` applies), and the corroboration threshold the opt-in
// consolidation step measures against.
export {
  REFLECTION_IDLE_MS,
  REFLECTION_SWEEP_CAP,
  REFLECTION_MESSAGE_CAP,
  REFLECTION_LATER_MESSAGE_CAP,
  REFLECTION_MESSAGE_CHARS,
  REFLECTION_CASE_CAP,
  REFLECTION_USER_MESSAGE_CAP,
  REFLECTION_MEMORY_CAP,
  REFLECTION_MEMORY_SCOPES,
  REFLECTION_MIN_USER_MESSAGES,
  REFLECTION_STYLE_CAP,
  REFLECTION_EXISTING_CAP,
  STYLE_KEY_PREFIX,
  STYLE_GLOBAL_TARGET,
  styleMemoryKey,
  isStyleMemoryKey,
  isGlobalStyleMemoryKey,
  readVolatility,
  CORROBORATION_THRESHOLD,
  isSessionDueForReflection,
  buildReflectionCases,
  collectReflectionUserMessages,
  countUserMessagesSince,
  shouldExtractMemoryOnly,
  validateReflectionVerdicts,
  validateMemoryCandidates,
  validateStyleCandidates,
  validatePairRelations,
  pairKey,
  shouldAutoConfirmMemory,
  normalizeReflectionAnswer,
  buildReflectionPrompt,
  parseReflectionVerdicts,
  parseReflectionAnswer,
  type ReflectionCase,
  type ReflectionVerdict,
  type ReflectionJudge,
  type ReflectionPrompt,
  type ReflectionValidation,
  type ReflectionSessionRef,
  type ReflectionLedgerRow,
  type ReflectionCaseInput,
  type ReflectionAnswer,
  type ReflectionMemoryCandidate,
  type ReflectionSessionContext,
  type ReflectionUserMessage,
  type ReflectionStyleCandidate,
  type ReflectionPairRelation,
  type PairRelationLookup,
  type ValidatedMemoryCandidate,
  type MemoryCandidateValidation,
  type AutoConfirmCandidate,
} from './runtime/reflection.js';

// -- memory consolidation (Phase 3, P3-M13a) ---------------------------------
// The four-operation update and its supersession reservation
// (specs/phase-3-conversational-learning-hardening.md §3.1). Matching is code,
// the model only LABELS the pair, and the winner of a contradiction is decided
// by timestamp here — the separation the research measures at 24-40 points.
export {
  applyConsolidation,
  matchCandidates,
  maySupersede,
  memoryHandle,
  readPairVerdict,
  MATCH_CANDIDATE_CAP,
  MATCH_MIN_SCORE,
  PAIR_VERDICTS,
  type ConsolidationCandidate,
  type ConsolidationOp,
  type MemoryMatch,
  type PairVerdict,
  // memory-auto-apply §2a/§4: the review prompt, its parser, and the two
  // answer → operation tables.
  buildMemoryReviewPrompt,
  decideReviewOutcome,
  decideTidyOperation,
  buildMemorySummaryPrompt,
  parseMemorySummaryAnswer,
  MEMORY_SUMMARY_BATCH_CAP,
  MEMORY_SUMMARY_MIN_CHARS,
  MEMORY_SUMMARY_MIN_LINE_BREAKS,
  parseMemoryReviewAnswer,
  selectReviewContext,
  REVIEW_LIST_FULL_CAP,
  REVIEW_LIST_LEXICAL,
  REVIEW_LIST_RECENT,
  TIDY_BATCH_CAP,
  type MemoryReviewPrompt,
  type MemoryReviewSubject,
  type MemoryReviewVerdict,
  type ReviewOutcome,
  type ReviewRelation,
  type TidyOperation,
} from './runtime/memory-consolidation.js';

// -- style fingerprint (Phase 3, P3-M13c) ------------------------------------
// The DETERMINISTIC half of §3.3: counts over the user's own messages, one
// settings key, one injected English line. No model anywhere in it, and the
// caller applies the same `canCaptureMemory` gate the LLM half obeys.
export {
  classifyEnding,
  computeStyleFingerprint,
  mergeStyleFingerprint,
  parseStyleFingerprint,
  renderStyleFingerprintLine,
  serializeStyleFingerprint,
  splitSentences,
  STYLE_FINGERPRINT_KEY,
  STYLE_FINGERPRINT_MIN_SAMPLES,
  STYLE_NOTABLE,
  STYLE_SAMPLE_CAP,
  type StyleEndings,
  type StyleFingerprint,
} from './runtime/style-fingerprint.js';

// -- the user's standing instructions (specs/user-instructions.md) -----------
// One free-text block from Settings, injected on every turn in every project.
export {
  readUserInstructions,
  userInstructionsBlock,
  userInstructionsReminder,
  delegatedInstructionsBlock,
  withDelegatedInstructions,
  USER_INSTRUCTIONS_FULL_EVERY,
  USER_INSTRUCTIONS_HEADING,
  USER_INSTRUCTIONS_KEY,
  USER_INSTRUCTIONS_MAX_CHARS,
  writeUserInstructions,
  type WriteUserInstructionsResult,
} from './runtime/user-instructions.js';

// -- the naby layer (Phase 3, P3-M14a) ---------------------------------------
// The PURE half of specs/naby-voice-layer.md: what counts as a deviation, when a
// rewrite is worth a model call, what the call says, and — the part that makes
// the whole thing safe — whether the result may be shown at all. The shell owns
// the model call, the marker preservation, the per-turn cap and the log (§8).
export {
  buildVoicePrompt,
  detectVoiceDeviation,
  extractInvariants,
  hasLanguageDirective,
  renderVoiceLanguageLine,
  shouldRestyle,
  stripNonProse,
  verifyVoiceRewrite,
  voiceRewriteMode,
  voiceUserLanguage,
  voiceLanguageOfApp,
  VOICE_LANGUAGE_NAME,
  VOICE_ENDING_DOMINANCE,
  VOICE_KOREAN_PRESENCE,
  VOICE_LENGTH_FACTOR,
  VOICE_MAX_RATIO,
  VOICE_MIN_LANGUAGE_SAMPLE,
  VOICE_MIN_PROSE_CHARS,
  VOICE_MIN_RATIO,
  VOICE_TIMEOUT_MS,
  VOICE_TRANSLATION_MAX_RATIO,
  VOICE_TRANSLATION_MIN_RATIO,
  VOICE_TURN_REWRITE_CAP,
  type VoiceDeviation,
  type VoiceInvariants,
  type VoiceLanguage,
  type VoiceAppLanguage,
  type VoiceRewriteMode,
  type VoiceVerifyOptions,
} from './runtime/voice.js';

// The PURE half of specs/speech-input.md §5: the correction prompt, its parse,
// the verdict on whether a correction may replace what was dictated, and the
// glossary. The shell owns the Haiku call (lib/speechCorrection.ts).
export {
  buildSpeechCorrectionPrompt,
  correctionStatus,
  mergeGlossary,
  parseGlossary,
  parseSpeechCorrection,
  verifySpeechCorrection,
  SPEECH_CONTEXT_CHARS,
  SPEECH_CONTEXT_TURNS,
  SPEECH_CORRECTION_MODEL,
  SPEECH_CORRECTION_SDK_MODEL,
  SPEECH_CORRECTION_TIMEOUT_MS,
  type GlossaryEntry,
  type RecentTurn,
  type SpeechCorrectionStatus,
  type SpeechVerdict,
} from './runtime/speech-correction.js';

// Voice input from a browser (specs/speech-input.md §3.6): the Electron main
// process installs the host; the shell's `/ws/speech` reads it.
export {
  getSpeechHost,
  int16ToFloat32,
  type SpeechHost,
  type SpeechHostEvent,
  type SpeechHostStatus,
} from './speech/host.js';

// -- memory work queue (specs/memory-worker.md) ------------------------------
// The pure rules of the memory process's queue: coalescing by kind, one job at
// a time, the rate-limit backoff, the re-seed from the backlog, and when the
// supervisor restarts the process or gives up on it. The shell owns the process,
// the executors and the model calls.
export {
  countMemoryJobs,
  decideMemoryWorkerRestart,
  deferMemoryJob,
  enqueueMemoryJob,
  isMemoryRateLimitError,
  memoryBackoffMs,
  memoryCallDay,
  memoryJobCallsModel,
  memoryJobNeedsTurnModel,
  memoryJobPriority,
  memoryWorkState,
  memoryWorkerRestartDelayMs,
  nextMemoryWakeAt,
  pickNextMemoryJob,
  reseedMemoryJobs,
  MEMORY_BACKOFF_BASE_MS,
  MEMORY_BACKOFF_MAX_MS,
  MEMORY_WORKER_CRASH_LIMIT,
  MEMORY_WORKER_CRASH_WINDOW_MS,
  type KnownMemoryJobKind,
  type MemoryBacklog,
  type MemoryFailureReason,
  type MemoryJob,
  type MemoryJobKind,
  type MemoryJobModel,
  type MemoryQueue,
  type MemoryWorkState,
  type MemoryWorkStatus,
  type PickOptions,
} from './runtime/memory-work.js';

// -- memory tiers (specs/memory-tiers.md) ------------------------------------
// Short, long and anchored memory: the pure promotion / retention / budget rules
// and the thin executors the memory worker's tier jobs and the API's pin,
// unpin and restore actions call.
export {
  addToArchiveLog,
  anchorMemory,
  anchoredBudgetFits,
  archiveDaysLeft,
  decideRetention,
  decideTierPromotion,
  distinctDays,
  initialMemoryTier,
  isAlwaysShortTerm,
  isStatedProvenance,
  localDayKey,
  longTermRetentionMs,
  markTierGraceNoticeShown,
  meetsAutoAnchorRule,
  meetsLongTermRule,
  memoryTierClock,
  migratedMemoryTier,
  readArchiveLog,
  readTierGraceUntil,
  requestMemoryPin,
  runTierPromotion,
  runTierRetention,
  selectAnchoredForInjection,
  settlePinRequest,
  shouldPurgeMemory,
  shouldRaiseStrength,
  shouldShowTierGraceNotice,
  startOfLocalDay,
  statedSessionCount,
  unanchorMemory,
  ANCHOR_MIN_STATED_SESSIONS,
  ANCHORED_MAX_ROWS,
  ANCHORED_TOKEN_BUDGET,
  ARCHIVE_RESTORE_WINDOW_MS,
  LONG_TERM_BASE_RETENTION_MS,
  LONG_TERM_MAX_RETENTION_MS,
  MEMORY_TIERS_ARCHIVE_LOG_KEY,
  MEMORY_TIERS_MIGRATED_AT_KEY,
  MEMORY_TIERS_NOTICE_SHOWN_KEY,
  PROMOTE_LONG_MIN_DISTINCT_DAYS,
  SESSION_MEMORY_RETENTION_MS,
  SHORT_TERM_RETENTION_MS,
  SUPERSEDED_RETENTION_MS,
  TIER_MIGRATION_GRACE_MS,
  TRANSIENT_MEMORY_RETENTION_MS,
  type AnchorResult,
  type ArchiveLogEntry,
  type ArchiveReason,
  type RetentionContext,
  type TierPromotion,
  type TierPromotionResult,
  type TierRetentionResult,
  type TierStore,
} from './runtime/memory-tiers.js';
// memory-pages (specs/memory-pages.md): subject pages, briefs, revisions.
export { MEMORY_PAGE_NOTE_MAX } from './runtime/store/store.js';
export {
  MEMORY_CATEGORIES,
  MEMORY_PAGES_MIGRATED_KEY,
  MEMORY_BRIEF_TOKENS,
  MEMORY_BRIEF_TOKENS_KEY,
  MEMORY_BRIEF_TOKENS_MIN,
  MEMORY_BRIEF_TOKENS_MAX,
  readBriefCap,
  USER_SCOPE_KEY,
  categoryOf,
  isStyleMemory,
  fileableFact,
  liveFact,
  looksLikePersonalIdentifier,
  briefCandidate,
  briefLineText,
  computeBrief,
  readBrief,
  slugify,
  freeSlug,
  ensureFixedPage,
  ensureProjectPage,
  ensureOrgPage,
  migrationHome,
  migrateMemoryToPages,
  isMergedAsidePage,
  renameLegacyMePage,
  mergedAsideTarget,
  mergedAsideSources,
  fileIntoDefaultPage,
  moveFactsToPage,
  addUserFact,
  memoryTree,
  orderPageFacts,
  memoryPageView,
  autoFileNewFact,
  type MemoryCategory,
  type BriefKind,
  type Brief,
  type BriefLine,
  type MigrationResult,
  type MoveResult,
  type AddFactResult,
  type TreePage,
  type MemoryTree,
  type PageView,
} from './runtime/memory-pages.js';
export {
  MEMORY_FILING_ENABLED_KEY,
  MEMORY_JOURNAL_ENABLED_KEY,
  MEMORY_JOURNAL_RETENTION_KEY,
  MEMORY_TAXONOMY_KEY,
  MEMORY_TAXONOMY_MAX,
  MEMORY_FILING_CURSOR_KEY,
  DEFAULT_TAXONOMY,
  memoryJournalCursorKey,
  readFilingEnabled,
  readJournalEnabled,
  readJournalRetentionDays,
  readTaxonomy,
  isDefaultPage,
  filingCandidates,
  filingTargets,
  filingPrompt,
  parseFiling,
  applyFiling,
  journalCandidates,
  journalTranscript,
  journalPrompt,
  parseJournal,
  localDay,
  pruneJournal,
  type FilingCandidate,
  type FilingOp,
  type JournalCandidate,
  type ParsedJournalEntry,
} from './runtime/memory-filing.js';
export {
  exportMemoryMarkdown,
  renderPageFile,
  parsePageFile,
  parseFrontmatter as parseMemoryFrontmatter,
  planMarkdownImport,
  applyMarkdownImport,
  type MarkdownFile,
  type MarkdownChange,
  type MarkdownSkip,
  type MarkdownPlan,
  type MarkdownApplyResult,
} from './runtime/memory-markdown.js';
export {
  EMBEDDING_MODELS,
  DEFAULT_EMBEDDING_MODEL,
  embeddingModel,
  modelBytes,
  MEMORY_EMBEDDINGS_ENABLED_KEY,
  MEMORY_EMBEDDINGS_MODEL_KEY,
  readEmbeddingsEnabled,
  contentHash,
  embeddingTargets,
  embeddingWork,
  cosine,
  normalize,
  scoreEmbeddings,
  topScores,
  selfCheckProblem,
  embeddingRetryDelayMs,
  type EmbeddingModel,
  type EmbeddingModelFile,
  type EmbeddingTarget,
  type EmbeddingState,
  type EmbeddingStatus,
} from './runtime/memory-embeddings.js';
export { fuseRelevance, SEMANTIC_FUSION_TOP, RRF_K } from './runtime/memory-inject.js';
export {
  parseAsidePage,
  splitAsideEpisodic,
  mapAsidePath,
  matchAsideProject,
  planAsideImport,
  applyAsideImport,
  asidePlanCategory,
  importedLines,
  applyAsideFacts,
  mergeAsidePages,
  splitAsideLine,
  normalizeMemoryText,
  ASIDE_DEFAULT_OFF,
  type AsideFile,
  type AsidePlan,
  type AsidePlanItem,
  type AsideApplyResult,
  type ProjectRef,
} from './runtime/aside-memory.js';
export {
  composeSystemWithAnyMemory,
  isPagedMemory,
  retrievePagedInjection,
  renderPagedMemory,
  pagesInjectionApplies,
  type PagedMemory,
} from './runtime/memory-pages-inject.js';
export {
  buildMemoryReadTools,
  searchMemory,
  MEMORY_READ_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_JOURNAL_TOOL_NAME,
  type MemoryReader,
} from './runtime/memory-tools.js';
export {
  factSnapshot,
  pageSnapshot,
  revisionRevertible,
  laterChanges,
  revertMemoryRevision,
  revisionsFor,
  labelMemoryWrites,
  memoryJobActor,
  onMemoryFactCreated,
  type RevertResult,
} from './runtime/memory-revisions.js';

// PROCESS PRINCIPLES (specs/process-factory-principles.md §5-§7): user-approved
// guards, completion criteria and the independent check's pure parts.
export {
  GUARDS_SETTING_KEY,
  ADD_GUARD_TOOL_NAME,
  REMOVE_GUARD_TOOL_NAME,
  LIST_GUARDS_TOOL_NAME,
  GUARD_REFUSAL_PREFIX,
  buildGuardTools,
  readGuards,
  type Guard,
} from './runtime/guards.js';
export {
  SET_CRITERIA_TOOL_NAME,
  VERIFY_TOOL_NAME,
  CHECK_MODEL_SETTING,
  buildCriteriaTool,
  readCriteria,
  verifySchema,
  readCheckMinFiles,
  shouldAutoCheck,
  checkerRefusal,
  buildCheckerPrompt,
  parseCheckResult,
  renderCheckReport,
  type CheckResult,
  type StoredCriteria,
} from './runtime/independent-check.js';

// MCP servers connected when needed and kept between turns (mcp-pool.ts).
export {
  loadMcpToolsetPooled,
  closeMcpPool,
  mcpPoolKey,
  resetMcpPoolForTests,
  MCP_POOL_IDLE_MS,
  type McpConnectFn,
} from './runtime/mcp-pool.js';

// The todo list (specs/teams-graph.md §5.3).
export {
  buildTodoTools,
  parseTodoSource,
  todoLine,
  TODO_ADD_TOOL_NAME,
  TODO_LIST_TOOL_NAME,
  TODO_UPDATE_TOOL_NAME,
  type TodoToolOptions,
} from './runtime/todo-tools.js';
export { normalizeTodoDue, compareTodos, TODO_TITLE_MAX } from './runtime/store/store.js';
export type { Todo, TodoInput, TodoPatch, TodoListOptions, TodoStatus, TodoSourceKind, TodoActor, TodoEvent, TodoEventKind } from './runtime/store/store.js';
export type { ScheduledTaskRow, ScheduledTaskInput } from './runtime/store/store.js';
export { TEAMS_SEND_TOOL_NAME, SCHEDULE_ASK_TOOL_NAMES } from './runtime/policy.js';
export { subagentUnitRefusal, SUBAGENT_UNIT_MAX_CALLS, SUBAGENT_UNIT_MAX_MS, type SubagentBudgetState } from './runtime/subagent-budget.js';

// Device sync (plan-naby 2.1, skill-hub-sync): the provider-independent core —
// crypto, item codec, project common ids, merge rules, the v1 API client, the
// runner, and the in-memory fake of the contract for development and tests.
export * as sync from './runtime/sync/index.js';
