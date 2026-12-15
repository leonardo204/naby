// src/runtime/process-report.ts
//
// F1 PROCESS MEASUREMENT (specs/process-factory-principles.md §4).
//
// "Simple things are slow" could only be checked by hand-counting six days of
// activity log. This module does that count: it reads the activity log (never
// the database), measures where time and attention went — preparation, first
// output, foreground waits, re-asks, refusals, routing, jobs and checks — and
// turns the numbers into a short list of places to fix (kaizen items).
//
// Three parts, deliberately separate:
//   readActivityEvents   I/O. Day files in range, broken lines skipped.
//   summarizeProcess     PURE. Events in, metrics and kaizen items out. Rule
//                        based — no model judges anything here (§3.2).
//   renderProcessReport  English Markdown. naby relays it in the user's language.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isLongForegroundWait, normalizeToolName } from './policy.js';
import { START_JOB_TOOL_NAME } from './job-tools.js';
import { REVIEW_LOOP_TOOL_NAME } from './review-loop-run.js';
import { activityLogDir, isActivityLogEnabled } from './activity-log.js';
import type { Executor, ToolSchema } from './engine.js';

// ---------------------------------------------------------------------------
// Constants — the contract
// ---------------------------------------------------------------------------

export const PROCESS_REPORT_TOOL_NAME = 'naby_process_report';
export const PROCESS_REPORT_DEFAULT_DAYS = 7;
export const PROCESS_REPORT_MAX_DAYS = 30;

/**
 * RE-ASK PATTERNS (§4.1) — the one place they live. A run whose prompt matches
 * `language` is a language re-ask ("say it again in Korean"); one that matches
 * only `repeat` is a plain re-ask. A prompt matching both counts once, as a
 * language re-ask, because that is the more specific diagnosis.
 */
export const REASK_PATTERNS: { readonly language: readonly RegExp[]; readonly repeat: readonly RegExp[] } = {
  language: [/한국어로/, /\bin Korean\b/i, /\bin English\b/i],
  repeat: [/다시\s*(?:해|응답|답|작성|정리)/],
};

/** Gate-refusal reason prefixes the report counts (§4.1). */
export const FOREGROUND_WAIT_REFUSAL_PREFIX = 'Waiting in the foreground';
export const GUARD_REFUSAL_PREFIX = 'Blocked by a check the user approved';

/** Run sources that are a person asking (§4.1). Background-job report turns,
 *  participants and scheduled work are not requests and are not timed. */
const REQUEST_SOURCES: ReadonlySet<string> = new Set(['chat', 'telegram']);

/** The shell tools whose foreground waits are counted: `Bash` (dev-claude) and
 *  `run_command` (naby's own workspace tool on the other engines). */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'run_command']);

/** The kinds the report reads. Everything else (settings, hooks, ledger, memory)
 *  is skipped before it is parsed — a day file can be tens of megabytes. */
const PROCESS_KINDS: ReadonlySet<string> = new Set([
  'run_started',
  'run_completed',
  'run_failed',
  'turn_started',
  'assistant_text',
  'thinking',
  'tool_call',
  'tool_result',
  'gate_decision',
  'participant_route',
  'independent_check',
  'criteria_set',
]);

/** Kaizen thresholds (§4.2). */
const GUARD_REPEAT_THRESHOLD = 3;
const PREP_MEDIAN_LIMIT_MS = 8_000;

const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const KIND_RE = /"kind":"([a-z_]+)"/;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** One parsed log line. Only `at` and `kind` are guaranteed. */
export type ActivityEvent = { at: number; kind: string; [key: string]: unknown };

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local calendar date, the same key the activity log names its files by. */
export function localDayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Read the events at or after `sinceMs` from the day files in `dir`. Files whose
 * date is before `sinceMs`'s local day are not opened; unparsable lines and
 * events of kinds the report does not use are skipped. A tool result's `output`
 * is dropped on read: the report only needs when it arrived. A missing
 * directory reads as no events. Returned in time order.
 */
export async function readActivityEvents(dir: string, sinceMs: number): Promise<ActivityEvent[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const fromDay = localDayKey(sinceMs);
  const files = names
    .map((n) => DAY_FILE_RE.exec(n))
    .filter((m): m is RegExpExecArray => m !== null && m[1]! >= fromDay)
    .map((m) => m[0])
    .sort();
  const out: ActivityEvent[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(join(dir, file), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      const kind = KIND_RE.exec(line.slice(0, 400))?.[1];
      if (!kind || !PROCESS_KINDS.has(kind)) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof ev !== 'object' || ev === null) continue;
      const rec = ev as Record<string, unknown>;
      if (typeof rec.at !== 'number' || typeof rec.kind !== 'string') continue;
      if (rec.at < sinceMs) continue;
      if (rec.kind === 'tool_result') delete rec.output;
      out.push(rec as ActivityEvent);
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

// ---------------------------------------------------------------------------
// Summarizing (pure)
// ---------------------------------------------------------------------------

export type ProcessDay = {
  day: string;
  runs: number;
  runMs: number;
  foregroundWaits: number;
  foregroundWaitMs: number;
};

export type ProcessSummary = {
  firstAt?: number;
  lastAt?: number;
  runs: { count: number; failed: number; totalMs: number };
  prepMedianMs?: number;
  firstOutputMedianMs?: number;
  foregroundWaits: { count: number; totalMs: number };
  waitRefusals: number;
  guardBlocks: { count: number; byGuard: Record<string, number> };
  reasks: {
    count: number;
    language: number;
    repeat: number;
    /** Language re-asks by the `source` of the response that preceded them. */
    languageByPrevSource: Record<string, number>;
  };
  routing: { routed: number; prefetched: number };
  jobsStarted: number;
  reviewLoops: number;
  independentChecks: { pass: number; fail: number; other: number; failures: { sessionId: string; problems: number }[] };
  criteriaSet: number;
  byDay: ProcessDay[];
  kaizen: string[];
};

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Which re-ask a prompt is, if any. */
export function classifyReask(prompt: string): 'language' | 'repeat' | undefined {
  if (REASK_PATTERNS.language.some((re) => re.test(prompt))) return 'language';
  if (REASK_PATTERNS.repeat.some((re) => re.test(prompt))) return 'repeat';
  return undefined;
}

/** Problem count on an `independent_check` row, whichever way it was written. */
function problemCount(ev: ActivityEvent): number {
  const n = num(ev.problemCount) ?? num(ev.problems);
  if (n !== undefined) return n;
  return Array.isArray(ev.problems) ? ev.problems.length : 0;
}

const fmtMin = (ms: number): string => `${(ms / 60_000).toFixed(1)} min`;
const fmtSec = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/**
 * Measure the process from activity-log events (§4.1) and list where to fix it
 * (§4.2). Pure: same events, same summary. Events need not be sorted.
 */
export function summarizeProcess(input: readonly ActivityEvent[]): ProcessSummary {
  const events = [...input].sort((a, b) => a.at - b.at);

  // Runs and their firsts, keyed by runId.
  type Run = { startedAt: number; sessionId?: string; source: string; prompt: string; firstTurnAt?: number; firstOutputAt?: number };
  const runs = new Map<string, Run>();
  const completed: { runId: string; at: number; ms: number }[] = [];
  let failed = 0;

  // Bash/run_command calls by toolCallId: when they started, and whether the gate refused them.
  type ShellCall = { at: number; command: string; resultAt?: number; denied: boolean };
  const shellCalls = new Map<string, ShellCall>();
  const deniedIds = new Set<string>();

  let waitRefusals = 0;
  const byGuard: Record<string, number> = {};
  let guardCount = 0;
  let routed = 0;
  let prefetched = 0;
  let jobsStarted = 0;
  let reviewLoops = 0;
  const checks = { pass: 0, fail: 0, other: 0, failures: [] as { sessionId: string; problems: number }[] };
  let criteriaSet = 0;

  // Last response per session, for the language re-ask breakdown.
  const lastResponseSource = new Map<string, string>();
  const reaskRuns: { kind: 'language' | 'repeat'; prevSource: string }[] = [];

  for (const ev of events) {
    const runId = str(ev.runId);
    switch (ev.kind) {
      case 'run_started': {
        const source = str(ev.source) ?? '';
        if (!runId || !REQUEST_SOURCES.has(source)) break;
        const prompt = str(ev.prompt) ?? '';
        runs.set(runId, { startedAt: ev.at, sessionId: str(ev.sessionId), source, prompt });
        const reask = classifyReask(prompt);
        if (reask) {
          const sid = str(ev.sessionId);
          reaskRuns.push({ kind: reask, prevSource: (sid && lastResponseSource.get(sid)) || 'unknown' });
        }
        break;
      }
      case 'run_completed': {
        if (!runId) break;
        const run = runs.get(runId);
        if (!run) break;
        completed.push({ runId, at: ev.at, ms: num(ev.durationMs) ?? ev.at - run.startedAt });
        break;
      }
      case 'run_failed':
        if (runId && runs.has(runId)) failed++;
        break;
      case 'turn_started': {
        const run = runId ? runs.get(runId) : undefined;
        if (run && run.firstTurnAt === undefined) run.firstTurnAt = ev.at;
        break;
      }
      case 'assistant_text':
      case 'thinking':
      case 'tool_call': {
        const run = runId ? runs.get(runId) : undefined;
        if (run && run.firstTurnAt !== undefined && run.firstOutputAt === undefined) run.firstOutputAt = ev.at;
        if (ev.kind === 'assistant_text') {
          const sid = str(ev.sessionId);
          if (sid) lastResponseSource.set(sid, str(ev.source) ?? 'unknown');
        }
        if (ev.kind !== 'tool_call') break;
        const tool = normalizeToolName(str(ev.toolName) ?? '');
        if (tool === START_JOB_TOOL_NAME) jobsStarted++;
        if (tool === REVIEW_LOOP_TOOL_NAME) reviewLoops++;
        const id = str(ev.toolCallId);
        if (
          id &&
          SHELL_TOOLS.has(tool) &&
          ev.agentName === 'naby' &&
          ev.agentToolCallId === undefined &&
          REQUEST_SOURCES.has(str(ev.source) ?? '')
        ) {
          const input = (typeof ev.input === 'object' && ev.input !== null ? ev.input : {}) as Record<string, unknown>;
          const command = str(input.command);
          if (command && input.run_in_background !== true && isLongForegroundWait(command)) {
            shellCalls.set(id, { at: ev.at, command, denied: deniedIds.has(id) });
          }
        }
        break;
      }
      case 'tool_result': {
        const id = str(ev.toolCallId);
        const call = id ? shellCalls.get(id) : undefined;
        if (call && call.resultAt === undefined) call.resultAt = ev.at;
        break;
      }
      case 'gate_decision': {
        if (ev.decision !== 'deny') break;
        const id = str(ev.toolCallId);
        if (id) {
          deniedIds.add(id);
          const call = shellCalls.get(id);
          if (call) call.denied = true;
        }
        const reason = str(ev.reason) ?? '';
        if (reason.startsWith(FOREGROUND_WAIT_REFUSAL_PREFIX)) waitRefusals++;
        if (reason.startsWith(GUARD_REFUSAL_PREFIX)) {
          guardCount++;
          const guardId = /^[^(]*\(([^)]+)\)/.exec(reason)?.[1] ?? 'unknown';
          byGuard[guardId] = (byGuard[guardId] ?? 0) + 1;
        }
        break;
      }
      case 'participant_route':
        if (ev.decision === 'route') {
          routed++;
          if (ev.prefetched === true) prefetched++;
        }
        break;
      case 'independent_check': {
        const verdict = str(ev.verdict);
        if (verdict === 'PASS') checks.pass++;
        else if (verdict === 'FAIL') {
          checks.fail++;
          checks.failures.push({ sessionId: str(ev.sessionId) ?? 'unknown', problems: problemCount(ev) });
        } else checks.other++;
        break;
      }
      case 'criteria_set':
        criteriaSet++;
        break;
    }
  }

  // Per-day rollup (by the run's / the call's own local date).
  const days = new Map<string, ProcessDay>();
  const dayOf = (at: number): ProcessDay => {
    const key = localDayKey(at);
    let d = days.get(key);
    if (!d) days.set(key, (d = { day: key, runs: 0, runMs: 0, foregroundWaits: 0, foregroundWaitMs: 0 }));
    return d;
  };

  let totalMs = 0;
  for (const c of completed) {
    totalMs += c.ms;
    const d = dayOf(runs.get(c.runId)!.startedAt);
    d.runs++;
    d.runMs += c.ms;
  }

  let fgCount = 0;
  let fgMs = 0;
  for (const call of shellCalls.values()) {
    if (call.denied) continue;
    const ms = call.resultAt !== undefined ? Math.max(0, call.resultAt - call.at) : 0;
    fgCount++;
    fgMs += ms;
    const d = dayOf(call.at);
    d.foregroundWaits++;
    d.foregroundWaitMs += ms;
  }

  const completedIds = new Set(completed.map((c) => c.runId));
  const prep: number[] = [];
  const firstOut: number[] = [];
  for (const [id, run] of runs) {
    if (!completedIds.has(id) || run.firstTurnAt === undefined) continue;
    prep.push(run.firstTurnAt - run.startedAt);
    if (run.firstOutputAt !== undefined) firstOut.push(run.firstOutputAt - run.firstTurnAt);
  }

  const languageByPrevSource: Record<string, number> = {};
  let language = 0;
  let repeat = 0;
  for (const r of reaskRuns) {
    if (r.kind === 'language') {
      language++;
      languageByPrevSource[r.prevSource] = (languageByPrevSource[r.prevSource] ?? 0) + 1;
    } else repeat++;
  }

  const summary: ProcessSummary = {
    firstAt: events[0]?.at,
    lastAt: events[events.length - 1]?.at,
    runs: { count: completed.length, failed, totalMs },
    prepMedianMs: median(prep),
    firstOutputMedianMs: median(firstOut),
    foregroundWaits: { count: fgCount, totalMs: fgMs },
    waitRefusals,
    guardBlocks: { count: guardCount, byGuard },
    reasks: { count: reaskRuns.length, language, repeat, languageByPrevSource },
    routing: { routed, prefetched },
    jobsStarted,
    reviewLoops,
    independentChecks: checks,
    criteriaSet,
    byDay: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    kaizen: [],
  };
  summary.kaizen = kaizenItems(summary);
  return summary;
}

/** The rule-based fix list (§4.2). Order is the spec's order. */
function kaizenItems(s: ProcessSummary): string[] {
  const items: string[] = [];
  if (s.foregroundWaits.count > 0) {
    items.push(
      `Foreground waits: ${s.foregroundWaits.count} command(s), ${fmtMin(s.foregroundWaits.totalMs)} — shapes the wait gate missed.`,
    );
  }
  if (s.reasks.language > 0) {
    const parts = Object.entries(s.reasks.languageByPrevSource)
      .sort((a, b) => b[1] - a[1])
      .map(([src, n]) => `${src} ${n}`)
      .join(', ');
    items.push(`Language re-asks: ${s.reasks.language}, by the source of the response before them: ${parts}.`);
  }
  for (const [id, n] of Object.entries(s.guardBlocks.byGuard).sort((a, b) => b[1] - a[1])) {
    if (n > GUARD_REPEAT_THRESHOLD) {
      items.push(`Guard ${id} blocked ${n} times — the model keeps trying the action this guard blocks.`);
    }
  }
  for (const f of s.independentChecks.failures) {
    items.push(`Independent check FAIL in session ${f.sessionId}: ${f.problems} problem(s).`);
  }
  if (s.prepMedianMs !== undefined && s.prepMedianMs > PREP_MEDIAN_LIMIT_MS) {
    items.push(`Median preparation time is ${fmtSec(s.prepMedianMs)} (over ${fmtSec(PREP_MEDIAN_LIMIT_MS)}).`);
  }
  return items;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** English Markdown. naby relays it in the user's language. */
export function renderProcessReport(s: ProcessSummary, opts?: { days?: number }): string {
  const span =
    s.firstAt !== undefined && s.lastAt !== undefined
      ? `${localDayKey(s.firstAt)} – ${localDayKey(s.lastAt)}`
      : 'no events';
  const ms = (v: number | undefined) => (v === undefined ? 'n/a' : fmtSec(v));
  const lines: string[] = [
    `# Process report${opts?.days ? ` (last ${opts.days} day${opts.days === 1 ? '' : 's'})` : ''}`,
    '',
    `Window: ${span}. Source: the activity log (chat and Telegram requests).`,
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Runs (completed) | ${s.runs.count}${s.runs.failed ? ` (+${s.runs.failed} failed)` : ''} |`,
    `| Total run time | ${fmtMin(s.runs.totalMs)} |`,
    `| Median preparation (run start → first turn) | ${ms(s.prepMedianMs)} |`,
    `| Median first output (first turn → first text/tool/thinking) | ${ms(s.firstOutputMedianMs)} |`,
    `| Foreground waits (naby's own shell) | ${s.foregroundWaits.count} commands, ${fmtMin(s.foregroundWaits.totalMs)} |`,
    `| Wait refusals | ${s.waitRefusals} |`,
    `| Guard blocks | ${s.guardBlocks.count} |`,
    `| Re-asks | ${s.reasks.count} (language ${s.reasks.language}, repeat ${s.reasks.repeat}) |`,
    `| Routing decisions | ${s.routing.routed} (prefetched ${s.routing.prefetched}) |`,
    `| Background jobs started | ${s.jobsStarted} |`,
    `| Review loops | ${s.reviewLoops} |`,
    `| Independent checks | PASS ${s.independentChecks.pass}, FAIL ${s.independentChecks.fail}${s.independentChecks.other ? `, other ${s.independentChecks.other}` : ''} |`,
    `| Completion criteria set | ${s.criteriaSet} |`,
  ];
  if (s.byDay.length > 0) {
    lines.push('', '## By day', '', '| Day | Runs | Run time | Foreground waits | Wait time |', '|---|---|---|---|---|');
    for (const d of s.byDay) {
      lines.push(`| ${d.day} | ${d.runs} | ${fmtMin(d.runMs)} | ${d.foregroundWaits} | ${fmtMin(d.foregroundWaitMs)} |`);
    }
  }
  lines.push('', '## Where to fix', '');
  if (s.kaizen.length === 0) lines.push('Nothing flagged.');
  else for (const k of s.kaizen) lines.push(`- ${k}`);
  return lines.join('\n') + '\n';
}

/** Read, summarize and render in one call — what the tool and the CLI share. */
export async function buildProcessReport(dir: string, days: number, now: number = Date.now()): Promise<string> {
  const events = await readActivityEvents(dir, now - days * 86_400_000);
  return renderProcessReport(summarizeProcess(events), { days });
}

/** Clamp a requested day count to 1..30, defaulting to 7. */
export function clampReportDays(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : PROCESS_REPORT_DEFAULT_DAYS;
  return Math.min(PROCESS_REPORT_MAX_DAYS, Math.max(1, n));
}

// ---------------------------------------------------------------------------
// The tool (§4.3) — read-only, on every engine
// ---------------------------------------------------------------------------

export const processReportSchema: ToolSchema = {
  name: PROCESS_REPORT_TOOL_NAME,
  description:
    'Report how naby\'s own work process went over the last N days, from the activity log: runs and their ' +
    'time, preparation and first-output medians, foreground waits, re-asks, refusals, routing, background ' +
    'jobs, review loops, independent checks, plus a short list of places to fix. Read-only. The result is ' +
    'English Markdown; relay it to the user in their language.',
  parameters: {
    type: 'object',
    properties: {
      days: {
        type: 'number',
        description: `How many days back to measure, ${1}..${PROCESS_REPORT_MAX_DAYS}. Default ${PROCESS_REPORT_DEFAULT_DAYS}.`,
      },
    },
  },
};

/**
 * Build `naby_process_report`. `logDir` is a seam for the spike; the default is
 * the activity log this process writes to, and the tool says so plainly when
 * there is none (logging off, or no home was ever named).
 */
export function buildProcessReportTools(
  logDir: () => string | undefined = () => (isActivityLogEnabled() ? activityLogDir() : undefined),
): { toolSchemas: ToolSchema[]; executors: Record<string, Executor> } {
  const exec: Executor = async (input) => {
    const days = clampReportDays((input as { days?: unknown } | null)?.days);
    const dir = logDir();
    if (!dir) {
      return { content: 'The activity log is turned off (or has no directory), so there is nothing to measure.' };
    }
    try {
      return { content: await buildProcessReport(dir, days) };
    } catch (err) {
      return { content: `Could not read the activity log: ${(err as Error).message}`, isError: true };
    }
  };
  return { toolSchemas: [processReportSchema], executors: { [PROCESS_REPORT_TOOL_NAME]: exec } };
}
