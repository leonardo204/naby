// src/spikes/spike-sync-core.ts
//
// SPIKE-SYNC-CORE — two devices, two temp databases, one fake Skill Hub
// (plan-naby 2.1 completion criteria; skill-hub-sync §8.1):
//
//   (s1) both databases end with the same conversation, in the project each
//        device has for the same git repository;
//   (s2) a conversation continued on one device appears on the other;
//   (s3) both continue the same conversation offline → two conversations,
//        nothing lost, the same on both devices;
//   (s4) cut off at EVERY request of an upload (before it arrives, and after it
//        commits with the answer lost), a rerun ends in the same state;
//   (s5) a device whose database is restored from an old backup deletes nothing
//        on the server and gets the newer data back;
//   (s6) a user delete travels; a delete there + a change here keeps the change;
//   (s7) the server holds no title, message text or folder path; Teams stays home;
//   (s8) the server losing its data (new epoch) is repaired by a pass;
//   (s9) a conversation running a turn is neither sent nor changed.
//
// Temp databases only (NABY_DB_PATH is never read here). Run: npm run spike:sync-core

import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../runtime/store/sqlite-store.js';
import { SyncClient } from '../runtime/sync/client.js';
import { newDeviceKeyPair, newKeyBundle, newRecoveryCode, recoveryMaterial, wrapKeys, type SyncKeyBundle } from '../runtime/sync/crypto.js';
import { FakeSyncServer } from '../runtime/sync/fake-server.js';
import { SyncRunner, type SyncEnv } from '../runtime/sync/runner.js';
import { SYNC_META } from '../runtime/sync/store.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });

const root = mkdtempSync(join(tmpdir(), 'naby-spike-sync-'));
let dbN = 0;
const REMOTE = 'git@example.com:team/app.git';
const REMOTE_HTTPS = 'https://example.com/team/app';

type Device = {
  name: string;
  path: string;
  store: SqliteStore;
  runner: SyncRunner;
  running: Set<string>;
  projectCwd: string;
};

/** One account on a fresh fake server, with device A created and B approved. */
async function world() {
  const server = new FakeSyncServer();
  const keys = newKeyBundle();
  const make = (name: string, projectCwd: string, remote: string, token: string, path?: string): Device => {
    const p = path ?? join(root, `${name}-${++dbN}.db`);
    const store = new SqliteStore({ path: p });
    const running = new Set<string>();
    const env: SyncEnv = {
      isRunning: (id) => running.has(id),
      projectInfo: (cwd) => ({ excluded: cwd.endsWith('/teams'), chatOnly: false }),
      gitInfo: async (cwd) => (cwd === projectCwd ? { remote, relPath: '' } : undefined),
      findGitFolder: async (norm) => (norm === 'example.com/team/app' ? projectCwd : undefined),
    };
    const client = new SyncClient({ baseUrl: 'https://hub.test/api/naby/v1', fetch: server.fetch, getToken: async () => token });
    return { name, path: p, store, runner: new SyncRunner({ store, client, keys, userId: 'u1', env }), running, projectCwd };
  };
  const tokA = server.issueToken('u1');
  const tokB = server.issueToken('u1');
  const devKeyA = newDeviceKeyPair();
  const devKeyB = newDeviceKeyPair();
  const rec = recoveryMaterial(newRecoveryCode());
  const cA = new SyncClient({ baseUrl: 'https://hub.test/api/naby/v1', fetch: server.fetch, getToken: async () => tokA });
  const cB = new SyncClient({ baseUrl: 'https://hub.test/api/naby/v1', fetch: server.fetch, getToken: async () => tokB });
  await cA.createAccount({
    device: { name: 'A', platform: 'darwin', public_key: devKeyA.publicKey },
    wrapped_keys: wrapKeys(keys, devKeyA.publicKey),
    recovery_public_key: rec.keyPair.publicKey,
    recovery_wrapped_keys: wrapKeys(keys, rec.keyPair.publicKey),
    recovery_auth_hash: rec.authHash,
  });
  const regB = await cB.registerDevice({ name: 'B', platform: 'win32', public_key: devKeyB.publicKey });
  await cA.approve(regB.device_id, { wrapped_keys: wrapKeys(keys, devKeyB.publicKey), approver_public_key: devKeyA.publicKey, approval_mac: 'test', key_version: 1 });
  const A = make('A', '/home/a/work/app', REMOTE, tokA);
  const B = make('B', 'D:/code/app', REMOTE_HTTPS, tokB);
  return { server, keys, A, B, make, tokA };
}

function addProject(d: Device, cwd = d.projectCwd) {
  d.store.upsertProject(cwd, { title: 'app' });
}
function newChat(d: Device, title: string, turns: [string, string][], cwd = d.projectCwd): string {
  const s = d.store.createSession('p', title, cwd);
  for (const [u, a] of turns) say(d, s.sessionId, u, a);
  return s.sessionId;
}
function say(d: Device, sid: string, user: string, answer: string) {
  d.store.appendMessage(sid, { role: 'user', content: user } as never);
  d.store.appendMessage(sid, { role: 'assistant', content: answer } as never);
}
/** A device's conversations: id → title and message texts. */
function transcripts(d: Device): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of d.store.syncListSessions()) {
    const texts = d.store.syncReadMessages(s.sessionId).map((r) => (JSON.parse(r.payload) as { content: string }).content);
    out.set(s.sessionId, `${s.title ?? ''} :: ${texts.join(' | ')}`);
  }
  return out;
}
const sameMaps = (a: Map<string, string>, b: Map<string, string>) =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
const show = (m: Map<string, string>) => [...m.values()].sort().join(' || ');

async function main() {
  // (s1) + (s2)
  {
    const { A, B } = await world();
    addProject(A);
    addProject(B);
    const sid = newChat(A, 'Release plan', [['When do we ship?', 'Friday, after the checks.']]);
    await A.runner.runOnce();
    await B.runner.runOnce();
    const onB = B.store.syncReadSession(sid);
    record(
      '(s1) a conversation made on A is on B, in B\'s folder for the same repository (SSH vs HTTPS remote)',
      sameMaps(transcripts(A), transcripts(B)) && onB?.cwd === B.projectCwd,
      `B cwd=${onB?.cwd} ${show(transcripts(B))}`,
    );
    say(B, sid, 'Move it to Monday?', 'Monday works.');
    await B.runner.runOnce();
    await A.runner.runOnce();
    record(
      '(s2) continued on B, the new turn appears on A',
      sameMaps(transcripts(A), transcripts(B)) && A.store.syncReadMessages(sid).length === 4,
      show(transcripts(A)),
    );
  }

  // (s3) offline divergence
  {
    const { A, B } = await world();
    addProject(A);
    addProject(B);
    const sid = newChat(A, 'Budget', [['Total?', '1200.']]);
    await A.runner.runOnce();
    await B.runner.runOnce();
    say(A, sid, 'Add travel?', 'Then 1500.');
    say(B, sid, 'Drop hardware?', 'Then 900.');
    const rA = await A.runner.runOnce();
    const rB = await B.runner.runOnce();
    await A.runner.runOnce();
    const tA = transcripts(A);
    const tB = transcripts(B);
    const texts = [...tA.values()].join(' ');
    record(
      '(s3) both continued offline: two conversations, both turns kept, identical on both devices',
      tA.size === 2 && sameMaps(tA, tB) && texts.includes('Then 1500.') && texts.includes('Then 900.') && rB.forked.length === 1 && rA.forked.length === 0,
      `A forked=${rA.forked.length} B forked=${rB.forked.length} :: ${show(tA)}`,
    );
  }

  // (s4) cut off at every request of an upload, both ways
  {
    // Measure a clean upload first.
    const probe = await world();
    addProject(probe.A);
    for (let i = 0; i < 3; i++) newChat(probe.A, `Topic ${i}`, [[`q${i}`, `a${i}`], [`q${i}b`, `a${i}b`]]);
    const before = probe.server.requestCount;
    await probe.A.runner.runOnce();
    const steps = probe.server.requestCount - before;
    const expected = transcripts(probe.A);

    const failures: string[] = [];
    for (const mode of ['failBefore', 'dropAfter'] as const) {
      for (let k = 1; k <= steps; k++) {
        const w = await world();
        addProject(w.A);
        addProject(w.B);
        const ids = [0, 1, 2].map((i) => newChat(w.A, `Topic ${i}`, [[`q${i}`, `a${i}`], [`q${i}b`, `a${i}b`]]));
        const start = w.server.requestCount;
        w.server.faults = { [mode]: (n: number) => n === start + k };
        try {
          await w.A.runner.runOnce();
        } catch {
          /* cut off */
        }
        w.server.faults = {};
        await w.A.runner.runOnce();
        await w.B.runner.runOnce();
        const tA = transcripts(w.A);
        const tB = transcripts(w.B);
        const records = JSON.parse(w.server.dump('u1')).objects.filter((o: { kind: string; data: unknown }) => o.kind === 'record' && o.data);
        const ok = sameMaps(tA, tB) && tA.size === expected.size && ids.every((id) => tB.has(id)) && records.length === 3 + 1; // 3 sessions + 1 project
        if (!ok) failures.push(`${mode}@${k}: A=${tA.size} B=${tB.size} records=${records.length}`);
      }
    }
    record(
      `(s4) cut off before or after each of the ${steps} upload requests, a rerun gives the same result with no duplicates`,
      failures.length === 0,
      failures.length ? failures.join('; ') : `${steps * 2} interrupted runs all converged`,
    );
  }

  // (s5) restored from an old backup
  {
    const { A, B, make, tokA } = await world();
    addProject(A);
    addProject(B);
    const s1 = newChat(A, 'Old', [['one', 'uno']]);
    await A.runner.runOnce();
    await B.runner.runOnce();
    const backup = `${A.path}.bak`;
    A.store.close();
    copyFileSync(A.path, backup);
    const A2 = make('A', A.projectCwd, REMOTE, tokA, A.path);
    say(A2, s1, 'two', 'dos');
    const s2 = newChat(A2, 'Newer', [['three', 'tres']]);
    await A2.runner.runOnce();
    const s3 = newChat(B, 'From B', [['four', 'cuatro']]);
    await B.runner.runOnce();
    A2.store.close();
    copyFileSync(backup, A.path);
    const A3 = make('A', A.projectCwd, REMOTE, tokA, A.path);
    await A3.runner.runOnce();
    await B.runner.runOnce();
    const tA = transcripts(A3);
    const tB = transcripts(B);
    record(
      '(s5) a device restored from an old backup deletes nothing and gets the newer data back',
      sameMaps(tA, tB) && tB.size === 3 && [s1, s2, s3].every((id) => tA.has(id)) && A3.store.syncReadMessages(s1).length === 4,
      show(tA),
    );
  }

  // (s6) deletes
  {
    const { A, B } = await world();
    addProject(A);
    addProject(B);
    A.store.syncSetMeta(SYNC_META.deletes, 'on');
    B.store.syncSetMeta(SYNC_META.deletes, 'on');
    const gone = newChat(A, 'Scratch', [['tmp', 'ok']]);
    const kept = newChat(A, 'Keep', [['k', 'k']]);
    const rollback = newChat(A, 'Rolled back', [['r', 'r']]);
    await A.runner.runOnce();
    await B.runner.runOnce();
    A.store.deleteSessionByUser(gone);
    A.store.deleteSession(rollback); // not the user's delete: no tombstone
    await A.runner.runOnce();
    await B.runner.runOnce();
    const goneOnB = !B.store.syncReadSession(gone);
    const rollbackOnB = !!B.store.syncReadSession(rollback);
    // Deleted on A while B changed it.
    say(B, kept, 'still needed', 'yes');
    A.store.deleteSessionByUser(kept);
    await A.runner.runOnce();
    await B.runner.runOnce();
    await A.runner.runOnce();
    record(
      '(s6) a user delete reaches B; a non-user delete does not; deleted on A but changed on B keeps B\'s change everywhere',
      goneOnB && rollbackOnB && B.store.syncReadMessages(kept).length === 4 && A.store.syncReadMessages(kept).length === 4,
      `goneOnB=${goneOnB} rollbackOnB=${rollbackOnB} kept A=${A.store.syncReadMessages(kept).length} B=${B.store.syncReadMessages(kept).length}`,
    );
  }

  // (s7) what the server can see; Teams stays home
  {
    const { A, B, server } = await world();
    addProject(A);
    addProject(B);
    A.store.upsertProject('/home/a/.naby/teams', { title: 'Teams' });
    newChat(A, 'Secret roadmap title', [['the launch codename is BLUEHERON', 'noted']]);
    const teams = newChat(A, 'Teams briefing', [['room digest', 'ok']], '/home/a/.naby/teams');
    await A.runner.runOnce();
    await B.runner.runOnce();
    const dump = server.dump('u1') + JSON.stringify(server.log);
    const leaks = ['Secret roadmap', 'BLUEHERON', '/home/a/work', 'example.com/team', 'Teams briefing'].filter((s) => dump.includes(s));
    record(
      '(s7) titles, message text, folders and remotes never reach the server in the clear; the Teams project is not sent',
      leaks.length === 0 && !B.store.syncReadSession(teams),
      `leaks=${leaks.join(',') || 'none'} teamsOnB=${!!B.store.syncReadSession(teams)}`,
    );
  }

  // (s8) the server loses its data
  {
    const { A, B, server } = await world();
    addProject(A);
    addProject(B);
    newChat(A, 'Survives', [['x', 'y']]);
    await A.runner.runOnce();
    server.resetEpoch('u1');
    await A.runner.runOnce();
    await B.runner.runOnce();
    record(
      '(s8) after the server loses its data, the next pass uploads it again and B receives it',
      sameMaps(transcripts(A), transcripts(B)) && transcripts(B).size === 1,
      show(transcripts(B)),
    );
  }

  // (s9) a running turn
  {
    const { A, B } = await world();
    addProject(A);
    addProject(B);
    const sid = newChat(A, 'Live', [['a', 'b']]);
    await A.runner.runOnce();
    await B.runner.runOnce();
    say(A, sid, 'c', 'd');
    A.running.add(sid);
    await A.runner.runOnce();
    const notSent = B.store.syncReadMessages(sid).length === 2;
    A.running.delete(sid);
    await A.runner.runOnce();
    B.running.add(sid);
    const rB = await B.runner.runOnce();
    const notChanged = B.store.syncReadMessages(sid).length === 2 && rB.deferred === 1;
    B.running.delete(sid);
    await B.runner.runOnce();
    record(
      '(s9) a session running a turn is not sent; one running here is not changed until it ends',
      notSent && notChanged && B.store.syncReadMessages(sid).length === 4,
      `notSent=${notSent} notChanged=${notChanged} final=${B.store.syncReadMessages(sid).length}`,
    );
  }

  console.log('\n=== SPIKE-SYNC-CORE — two devices through the fake Skill Hub ===\n');
  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  console.log(`\nSPIKE-SYNC-CORE: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
  process.exit(allPass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
