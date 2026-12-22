// src/runtime/engine-env.ts
//
// WHAT THE SHELL ENVIRONMENT IS DOING TO THE ENGINE — the diagnostic list
// (specs/subagent-delegation.md §4.4).
//
// THE PROBLEM IT ANSWERS. naby does not read or write the variables that pick a
// model (§2 principle 1): it writes the model it wants into the subagent
// definition and lets the backend resolve. But the backend is a CLI child
// process, and when no account is selected it INHERITS naby's own environment
// (`buildQueryOptions`) — so a `CLAUDE_CODE_SUBAGENT_MODEL=opus` left in a shell
// profile silently changes what every delegation costs, and
// `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` overrides the definition outright. Not
// reading those variables is the right policy; leaving the user unable to SEE
// them is not. This turns them into something Settings can show.
//
// WHERE THE LIST COMES FROM, AND WHY IT EXPIRES. These names were taken from the
// STRINGS IN THE BUNDLED CLI BINARY — @anthropic-ai/claude-agent-sdk 0.3.259,
// whose manifest.json reports CLI **2.1.259** (build 2026-09-02) — and
// re-checked against SDK 0.3.283 / CLI **2.1.283** (build 2026-09-25) on
// 2026-09-28: every name below is still present. The model-related names the
// newer binary adds are `CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS` and
// `CLAUDE_CODE_MODEL_CAPABILITIES`; neither picks a turn's model, so neither is
// listed. (`spike:subagent-model` was NOT re-run against a real sign-in for that
// bump.) Re-checked against SDK 0.3.319 / CLI **2.1.319** (build 2026-11-05) on
// 2026-11-09 (and against SDK 0.3.322 / CLI 2.1.322 on 2026-11-10): every name is
// still present and `ANTHROPIC_DEFAULT_MODEL` is now listed (`spike:subagent-model` was not re-run for this bump either).
// Re-checked against SDK 0.3.337 / CLI **2.1.337** on 2026-12-10: every name below
// is still present. Among the names new since 0.3.322, the model-related ones are
// `CLAUDE_CODE_SUBAGENT_NO_SMALL_MODELS`, `CLAUDE_CODE_MODEL_NOBODY_CHOSE`,
// `CLAUDE_CODE_THINKING_RESUMPTION`, `CLAUDE_CODE_FIRST_CALL_THINKING_TITLES` and
// `CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS`.
// Re-checked against SDK 0.3.346 / CLI **2.1.346** on 2026-12-15: every name below
// is still present (grepped with `grep -a`; `strings` refuses this binary's Mach-O
// layout, and the binary packs many names into run-on strings, so a whole-binary
// name diff overstates what is gone). No new model ids; the live probe resolves
// `default` to Opus 5.5 (it was Fable 5.2 under 0.3.322), which naby does not rely
// on — `pickCatalogValue` picks opus/fable rows by value.
// Re-checked against SDK 0.3.355 / CLI **2.1.355** on 2026-12-22: every name below
// is still present. New model ids `claude-opus-5-6` and `claude-sonnet-5-6`; the
// live probe resolves default/opus → Opus 5.6, sonnet → Sonnet 5.6, fable → Fable
// 5.2, haiku → Haiku 5.5, and still lists `claude-opus-5-5` / `claude-sonnet-5-5`
// as concrete rows. Model-related names new since 0.3.346 (read as names only,
// their behaviour not read, so NOT listed): `CLAUDE_CODE_SWITCH_MODELS`,
// `CLAUDE_CODE_WEB_SEARCH_MODEL`, `CLAUDE_CODE_HOST_HOLDS_MODEL`,
// `CLAUDE_CODE_RUNNER_MODEL_BETAS`, `CLAUDE_CODE_TIMED_MODEL_HASHES`,
// `CLAUDE_CODE_CCR_EARLY_MODEL_CATALOG`, `CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL`.
// `CLAUDE_CODE_SUBAGENT_NO_SMALL_MODELS` was read out of the 2.1.337 code: it is
// live only when the CLI is ALSO launched diskless (a host-run session) or with
// `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` set. Then every subagent that would run on
// Sonnet or Haiku runs on a larger model (Opus first, else the inherited one), the
// Agent tool stops offering `sonnet`/`haiku`, a subagent with no larger model
// available is refused ("no model larger than Sonnet is available"), and a `model`
// in CLAUDE_CODE_EXTRA_BODY is dropped. naby launches the CLI on disk and never
// sets the host variable, so the switch alone does nothing here, and it is NOT
// listed (a row states what a variable does to THIS app's turns). If a user
// exports both, naby's haiku delegations would run on Opus — the case to add a
// row for. `spike:subagent-model` was not
// re-run: its sign-in precheck reads ~/.claude/.credentials.json and this
// machine keeps the sign-in in the keychain (the `supportedModels()` probe, which
// uses the real sign-in, ran: opus → Opus 5.5, fable → Fable 5.2, sonnet →
// Sonnet 5.5, haiku → Haiku 5.5). They are therefore a fact about one build, not a documented contract: the CLI has
// already changed how it resolves a subagent model once (the environment variable
// came FIRST before 2.1.251), and it can add or drop a variable in any release.
// SO, ON EVERY SDK BUMP: re-extract the strings from the new binary, reconcile
// them with this table, and re-run `npm run spike:subagent-model` against a real
// sign-in (§4.5, steps 2 and 3). A stale list here is worse than a short one — it
// reports a variable that no longer does anything as if it did.
//
// SETTINGS FILES ARE NOT IN SCOPE. naby runs the SDK with `settingSources: []`,
// so an `env` block in `~/.claude/settings.json` never reaches the child
// (harness-standalone §2.3). What this function reads is the PROCESS environment
// and nothing else — which is exactly what does reach it.
//
// PURE, AND IT NEVER RETURNS A SECRET. The two credential variables are reported
// as present and nothing more: this list is rendered in the UI, and a token
// printed on a settings screen is a token in every screenshot of it.

/** One environment variable that is set, and what it does to a turn. */
export type EngineEnvNote = {
  /** The variable name, exactly as it is spelled in the environment. */
  name: string;
  /** What to SHOW. The value for the ones that name a model or a level; the
   *  literal `'set'` for the two that are credentials. */
  value: string;
  /** One sentence, in plain English, about what having it changes. */
  effect: string;
};

/** The table, in the order §3 of the spec lists it: the two that decide a
 *  SUBAGENT's model first (they are the reason this list exists), then the ones
 *  that decide the main model, then effort and thinking, then the two
 *  credentials, then the two that move the whole run to another cloud. */
const ENTRIES: readonly { name: string; effect: string; secret?: true }[] = [
  {
    name: 'CLAUDE_CODE_SUBAGENT_MODEL',
    effect: 'Sets the default model for subagents, so a subagent that names none runs on this.',
  },
  {
    name: 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE',
    effect: 'Forces every subagent onto the default subagent model, overriding the model naby wrote.',
  },
  { name: 'ANTHROPIC_MODEL', effect: 'Overrides the model the main conversation runs on.' },
  { name: 'ANTHROPIC_DEFAULT_MODEL', effect: 'Sets the model used when a conversation names none.' },
  {
    name: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
    effect: 'Remaps the "fable" alias to this model id.',
  },
  {
    name: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    effect: 'Remaps the "haiku" alias to this model id — which is the alias the explorer subagent asks for.',
  },
  {
    name: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    effect: 'Remaps the "opus" alias to this model id.',
  },
  {
    name: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    effect: 'Remaps the "sonnet" alias to this model id — which is the alias the implementer subagent asks for.',
  },
  {
    name: 'CLAUDE_CODE_EFFORT_LEVEL',
    effect: 'Sets how much effort the model spends per answer, which changes both latency and cost.',
  },
  {
    name: 'MAX_THINKING_TOKENS',
    effect: 'Caps how many tokens the model may spend on reasoning before it answers.',
  },
  {
    name: 'CLAUDE_CODE_OAUTH_TOKEN',
    effect: 'Signs the engine in with this token instead of the account picked in naby.',
    secret: true,
  },
  {
    name: 'ANTHROPIC_API_KEY',
    effect: 'May bill to an API key instead of the subscription sign-in.',
    secret: true,
  },
  {
    name: 'CLAUDE_CODE_USE_BEDROCK',
    effect: 'Routes the run through Amazon Bedrock instead of the Anthropic API.',
  },
  {
    name: 'CLAUDE_CODE_USE_VERTEX',
    effect: 'Routes the run through Google Vertex AI instead of the Anthropic API.',
  },
];

/**
 * The notes for the variables that are ACTUALLY SET in this environment.
 *
 * Only set, non-blank variables are returned, and the caller draws nothing when
 * the list is empty: a settings screen that lists thirteen variables as "not set"
 * teaches the reader to ignore the section, and the one case that matters is a
 * single unexpected line in an otherwise empty list.
 *
 * Takes the environment as an argument (defaulting to `process.env`) so a spike
 * can state the environment it is asserting about, the way the rest of this
 * codebase's environment readers do (`claudeCredentialsPath`, `checkClaudeLogin`).
 */
export function engineEnvironmentNotes(env: NodeJS.ProcessEnv = process.env): EngineEnvNote[] {
  const out: EngineEnvNote[] = [];
  for (const entry of ENTRIES) {
    const raw = env[entry.name];
    // Blank counts as absent — an exported-but-empty variable is what a shell
    // leaves behind after `unset` in some setups, and it changes nothing.
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    out.push({
      name: entry.name,
      // A credential is reported as PRESENT and never quoted: see the header.
      value: entry.secret ? 'set' : raw.trim(),
      effect: entry.effect,
    });
  }
  return out;
}
