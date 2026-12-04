// src/runtime/memory-markdown.ts
//
// MEMORY AS MARKDOWN FILES — export and import (specs/memory-pages.md §12, MP-M4).
//
// EXPORT (R80) writes the tree the memory window shows as a folder of Markdown
// files: `ME.md`, `AGENT.md`, `TAXONOMY.md`, one file per page under its
// category (`projects/<project>/…` for project pages), `journal/YYYY-MM-DD.md`
// and a short `README.md` on how to edit. A page file is frontmatter + the
// user's note + its facts, each fact one list item ending in a marker comment
// `<!-- fact:<id> tier:<tier> -->` that ties the line back to its row.
//
// IMPORT (R81) never writes on its own. It reads an edited folder, compares it
// with the store and PLANS changes — note and title edits, fact edits, new
// lines, lines moved to another page, lines deleted, filing rules — each with a
// stable id, so the screen can show a diff and the user picks. Applying a pick
// goes through the same paths a person's edit in the window takes:
//
//   * a changed line → `updateMemoryValue` (the user's words, `user` tier);
//   * a new line → `addUserFact` (user tier, stated);
//   * a moved line → `moveFactsToPage` (the scope rule, R2, still holds);
//   * a deleted line → ARCHIVED, not deleted — restorable for 30 days;
//   * tiers, trust and evidence quotes cannot be changed from a file;
//   * imported (Aside / org) pages and the journal are exported read-only and
//     ignored on import.
//
// Pure apart from store reads and the apply step. The shell zips and unzips.

import { readTaxonomy, MEMORY_TAXONOMY_KEY, DEFAULT_TAXONOMY, MEMORY_TAXONOMY_MAX } from './memory-filing.js';
import { addUserFact, categoryOf, fileableFact, liveFact, moveFactsToPage, orderPageFacts, slugify, USER_SCOPE_KEY } from './memory-pages.js';
import { contentHash } from './memory-embeddings.js';
import type { MemoryItem, MemoryJournalEntry, MemoryPage, Store } from './store/store.js';

export type MarkdownFile = { path: string; text: string };

const FACT_MARK = /\s*<!--\s*fact:([\w.-]+)(?:\s+tier:(\w+))?\s*-->\s*$/;

/** YAML-ish frontmatter writer for the few fields a page file carries. */
function frontmatter(fields: Record<string, string | string[] | undefined>): string {
  const out = ['---'];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      out.push(`${k}:`);
      for (const x of v) out.push(`  - ${JSON.stringify(x)}`);
    } else out.push(`${k}: ${JSON.stringify(v)}`);
  }
  out.push('---');
  return out.join('\n');
}

/** Parse the frontmatter written above (and tolerate light hand edits). */
export function parseFrontmatter(text: string): { fields: Record<string, string | string[]>; body: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return { fields: {}, body: text };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { fields: {}, body: text };
  const fields: Record<string, string | string[]> = {};
  let listKey: string | undefined;
  const unq = (v: string) => {
    const t = v.trim();
    if (t.startsWith('"')) {
      try {
        return JSON.parse(t) as string;
      } catch {
        return t.slice(1, -1);
      }
    }
    return t.replace(/^'|'$/g, '');
  };
  for (const l of lines.slice(1, end)) {
    const item = /^\s+-\s+(.*)$/.exec(l);
    if (item && listKey) {
      (fields[listKey] as string[]).push(unq(item[1]!));
      continue;
    }
    const kv = /^([A-Za-z_]+):\s*(.*)$/.exec(l);
    if (!kv) continue;
    if (kv[2]!.trim() === '') {
      listKey = kv[1]!;
      fields[listKey] = [];
    } else {
      listKey = undefined;
      fields[kv[1]!] = unq(kv[2]!);
    }
  }
  return { fields, body: lines.slice(end + 1).join('\n') };
}

const HEAD = {
  ko: { note: '## 내 메모', facts: '## 지금 아는 것', imported: '## 가져온 내용 (읽기 전용)' },
  en: { note: '## My note', facts: '## What naby knows', imported: '## Imported text (read-only)' },
};

function factLine(f: MemoryItem): string {
  const value = f.value.replace(/\r\n/g, '\n').split('\n').join('\n  ');
  return `- ${value} <!-- fact:${f.id} tier:${f.status === 'proposed' ? 'proposed' : f.tier ?? 'short'} -->`;
}

/** The text of one page file. */
export function renderPageFile(page: MemoryPage, facts: readonly MemoryItem[], language: 'ko' | 'en'): string {
  const h = HEAD[language];
  const readOnly = page.origin !== 'naby' || !!categoryOf(page.category)?.readOnly;
  const parts = [
    frontmatter({
      id: page.id,
      category: page.category,
      slug: page.slug,
      title: page.title,
      aliases: page.aliases.length ? [...page.aliases] : undefined,
      scope: page.scope,
      scopeKey: page.scopeKey,
      origin: page.origin !== 'naby' ? page.origin : undefined,
      readOnly: readOnly ? 'true' : undefined,
    }),
    '',
    `# ${page.title}`,
    '',
    h.note,
    '',
    page.userNote ?? '',
    '',
    h.facts,
    '',
    ...orderPageFacts(facts).map(factLine),
  ];
  if (page.importedBody) parts.push('', h.imported, '', page.importedBody.trim());
  return `${parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

function journalFile(day: string, entries: readonly MemoryJournalEntry[]): string {
  const lines = [`# ${day}`, ''];
  for (const e of [...entries].sort((a, b) => a.at - b.at)) {
    const t = new Date(e.at);
    lines.push(`## ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')} ${e.title}${e.origin === 'aside' ? ' (Aside)' : ''}`, '', e.body.trim(), '');
  }
  return `${lines.join('\n').trim()}\n`;
}

const README = {
  ko: [
    '# naby 기억 내보내기',
    '',
    '이 폴더는 나비가 기억하는 것을 Markdown으로 내보낸 것입니다. 정본은 나비 앱의 데이터베이스이고, 이 파일들은 사본입니다.',
    '',
    '## 고친 뒤 들여오기',
    '',
    '- 문서의 "내 메모"를 고치거나, 제목·다른 이름(frontmatter)을 고칠 수 있습니다.',
    '- 기억 줄의 글을 고치면 그 기억이 바뀝니다. 줄 끝의 `<!-- fact:... -->` 표시는 지우지 마세요. 그 표시로 어느 기억인지 압니다.',
    '- 표시 없이 새 줄을 쓰면 새 기억이 됩니다.',
    '- 줄을 다른 문서 파일로 옮기면 그 기억이 그 문서로 옮겨집니다(같은 범위끼리만).',
    '- 줄을 지우면 그 기억은 보관됩니다. 30일 안에 앱에서 되살릴 수 있습니다.',
    '- 단계(고정 등), 신뢰 등급, 근거 인용은 파일로 바꿀 수 없습니다. `readOnly: "true"`인 문서와 `journal/` 폴더는 들여오지 않습니다.',
    '- 고친 폴더를 zip으로 묶어 나비 앱의 기억 문서 창 › 들여오기에서 고르세요. 바뀐 점을 보여 주고, 고른 것만 반영합니다.',
  ].join('\n'),
  en: [
    '# naby memory export',
    '',
    "This folder is naby's memory exported as Markdown. The app's database is the original; these files are a copy.",
    '',
    '## Editing and importing back',
    '',
    '- Edit a page\'s "My note", or its title and other names (frontmatter).',
    '- Edit a memory line to change that memory. Keep the `<!-- fact:... -->` marker at the end of the line: it says which memory it is.',
    '- A new line without a marker becomes a new memory.',
    '- Move a line to another page file to move the memory there (same scope only).',
    '- Delete a line to archive the memory. You can restore it in the app for 30 days.',
    '- Tiers (pinned etc.), trust and evidence quotes cannot be changed from a file. Pages with `readOnly: "true"` and the `journal/` folder are not imported.',
    "- Zip the edited folder and choose it in naby's memory pages window › Import. You see what changed and apply only what you pick.",
  ].join('\n'),
};

/** Every live, fileable fact of a store, plus proposed ones of the user and projects. */
function allFacts(store: Store): MemoryItem[] {
  const out = store.listTieredMemory().filter((m) => fileableFact(m) && liveFact(m));
  out.push(...store.getScopedMemory('user', USER_SCOPE_KEY, { status: 'proposed' }).filter(fileableFact));
  for (const p of store.listProjects()) out.push(...store.getScopedMemory('project', p.cwd, { status: 'proposed' }).filter(fileableFact));
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** R80: the whole memory as files. */
export function exportMemoryMarkdown(
  store: Store,
  opts: { language: 'ko' | 'en'; projectTitle?: (cwd: string) => string },
): MarkdownFile[] {
  const title = opts.projectTitle ?? ((cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd);
  const facts = allFacts(store);
  const home = new Map(store.listMemoryMemberships(facts.map((f) => f.id)).map((m) => [m.memoryId, m.pageId]));
  const byPage = new Map<string, MemoryItem[]>();
  const unfiled = new Map<string, MemoryItem[]>();
  for (const f of facts) {
    const pid = home.get(f.id);
    if (pid) byPage.set(pid, [...(byPage.get(pid) ?? []), f]);
    else unfiled.set(`${f.scope}\u0000${f.scopeKey}`, [...(unfiled.get(`${f.scope}\u0000${f.scopeKey}`) ?? []), f]);
  }
  const files: MarkdownFile[] = [{ path: 'README.md', text: `${README[opts.language]}\n` }];
  const used = new Set<string>();
  const unique = (p: string) => {
    let path = p;
    for (let n = 2; used.has(path); n += 1) path = p.replace(/\.md$/, `-${n}.md`);
    used.add(path);
    return path;
  };
  for (const page of store.listMemoryPages()) {
    let path: string;
    if ((page.category === 'me' || page.category === 'agent') && page.slug === page.category) {
      path = page.category === 'me' ? 'ME.md' : 'AGENT.md';
    } else if (page.scope === 'project') {
      path = `projects/${slugify(title(page.scopeKey))}/${page.slug === 'project' ? '_project' : page.slug}.md`;
    } else {
      path = `${page.category}/${page.slug}.md`;
    }
    files.push({ path: unique(path), text: renderPageFile(page, byPage.get(page.id) ?? [], opts.language) });
  }
  for (const [k, list] of unfiled) {
    const [scope, scopeKey] = k.split('\u0000');
    const pseudo: MemoryPage = {
      id: `unfiled:${scope}:${scopeKey}`,
      category: 'unfiled',
      slug: 'unfiled',
      title: opts.language === 'ko' ? `분류 전 — ${scope === 'project' ? title(scopeKey!) : scope}` : `Unfiled — ${scope === 'project' ? title(scopeKey!) : scope}`,
      aliases: [],
      scope: scope as MemoryPage['scope'],
      scopeKey: scopeKey!,
      origin: 'naby',
      userCreated: false,
      createdAt: 0,
      updatedAt: 0,
    };
    files.push({ path: unique(`_unfiled/${scope}-${slugify(scope === 'project' ? title(scopeKey!) : scopeKey!)}.md`), text: renderPageFile(pseudo, list, opts.language) });
  }
  files.push({ path: 'TAXONOMY.md', text: `${readTaxonomy(store, opts.language).text.trim()}\n` });
  const days = new Map<string, MemoryJournalEntry[]>();
  for (const e of store.listMemoryJournal({ limit: 100_000 })) days.set(e.day, [...(days.get(e.day) ?? []), e]);
  for (const [day, list] of [...days.entries()].sort()) files.push({ path: `journal/${day}.md`, text: journalFile(day, list) });
  return files;
}

// ---------------------------------------------------------------------------
// Import (R81)
// ---------------------------------------------------------------------------

export type ParsedPageFile = {
  fields: Record<string, string | string[]>;
  title?: string;
  note: string;
  facts: { id?: string; value: string }[];
};

/** Read one page file back: frontmatter, the note section, the fact lines. */
export function parsePageFile(text: string): ParsedPageFile {
  const { fields, body } = parseFrontmatter(text);
  const lines = body.split('\n');
  let section: 'none' | 'note' | 'facts' | 'other' = 'none';
  let title: string | undefined;
  const note: string[] = [];
  const facts: { id?: string; value: string }[] = [];
  const isNote = (l: string) => /^##\s+(내 메모|my note)\s*$/i.test(l.trim());
  const isFacts = (l: string) => /^##\s+(지금 아는 것|what naby knows)\s*$/i.test(l.trim());
  for (const l of lines) {
    if (l.startsWith('# ') && !title) {
      title = l.slice(2).trim();
      continue;
    }
    if (l.startsWith('## ')) {
      section = isNote(l) ? 'note' : isFacts(l) ? 'facts' : 'other';
      continue;
    }
    if (section === 'note') note.push(l);
    else if (section === 'facts') {
      const item = /^\s*[-*]\s+(.*)$/.exec(l);
      if (item) {
        const m = FACT_MARK.exec(item[1]!);
        const value = (m ? item[1]!.slice(0, m.index) : item[1]!).trim();
        facts.push({ ...(m ? { id: m[1]! } : {}), value });
      } else if (/^\s{2,}\S/.test(l) && facts.length > 0) {
        // A continuation line of a multi-line memory; the marker may sit on it.
        const last = facts[facts.length - 1]!;
        const m = FACT_MARK.exec(l);
        const text = (m ? l.slice(0, m.index) : l).trim();
        last.value = `${last.value}\n${text}`.trim();
        if (m && !last.id) last.id = m[1]!;
      }
    }
  }
  return { fields, ...(title ? { title } : {}), note: note.join('\n').trim(), facts };
}

export type MarkdownChange =
  | { id: string; kind: 'note'; pageId: string; pageTitle: string; before: string; after: string }
  | { id: string; kind: 'meta'; pageId: string; pageTitle: string; before: { title: string; aliases: string[] }; after: { title: string; aliases: string[] } }
  | { id: string; kind: 'edit'; factId: string; pageTitle: string; before: string; after: string }
  | { id: string; kind: 'add'; pageId: string; pageTitle: string; value: string }
  | { id: string; kind: 'move'; factId: string; value: string; fromTitle: string; toPageId: string; toTitle: string }
  | { id: string; kind: 'remove'; factId: string; pageTitle: string; value: string }
  | { id: string; kind: 'taxonomy'; before: string; after: string };

export type MarkdownSkip = { path: string; reason: 'read-only' | 'journal' | 'unknown-page' | 'not-a-page' | 'scope' | 'too-long' | 'unknown-fact'; detail?: string };

export type MarkdownPlan = { changes: MarkdownChange[]; skipped: MarkdownSkip[] };

const cid = (...parts: string[]) => contentHash(parts.join('\u0000'));

/** R81: compare an edited folder with the store. Pure apart from reads. */
export function planMarkdownImport(store: Store, files: readonly MarkdownFile[], language: 'ko' | 'en' = 'ko'): MarkdownPlan {
  const changes: MarkdownChange[] = [];
  const skipped: MarkdownSkip[] = [];
  const facts = new Map(allFacts(store).map((f) => [f.id, f]));
  const home = new Map(store.listMemoryMemberships([...facts.keys()]).map((m) => [m.memoryId, m.pageId]));
  const seenFacts = new Map<string, { pageId: string; value: string; path: string }>();
  const pagesInFiles = new Set<string>();
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/').replace(/^\.?\//, '');
    if (path === 'README.md') continue;
    if (path.startsWith('journal/')) continue;
    if (path === 'TAXONOMY.md') {
      const current = readTaxonomy(store, language).text.trim();
      const next = file.text.trim();
      if (next !== current) {
        if (next.length > MEMORY_TAXONOMY_MAX) skipped.push({ path, reason: 'too-long' });
        else changes.push({ id: cid('taxonomy', next), kind: 'taxonomy', before: current, after: next });
      }
      continue;
    }
    if (!path.endsWith('.md')) continue;
    const parsed = parsePageFile(file.text);
    const pageId = typeof parsed.fields.id === 'string' ? parsed.fields.id : undefined;
    if (!pageId) {
      skipped.push({ path, reason: 'not-a-page' });
      continue;
    }
    const unfiled = pageId.startsWith('unfiled:');
    const page = unfiled ? undefined : store.getMemoryPage(pageId);
    if (!unfiled && (!page || page.archivedAt !== undefined)) {
      skipped.push({ path, reason: 'unknown-page', detail: pageId });
      continue;
    }
    if (page && (page.origin !== 'naby' || categoryOf(page.category)?.readOnly)) {
      skipped.push({ path, reason: 'read-only' });
      continue;
    }
    pagesInFiles.add(pageId);
    const title = page?.title ?? parsed.title ?? pageId;
    if (page) {
      const note = parsed.note;
      if (note !== (page.userNote ?? '').trim()) {
        changes.push({ id: cid('note', page.id, note), kind: 'note', pageId: page.id, pageTitle: page.title, before: page.userNote ?? '', after: note });
      }
      const fixed = (page.category === 'me' || page.category === 'agent') && page.slug === page.category;
      const newTitle = typeof parsed.fields.title === 'string' && parsed.fields.title.trim() ? parsed.fields.title.trim() : page.title;
      const newAliases = Array.isArray(parsed.fields.aliases) ? parsed.fields.aliases.map((a) => a.trim()).filter(Boolean) : page.aliases;
      if ((!fixed && newTitle !== page.title) || JSON.stringify(newAliases) !== JSON.stringify(page.aliases)) {
        changes.push({
          id: cid('meta', page.id, newTitle, ...newAliases),
          kind: 'meta',
          pageId: page.id,
          pageTitle: page.title,
          before: { title: page.title, aliases: [...page.aliases] },
          after: { title: fixed ? page.title : newTitle, aliases: newAliases },
        });
      }
    }
    for (const line of parsed.facts) {
      if (!line.value) continue;
      if (!line.id) {
        if (unfiled) {
          skipped.push({ path, reason: 'not-a-page', detail: line.value.slice(0, 60) });
          continue;
        }
        if (line.value.length > 400) {
          skipped.push({ path, reason: 'too-long', detail: line.value.slice(0, 60) });
          continue;
        }
        changes.push({ id: cid('add', pageId, line.value), kind: 'add', pageId, pageTitle: title, value: line.value });
        continue;
      }
      const fact = facts.get(line.id);
      if (!fact) {
        skipped.push({ path, reason: 'unknown-fact', detail: line.id });
        continue;
      }
      seenFacts.set(line.id, { pageId, value: line.value, path });
      if (line.value !== fact.value.trim()) {
        if (line.value.length > 400) skipped.push({ path, reason: 'too-long', detail: line.value.slice(0, 60) });
        else changes.push({ id: cid('edit', fact.id, line.value), kind: 'edit', factId: fact.id, pageTitle: title, before: fact.value, after: line.value });
      }
      const from = home.get(fact.id) ?? `unfiled:${fact.scope}:${fact.scopeKey}`;
      if (from !== pageId && !unfiled) {
        if (!page || page.scope !== fact.scope || page.scopeKey !== fact.scopeKey) {
          skipped.push({ path, reason: 'scope', detail: fact.value.slice(0, 60) });
          continue;
        }
        const fromPage = store.getMemoryPage(from);
        changes.push({ id: cid('move', fact.id, pageId), kind: 'move', factId: fact.id, value: fact.value, fromTitle: fromPage?.title ?? from, toPageId: pageId, toTitle: title });
      }
    }
  }
  // Lines gone: a fact whose page file is in the folder but which appears in no file.
  for (const f of facts.values()) {
    const from = home.get(f.id) ?? `unfiled:${f.scope}:${f.scopeKey}`;
    if (!pagesInFiles.has(from) || seenFacts.has(f.id)) continue;
    const page = store.getMemoryPage(from);
    changes.push({ id: cid('remove', f.id), kind: 'remove', factId: f.id, pageTitle: page?.title ?? from, value: f.value });
  }
  return { changes, skipped };
}

export type MarkdownApplyResult = { applied: number; failed: { id: string; error: string }[] };

/** Apply the changes the user picked. The caller labels the store `import`. */
export function applyMarkdownImport(store: Store, plan: MarkdownPlan, pick: ReadonlySet<string>, language: 'ko' | 'en' = 'ko', now: number = Date.now()): MarkdownApplyResult {
  const r: MarkdownApplyResult = { applied: 0, failed: [] };
  const ok = () => {
    r.applied += 1;
  };
  for (const c of plan.changes) {
    if (!pick.has(c.id)) continue;
    try {
      switch (c.kind) {
        case 'note': {
          const p = store.getMemoryPage(c.pageId)!;
          store.putMemoryPage({ id: p.id, category: p.category, slug: p.slug, title: p.title, scope: p.scope, scopeKey: p.scopeKey, userNote: c.after.slice(0, 2000) });
          ok();
          break;
        }
        case 'meta': {
          const p = store.getMemoryPage(c.pageId)!;
          store.putMemoryPage({ id: p.id, category: p.category, slug: p.slug, title: c.after.title.slice(0, 120), aliases: c.after.aliases.slice(0, 20), scope: p.scope, scopeKey: p.scopeKey });
          ok();
          break;
        }
        case 'edit':
          if (store.updateMemoryValue(c.factId, c.after, now)) ok();
          else r.failed.push({ id: c.id, error: 'no such memory' });
          break;
        case 'add': {
          const a = addUserFact(store, c.pageId, c.value, now, { basis: 'imported from a Markdown edit' });
          if (a.ok) ok();
          else r.failed.push({ id: c.id, error: a.error });
          break;
        }
        case 'move': {
          const m = moveFactsToPage(store, [c.factId], c.toPageId);
          if (m.ok) ok();
          else r.failed.push({ id: c.id, error: m.error });
          break;
        }
        case 'remove': {
          // Archived, not deleted: restorable for 30 days (memory-tiers R11).
          // A pinned memory is never archived — unpin it in the app first.
          if (store.getMemoryById(c.factId)?.tier === 'anchored') {
            r.failed.push({ id: c.id, error: 'a pinned memory is not archived from a file; unpin it first' });
            break;
          }
          store.archiveMemory([c.factId], now);
          ok();
          break;
        }
        case 'taxonomy':
          store.setSetting(MEMORY_TAXONOMY_KEY, c.after === DEFAULT_TAXONOMY[language].trim() ? '' : c.after);
          ok();
          break;
      }
    } catch (e) {
      r.failed.push({ id: c.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return r;
}
