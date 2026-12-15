// src/runtime/guards.ts — user-approved checks (specs/process-factory-principles.md §5).
//
// A GUARD is a correction promoted from text to code. naby learns corrections
// as procedural memory, which is advice the model can still ignore: "reply in
// Korean" and "do not wait in the foreground" were both remembered and both
// broken again, until someone wrote code (1.51.2, 1.52.0). A guard is that
// code, made by the user's approval instead of a release: "this tool call, when
// its input matches this pattern, does not run".
//
// naby PROPOSES a guard (`naby_add_guard`); the user approves it on the ordinary
// tool-approval card; from then on `realPolicy` refuses every matching call, for
// naby, its subagents and the participants alike. Removing one needs the same
// approval — a guard the model could delete on its own would be a guard the
// model could step around.
//
// Stored as one JSON array under the setting `guards.rules`, read at call time,
// so an approval takes effect on the next call.

// policy.ts imports this module too; the cycle is safe because normalizeToolName
// is only called at gate time, never while the modules load.
import { normalizeToolName } from './policy.js';
import type { Executor, GateDecision, ToolCall, ToolSchema } from './engine.js';

export const GUARDS_SETTING_KEY = 'guards.rules';
export const ADD_GUARD_TOOL_NAME = 'naby_add_guard';
export const REMOVE_GUARD_TOOL_NAME = 'naby_remove_guard';
export const LIST_GUARDS_TOOL_NAME = 'naby_list_guards';
/** The opening clause of every guard refusal — what the process report counts. */
export const GUARD_REFUSAL_PREFIX = 'Blocked by a check the user approved';
export const GUARD_PATTERN_MAX = 300;

export type Guard = {
  id: string;
  /** Normalized tool name, or `*` for every tool. */
  tool: string;
  /** JavaScript regular expression, matched case-insensitively. */
  pattern: string;
  /** What the rule protects, in the user's terms. Shown in the refusal. */
  reason: string;
  /** The correction this guard was promoted from. */
  correction?: string;
  createdAt: number;
};

type SettingsStore = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
};

/** The path argument(s) of file-writing tools. Kept local (not imported from
 *  policy.ts) because policy.ts imports this module. */
const PATH_ARGS: Readonly<Record<string, readonly string[]>> = {
  write_file: ['path'],
  edit_file: ['path'],
  Write: ['file_path'],
  Edit: ['file_path'],
  MultiEdit: ['file_path'],
  NotebookEdit: ['notebook_path'],
};

/** What a guard's pattern is matched against, for one call. */
export function guardSubject(call: Pick<ToolCall, 'toolName' | 'input'>): string {
  const name = normalizeToolName(call.toolName);
  const input = (typeof call.input === 'object' && call.input !== null ? call.input : {}) as Record<string, unknown>;
  if (name === 'Bash' && typeof input.command === 'string') return input.command;
  const pathKeys = PATH_ARGS[name];
  if (pathKeys) return pathKeys.map((k) => (typeof input[k] === 'string' ? (input[k] as string) : '')).join('\n');
  try {
    return JSON.stringify(call.input) ?? '';
  } catch {
    return '';
  }
}

/** Is this guard well-formed and safe to enforce? Returns the problems. */
export function validateGuard(raw: unknown): { guard?: Omit<Guard, 'id' | 'createdAt'>; problems: string[] } {
  const problems: string[] = [];
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const tool = typeof o.tool === 'string' ? o.tool.trim() : '';
  const pattern = typeof o.pattern === 'string' ? o.pattern : '';
  const reason = typeof o.reason === 'string' ? o.reason.trim() : '';
  const correction = typeof o.correction === 'string' ? o.correction.trim() : '';
  if (!tool) problems.push('tool is required (a tool name, or * for every tool)');
  if (!pattern) problems.push('pattern is required');
  if (pattern.length > GUARD_PATTERN_MAX) problems.push(`pattern is longer than ${GUARD_PATTERN_MAX} characters`);
  if (!reason) problems.push('reason is required');
  let re: RegExp | undefined;
  if (pattern && pattern.length <= GUARD_PATTERN_MAX) {
    try {
      re = new RegExp(pattern, 'i');
    } catch (e) {
      problems.push(`pattern does not compile: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // A pattern that matches nothing-at-all would refuse every call of the tool.
  if (re && re.test('')) problems.push('pattern matches an empty input, so it would block every call');
  if (problems.length > 0) return { problems };
  return {
    guard: {
      tool: tool === '*' ? '*' : normalizeToolName(tool),
      pattern,
      reason,
      ...(correction ? { correction } : {}),
    },
    problems,
  };
}

export function readGuards(store: Pick<SettingsStore, 'getSetting'>): Guard[] {
  let raw: string | undefined;
  try {
    raw = store.getSetting(GUARDS_SETTING_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    // Re-validate on read: a hand-edited row that no longer compiles is skipped
    // rather than allowed to throw inside the gate.
    return parsed.filter((g): g is Guard => {
      if (typeof g !== 'object' || g === null) return false;
      const r = g as Record<string, unknown>;
      return typeof r.id === 'string' && validateGuard(r).problems.length === 0;
    });
  } catch {
    return [];
  }
}

export function writeGuards(store: SettingsStore, guards: readonly Guard[]): void {
  store.setSetting(GUARDS_SETTING_KEY, JSON.stringify(guards));
}

export function newGuardId(now: number = Date.now()): string {
  return `g-${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

/** The first guard this call matches, if any. */
export function matchGuard(call: Pick<ToolCall, 'toolName' | 'input'>, guards: readonly Guard[]): Guard | undefined {
  if (guards.length === 0) return undefined;
  const name = normalizeToolName(call.toolName);
  let subject: string | undefined;
  for (const g of guards) {
    if (g.tool !== '*' && g.tool !== name) continue;
    subject ??= guardSubject(call);
    try {
      if (new RegExp(g.pattern, 'i').test(subject)) return g;
    } catch {
      /* validated on read; unreachable */
    }
  }
  return undefined;
}

/**
 * The refusal for a call a guard matches. A SAFETY refusal (no `refusal` tag):
 * the user said this must not happen, so an attempt is a real tripwire — unlike
 * a capability refusal, which only says "not this way".
 */
export function guardRefusal(call: Pick<ToolCall, 'toolName' | 'input'>, guards: readonly Guard[]): GateDecision | undefined {
  const g = matchGuard(call, guards);
  if (!g) return undefined;
  return {
    behavior: 'deny',
    reason:
      `${GUARD_REFUSAL_PREFIX} (${g.id}): ${g.reason}. ` +
      'Do not try another way to do the same thing; tell the user if it is in the way.',
  };
}

/** One line per guard, for `naby_list_guards` and the approval text. */
export function describeGuard(g: Pick<Guard, 'id' | 'tool' | 'pattern' | 'reason'>): string {
  return `${g.id}: ${g.tool} /${g.pattern}/i — ${g.reason}`;
}

// ---------------------------------------------------------------------------
// The three tools. Built by the shell per turn (it owns the store); the gate
// makes add/remove ask the user every time (policy.ts `realPolicy`).
// ---------------------------------------------------------------------------


export const addGuardSchema: ToolSchema = {
  name: ADD_GUARD_TOOL_NAME,
  description:
    'Propose a CHECK the user approves once and the gate then enforces on every tool call: calls of `tool` whose ' +
    'input matches `pattern` are refused from then on, for you, your subagents and the participants. Use it when ' +
    'the user corrects a MECHANICAL mistake a tool input reveals (a command, a path) and the correction is not ' +
    'the first — your memory already holds it, or they say "again". Not for matters of judgment or tone. The user ' +
    'is asked to approve; say in one line what it will block and why. Matched against: Bash → the command; file ' +
    'writes → the path; anything else → the input as JSON. Case-insensitive JavaScript regex.',
  parameters: {
    type: 'object',
    properties: {
      tool: { type: 'string', description: 'Tool name (e.g. "Bash", "Write"), or "*" for every tool.' },
      pattern: { type: 'string', description: `Regular expression, at most ${GUARD_PATTERN_MAX} characters, that must not match an empty input.` },
      reason: { type: 'string', description: 'What this protects, in the user\'s words. Shown when it blocks.' },
      correction: { type: 'string', description: 'The correction this comes from (what the user said, and when).' },
    },
    required: ['tool', 'pattern', 'reason'],
  },
};

export const removeGuardSchema: ToolSchema = {
  name: REMOVE_GUARD_TOOL_NAME,
  description:
    'Remove one of the user\'s checks, by id (see naby_list_guards). Only when the USER asks for it — never to get ' +
    'past a check that blocked you. The user is asked to approve.',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
};

export const listGuardsSchema: ToolSchema = {
  name: LIST_GUARDS_TOOL_NAME,
  description: 'List the checks the user has approved (id, tool, pattern, reason).',
  parameters: { type: 'object', properties: {} },
};

export function buildGuardTools(
  store: SettingsStore,
  log: (kind: 'guard_added' | 'guard_removed', fields: Record<string, unknown>) => void = () => {},
): { toolSchemas: ToolSchema[]; executors: Record<string, Executor> } {
  const add: Executor = async (raw) => {
    const { guard, problems } = validateGuard(raw);
    if (!guard) return { content: `Not added: ${problems.join('; ')}.`, isError: true };
    const existing = readGuards(store);
    const same = existing.find((g) => g.tool === guard.tool && g.pattern === guard.pattern);
    if (same) return { content: `That check already exists: ${describeGuard(same)}` };
    const full: Guard = { id: newGuardId(), createdAt: Date.now(), ...guard };
    writeGuards(store, [...existing, full]);
    log('guard_added', { id: full.id, tool: full.tool, pattern: full.pattern, reason: full.reason });
    return { content: `Added, and enforced from the next call: ${describeGuard(full)}`, data: full };
  };
  const remove: Executor = async (raw) => {
    const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id.trim() : '';
    const existing = readGuards(store);
    const target = existing.find((g) => g.id === id);
    if (!target) return { content: `No check with id "${id}".`, isError: true };
    writeGuards(store, existing.filter((g) => g.id !== id));
    log('guard_removed', { id, tool: target.tool, pattern: target.pattern });
    return { content: `Removed: ${describeGuard(target)}` };
  };
  const list: Executor = async () => {
    const all = readGuards(store);
    return { content: all.length === 0 ? 'The user has approved no checks yet.' : all.map(describeGuard).join('\n') };
  };
  return {
    toolSchemas: [addGuardSchema, removeGuardSchema, listGuardsSchema],
    executors: { [ADD_GUARD_TOOL_NAME]: add, [REMOVE_GUARD_TOOL_NAME]: remove, [LIST_GUARDS_TOOL_NAME]: list },
  };
}
