// src/runtime/delegation-policy.ts
//
// WHEN TO HAND WORK TO A SUBAGENT — one sentence-set, stated once, used by every
// engine (specs/subagent-delegation.md §4.2).
//
// WHY THE POLICY EXISTS AT ALL, AND WHY IT IS WORDED THE WAY IT IS. Delegation
// does not make the expensive model cheaper: the main thread still receives the
// whole transcript and still decides. What it saves is the TRANSCRIPT ITSELF —
// a subagent opens the files in its own window and only its conclusion comes
// back, so the tool output never becomes part of what every later turn re-sends.
// That is why the rule is "delegate the reading and the searching", NOT "delegate
// the easy things". A policy phrased as "delegate simple work" would send short
// questions away (saving nothing, and costing a round trip) while keeping the
// forty-file investigation right here in the record.
//
// TWO CALL SITES, ONE STRING:
//   * dev-claude has no tool schema to hang it on — the Agent SDK learns about
//     subagents through its own `agents` map — so the shell appends this block to
//     the turn's system prompt (M2).
//   * every other engine reaches subagents through `naby_delegate`, whose
//     description is where a model actually looks; `delegateSchema` appends it
//     there.
//
// CONDITIONAL ON THE ROSTER. `delegationPolicyFor` returns nothing unless at
// least one of the two built-ins is actually available this turn, and names only
// the ones that are. A policy that points at a subagent the model cannot call is
// worse than no policy: it invites a delegation that fails, and it describes a
// capability the turn does not have. The user may disable either row, so the
// roster is a per-turn fact, not a build-time one.
//
// AND CONDITIONAL ON THE TURN'S MUTATION ALLOWANCE. `implementer` is mentioned
// only when the turn actually permits changes. When "allow changes" is off or the
// session is in plan mode, the editing and command tools are absent and every
// attempt is refused at the gate (§2 principle 5: delegation is not a way around
// the policy) — so telling the model to send code changes to a subagent would be
// telling it to spend a round trip on a refusal. The explorer half is unaffected:
// reading and searching are exactly what a read-only turn is for.

/** Whether the turn permits changes — "allow changes" is on AND the session is
 *  not in plan mode. The same pair the shell already folds into
 *  `allowMutations` when it builds the workspace toolset. */
export type DelegationPolicyOptions = {
  canMutate: boolean;
  /** `naby_start_task` is in this turn's toolset (shell lib/backgroundTask.ts). */
  backgroundTasks?: boolean;
};
//
// ADVISORY, NOT ENFORCED. Nothing checks that the model obeyed; a turn that does
// all the reading itself is a worse-value turn, not a failed one.
//
// PURE. No store, no environment, no I/O — a spike calls it with three fake
// rosters and reads the strings back.

/** The name of the built-in read-and-search subagent (`core` bundle). */
export const EXPLORER_SUBAGENT = 'explorer';

/** The name of the built-in code-change subagent (`core` bundle). */
export const IMPLEMENTER_SUBAGENT = 'implementer';

/** The sentence that says WHY, and is true of every shape of the policy. */
const POLICY_OPENING = 'Delegation policy: hand work to a subagent to keep this conversation small.';

/** The `explorer` half — the one that actually saves transcript. */
const EXPLORER_CLAUSE = `Any job that means reading or searching across several files, or that will produce long tool output — finding every use of a symbol, tracing a value through modules, surveying an unfamiliar directory, scanning logs or documents — goes to "${EXPLORER_SUBAGENT}", and you then work from its summary instead of reading everything yourself.`;

/** The `implementer` half. Only ever used on a turn that permits changes. */
const IMPLEMENTER_CLAUSE = `A code change that is already fully specified and self-contained — the paths, the constraints and what "done" means are all decided — goes to "${IMPLEMENTER_SUBAGENT}".`;

/**
 * What is true of any delegation: keep the cheap work, state the task in full
 * because the other side is blind to this conversation, and scope it for a
 * SMALLER MODEL.
 *
 * WHY THE THIRD SENTENCE. The built-in subagents run on a cheaper tier than the
 * main conversation does — that is most of what delegation buys, and it is also
 * the failure mode: a smaller model handed "figure out how this should work"
 * returns an answer in the right shape and the wrong substance, and the main
 * thread then builds on a summary nobody checked. So the closing tells the model
 * how to make a delegation safe rather than merely cheap: one narrow mechanical
 * task, no judgement calls, an explicit statement of what must come back, and a
 * look at the cited path before the report is treated as fact. Checking is the
 * load-bearing half — a report that names a file and a line is cheap to verify
 * and expensive to trust blind.
 */
const POLICY_CLOSING =
  'Reading one or two known files, and answering a short question, you do yourself: delegating those costs a round trip and saves nothing. ' +
  'A subagent CANNOT see this conversation, so brief it like a capable peer: the goal, the decisions already made, what you have already found — paste the key paths, line ranges and excerpts so it does not read them again — the scope and what not to touch, the done-criteria, and exactly what it must return. ' +
  'A subagent also runs on a SMALLER model than this conversation, so give it one narrow, mechanical task with no judgement calls, and check its report against the source — open the path and line it cites — before you build on it. ' +
  'Once you have delegated something, do not also do it yourself; wait for the result. ' +
  'Delegate in UNITS the user can follow: one subagent call is one unit of a few minutes — it is stopped after about 40 tool calls or 8 minutes and returns a progress report. After each unit, tell the user in one or two lines what was done and what comes next, then start the next unit. Never hand a whole multi-part job to one subagent.';

/**
 * LONG WORK GOES TO A BACKGROUND TASK (2026-12-16), the way Claude Code runs
 * background agents. The native Agent tool runs in the foreground in naby — its
 * answer is awaited inside the turn — so a delegation that takes many minutes
 * belongs to `naby_start_task`, which ends the turn and reports back with a turn
 * of its own. The worktree and verification sentences come from the same field
 * case: a whole-repository copy cost 2.5 minutes, and the full suite plus e2e
 * ran six times in one task.
 */
const BACKGROUND_CLAUSE =
  'Work that will take more than a couple of minutes — implementing a feature across several files, a large refactor, a long investigation — goes to naby_start_task, not to the Agent tool: it runs in the background, your turn ends, and its report comes back as a turn of its own, so tell the user what is running and stop instead of waiting or polling. ' +
  'Independent tasks can run side by side. When a task changes code while other work continues in the same repository, give it isolation "worktree"; never copy a repository to get a second checkout. ' +
  'Ask a task (and do yourself) proportionate verification: the narrowest checks while changing code, the full suite and any end-to-end check once at the end.';

/**
 * The policy, in full — the wording used when BOTH built-ins are available and
 * the turn permits changes.
 *
 * English because it is a prompt, and every prompt in this codebase is English.
 * It is one paragraph on purpose: it is appended to a tool description and to a
 * system prompt, and both are places where a short instruction is read and a long
 * one is skimmed.
 */
export const DELEGATION_POLICY: string = `${POLICY_OPENING} ${EXPLORER_CLAUSE} ${IMPLEMENTER_CLAUSE} ${POLICY_CLOSING}`;

/**
 * The policy for what is ACTUALLY AVAILABLE this turn, or `undefined` when there
 * is nothing to say.
 *
 * Two conditions, both per-turn:
 *   * `explorer` is mentioned when it is in `subagentNames`;
 *   * `implementer` is mentioned when it is in `subagentNames` AND
 *     `opts.canMutate` is true — a turn that cannot change anything has nothing
 *     to hand it.
 * With neither left, the result is `undefined` rather than a policy about
 * delegation in general: the caller then appends nothing.
 *
 * Names are matched exactly (they are the harness rows' names, which are the
 * upsert identity). The closing three sentences are common to every shape,
 * because "do the small things yourself", "the subagent cannot see this
 * conversation" and "it is a smaller model, so scope it narrowly and check what
 * it reports" are true of any delegation.
 */
export function delegationPolicyFor(
  subagentNames: readonly string[],
  opts: DelegationPolicyOptions,
): string | undefined {
  const names = new Set(subagentNames);
  const hasExplorer = names.has(EXPLORER_SUBAGENT);
  const hasImplementer = names.has(IMPLEMENTER_SUBAGENT) && opts.canMutate;
  const background = opts.backgroundTasks ? ` ${BACKGROUND_CLAUSE}` : '';
  if (!hasExplorer && !hasImplementer) {
    return background ? `${POLICY_OPENING}${background} ${POLICY_CLOSING}` : undefined;
  }
  if (hasExplorer && hasImplementer) return `${DELEGATION_POLICY}${background}`;

  const clause = hasExplorer ? EXPLORER_CLAUSE : IMPLEMENTER_CLAUSE;
  return `${POLICY_OPENING} ${clause} ${POLICY_CLOSING}${background}`;
}

/**
 * KEEP THE USER POSTED WHILE WORKING (2026-12-17). A turn said "I'll check the
 * code structure first" and then ran 25+ tool calls over several minutes with
 * nothing else on screen: the user could not tell what it was doing or whether
 * it was stuck. Claude Code narrates as it goes; this asks for the same. Every
 * turn, every engine: it is about how naby works, not about delegation.
 */
export const PROGRESS_NARRATION_RULE =
  'Keep the user posted while you work. Before a run of tool calls, say in one short line what you are about to do. ' +
  'Then, every 5 to 8 tool calls, and whenever you move to a new step or find something that changes the plan, write one or two short lines: what you just learned or did, and what comes next. ' +
  'Never let several minutes of tool calls pass without a line to the user. Keep these lines brief; the full answer still comes at the end.';
