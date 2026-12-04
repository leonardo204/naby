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
  moveFactsToPage,
  readBrief,
} from '../runtime/memory-pages.js';
import { laterChanges, revertMemoryRevision, revisionRevertible } from '../runtime/memory-revisions.js';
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
  raw.close();
  const s2 = new SqliteStore({ path });
  s2.close();
  const check2 = new DatabaseSync(path);
  const tables = (check2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
  const ver = (check2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  check2.close();
  check(
    '(a) §13.1: a v18 file gains the four v19 tables and is stamped 19',
    ['memory_pages', 'memory_page_members', 'memory_journal', 'memory_revisions'].every((t) => tables.includes(t)) &&
      ver === 19 &&
      SCHEMA_VERSION === 19,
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

rmSync(TMP_DIR, { recursive: true, force: true });
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed}/${passed + failed} memory-pages checks`);
process.exit(failed === 0 ? 0 : 1);
