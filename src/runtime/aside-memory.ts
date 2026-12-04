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
// plan writes PAGES with the text as `importedBody` (origin `aside`), and
// `applyAsideFacts` then turns their lines into memory on the matching naby
// pages (R91a, 2026-12-04): importing means naby uses it. Overlaps and
// conflicts with existing memory are settled by the tidy pass.
//
// No filesystem here: the shell reads the folder and hands over the files.

import { freeSlug, isMergedAsidePage, mergedAsideTarget, slugify, USER_SCOPE_KEY, ensureFixedPage, ensureProjectPage } from './memory-pages.js';
import { matchCandidates } from './memory-consolidation.js';
import type { MemoryItem, MemoryPage, MemoryScope, Store } from './store/store.js';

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

export type AsideApplyResult = { created: number; updated: number; archived: number; journal: number; pageIds: string[] };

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
  const r: AsideApplyResult = { created: 0, updated: 0, archived: 0, journal: 0, pageIds: [] };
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
      r.pageIds.push(prev.id);
      r.updated += 1;
    } else {
      const slug = freeSlug(store, `aside-${slugify(item.path.replace(/\.md$/, ''))}`.slice(0, 60), category, item.scope, item.scopeKey);
      r.pageIds.push(store.putMemoryPage({ slug, ...common }).id);
      r.created += 1;
    }
  }
  for (const gone of plan.removed) {
    if (store.setMemoryPageArchived(gone.pageId, now)) r.archived += 1;
  }
  return r;
}

/** Aside's own lines in a page: bullets and paragraphs of `## Current` (or the
 *  whole body), headings, rules, tables and very short lines left out. The
 *  Markdown inside a line (`**label**:`, `code`) is kept — Settings renders it. */
export function importedLines(text: string): string[] {
  const { body } = parseAsidePage(text);
  const cur = /(^|\n)## Current\s*\n([\s\S]*?)(\n## |\s*$)/.exec(body);
  const src = cur ? cur[2]! : body;
  const out: string[] = [];
  for (const raw of src.split('\n')) {
    const l = raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/^>\s*/, '').trim();
    if (!l || l.startsWith('#') || /^-{3,}$/.test(l) || l.startsWith('|') || l.startsWith('```')) continue;
    if (l.replace(/[*_`]/g, '').length < 8) continue;
    out.push(l);
  }
  return out;
}

/**
 * One Aside line as memory values, each at most `max` characters (R91a). A long
 * line is cut at sentence ends; when it starts with a bold label
 * (`**Tables**: …`) every later piece carries the label again, so each piece
 * still says what it is about.
 */
export function splitAsideLine(line: string, max: number): string[] {
  const text = line.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text ? [text] : [];
  const label = /^(\*\*[^*]{1,60}\*\*:?)\s+/.exec(text);
  const head = label ? `${label[1]} ` : '';
  const rest = label ? text.slice(label[0].length) : text;
  const sentences = rest.split(/(?<=[.!?。])\s+/);
  const out: string[] = [];
  let cur = '';
  const room = max - head.length;
  const flush = () => {
    if (cur) out.push(`${head}${cur}`.trim());
    cur = '';
  };
  for (const s of sentences) {
    if (s.length > room) {
      flush();
      for (let i = 0; i < s.length; i += room) out.push(`${head}${s.slice(i, i + room)}`.trim());
      continue;
    }
    if (cur && cur.length + 1 + s.length > room) flush();
    cur = cur ? `${cur} ${s}` : s;
  }
  flush();
  return out;
}

/** Compare memory values ignoring Markdown marks, case and spacing. */
export function normalizeMemoryText(value: string): string {
  return value.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** `toTidy`: the new memories left for the tidy pass because they share words
 *  with memory naby already had; the rest are stamped reviewed (R91b). */
/** R91b: lexical overlap at which a subject-page line goes to the tidy pass. */
export const ASIDE_TIDY_MIN_SCORE = 1.5;

/**
 * R91e: facts still filed on a merged Aside page (imported before pages were
 * merged) move to its counterpart. Idempotent; returns how many moved.
 */
export function mergeAsidePages(store: Store): number {
  let moved = 0;
  const pages = store.listMemoryPages({}).filter((p) => isMergedAsidePage(p) && p.archivedAt === undefined);
  if (pages.length === 0) return 0;
  const byPage = new Map<string, string[]>();
  for (const m of store.listMemoryMemberships()) {
    if (!m.pageId) continue;
    const list = byPage.get(m.pageId) ?? [];
    list.push(m.memoryId);
    byPage.set(m.pageId, list);
  }
  for (const p of pages) {
    const ids = byPage.get(p.id);
    if (!ids?.length) continue;
    const target = mergedAsideTarget(store, p);
    const live = ids.filter((id) => {
      const item = store.getMemoryById(id);
      return item && item.scope === target.scope && item.scopeKey === target.scopeKey;
    });
    if (live.length) store.setMemoryPageOf(live, target.id);
    moved += live.length;
  }
  return moved;
}

export type AsideFactsResult = { added: number; skipped: number; toTidy: number };

/**
 * R91a (2026-12-04, replaces "pick a line"): importing Aside's memory means
 * naby USES it. Every line of an imported USER.md / MEMORY.md / subject page
 * becomes a confirmed memory on the matching naby page — USER.md → `나`,
 * MEMORY.md → `나비 작업 방식`, a subject page → that page.
 *
 * Tier `artifact` (inferred): the user approved the import, but the sentences
 * are Aside's, not the user's own words — so when the tidy pass finds one
 * EQUIVALENT to something the user stated, the user's row stays. A
 * contradiction goes to the newer row whatever the tiers (memory-auto-apply
 * R18), and an imported row counts from the import; the retired row is kept
 * and can be undone from "recently learned".
 *
 * IDEMPOTENT. A line whose text already exists in the scope — current,
 * replaced or archived — is skipped, so a re-import, or a line the tidy pass
 * already merged away, does not come back.
 *
 * R91b — WHAT THE TIDY PASS SEES. Overlaps and contradictions with existing
 * memory are settled by the tidy pass (memory-auto-apply §4), one model call
 * per 30 unreviewed rows. A real Aside folder of 51 pages makes about 1,200
 * memories; sending all of them would be 40 calls for lines nothing competes
 * with. Aside keeps its own pages consolidated, so the tidy gets:
 *   - every line landing on `나` / `나비 작업 방식` — where naby's own learned
 *     preferences live, so where the real overlaps are (about 100 lines);
 *   - a subject-page line only when it overlaps strongly with memory naby had
 *     before this import (`matchCandidates` ≥ `ASIDE_TIDY_MIN_SCORE`).
 *     Measured on the real folder: the default 0.2 floor matched 884 of 924
 *     lines, and pairs scoring 1.0–1.5 were already unrelated.
 * The rest are stamped reviewed. A memory learned in conversation later is
 * still reviewed against the whole scope, imported lines included.
 * The caller labels the store `import-aside`.
 */
export function applyAsideFacts(
  store: Store,
  opts: { maxValue: number; isSecret: (text: string) => boolean; pageIds?: ReadonlySet<string> },
): AsideFactsResult {
  const r: AsideFactsResult = { added: 0, skipped: 0, toTidy: 0 };
  const reviewed: string[] = [];
  const prior = new Map<string, MemoryItem[]>();
  const priorOf = (scope: MemoryScope, scopeKey: string): MemoryItem[] => {
    const k = `${scope}\u0000${scopeKey}`;
    let rows = prior.get(k);
    if (!rows) {
      rows = store
        .getScopedMemory(scope, scopeKey, { status: 'confirmed', superseded: false, limit: 100_000 })
        .filter((m) => !m.provenance.basis?.startsWith('Aside ') && !m.key.startsWith('style/'));
      prior.set(k, rows);
    }
    return rows;
  };
  const pages = store
    .listMemoryPages({})
    .filter((p) => p.origin === 'aside' && p.archivedAt === undefined && p.importedBody && (!opts.pageIds || opts.pageIds.has(p.id)));
  const known = new Map<string, Set<string>>();
  const seen = (scope: MemoryScope, scopeKey: string): Set<string> => {
    const k = `${scope}\u0000${scopeKey}`;
    let set = known.get(k);
    if (!set) {
      set = new Set<string>();
      for (const archived of [false, true]) {
        for (const m of store.getScopedMemory(scope, scopeKey, { archived, limit: 100_000 })) set.add(normalizeMemoryText(m.value));
      }
      known.set(k, set);
    }
    return set;
  };
  for (const page of pages) {
    if (page.category === 'routines') continue;
    // R91e: lines of a page with a naby counterpart go to the counterpart.
    const target = isMergedAsidePage(page) ? mergedAsideTarget(store, page) : page;
    const set = seen(target.scope, target.scopeKey);
    const before = priorOf(target.scope, target.scopeKey);
    const type = target.category === 'agent' ? 'procedural' : 'semantic';
    for (const line of importedLines(page.importedBody!)) {
      for (const value of splitAsideLine(line, opts.maxValue)) {
        const norm = normalizeMemoryText(value);
        if (!norm || set.has(norm) || opts.isSecret(value)) {
          r.skipped += 1;
          continue;
        }
        const key = `${target.slug}/aside-${slugify(value.replace(/[*_`]/g, '')).slice(0, 32)}-${shortHash(norm)}`;
        const item = store.putMemory({
          scope: target.scope,
          scopeKey: target.scopeKey,
          type,
          key,
          value,
          provenance: { source: 'artifact', basis: `Aside ${page.importRef ?? page.title}`, basisKind: 'inferred' },
          confidence: 0.8,
          requestedStatus: 'confirmed',
        });
        store.setMemoryPageOf([item.id], target.id);
        set.add(norm);
        r.added += 1;
        const briefPage = target.category === 'me' || target.category === 'agent';
        if (briefPage || matchCandidates({ scope: target.scope, key: '', value: value.replace(/[*_`]/g, '') }, before, { limit: 1, minScore: ASIDE_TIDY_MIN_SCORE }).length > 0) r.toTidy += 1;
        else reviewed.push(item.id);
      }
    }
  }
  if (reviewed.length) store.markMemoryReviewed(reviewed);
  return r;
}
