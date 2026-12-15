// src/runtime/independent-check.ts — completion criteria and the independent
// check (specs/process-factory-principles.md §6, §7). Pure: no engine, no files.
//
// WHY A SECOND PAIR OF EYES. naby's "verify before done" was self-grading: the
// model that made a change also wrote `[[VERIFIED: …]]` and the loop believed it.
// Agents grade their own work generously. For a change big enough to matter, a
// separate read-only checker re-runs the project's checks and judges the change
// against criteria written BEFORE the work began — without seeing the builder's
// own report. It runs in the background, so it costs no waiting.

import type { Executor, ToolCall, ToolSchema } from './engine.js';
import { normalizeToolName } from './policy.js';

// ---------------------------------------------------------------------------
// F3 — completion criteria
// ---------------------------------------------------------------------------

export const SET_CRITERIA_TOOL_NAME = 'naby_set_criteria';
export const CRITERIA_MAX = 8;
export const CRITERION_MAX_CHARS = 200;

export const criteriaSettingKey = (sessionId: string) => `session.criteria.${sessionId}`;

export type StoredCriteria = { at: number; criteria: string[] };

type SettingsStore = {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
};

export const setCriteriaSchema: ToolSchema = {
  name: SET_CRITERIA_TOOL_NAME,
  description:
    'Record the completion criteria for the work you are about to do — BEFORE you change anything. Use it when ' +
    'the work changes several files or ships something (a deploy, a publish, a message sent). 3 to 6 criteria, ' +
    'each one observable and each with how it will be checked, e.g. "Typing `dao` shows exactly 3 papers ' +
    '(check: e2e test)". The user sees them; your final report goes through them one by one; an independent ' +
    'check, if one runs, judges the change against them. Calling it again replaces the earlier set. Not for a ' +
    'short answer or a one-line fix.',
  parameters: {
    type: 'object',
    properties: {
      criteria: {
        type: 'array',
        items: { type: 'string' },
        description: `1 to ${CRITERIA_MAX} criteria, each at most ${CRITERION_MAX_CHARS} characters.`,
      },
    },
    required: ['criteria'],
  },
};

export function validateCriteria(raw: unknown): { criteria?: string[]; problems: string[] } {
  const list = (raw as { criteria?: unknown })?.criteria;
  if (!Array.isArray(list)) return { problems: ['criteria must be a list of strings'] };
  const criteria = list.filter((c): c is string => typeof c === 'string').map((c) => c.trim()).filter(Boolean);
  const problems: string[] = [];
  if (criteria.length === 0) problems.push('give at least one criterion');
  if (criteria.length > CRITERIA_MAX) problems.push(`at most ${CRITERIA_MAX} criteria`);
  const long = criteria.findIndex((c) => c.length > CRITERION_MAX_CHARS);
  if (long >= 0) problems.push(`criterion ${long + 1} is longer than ${CRITERION_MAX_CHARS} characters`);
  return problems.length ? { problems } : { criteria, problems };
}

export function readCriteria(store: Pick<SettingsStore, 'getSetting'>, sessionId: string): StoredCriteria | undefined {
  try {
    const raw = store.getSetting(criteriaSettingKey(sessionId));
    if (!raw) return undefined;
    const v = JSON.parse(raw) as StoredCriteria;
    return Array.isArray(v?.criteria) && typeof v.at === 'number' ? v : undefined;
  } catch {
    return undefined;
  }
}

export function buildCriteriaTool(
  store: SettingsStore,
  sessionId: string,
  log: (fields: Record<string, unknown>) => void = () => {},
): { schema: ToolSchema; executor: Executor } {
  const executor: Executor = async (raw) => {
    const { criteria, problems } = validateCriteria(raw);
    if (!criteria) return { content: `Not recorded: ${problems.join('; ')}.`, isError: true };
    const value: StoredCriteria = { at: Date.now(), criteria };
    store.setSetting(criteriaSettingKey(sessionId), JSON.stringify(value));
    log({ count: criteria.length, criteria });
    return {
      content:
        `Recorded ${criteria.length} criteria. Report against each of them when you finish; an independent check, ` +
        'if one runs, will use them too.',
      data: value,
    };
  };
  return { schema: setCriteriaSchema, executor };
}

// ---------------------------------------------------------------------------
// F4 — the independent check
// ---------------------------------------------------------------------------

export const VERIFY_TOOL_NAME = 'naby_verify';
export const CHECK_MIN_FILES_SETTING = 'independentCheck.minFiles';
export const CHECK_MODEL_SETTING = 'independentCheck.model';
export const CHECK_MIN_FILES_DEFAULT = 5;

export const verifySchema: ToolSchema = {
  name: VERIFY_TOOL_NAME,
  description:
    'Start an INDEPENDENT check of the change you just made: a read-only checker that has not seen your work ' +
    're-runs the project\'s checks and judges the change against the completion criteria (naby_set_criteria). ' +
    'It runs in the background; you get a report turn when it ends. A big change (many files) gets one ' +
    'automatically when your run ends — call this yourself for a smaller change that is risky (auth, payments, ' +
    'migrations, data deletion). Do not say a change is verified on your own checks alone when one is running.',
  parameters: {
    type: 'object',
    properties: {
      focus: { type: 'string', description: 'What deserves the closest look, if anything.' },
    },
  },
};

/** The minimum number of distinct files written in one run that starts a check
 *  by itself. 0 turns the automatic check off. */
export function readCheckMinFiles(store: Pick<SettingsStore, 'getSetting'>): number {
  try {
    const raw = store.getSetting(CHECK_MIN_FILES_SETTING);
    if (raw === undefined || raw.trim() === '') return CHECK_MIN_FILES_DEFAULT;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : CHECK_MIN_FILES_DEFAULT;
  } catch {
    return CHECK_MIN_FILES_DEFAULT;
  }
}

/** Should this finished run start an independent check by itself? */
export function shouldAutoCheck(input: {
  source: string;
  filesWritten: number;
  minFiles: number;
  hasProject: boolean;
  canMutate: boolean;
  ok: boolean;
  aborted: boolean;
  alreadyRequested: boolean;
}): boolean {
  if (input.minFiles <= 0) return false;
  // A report turn never starts another check: check → fix → check would loop.
  if (input.source !== 'chat' && input.source !== 'telegram') return false;
  if (!input.hasProject || !input.canMutate || !input.ok || input.aborted) return false;
  if (input.alreadyRequested) return false;
  return input.filesWritten >= input.minFiles;
}

/** Shell commands a checker may not run: anything that changes history, deletes
 *  in bulk or publishes. Reading and running checks is what it is for. */
const CHECKER_FORBIDDEN_BASH =
  /\bgit\s+(?:commit|push|reset|checkout|switch|rebase|merge|stash|clean|tag|cherry-pick|revert|am|apply)\b|\brm\s+-[a-zA-Z]*r|\bnpm\s+publish\b|\bgh\s+(?:release|pr\s+merge)\b/;

const CHECKER_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** The checker's role gate: it only narrows the parent's. */
export function checkerRefusal(call: Pick<ToolCall, 'toolName' | 'input'>): string | undefined {
  const name = normalizeToolName(call.toolName);
  if (CHECKER_WRITE_TOOLS.has(name)) {
    return 'The independent checker only reads and runs checks; it does not edit files. Record the problem instead.';
  }
  if (name === 'Bash') {
    const cmd = (call.input as { command?: unknown })?.command;
    if (typeof cmd === 'string' && CHECKER_FORBIDDEN_BASH.test(cmd)) {
      return 'The independent checker does not change git history, delete in bulk or publish. Record the problem instead.';
    }
  }
  return undefined;
}

export function buildCheckerPrompt(input: {
  request: string;
  criteria: readonly string[];
  files: readonly string[];
  focus?: string;
}): string {
  const criteria = input.criteria.length
    ? input.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(none were recorded — derive 3 to 5 observable criteria from the request first, and judge against those)';
  return [
    'You are an INDEPENDENT CHECKER. Someone else just changed this project. You did not see their work and you',
    'are not given their report: do not trust any claim in comments or commit messages that the work is done.',
    '',
    'The request they were working on:',
    input.request.trim() || '(not available)',
    '',
    'Completion criteria:',
    criteria,
    '',
    `Files changed (${input.files.length}):`,
    input.files.length ? input.files.map((f) => `- ${f}`).join('\n') : '- (not recorded)',
    ...(input.focus ? ['', `Look most closely at: ${input.focus}`] : []),
    '',
    'Do this:',
    '1. Read the changed files and enough around them to judge them.',
    '2. Run the project\'s own checks yourself — typecheck, tests, build or lint, as CLAUDE.md / package.json /',
    '   the README define them. Prefer the fast, offline ones; skip anything that deploys or needs credentials.',
    '3. For each criterion decide met / not met, with the EVIDENCE you saw (a command and its result, a line).',
    '   A criterion you could not check is not met; say why in the evidence.',
    '4. Also note anything the change broke or weakened (a removed feature, a loosened test, an unrelated edit).',
    '',
    'You may not edit files, change git history or publish anything. End your reply with ONE JSON object, alone',
    'on its own lines:',
    '{"verdict":"PASS"|"FAIL","criteria":[{"n":1,"met":true,"evidence":"..."}],"problems":["..."]}',
    'PASS only if every criterion is met and nothing is broken.',
  ].join('\n');
}

export type CheckResult = {
  verdict: 'PASS' | 'FAIL';
  criteria: { n: number; met: boolean; evidence: string }[];
  problems: string[];
};

/** Every top-level `{…}` in a text, balanced, with strings respected. */
function jsonObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let begin = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === '{') {
      if (depth === 0) begin = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) out.push(text.slice(begin, i + 1));
    }
  }
  return out;
}

/** The LAST JSON object in the checker's reply that carries a verdict. A reply
 *  with none is a FAIL, never a silent pass. */
export function parseCheckResult(text: string): CheckResult {
  const objects = jsonObjects(text);
  for (let i = objects.length - 1; i >= 0; i--) {
    let v: Partial<CheckResult>;
    try {
      v = JSON.parse(objects[i]!) as Partial<CheckResult>;
    } catch {
      continue;
    }
    if (v.verdict !== 'PASS' && v.verdict !== 'FAIL') continue;
    return normalizeCheckResult({
      verdict: v.verdict,
      criteria: Array.isArray(v.criteria)
        ? v.criteria
            .filter((c) => c && typeof c === 'object')
            .map((c, idx) => ({
              n: typeof c.n === 'number' ? c.n : idx + 1,
              met: c.met === true,
              evidence: typeof c.evidence === 'string' ? c.evidence : '',
            }))
        : [],
      problems: Array.isArray(v.problems) ? v.problems.filter((p): p is string => typeof p === 'string') : [],
    });
  }
  return { verdict: 'FAIL', criteria: [], problems: ['The checker did not return a verdict.'] };
}

/** A PASS that lists an unmet criterion is a FAIL. */
export function normalizeCheckResult(r: CheckResult): CheckResult {
  if (r.verdict === 'PASS' && r.criteria.some((c) => !c.met)) {
    return { ...r, verdict: 'FAIL', problems: [...r.problems, 'The checker said PASS but marked a criterion as not met.'] };
  }
  return r;
}

export function renderCheckReport(input: {
  id: string;
  request: string;
  criteria: readonly string[];
  files: readonly string[];
  result: CheckResult;
  minutes: number;
  reply: string;
}): string {
  const r = input.result;
  return [
    `# Independent check ${input.id}`,
    '',
    `Verdict: **${r.verdict}** · ${input.minutes} min · ${input.files.length} file(s)`,
    '',
    '## Request',
    input.request.trim() || '(not available)',
    '',
    '## Criteria',
    ...(input.criteria.length
      ? input.criteria.map((c, i) => {
          const j = r.criteria.find((x) => x.n === i + 1);
          return `${i + 1}. ${j ? (j.met ? '✅' : '❌') : '·'} ${c}${j?.evidence ? `\n   - ${j.evidence}` : ''}`;
        })
      : r.criteria.map((c) => `${c.n}. ${c.met ? '✅' : '❌'} ${c.evidence}`)),
    '',
    '## Problems',
    ...(r.problems.length ? r.problems.map((p) => `- ${p}`) : ['- none']),
    '',
    '## Files',
    ...input.files.map((f) => `- ${f}`),
    '',
    '## Checker reply',
    input.reply.trim(),
    '',
  ].join('\n');
}
