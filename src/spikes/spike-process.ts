// src/spikes/spike-process.ts
//
// SPIKE-PROCESS — F1 process measurement (specs/process-factory-principles.md §4).
//
// Builds a fixed activity log IN CODE (never the real `~/.naby/logs`) and pins
// every §4.1 metric and every §4.2 kaizen item, plus the reader's two promises
// (out-of-range day files are not read, broken lines are skipped) and the
// tool's registration and read-only classification.
//
// IT WRITES INTO A TEMP HOME. `NABY_HOME` is pointed at a temp directory before
// anything is imported, and `NABY_DB_PATH` is left as the caller set it (a temp
// path) — nothing here opens a store or writes a log line.
//
// Run: npm run spike:process

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmpRoot = mkdtempSync(join(tmpdir(), 'naby-process-'));
if (!process.env.NABY_DB_PATH) process.env.NABY_HOME = tmpRoot;

const {
  readActivityEvents,
  summarizeProcess,
  renderProcessReport,
  buildProcessReportTools,
  classifyReask,
  clampReportDays,
  localDayKey,
  REASK_PATTERNS,
  PROCESS_REPORT_TOOL_NAME,
} = await import('../runtime/process-report.js');
type ActivityEvent = import('../runtime/process-report.js').ActivityEvent;
const { buildToolset, Outbox } = await import('../runtime/tools.js');
const { classifyToolConsequence } = await import('../runtime/checkin.js');

type Check = { name: string; pass: boolean; evidence: string };

function record(checks: Check[], name: string, pass: boolean, evidence: string): void {
  checks.push({ name, pass, evidence });
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/** 09:00 local on a fixed day, so every event lands in one day file. */
const T = new Date(2026, 11, 10, 9, 0, 0).getTime();
const S1 = 's-one';
const S2 = 's-two';

function fixture(): ActivityEvent[] {
  const ev: ActivityEvent[] = [];
  const push = (at: number, kind: string, rest: Record<string, unknown> = {}) => ev.push({ at, kind, ...rest });
  const naby = { agentName: 'naby', agentId: 'agent-persona-builtin' };

  // r1 — chat, S1. prep 2s, first output 1s, one real foreground wait (600s).
  push(T, 'run_started', { runId: 'r1', sessionId: S1, source: 'chat', prompt: 'fix the build' });
  push(T + 2_000, 'turn_started', { runId: 'r1', sessionId: S1, source: 'chat', ...naby });
  push(T + 3_000, 'assistant_text', { runId: 'r1', sessionId: S1, source: 'chat', text: 'On it.', ...naby });
  // counted: naby's own top-level Bash, a long sleep, allowed, ran 600s
  push(T + 4_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b1', toolName: 'Bash', input: { command: 'npm run deploy & sleep 600' }, ...naby });
  push(T + 4_000, 'gate_decision', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b1', toolName: 'Bash', decision: 'allow', ...naby });
  push(T + 604_000, 'tool_result', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b1', toolName: 'Bash', output: 'x'.repeat(50), ...naby });
  // NOT counted: a subagent's sleep (agentToolCallId)
  push(T + 5_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b2', toolName: 'Bash', agentToolCallId: 'task-1', input: { command: 'sleep 600' }, ...naby });
  push(T + 605_000, 'tool_result', { runId: 'r1', sessionId: S1, toolCallId: 'b2', toolName: 'Bash' });
  // NOT counted: a participant's sleep
  push(T + 6_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'participant', toolCallId: 'b3', toolName: 'Bash', agentName: 'aside', input: { command: 'sleep 600' } });
  push(T + 606_000, 'tool_result', { runId: 'r1', sessionId: S1, toolCallId: 'b3', toolName: 'Bash' });
  // NOT counted: a short command
  push(T + 7_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b4', toolName: 'Bash', input: { command: 'ls -la' }, ...naby });
  push(T + 7_100, 'tool_result', { runId: 'r1', sessionId: S1, toolCallId: 'b4', toolName: 'Bash' });
  // NOT a wait (refused): counted as a wait refusal instead
  push(T + 8_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b5', toolName: 'Bash', input: { command: 'for i in $(seq 1 40); do kubectl get pods; sleep 15; done' }, ...naby });
  push(T + 8_000, 'gate_decision', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'b5', toolName: 'Bash', decision: 'deny', reason: 'Waiting in the foreground is not available: this command sleeps or polls (up to about 600s)…', ...naby });
  push(T + 8_001, 'tool_result', { runId: 'r1', sessionId: S1, toolCallId: 'b5', toolName: 'Bash', isError: true });
  // jobs and review loops
  push(T + 9_000, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'j1', toolName: 'naby_start_job', input: { command: 'npm test' }, ...naby });
  push(T + 9_500, 'tool_call', { runId: 'r1', sessionId: S1, source: 'chat', toolCallId: 'l1', toolName: 'naby_review_loop', input: {}, ...naby });
  // guard blocks: g-abc four times (kaizen), g-def once (not)
  for (let i = 0; i < 4; i++) {
    push(T + 10_000 + i, 'gate_decision', { runId: 'r1', sessionId: S1, toolCallId: `g${i}`, toolName: 'Bash', decision: 'deny', reason: 'Blocked by a check the user approved (g-abc): no push to main. Do not try another way…' });
  }
  push(T + 10_010, 'gate_decision', { runId: 'r1', sessionId: S1, toolCallId: 'g9', toolName: 'Bash', decision: 'deny', reason: 'Blocked by a check the user approved (g-def): no rm -rf. Do not try another way…' });
  // an unrelated deny counts as neither
  push(T + 10_020, 'gate_decision', { runId: 'r1', sessionId: S1, toolCallId: 'x1', toolName: 'Bash', decision: 'deny', reason: 'Backgrounding through Bash is not available' });
  push(T + 610_000, 'run_completed', { runId: 'r1', sessionId: S1, source: 'chat', durationMs: 610_000 });

  // a background-job report turn's response in S1 (the response r2 re-asks about)
  push(T + 700_000, 'assistant_text', { runId: 'bj1', sessionId: S1, source: 'background-job', text: 'The deploy finished.', ...naby });
  // a background-job RUN is not a request: ignored, even with a re-ask-like prompt
  push(T + 700_500, 'run_started', { runId: 'bj2', sessionId: S1, source: 'background-job', prompt: '한국어로 보고하라' });
  push(T + 700_900, 'run_completed', { runId: 'bj2', sessionId: S1, source: 'background-job', durationMs: 400 });

  // r2 — telegram, S1, language re-ask after a background-job response. prep 10s, first output 5s.
  push(T + 800_000, 'run_started', { runId: 'r2', sessionId: S1, source: 'telegram', prompt: '한국어로 다시 정리해줘' });
  push(T + 810_000, 'turn_started', { runId: 'r2', sessionId: S1, source: 'telegram', ...naby });
  push(T + 815_000, 'tool_call', { runId: 'r2', sessionId: S1, source: 'telegram', toolCallId: 'm1', toolName: 'naby_memory_read', input: {}, ...naby });
  push(T + 820_000, 'run_completed', { runId: 'r2', sessionId: S1, source: 'telegram', durationMs: 20_000 });

  // r3 — chat, S2, repeat re-ask. prep 12s, first output 3s (thinking).
  push(T + 900_000, 'run_started', { runId: 'r3', sessionId: S2, source: 'chat', prompt: '다시 작성해' });
  push(T + 912_000, 'turn_started', { runId: 'r3', sessionId: S2, source: 'chat', ...naby });
  push(T + 915_000, 'thinking', { runId: 'r3', sessionId: S2, source: 'chat', ...naby });
  push(T + 916_000, 'assistant_text', { runId: 'r3', sessionId: S2, source: 'chat', text: 'Done.', ...naby });
  push(T + 930_000, 'run_completed', { runId: 'r3', sessionId: S2, source: 'chat', durationMs: 30_000 });

  // r4 — chat, S2, language re-ask after a chat response; the run FAILS.
  push(T + 1_000_000, 'run_started', { runId: 'r4', sessionId: S2, source: 'chat', prompt: 'Say that again in English please' });
  push(T + 1_001_000, 'turn_started', { runId: 'r4', sessionId: S2, source: 'chat', ...naby });
  push(T + 1_002_000, 'run_failed', { runId: 'r4', sessionId: S2, source: 'chat' });

  // routing: three routes (one prefetched) and one non-route decision
  push(T + 1_100_000, 'participant_route', { sessionId: S2, decision: 'route', action: 'answer' });
  push(T + 1_100_001, 'participant_route', { sessionId: S2, decision: 'route', action: 'delegate', target: 'aside', prefetched: true });
  push(T + 1_100_002, 'participant_route', { sessionId: S2, decision: 'route', action: 'delegate', target: 'agy' });
  push(T + 1_100_003, 'participant_route', { sessionId: S2, decision: 'propose' });

  // checks and criteria
  push(T + 1_200_000, 'independent_check', { sessionId: S1, verdict: 'PASS', criteria: 4, problems: 0, ms: 50_000 });
  push(T + 1_200_001, 'independent_check', { sessionId: S2, verdict: 'FAIL', criteria: 3, problems: 2, ms: 60_000 });
  push(T + 1_200_002, 'criteria_set', { sessionId: S1, count: 3 });
  push(T + 1_200_003, 'criteria_set', { sessionId: S2, count: 5 });
  return ev;
}

// ---------------------------------------------------------------------------

async function main(): Promise<boolean> {
  const checks: Check[] = [];
  const events = fixture();
  // Shuffle-insensitive: feed the events reversed.
  const s = summarizeProcess([...events].reverse());

  // ---- §4.1 metrics --------------------------------------------------------
  record(checks, '(m1) runs: chat/telegram completed pairs only, failed counted apart',
    s.runs.count === 3 && s.runs.failed === 1, `count=${s.runs.count} failed=${s.runs.failed}`);
  record(checks, '(m2) total run time sums the completed request runs',
    s.runs.totalMs === 660_000, `totalMs=${s.runs.totalMs}`);
  record(checks, '(m3) preparation median: run_started → first turn_started (2s,10s,12s → 10s)',
    s.prepMedianMs === 10_000, `prepMedianMs=${s.prepMedianMs}`);
  record(checks, '(m4) first-output median: first turn → first text/tool/thinking (1s,5s,3s → 3s)',
    s.firstOutputMedianMs === 3_000, `firstOutputMedianMs=${s.firstOutputMedianMs}`);
  record(checks, "(m5) foreground waits: naby's own top-level long Bash only, refused calls excluded",
    s.foregroundWaits.count === 1 && s.foregroundWaits.totalMs === 600_000,
    `count=${s.foregroundWaits.count} totalMs=${s.foregroundWaits.totalMs}`);
  record(checks, '(m6) wait refusals: deny reasons starting "Waiting in the foreground"',
    s.waitRefusals === 1, `waitRefusals=${s.waitRefusals}`);
  record(checks, '(m7) guard blocks: deny reasons starting "Blocked by a check the user approved", by guard id',
    s.guardBlocks.count === 5 && s.guardBlocks.byGuard['g-abc'] === 4 && s.guardBlocks.byGuard['g-def'] === 1,
    JSON.stringify(s.guardBlocks));
  record(checks, '(m8) re-asks: language and repeat, request runs only',
    s.reasks.count === 3 && s.reasks.language === 2 && s.reasks.repeat === 1, JSON.stringify(s.reasks));
  record(checks, '(m9) routing: decision=route counted, prefetched among them',
    s.routing.routed === 3 && s.routing.prefetched === 1, JSON.stringify(s.routing));
  record(checks, '(m10) jobs started and review loops',
    s.jobsStarted === 1 && s.reviewLoops === 1, `jobs=${s.jobsStarted} loops=${s.reviewLoops}`);
  record(checks, '(m11) independent checks by verdict',
    s.independentChecks.pass === 1 && s.independentChecks.fail === 1 && s.independentChecks.other === 0,
    JSON.stringify(s.independentChecks));
  record(checks, '(m12) criteria_set counted', s.criteriaSet === 2, `criteriaSet=${s.criteriaSet}`);
  record(checks, '(m13) per-day rollup carries the runs and the wait',
    s.byDay.length === 1 && s.byDay[0]!.day === localDayKey(T) && s.byDay[0]!.runs === 3 && s.byDay[0]!.foregroundWaitMs === 600_000,
    JSON.stringify(s.byDay));

  // ---- re-ask patterns -----------------------------------------------------
  record(checks, '(p1) the re-ask patterns are one constant with language and repeat lists',
    REASK_PATTERNS.language.length === 3 && REASK_PATTERNS.repeat.length === 1, `${REASK_PATTERNS.language.length}/${REASK_PATTERNS.repeat.length}`);
  record(checks, '(p2) classifyReask: language beats repeat; plain text is neither',
    classifyReask('작업 내용 한국어로 다시 응답 리포트하세요') === 'language' &&
      classifyReask('reply in Korean') === 'language' &&
      classifyReask('다시 정리') === 'repeat' &&
      classifyReask('배포해줘') === undefined,
    'ok');

  // ---- §4.2 kaizen ---------------------------------------------------------
  const k = s.kaizen;
  record(checks, '(k1) foreground waits listed with count and time, flagged as missed by the wait gate',
    k.some((x) => x.startsWith('Foreground waits: 1 command(s), 10.0 min') && x.includes('wait gate missed')), k[0] ?? '');
  record(checks, '(k2) language re-asks split by the previous response source',
    k.some((x) => x.startsWith('Language re-asks: 2') && x.includes('background-job 1') && x.includes('chat 1')),
    k.find((x) => x.startsWith('Language')) ?? '(none)');
  record(checks, '(k3) a guard that blocked more than 3 times is listed; one that blocked once is not',
    k.some((x) => x.includes('g-abc') && x.includes('keeps trying')) && !k.some((x) => x.includes('g-def')),
    k.filter((x) => x.startsWith('Guard')).join(' | ') || '(none)');
  record(checks, '(k4) an independent-check FAIL names the session and the problem count',
    k.some((x) => x.includes('FAIL') && x.includes(S2) && x.includes('2 problem')),
    k.find((x) => x.includes('FAIL')) ?? '(none)');
  record(checks, '(k5) preparation median over 8s is listed',
    k.some((x) => x.startsWith('Median preparation time is 10.0s')), k.find((x) => x.startsWith('Median')) ?? '(none)');
  record(checks, '(k6) exactly those five items', k.length === 5, `items=${k.length}`);

  const quiet = summarizeProcess([]);
  record(checks, '(k7) no events: no items, and the report says nothing was flagged',
    quiet.kaizen.length === 0 && renderProcessReport(quiet).includes('Nothing flagged.'), `items=${quiet.kaizen.length}`);

  // ---- rendering -----------------------------------------------------------
  const md = renderProcessReport(s, { days: 7 });
  record(checks, '(r1) English Markdown with the metric table and the fix list',
    md.startsWith('# Process report (last 7 days)') && md.includes('| Routing decisions | 3 (prefetched 1) |') &&
      md.includes('## Where to fix') && md.includes('- Guard g-abc'),
    md.split('\n').slice(0, 3).join(' / '));

  // ---- reading -------------------------------------------------------------
  const logDir = join(tmpRoot, 'logs');
  mkdirSync(logDir, { recursive: true });
  const today = localDayKey(T);
  const old = new Date(T - 3 * 86_400_000).getTime();
  const lines = events.map((e) => JSON.stringify(e));
  lines.splice(3, 0, '{"at": broken json', '', JSON.stringify({ at: T + 1, kind: 'setting_change', key: 'x' }));
  writeFileSync(join(logDir, `${today}.jsonl`), lines.join('\n') + '\n');
  writeFileSync(join(logDir, `${localDayKey(old)}.jsonl`), JSON.stringify({ at: old, kind: 'run_started', runId: 'old', source: 'chat', prompt: '다시 해' }) + '\n');
  writeFileSync(join(logDir, 'notes.txt'), 'not a log');
  const since = new Date(2026, 11, 10, 0, 0, 0).getTime();
  const read = await readActivityEvents(logDir, since);
  record(checks, '(f1) reader: in-range day files only, broken and unused lines skipped, outputs dropped',
    read.length === events.length && !read.some((e) => e.runId === 'old') && !read.some((e) => 'output' in e),
    `read=${read.length} expected=${events.length}`);
  const fromDisk = summarizeProcess(read);
  record(checks, '(f2) the summary from disk equals the summary from memory',
    JSON.stringify(fromDisk) === JSON.stringify(s), 'compared JSON');
  record(checks, '(f3) a missing directory reads as no events',
    (await readActivityEvents(join(tmpRoot, 'nope'), since)).length === 0, 'ok');

  // ---- the tool ------------------------------------------------------------
  const toolset = buildToolset(new Outbox());
  record(checks, '(t1) naby_process_report is in buildToolset with no sink at all',
    toolset.toolSchemas.some((t) => t.name === PROCESS_REPORT_TOOL_NAME) && typeof toolset.executors[PROCESS_REPORT_TOOL_NAME] === 'function',
    toolset.toolSchemas.map((t) => t.name).join(','));
  record(checks, '(t2) it classifies as an observation (read-only)',
    classifyToolConsequence(PROCESS_REPORT_TOOL_NAME) === 'observation', classifyToolConsequence(PROCESS_REPORT_TOOL_NAME));
  record(checks, '(t3) days clamp to 1..30, default 7',
    clampReportDays(undefined) === 7 && clampReportDays(0) === 1 && clampReportDays(99) === 30 && clampReportDays(3.7) === 3, 'ok');
  const ctx = { toolCall: { toolCallId: 'c', toolName: PROCESS_REPORT_TOOL_NAME, input: {} }, signal: new AbortController().signal };
  const off = buildProcessReportTools(() => undefined).executors[PROCESS_REPORT_TOOL_NAME]!;
  const offOut = await off({}, ctx);
  record(checks, '(t4) with no log directory the tool says logging is off',
    !offOut.isError && offOut.content.includes('turned off'), offOut.content);
  const on = buildProcessReportTools(() => logDir).executors[PROCESS_REPORT_TOOL_NAME]!;
  const onOut = await on({ days: 30 }, ctx);
  record(checks, '(t5) with a directory it returns the report for the requested days',
    !onOut.isError && onOut.content.startsWith('# Process report (last 30 days)'), onOut.content.split('\n')[0]!);

  // ---- Report -------------------------------------------------------------
  console.log('\n=== SPIKE-PROCESS — F1 process measurement ===\n');
  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  console.log(
    `\nSPIKE-PROCESS: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`,
  );
  return allPass;
}

try {
  const ok = await main();
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
