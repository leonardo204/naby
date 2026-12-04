// src/runtime/memory-pages-inject.ts
//
// THE TURN'S MEMORY BLOCK, PAGE-SHAPED (specs/memory-pages.md §9, MP-M3).
//
// Once the facts have been filed into pages (the one-time migration has run),
// naby's turn reads its memory in four parts instead of one ranked list:
//
//   1. the two BRIEFS — `나` and `나비 작업 방식` — chosen by code (§6), each
//      inside its own cap (`readBriefCap`), every turn;
//   2. the user's own NOTES on those two pages and on this project's page;
//   3. an INDEX of pages that look relevant to this turn (title, category,
//      size) — naby reads one whole with `naby_memory_read`;
//   4. the RELEVANT FACTS the existing ranking picks from what is left, inside
//      the turn's ordinary budget (project-anchored rows still lead it).
//
// What stays exactly as it was:
//   * a participant's narrowed read (`query.scopes`) uses the old block;
//   * before the migration has run, the old block;
//   * nothing to inject → the system prompt is byte-for-byte unchanged.
//
// A separate module so memory-inject.ts and memory-pages.ts do not import
// each other.

import {
  DEFAULT_USER_ID,
  estimateTokens,
  gatherCandidates,
  renderMemoryLine,
  retrieveForInjection,
  selectMemoryForInjection,
  tokenizeForRelevance,
  composeSystemWithMemory,
} from './memory-inject.js';
import { briefLineText, computeBrief, MEMORY_PAGES_MIGRATED_KEY, readBriefCap } from './memory-pages.js';
import type { InjectedMemory, MemoryInjectionQuery, MemoryItem, MemoryPage, Store } from './store/store.js';

/** At most this many pages in the index (§9 part 3). */
export const PAGE_INDEX_MAX = 10;
/** A page whose embedding is at least this close to the turn joins the index
 *  (bekko cosine: related ≈ 0.3–0.45, unrelated ≈ 0.1–0.2). */
export const PAGE_SEMANTIC_MIN = 0.32;

export type PagedMemory = InjectedMemory & {
  pages: {
    me: MemoryItem[];
    agent: MemoryItem[];
    briefTokens: number;
    notes: { label: 'me' | 'agent' | 'project'; title: string; text: string }[];
    index: { id: string; title: string; category: string; facts: number; origin: MemoryPage['origin'] }[];
    /** How many of `items` (after the brief items) are the ranked tail's
     *  anchored rows — the old block's own `anchored` count. */
    tailAnchored: number;
    /** Where the brief items end inside `items`. */
    briefCount: number;
  };
};

export function isPagedMemory(m: InjectedMemory): m is PagedMemory {
  return 'pages' in m && !!(m as PagedMemory).pages;
}

/** Pages mode applies to naby's own (unscoped) read once the migration ran. */
export function pagesInjectionApplies(store: Store, query: MemoryInjectionQuery): boolean {
  if (query.scopes !== undefined) return false;
  try {
    return !!store.getSetting(MEMORY_PAGES_MIGRATED_KEY);
  } catch {
    return false;
  }
}

function pageMatches(page: MemoryPage, tokens: ReadonlySet<string>): boolean {
  if (tokens.size === 0) return false;
  const text = [page.title, ...page.aliases, page.description ?? ''].join(' ');
  return tokenizeForRelevance(text).some((t) => tokens.has(t));
}

/**
 * Gather + select the page-shaped block. Falls back to the old ranked list
 * when pages mode does not apply.
 */
export function retrievePagedInjection(
  store: Store,
  query: MemoryInjectionQuery,
  opts?: { userId?: string; orgId?: string; now?: number },
): InjectedMemory {
  if (!pagesInjectionApplies(store, query)) return retrieveForInjection(store, query, opts);
  const now = opts?.now ?? Date.now();
  const userId = opts?.userId ?? DEFAULT_USER_ID;
  const candidates = gatherCandidates(store, query, opts);
  const userFacts = candidates.filter((c) => c.scope === 'user' && c.scopeKey === userId);
  const modes = new Map(store.listMemoryMemberships(userFacts.map((f) => f.id)).map((m) => [m.memoryId, m.brief]));
  const cap = readBriefCap(store);
  const me = computeBrief('me', userFacts, modes, cap);
  const agent = computeBrief('agent', userFacts, modes, cap);
  const briefItems = [...me.lines, ...agent.lines].map((l) => l.item);
  const briefIds = new Set(briefItems.map((i) => i.id));

  // Part 4: the ordinary ranking over what is left, inside the ordinary budget.
  const tail = selectMemoryForInjection(
    candidates.filter((c) => !briefIds.has(c.id)),
    query.tokenBudget,
    query.queryText,
    now,
    query.semanticScores,
  );

  // Part 2: the user's notes on the fixed pages and this project's page.
  const notes: PagedMemory['pages']['notes'] = [];
  const pages = store.listMemoryPages();
  for (const p of pages) {
    if (!p.userNote) continue;
    if ((p.category === 'me' || p.category === 'agent') && p.scope === 'user') {
      notes.push({ label: p.category, title: p.title, text: p.userNote });
    } else if (p.category === 'projects' && p.slug === 'project' && query.cwd && p.scopeKey === query.cwd) {
      notes.push({ label: 'project', title: p.title, text: p.userNote });
    }
  }

  // Part 3: the index — pages owning a fact the tail picked, or matching the
  // turn's words; user, this project and org pages only; never the two fixed
  // pages (they are the briefs).
  const tokens = new Set(tokenizeForRelevance(query.queryText ?? ''));
  const inScope = (p: MemoryPage) =>
    p.scope === 'user' || p.scope === 'org' || (p.scope === 'project' && !!query.cwd && p.scopeKey === query.cwd);
  const memberships = new Map(
    store.listMemoryMemberships(candidates.map((c) => c.id)).map((m) => [m.memoryId, m.pageId]),
  );
  const factCount = new Map<string, number>();
  for (const c of candidates) {
    const pid = memberships.get(c.id);
    if (pid) factCount.set(pid, (factCount.get(pid) ?? 0) + 1);
  }
  const tailPages = new Set(tail.items.map((i) => memberships.get(i.id)).filter((x): x is string => !!x));
  const index = pages
    .filter((p) => inScope(p) && p.category !== 'me' && p.category !== 'agent')
    .filter((p) => tailPages.has(p.id) || pageMatches(p, tokens) || (query.semanticScores?.get(p.id) ?? 0) >= PAGE_SEMANTIC_MIN)
    .sort((a, b) => Number(tailPages.has(b.id)) - Number(tailPages.has(a.id)) || (factCount.get(b.id) ?? 0) - (factCount.get(a.id) ?? 0))
    .slice(0, PAGE_INDEX_MAX)
    .map((p) => ({ id: p.id, title: p.title, category: p.category, facts: factCount.get(p.id) ?? 0, origin: p.origin }));

  const paged: PagedMemory = {
    items: [...briefItems, ...tail.items],
    tokensUsed: tail.tokensUsed,
    droppedForBudget: tail.droppedForBudget,
    pages: {
      me: me.lines.map((l) => l.item),
      agent: agent.lines.map((l) => l.item),
      briefTokens: me.tokens + agent.tokens,
      notes,
      index,
      tailAnchored: tail.anchored ?? 0,
      briefCount: briefItems.length,
    },
  };
  return paged;
}

/** The page-shaped block as text, or undefined when there is nothing. */
export function renderPagedMemory(m: PagedMemory): string | undefined {
  const { me, agent, notes, index, tailAnchored, briefCount } = m.pages;
  const tail = m.items.slice(briefCount);
  if (me.length + agent.length + notes.length + index.length + tail.length === 0) return undefined;
  const out: string[] = ['Remembered context about this user (apply where it fits; do not mention this block):'];
  const noteOf = (label: 'me' | 'agent' | 'project') => notes.find((n) => n.label === label);
  if (me.length > 0 || noteOf('me')) {
    out.push('', 'About the user — always apply; pinned items win over anything below that disagrees:');
    const n = noteOf('me');
    if (n) out.push(`- (the user's own note) ${n.text}`);
    out.push(...me.map(briefLineText));
  }
  if (agent.length > 0 || noteOf('agent')) {
    out.push('', 'How to work for this user — always apply:');
    const n = noteOf('agent');
    if (n) out.push(`- (the user's own note) ${n.text}`);
    out.push(...agent.map(briefLineText));
  }
  const pn = noteOf('project');
  if (pn) out.push('', `This project — the user's own note:`, pn.text);
  if (tail.length > 0) {
    const anchoredLines = tail.slice(0, tailAnchored).map(renderMemoryLine);
    const rest = tail.slice(tailAnchored).map(renderMemoryLine);
    if (anchoredLines.length > 0) out.push('', 'Always apply (pinned for this project):', ...anchoredLines);
    if (rest.length > 0) out.push('', 'Other remembered context relevant to this turn:', ...rest);
  }
  if (index.length > 0) {
    out.push('', 'Memory pages that may be relevant — read one whole with naby_memory_read when you need it:');
    for (const p of index) {
      const tag = p.origin === 'aside' ? ' (imported from Aside — external)' : p.origin === 'org' ? ' (organization)' : '';
      out.push(`- [${p.category}] ${p.title} — ${p.facts} memories${tag} (page id ${p.id})`);
    }
  }
  return out.join('\n');
}

/** Compose the turn's system prompt with whichever block was retrieved. */
export function composeSystemWithAnyMemory(baseSystem: string | undefined, injected: InjectedMemory): string | undefined {
  if (!isPagedMemory(injected)) return composeSystemWithMemory(baseSystem, injected);
  const block = renderPagedMemory(injected);
  if (block === undefined) return baseSystem;
  if (baseSystem === undefined || baseSystem.length === 0) return block;
  return `${baseSystem}\n\n${block}`;
}

/** Tokens the page-shaped block costs (for the activity log). */
export function pagedMemoryTokens(m: PagedMemory): number {
  return estimateTokens(renderPagedMemory(m) ?? '');
}
