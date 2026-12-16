// src/spikes/spike-todos.ts
//
// The todo list (specs/teams-graph.md §5.3), on BOTH store drivers and through
// the three naby tools. Every database lives under a mkdtemp directory — never
// ~/.naby.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../runtime/store/memory-store.js';
import { SCHEMA_VERSION, SqliteStore } from '../runtime/store/sqlite-store.js';
import type { Store } from '../runtime/store/store.js';
import { buildTodoTools, TODO_ADD_TOOL_NAME, TODO_LIST_TOOL_NAME, TODO_UPDATE_TOOL_NAME } from '../runtime/todo-tools.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });

const dir = mkdtempSync(join(tmpdir(), 'naby-spike-todos-'));

// ---- (m) migration: a v22 database gains the table and keeps its rows ----------
{
  const path = join(dir, 'old.db');
  const first = new SqliteStore({ path });
  first.setSetting('keep.me', 'yes');
  first.close();
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE todos');
  raw.exec('PRAGMA user_version = 22');
  raw.close();
  const reopened = new SqliteStore({ path });
  const { todo } = reopened.addTodo({ title: 'after migration' });
  const ver = (new DatabaseSync(path).prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  record(
    '(m1) v22 -> current: todos and todo_events created, old settings survive, version stamped',
    SCHEMA_VERSION >= 24 && ver === SCHEMA_VERSION && reopened.getSetting('keep.me') === 'yes' && todo.title === 'after migration',
    `version=${ver} setting=${reopened.getSetting('keep.me')}`,
  );
  reopened.close();
}

// ---- (s) the same behaviour on both drivers ------------------------------------
function exercise(label: string, store: Store): void {
  const a = store.addTodo({ title: '  send   the deck  ', dueAt: '2026-12-19', sourceKind: 'teams', sourceRef: 'c1/m1' });
  const again = store.addTodo({ title: 'different words', sourceKind: 'teams', sourceRef: 'c1/m1' });
  record(
    `(${label}1) the same Teams message is filed once; titles are tidied`,
    a.created && !again.created && again.todo.id === a.todo.id && a.todo.title === 'send the deck',
    `created=${a.created}/${again.created} title="${a.todo.title}"`,
  );
  const undated = store.addTodo({ title: 'undated' }).todo;
  const sooner = store.addTodo({ title: 'sooner', dueAt: '2026-12-17' }).todo;
  const badDate = store.addTodo({ title: 'bad date', dueAt: '2026-02-30' }).todo;
  const order = store.listTodos().map((t) => t.title);
  record(
    `(${label}2) open todos sort by due date, undated last; an impossible date is dropped`,
    order[0] === 'sooner' && order[1] === 'send the deck' && order.indexOf('undated') > 1 && badDate.dueAt === undefined,
    order.join(' | '),
  );
  const done = store.updateTodo(sooner.id, { status: 'done' });
  const stillDoneAt = store.updateTodo(sooner.id, { note: 'with a note' })?.doneAt;
  const reopened = store.updateTodo(sooner.id, { status: 'open' });
  record(
    `(${label}3) done stamps doneAt, an edit keeps it, reopening clears it`,
    typeof done?.doneAt === 'number' && stillDoneAt === done?.doneAt && reopened?.doneAt === undefined && reopened?.note === 'with a note',
    `doneAt=${done?.doneAt} kept=${stillDoneAt === done?.doneAt} reopened=${reopened?.doneAt}`,
  );
  store.updateTodo(undated.id, { status: 'dropped' });
  record(
    `(${label}4) status filters: open hides dropped, all shows it; delete removes`,
    !store.listTodos().some((t) => t.id === undated.id) &&
      store.listTodos({ status: 'all' }).some((t) => t.id === undated.id) &&
      store.deleteTodo(undated.id) &&
      !store.getTodo(undated.id),
    `open=${store.listTodos().length} all=${store.listTodos({ status: 'all' }).length}`,
  );
  const cleared = store.updateTodo(a.todo.id, { dueAt: null });
  record(`(${label}5) null clears a due date`, cleared?.dueAt === undefined, `due=${cleared?.dueAt}`);
  // History: every change is a line, kept after deletion.
  const h = store.addTodo({ title: 'hist', actor: 'teams' }).todo;
  store.updateTodo(h.id, { title: 'hist 2', actor: 'naby' });
  store.updateTodo(h.id, { dueAt: '2026-12-20' });
  store.updateTodo(h.id, { status: 'done' });
  store.updateTodo(h.id, { status: 'open' });
  store.deleteTodo(h.id);
  const kinds = store.listTodoEvents(h.id).map((e) => `${e.kind}:${e.actor}`);
  record(
    `(${label}6) a todo keeps its history — created, edited, due, done, reopened, deleted — with who did it`,
    kinds.join(',') === 'created:teams,edited:naby,due:user,done:user,reopened:user,deleted:user',
    kinds.join(','),
  );
}
const sqlite = new SqliteStore({ path: join(dir, 'app.db') });
exercise('s', sqlite);
exercise('mem', new MemoryStore());

// ---- (t) the tools -------------------------------------------------------------
{
  const store = new SqliteStore({ path: join(dir, 'tools.db') });
  const tools = buildTodoTools({ store, cwd: '/work/ds', sessionId: 'sess-1', today: () => '2026-12-16' });
  const run = (name: string, input: unknown) => tools.executors[name]!(input, {} as never);
  const added = await run(TODO_ADD_TOOL_NAME, { title: '버튼 상태 정의 보내기', due: '2026-12-15', source: 'teams:c9/m3' });
  const dup = await run(TODO_ADD_TOOL_NAME, { title: '다시', source: 'teams:c9/m3' });
  const bad = await run(TODO_ADD_TOOL_NAME, { title: 'x', due: 'next friday' });
  record(
    '(t1) add files with the project and source; a second add of the same source is refused politely; a bad date is an error',
    /Added/.test(added.content) && /OVERDUE/.test(added.content) && /from Teams/.test(added.content) &&
      /Already on the todo list/.test(dup.content) && bad.isError === true,
    added.content.split('\n')[1] ?? '',
  );
  const t = store.listTodos()[0]!;
  const listed = await run(TODO_LIST_TOOL_NAME, { thisProject: true });
  const updated = await run(TODO_UPDATE_TOOL_NAME, { id: t.id, status: 'done' });
  const empty = await run(TODO_LIST_TOOL_NAME, {});
  const missing = await run(TODO_UPDATE_TOOL_NAME, { id: 'nope', status: 'done' });
  record(
    '(t2) list shows the id; update closes it; an unknown id is an error',
    listed.content.includes(t.id) && t.projectCwd === '/work/ds' && /\[x\]/.test(updated.content) &&
      /nothing open/.test(empty.content) && missing.isError === true,
    updated.content.split('\n')[1] ?? '',
  );
  const chatTodo = await run(TODO_ADD_TOOL_NAME, { title: 'from chat' });
  record(
    '(t3) a todo naby files in a session is marked as from chat',
    /Added/.test(chatTodo.content) && store.listTodos().some((x) => x.title === 'from chat' && x.sourceKind === 'chat'),
    store.listTodos().map((x) => `${x.title}:${x.sourceKind}`).join(', '),
  );
  store.close();
}
sqlite.close();

console.log('\n=== SPIKE-TODOS — the todo list (teams-graph §5.3) ===\n');
let allPass = true;
for (const c of checks) {
  if (!c.pass) allPass = false;
  console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
  console.log(`        evidence: ${c.evidence}`);
}
console.log(`\nSPIKE-TODOS: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
process.exit(allPass ? 0 : 1);
