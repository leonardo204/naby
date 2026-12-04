// src/runtime/aside-memory.ts
//
// ASIDE MEMORY IMPORT — the pure half (specs/memory-pages.md §12a, MP-M2b).
//
// Aside keeps its memory as a Markdown folder: `USER.md` and `MEMORY.md`
// (read every session), subject pages under category folders (an H1, a
// `---` frontmatter block with slug/title/aliases/category, then `## Current`
// and `## History`), per-routine `routines/<id>/MEMORY.md`, and date files
// `episodic/YYYY-MM-DD.md` whose entries are `## HH:MM title` sections.
//
// This module reads that shape and plans an import: which naby page each file
// becomes (R88), whether it is new / changed / unchanged / gone since the last
// import (R93), and how a day file splits into journal entries. Applying the
// plan writes PAGES with the text as `importedBody` (origin `aside`) — never
// fact rows: Aside's text is external (R89). A line becomes the user's own
// memory only when the user picks it (R91, `promoteImportedLine`).
//
// No filesystem here: the shell reads the folder and hands over the files.

import { freeSlug, slugify, USER_SCOPE_KEY, ensureFixedPage, ensureProjectPage } from './memory-pages.js';
import type { MemoryPage, MemoryScope, Store } from './store/store.js';

export type AsideFile = { path: string; text: string; sha256: string };

export type AsideFrontmatter = { slug?: string; title?: string; aliases: string[]; category?: string };

/** The H1 and the frontmatter of an Aside page. Tolerant: a page without a
 *  frontmatter block still has its H1 as its title. */
export function parseAsidePage(text: string): { h1?: string; front: AsideFrontmatter; body: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let h1: string | undefined;
  while (i < lines.length && !lines[i]!.trim()) i += 1;
  if (lines[i]?.startsWith('# ')) {
    h1 = lines[i]!.slice(2).trim();
    i += 1;
  }
  while (i < lines.length && !lines[i]!.trim()) i += 1;
  const front: AsideFrontmatter = { aliases: [] };
  if (lines[i]?.trim() === '---') {
    const end = lines.findIndex((l, j) => j > i && l.trim() === '---');
    if (end > i) {
      let inAliases = false;
      for (const l of lines.slice(i + 1, end)) {
        const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(l);
        if (kv) {
          inAliases = kv[1] === 'aliases' && kv[2]!.trim() === '';
          const v = kv[2]!.trim().replace(/^["']|["']$/g, '');
          if (kv[1] === 'slug' && v) front.slug = v;
          else if (kv[1] === 'title' && v) front.title = v;
          else if (kv[1] === 'category' && v) front.category = v;
          else if (kv[1] === 'aliases' && v.startsWith('[')) {
            front.aliases = v.slice(1, -1).split(',').map((a) => a.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
          }
          continue;
        }
        const item = /^\s*-\s+(.*)$/.exec(l);
        if (inAliases && item) front.aliases.push(item[1]!.trim().replace(/^["']|["']$/g, ''));
      }
      i = end + 1;
    }
  }
  return { ...(h1 ? { h1 } : {}), front, body: lines.slice(i).join('\n').trim() };
}

export type AsideJournalEntry = { day: string; time: string; title: string; body: string };

/** Split an `episodic/YYYY-MM-DD.md` file into its `## HH:MM title` entries. */
export function splitAsideEpisodic(day: string, text: string): AsideJournalEntry[] {
  const out: AsideJournalEntry[] = [];
  let cur: AsideJournalEntry | undefined;
  for (const l of text.replace(/\r\n/g, '\n').split('\n')) {
    const h = /^##\s+(\d{1,2}:\d{2})\s+(.*)$/.exec(l);
    if (h) {
      if (cur) out.push({ ...cur, body: cur.body.trim() });
      cur = { day, time: h[1]!, title: h[2]!.trim(), body: '' };
      continue;
    }
    if (cur) cur.body += `${l}\n`;
  }
  if (cur) out.push({ ...cur, body: cur.body.trim() });
  return out;
}

/** Where an Aside file goes (R88 table). */
export type AsideMapping =
  | { kind: 'brief'; brief: 'me' | 'agent' }
  | { kind: 'page'; category: string; folder: string }
  | { kind: 'journal'; day: string }
  | { kind: 'routine' }
  | { kind: 'skip' };

const FOLDER_CATEGORY: Record<string, string> = {
  projects: 'projects',
  concepts: 'concepts',
  agent: 'agent',
  people: 'people',
  users: 'me',
  companies: 'companies',
  sites: 'services',
};

export function mapAsidePath(path: string): AsideMapping {
  const p = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (p === 'USER.md') return { kind: 'brief', brief: 'me' };
  if (p === 'MEMORY.md') return { kind: 'brief', brief: 'agent' };
  if (p === 'TAXONOMY.md' || p.split('/').some((seg) => seg.startsWith('.'))) return { kind: 'skip' };
  const ep = /^episodic\/(\d{4}-\d{2}-\d{2})\.md$/.exec(p);
  if (ep) return { kind: 'journal', day: ep[1]! };
  if (/^routines\/[^/]+\/MEMORY\.md$/.test(p)) return { kind: 'routine' };
  const m = /^([^/]+)\/[^/]+\.md$/.exec(p);
  if (m) return { kind: 'page', folder: m[1]!, category: FOLDER_CATEGORY[m[1]!] ?? m[1]! };
  return { kind: 'skip' };
}

export type ProjectRef = { cwd: string; title: string };

/**
 * R88: which naby project an Aside project page belongs to. A NAME match comes
 * first — the slug, title, H1 or an alias equals the project's title — because
 * a page often mentions other folders in passing (a deck kept in another
 * project's folder). Only without a name match does a folder mention decide:
 * the project whose path appears most often, earliest on a tie.
 */
export function matchAsideProject(file: AsideFile, front: AsideFrontmatter, h1: string | undefined, projects: readonly ProjectRef[]): string | undefined {
  const names = [front.slug, front.title, h1, ...front.aliases].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  for (const p of projects) {
    const t = p.title.toLowerCase();
    if (t && names.some((n) => n === t || n.split(/[\s(]/)[0] === t)) return p.cwd;
  }
  let best: { cwd: string; count: number; first: number } | undefined;
  for (const p of projects) {
    if (p.cwd.length <= 3) continue;
    const first = file.text.indexOf(p.cwd);
    if (first < 0) continue;
    const count = file.text.split(p.cwd).length - 1;
    if (!best || count > best.count || (count === best.count && first < best.first)) best = { cwd: p.cwd, count, first };
  }
  return best?.cwd;
}

export type AsidePlanItem = {
  path: string;
  sha256: string;
  mapping: AsideMapping;
  /** The naby category it lands in ('journal' for day files). */
  category: string;
  title: string;
  aliases: string[];
  scope: MemoryScope;
  scopeKey: string;
  /** Against the last import: new, changed, unchanged. */
  status: 'new' | 'changed' | 'unchanged';
  /** For a journal day file: its entries. */
  entries?: AsideJournalEntry[];
  /** The page this file was imported into before, if any. */
  pageId?: string;
};

export type AsidePlan = {
  items: AsidePlanItem[];
  /** Pages imported before whose file is gone (R93: archived on import). */
  removed: { pageId: string; title: string; path: string }[];
  counts: { pages: number; journalDays: number; journalEntries: number; routines: number };
};

/** Category the user can switch off in the preview (R88). Default-off: routines. */
export function asidePlanCategory(item: Pick<AsidePlanItem, 'mapping' | 'category'>): string {
  if (item.mapping.kind === 'journal') return 'journal';
  if (item.mapping.kind === 'routine') return 'routines';
  if (item.mapping.kind === 'brief') return item.mapping.brief;
  return item.category;
}

export const ASIDE_DEFAULT_OFF: readonly string[] = ['routines'];

/** Plan an import from the folder's files (R88, R93). Pure. */
export function planAsideImport(
  files: readonly AsideFile[],
  ctx: { projects: readonly ProjectRef[]; imported: readonly Pick<MemoryPage, 'id' | 'title' | 'importRef' | 'importSha256' | 'archivedAt'>[] },
): AsidePlan {
  const byRef = new Map(ctx.imported.filter((p) => p.importRef).map((p) => [p.importRef!, p]));
  const seen = new Set<string>();
  const items: AsidePlanItem[] = [];
  let journalEntries = 0;
  let routines = 0;
  for (const f of files) {
    const mapping = mapAsidePath(f.path);
    if (mapping.kind === 'skip') continue;
    const prev = byRef.get(f.path);
    seen.add(f.path);
    const status: AsidePlanItem['status'] = !prev || prev.archivedAt !== undefined ? 'new' : prev.importSha256 === f.sha256 ? 'unchanged' : 'changed';
    const base = { path: f.path, sha256: f.sha256, mapping, status, ...(prev && prev.archivedAt === undefined ? { pageId: prev.id } : {}) };
    if (mapping.kind === 'journal') {
      const entries = splitAsideEpisodic(mapping.day, f.text);
      journalEntries += entries.length;
      items.push({ ...base, category: 'journal', title: mapping.day, aliases: [], scope: 'user', scopeKey: USER_SCOPE_KEY, entries });
      continue;
    }
    const parsed = parseAsidePage(f.text);
    if (mapping.kind === 'brief') {
      items.push({
        ...base,
        category: mapping.brief,
        title: mapping.brief === 'me' ? 'Aside USER.md' : 'Aside MEMORY.md',
        aliases: [],
        scope: 'user',
        scopeKey: USER_SCOPE_KEY,
      });
      continue;
    }
    if (mapping.kind === 'routine') {
      routines += 1;
      items.push({ ...base, category: 'routines', title: parsed.h1 ?? f.path.split('/')[1]!, aliases: [], scope: 'user', scopeKey: USER_SCOPE_KEY });
      continue;
    }
    const title = parsed.front.title ?? parsed.h1 ?? f.path.split('/').pop()!.replace(/\.md$/, '');
    if (mapping.category === 'projects') {
      const cwd = matchAsideProject(f, parsed.front, parsed.h1, ctx.projects);
      items.push({
        ...base,
        category: cwd ? 'projects' : 'external-projects',
        title,
        aliases: parsed.front.aliases,
        scope: cwd ? 'project' : 'user',
        scopeKey: cwd ?? USER_SCOPE_KEY,
      });
      continue;
    }
    items.push({ ...base, category: mapping.category, title, aliases: parsed.front.aliases, scope: 'user', scopeKey: USER_SCOPE_KEY });
  }
  const removed = ctx.imported
    .filter((p) => p.importRef && p.archivedAt === undefined && !seen.has(p.importRef))
    .map((p) => ({ pageId: p.id, title: p.title, path: p.importRef! }));
  return {
    items,
    removed,
    counts: {
      pages: items.filter((i) => i.mapping.kind === 'page' || i.mapping.kind === 'brief').length,
      journalDays: items.filter((i) => i.mapping.kind === 'journal').length,
      journalEntries,
      routines,
    },
  };
}

/** Local epoch ms of a journal entry's day and HH:MM. */
function entryTime(day: string, time: string): number {
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0).getTime();
}

export type AsideApplyResult = { created: number; updated: number; archived: number; journal: number };

/**
 * Apply a plan (R89, R93). `enabled` = the categories the user kept on.
 * Pages: created or updated with origin `aside`, the file text as
 * `importedBody`. Journal days: entries not already imported are appended with
 * origin `aside`. Removed files: their pages are archived. The caller labels
 * the store `import-aside`.
 */
export function applyAsideImport(
  store: Store,
  plan: AsidePlan,
  files: ReadonlyMap<string, AsideFile>,
  enabled: ReadonlySet<string>,
  now: number = Date.now(),
): AsideApplyResult {
  const r: AsideApplyResult = { created: 0, updated: 0, archived: 0, journal: 0 };
  const existingJournal = new Set(
    store
      .listMemoryJournal()
      .filter((e) => e.origin === 'aside')
      .map((e) => `${e.day}\u0000${e.title}`),
  );
  for (const item of plan.items) {
    if (!enabled.has(asidePlanCategory(item))) continue;
    const file = files.get(item.path);
    if (!file) continue;
    if (item.mapping.kind === 'journal') {
      for (const e of item.entries ?? []) {
        const k = `${e.day}\u0000${e.title}`;
        if (existingJournal.has(k)) continue;
        store.appendMemoryJournal({
          day: e.day,
          at: entryTime(e.day, e.time),
          scope: 'user',
          scopeKey: USER_SCOPE_KEY,
          title: e.title.slice(0, 120),
          body: e.body.slice(0, 2000),
          pageIds: [],
          memoryIds: [],
          origin: 'aside',
        });
        existingJournal.add(k);
        r.journal += 1;
      }
      continue;
    }
    if (item.status === 'unchanged') continue;
    // Briefs sit under the fixed page's category as their own reference page.
    const category = item.mapping.kind === 'brief' ? item.category : item.category;
    if (item.mapping.kind === 'brief') ensureFixedPage(store, item.mapping.brief);
    if (item.scope === 'project') ensureProjectPage(store, item.scopeKey, item.scopeKey.split(/[\\/]/).filter(Boolean).pop() ?? item.scopeKey);
    const common = {
      category,
      title: item.title.slice(0, 120),
      aliases: item.aliases.slice(0, 20),
      scope: item.scope,
      scopeKey: item.scopeKey,
      origin: 'aside' as const,
      importedBody: file.text,
      importRef: item.path,
      importSha256: item.sha256,
      importedAt: now,
    };
    if (item.pageId && store.getMemoryPage(item.pageId)) {
      const prev = store.getMemoryPage(item.pageId)!;
      store.putMemoryPage({ id: prev.id, slug: prev.slug, ...common });
      r.updated += 1;
    } else {
      const slug = freeSlug(store, `aside-${slugify(item.path.replace(/\.md$/, ''))}`.slice(0, 60), category, item.scope, item.scopeKey);
      store.putMemoryPage({ slug, ...common });
      r.created += 1;
    }
  }
  for (const gone of plan.removed) {
    if (store.setMemoryPageArchived(gone.pageId, now)) r.archived += 1;
  }
  return r;
}

/** The lines of an imported page a user may promote (R91): bullets and
 *  non-heading paragraphs of `## Current` (or the whole body), trimmed. */
export function importedLines(text: string): string[] {
  const { body } = parseAsidePage(text);
  const cur = /(^|\n)## Current\s*\n([\s\S]*?)(\n## |\s*$)/.exec(body);
  const src = cur ? cur[2]! : body;
  const out: string[] = [];
  for (const raw of src.split('\n')) {
    const l = raw.replace(/^\s*[-*]\s+/, '').trim();
    if (!l || l.startsWith('#') || l === '---') continue;
    out.push(l.replace(/\*\*/g, ''));
  }
  return out;
}

export type PromoteResult = { ok: true; id: string } | { ok: false; error: string };
