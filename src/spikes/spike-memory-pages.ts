// src/spikes/spike-memory-pages.ts
//
// SPIKE: memory pages, briefs and revisions (specs/memory-pages.md, MP-M1).
//
// On BOTH drivers, plus the v19 schema on a real file:
//
//   (a) §13.1   v19 tables exist; an upgraded v18 file gains them; version 19
//   (b) §13.2   the one-time migration: me / agent / project pages, style and
//               session facts skipped, proposed filed, idempotent, one group
//   (c) R41     reverting the migration group unfiles everything at once
//   (d) R20–24  briefs: anchored always, `on` before long, `off` never, short
//               left out, cap overflow, personal identifiers withheld
//   (e) R40     revisions: edit labelled with the actor; session facts not
//               recorded; a failed record never fails the write
//   (f) R41/42  revert an edit (new revision by `revert`), refuse with later
//               changes, force; supersede / archive / anchor reverts
//   (g) R2/R5   moves only within a scope; archiving a page files its facts
//               out and the revert puts them back
//   (h) R44     a deleted fact's revision values are cleared; delete is not
//               revertible
//   (i) R63     the user's own fact: user tier, confirmed, filed; secrets and
//               over-long text refused; read-only org page refuses
//   (j) §10     the tree counts and the unfiled node; the page view order
//
// NO NETWORK, NO MODEL. Temp dir only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP_DIR = mkdtempSync(join(tmpdir(), 'naby-spike-pages-'));
process.env.NABY_DB_PATH = join(TMP_DIR, 'app.db');
process.env.NABY_HOME = TMP_DIR;

import { DatabaseSync } from 'node:sqlite';
import {
  addUserFact,
  computeBrief,
  ensureFixedPage,
  ensureOrgPage,
  looksLikePersonalIdentifier,
  MEMORY_PAGES_MIGRATED_KEY,
  memoryPageView,
  memoryTree,
  migrateMemoryToPages,
  renameLegacyMePage,
  moveFactsToPage,
  readBrief,
} from '../runtime/memory-pages.js';
import { laterChanges, revertMemoryRevision, revisionRevertible } from '../runtime/memory-revisions.js';
import { composeSystemWithAnyMemory, isPagedMemory, retrievePagedInjection } from '../runtime/memory-pages-inject.js';
import {
  applyFiling,
  filingCandidates,
  filingTargets,
  journalCandidates,
  memoryJournalCursorKey,
  MEMORY_FILING_CURSOR_KEY,
  parseFiling,
  parseJournal,
  pruneJournal,
  readTaxonomy,
} from '../runtime/memory-filing.js';
import { applyAsideFacts, applyAsideImport, mergeAsidePages, importedLines, mapAsidePath, parseAsidePage, planAsideImport, splitAsideEpisodic, splitAsideLine } from '../runtime/aside-memory.js';
import { contentHash, embeddingWork, embeddingRetryDelayMs, scoreEmbeddings, selfCheckProblem, topScores } from '../runtime/memory-embeddings.js';
import { fuseRelevance } from '../runtime/memory-inject.js';
import { applyMarkdownImport, exportMemoryMarkdown, parsePageFile, planMarkdownImport } from '../runtime/memory-markdown.js';
import { buildMemoryReadTools, MEMORY_READ_TOOL_NAME, MEMORY_SEARCH_TOOL_NAME, MEMORY_JOURNAL_TOOL_NAME } from '../runtime/memory-tools.js';
import { MemoryStore } from '../runtime/store/memory-store.js';
import { SCHEMA_VERSION, SqliteStore } from '../runtime/store/sqlite-store.js';
import type { MemoryItem, MemoryWriteRequest, Store } from '../runtime/store/store.js';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, evidence = ''): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${evidence ? `\n      ${evidence}` : ''}`);
}

function onBothDrivers(body: (store: Store, label: string) => void): void {
  for (const [label, make] of [
    ['MemoryStore', () => new MemoryStore()],
    ['SqliteStore', () => new SqliteStore({ path: ':memory:' })],
  ] as const) {
    const store = make();
    try {
      body(store, label);
    } finally {
      store.close();
    }
  }
}

async function onBothDriversAsync(body: (store: Store, label: string) => Promise<void>): Promise<void> {
  for (const [label, make] of [
    ['MemoryStore', () => new MemoryStore()],
    ['SqliteStore', () => new SqliteStore({ path: ':memory:' })],
  ] as const) {
    const store = make();
    try {
      await body(store, label);
    } finally {
      store.close();
    }
  }
}

let seq = 0;
function write(store: Store, over: Partial<MemoryWriteRequest> = {}): MemoryItem {
  seq += 1;
  return store.putMemory({
    scope: 'user',
    scopeKey: 'local',
    type: 'semantic',
    key: `fact-${seq}`,
    value: `a fact numbered ${seq}`,
    provenance: { source: 'artifact', basisKind: 'inferred' },
    confidence: 1,
    requestedStatus: 'confirmed',
    ...over,
  } as MemoryWriteRequest);
}
const STATED = { source: 'user' as const, basisKind: 'stated' as const, evidenceQuote: 'remember this' };

// ---------------------------------------------------------------------------
// (a) schema
// ---------------------------------------------------------------------------
{
  const path = join(TMP_DIR, 'upgrade.db');
  const s1 = new SqliteStore({ path });
  s1.close();
  const raw = new DatabaseSync(path);
  for (const t of ['memory_pages', 'memory_page_members', 'memory_journal', 'memory_revisions']) raw.exec(`DROP TABLE ${t}`);
  raw.exec('PRAGMA user_version = 18');
  raw.exec('DROP TABLE IF EXISTS memory_embeddings');
  raw.close();
  const s2 = new SqliteStore({ path });
  s2.close();
  const check2 = new DatabaseSync(path);
  const tables = (check2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  const ver = (check2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  check2.close();
  check(
    '(a) §13.1: a v18 file gains the v19 tables and is stamped with the current version',
    ['memory_pages', 'memory_page_members', 'memory_journal', 'memory_revisions'].every((t) => tables.includes(t)) &&
      ver === SCHEMA_VERSION &&
      SCHEMA_VERSION >= 19,
    `version ${ver}`,
  );
}

// ---------------------------------------------------------------------------
// (b)(c) migration
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const me1 = write(store, { provenance: STATED });
  const me2 = write(store, { type: 'episodic', provenance: STATED });
  const agent1 = write(store, { type: 'procedural', provenance: STATED });
  const style = write(store, { type: 'procedural', key: 'style/global/terse', provenance: STATED });
  const session = write(store, { scope: 'session', scopeKey: 's-1' });
  const projA = write(store, { scope: 'project', scopeKey: '/work/alpha' });
  const projB = write(store, { scope: 'project', scopeKey: '/work/beta', type: 'procedural' });
  store.touchProject('/work/alpha');
  store.touchProject('/work/beta');
  const proposed = write(store, { scope: 'project', scopeKey: '/work/alpha', requestedStatus: 'proposed' });
  const r = migrateMemoryToPages(store, { projectTitle: (cwd) => `Project ${cwd.split('/').pop()}` });
  const pages = store.listMemoryPages();
  const home = new Map(store.listMemoryMemberships().map((m) => [m.memoryId, m.pageId]));
  const pageOf = (id: string) => pages.find((p) => p.id === home.get(id));
  check(
    `(b/${label}) §13.2: me, agent and two project pages; each fact in its home`,
    r.ran &&
      pages.length === 4 &&
      pageOf(me1.id)?.category === 'me' &&
      pageOf(me2.id)?.category === 'me' &&
      pageOf(agent1.id)?.category === 'agent' &&
      pageOf(projA.id)?.title === 'Project alpha' &&
      pageOf(projB.id)?.scopeKey === '/work/beta' &&
      pageOf(proposed.id)?.scopeKey === '/work/alpha',
    `pages=${pages.map((p) => `${p.category}:${p.title}`).join(', ')} filed=${r.filed}`,
  );
  check(
    `(b/${label}) R1: style and session facts are not filed`,
    !home.get(style.id) && !home.get(session.id),
  );
  const again = migrateMemoryToPages(store);
  check(`(b/${label}) idempotent: the second run does nothing`, !again.ran && !!store.getSetting(MEMORY_PAGES_MIGRATED_KEY));
  const group = store.listMemoryRevisions({ groupId: r.groupId });
  check(
    `(b/${label}) one revision group by actor migration (pages + moves)`,
    group.length >= 4 + r.filed && group.every((g) => g.actor === 'migration'),
    `group=${group.length}`,
  );
  const rev = revertMemoryRevision(store, group[0]!.id);
  const after = store.listMemoryMemberships().filter((m) => m.pageId);
  check(
    `(c/${label}) R41: reverting the migration group unfiles every fact and archives its pages`,
    rev.ok && after.length === 0 && store.listMemoryPages().length === 0,
    JSON.stringify(rev),
  );
});

// ---------------------------------------------------------------------------
// (d) briefs
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const anchored = write(store, { provenance: STATED, value: 'Always answer in Korean' });
  store.setMemoryTierState(anchored.id, { tier: 'anchored', anchorOrigin: 'user' });
  const longA = write(store, { provenance: STATED, value: 'Prefers tables to prose' });
  const longB = write(store, { provenance: STATED, value: 'Works on a Mac' });
  const short = write(store, { value: 'Maybe likes coffee' });
  const off = write(store, { provenance: STATED, value: 'Lives in Seoul' });
  store.setMemoryBrief(off.id, 'off');
  const on = write(store, { value: 'Short one switched on' });
  store.setMemoryBrief(on.id, 'on');
  const email = write(store, { provenance: STATED, value: 'Email is someone@example.com' });
  const proc = write(store, { type: 'procedural', provenance: STATED, value: 'Run the tests before saying done' });
  const brief = readBrief(store, 'me');
  const ids = brief.lines.map((l) => l.item.id);
  check(
    `(d/${label}) R20/R21: anchored first, then on, then long; off and short left out`,
    ids[0] === anchored.id && ids[1] === on.id && ids.includes(longA.id) && ids.includes(longB.id) &&
      !ids.includes(off.id) && !ids.includes(short.id) && !ids.includes(proc.id),
    ids.join(','),
  );
  check(`(d/${label}) R24: a personal identifier is withheld`, brief.withheld.some((f) => f.id === email.id) && !ids.includes(email.id));
  check(`(d/${label}) the agent brief takes procedural facts`, readBrief(store, 'agent').lines.some((l) => l.item.id === proc.id));
  const tight = computeBrief('me', store.getScopedMemory('user', 'local', { status: 'confirmed' }), new Map(), 12);
  check(
    `(d/${label}) R22/R52: over the cap, anchored stays and the rest overflows`,
    tight.lines.some((l) => l.item.id === anchored.id) && tight.overflow.length > 0,
    `tokens=${tight.tokens} overflow=${tight.overflow.length}`,
  );
});
check(
  '(d) R24: email, phone, absolute path detected; plain text not',
  looksLikePersonalIdentifier('mail me at a.b@c.io') &&
    looksLikePersonalIdentifier('010-1234-5678') &&
    looksLikePersonalIdentifier('the repo is /Users/me/code') &&
    !looksLikePersonalIdentifier('prefers short answers'),
);

// ---------------------------------------------------------------------------
// (e)(f) revisions and revert
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const f = write(store, { provenance: STATED, value: 'old value' });
  store.runAsMemoryActor({ actor: 'user', reason: 'edited in settings' }, () => store.updateMemoryValue(f.id, 'new value'));
  const revs = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [f.id] });
  const edit = revs.find((r) => r.op === 'edit');
  check(
    `(e/${label}) R40: create and edit recorded; the edit carries the actor and both values`,
    revs.some((r) => r.op === 'create') && edit?.actor === 'user' && edit.before?.value === 'old value' && edit.after?.value === 'new value',
  );
  const s = write(store, { scope: 'session', scopeKey: 's-9' });
  store.updateMemoryValue(s.id, 'changed');
  check(`(e/${label}) session facts are not recorded`, store.listMemoryRevisions({ targetIds: [s.id] }).length === 0);
  const orig = store.appendMemoryRevision.bind(store);
  (store as unknown as { appendMemoryRevision: unknown }).appendMemoryRevision = () => {
    throw new Error('disk full');
  };
  let threw = false;
  try {
    store.updateMemoryValue(f.id, 'third value');
  } catch {
    threw = true;
  }
  (store as unknown as { appendMemoryRevision: unknown }).appendMemoryRevision = orig;
  check(`(e/${label}) a failed record never fails the write`, !threw && store.getMemoryById(f.id)?.value === 'third value');

  // (f) revert an edit — the newest edit was 'new value' → 'third value' unrecorded; revert the recorded one
  store.updateMemoryValue(f.id, 'fourth value');
  const latest = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [f.id] })[0]!;
  const r1 = revertMemoryRevision(store, latest.id);
  check(
    `(f/${label}) R41: revert writes the earlier value as a new change by 'revert'`,
    r1.ok && store.getMemoryById(f.id)?.value === 'third value' &&
      store.listMemoryRevisions({ targetKind: 'fact', targetIds: [f.id] })[0]?.actor === 'revert',
  );
  const older = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [f.id] }).find((r) => r.op === 'edit' && r.after?.value === 'new value')!;
  const refused = revertMemoryRevision(store, older.id);
  check(`(f/${label}) R41: a revision with later changes is refused without force`, !refused.ok && refused.reason === 'later-changes' && laterChanges(store, older).length > 0);
  const forced = revertMemoryRevision(store, older.id, { force: true });
  check(`(f/${label}) …and applied with force`, forced.ok && store.getMemoryById(f.id)?.value === 'old value');

  const a = write(store, { provenance: STATED, key: 'sup-a', value: 'coffee' });
  const b = write(store, { provenance: STATED, key: 'sup-b', value: 'tea' });
  store.supersedeMemory(a.id, b.id);
  const sup = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [a.id] }).find((r) => r.op === 'supersede')!;
  check(`(f/${label}) supersede recorded and reverted`, !!sup && revertMemoryRevision(store, sup.id).ok && store.getMemoryById(a.id)?.supersededAt === undefined);
  store.setMemoryTierState(b.id, { tier: 'anchored', anchorOrigin: 'user' });
  const anc = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [b.id] }).find((r) => r.op === 'anchor')!;
  check(`(f/${label}) anchor recorded and reverted to its earlier tier`, !!anc && revertMemoryRevision(store, anc.id).ok && store.getMemoryById(b.id)?.tier === 'long');
  store.archiveMemory([a.id]);
  const arc = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [a.id] }).find((r) => r.op === 'archive')!;
  check(`(f/${label}) archive recorded and reverted`, !!arc && revertMemoryRevision(store, arc.id).ok && store.getMemoryById(a.id)?.archivedAt === undefined);
});

// ---------------------------------------------------------------------------
// (g)(h)(i)(j) pages
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const u = write(store, { provenance: STATED, value: 'user fact' });
  const p = write(store, { scope: 'project', scopeKey: '/work/x', value: 'project fact' });
  store.touchProject('/work/x');
  migrateMemoryToPages(store);
  const me = ensureFixedPage(store, 'me');
  const concept = store.putMemoryPage({ category: 'concepts', slug: 'reports', title: 'Reports', scope: 'user', scopeKey: 'local', userCreated: true });
  check(`(g/${label}) R2: a project fact cannot move to a user page`, !moveFactsToPage(store, [p.id], concept.id).ok);
  check(`(g/${label}) a user fact moves to another user page`, moveFactsToPage(store, [u.id], concept.id).ok && store.listMemoryMemberships([u.id])[0]?.pageId === concept.id);
  store.setMemoryPageArchived(concept.id, Date.now());
  const archivedRev = store.listMemoryRevisions({ targetKind: 'page', targetIds: [concept.id] }).find((r) => r.op === 'archive')!;
  check(`(g/${label}) R5: archiving a page files its facts out`, !store.listMemoryMemberships([u.id])[0]?.pageId);
  const back = revertMemoryRevision(store, archivedRev.id);
  check(
    `(g/${label}) R41: reverting the archive restores the page and its facts`,
    back.ok && store.getMemoryPage(concept.id)?.archivedAt === undefined && store.listMemoryMemberships([u.id])[0]?.pageId === concept.id,
    JSON.stringify(back),
  );

  const doomed = write(store, { provenance: STATED, value: 'to be deleted' });
  store.updateMemoryValue(doomed.id, 'edited before delete');
  store.deleteMemory({ id: doomed.id });
  const dRevs = store.listMemoryRevisions({ targetKind: 'fact', targetIds: [doomed.id] });
  check(
    `(h/${label}) R44: a deleted fact keeps its history lines but not its values; delete is not revertible`,
    dRevs.length >= 3 && dRevs.every((r) => !r.before && !r.after) && !revisionRevertible(dRevs[0]!),
  );

  const added = addUserFact(store, me.id, 'I like short answers');
  check(
    `(i/${label}) R63: the user's own fact is confirmed, user tier, stated, filed`,
    added.ok && added.item.status === 'confirmed' && added.item.provenance.source === 'user' &&
      added.item.provenance.basisKind === 'stated' && store.listMemoryMemberships([added.item.id])[0]?.pageId === me.id,
  );
  check(`(i/${label}) secrets and over-long text are refused`, !addUserFact(store, me.id, 'sk-ant-api03-' + 'x'.repeat(40)).ok && !addUserFact(store, me.id, 'y'.repeat(401)).ok);
  const org = ensureOrgPage(store, 'default');
  check(`(i/${label}) the org page is read-only`, !addUserFact(store, org.id, 'nope').ok);

  const loose = write(store, { provenance: STATED, value: 'not filed yet' });
  check(`(j/${label}) R1a: a new fact after the migration is filed into its default page at once`, store.listMemoryMemberships([loose.id])[0]?.pageId === me.id);
  moveFactsToPage(store, [loose.id], undefined); // the user takes it out of every page
  const tree = memoryTree(store);
  const meNode = tree.categories.find((c) => c.id === 'me')!.pages[0]!;
  check(
    `(j/${label}) §10: the tree counts page facts and an unfiled node`,
    meNode.facts >= 1 && tree.unfiled.some((x) => x.scope === 'user' && x.count >= 1) &&
      tree.categories.some((c) => c.id === 'org' && c.readOnly),
    JSON.stringify(tree.unfiled),
  );
  const unfiledView = memoryPageView(store, 'unfiled:user:local');
  check(`(j/${label}) the unfiled view lists the loose fact`, !!unfiledView?.facts.some((f) => f.id === loose.id));
  if (added.ok) store.setMemoryTierState(added.item.id, { tier: 'anchored', anchorOrigin: 'user' });
  const view = memoryPageView(store, me.id)!;
  check(`(j/${label}) §4.2: anchored facts come first and revisions are listed`, view.facts[0]?.tier === 'anchored' && view.revisions.length > 0);
});


// ---------------------------------------------------------------------------
// (k) §9 page-shaped injection, (l) R51 the read tools
// ---------------------------------------------------------------------------
await onBothDriversAsync(async (store, label) => {
  const q = (over: Record<string, unknown> = {}) => ({ sessionId: 's-k', tokenBudget: 2000, cwd: '/work/k', queryText: 'deploy pipeline', ...over });
  // Before the migration: the old block.
  const before = retrievePagedInjection(store, q());
  check(`(k/${label}) before the migration the old block is used`, !isPagedMemory(before));
  migrateMemoryToPages(store);
  const empty = retrievePagedInjection(store, q());
  check(`(k/${label}) migrated but nothing remembered: the system prompt is unchanged`, composeSystemWithAnyMemory('BASE', empty) === 'BASE');
  const pinned = write(store, { provenance: STATED, value: 'Always answer in Korean' });
  store.setMemoryTierState(pinned.id, { tier: 'anchored', anchorOrigin: 'user' });
  const longFact = write(store, { provenance: STATED, value: 'Likes tables' });
  const rule = write(store, { type: 'procedural', provenance: STATED, value: 'Run the tests before saying done' });
  store.touchProject('/work/k');
  const proj = write(store, { scope: 'project', scopeKey: '/work/k', value: 'The deploy pipeline uses GitHub Actions' });
  const other = write(store, { scope: 'project', scopeKey: '/work/other', value: 'deploy pipeline of another project' });
  const me = ensureFixedPage(store, 'me');
  store.putMemoryPage({ id: me.id, category: 'me', slug: 'me', title: me.title, scope: 'user', scopeKey: 'local', userNote: 'Call me Leo' });
  const page = store.putMemoryPage({ category: 'concepts', slug: 'deploy', title: 'Deploy pipeline', scope: 'user', scopeKey: 'local' });
  const inj = retrievePagedInjection(store, q());
  const text = composeSystemWithAnyMemory('BASE', inj) ?? '';
  check(
    `(k/${label}) briefs carry the pinned, long and procedural facts; the note leads`,
    isPagedMemory(inj) && inj.pages.me.some((f) => f.id === pinned.id) && inj.pages.me.some((f) => f.id === longFact.id) &&
      inj.pages.agent.some((f) => f.id === rule.id) && text.includes("(the user's own note) Call me Leo"),
  );
  check(
    `(k/${label}) the relevant project fact is in the tail; another project's never`,
    text.includes('GitHub Actions') && !text.includes('another project') && !inj.items.some((i) => i.id === other.id),
  );
  check(`(k/${label}) a matching page shows in the index with its id`, text.includes(`Deploy pipeline`) && text.includes(page.id));
  check(`(k/${label}) brief facts are not repeated in the tail`, inj.items.filter((i) => i.id === pinned.id).length === 1);
  const scoped = retrievePagedInjection(store, q({ scopes: ['project'] }));
  check(`(k/${label}) a participant's narrowed read keeps the old block`, !isPagedMemory(scoped));
  void proj;

  // (l) tools
  const tools = buildMemoryReadTools({ store, userId: 'local', cwd: '/work/k', orgId: 'default' });
  const otherPage = store.listMemoryPages({ scope: 'project', scopeKey: '/work/other' })[0];
  {
    const read = await tools.executors[MEMORY_READ_TOOL_NAME]!({ page: me.id }, {} as never);
    const byTitle = await tools.executors[MEMORY_READ_TOOL_NAME]!({ page: 'Deploy pipeline' }, {} as never);
    const refused = otherPage ? await tools.executors[MEMORY_READ_TOOL_NAME]!({ page: otherPage.id }, {} as never) : { isError: true, content: '' };
    const search = await tools.executors[MEMORY_SEARCH_TOOL_NAME]!({ query: 'deploy pipeline' }, {} as never);
    store.appendMemoryJournal({ day: '2026-12-04', at: Date.now(), scope: 'user', scopeKey: 'local', title: 'Chose GitHub Actions', body: 'decided today', pageIds: [], memoryIds: [] });
    const journal = await tools.executors[MEMORY_JOURNAL_TOOL_NAME]!({ days: 3 }, {} as never);
    check(`(l/${label}) read: a page by id shows the note and pinned first`, !read.isError && read.content.includes('Call me Leo') && read.content.indexOf('[pinned]') < read.content.indexOf('Likes tables'));
    check(`(l/${label}) read: a page by title`, !byTitle.isError && byTitle.content.includes('# Deploy pipeline'));
    check(`(l/${label}) read: another project's page is refused`, !!refused.isError);
    check(
      `(l/${label}) search: says word match only; finds this project's fact and the page, not the other project's`,
      search.content.startsWith('Search: word match only') && search.content.includes('GitHub Actions') && search.content.includes('memory page') && !search.content.includes('another project'),
      search.content,
    );
    let external = 0;
    const asidePage = store.putMemoryPage({ category: 'concepts', slug: 'aside-x', title: 'From Aside', scope: 'user', scopeKey: 'local', origin: 'aside', importedBody: 'imported text' });
    const ext = buildMemoryReadTools({ store, userId: 'local', cwd: '/work/k', onExternalRead: () => (external += 1) });
    await ext.executors[MEMORY_READ_TOOL_NAME]!({ page: asidePage.id }, {} as never);
    await ext.executors[MEMORY_READ_TOOL_NAME]!({ page: me.id }, {} as never);
    check(`(l/${label}) R89: reading an Aside page marks the turn external; a naby page does not`, external === 1);
    check(`(l/${label}) journal: marked as naby's unverified notes`, journal.content.includes('NOT verified') && journal.content.includes('Chose GitHub Actions'));
  }
});


// ---------------------------------------------------------------------------
// (m) §11 filing and journal rules
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const u1 = write(store, { provenance: STATED, value: 'Report format: conclusion first' });
  const u2 = write(store, { provenance: STATED, value: 'Report format: sources at the end' });
  const p1 = write(store, { scope: 'project', scopeKey: '/work/m', value: 'Deploys go through Actions' });
  store.touchProject('/work/m');
  migrateMemoryToPages(store);
  const cands = filingCandidates(store);
  check(`(m/${label}) candidates: facts sitting in default pages`, [u1.id, u2.id, p1.id].every((id) => cands.some((c) => c.fact.id === id)));
  const target = store.putMemoryPage({ category: 'concepts', slug: 'reports', title: 'Reports', scope: 'user', scopeKey: 'local' });
  const answer = JSON.stringify({
    assignments: [
      { fact: u1.id, newPage: { ref: 'n1', category: 'concepts', title: 'Report format', aliases: ['보고서'] } },
      { fact: u2.id, newPageRef: 'n1' },
      { fact: p1.id, page: target.id }, // R2: a project fact to a user page — dropped
      { fact: 'not-offered', keep: true },
      { fact: u1.id, page: target.id }, // second answer for the same fact — dropped
    ],
  });
  const ops = parseFiling(answer, { candidates: cands, targets: (sc, k) => filingTargets(store, sc, k) });
  check(
    `(m/${label}) R70: the parser keeps one new page for two facts and drops the cross-scope move`,
    ops.length === 1 && ops[0]!.kind === 'new' && (ops[0] as { factIds: string[] }).factIds.length === 2,
    JSON.stringify(ops),
  );
  check(`(m/${label}) R70: me / agent / org categories are refused for a new page`, parseFiling(JSON.stringify({ assignments: [{ fact: u1.id, newPage: { category: 'org', title: 'x' } }] }), { candidates: cands, targets: (sc, k) => filingTargets(store, sc, k) }).length === 0);
  check(`(m/${label}) broken JSON is no-op`, parseFiling('not json', { candidates: cands, targets: () => [] }).length === 0);
  const applied = store.runAsMemoryActor({ actor: 'filing' }, () => applyFiling(store, ops));
  const newPage = store.listMemoryPages({ category: 'concepts' }).find((p) => p.title === 'Report format');
  check(
    `(m/${label}) applied: the page exists, both facts moved, the move is labelled filing`,
    applied.created === 1 && !!newPage && store.listMemoryMemberships([u1.id, u2.id]).every((m) => m.pageId === newPage.id) &&
      store.listMemoryRevisions({ targetIds: [u1.id] })[0]?.actor === 'filing',
  );
  store.setSetting(MEMORY_FILING_CURSOR_KEY, String(Math.max(...cands.map((c) => c.fact.createdAt))));
  check(`(m/${label}) the cursor stops the same facts being offered again`, filingCandidates(store).length === 0);
  moveFactsToPage(store, [p1.id], undefined);
  store.runAsMemoryActor({ actor: 'user' }, () => moveFactsToPage(store, [p1.id], store.listMemoryPages({ scope: 'project', scopeKey: '/work/m' })[0]!.id));
  store.setSetting(MEMORY_FILING_CURSOR_KEY, '0');
  check(`(m/${label}) a fact the user placed is not offered`, !filingCandidates(store).some((c) => c.fact.id === p1.id));

  // journal
  const sid = store.createSession('', 'j', '/work/m').sessionId;
  store.appendMessage(sid, { role: 'user', content: 'We decided to ship on Friday' });
  store.appendMessage(sid, { role: 'assistant', content: 'Noted.' });
  const now = Date.now();
  check(`(m/${label}) R11: a session active a moment ago is not due yet`, journalCandidates(store, now).length === 0);
  const later = journalCandidates(store, now + 11 * 60_000);
  check(`(m/${label}) R11: quiet for 10 minutes → due`, later.some((c) => c.sessionId === sid));
  store.setSetting(memoryJournalCursorKey(sid), '1');
  check(`(m/${label}) after the cursor moves it is not due`, !journalCandidates(store, now + 11 * 60_000).some((c) => c.sessionId === sid));
  const parsed = parseJournal(
    JSON.stringify({ entries: [{ title: 'Ship on Friday', body: 'Decided.', pages: [newPage!.id, 'nope'] }, { title: 'sk-ant-api03-' + 'x'.repeat(40), body: '' }] }),
    { pageIds: new Set([newPage!.id]) },
  );
  check(`(m/${label}) R12: secrets dropped, unknown pages dropped`, parsed.length === 1 && parsed[0]!.pageIds.length === 1);
  store.appendMemoryJournal({ day: '2026-01-01', at: now - 400 * 86_400_000, scope: 'user', scopeKey: 'local', title: 'old', body: '', pageIds: [], memoryIds: [] });
  check(`(m/${label}) R16: entries past 180 days are pruned`, pruneJournal(store, now) === 1);
  check(`(m/${label}) R30: the default taxonomy per language, a custom one wins`, readTaxonomy(store, 'ko').text.startsWith('# 기억 분류 규칙') && (store.setSetting('memory.taxonomy', 'mine'), readTaxonomy(store).text === 'mine'));
});


// ---------------------------------------------------------------------------
// (n) §12a Aside import (pure rules + apply)
// ---------------------------------------------------------------------------
{
  const page = '# Table Style\n\n---\nslug: table-style\ntitle: Table style rules\naliases:\n  - 표 정책\n  - tables\ncategory: concepts\n---\n\n## Current\n\n- Tables span the full width\n**Cells**: no running sentences\n\n## History\n\n- 2026-10-01: noted\n';
  const p = parseAsidePage(page);
  check('(n) frontmatter after the H1: slug, title, aliases', p.h1 === 'Table Style' && p.front.slug === 'table-style' && p.front.title === 'Table style rules' && p.front.aliases.join('|') === '표 정책|tables');
  const ep = splitAsideEpisodic('2026-12-04', '# 2026-12-04\n\n## 09:49 First thing\n\nbody one\n\n## 10:00 Second thing\nbody two\n');
  check('(n) a day file splits into its ## HH:MM entries', ep.length === 2 && ep[0]!.time === '09:49' && ep[1]!.title === 'Second thing' && ep[1]!.body === 'body two');
  check(
    '(n) R88 mapping: USER/MEMORY briefs, sites→services, episodic→journal, routines, TAXONOMY and dot files skipped',
    mapAsidePath('USER.md').kind === 'brief' && (mapAsidePath('sites/figma.com.md') as { category: string }).category === 'services' &&
      mapAsidePath('episodic/2026-12-04.md').kind === 'journal' && mapAsidePath('routines/x/MEMORY.md').kind === 'routine' &&
      mapAsidePath('TAXONOMY.md').kind === 'skip' && mapAsidePath('.history.jsonl').kind === 'skip',
  );
  const lines = importedLines(page);
  check('(n) R91a the lines are the Current section, Markdown kept for rendering', lines.length === 2 && lines[0] === 'Tables span the full width' && lines[1]!.replace(/\*\*/g, '') === 'Cells: no running sentences');
  const long = `**Tables**: ${'Every table spans the page. '.repeat(20)}`;
  const parts = splitAsideLine(long, 400);
  check('(n) R91a a long line splits at sentence ends, each piece ≤ 400 and carrying its bold label', parts.length > 1 && parts.every((x) => x.length <= 400 && x.startsWith('**Tables**:')));
  check('(n) R91a a short line stays whole', splitAsideLine('Prefers tables', 400).join('|') === 'Prefers tables');
}
onBothDrivers((store, label) => {
  store.touchProject('/w/naby');
  migrateMemoryToPages(store);
  const files = [
    { path: 'USER.md', text: '# User Briefing\n\n## Profile\n\n**Location**: Incheon\n', sha256: 'u1' },
    { path: 'concepts/table-style.md', text: '# Tables\n\n---\ntitle: Table style rules\ncategory: concepts\n---\n\n## Current\n- full width\n', sha256: 't1' },
    { path: 'projects/naby.md', text: '# naby\n\n---\nslug: naby\ntitle: naby app\n---\n\nRepo: `/w/naby`\n', sha256: 'n1' },
    { path: 'projects/other.md', text: '# Other\n\n---\ntitle: Something else\n---\n', sha256: 'o1' },
    { path: 'routines/r1/MEMORY.md', text: '# Job\n', sha256: 'r1' },
    { path: 'episodic/2026-12-04.md', text: '## 09:00 Did a thing\nok\n', sha256: 'e1' },
  ];
  const plan = planAsideImport(files, { projects: [{ cwd: '/w/naby', title: 'naby' }], imported: [] });
  const naby = plan.items.find((i) => i.path === 'projects/naby.md')!;
  const other = plan.items.find((i) => i.path === 'projects/other.md')!;
  check(`(n/${label}) a project page that names the folder joins that project; others go to external-projects`, naby.scope === 'project' && naby.scopeKey === '/w/naby' && other.category === 'external-projects');
  const factsBefore = store.listTieredMemory().length + store.getScopedMemory('user', 'local', { status: 'proposed' }).length;
  const enabled = new Set(['me', 'concepts', 'projects', 'external-projects', 'journal']);
  const r = store.runAsMemoryActor({ actor: 'import-aside' }, () => applyAsideImport(store, plan, new Map(files.map((f) => [f.path, f])), enabled));
  const asidePages = store.listMemoryPages().filter((p) => p.origin === 'aside');
  check(
    `(n/${label}) R89 apply: pages with the text as body, origin aside; the page step itself writes no fact rows; routines left out`,
    r.created === 4 && asidePages.length === 4 && asidePages.every((p) => !!p.importedBody) &&
      store.listTieredMemory().length + store.getScopedMemory('user', 'local', { status: 'proposed' }).length === factsBefore &&
      !asidePages.some((p) => p.importRef === 'routines/r1/MEMORY.md'),
  );
  const facts = store.runAsMemoryActor({ actor: 'import-aside' }, () => applyAsideFacts(store, { maxValue: 400, isSecret: () => false }));
  const loc = store.getScopedMemory('user', 'local', { search: 'Incheon' })[0];
  const meId = ensureFixedPage(store, 'me').id;
  check(
    `(n/${label}) R91a the lines become confirmed artifact-tier memory: USER.md → 나, a project page → its project scope`,
    facts.added === 3 && loc?.status === 'confirmed' && loc.provenance.source === 'artifact' && loc.value === '**Location**: Incheon' &&
      store.listMemoryMemberships([loc.id])[0]?.pageId === meId && store.getScopedMemory('project', '/w/naby', { search: '/w/naby' }).length === 1,
    JSON.stringify(facts),
  );
  check(
    `(n/${label}) R91b the 나 line is left for the tidy pass; subject lines with nothing to compete with are stamped reviewed`,
    facts.toTidy === 1 && store.listUnreviewedMemory(100).some((m) => m.id === loc?.id) &&
      !store.listUnreviewedMemory(100).some((m) => m.value === 'full width'),
    JSON.stringify(facts),
  );
  const tree = memoryTree(store);
  const treeIds = new Set(tree.categories.flatMap((c) => c.pages.map((p) => p.id)));
  const userMd = store.listMemoryPages().find((p) => p.importRef === 'USER.md')!;
  const nabyProj = store.listMemoryPages().find((p) => p.importRef === 'projects/naby.md')!;
  const projOwn = store.listMemoryPages({ scope: 'project', scopeKey: '/w/naby', category: 'projects' }).find((p) => p.slug === 'project')!;
  const projFact = store.getScopedMemory('project', '/w/naby', { search: '/w/naby' })[0];
  check(
    `(n/${label}) R91e USER.md and a matched project page are merged: not tree nodes; their lines sit on 나 / the project's page; the counterpart lists the source`,
    !treeIds.has(userMd.id) && !treeIds.has(nabyProj.id) && treeIds.has(meId) &&
      store.listMemoryMemberships([projFact!.id])[0]?.pageId === projOwn.id &&
      (memoryPageView(store, meId)?.sources ?? []).some((x) => x.importRef === 'USER.md') &&
      (memoryPageView(store, projOwn.id)?.sources ?? []).some((x) => x.importRef === 'projects/naby.md'),
  );
  // A fact left on a merged page (imported before R91e) moves to the counterpart.
  store.setMemoryPageOf([loc!.id], userMd.id);
  const me = ensureFixedPage(store, 'me');
  store.putMemoryPage({ id: me.id, slug: me.slug, category: me.category, title: '나', aliases: me.aliases, scope: me.scope, scopeKey: me.scopeKey, userNote: 'keep this note', origin: me.origin });
  const renamed = renameLegacyMePage(store);
  const meAfter = store.getMemoryPage(me.id)!;
  check(`(n/${label}) the old '나' title becomes '사용자', the note kept; a chosen title is left alone`, renamed && meAfter.title === '사용자' && meAfter.userNote === 'keep this note' && !renameLegacyMePage(store));
  check(`(n/${label}) R91e mergeAsidePages moves facts off merged pages`, mergeAsidePages(store) === 1 && store.listMemoryMemberships([loc!.id])[0]?.pageId === meId);
  const factsAgain = applyAsideFacts(store, { maxValue: 400, isSecret: () => false });
  check(`(n/${label}) R91a idempotent: a second pass adds nothing`, factsAgain.added === 0, JSON.stringify(factsAgain));
  check(`(n/${label}) journal entries come in with origin aside`, store.listMemoryJournal().some((e) => e.origin === 'aside' && e.title === 'Did a thing'));
  check(`(n/${label}) the fixed 나 page is still found by slug next to the Aside USER.md page`, ensureFixedPage(store, 'me').slug === 'me');
  // R93 re-import: one changed, one gone, journal not duplicated.
  const files2 = files.filter((f) => f.path !== 'projects/other.md').map((f) => (f.path === 'concepts/table-style.md' ? { ...f, text: f.text + '- more\n', sha256: 't2' } : f));
  const plan2 = planAsideImport(files2, { projects: [{ cwd: '/w/naby', title: 'naby' }], imported: store.listMemoryPages().filter((p) => p.origin === 'aside') });
  check(
    `(n/${label}) R93 re-import: changed / unchanged / removed are told apart`,
    plan2.items.find((i) => i.path === 'concepts/table-style.md')?.status === 'changed' &&
      plan2.items.find((i) => i.path === 'USER.md')?.status === 'unchanged' && plan2.removed.length === 1,
  );
  const r2 = applyAsideImport(store, plan2, new Map(files2.map((f) => [f.path, f])), enabled);
  check(`(n/${label}) …updated 1, archived 1, journal not duplicated`, r2.updated === 1 && r2.archived === 1 && r2.journal === 0, JSON.stringify(r2));
});


// ---------------------------------------------------------------------------
// (o) §9a embeddings: storage, work list, fusion
// ---------------------------------------------------------------------------
{
  const fused = fuseRelevance(new Map([['a', 2], ['b', 1]]), new Map([['c', 0.9], ['b', 0.8], ['a', 0.1]]), ['a', 'b', 'c', 'd']);
  check('(o) R59 RRF: in both lists beats one list; outside both scores nothing', (fused.get('b') ?? 0) > (fused.get('c') ?? 0) && (fused.get('a') ?? 0) > (fused.get('c') ?? 0) && !fused.has('d'));
  check('(o) without semantic scores the lexical scores are unchanged', JSON.stringify([...fuseRelevance(new Map([['a', 3]]), undefined, ['a'])]) === JSON.stringify([['a', 3]]));
  check('(o) content hash is stable and changes with the text', contentHash('abc') === contentHash('abc') && contentHash('abc') !== contentHash('abd'));
  check('(o) R58a self-check: size, NaN, slowness', selfCheckProblem(new Float32Array(384), 384, 10) === undefined && !!selfCheckProblem(new Float32Array(10), 384, 10) && !!selfCheckProblem(Float32Array.from([NaN]), 1, 10) && !!selfCheckProblem(new Float32Array(384), 384, 9000));
  check('(o) R58a back-off: 1, 2, 4 … 30 minutes', embeddingRetryDelayMs(1) === 60_000 && embeddingRetryDelayMs(2) === 120_000 && embeddingRetryDelayMs(10) === 30 * 60_000);
}
onBothDrivers((store, label) => {
  migrateMemoryToPages(store);
  const f1 = write(store, { provenance: STATED, value: '발표 자료는 슬라이드로 만든다' });
  const f2 = write(store, { provenance: STATED, value: '커밋은 요청할 때만 한다' });
  const v = (xs: number[]) => Float32Array.from(xs);
  const w1 = embeddingWork(store, 'm1');
  check(`(o/${label}) R58 work: every live fact and page needs an embedding at first`, w1.todo.some((t) => t.id === f1.id) && w1.todo.some((t) => t.kind === 'page'));
  for (const t of w1.todo) store.putMemoryEmbedding({ targetKind: t.kind, targetId: t.id, modelId: 'm1', contentHash: t.hash, vector: t.id === f1.id ? v([1, 0]) : v([0, 1]) });
  check(`(o/${label}) …and nothing once stored`, embeddingWork(store, 'm1').todo.length === 0);
  store.updateMemoryValue(f2.id, '커밋은 사용자가 요청할 때만 한다');
  const w2 = embeddingWork(store, 'm1');
  check(`(o/${label}) a changed value is re-embedded`, w2.todo.length === 1 && w2.todo[0]!.id === f2.id);
  store.deleteMemory({ id: f2.id });
  check(`(o/${label}) a deleted fact's embedding is reported gone`, embeddingWork(store, 'm1').gone.some((g) => g.id === f2.id));
  const stored = store.listMemoryEmbeddings({ modelId: 'm1' });
  check(`(o/${label}) vectors round-trip as Float32Array`, stored.find((e) => e.targetId === f1.id)?.vector[0] === 1);
  const scores = scoreEmbeddings(v([1, 0]), stored);
  check(`(o/${label}) scoring and top-k`, topScores(scores, 1)[0]?.id === f1.id);
  check(`(o/${label}) another model's rows are dropped on a model change`, store.deleteMemoryEmbeddings({ exceptModelId: 'm2' }) === stored.length && store.listMemoryEmbeddings({ modelId: 'm1' }).length === 0);
  // fusion through the paged injection
  // The target is the OLDEST row, so the recency fallback alone never reaches it.
  const target = write(store, { scope: 'project', scopeKey: '/w/o', value: 'Slides use one red accent per page' });
  const t0 = Date.now();
  while (Date.now() === t0) { /* next millisecond */ }
  const many = Array.from({ length: 30 }, (_, i) => write(store, { scope: 'project', scopeKey: '/w/o', value: `unrelated note ${i}` }));
  const q = { sessionId: 's-o', tokenBudget: 60, cwd: '/w/o', queryText: '발표 자료 규칙' };
  const without = retrievePagedInjection(store, q);
  const withSem = retrievePagedInjection(store, { ...q, semanticScores: new Map([[target.id, 0.6], ...many.map((m) => [m.id, 0.05] as [string, number])]) });
  check(
    `(o/${label}) R59: a semantic match with no shared words reaches the tail under a tight budget`,
    !without.items.some((i) => i.id === target.id) && withSem.items.some((i) => i.id === target.id),
    `without=${without.items.some((i) => i.id === target.id)} with=${withSem.items.some((i) => i.id === target.id)} n=${withSem.items.length}`,
  );
});


// ---------------------------------------------------------------------------
// (p) §12 Markdown export and import
// ---------------------------------------------------------------------------
onBothDrivers((store, label) => {
  const pinned = write(store, { provenance: STATED, value: 'Always answer in Korean' });
  store.setMemoryTierState(pinned.id, { tier: 'anchored', anchorOrigin: 'user' });
  const a = write(store, { provenance: STATED, value: 'Likes tables' });
  const b = write(store, { provenance: STATED, value: 'Multi-line\nmemory value' });
  const rule = write(store, { type: 'procedural', provenance: STATED, value: 'Run tests first' });
  store.touchProject('/w/p');
  const proj = write(store, { scope: 'project', scopeKey: '/w/p', value: 'Uses Actions' });
  migrateMemoryToPages(store, { projectTitle: () => 'Proj' });
  const concept = store.putMemoryPage({ category: 'concepts', slug: 'reports', title: 'Reports', scope: 'user', scopeKey: 'local', userNote: 'old note' });
  store.appendMemoryJournal({ day: '2026-12-04', at: Date.now(), scope: 'user', scopeKey: 'local', title: 'Did it', body: 'ok', pageIds: [], memoryIds: [] });
  const files = exportMemoryMarkdown(store, { language: 'ko', projectTitle: () => 'Proj' });
  const paths = files.map((f) => f.path);
  check(
    `(p/${label}) R80 export: README, ME, AGENT, TAXONOMY, concept page, project page, journal`,
    ['README.md', 'ME.md', 'AGENT.md', 'TAXONOMY.md', 'concepts/reports.md', 'projects/proj/_project.md', 'journal/2026-12-04.md'].every((x) => paths.includes(x)),
    paths.join(', '),
  );
  const me = files.find((f) => f.path === 'ME.md')!;
  const parsed = parsePageFile(me.text);
  check(`(p/${label}) a page file reads back: id, facts with markers, multi-line kept`, parsed.fields.id !== undefined && parsed.facts.some((f) => f.id === pinned.id) && parsed.facts.some((f) => f.id === b.id && f.value === 'Multi-line\nmemory value'));
  check(`(p/${label}) an unchanged export plans nothing`, planMarkdownImport(store, files).changes.length === 0, JSON.stringify(planMarkdownImport(store, files).changes.slice(0, 3)));
  // Edit the files the way a person would.
  const edited = files.map((f) => {
    if (f.path === 'ME.md') {
      return { ...f, text: f.text.replace('Likes tables', 'Likes tables and lists').replace(/- Multi-line[\s\S]*?-->\n?/, '') + '- A brand new memory\n' };
    }
    if (f.path === 'concepts/reports.md') return { ...f, text: f.text.replace('old note', 'new note') };
    if (f.path === 'AGENT.md') return { ...f, text: f.text.replace(/- Run tests first <!--[^>]*-->\n?/, '') };
    if (f.path === 'projects/proj/_project.md') return { ...f, text: f.text };
    return f;
  });
  // Move "Run tests first" into the concept page file.
  const conceptIdx = edited.findIndex((f) => f.path === 'concepts/reports.md');
  edited[conceptIdx] = { ...edited[conceptIdx]!, text: edited[conceptIdx]!.text + `- Run tests first <!-- fact:${rule.id} tier:long -->\n` };
  // A project fact pushed into a user page is refused (R2).
  edited[conceptIdx] = { ...edited[conceptIdx]!, text: edited[conceptIdx]!.text + `- Uses Actions <!-- fact:${proj.id} tier:short -->\n` };
  const plan = planMarkdownImport(store, edited);
  const kinds = plan.changes.map((c) => c.kind).sort().join(',');
  check(`(p/${label}) R81 plan: edit, add, remove, note, move; the cross-scope move is skipped`, kinds === 'add,edit,move,note,remove' && plan.skipped.some((s) => s.reason === 'scope'), `${kinds} / ${JSON.stringify(plan.skipped)}`);
  const r = store.runAsMemoryActor({ actor: 'import' }, () => applyMarkdownImport(store, plan, new Set(plan.changes.map((c) => c.id))));
  check(
    `(p/${label}) applied: the edit is the user's, the deleted line is archived (not deleted), the move and note landed`,
    r.applied === 5 && store.getMemoryById(a.id)?.value === 'Likes tables and lists' && store.getMemoryById(a.id)?.provenance.source === 'user' &&
      store.getMemoryById(b.id)?.archivedAt !== undefined && store.listMemoryMemberships([rule.id])[0]?.pageId === concept.id &&
      store.getMemoryPage(concept.id)?.userNote === 'new note',
    JSON.stringify(r),
  );
  check(`(p/${label}) the import is in the history as 'import'`, store.listMemoryRevisions({ targetIds: [a.id] })[0]?.actor === 'import');
  // A pinned memory is not archived from a file.
  const meNow = exportMemoryMarkdown(store, { language: 'ko' }).map((f) => (f.path === 'ME.md' ? { ...f, text: f.text.replace(/- Always answer in Korean <!--[^>]*-->\n?/, '') } : f));
  const plan2 = planMarkdownImport(store, meNow);
  const r2 = applyMarkdownImport(store, plan2, new Set(plan2.changes.map((c) => c.id)));
  check(`(p/${label}) a pinned memory deleted in the file is refused, not archived`, r2.failed.length === 1 && store.getMemoryById(pinned.id)?.archivedAt === undefined);
});

rmSync(TMP_DIR, { recursive: true, force: true });
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed}/${passed + failed} memory-pages checks`);
process.exit(failed === 0 ? 0 : 1);
