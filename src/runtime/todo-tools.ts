// src/runtime/todo-tools.ts
//
// THE TODO LIST AS NABY SEES IT (specs/teams-graph.md §5.3).
//
// A checkable list the user and naby share. The user ticks items in the sidebar;
// naby adds what it hears ("I'll send it Friday"), lists what is open when asked
// or when briefing, and closes what the user says is finished. Three tools, all
// on naby's own store — nothing leaves the machine — so none of them is asked.
//
// WHY ITS OWN TABLE AND NOT A MEMORY PAGE. A memory is a fact about the user; a
// todo is a piece of work with a state. Briefings ask "what is open and due
// soon", the sidebar asks "tick this", and Teams extraction asks "did I already
// file this message" — three questions a memory page answers badly and a row
// with (status, due_at, source_ref) answers directly. (User decision 2026-12-16.)

import type { Executor, ToolOutput, ToolSchema } from './engine.js';
import { normalizeTodoDue, type Store, type Todo, type TodoSourceKind, type TodoStatus } from './store/store.js';

export const TODO_ADD_TOOL_NAME = 'naby_todo_add';
export const TODO_LIST_TOOL_NAME = 'naby_todo_list';
export const TODO_UPDATE_TOOL_NAME = 'naby_todo_update';

export type TodoToolOptions = {
  store: Pick<Store, 'addTodo' | 'listTodos' | 'getTodo' | 'updateTodo'>;
  /** The open project, recorded on todos added in this turn. */
  cwd?: string;
  /** This session, recorded as the source of a todo naby files from chat. */
  sessionId?: string;
  /** Today as `YYYY-MM-DD`, injectable for tests. */
  today?: () => string;
};

export const todoAddSchema: ToolSchema = {
  name: TODO_ADD_TOOL_NAME,
  description:
    "Add an item to the user's todo list (shown in the sidebar, where they tick it off). Use it when the user " +
    'asks you to remember to do something, or commits to something ("I\'ll send it Friday"). One short line per ' +
    'item; put detail in `note`. Give `due` as YYYY-MM-DD when a date was said — resolve "Friday" against today. ' +
    'Do not add things YOU will do in this turn.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'One short line, in the language the user used.' },
      note: { type: 'string', description: 'Optional detail: context, who asked, a link.' },
      due: { type: 'string', description: 'Optional due date, YYYY-MM-DD.' },
      source: {
        type: 'string',
        description:
          'Optional. For an item taken from a Teams message, "teams:<chatId>/<messageId>" — the same message is never filed twice.',
      },
    },
    required: ['title'],
  },
};

export const todoListSchema: ToolSchema = {
  name: TODO_LIST_TOOL_NAME,
  description:
    "List the user's todos: open ones by due date (overdue and today first), or finished ones. Use it when the " +
    'user asks what is left, before a briefing, or to find the id of an item to update.',
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['open', 'done', 'all'], description: "Default 'open'." },
      thisProject: { type: 'boolean', description: 'Only todos filed from the open project.' },
      limit: { type: 'number', description: 'Default 30.' },
    },
  },
};

export const todoUpdateSchema: ToolSchema = {
  name: TODO_UPDATE_TOOL_NAME,
  description:
    'Change one todo by id (from naby_todo_list): mark it done or dropped, reopen it, change its title, note or due ' +
    'date. Mark an item done only when the user says it is done.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      status: { type: 'string', enum: ['open', 'done', 'dropped'] },
      title: { type: 'string' },
      note: { type: 'string', description: 'Replaces the note. An empty string clears it.' },
      due: { type: 'string', description: 'YYYY-MM-DD, or an empty string to clear.' },
    },
    required: ['id'],
  },
};

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Parse a `source` argument into the stored (kind, ref) pair. */
export function parseTodoSource(raw: unknown): { kind: TodoSourceKind; ref: string } | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(teams|chat):(.+)$/.exec(raw.trim());
  if (!m || !m[2]!.trim()) return undefined;
  return { kind: m[1] as TodoSourceKind, ref: m[2]!.trim() };
}

/** One line per todo, with the id naby needs to update it. */
export function todoLine(t: Todo, today: string): string {
  const box = t.status === 'done' ? '[x]' : t.status === 'dropped' ? '[-]' : '[ ]';
  let due = '';
  if (t.dueAt) {
    const tag = t.status === 'open' && t.dueAt < today ? ' OVERDUE' : t.status === 'open' && t.dueAt === today ? ' TODAY' : '';
    due = ` (due ${t.dueAt}${tag})`;
  }
  const from = t.sourceKind === 'teams' ? ' [from Teams]' : '';
  const note = t.note ? `\n    ${t.note.replace(/\n/g, '\n    ')}` : '';
  return `- ${box} ${t.title}${due}${from} — id ${t.id}${note}`;
}

export function makeTodoAdd(opts: TodoToolOptions): Executor {
  return async (input): Promise<ToolOutput> => {
    const rec = asRecord(input);
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!title) return { content: 'Give the todo a short title.', isError: true };
    const dueRaw = typeof rec.due === 'string' ? rec.due.trim() : '';
    const due = dueRaw ? normalizeTodoDue(dueRaw) : undefined;
    if (dueRaw && !due) return { content: `"${dueRaw}" is not a date. Use YYYY-MM-DD.`, isError: true };
    const source = parseTodoSource(rec.source);
    const { todo, created } = opts.store.addTodo({
      actor: 'naby',
      title,
      ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note } : {}),
      ...(due ? { dueAt: due } : {}),
      sourceKind: source?.kind ?? (opts.sessionId ? 'chat' : 'manual'),
      ...(source ? { sourceRef: source.ref } : {}),
      ...(opts.cwd ? { projectCwd: opts.cwd } : {}),
    });
    const today = (opts.today ?? localToday)();
    return {
      content: created
        ? `Added to the todo list:\n${todoLine(todo, today)}`
        : `Already on the todo list (same source), not added again:\n${todoLine(todo, today)}`,
    };
  };
}

export function makeTodoList(opts: TodoToolOptions): Executor {
  return async (input): Promise<ToolOutput> => {
    const rec = asRecord(input);
    const status = rec.status === 'done' || rec.status === 'all' ? rec.status : 'open';
    const limit = typeof rec.limit === 'number' && rec.limit > 0 ? Math.min(200, Math.floor(rec.limit)) : 30;
    const todos = opts.store.listTodos({
      status,
      ...(rec.thisProject === true && opts.cwd ? { projectCwd: opts.cwd } : {}),
      limit,
    });
    if (todos.length === 0) {
      return { content: status === 'open' ? 'The todo list has nothing open.' : 'No todos match.' };
    }
    const today = (opts.today ?? localToday)();
    return { content: [`Todos (${status}, today is ${today}):`, ...todos.map((t) => todoLine(t, today))].join('\n') };
  };
}

export function makeTodoUpdate(opts: TodoToolOptions): Executor {
  return async (input): Promise<ToolOutput> => {
    const rec = asRecord(input);
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || !opts.store.getTodo(id)) {
      return { content: `No todo with id "${id}". Call ${TODO_LIST_TOOL_NAME} for ids.`, isError: true };
    }
    let dueAt: string | null | undefined;
    if (typeof rec.due === 'string') {
      if (!rec.due.trim()) dueAt = null;
      else {
        dueAt = normalizeTodoDue(rec.due);
        if (!dueAt) return { content: `"${rec.due}" is not a date. Use YYYY-MM-DD.`, isError: true };
      }
    }
    const status: TodoStatus | undefined =
      rec.status === 'open' || rec.status === 'done' || rec.status === 'dropped' ? rec.status : undefined;
    const todo = opts.store.updateTodo(id, {
      actor: 'naby',
      ...(status ? { status } : {}),
      ...(typeof rec.title === 'string' && rec.title.trim() ? { title: rec.title } : {}),
      ...(typeof rec.note === 'string' ? { note: rec.note.trim() ? rec.note : null } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
    });
    if (!todo) return { content: `No todo with id "${id}".`, isError: true };
    return { content: `Updated:\n${todoLine(todo, (opts.today ?? localToday)())}` };
  };
}

/** The three tools for one turn. */
export function buildTodoTools(opts: TodoToolOptions): { toolSchemas: ToolSchema[]; executors: Record<string, Executor> } {
  return {
    toolSchemas: [todoAddSchema, todoListSchema, todoUpdateSchema],
    executors: {
      [TODO_ADD_TOOL_NAME]: makeTodoAdd(opts),
      [TODO_LIST_TOOL_NAME]: makeTodoList(opts),
      [TODO_UPDATE_TOOL_NAME]: makeTodoUpdate(opts),
    },
  };
}
