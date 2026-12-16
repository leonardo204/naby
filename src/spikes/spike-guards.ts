// src/spikes/spike-guards.ts — process-factory-principles §5-§7, the pure parts:
// user-approved guards in the gate, completion criteria, and the independent
// checker's role gate, prompt, result parsing and trigger rule.
//
// Run: NABY_DB_PATH=<tmp> npm run spike:guards

export {};

const { realPolicy } = await import('../runtime/policy.js');
const {
  ADD_GUARD_TOOL_NAME,
  REMOVE_GUARD_TOOL_NAME,
  GUARD_REFUSAL_PREFIX,
  buildGuardTools,
  readGuards,
  validateGuard,
} = await import('../runtime/guards.js');
const {
  buildCriteriaTool,
  readCriteria,
  checkerRefusal,
  buildCheckerPrompt,
  parseCheckResult,
  shouldAutoCheck,
  readCheckMinFiles,
} = await import('../runtime/independent-check.js');

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
function record(name: string, pass: boolean, evidence: string) {
  checks.push({ name, pass, evidence });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}\n        evidence: ${evidence}`);
}

function memStore() {
  const m = new Map<string, string>();
  return { getSetting: (k: string) => m.get(k), setSetting: (k: string, v: string) => void m.set(k, v) };
}
const bash = (command: string, extra: Record<string, unknown> = {}) =>
  ({ toolCallId: 'c', toolName: 'Bash', input: { command }, ...extra }) as never;

// ---- guards ----------------------------------------------------------------
{
  const store = memStore();
  const logs: string[] = [];
  const tools = buildGuardTools(store, (k) => logs.push(k));
  const add = tools.executors[ADD_GUARD_TOOL_NAME]!;
  const bad = await add({ tool: 'Bash', pattern: '.*', reason: 'x' }, {} as never);
  record('(g1) a pattern that matches an empty input is refused', bad.isError === true && /empty input/.test(bad.content), bad.content);
  const broken = validateGuard({ tool: 'Bash', pattern: '(', reason: 'x' });
  record('(g2) a pattern that does not compile is refused', broken.problems.some((p) => /compile/.test(p)), broken.problems.join('; '));
  const ok = await add({ tool: 'Bash', pattern: 'git\\s+push\\b.*\\bmain\\b', reason: 'no direct push to main', correction: 'said twice' }, {} as never);
  const guards = readGuards(store);
  record('(g3) a valid guard is stored and logged', !ok.isError && guards.length === 1 && logs.includes('guard_added'), ok.content);

  const permissive = realPolicy({
    rules: [{ toolPattern: 'Bash', effect: 'allow', scope: 'user' }] as never,
    fallback: () => ({ behavior: 'allow' }) as never,
    guards: () => readGuards(store),
  });
  const blocked = await permissive(bash('git push origin main'));
  const other = await permissive(bash('git push origin feature/x'));
  record(
    '(g4) the guard refuses a matching call even under an allow-rule, and only that call',
    blocked.behavior === 'deny' && (blocked as { reason: string }).reason.startsWith(GUARD_REFUSAL_PREFIX) && other.behavior === 'allow',
    `match=${blocked.behavior} other=${other.behavior}`,
  );
  record(
    '(g5) a guard refusal is a SAFETY refusal (no capability tag)',
    blocked.behavior === 'deny' && (blocked as { refusal?: string }).refusal === undefined,
    `refusal=${(blocked as { refusal?: string }).refusal}`,
  );
  const sub = await permissive(bash('git push origin main', { subagent: { agentId: 'a' } }));
  record('(g6) a subagent is held to the same guard', sub.behavior === 'deny', `behavior=${sub.behavior}`);

  let asked = 0;
  const withAsk = realPolicy({
    rules: [{ toolPattern: '*', effect: 'allow', scope: 'user' }] as never,
    fallback: () => ({ behavior: 'allow' }) as never,
    requestApproval: async () => {
      asked++;
      return { behavior: 'allow' } as never;
    },
  });
  await withAsk({ toolCallId: 'a', toolName: ADD_GUARD_TOOL_NAME, input: {} } as never);
  await withAsk({ toolCallId: 'r', toolName: REMOVE_GUARD_TOOL_NAME, input: {} } as never);
  // The same call under the Agent SDK's MCP name must ask too.
  await withAsk({ toolCallId: 'm', toolName: `mcp__nabytools__${REMOVE_GUARD_TOOL_NAME}`, input: {} } as never);
  record('(g7) adding and removing a guard always ask the user, whatever the rules say — MCP-prefixed names included', asked === 3, `asked=${asked}`);
  const noBridge = realPolicy({ rules: [] as never, fallback: () => ({ behavior: 'allow' }) as never });
  const refused = await noBridge({ toolCallId: 'a', toolName: REMOVE_GUARD_TOOL_NAME, input: { id: 'x' } } as never);
  record('(g8) with nobody to ask, changing a guard is refused', refused.behavior === 'deny', `behavior=${refused.behavior}`);

  const remove = tools.executors[REMOVE_GUARD_TOOL_NAME]!;
  await remove({ id: guards[0]!.id }, {} as never);
  record('(g9) removing by id deletes the guard', readGuards(store).length === 0 && logs.includes('guard_removed'), `left=${readGuards(store).length}`);

  const pathStore = memStore();
  const t2 = buildGuardTools(pathStore);
  await t2.executors[ADD_GUARD_TOOL_NAME]!({ tool: 'Write', pattern: '\\.env$', reason: 'never write .env' }, {} as never);
  const pol = realPolicy({ rules: [] as never, fallback: () => ({ behavior: 'allow' }) as never, guards: () => readGuards(pathStore) });
  const w = await pol({ toolCallId: 'w', toolName: 'Write', input: { file_path: '/p/.env', content: 'A=1' } } as never);
  const w2 = await pol({ toolCallId: 'w', toolName: 'Write', input: { file_path: '/p/env.md', content: '.env' } } as never);
  record('(g10) file-write guards match the PATH, not the content', w.behavior === 'deny' && w2.behavior === 'allow', `env=${w.behavior} other=${w2.behavior}`);
}

// ---- criteria ----------------------------------------------------------------
{
  const store = memStore();
  const t = buildCriteriaTool(store, 's1');
  const empty = await t.executor({ criteria: [] }, {} as never);
  const tooMany = await t.executor({ criteria: Array.from({ length: 9 }, (_, i) => `c${i}`) }, {} as never);
  const ok = await t.executor({ criteria: ['tests pass (check: npm test)', 'button visible (check: screenshot)'] }, {} as never);
  const stored = readCriteria(store, 's1');
  record(
    '(c1) criteria are validated (1..8) and stored per session',
    empty.isError === true && tooMany.isError === true && !ok.isError && stored?.criteria.length === 2 && readCriteria(store, 's2') === undefined,
    `stored=${JSON.stringify(stored?.criteria)}`,
  );
}

// ---- independent check -------------------------------------------------------
{
  const refusals = [
    checkerRefusal({ toolName: 'Edit', input: { file_path: 'a' } }),
    checkerRefusal({ toolName: 'Write', input: {} }),
    checkerRefusal({ toolName: 'Bash', input: { command: 'git commit -am x' } }),
    checkerRefusal({ toolName: 'Bash', input: { command: 'rm -rf dist' } }),
    checkerRefusal({ toolName: 'Bash', input: { command: 'npm publish' } }),
  ];
  const allowed = [
    checkerRefusal({ toolName: 'Bash', input: { command: 'npm test && npm run typecheck' } }),
    checkerRefusal({ toolName: 'Bash', input: { command: 'git diff HEAD~1 --stat' } }),
    checkerRefusal({ toolName: 'Read', input: { file_path: 'a' } }),
  ];
  record(
    '(v1) the checker cannot edit, rewrite history, bulk-delete or publish — and can read, diff and run checks',
    refusals.every(Boolean) && allowed.every((r) => r === undefined),
    `refused=${refusals.filter(Boolean).length}/5 allowed=${allowed.filter((r) => r === undefined).length}/3`,
  );

  const prompt = buildCheckerPrompt({ request: 'add search', criteria: ['a', 'b'], files: ['src/a.ts'] });
  record(
    '(v2) the checker prompt carries request, criteria and files, and withholds the builder\'s report',
    /add search/.test(prompt) && /1\. a\n2\. b/.test(prompt) && /src\/a\.ts/.test(prompt) && /not given their report/.test(prompt),
    `${prompt.length} chars`,
  );

  const pass = parseCheckResult('ran tests.\n{"verdict":"PASS","criteria":[{"n":1,"met":true,"evidence":"npm test: 12/12 {ok}"}],"problems":[]}');
  const none = parseCheckResult('I looked and it seems fine.');
  const liar = parseCheckResult('{"verdict":"PASS","criteria":[{"n":1,"met":false,"evidence":"no test"}],"problems":[]}');
  const lastWins = parseCheckResult('{"verdict":"FAIL","criteria":[],"problems":["x"]} then {"verdict":"PASS","criteria":[],"problems":[]}');
  record(
    '(v3) results parse; no verdict is a FAIL; a PASS with an unmet criterion is a FAIL; the last verdict wins',
    pass.verdict === 'PASS' && pass.criteria[0]?.evidence.includes('{ok}') === true && none.verdict === 'FAIL' && liar.verdict === 'FAIL' && lastWins.verdict === 'PASS',
    `pass=${pass.verdict} none=${none.verdict} liar=${liar.verdict} last=${lastWins.verdict}`,
  );

  const base = { source: 'chat', filesWritten: 5, minFiles: 5, hasProject: true, canMutate: true, ok: true, aborted: false, alreadyRequested: false };
  const cases: Array<[Partial<typeof base>, boolean]> = [
    [{}, true],
    [{ filesWritten: 4 }, false],
    [{ source: 'background-job' }, false],
    [{ source: 'telegram' }, true],
    [{ minFiles: 0 }, false],
    [{ canMutate: false }, false],
    [{ aborted: true }, false],
    [{ ok: false }, false],
    [{ alreadyRequested: true }, false],
  ];
  const wrong = cases.filter(([d, want]) => shouldAutoCheck({ ...base, ...d }) !== want);
  record(
    '(v4) the automatic check starts only for a finished chat/telegram run with >= minFiles files and never from a report turn',
    wrong.length === 0,
    wrong.length ? `wrong: ${wrong.map(([d]) => JSON.stringify(d)).join(' ')}` : `${cases.length} cases`,
  );
  const s = memStore();
  const def = readCheckMinFiles(s);
  s.setSetting('independentCheck.minFiles', '0');
  record('(v5) minFiles defaults to 5 and 0 turns it off', def === 5 && readCheckMinFiles(s) === 0, `default=${def}`);
}

const failed = checks.filter((c) => !c.pass);
console.log(`\nSPIKE-GUARDS: ${failed.length === 0 ? 'ALL PASS' : `${failed.length} FAILED`} (${checks.length - failed.length}/${checks.length})`);
process.exit(failed.length === 0 ? 0 : 1);
