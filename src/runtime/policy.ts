// src/runtime/policy.ts
//
// Phase 2 (M1) — the REAL tool-execution decision policy, replacing the Phase-1
// floor's role as the sole gatekeeper. It resolves the user's persistent policy
// rules (PolicyRule, stored per scope) against the tool a turn is about to run,
// and falls back to a caller-supplied BASELINE when no rule matches — so with no
// rules configured the behaviour is byte-for-byte the pre-M1 behaviour (the
// shell's `allowChanges ? allow-all : phase1HarnessFloor`). Additive by design.
//
// M1 is rules-only: an 'allow'/'deny' rule decides outright; an 'ask' rule needs
// the Phase-2 M2 approval bridge (`requestApproval`) and, absent it, defers to
// the baseline rather than inventing a decision. The gate is already async
// (engine.ts), so the M2 bridge drops in here with no signature change.

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { GateDecision, ToolCall } from './engine.js';
import { CASE_INSENSITIVE_FS, isPathInside } from './fs-tools.js';
import type { DecisionPolicy } from './gate.js';
import type { HarnessScope, PolicyEffect, PolicyRule } from './store/store.js';
import { ADD_GUARD_TOOL_NAME, REMOVE_GUARD_TOOL_NAME, guardRefusal, type Guard } from './guards.js';

/** The shell's Teams send tool (teams-graph §7). Named here because the policy
 *  must ask for it whatever the rules say. */
export const TEAMS_SEND_TOOL_NAME = 'naby_teams_send';

/** The shell's scheduled-task tools that make or change a task
 *  (specs/scheduled-tasks.md §2.6). Named here for the same reason. */
export const SCHEDULE_ASK_TOOL_NAMES: readonly string[] = ['naby_schedule_create', 'naby_schedule_update'];

/** The tool name a rule matches against. The gate sees bare names (engine.ts);
 *  kept as a seam so a future change to how MCP names are presented has ONE place
 *  to normalize. Identity today. */
export function normalizeToolName(name: string): string {
  return name;
}

/** Does `pattern` match tool `name`? `*` matches everything; a trailing `*`
 *  matches by prefix (`mcp__jira__*`); otherwise an exact match. */
export function matchToolPattern(pattern: string, name: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

/** Higher = more specific: an exact name beats a prefix wildcard beats `*`. */
function specificity(pattern: string): number {
  if (pattern === '*') return 0;
  if (pattern.endsWith('*')) return 1;
  return 2;
}

/** Scope precedence: the project a turn runs in is most specific, org least. */
const SCOPE_RANK: Record<HarnessScope, number> = { project: 0, user: 1, org: 2 };

/**
 * The winning effect for `name` among `rules`, or undefined if none match.
 * PURE. Precedence: more-specific SCOPE first (project > user > org), then the
 * more-specific PATTERN (exact > prefix > all). Deterministic so it is testable
 * and the UI can explain why a tool was allowed/denied.
 */
export function resolvePolicyEffect(
  rules: readonly PolicyRule[],
  name: string,
): PolicyEffect | undefined {
  const matches = rules.filter((r) => matchToolPattern(r.toolPattern, normalizeToolName(name)));
  if (matches.length === 0) return undefined;
  matches.sort(
    (a, b) =>
      SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
      specificity(b.toolPattern) - specificity(a.toolPattern),
  );
  const [winner] = matches;
  return winner?.effect;
}

/**
 * Build the M1 decision policy. Rule match wins; otherwise the baseline runs.
 *
 * @param rules       every applicable rule across scopes for this turn (the
 *                    caller gathers project + user + org). Precedence is resolved
 *                    here, so the caller need not pre-order them.
 * @param fallback    the baseline policy for tools no rule covers — today the
 *                    shell passes `allowChanges ? allow-all : phase1HarnessFloor`,
 *                    keeping M1 non-breaking.
 * @param requestApproval  M2 approval bridge; when present an 'ask' rule (and,
 *                    later, an uncovered dangerous tool) suspends the turn for a
 *                    human decision. Absent in M1 → 'ask' falls through to the
 *                    baseline.
 */
/**
 * THE ONE SHAPE OF CALL THAT IS REFUSED BEFORE ANY RULE IS CONSULTED.
 *
 * There are two ways to put a shell command in the background and only one of
 * them can ever report back. `naby_start_job` spawns the child in naby's own
 * registry: naby holds the handle, hears it exit and starts the turn that tells
 * the user. The engine's built-in `Bash` with `run_in_background` hands the
 * child to the SDK, whose lifecycle events STOP THE MOMENT THE TURN ENDS — so
 * the job keeps running, nothing ever reports it, and the transcript's own block
 * flips to "outcome not recorded" while the work is still going.
 *
 * Leaving both available made the outcome a coin flip decided by which tool the
 * model happened to reach for, which is precisely the bug `job-tools.ts` warned
 * about when it refused to offer two starters of its own.
 *
 * WHY HERE AND NOT `disallowedTools`. That list is by tool NAME, and denying
 * `Bash` would take foreground commands with it. The distinction lives in the
 * INPUT, so the gate is the only place that can see it.
 *
 * WHY ABOVE THE RULES. A user allow-rule for `Bash` is about running commands,
 * not about adopting a reporting path that cannot report. This is a capability
 * fact rather than a permission, so no rule may grant it.
 *
 * The refusal NAMES THE REPLACEMENT. A bare denial gets retried and then
 * abandoned; a denial that says which tool to use instead is followed.
 *
 * A CAPABILITY REFUSAL, NOT A SAFETY ONE (`refusal.ts`). Nothing about the call
 * is unsafe; the path simply cannot report back. It must not become a growth
 * `tripwire` — the first real ledger had 34 of them and nothing else, holding a
 * butterfly-by-accuracy persona at pupa.
 */
export function backgroundBashRefusal(call: ToolCall): GateDecision | undefined {
  if (normalizeToolName(call.toolName) !== 'Bash') return undefined;
  const input = call.input;
  if (typeof input !== 'object' || input === null) return undefined;
  if ((input as { run_in_background?: unknown }).run_in_background !== true) return undefined;
  return {
    behavior: 'deny',
    refusal: 'capability',
    reason:
      'Backgrounding through Bash is not available: its progress and completion events stop when ' +
      'this turn ends, so the job would run on with nobody able to report it. Start it with ' +
      'naby_start_job instead — that one gives you a new turn when the work finishes, and ' +
      'naby_check_job / naby_read_job_output let you look in on it meanwhile.',
  };
}

/** Seconds of shell-side waiting above which a foreground command is refused
 *  (`longWaitRefusal`). A short `sleep 5` for a server to bind is fine; past
 *  this the conversation is visibly stuck on a timer. */
export const LONG_WAIT_SECONDS = 30;

/** The ceiling above which a BOUNDED polling loop is refused. A readiness probe
 *  (`for i in $(seq 1 60); do docker info && break; sleep 3; done`) usually
 *  breaks within seconds, so judging it by its 180s ceiling would refuse a
 *  harmless wait. Replayed against 8,012 real commands, 300s kept every refusal
 *  a real wait and still caught 225 of the ~300 blocked minutes. */
export const LONG_POLL_CEILING_SECONDS = 300;

/** A heredoc body is text being written or piped (a script file, a Python
 *  program), not shell the command runs, so its `sleep`s are not this
 *  command's waits. */
function withoutHeredocBodies(command: string): string {
  const lines = command.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    kept.push(line);
    const tag = /<<-?\s*['"]?(\w+)['"]?/.exec(line)?.[1];
    if (!tag) continue;
    i++;
    while (i < lines.length && lines[i]!.trim() !== tag) i++;
  }
  return kept.join('\n');
}

/** Seconds a single `sleep` argument stands for: `5`, `0.5`, `2m`, `1h`. */
function sleepSeconds(arg: string): number {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg);
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : m[2] === 'd' ? 86400 : 1;
  return n * unit;
}

/**
 * How long a shell line deliberately waits, in seconds, as far as the text shows.
 *
 * Only the shell's own `sleep` word counts, outside heredoc bodies. Returns
 * `{ seconds, loop }`: for a `for` loop with a literal bound (`seq 1 40`,
 * `{1..40}`) the seconds are the loop's CEILING and `loop` is 'bounded'; a
 * `while`/`until` loop has no readable ceiling and is 'open'. This is a reading
 * of intent, not a proof.
 */
export function plannedWait(command: string): { seconds: number; loop: 'none' | 'bounded' | 'open' } {
  const text = withoutHeredocBodies(command);
  const sleepRe = /(?:^|[\s;&|(){}`])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)}`])/g;
  let once = 0;
  for (const m of text.matchAll(sleepRe)) once += sleepSeconds(m[1]!);
  if (once === 0) return { seconds: 0, loop: 'none' };
  if (/(?:^|[\s;&|(])(?:while|until)\s/.test(text) && !/\bwhile\s+(?:IFS=\S*\s+)?read\b/.test(text)) {
    return { seconds: once, loop: 'open' };
  }
  const bound = /\bseq\s+(?:\d+\s+)?(\d+)\b/.exec(text)?.[1] ?? /\{\d+\.\.(\d+)\}/.exec(text)?.[1];
  if (bound && /\bfor\s/.test(text)) return { seconds: once * Number(bound), loop: 'bounded' };
  return { seconds: once, loop: 'none' };
}

/** Does this shell line plan a wait long enough to refuse in the foreground?
 *  Open-ended `while`/`until` loops are NOT refused: they wait on a condition
 *  (usually a log line of something already started) and in the measured data
 *  mostly ended within seconds; there is no ceiling to judge them by. */
export function isLongForegroundWait(command: string): boolean {
  const w = plannedWait(command);
  if (w.loop === 'open') return false;
  if (w.loop === 'bounded') return w.seconds > LONG_POLL_CEILING_SECONDS;
  return w.seconds > LONG_WAIT_SECONDS;
}

/**
 * THE THIRD SHAPE OF CALL REFUSED BEFORE ANY RULE: a foreground command that
 * plans to wait (a long `sleep`, a polling loop). Measured on a real install
 * (2026-12-10..15): 29% of all foreground Bash time was `sleep`/poll loops —
 * `… & sleep 590`, `for i in $(seq 1 40); do kubectl …; sleep 15; done` — and
 * for that whole time the conversation was blocked. The wait itself is fine;
 * doing it in the foreground is not. `naby_start_job` runs the same command,
 * frees the conversation and wakes naby with the result, so nothing about the
 * check is lost — only the blocking is.
 *
 * Applied only where `naby_start_job` exists for the caller: the hub's own
 * top-level calls with a project open and outside plan mode (`realPolicy`'s
 * `refuseLongWaits`). A subagent or a participant cannot start a naby job, and a
 * refusal that names a tool the caller does not have is worse than the wait.
 *
 * A capability refusal, like `backgroundBashRefusal`: nothing unsafe happened.
 */
export function longWaitRefusal(call: ToolCall): GateDecision | undefined {
  if (normalizeToolName(call.toolName) !== 'Bash') return undefined;
  if (call.subagent) return undefined;
  const input = call.input;
  if (typeof input !== 'object' || input === null) return undefined;
  const command = (input as { command?: unknown }).command;
  if (typeof command !== 'string') return undefined;
  if (!isLongForegroundWait(command)) return undefined;
  const wait = plannedWait(command).seconds;
  return {
    behavior: 'deny',
    refusal: 'capability',
    reason:
      'Waiting in the foreground is not available: this command sleeps or polls ' +
      `(up to about ${Math.round(wait)}s), and the user's conversation is blocked for all of it. ` +
      'Run the same command with naby_start_job instead — it ' +
      'frees the conversation and gives you a new turn with the output when it finishes, so the check ' +
      'still happens. Then tell the user what you started and that you will report the result.',
  };
}

/**
 * The path argument(s) each file-WRITING tool carries, by tool name: ours
 * (`fs-tools.ts`) and the Agent SDK's built-ins. `run_command` / `Bash` are not
 * here — a shell line has no path argument to read, and the spec leaves shell
 * writes to the hook stage (org-harness-sync §5, M3).
 */
export const PATH_WRITING_TOOLS: Readonly<Record<string, readonly string[]>> = {
  write_file: ['path'],
  edit_file: ['path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};

/**
 * THE SECOND SHAPE OF CALL REFUSED BEFORE ANY RULE: a file write into a
 * write-protected directory (org-harness-sync §3.3 — "the gate allows reads under
 * `~/.naby/org/`; it does not allow writes").
 *
 * WHY THE GATE AND NOT THE EXECUTOR. Our `write_file` is already contained to the
 * project — but a project opened at `~` or at the naby home contains the org
 * package, and the Agent SDK's `Write`/`Edit` have no containment at all. The
 * gate is the one place both engines' writes pass, so the rule lives once, here.
 *
 * WHY ABOVE THE RULES. The package is replaced wholesale on the next Skill Hub
 * version and is verified by sha256 when it lands (§3.1); an edit there is lost
 * at best and silently diverges from what was verified at worst. That is a fact
 * about the directory, not a permission a user rule could grant.
 *
 * Relative paths resolve against the turn's project directory — where both
 * engines resolve them. `~/` is expanded, so the obvious spelling is not a way
 * around it. Case is folded on case-insensitive file systems.
 *
 * A SAFETY REFUSAL (no `refusal` field ⇒ safety, `refusal.ts`). The write is
 * perfectly possible; it is refused because it would tamper with a package
 * verified by sha256. That is exactly what a tripwire is for.
 */
export function protectedWriteRefusal(
  call: ToolCall,
  opts: { roots: readonly string[]; cwd?: string },
): GateDecision | undefined {
  if (opts.roots.length === 0) return undefined;
  const keys = PATH_WRITING_TOOLS[normalizeToolName(call.toolName)];
  if (!keys) return undefined;
  const input = call.input;
  if (typeof input !== 'object' || input === null) return undefined;
  for (const key of keys) {
    const raw = (input as Record<string, unknown>)[key];
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    let value = raw.trim();
    if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
      value = join(homedir(), value.slice(1));
    }
    if (!isAbsolute(value) && !opts.cwd) continue;
    const abs = isAbsolute(value) ? resolve(value) : resolve(opts.cwd!, value);
    const root = opts.roots.find((r) => isPathInside(r, abs, { foldCase: CASE_INSENSITIVE_FS }));
    if (root) {
      return {
        behavior: 'deny',
        reason:
          `${raw} is inside ${root}, which naby keeps read-only: it holds the org harness package, ` +
          'replaced as a whole on every Skill Hub update. Read files there with read_file; write your ' +
          'output into the project instead.',
      };
    }
  }
  return undefined;
}

export function realPolicy(deps: {
  rules: readonly PolicyRule[];
  fallback: DecisionPolicy;
  requestApproval?: (call: ToolCall) => Promise<GateDecision>;
  /** Directories no file-writing tool may write into (`protectedWriteRefusal`).
   *  The shell passes `<NABY_HOME>/org`. Empty/absent ⇒ nothing changes. */
  writeProtectedRoots?: readonly string[];
  /** The turn's project directory, for resolving relative write paths. */
  cwd?: string;
  /** Refuse foreground waits (`longWaitRefusal`). Set only where the caller can
   *  use `naby_start_job` instead. Absent ⇒ nothing changes. */
  refuseLongWaits?: boolean;
  /** The user-approved guards (`guards.ts`), read on every call so an approval
   *  takes effect at once. Absent ⇒ no guards. */
  guards?: () => readonly Guard[];
}): DecisionPolicy {
  return async (call: ToolCall): Promise<GateDecision> => {
    // Above the rules on purpose — see `backgroundBashRefusal`.
    const refused = backgroundBashRefusal(call);
    if (refused) return refused;
    if (deps.refuseLongWaits) {
      const waiting = longWaitRefusal(call);
      if (waiting) return waiting;
    }
    // A user-approved guard (process-factory-principles §5) outranks every
    // rule: it IS the user's rule, made specific. Read per call.
    if (deps.guards) {
      let guards: readonly Guard[] = [];
      try {
        guards = deps.guards();
      } catch {
        guards = [];
      }
      const blocked = guardRefusal(call, guards);
      if (blocked) return blocked;
    }
    // Adding or removing a guard ALWAYS asks, whatever the rules say: a guard
    // the model could add silently would be the model writing the user's rules,
    // and one it could remove silently would be no guard at all.
    const bare = normalizeToolName(call.toolName);
    // Matched with an MCP prefix too (`mcp__nabytools__naby_add_guard`): on the
    // Agent SDK engine naby's own tools can reach the gate under that name, and
    // a bare-name check alone let a prefixed call skip the question.
    const isGuardEdit = [ADD_GUARD_TOOL_NAME, REMOVE_GUARD_TOOL_NAME].some(
      (n) => bare === n || bare.endsWith(`__${n}`),
    );
    if (isGuardEdit) {
      if (deps.requestApproval) return deps.requestApproval(call);
      return {
        behavior: 'deny',
        reason: 'Changing the user\'s checks needs their approval, and nobody can be asked in this turn. Tell the user what you would change instead.',
      };
    }
    // Sending a Teams message ALWAYS asks (specs/teams-graph.md §7): it speaks
    // to other people in the user's name. No rule — not an `allow`, not a
    // remembered "always" — may send one unseen.
    // Matched with an MCP prefix too: on the Agent SDK engine naby's own tools
    // can reach the gate as `mcp__nabytools__<name>`.
    if (bare === TEAMS_SEND_TOOL_NAME || bare.endsWith(`__${TEAMS_SEND_TOOL_NAME}`)) {
      if (deps.requestApproval) return deps.requestApproval(call);
      return {
        behavior: 'deny',
        reason: 'Sending a Teams message needs the user\'s approval, and nobody can be asked in this turn. Show the draft to the user instead.',
      };
    }
    // Making or changing a scheduled task ALWAYS asks (specs/scheduled-tasks.md
    // §2.6): the task runs later, unwatched, with the user's authority. A turn
    // nobody can be asked in — a scheduled one among them — is refused, so a
    // task can never make another.
    if (SCHEDULE_ASK_TOOL_NAMES.some((n) => bare === n || bare.endsWith(`__${n}`))) {
      if (deps.requestApproval) return deps.requestApproval(call);
      return {
        behavior: 'deny',
        reason: 'Making or changing a scheduled task needs the user\'s approval, and nobody can be asked in this turn. Tell the user what you would schedule instead.',
      };
    }
    // Above the rules for the same kind of reason — see `protectedWriteRefusal`.
    const protectedRefusal = protectedWriteRefusal(call, {
      roots: deps.writeProtectedRoots ?? [],
      ...(deps.cwd ? { cwd: deps.cwd } : {}),
    });
    if (protectedRefusal) return protectedRefusal;
    const name = normalizeToolName(call.toolName);
    const effect = resolvePolicyEffect(deps.rules, name);
    if (effect === 'allow') return { behavior: 'allow' };
    if (effect === 'deny') {
      // Safety (unclassified ⇒ safety): the user said this tool must not run.
      return {
        behavior: 'deny',
        reason:
          `${name} is blocked by a rule the user set in Settings → Permissions (설정 → 권한). ` +
          'Do not retry it or use another tool to do the same thing. Tell the user, and say they can remove or change that rule.',
      };
    }
    if (effect === 'ask' && deps.requestApproval) {
      return deps.requestApproval(call);
    }
    // No rule (or 'ask' with no approval bridge yet) → the turn's baseline.
    return deps.fallback(call);
  };
}
