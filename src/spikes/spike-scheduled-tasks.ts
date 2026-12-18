// src/spikes/spike-scheduled-tasks.ts
//
// SPIKE-SCHEDULED-TASKS — the runtime's half of specs/scheduled-tasks.md.
//
//   (s) The store: both drivers keep a task's JSON and its device as given,
//       keep `createdAt` across a replace, and the v27 table survives reopening.
//   (m) Moving a project's folder moves its tasks' `cwd` with it.
//   (p) The policy: making or changing a task asks every time — an `allow` rule
//       does not skip it — and a turn nobody can be asked in is refused. Listing
//       is not touched.
//
// The scheduler itself (the tick, missed runs, offline) is the shell's and is
// tested there: scheduledTaskRules.test.ts, scheduledTaskManager.test.ts.
//
// Run: npm run spike:scheduled-tasks

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../runtime/store/memory-store.js';
import { SCHEMA_VERSION, SqliteStore } from '../runtime/store/sqlite-store.js';
import type { Store } from '../runtime/store/store.js';
import { realPolicy } from '../runtime/policy.js';
import type { GateDecision, ToolCall } from '../runtime/engine.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
function record(name: string, pass: boolean, evidence: string): void {
  checks.push({ name, pass, evidence });
}

const dir = mkdtempSync(join(tmpdir(), 'naby-spike-sched-'));
const dbPath = join(dir, 'app.db');

// ---- (s) the store ---------------------------------------------------------
function storeChecks(label: string, store: Store): void {
  const data = JSON.stringify({ cwd: '/work/alpha', message: 'weekly summary', type: 'cron', cron: '0 9 * * 1' });
  const first = store.putScheduledTask({ id: 'task-1', data, runOn: 'dev-a', createdAt: 1000 });
  const replaced = store.putScheduledTask({ id: 'task-1', data: data.replace('weekly', 'daily'), runOn: null });
  store.putScheduledTask({ id: 'task-2', data: '{}', createdAt: 2000 });
  const listed = store.listScheduledTasks();
  record(
    `(s1:${label}) a task round-trips; a replace keeps createdAt and can clear the device`,
    first.runOn === 'dev-a' &&
      replaced.createdAt === 1000 &&
      replaced.runOn === null &&
      JSON.parse(store.getScheduledTask('task-1')!.data).message === 'daily summary' &&
      listed.map((r) => r.id).join(',') === 'task-1,task-2',
    `${listed.map((r) => `${r.id}@${r.createdAt}/${r.runOn}`).join(', ')}`,
  );
  record(
    `(s2:${label}) delete removes one task and says whether it existed`,
    store.deleteScheduledTask('task-2') === true && store.deleteScheduledTask('task-2') === false && store.listScheduledTasks().length === 1,
    `${store.listScheduledTasks().length} left`,
  );
}
storeChecks('memory', new MemoryStore());
{
  const s = new SqliteStore({ path: dbPath });
  storeChecks('sqlite', s);
  s.close();
  const reopened = new SqliteStore({ path: dbPath });
  const ver = (new DatabaseSync(dbPath).prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  record(
    '(s3) schema v27: the table exists after reopening, with what was written',
    SCHEMA_VERSION === 27 && ver === 27 && reopened.getScheduledTask('task-1')?.runOn === null,
    `SCHEMA_VERSION=${SCHEMA_VERSION}, user_version=${ver}`,
  );

  // ---- (m) a moved project takes its tasks along -----------------------------
  reopened.upsertProject('/work/alpha');
  reopened.putScheduledTask({ id: 'task-other', data: JSON.stringify({ cwd: '/work/beta' }) });
  reopened.putScheduledTask({ id: 'task-broken', data: 'not json' });
  reopened.syncMoveProject('/work/alpha', '/work/alpha-moved');
  const moved = JSON.parse(reopened.getScheduledTask('task-1')!.data) as { cwd: string; message: string };
  const other = JSON.parse(reopened.getScheduledTask('task-other')!.data) as { cwd: string };
  record(
    '(m1) moving a project folder moves its tasks, and only its tasks; a broken row is left alone',
    moved.cwd === '/work/alpha-moved' && moved.message === 'daily summary' && other.cwd === '/work/beta' &&
      reopened.getScheduledTask('task-broken')?.data === 'not json',
    `task-1 → ${moved.cwd}, task-other → ${other.cwd}`,
  );
  reopened.close();
}

// ---- (p) the policy -------------------------------------------------------
const call = (toolName: string): ToolCall => ({ toolCallId: `c-${toolName}`, toolName, input: { id: 'task-1' } });
const allowAll = { id: 'r', scope: 'user' as const, scopeKey: '', toolPattern: '*', effect: 'allow' as const, createdAt: 0, updatedAt: 0 };
const asked: string[] = [];
const withPerson = realPolicy({
  rules: [allowAll],
  fallback: async () => ({ behavior: 'allow' }),
  requestApproval: async (c): Promise<GateDecision> => {
    asked.push(c.toolName);
    return { behavior: 'allow' };
  },
});
const nobody = realPolicy({ rules: [allowAll], fallback: async () => ({ behavior: 'allow' }) });

for (const name of ['naby_schedule_create', 'naby_schedule_update', 'mcp__nabytools__naby_schedule_create']) {
  await withPerson(call(name));
}
await withPerson(call('naby_schedule_list'));
await withPerson(call('naby_schedule_done'));
record(
  '(p1) create and update ask even under an allow-everything rule (bare and MCP-prefixed); list and done do not',
  asked.join(',') === 'naby_schedule_create,naby_schedule_update,mcp__nabytools__naby_schedule_create',
  `asked: ${asked.join(', ')}`,
);
const refused = await nobody(call('naby_schedule_create'));
const listed = await nobody(call('naby_schedule_list'));
record(
  '(p2) with nobody to ask (a scheduled turn), create is refused; list still runs',
  refused.behavior === 'deny' && /approval/.test(refused.reason ?? '') && listed.behavior === 'allow',
  `create: ${refused.behavior}, list: ${listed.behavior}`,
);

console.log('\n=== SPIKE-SCHEDULED-TASKS — store, folder move, policy (scheduled-tasks §2) ===\n');
let allPass = true;
for (const c of checks) {
  if (!c.pass) allPass = false;
  console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
  console.log(`        evidence: ${c.evidence}`);
}
console.log(`\nSPIKE-SCHEDULED-TASKS: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
process.exit(allPass ? 0 : 1);
