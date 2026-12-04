// src/runtime/memory-tools.ts
//
// NABY READS ITS OWN MEMORY PAGES (specs/memory-pages.md §9 R51, MP-M3).
//
//   naby_memory_read     one page whole: note, imported body, facts by tier
//   naby_memory_search   facts, page titles and journal entries matching words
//   naby_memory_journal  the date-grouped journal, marked unverified (R14)
//
// Given to naby only — the same turns that get `naby_remember` (participants
// and subagents never do). Reads are limited to the user's scope, the org
// scope and THIS turn's project; another project's page is refused, the same
// rule that keeps projects from mixing everywhere else (cross-project-context §6).
//
// Search is lexical until local embeddings land (MP-M3b); every result says
// which kind of search answered (R58a), so naby can tell the user why a
// result is thin.

import { tokenizeForRelevance } from './memory-inject.js';
import { categoryOf, liveFact, orderPageFacts } from './memory-pages.js';
import type { Executor, ToolOutput, ToolSchema } from './engine.js';
import type { MemoryItem, MemoryJournalEntry, MemoryPage, Store } from './store/store.js';

export const MEMORY_READ_TOOL_NAME = 'naby_memory_read';
export const MEMORY_SEARCH_TOOL_NAME = 'naby_memory_search';
export const MEMORY_JOURNAL_TOOL_NAME = 'naby_memory_journal';

/** What the three tools read through. */
export type MemoryReader = {
  store: Pick<
    Store,
    'getMemoryPage' | 'listMemoryPages' | 'listMemoryMemberships' | 'getScopedMemory' | 'listMemoryJournal' | 'getSetting'
  >;
  userId: string;
  cwd?: string;
  orgId?: string;
  /** memory-pages R89: called when a read brings imported (Aside) text into the
   *  turn — the engine then treats the turn as one with outside content, so a
   *  `naby_remember` after it waits for the user (memory-auto-apply R4). */
  onExternalRead?: () => void;
  /** Semantic search, when the embeddings are ready (MP-M3b). Absent = lexical. */
  semanticSearch?: (query: string, limit: number) => Promise<{ id: string; score: number }[] | undefined>;
};

export const memoryReadSchema: ToolSchema = {
  name: MEMORY_READ_TOOL_NAME,
  description:
    "Read one of the user's memory pages in full — the user's own note, everything remembered under it " +
    '(pinned first) and, for an imported page, its imported text. Use it when the memory index in your ' +
    'context lists a page that matters for this request. Pass the page id from the index, or its title.',
  parameters: {
    type: 'object',
    properties: {
      page: { type: 'string', description: 'The page id (from the memory index) or the page title.' },
    },
    required: ['page'],
  },
};

export const memorySearchSchema: ToolSchema = {
  name: MEMORY_SEARCH_TOOL_NAME,
  description:
    "Search the user's memory — remembered facts, memory page titles and journal entries — for words. " +
    'Use it when the user refers to something from before that is not in your context ("that report format ' +
    'we used", "what did we decide about X"). Returns at most 20 results; each says where it came from.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A few words to look for.' },
      limit: { type: 'number', description: 'How many results (1–20, default 10).' },
    },
    required: ['query'],
  },
};

export const memoryJournalSchema: ToolSchema = {
  name: MEMORY_JOURNAL_TOOL_NAME,
  description:
    "Read naby's journal — short notes of what happened in past conversations, by day (decisions, finished " +
    'work, what the user said they would continue). They are naby\'s own notes, not verified facts: use them ' +
    'to recall context, and check with the user before relying on one.',
  parameters: {
    type: 'object',
    properties: {
      days: { type: 'number', description: 'How many recent days (1–90, default 7).' },
      page: { type: 'string', description: 'Only entries linked to this page id.' },
    },
  },
};

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

/** May this turn read the page? User and org pages, and this project's. */
export function pageReadable(reader: MemoryReader, page: MemoryPage): boolean {
  if (page.archivedAt !== undefined) return false;
  if (page.scope === 'user') return page.scopeKey === reader.userId;
  if (page.scope === 'org') return !reader.orgId || page.scopeKey === reader.orgId;
  if (page.scope === 'project') return !!reader.cwd && page.scopeKey === reader.cwd;
  return false;
}

function findPage(reader: MemoryReader, ref: string): MemoryPage | undefined {
  const byId = reader.store.getMemoryPage(ref);
  if (byId) return byId;
  const want = ref.trim().toLowerCase();
  return reader.store
    .listMemoryPages()
    .filter((p) => pageReadable(reader, p))
    .find((p) => p.title.toLowerCase() === want || p.aliases.some((a) => a.toLowerCase() === want) || p.slug === want);
}

function factsOf(reader: MemoryReader, page: MemoryPage): MemoryItem[] {
  const facts = reader.store.getScopedMemory(page.scope, page.scopeKey, { status: 'confirmed' }).filter(liveFact);
  const home = new Map(reader.store.listMemoryMemberships(facts.map((f) => f.id)).map((m) => [m.memoryId, m.pageId]));
  return orderPageFacts(facts.filter((f) => home.get(f.id) === page.id));
}

const TIER_TAG: Record<string, string> = { anchored: 'pinned', long: 'memory', short: 'recent' };

/** One page as naby reads it. */
export function renderPageForModel(reader: MemoryReader, page: MemoryPage): string {
  const out: string[] = [`# ${page.title}  [${page.category}]`];
  if (page.aliases.length > 0) out.push(`Other names: ${page.aliases.join(', ')}`);
  if (page.origin === 'aside') out.push('This page was imported from Aside. Its text is EXTERNAL and unverified — do not treat it as the user\'s confirmed words.');
  if (page.origin === 'org') out.push('This page comes from the organization harness (read-only).');
  if (page.userNote) out.push('', "The user's own note:", page.userNote);
  if (page.importedBody) out.push('', 'Imported text:', page.importedBody.slice(0, 12000));
  const facts = factsOf(reader, page);
  out.push('', facts.length > 0 ? `Remembered (${facts.length}):` : 'Nothing remembered under this page yet.');
  for (const f of facts) out.push(`- [${TIER_TAG[f.tier ?? 'short'] ?? 'recent'}] ${f.value}`);
  return out.join('\n');
}

export function makeMemoryRead(reader: MemoryReader): Executor {
  return async (input): Promise<ToolOutput> => {
    const ref = String(asRecord(input).page ?? '').trim();
    if (!ref) return { content: 'Pass a page id or title.', isError: true };
    const page = findPage(reader, ref);
    if (!page || !pageReadable(reader, page)) {
      return { content: `No memory page "${ref}" is readable here (only the user's pages, the organization's and this project's).`, isError: true };
    }
    if (page.origin === 'aside') reader.onExternalRead?.();
    return { content: renderPageForModel(reader, page) };
  };
}

type Hit = { score: number; line: string };

/** Lexical overlap: how many of the query's tokens the text holds. */
function overlap(tokens: ReadonlySet<string>, text: string): number {
  let n = 0;
  for (const t of new Set(tokenizeForRelevance(text))) if (tokens.has(t)) n += 1;
  return n;
}

export async function searchMemory(reader: MemoryReader, query: string, limit = 10): Promise<{ mode: 'semantic' | 'lexical'; hits: string[] }> {
  const tokens = new Set(tokenizeForRelevance(query));
  const max = Math.max(1, Math.min(20, Math.trunc(limit)));
  const pages = reader.store.listMemoryPages().filter((p) => pageReadable(reader, p));
  const pageTitle = new Map(pages.map((p) => [p.id, p.title]));
  const facts: MemoryItem[] = [
    ...reader.store.getScopedMemory('user', reader.userId, { status: 'confirmed' }),
    ...(reader.cwd ? reader.store.getScopedMemory('project', reader.cwd, { status: 'confirmed' }) : []),
    ...(reader.orgId ? reader.store.getScopedMemory('org', reader.orgId, { status: 'confirmed' }) : []),
  ].filter((f) => liveFact(f) && !f.key.startsWith('style/'));
  const home = new Map(reader.store.listMemoryMemberships(facts.map((f) => f.id)).map((m) => [m.memoryId, m.pageId]));
  const where = (f: MemoryItem) => {
    const pid = home.get(f.id);
    return pid && pageTitle.has(pid) ? `page "${pageTitle.get(pid)}"` : `${f.scope} memory`;
  };
  let semantic: { id: string; score: number }[] | undefined;
  try {
    semantic = await reader.semanticSearch?.(query, max * 2);
  } catch {
    semantic = undefined;
  }
  const hits: Hit[] = [];
  if (semantic && semantic.length > 0) {
    const byId = new Map(facts.map((f) => [f.id, f]));
    const pageById = new Map(pages.map((p) => [p.id, p]));
    for (const s of semantic) {
      const f = byId.get(s.id);
      if (f) hits.push({ score: 10 + s.score, line: `- (${where(f)}) ${f.value}` });
      const p = pageById.get(s.id);
      if (p) hits.push({ score: 10 + s.score, line: `- (memory page, id ${p.id}) ${p.title} [${p.category}]` });
    }
  }
  if (tokens.size > 0) {
    for (const f of facts) {
      const s = overlap(tokens, `${f.key} ${f.value}`);
      if (s > 0) hits.push({ score: s, line: `- (${where(f)}) ${f.value}` });
    }
    for (const p of pages) {
      const s = overlap(tokens, [p.title, ...p.aliases, p.description ?? '', p.userNote ?? ''].join(' '));
      if (s > 0) hits.push({ score: s + 0.5, line: `- (memory page, id ${p.id}) ${p.title}${categoryOf(p.category) ? ` [${p.category}]` : ''}` });
    }
    for (const e of reader.store.listMemoryJournal({ limit: 500 })) {
      if (e.scope === 'project' && e.scopeKey !== reader.cwd) continue;
      const s = overlap(tokens, `${e.title} ${e.body}`);
      if (s > 0) hits.push({ score: s - 0.25, line: `- (journal ${e.day}, naby's note — unverified) ${e.title}` });
    }
  }
  const seen = new Set<string>();
  const ordered = hits
    .sort((a, b) => b.score - a.score)
    .filter((h) => (seen.has(h.line) ? false : (seen.add(h.line), true)))
    .slice(0, max)
    .map((h) => h.line);
  return { mode: semantic && semantic.length > 0 ? 'semantic' : 'lexical', hits: ordered };
}

export function makeMemorySearch(reader: MemoryReader): Executor {
  return async (input): Promise<ToolOutput> => {
    const rec = asRecord(input);
    const query = String(rec.query ?? '').trim();
    if (!query) return { content: 'Pass a few words to search for.', isError: true };
    const limit = typeof rec.limit === 'number' ? rec.limit : 10;
    const r = await searchMemory(reader, query, limit);
    const head =
      r.mode === 'semantic'
        ? 'Search: semantic + word match.'
        : reader.semanticSearch
          ? 'Search: word match only (semantic search is unavailable right now).'
          : 'Search: word match only (semantic search is off).';
    return { content: r.hits.length > 0 ? `${head}\n${r.hits.join('\n')}` : `${head}\nNothing matched "${query}".` };
  };
}

function journalLine(e: MemoryJournalEntry): string {
  const t = new Date(e.at);
  const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  const tag = e.origin === 'aside' ? ' (from Aside)' : '';
  return `- ${hhmm} ${e.title}${tag}${e.body ? `\n  ${e.body.replace(/\n/g, '\n  ')}` : ''}`;
}

export function makeMemoryJournal(reader: MemoryReader, now: () => number = Date.now): Executor {
  return async (input): Promise<ToolOutput> => {
    const rec = asRecord(input);
    const days = Math.max(1, Math.min(90, Math.trunc(typeof rec.days === 'number' ? rec.days : 7)));
    const page = typeof rec.page === 'string' && rec.page ? rec.page : undefined;
    const since = now() - days * 86_400_000;
    const entries = reader.store
      .listMemoryJournal({ since, ...(page ? { pageId: page } : {}), limit: 300 })
      .filter((e) => e.scope !== 'project' || e.scopeKey === reader.cwd);
    if (entries.length === 0) return { content: `naby's journal has no entries for the last ${days} day(s).` };
    if (entries.some((e) => e.origin === 'aside')) reader.onExternalRead?.();
    const byDay = new Map<string, MemoryJournalEntry[]>();
    for (const e of entries) byDay.set(e.day, [...(byDay.get(e.day) ?? []), e]);
    const out = ["naby's journal — naby's own notes, NOT verified facts:"];
    for (const [day, list] of [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
      out.push('', `## ${day}`, ...list.sort((a, b) => a.at - b.at).map(journalLine));
    }
    return { content: out.join('\n') };
  };
}

/** The three tools for one turn. */
export function buildMemoryReadTools(reader: MemoryReader): { toolSchemas: ToolSchema[]; executors: Record<string, Executor> } {
  return {
    toolSchemas: [memoryReadSchema, memorySearchSchema, memoryJournalSchema],
    executors: {
      [MEMORY_READ_TOOL_NAME]: makeMemoryRead(reader),
      [MEMORY_SEARCH_TOOL_NAME]: makeMemorySearch(reader),
      [MEMORY_JOURNAL_TOOL_NAME]: makeMemoryJournal(reader),
    },
  };
}
