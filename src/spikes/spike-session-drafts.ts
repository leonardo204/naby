// src/spikes/spike-session-drafts.ts
//
// device-handoff DH-3 verification (specs/device-handoff.md R11–R13, R16):
//
//   * the store: `session_drafts` create / update / read back (text, file paths,
//     screen key, updatedAt), an empty draft (whitespace text and no files)
//     DELETES the row (R12), deleteSessionDraft drops it (R13), a draft with
//     files but no text is kept, and deleting the session — or the project that
//     owns it — takes the draft with it (R11); on BOTH drivers, compared equal;
//   * the v20 -> v21 migration: a real file-backed database stamped v20 without
//     the table is reopened, gains `session_drafts`, keeps its sessions, and a
//     second reopen is a no-op.
//
// Every database lives under a mkdtemp directory — never ~/.naby. No model, no
// network. Exit 0 = pass, non-zero = fail.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { MemoryStore } from '../runtime/store/memory-store.js';
import { SCHEMA_VERSION, SqliteStore } from '../runtime/store/sqlite-store.js';
import type { SessionDraft, Store } from '../runtime/store/store.js';

let failures = 0;
let passes = 0;
function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passes += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function tick(): void {
  const t = Date.now();
  while (Date.now() === t) {
    /* busy-wait one ms */
  }
}

/** The observable shape of a draft, minus the clock and the minted session id,
 *  for cross-driver equality. Copied so a later mutation cannot rewrite it. */
function shape(d: SessionDraft | undefined): unknown {
  return d ? { text: d.text, files: [...d.files], screen: d.screen } : null;
}

function exercise(label: string, store: Store): unknown[] {
  console.log(`\n[${label}]`);
  const trace: unknown[] = [];
  const cwd = '/tmp/draft-project';
  const s1 = store.createSession('mock', undefined, cwd).sessionId;
  const s2 = store.createSession('mock', undefined, cwd).sessionId;
  const s3 = store.createSession('mock').sessionId;

  check(`${label}: no draft at first`, store.getSessionDraft(s1) === undefined);

  const created = store.putSessionDraft(s1, { text: 'hello', files: ['/a/b.txt'], screen: 'app' });
  check(`${label}: put returns the row`, created?.text === 'hello' && created.files[0] === '/a/b.txt');
  const read1 = store.getSessionDraft(s1);
  check(
    `${label}: create round-trips text, files, screen`,
    read1?.text === 'hello' && read1.files.length === 1 && read1.files[0] === '/a/b.txt' && read1.screen === 'app',
    JSON.stringify(read1),
  );
  check(`${label}: updatedAt is set`, typeof read1?.updatedAt === 'number' && read1.updatedAt > 0);
  trace.push(shape(read1));

  tick();
  store.putSessionDraft(s1, { text: 'hello world', files: [], screen: 'browser:abc' });
  const read2 = store.getSessionDraft(s1);
  check(
    `${label}: update replaces text/files/screen`,
    read2?.text === 'hello world' && read2.files.length === 0 && read2.screen === 'browser:abc',
    JSON.stringify(read2),
  );
  check(`${label}: update moves updatedAt forward`, (read2?.updatedAt ?? 0) > (read1?.updatedAt ?? 0));
  trace.push(shape(read2));

  // A returned row is a copy: mutating it must not reach the store.
  read2?.files.push('/mutated');
  check(`${label}: returned files is a copy`, store.getSessionDraft(s1)?.files.length === 0);

  const emptied = store.putSessionDraft(s1, { text: '   \n', files: [], screen: 'app' });
  check(`${label}: empty draft returns undefined`, emptied === undefined);
  check(`${label}: empty draft deletes the row (R12)`, store.getSessionDraft(s1) === undefined);
  trace.push(shape(store.getSessionDraft(s1)));

  store.putSessionDraft(s1, { text: '', files: ['/only/file.md'], screen: 'app' });
  check(`${label}: files-only draft is kept`, store.getSessionDraft(s1)?.files[0] === '/only/file.md');
  trace.push(shape(store.getSessionDraft(s1)));

  store.deleteSessionDraft(s1);
  check(`${label}: deleteSessionDraft drops it (R13)`, store.getSessionDraft(s1) === undefined);
  store.deleteSessionDraft(s1);
  check(`${label}: deleteSessionDraft on absent row is a no-op`, store.getSessionDraft(s1) === undefined);

  // Deleting the session takes its draft; another session's draft survives.
  store.putSessionDraft(s1, { text: 'one', files: [], screen: 'app' });
  store.putSessionDraft(s3, { text: 'three', files: [], screen: 'app' });
  store.deleteSession(s1);
  check(`${label}: deleteSession removes its draft (R11)`, store.getSessionDraft(s1) === undefined);
  check(`${label}: other session's draft survives`, store.getSessionDraft(s3)?.text === 'three');

  // Removing the project takes its sessions' drafts.
  store.putSessionDraft(s2, { text: 'two', files: ['/x'], screen: 'app' });
  store.removeProject(cwd);
  check(`${label}: removeProject removes its sessions' drafts`, store.getSessionDraft(s2) === undefined);
  check(`${label}: a draft outside the project survives`, store.getSessionDraft(s3)?.text === 'three');
  trace.push(shape(store.getSessionDraft(s3)));
  return trace;
}

function migration(dir: string): void {
  console.log('\n[migration v20 -> v21]');
  const path = join(dir, 'v20.db');
  // Build the current schema, then roll it back to "v20 without the table".
  const first = new SqliteStore(path);
  const oldId = first.createSession('mock').sessionId;
  first.close();
  const raw = new DatabaseSync(path);
  raw.exec('DROP TABLE session_drafts');
  raw.exec('PRAGMA user_version = 20');
  raw.close();

  const reopened = new SqliteStore(path);
  check('migration: old session survives', reopened.getSession(oldId) !== undefined);
  reopened.putSessionDraft(oldId, { text: 'kept', files: [], screen: 'app' });
  check('migration: drafts work after upgrade', reopened.getSessionDraft(oldId)?.text === 'kept');
  reopened.close();

  const probe = new DatabaseSync(path);
  const v = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const table = probe
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_drafts'")
    .get();
  probe.close();
  check(`migration: user_version is ${SCHEMA_VERSION}`, v === SCHEMA_VERSION && SCHEMA_VERSION >= 21, String(v));
  check('migration: session_drafts exists', table !== undefined);

  const again = new SqliteStore(path);
  check('migration: second reopen keeps the draft', again.getSessionDraft(oldId)?.text === 'kept');
  again.close();
}

// Performance read helpers (2026-12-08): user rows only, and a count that reads
// no payload. Both drivers must agree with the full transcript.
function readHelpers(store: SqliteStore | MemoryStore, label: string): void {
  const sid = store.createSession('mock').sessionId;
  check(`${label}: empty session counts 0`, store.countMessages(sid) === 0);
  store.appendMessage(sid, { role: 'user', content: 'first ask' });
  store.appendMessage(sid, { role: 'assistant', content: 'x'.repeat(10_000) });
  store.appendMessage(sid, { role: 'user', content: 'second ask' });
  const all = store.getMessages(sid);
  const users = store.getUserMessages(sid);
  check(`${label}: countMessages equals the transcript length`, store.countMessages(sid) === all.length && all.length === 3);
  check(
    `${label}: getUserMessages is the user rows of getMessages, in order`,
    JSON.stringify(users.map((m) => m.content)) === JSON.stringify(all.filter((m) => m.role === 'user').map((m) => m.content)),
  );
  if (store instanceof SqliteStore) store.close();
}

const dir = mkdtempSync(join(tmpdir(), 'naby-spike-drafts-'));
try {
  const sqlite = new SqliteStore(join(dir, 'app.db'));
  const a = exercise('sqlite', sqlite);
  sqlite.close();
  const b = exercise('memory', new MemoryStore());
  check('drivers agree', JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  migration(dir);
  readHelpers(new SqliteStore(join(dir, 'helpers.db')), 'sqlite');
  readHelpers(new MemoryStore(), 'memory');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
