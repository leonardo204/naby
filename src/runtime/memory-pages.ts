// src/runtime/memory-pages.ts
//
// MEMORY PAGES — the subject documents facts are filed under (specs/memory-pages.md).
//
// A page holds no claims of its own (D3/D4): what it "knows" is its member
// facts, rendered fresh every time. This module owns the rules around that and
// nothing that needs a model:
//
//   * the categories (§7.1) and which facts may be filed at all (R1);
//   * the two BRIEFS — `나` (`me`) and `나비 작업 방식` (`agent`) — chosen by code
//     from anchored → switched-on → long-term facts, inside a token cap (§6);
//   * the one-time MIGRATION that files existing facts into pages (§13.2);
//   * the TREE and the PAGE VIEW the settings screen reads (§10);
//   * filing with the scope rule (R2) and the user's own fact (R63).
//
// Everything is store-driven and deterministic: same rows in, same pages out,
// which is what `spike:memory-pages` checks on both drivers.

import { DEFAULT_USER_ID, estimateTokens } from './memory-inject.js';
import { looksLikeSecret, MEMORY_VALUE_MAX } from './tools.js';
import { onMemoryFactCreated } from './memory-revisions.js';
import type {
  MemoryBriefMode,
  MemoryItem,
  MemoryPage,
  MemoryPageMembership,
  MemoryRevision,
  MemoryScope,
  Store,
} from './store/store.js';

// ---------------------------------------------------------------------------
// Categories (§7.1)
// ---------------------------------------------------------------------------

export type MemoryCategory = {
  id: string;
  /** i18n key suffix under `memoryPages.category.` — the client names it. */
  scope: MemoryScope;
  /** Cannot be deleted (R32). */
  fixed: boolean;
  /** Read-only content (org packages, R34). */
  readOnly?: boolean;
};

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  { id: 'me', scope: 'user', fixed: true },
  { id: 'agent', scope: 'user', fixed: true },
  { id: 'projects', scope: 'project', fixed: true },
  { id: 'concepts', scope: 'user', fixed: false },
  { id: 'people', scope: 'user', fixed: false },
  { id: 'companies', scope: 'user', fixed: false },
  { id: 'services', scope: 'user', fixed: false },
  { id: 'routines', scope: 'user', fixed: false },
  { id: 'participants', scope: 'user', fixed: false },
  { id: 'org', scope: 'org', fixed: true, readOnly: true },
  { id: 'external-projects', scope: 'user', fixed: false },
];

export function categoryOf(id: string): MemoryCategory | undefined {
  return MEMORY_CATEGORIES.find((c) => c.id === id);
}

/** The settings row that marks the one-time filing as done (§13.1). */
export const MEMORY_PAGES_MIGRATED_KEY = 'memory.pages.migratedAt';

/** The brief cap (R20–R22): tokens per brief. Raised from 600 to 2,000 on
 *  2026-12-04 (user decision): on real data 600 held only 13–16 lines. */
export const MEMORY_BRIEF_TOKENS = 2000;
/** The user's own cap, when set (Settings › Memory). */
export const MEMORY_BRIEF_TOKENS_KEY = 'memory.brief.tokens';
export const MEMORY_BRIEF_TOKENS_MIN = 500;
export const MEMORY_BRIEF_TOKENS_MAX = 4000;

/** The cap in force: the user's setting clamped to 500–4,000, else 2,000. */
export function readBriefCap(store: Pick<Store, 'getSetting'>): number {
  try {
    const raw = Number(store.getSetting(MEMORY_BRIEF_TOKENS_KEY));
    if (!Number.isFinite(raw) || raw <= 0) return MEMORY_BRIEF_TOKENS;
    return Math.min(MEMORY_BRIEF_TOKENS_MAX, Math.max(MEMORY_BRIEF_TOKENS_MIN, Math.round(raw)));
  } catch {
    return MEMORY_BRIEF_TOKENS;
  }
}

/** The user scope key on this single-user machine. */
export const USER_SCOPE_KEY = DEFAULT_USER_ID;

// ---------------------------------------------------------------------------
// Which facts belong in pages (R1)
// ---------------------------------------------------------------------------

/** Style preferences live in the style profile, not in pages. */
export function isStyleMemory(item: Pick<MemoryItem, 'key'>): boolean {
  return item.key.startsWith('style/');
}

/** R1: session facts and style memory are never filed. */
export function fileableFact(item: MemoryItem): boolean {
  return item.scope !== 'session' && !isStyleMemory(item);
}

/** A fact the user sees in a page today: current (not superseded, not archived). */
export function liveFact(item: MemoryItem): boolean {
  return item.supersededAt === undefined && item.archivedAt === undefined;
}

// ---------------------------------------------------------------------------
// Personal identifiers (R24)
// ---------------------------------------------------------------------------

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?:\+?\d{1,3}[ -]?)?(?:\(?\d{2,4}\)?[ -]?)\d{3,4}[ -]?\d{4}/;
const ABS_PATH_RE = /(?:^|[\s"'(`])(?:\/(?:Users|home|Volumes|var|private|opt)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/;

/** R24: values that look like an email, a phone number or an absolute path stay
 *  out of the briefs unless the user switched the fact on. */
export function looksLikePersonalIdentifier(value: string): boolean {
  return EMAIL_RE.test(value) || PHONE_RE.test(value) || ABS_PATH_RE.test(value);
}

// ---------------------------------------------------------------------------
// Briefs (§6)
// ---------------------------------------------------------------------------

export type BriefKind = 'me' | 'agent';

export type BriefLine = { item: MemoryItem; tokens: number; reason: 'anchored' | 'on' | 'auto' };

export type Brief = {
  kind: BriefKind;
  lines: BriefLine[];
  tokens: number;
  cap: number;
  /** Facts that qualified but did not fit (R52 hands them to the relevance step). */
  overflow: MemoryItem[];
  /** Facts left out because they look like personal identifiers (R24). */
  withheld: MemoryItem[];
};

/** Which facts a brief draws from: user-scope semantic/episodic for `me`,
 *  user-scope procedural (no style keys) for `agent`. */
export function briefCandidate(kind: BriefKind, item: MemoryItem): boolean {
  if (item.scope !== 'user' || item.status !== 'confirmed' || !liveFact(item)) return false;
  if (isStyleMemory(item)) return false;
  return kind === 'me' ? item.type === 'semantic' || item.type === 'episodic' : item.type === 'procedural';
}

/** The one line a fact costs in a brief — also how it is rendered. */
export function briefLineText(item: MemoryItem): string {
  return `- ${item.value}`;
}

/**
 * R20–R22, R24, R52: choose a brief's lines. Anchored facts first (always in),
 * then facts switched on, then long-term facts by strength; `off` never; short-
 * term facts are left to the relevance step. Deterministic.
 */
export function computeBrief(
  kind: BriefKind,
  facts: readonly MemoryItem[],
  memberships: ReadonlyMap<string, MemoryBriefMode>,
  cap: number = MEMORY_BRIEF_TOKENS,
): Brief {
  const pool = facts.filter((f) => briefCandidate(kind, f));
  const mode = (f: MemoryItem) => memberships.get(f.id) ?? 'auto';
  const byStrength = (a: MemoryItem, b: MemoryItem) =>
    (b.strength ?? 1) - (a.strength ?? 1) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
  const anchored = pool.filter((f) => f.tier === 'anchored').sort(byStrength);
  const on = pool.filter((f) => f.tier !== 'anchored' && mode(f) === 'on').sort(byStrength);
  const auto = pool.filter((f) => f.tier === 'long' && mode(f) === 'auto').sort(byStrength);
  const lines: BriefLine[] = [];
  const overflow: MemoryItem[] = [];
  const withheld: MemoryItem[] = [];
  let tokens = 0;
  const take = (f: MemoryItem, reason: BriefLine['reason'], always: boolean) => {
    const t = estimateTokens(briefLineText(f));
    if (!always && tokens + t > cap) {
      overflow.push(f);
      return;
    }
    lines.push({ item: f, tokens: t, reason });
    tokens += t;
  };
  for (const f of anchored) take(f, 'anchored', true);
  for (const f of on) take(f, 'on', false);
  for (const f of auto) {
    if (looksLikePersonalIdentifier(f.value)) {
      withheld.push(f);
      continue;
    }
    take(f, 'auto', false);
  }
  return { kind, lines, tokens, cap, overflow, withheld };
}

/** Read the store and compute one brief. */
export function readBrief(store: Store, kind: BriefKind, cap: number = readBriefCap(store)): Brief {
  const facts = store.getScopedMemory('user', USER_SCOPE_KEY, { status: 'confirmed' });
  const modes = new Map(store.listMemoryMemberships(facts.map((f) => f.id)).map((m) => [m.memoryId, m.brief]));
  return computeBrief(kind, facts, modes, cap);
}

// ---------------------------------------------------------------------------
// Slugs
// ---------------------------------------------------------------------------

/** A stable slug from a title: lowercase letters/digits (any script) joined by
 *  `-`. Falls back to `page`. */
export function slugify(text: string): string {
  const s = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'page';
}

/** A slug not yet taken in (category, scope, scopeKey). */
export function freeSlug(store: Store, base: string, category: string, scope: MemoryScope, scopeKey: string): string {
  const taken = new Set(store.listMemoryPages({ scope, scopeKey, category }).map((p) => p.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// The fixed pages and the one-time migration (§13.2)
// ---------------------------------------------------------------------------

/** The single `me` / `agent` page, created on first need. Titles are the
 *  user-facing names in the app language; the client may show its own. */
export function ensureFixedPage(store: Store, kind: 'me' | 'agent', title?: string): MemoryPage {
  // By slug: an imported reference page (Aside's USER.md) shares the category.
  const found = store.listMemoryPages({ scope: 'user', scopeKey: USER_SCOPE_KEY, category: kind }).find((p) => p.slug === kind);
  if (found) return found;
  return store.putMemoryPage({
    category: kind,
    slug: kind,
    title: title ?? (kind === 'me' ? '사용자' : '나비 작업 방식'),
    scope: 'user',
    scopeKey: USER_SCOPE_KEY,
  });
}

/** The project's page (category `projects`, slug `project`), created on first need. */
/**
 * 2026-12-04: the `me` page is called `사용자`, not `나`. A stored title still
 * reading `나` (the old default — the user never typed it) is renamed; a title
 * the user chose is left alone. The title is what the model sees as the page
 * name and what the Markdown export writes. Idempotent.
 */
export function renameLegacyMePage(store: Store): boolean {
  const page = store.listMemoryPages({ scope: 'user', scopeKey: USER_SCOPE_KEY, category: 'me' }).find((p) => p.slug === 'me');
  if (!page || page.title !== '나') return false;
  store.putMemoryPage({
    id: page.id,
    slug: page.slug,
    category: page.category,
    title: '사용자',
    aliases: page.aliases,
    scope: page.scope,
    scopeKey: page.scopeKey,
    ...(page.description !== undefined ? { description: page.description } : {}),
    ...(page.userNote !== undefined ? { userNote: page.userNote } : {}),
    origin: page.origin,
    userCreated: page.userCreated,
  });
  return true;
}

export function ensureProjectPage(store: Store, cwd: string, title: string): MemoryPage {
  const found = store
    .listMemoryPages({ scope: 'project', scopeKey: cwd, category: 'projects' })
    .find((p) => p.slug === 'project');
  if (found) return found;
  return store.putMemoryPage({ category: 'projects', slug: 'project', title, scope: 'project', scopeKey: cwd });
}

/** The org scope's page for one org id. */
export function ensureOrgPage(store: Store, orgId: string, title?: string): MemoryPage {
  const found = store.listMemoryPages({ scope: 'org', scopeKey: orgId, category: 'org' }).find((p) => p.slug === 'org');
  if (found) return found;
  return store.putMemoryPage({ category: 'org', slug: 'org', title: title ?? orgId, scope: 'org', scopeKey: orgId });
}

/** Where a fact goes on first filing (§13.2 table). */
export function migrationHome(item: MemoryItem): 'me' | 'agent' | 'project' | 'org' | undefined {
  if (!fileableFact(item)) return undefined;
  if (item.scope === 'project') return 'project';
  if (item.scope === 'org') return 'org';
  if (item.scope === 'user') return item.type === 'procedural' ? 'agent' : 'me';
  return undefined;
}

export type MigrationResult = {
  ran: boolean;
  groupId?: string;
  pages: number;
  filed: number;
  skipped: number;
};

/** Every fact the migration considers: current rows of every scope but
 *  session, any status (a `proposed` row is filed too and stays "to check"). */
function allNonSessionFacts(store: Store): MemoryItem[] {
  // Every confirmed current row of every scope (so a project the projects
  // table does not list is still found), plus the proposed rows of the user
  // and of every listed project.
  const out = store.listTieredMemory().filter((m) => m.scope !== 'session');
  out.push(...store.getScopedMemory('user', USER_SCOPE_KEY, { status: 'proposed' }));
  for (const p of store.listProjects()) out.push(...store.getScopedMemory('project', p.cwd, { status: 'proposed' }));
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/**
 * §13.2 — file every existing fact into its page, ONCE. Idempotent (a settings
 * row marks it done); every change is one revision group, so the whole
 * migration can be reverted in one step. `projectTitle` names a project page
 * (the shell passes its display name; default = the folder name). Facts in
 * projects the store does not list as projects are picked up via
 * `extraProjectKeys`.
 */
export function migrateMemoryToPages(
  store: Store,
  opts: {
    now?: number;
    projectTitle?: (cwd: string) => string;
    extraProjectKeys?: readonly string[];
    orgIds?: readonly string[];
    force?: boolean;
  } = {},
): MigrationResult {
  if (!opts.force && store.getSetting(MEMORY_PAGES_MIGRATED_KEY)) return { ran: false, pages: 0, filed: 0, skipped: 0 };
  const now = Math.trunc(opts.now ?? Date.now());
  const groupId = `migration-${now.toString(36)}`;
  const title = opts.projectTitle ?? ((cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd);
  let pages = 0;
  let filed = 0;
  let skipped = 0;
  store.runAsMemoryActor({ actor: 'migration', reason: 'memory-pages §13.2', groupId }, () => {
    const before = store.listMemoryPages().length;
    const facts = allNonSessionFacts(store);
    for (const key of opts.extraProjectKeys ?? []) facts.push(...store.getScopedMemory('project', key));
    for (const orgId of opts.orgIds ?? []) facts.push(...store.getScopedMemory('org', orgId));
    const seen = new Set<string>();
    const filedIds = new Set(store.listMemoryMemberships().filter((m) => m.pageId).map((m) => m.memoryId));
    const byPage = new Map<string, string[]>();
    for (const f of facts) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      if (filedIds.has(f.id)) continue;
      const home = migrationHome(f);
      if (!home) {
        skipped += 1;
        continue;
      }
      const page =
        home === 'me' || home === 'agent'
          ? ensureFixedPage(store, home)
          : home === 'org'
            ? ensureOrgPage(store, f.scopeKey)
            : ensureProjectPage(store, f.scopeKey, title(f.scopeKey));
      const list = byPage.get(page.id) ?? [];
      list.push(f.id);
      byPage.set(page.id, list);
    }
    for (const [pageId, ids] of byPage) {
      store.setMemoryPageOf(ids, pageId);
      filed += ids.length;
    }
    pages = store.listMemoryPages().length - before;
    store.setSetting(MEMORY_PAGES_MIGRATED_KEY, String(now));
  });
  return { ran: true, groupId, pages, filed, skipped };
}

/**
 * File one newly-used fact into its default page (the fixed page of its kind,
 * or its project / org page) when it has none. The model-driven filing job
 * (memory-pages §11) refines this later; this keeps the tree complete meanwhile.
 */
export function fileIntoDefaultPage(store: Store, item: MemoryItem, projectTitle?: (cwd: string) => string): string | undefined {
  if (!fileableFact(item)) return undefined;
  if (store.listMemoryMemberships([item.id])[0]?.pageId) return undefined;
  const home = migrationHome(item);
  if (!home) return undefined;
  const title = projectTitle ?? ((cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd);
  const page =
    home === 'me' || home === 'agent'
      ? ensureFixedPage(store, home)
      : home === 'org'
        ? ensureOrgPage(store, item.scopeKey)
        : ensureProjectPage(store, item.scopeKey, title(item.scopeKey));
  store.setMemoryPageOf([item.id], page.id);
  return page.id;
}

// ---------------------------------------------------------------------------
// Moving facts (R2) and the user's own fact (R63)
// ---------------------------------------------------------------------------

export type MoveResult = { ok: true; moved: number } | { ok: false; error: string };

/** R2: a fact moves only to a page of its own scope and scope key. */
export function moveFactsToPage(store: Store, memoryIds: readonly string[], pageId: string | undefined): MoveResult {
  const page = pageId ? store.getMemoryPage(pageId) : undefined;
  if (pageId && (!page || page.archivedAt !== undefined)) return { ok: false, error: 'no such page' };
  if (page && categoryOf(page.category)?.readOnly) return { ok: false, error: 'this page is read-only' };
  const items: MemoryItem[] = [];
  for (const id of memoryIds) {
    const item = store.getMemoryById(id);
    if (!item) return { ok: false, error: `no such memory: ${id}` };
    if (!fileableFact(item)) return { ok: false, error: 'session and style memories are not filed into pages' };
    if (page && (item.scope !== page.scope || item.scopeKey !== page.scopeKey)) {
      return { ok: false, error: 'a memory can only move to a page of its own scope' };
    }
    items.push(item);
  }
  store.setMemoryPageOf(
    items.map((i) => i.id),
    page?.id,
  );
  return { ok: true, moved: items.length };
}


export type AddFactResult = { ok: true; item: MemoryItem } | { ok: false; error: string };

/**
 * R63: the user adds one line to a page. It is the user's own words, so it is
 * written `confirmed` at the `user` tier with basis `stated`, then filed.
 */
export function addUserFact(
  store: Store,
  pageId: string,
  value: string,
  now: number = Date.now(),
  opts: { basis?: string } = {},
): AddFactResult {
  const page = store.getMemoryPage(pageId);
  if (!page || page.archivedAt !== undefined) return { ok: false, error: 'no such page' };
  if (categoryOf(page.category)?.readOnly) return { ok: false, error: 'this page is read-only' };
  const text = value.trim();
  if (!text) return { ok: false, error: 'the memory is empty' };
  if (text.length > MEMORY_VALUE_MAX) return { ok: false, error: `a memory is at most ${MEMORY_VALUE_MAX} characters` };
  if (looksLikeSecret(text)) return { ok: false, error: 'that looks like a secret; secrets are not stored as memory' };
  const type = page.category === 'agent' ? 'procedural' : 'semantic';
  const key = `${page.slug}/${slugify(text).slice(0, 40)}-${Math.trunc(now).toString(36)}`;
  const item = store.putMemory({
    scope: page.scope,
    scopeKey: page.scopeKey,
    type,
    key,
    value: text,
    provenance: { source: 'user', basis: opts.basis ?? 'added in Settings › Memory', basisKind: 'stated' },
    confidence: 1,
    requestedStatus: 'confirmed',
  });
  store.setMemoryPageOf([item.id], page.id);
  return { ok: true, item: store.getMemoryById(item.id) ?? item };
}

// ---------------------------------------------------------------------------
// The tree and the page view (§10)
// ---------------------------------------------------------------------------

/**
 * memory-pages R91e (2026-12-04): an Aside page that has a naby counterpart is
 * MERGED into it, not shown beside it — USER.md and `me/*` into `나`,
 * MEMORY.md and `agent/*` into `나비 작업 방식`, a project page into that
 * project's page. The page row stays (it holds the file's text and the
 * re-import bookkeeping) but is not a node of the tree; its lines live on the
 * counterpart, and the counterpart's view lists its text as a source.
 */
export function isMergedAsidePage(p: Pick<MemoryPage, 'origin' | 'category'>): boolean {
  return p.origin === 'aside' && (p.category === 'me' || p.category === 'agent' || p.category === 'projects');
}

/** The naby page a merged Aside page belongs to (R91e). */
export function mergedAsideTarget(store: Store, p: MemoryPage): MemoryPage {
  if (p.category === 'me' || p.category === 'agent') return ensureFixedPage(store, p.category);
  const own = store.listMemoryPages({ scope: 'project', scopeKey: p.scopeKey, category: 'projects' }).find((x) => x.slug === 'project' && x.archivedAt === undefined);
  return own ?? ensureProjectPage(store, p.scopeKey, p.scopeKey.split(/[\\/]/).filter(Boolean).pop() ?? p.scopeKey);
}

/** The merged Aside pages whose counterpart is `target` (R91e). */
export function mergedAsideSources(store: Store, target: MemoryPage): MemoryPage[] {
  const fixed = (target.category === 'me' || target.category === 'agent') && target.slug === target.category && target.scope === 'user';
  const project = target.category === 'projects' && target.slug === 'project';
  if (!fixed && !project) return [];
  return store
    .listMemoryPages({ scope: target.scope, scopeKey: target.scopeKey, category: target.category })
    .filter((p) => p.id !== target.id && p.archivedAt === undefined && isMergedAsidePage(p));
}

export type TreePage = {
  id: string;
  category: string;
  title: string;
  slug: string;
  scope: MemoryScope;
  scopeKey: string;
  origin: MemoryPage['origin'];
  facts: number;
  anchored: number;
  hasNote: boolean;
};

export type MemoryTree = {
  categories: { id: string; scope: MemoryScope; fixed: boolean; readOnly: boolean; pages: TreePage[] }[];
  /** Unfiled live facts, per scope key (the "분류 전" node). */
  unfiled: { scope: MemoryScope; scopeKey: string; count: number }[];
  archivedPages: number;
};

function liveFiledFacts(store: Store): { facts: MemoryItem[]; memberships: Map<string, MemoryPageMembership> } {
  const facts = allNonSessionFacts(store).filter((f) => fileableFact(f) && liveFact(f));
  const memberships = new Map(store.listMemoryMemberships(facts.map((f) => f.id)).map((m) => [m.memoryId, m]));
  return { facts, memberships };
}

export function memoryTree(store: Store): MemoryTree {
  const pages = store.listMemoryPages().filter((p) => !isMergedAsidePage(p));
  const { facts, memberships } = liveFiledFacts(store);
  const count = new Map<string, { facts: number; anchored: number }>();
  const unfiled = new Map<string, { scope: MemoryScope; scopeKey: string; count: number }>();
  for (const f of facts) {
    const pid = memberships.get(f.id)?.pageId;
    if (pid) {
      const c = count.get(pid) ?? { facts: 0, anchored: 0 };
      c.facts += 1;
      if (f.tier === 'anchored') c.anchored += 1;
      count.set(pid, c);
    } else {
      const k = `${f.scope}\u0000${f.scopeKey}`;
      const u = unfiled.get(k) ?? { scope: f.scope, scopeKey: f.scopeKey, count: 0 };
      u.count += 1;
      unfiled.set(k, u);
    }
  }
  const known = new Set(MEMORY_CATEGORIES.map((c) => c.id));
  const extraCats = [...new Set(pages.map((p) => p.category).filter((c) => !known.has(c)))];
  const cats = [
    ...MEMORY_CATEGORIES.map((c) => ({ id: c.id, scope: c.scope, fixed: c.fixed, readOnly: !!c.readOnly })),
    ...extraCats.map((id) => ({ id, scope: 'user' as MemoryScope, fixed: false, readOnly: false })),
  ];
  return {
    categories: cats.map((c) => ({
      ...c,
      pages: pages
        .filter((p) => p.category === c.id)
        .map((p) => ({
          id: p.id,
          category: p.category,
          title: p.title,
          slug: p.slug,
          scope: p.scope,
          scopeKey: p.scopeKey,
          origin: p.origin,
          facts: count.get(p.id)?.facts ?? 0,
          anchored: count.get(p.id)?.anchored ?? 0,
          hasNote: !!p.userNote,
        })),
    })),
    unfiled: [...unfiled.values()],
    archivedPages: store.listMemoryPages({ archived: true }).length,
  };
}

const TIER_ORDER: Record<string, number> = { anchored: 0, long: 1, short: 2 };

/** §4.2 order: anchored → long → short, then strength. */
export function orderPageFacts(facts: readonly MemoryItem[]): MemoryItem[] {
  return [...facts].sort(
    (a, b) =>
      (TIER_ORDER[a.tier ?? 'short'] ?? 3) - (TIER_ORDER[b.tier ?? 'short'] ?? 3) ||
      (b.strength ?? 1) - (a.strength ?? 1) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
}

export type PageView = {
  page: MemoryPage;
  facts: (MemoryItem & { brief: MemoryBriefMode })[];
  revisions: MemoryRevision[];
  /** R91e: the Aside files merged into this page, with their text. */
  sources?: { id: string; title: string; importRef?: string; body: string }[];
};

/** One page as the settings screen shows it. `pageId` may also be the
 *  pseudo id `unfiled:<scope>:<scopeKey>` for the "분류 전" node. */
export function memoryPageView(store: Store, pageId: string, revisionLimit = 50): PageView | undefined {
  const { facts, memberships } = liveFiledFacts(store);
  let page: MemoryPage | undefined;
  let members: MemoryItem[];
  if (pageId.startsWith('unfiled:')) {
    const [, scope, ...rest] = pageId.split(':');
    const scopeKey = rest.join(':');
    page = {
      id: pageId,
      category: 'unfiled',
      slug: 'unfiled',
      title: 'unfiled',
      aliases: [],
      scope: scope as MemoryScope,
      scopeKey,
      origin: 'naby',
      userCreated: false,
      createdAt: 0,
      updatedAt: 0,
    };
    members = facts.filter((f) => f.scope === scope && f.scopeKey === scopeKey && !memberships.get(f.id)?.pageId);
  } else {
    page = store.getMemoryPage(pageId);
    if (!page) return undefined;
    members = facts.filter((f) => memberships.get(f.id)?.pageId === pageId);
  }
  const ordered = orderPageFacts(members).map((f) => ({ ...f, brief: memberships.get(f.id)?.brief ?? ('auto' as const) }));
  const factIds = ordered.map((f) => f.id);
  const revisions = [
    ...(pageId.startsWith('unfiled:') ? [] : store.listMemoryRevisions({ targetKind: 'page', targetIds: [pageId], limit: revisionLimit })),
    ...store.listMemoryRevisions({ targetKind: 'fact', targetIds: factIds, limit: revisionLimit }),
    ...store.listMemoryRevisions({ targetKind: 'brief', targetIds: factIds, limit: revisionLimit }),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, revisionLimit);
  const sources = pageId.startsWith('unfiled:')
    ? []
    : mergedAsideSources(store, page).map((p) => ({ id: p.id, title: p.title, ...(p.importRef ? { importRef: p.importRef } : {}), body: p.importedBody ?? '' }));
  return { page, facts: ordered, revisions, ...(sources.length ? { sources } : {}) };
}

// ---------------------------------------------------------------------------
// New facts go straight to their default page (memory-pages R1a)
// ---------------------------------------------------------------------------

/**
 * Once the migration has run, a newly created fact is filed into its default
 * page at once — `나` / `나비 작업 방식` / its project's page / the org page — so
 * the page a person opens is complete. The filing job (§11) later suggests a
 * better page; it never leaves a fact homeless.
 */
export function autoFileNewFact(store: Store, item: MemoryItem): void {
  if (!fileableFact(item)) return;
  if (!store.getSetting(MEMORY_PAGES_MIGRATED_KEY)) return;
  fileIntoDefaultPage(store, item);
}

onMemoryFactCreated(autoFileNewFact);

