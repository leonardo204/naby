// src/runtime/subagent-budget.ts
//
// ONE DELEGATION = ONE UNIT OF WORK (2026-12-16 field report).
//
// A foreground subagent's answer is awaited inside the user's turn, and while it
// works the user sees one line: "subagent · running · 145 tool calls". On
// 2026-12-16 a general-purpose subagent ran for 71 minutes that way — the
// policy text already said "long work goes to naby_start_task", and the model
// delegated the whole job anyway. A sentence in a prompt is a suggestion; this
// is the rule.
//
// After `maxCalls` tool calls or `maxMs` of work, a subagent's further calls are
// refused with an instruction to stop and report: what is done, what is left,
// the exact next step. Control returns to naby, which tells the user in a line
// or two and starts the next unit — the "short replies, unit by unit" the user
// gets from Claude Code. The refusal repeats for every later call of that agent,
// so a subagent that ignores it still makes no progress, only noise.
//
// Pure: the caller owns the clock and the map.

export const SUBAGENT_UNIT_MAX_CALLS = 40;
export const SUBAGENT_UNIT_MAX_MS = 8 * 60_000;

export type SubagentBudgetState = Map<string, { calls: number; firstAt: number; stopped: boolean }>;

export function subagentUnitRefusal(
  state: SubagentBudgetState,
  agentId: string,
  now: number,
  limits: { maxCalls?: number; maxMs?: number } = {},
): string | undefined {
  const maxCalls = limits.maxCalls ?? SUBAGENT_UNIT_MAX_CALLS;
  const maxMs = limits.maxMs ?? SUBAGENT_UNIT_MAX_MS;
  const cur = state.get(agentId) ?? { calls: 0, firstAt: now, stopped: false };
  cur.calls += 1;
  state.set(agentId, cur);
  const over = cur.calls > maxCalls || now - cur.firstAt > maxMs;
  if (!over && !cur.stopped) return undefined;
  cur.stopped = true;
  const mins = Math.round((now - cur.firstAt) / 60_000);
  return (
    `UNIT LIMIT REACHED (${cur.calls - 1} tool calls, ${mins} min). Do not call any more tools. ` +
    'Stop now and reply with a short progress report: what you finished (with paths), what is left, ' +
    'and the exact next step. The main agent will update the user and continue from your report.'
  );
}
