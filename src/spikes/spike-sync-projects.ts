// src/spikes/spike-sync-projects.ts
//
// SPIKE-SYNC-PROJECTS — conversations and projects across two devices
// (plan-naby 2.3), through the fake Skill Hub, on temp databases:
//
//   (p1) participants and usage records travel with the conversation;
//   (p2) the sidebar's order and groups travel, mapped to each device's folders;
//        a project's title and pin travel;
//   (p3) a project with no git remote arrives under a placeholder, read only;
//        linking it to a folder leaves no placeholder anywhere (only
//        memory_revisions keeps history); the conversation then goes on, both ways;
//   (p4) chat-only projects made separately under the same name stay two
//        projects; the received one gets its own folder ("Naby 2") and keeps
//        its title;
//   (p5) with Teams on both devices, no briefing or Teams conversation travels
//        and none is duplicated;
//   (p6) a conversation started on A is continued on B by an engine that is
//        handed A's whole transcript (what a new device does: no resume handle,
//        the transcript is replayed).
//   (p13) plan-naby 2.3b, the code: a received git project is cloned and linked
//        (credentials never travel); a failed clone leaves it unlinked and says
//        why; a local-path remote is not cloned; uncommitted or unpushed work is
//        reported, a clean project is not, and a project whose conversations
//        changed is fetched at once.
//
// Run: npm run spike:sync-projects

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn } from '../runtime/session.js';
import type { Engine, EngineEvent } from '../runtime/engine.js';
import { SqliteStore } from '../runtime/store/sqlite-store.js';
import { SyncClient } from '../runtime/sync/client.js';
import { newDeviceKeyPair, newKeyBundle, newRecoveryCode, recoveryMaterial, wrapKeys } from '../runtime/sync/crypto.js';
import { FakeSyncServer } from '../runtime/sync/fake-server.js';
import { linkProjectFolder, setProjectSync, SyncRunner, type SidebarLayout, type SyncEnv } from '../runtime/sync/runner.js';
import { decodePlain } from '../runtime/sync/codec.js';
import { openData, type SyncKeyBundle } from '../runtime/sync/crypto.js';
import { placeholderCwd } from '../runtime/sync/store.js';
import { cloneableGitUrl } from '../runtime/sync/project-map.js';
import type { GitCodeState } from '../runtime/sync/runner.js';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });

const root = mkdtempSync(join(tmpdir(), 'naby-spike-syncproj-'));
let n = 0;

type Dev = {
  store: SqliteStore;
  runner: SyncRunner;
  home: string;
  layout: SidebarLayout;
  git: Map<string, string>;
  made: string[];
  branch: Map<string, string>;
  clone?: (req: { url: string; normalizedRemote: string; branch?: string; relPath: string; title?: string }) => Promise<{ cwd: string } | { error: string }>;
  check?: (cwd: string, o: { fetchNow: boolean }) => Promise<GitCodeState | undefined>;
};

async function world() {
  const server = new FakeSyncServer();
  const keys = newKeyBundle();
  const tokA = server.issueToken('u1');
  const tokB = server.issueToken('u1');
  const kA = newDeviceKeyPair();
  const kB = newDeviceKeyPair();
  const rec = recoveryMaterial(newRecoveryCode());
  const cl = (tok: string) => new SyncClient({ baseUrl: 'https://hub.test/api/naby/v1', fetch: server.fetch, getToken: async () => tok });
  await cl(tokA).createAccount({
    device: { name: 'A', platform: 'darwin', public_key: kA.publicKey },
    wrapped_keys: wrapKeys(keys, kA.publicKey),
    recovery_public_key: rec.keyPair.publicKey,
    recovery_wrapped_keys: wrapKeys(keys, rec.keyPair.publicKey),
    recovery_auth_hash: rec.authHash,
  });
  const reg = await cl(tokB).registerDevice({ name: 'B', platform: 'win32', public_key: kB.publicKey });
  await cl(tokA).approve(reg.device_id, { wrapped_keys: wrapKeys(keys, kB.publicKey), approver_public_key: kA.publicKey, approval_mac: 't', key_version: 1 });
  const make = (home: string, tok: string): Dev => {
    const store = new SqliteStore({ path: join(root, `d${++n}.db`) });
    const dev: Dev = { store, runner: undefined as never, home, layout: { order: [], groups: [] }, git: new Map(), made: [], branch: new Map() };
    const env: SyncEnv = {
      isRunning: () => false,
      projectInfo: (cwd) => ({ excluded: cwd === `${home}/teams`, chatOnly: cwd.startsWith(`${home}/chats/`) }),
      gitInfo: async (cwd) =>
        dev.git.has(cwd) ? { remote: dev.git.get(cwd)!, relPath: '', ...(dev.branch.has(cwd) ? { branch: dev.branch.get(cwd)! } : {}) } : undefined,
      cloneGitProject: async (req) => (dev.clone ? dev.clone(req) : { error: 'clone-off' }),
      gitCheck: async (cwd, o) => dev.check?.(cwd, o),
      findGitFolder: async (norm) => [...dev.git].find(([, r]) => r.includes(norm.split('/').slice(1).join('/')))?.[0],
      createChatFolder: (title) => {
        const base = `${home}/chats/${title ?? 'chat'}`;
        let p = base;
        for (let i = 2; store.listProjects().some((x) => x.cwd === p) || dev.made.includes(p); i++) p = `${base} ${i}`;
        dev.made.push(p);
        return p;
      },
      forkTitle: (t) => `${t ?? ''} (다른 기기에서 이어 쓴 대화)`,
      readLayout: () => dev.layout,
      writeLayout: (l) => {
        const known = store.listProjects().map((p) => p.cwd);
        const order = [...l.order, ...dev.layout.order.filter((c) => !l.order.includes(c))].filter((c) => known.includes(c));
        dev.layout = { order, groups: l.groups };
      },
    };
    dev.runner = new SyncRunner({ store, client: cl(tok), keys, userId: 'u1', env });
    return dev;
  };
  return { server, keys, A: make('/a', tokA), B: make('/b', tokB) };
}

function chat(d: Dev, cwd: string, title: string, turns: [string, string][]): string {
  const id = d.store.createSession('p', title, cwd).sessionId;
  for (const [u, a] of turns) {
    d.store.appendMessage(id, { role: 'user', content: u } as never);
    d.store.appendMessage(id, { role: 'assistant', content: a } as never);
  }
  return id;
}
const texts = (d: Dev, sid: string) => d.store.syncReadMessages(sid).map((r) => (JSON.parse(r.payload) as { content: string }).content);
const pass = async (...ds: Dev[]) => {
  for (const d of ds) await d.runner.runOnce();
};

async function main() {
  // (p1) participants and usage
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/app', {});
    B.store.upsertProject('/b/app', {});
    A.git.set('/a/app', 'git@example.com:team/app.git');
    B.git.set('/b/app', 'https://example.com/team/app');
    const sid = chat(A, '/a/app', 'Review', [['look', 'ok']]);
    A.store.syncWriteParticipants(sid, [{ agentId: 'agent-reviewer', status: 'active', addedBy: 'user', updatedAt: 1000 }]);
    A.store.appendUsage(sid, { at: 1, engine: 'ai-sdk', providerId: 'p', model: 'm', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costBasis: 'metered' } as never);
    await pass(A, B);
    // B removes the participant later; A learns it.
    B.store.syncWriteParticipants(sid, [{ agentId: 'agent-reviewer', status: 'removed', addedBy: 'user', updatedAt: 2000 }]);
    await pass(B, A);
    const pB = B.store.syncReadParticipants(sid);
    const pA = A.store.syncReadParticipants(sid);
    const uB = B.store.syncReadUsage(sid);
    record(
      '(p1) participants and usage records travel; a later participant change wins on both',
      uB.length === 1 && uB[0]!.input_tokens === 10 && pB[0]?.status === 'removed' && pA[0]?.status === 'removed',
      `usageB=${uB.length} A=${pA[0]?.status} B=${pB[0]?.status}`,
    );
  }

  // (p2) layout, title, pin
  {
    const { A, B } = await world();
    for (const [d, h] of [[A, '/a'], [B, '/b']] as const) {
      for (const r of ['one', 'two', 'three']) {
        d.store.upsertProject(`${h}/${r}`, {});
        d.git.set(`${h}/${r}`, `git@example.com:team/${r}.git`);
      }
    }
    A.layout = { order: ['/a/three', '/a/one', '/a/two'], groups: [{ id: 'g1', name: 'Client', collapsed: false, cwds: ['/a/one', '/a/three'] }] };
    A.store.upsertProject('/a/two', { title: 'Second', pinned: true });
    await pass(A, B, A, B);
    const twoB = B.store.listProjects().find((p) => p.cwd === '/b/two');
    record(
      '(p2) order and groups arrive in B\'s own folders; a title and a pin travel',
      JSON.stringify(B.layout.order) === JSON.stringify(['/b/three', '/b/one', '/b/two']) &&
        JSON.stringify(B.layout.groups[0]?.cwds.sort()) === JSON.stringify(['/b/one', '/b/three']) &&
        twoB?.title === 'Second' && twoB?.pinned === true,
      `order=${B.layout.order.join(',')} group=${B.layout.groups[0]?.cwds.join(',')} two=${twoB?.title}/${twoB?.pinned}`,
    );
  }

  // (p3) placeholder, read only until linked; linking leaves no placeholder
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/notes', { title: 'Notes' });
    const sid = chat(A, '/a/notes', 'Ideas', [['idea', 'noted']]);
    A.store.addTodo?.({ title: 'follow up', projectCwd: '/a/notes' } as never);
    await pass(A, B);
    const row = B.store.syncListProjects()[0]!;
    const ph = placeholderCwd(row.commonId);
    const arrived = B.store.syncReadSession(sid)?.cwd === ph && B.store.listProjects().some((p) => p.cwd === ph && p.title === 'Notes');
    // B continues it before linking? It must not be sent while unlinked.
    linkProjectFolder(B.store, row.commonId, '/b/notes');
    const raw = (B.store as unknown as { db: { prepare(q: string): { all(): Record<string, unknown>[] } } }).db;
    const leftovers: string[] = [];
    for (const t of raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('memory_revisions')").all()) {
      for (const r of raw.prepare(`SELECT * FROM "${String(t.name)}"`).all()) if (JSON.stringify(r).includes('naby-sync:')) leftovers.push(String(t.name));
    }
    B.store.appendMessage(sid, { role: 'user', content: 'from B' } as never);
    B.store.appendMessage(sid, { role: 'assistant', content: 'yes' } as never);
    await pass(B, A);
    record(
      '(p3) an unlinked project arrives under a placeholder; after linking no placeholder is left and the conversation goes on both ways',
      arrived && leftovers.length === 0 && B.store.syncReadSession(sid)?.cwd === '/b/notes' && texts(A, sid).join(' ') === 'idea noted from B yes',
      `arrived=${arrived} leftovers=${[...new Set(leftovers)].join(',') || 'none'} A=${texts(A, sid).join(' ')}`,
    );
  }

  // (p4) same-named chat-only projects stay apart
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/chats/Naby', { title: 'Naby' });
    B.store.upsertProject('/b/chats/Naby', { title: 'Naby' });
    const sa = chat(A, '/a/chats/Naby', 'A talk', [['a', 'a']]);
    const sb = chat(B, '/b/chats/Naby', 'B talk', [['b', 'b']]);
    await pass(A, B, A);
    const chatsB = B.store.listProjects().filter((p) => p.cwd.startsWith('/b/chats/'));
    const chatsA = A.store.listProjects().filter((p) => p.cwd.startsWith('/a/chats/'));
    const aOnB = B.store.syncReadSession(sa)?.cwd;
    record(
      '(p4) two "Naby" chat projects stay two on both devices; the received one has its own folder and its title',
      chatsB.length === 2 && chatsA.length === 2 && aOnB === '/b/chats/Naby 2' &&
        chatsB.every((p) => p.title === 'Naby') && B.store.syncReadSession(sb)?.cwd === '/b/chats/Naby',
      `B=${chatsB.map((p) => `${p.cwd}:${p.title}`).join(', ')} A=${chatsA.length}`,
    );
  }

  // (p5) Teams on both devices
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/teams', { title: 'Teams' });
    B.store.upsertProject('/b/teams', { title: 'Teams' });
    chat(A, '/a/teams', 'Teams briefing', [['digest', 'ok']]);
    chat(B, '/b/teams', 'Teams briefing', [['digest', 'ok']]);
    await pass(A, B, A);
    const briefings = (d: Dev) => d.store.syncListSessions().filter((s) => s.title === 'Teams briefing').length;
    const teamsProjects = (d: Dev) => d.store.listProjects().filter((p) => p.title === 'Teams').length;
    record(
      '(p5) with Teams on both devices, no briefing travels and none is duplicated',
      briefings(A) === 1 && briefings(B) === 1 && teamsProjects(A) === 1 && teamsProjects(B) === 1,
      `briefings A=${briefings(A)} B=${briefings(B)} teams projects A=${teamsProjects(A)} B=${teamsProjects(B)}`,
    );
  }

  // (p6) continue A's conversation on B
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/app', {});
    B.store.upsertProject('/b/app', {});
    A.git.set('/a/app', 'git@example.com:team/app.git');
    B.git.set('/b/app', 'git@example.com:team/app.git');
    const sid = chat(A, '/a/app', 'Plan', [['What ships Friday?', 'The export screen.'], ['And Monday?', 'The importer.']]);
    await pass(A, B);
    let seen: unknown[] = [];
    const engine: Engine = {
      async *run(input): AsyncIterable<EngineEvent> {
        seen = input.messages as unknown[];
        yield { kind: 'init', providerId: 'mock', model: 'mock-1' } as EngineEvent;
        yield { kind: 'text', role: 'assistant', text: 'Then Tuesday is docs.' } as EngineEvent;
        yield { kind: 'result', ok: true, usage: { inputTokens: 1, outputTokens: 1 } } as EngineEvent;
      },
    };
    await runTurn({ engine, store: B.store, sessionId: sid, model: { providerId: 'mock' }, userText: 'And Tuesday?', toolSchemas: [], executors: {}, gate: async () => ({ behavior: 'allow' }) } as never);
    const history = seen.map((m) => (m as { content?: unknown }).content).filter((c) => typeof c === 'string') as string[];
    await pass(B, A);
    record(
      '(p6) B continues A\'s conversation: the engine is handed A\'s whole transcript, and A gets B\'s turn',
      ['What ships Friday?', 'The export screen.', 'And Monday?', 'The importer.'].every((t) => history.includes(t)) &&
        texts(A, sid).includes('Then Tuesday is docs.'),
      `engine saw ${history.length} texts; A has ${texts(A, sid).length} rows`,
    );
  }

  // (p7) a project turned off on one device; then with its server data deleted
  {
    const { A, B, server } = await world();
    for (const [d, h] of [[A, '/a'], [B, '/b']] as const) {
      d.store.upsertProject(`${h}/app`, {});
      d.git.set(`${h}/app`, 'git@example.com:team/app.git');
    }
    const sid = chat(A, '/a/app', 'Off later', [['1', '1']]);
    await pass(A, B);
    const id = A.store.syncListProjects().find((r) => r.localCwd === '/a/app')!.commonId;
    setProjectSync(A.store, id, false);
    await pass(A, B);
    B.store.appendMessage(sid, { role: 'user', content: 'after off' } as never);
    B.store.appendMessage(sid, { role: 'assistant', content: 'ok' } as never);
    await pass(B, A);
    const stopped = texts(A, sid).length === 2 && B.store.syncListProjects().find((r) => r.commonId === id)?.enabled === false;
    setProjectSync(A.store, id, false, true);
    await pass(A, B);
    const live = (JSON.parse(server.dump('u1')).objects as { kind: string; data: unknown }[]).filter((o) => o.data !== null);
    record(
      '(p7) off on A stops B sending it; "delete server data" clears it from the server while both devices keep their copies',
      stopped && live.filter((o) => o.kind === 'chunk').length === 0 && texts(A, sid).length === 2 && texts(B, sid).length === 4,
      `stopped=${stopped} live chunks=${live.filter((o) => o.kind === 'chunk').length} A=${texts(A, sid).length} B=${texts(B, sid).length}`,
    );
  }

  // (p8) a deleted conversation's chunks leave the server too
  {
    const { A, B, server } = await world();
    A.store.syncSetMeta('deletes', 'on');
    A.store.upsertProject('/a/x', {});
    const gone = chat(A, '/a/x', 'Scratch', [['a', 'b'], ['c', 'd']]);
    await pass(A, B);
    const chunksBefore = (JSON.parse(server.dump('u1')).objects as { kind: string; data: unknown }[]).filter((o) => o.kind === 'chunk' && o.data !== null).length;
    A.store.deleteSessionByUser(gone);
    await pass(A, B);
    const chunksAfter = (JSON.parse(server.dump('u1')).objects as { kind: string; data: unknown }[]).filter((o) => o.kind === 'chunk' && o.data !== null).length;
    record(
      '(p8) deleting a conversation also deletes its chunks on the server; B drops it',
      chunksBefore > 0 && chunksAfter === 0 && !B.store.syncReadSession(gone),
      `chunks ${chunksBefore}→${chunksAfter}`,
    );
  }

  // (p9) a project removed from one device is not received there again
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/notes', { title: 'Notes' });
    const sid = chat(A, '/a/notes', 'N', [['n', 'n']]);
    await pass(A, B);
    const ph = B.store.listProjects().find((p) => p.title === 'Notes')!.cwd;
    B.store.removeProject(ph);
    A.store.appendMessage(sid, { role: 'user', content: 'more' } as never);
    A.store.appendMessage(sid, { role: 'assistant', content: 'yes' } as never);
    A.store.upsertProject('/a/notes', { title: 'Notes renamed' });
    await pass(A, B, A);
    record(
      '(p9) removed on B: neither the project nor its conversations come back to B; A keeps everything',
      !B.store.listProjects().some((p) => p.title?.startsWith('Notes')) && !B.store.syncReadSession(sid) && texts(A, sid).length === 4,
      `B projects=${B.store.listProjects().map((p) => p.title).join(',') || 'none'} A=${texts(A, sid).length}`,
    );
  }

  // (p10) a device whose clock is an hour ahead loses nothing
  {
    const { A, B } = await world();
    (B.runner as unknown as { o: { now: () => number } }).o.now = () => Date.now() + 3600_000;
    for (const [d, h] of [[A, '/a'], [B, '/b']] as const) {
      d.store.upsertProject(`${h}/c`, {});
      d.git.set(`${h}/c`, 'git@example.com:team/c.git');
    }
    const sid = chat(A, '/a/c', 'Clock', [['q', 'a']]);
    await pass(A, B);
    A.store.appendMessage(sid, { role: 'user', content: 'from A' } as never);
    A.store.appendMessage(sid, { role: 'assistant', content: 'A ok' } as never);
    B.store.appendMessage(sid, { role: 'user', content: 'from B' } as never);
    B.store.appendMessage(sid, { role: 'assistant', content: 'B ok' } as never);
    await pass(B, A, B);
    const all = (d: Dev) => d.store.syncListSessions().flatMap((x) => texts(d, x.sessionId)).join(' ');
    record(
      '(p10) with one clock an hour ahead, both continuations survive on both devices',
      all(A).includes('A ok') && all(A).includes('B ok') && all(B).includes('A ok') && all(B).includes('B ok') &&
        A.store.syncListSessions().length === 2 && B.store.syncListSessions().length === 2,
      `A sessions=${A.store.syncListSessions().length} B sessions=${B.store.syncListSessions().length}`,
    );
  }

  // (p11) no secret setting is in anything uploaded (decrypted and searched)
  {
    const { A, B, server, keys } = await world();
    A.store.setSetting('mcp.oauth.atlassian', JSON.stringify({ tokens: { access_token: 'SECRET-OAUTH-123' } }));
    A.store.setSetting('telegram.botToken', 'SECRET-TELEGRAM-456');
    A.store.upsertProject('/a/p', {});
    chat(A, '/a/p', 'Plain', [['hi', 'there']]);
    await pass(A, B);
    const plain = (JSON.parse(server.dump('u1')).objects as { id: string; rev: number; keyVersion: number; data: string | null }[])
      .filter((o) => o.data)
      .map((o) => openData(keys as SyncKeyBundle, { userId: 'u1', id: o.id, rev: o.rev, keyVersion: o.keyVersion }, o.data!).toString());
    const leaked = plain.filter((x) => x.includes('SECRET-') || x.includes('mcp.oauth') || x.includes('telegram'));
    record(
      '(p11) decrypted, nothing uploaded holds an mcp.oauth or telegram setting',
      plain.length >= 3 && leaked.length === 0 && plain.every((x) => !!decodePlain(Buffer.from(x))),
      `items=${plain.length} leaked=${leaked.length}`,
    );
  }

  // (p12) the status line's count matches what a pass actually sends
  {
    const { A } = await world();
    A.store.upsertProject('/a/teams', { title: 'Teams' });
    A.store.upsertProject('/a/p', {});
    chat(A, '/a/teams', 'Briefing', [['x', 'y']]); // Teams: never sent
    chat(A, '/tmp/work-folder', 'Loose', [['x', 'y']]); // not a project: never sent
    A.store.createSession('p', 'Empty', '/a/p'); // no finished turn: not yet
    chat(A, '/a/p', 'Real one', [['x', 'y']]);
    chat(A, '/a/p', 'Real two', [['x', 'y']]);
    await A.runner.runOnce(); // gives /a/p its id and sends the two
    const after = A.runner.pendingCount();
    A.store.appendMessage(A.store.syncListSessions().find((x) => x.title === 'Real one')!.sessionId, { role: 'user', content: 'more' } as never);
    A.store.appendMessage(A.store.syncListSessions().find((x) => x.title === 'Real one')!.sessionId, { role: 'assistant', content: 'yes' } as never);
    const changed = A.runner.pendingCount();
    record(
      '(p12) the unsent count is 0 after a pass (Teams, non-project folders and empty conversations never count) and 1 after one change',
      after === 0 && changed === 1,
      `after pass=${after} after a change=${changed}`,
    );
  }

  // (p13) the code travels through git (plan-naby 2.3b)
  {
    // The URL a record may carry.
    const urls: [string, string | undefined][] = [
      ['https://alice:ghp_SECRET@github.example/team/svc.git', 'https://github.example/team/svc.git'],
      ['https://github.example/team/svc', 'https://github.example/team/svc'],
      ['git@github.example:team/svc.git', 'git@github.example:team/svc.git'],
      ['ssh://git@host.example:2222/team/svc.git', 'ssh://git@host.example:2222/team/svc.git'],
      ['ssh://git:pw@host.example/team/svc.git', 'ssh://host.example/team/svc.git'],
      ['/Users/me/repos/svc.git', undefined],
      ['file:///Users/me/repos/svc.git', undefined],
      ['ext::sh -c touch% /tmp/pwned', undefined],
      ['--upload-pack=touch /tmp/x', undefined],
    ];
    const bad = urls.filter(([i, want]) => cloneableGitUrl(i) !== want);
    record('(p13a) cloneableGitUrl: credentials removed, local paths and transport helpers refused', bad.length === 0, bad.length ? JSON.stringify(bad.map(([i]) => [i, cloneableGitUrl(i)])) : `${urls.length} cases`);

    // A has the repository; B does not: B clones and links.
    const { A, B, server, keys } = await world();
    A.store.upsertProject('/a/svc', { title: 'Service' });
    A.git.set('/a/svc', 'https://alice:ghp_SECRET@github.example/team/svc.git');
    A.branch.set('/a/svc', 'develop');
    const sid = chat(A, '/a/svc', 'Fix login', [['fix it', 'done']]);
    const asked: { url: string; branch?: string }[] = [];
    B.clone = async (req) => {
      asked.push({ url: req.url, ...(req.branch ? { branch: req.branch } : {}) });
      B.git.set('/b/code/svc', 'https://github.example/team/svc.git');
      return { cwd: '/b/code/svc' };
    };
    await A.runner.runOnce();
    const plain = (JSON.parse(server.dump('u1')).objects as { id: string; rev: number; keyVersion: number; data: string | null }[])
      .filter((o) => o.data)
      .map((o) => openData(keys as SyncKeyBundle, { userId: 'u1', id: o.id, rev: o.rev, keyVersion: o.keyVersion }, o.data!).toString());
    const recB = await B.runner.runOnce();
    const proj = B.store.listProjects().map((p) => p.cwd);
    const sess = B.store.syncListSessions().find((x) => x.sessionId === sid);
    record(
      '(p13b) a received git project is cloned from the record URL on its branch, linked, and its conversation moves in; no token travels',
      asked.length === 1 && asked[0]!.url === 'https://github.example/team/svc.git' && asked[0]!.branch === 'develop' &&
        proj.includes('/b/code/svc') && !proj.some((c) => c.startsWith('naby-sync:')) && sess?.cwd === '/b/code/svc' &&
        recB.cloned.length === 1 && plain.every((x) => !x.includes('ghp_SECRET')),
      `asked=${JSON.stringify(asked)} projects=${proj.join(',')} session cwd=${sess?.cwd} cloned=${recB.cloned.length}`,
    );

    // A second pass does not clone again.
    await B.runner.runOnce();
    record('(p13c) once linked, nothing is cloned again', asked.length === 1, `clone calls=${asked.length}`);
  }
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/svc', {});
    A.git.set('/a/svc', 'git@github.example:team/private.git');
    chat(A, '/a/svc', 'Work', [['x', 'y']]);
    B.clone = async () => ({ error: 'auth' });
    await A.runner.runOnce();
    const r = await B.runner.runOnce();
    const stillPlaceholder = B.store.listProjects().some((p) => p.cwd.startsWith('naby-sync:'));
    record('(p13d) a clone that fails leaves the project unlinked and reports why', stillPlaceholder && r.cloneFailed[0]?.error === 'auth', JSON.stringify(r.cloneFailed));

    const { A: A2, B: B2 } = await world();
    A2.store.upsertProject('/a/local', {});
    A2.git.set('/a/local', '/Users/me/repos/local.git'); // a local-path remote
    chat(A2, '/a/local', 'Work', [['x', 'y']]);
    let calls = 0;
    B2.clone = async () => {
      calls++;
      return { error: 'x' };
    };
    await A2.runner.runOnce();
    await B2.runner.runOnce();
    record('(p13e) a local-path remote is never cloned (nothing to clone from elsewhere)', calls === 0, `clone calls=${calls}`);
  }
  {
    const { A, B } = await world();
    A.store.upsertProject('/a/svc', { title: 'Service' });
    B.store.upsertProject('/b/svc', {});
    A.git.set('/a/svc', 'git@github.example:team/svc.git');
    B.git.set('/b/svc', 'https://github.example/team/svc');
    const seen: { cwd: string; fetchNow: boolean }[] = [];
    A.check = async () => ({ dirty: 2, ahead: 1, behind: 0 });
    B.check = async (cwd, o) => {
      seen.push({ cwd, fetchNow: o.fetchNow });
      return { dirty: 0, ahead: 0, behind: 0 };
    };
    chat(A, '/a/svc', 'Work', [['x', 'y']]);
    const ra = await A.runner.runOnce();
    const rb = await B.runner.runOnce();
    const rb2 = await B.runner.runOnce();
    record(
      '(p13f) uncommitted/unpushed work is reported; a clean project is not; changed conversations fetch at once, quiet passes leave the fetch to the host',
      ra.code.length === 1 && ra.code[0]!.dirty === 2 && ra.code[0]!.ahead === 1 && ra.code[0]!.title === 'Service' &&
        rb.code.length === 0 && seen[0]?.fetchNow === true && seen[seen.length - 1]?.fetchNow === false && rb2.code.length === 0,
      `A=${JSON.stringify(ra.code)} B checks=${JSON.stringify(seen)}`,
    );
  }

  console.log('\n=== SPIKE-SYNC-PROJECTS — conversations and projects across devices ===\n');
  let all = true;
  for (const c of checks) {
    if (!c.pass) all = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  console.log(`\nSPIKE-SYNC-PROJECTS: ${all ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
  process.exit(all ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
