// src/runtime/sync/runner.ts
//
// ONE SYNC PASS: receive, then send (skill-hub-sync §5). Re-entrant safe (one
// pass at a time), resumable (every step can be cut off and the next pass ends
// in the same state), and never deletes because something is ABSENT — only a
// tombstone the user caused, or a remote delete of an item this device had not
// changed since it last agreed with the server.
//
// RECEIVE: page through /changes from the stored cursor. Every record that is
// newer than what this device agreed with is fetched, decrypted and applied; a
// session's chunks are fetched only where the local rows do not already match.
// A page is applied in ONE transaction together with the new cursor, so a crash
// either keeps the page or redoes it (applying is idempotent).
//
// SEND: tombstones, then projects, then sessions. A session's new chunks go out
// BEFORE its manifest; a manifest is sent with the rev this device last agreed
// with, and the server refuses it if someone else got there first. On refusal
// the next receive merges (append, or split a diverged copy off) and the pass
// sends again. A manifest whose response was lost comes back as a conflict on
// retry; if the server's copy is ours byte for byte (by content hash), it is
// adopted.

import { randomBytes } from 'node:crypto';
import type { Store } from '../store/store.js';
import { SyncApiError, SYNC_LIMITS, type PutItem, type PutResult, type SyncClient } from './client.js';
import {
  chunkList,
  decodePlain,
  encodePlain,
  manifestHash,
  metaOf,
  projectHash,
  rowFromMeta,
  rowsHash,
  SYNC_FORMAT_VERSION,
  SyncFormatError,
  type ChunkBody,
  type ChunkRef,
  type LayoutRecord,
  type ProjectRecord,
  type SessionManifest,
  type SyncPlain,
} from './codec.js';
import { itemId, openData, sealData, sha256Hex, type SyncKeyBundle } from './crypto.js';
import { mergeMeta, relate } from './merge.js';
import { gitCommonId, normalizeGitRemote, randomCommonId } from './project-map.js';
import {
  isPlaceholderCwd,
  placeholderCwd,
  SYNC_META,
  type SyncMessageRow,
  type SyncProjectRow,
  type SyncSessionRow,
  type SyncStore,
} from './store.js';

/** What the runner asks of the host (the shell), which knows folders and runs. */
export type SyncEnv = {
  /** A turn is running in this session: neither send nor change it now. */
  isRunning(sessionId: string): boolean;
  /** Facts about a local project. `excluded` projects never sync (Teams). */
  projectInfo(cwd: string): { excluded: boolean; chatOnly: boolean };
  /** The project's git remote and its path inside the repository, if any. */
  gitInfo?(cwd: string): Promise<{ remote: string; relPath: string } | undefined>;
  /** A folder on this device for a received git project, if one exists. */
  findGitFolder?(normalizedRemote: string, relPath: string): Promise<string | undefined>;
  /** A new folder for a received chat-only project. */
  createChatFolder?(title: string | undefined): string;
  /** The title of a conversation split off because two devices continued it. */
  forkTitle?(title: string | undefined): string;
  /** The sidebar's order and groups, by folder (the shell owns their format). */
  readLayout?(): SidebarLayout;
  /** Apply a received layout; projects it does not name keep their place. */
  writeLayout?(layout: SidebarLayout): void;
};

export type SidebarLayout = { order: string[]; groups: { id: string; name: string; collapsed: boolean; cwds: string[] }[] };

export type SyncReport = {
  received: number;
  sent: number;
  forked: string[];
  deferred: number;
  deletedHere: number;
  deletedThere: number;
  tooNew: number;
  oversize: number;
  quotaExceeded: boolean;
  staleKey: boolean;
  /** Folders whose conversations changed here, and whether projects appeared. */
  changedCwds: string[];
  projectsChanged: boolean;
};

export type SyncRunnerOptions = {
  store: Store & SyncStore;
  client: SyncClient;
  keys: SyncKeyBundle;
  userId: string;
  env: SyncEnv;
  now?: () => number;
};

const DEFERRED_META = 'deferred';
/** Sessions read and sealed between two yields to the event loop. The server
 *  runs in the app's main process: a first sync of a large database must not
 *  hold it for seconds at a time (plan-naby 2.3). */
const YIELD_EVERY = 25;
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));
const MAX_PASSES = 3;
const PUT_BODY_BUDGET = SYNC_LIMITS.bodyBytes - 512 * 1024;

type Fetched = { id: string; rev: number; plain: SyncPlain };

/** An item sealed with a data key this device does not have yet (another
 *  device revoked one and rotated the keys): the pass stops, nothing applied,
 *  and the host refreshes the keys (device.ts `refreshKeys`). */
class StaleKeyStop extends Error {}

/** What sync_state.base holds for a session: the agreed manifest, plus the
 *  fingerprint of the local session at that moment. */
type SessionBase = SessionManifest & { fp?: string };
const parseBase = (s: string | undefined): SessionBase | undefined => (s ? (JSON.parse(s) as SessionBase) : undefined);

export class SyncRunner {
  private busy = false;
  private needsAnotherPass = false;
  private report!: SyncReport;
  /** This send's chunk bodies by item id, to reseal one on a conflict. */
  private readonly chunkPlains = new Map<string, ChunkBody>();

  constructor(private readonly o: SyncRunnerOptions) {}

  private get s() {
    return this.o.store;
  }
  private now() {
    return this.o.now?.() ?? Date.now();
  }
  private id(kind: string, ...ident: string[]) {
    return itemId(this.o.keys, kind, ...ident);
  }

  /** Receive, then send; again while a send was refused (at most 3 passes). */
  async runOnce(): Promise<SyncReport> {
    if (this.busy) throw new Error('a sync pass is already running');
    this.busy = true;
    this.report = {
      received: 0,
      sent: 0,
      forked: [],
      deferred: 0,
      deletedHere: 0,
      deletedThere: 0,
      tooNew: 0,
      oversize: 0,
      quotaExceeded: false,
      staleKey: false,
      changedCwds: [],
      projectsChanged: false,
    };
    try {
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        this.needsAnotherPass = false;
        await this.receive();
        await this.send();
        if (!this.needsAnotherPass) break;
      }
      return this.report;
    } catch (e) {
      if (e instanceof StaleKeyStop) {
        this.report.staleKey = true;
        return this.report;
      }
      throw e;
    } finally {
      this.busy = false;
    }
  }

  // ===========================================================================
  // RECEIVE
  // ===========================================================================

  private async receive(): Promise<void> {
    const acc = await this.o.client.account();
    if (!acc.exists || !acc.epoch) throw new SyncApiError('reload', 404, 'account_not_found', 'no sync account');
    if (this.s.syncGetMeta(SYNC_META.epoch) !== acc.epoch) {
      // A new epoch: the server lost its data (or this is the first pass).
      // Forget every agreement — the data stays — and resend what is missing.
      this.s.syncTransaction(() => {
        this.s.syncResetState();
        this.s.syncSetMeta(SYNC_META.epoch, acc.epoch!);
        this.s.syncSetMeta(SYNC_META.cursor, '0');
        this.s.syncSetMeta(DEFERRED_META, undefined);
      });
    }
    let cursor = Number(this.s.syncGetMeta(SYNC_META.cursor) ?? '0');
    let deferred = new Set<string>(JSON.parse(this.s.syncGetMeta(DEFERRED_META) ?? '[]') as string[]);
    for (;;) {
      const page = await this.o.client.changes(cursor, SYNC_LIMITS.changesPage);
      if (page.epoch !== acc.epoch) {
        this.needsAnotherPass = true;
        return;
      }
      const records = page.items.filter((i) => i.kind === 'record');
      const deletes = records.filter((i) => i.deleted);
      const wanted = new Set(deferred);
      for (const r of records) {
        if (r.deleted) continue;
        if (r.rev > (this.s.syncGetState(r.id)?.rev ?? 0)) wanted.add(r.id);
      }
      const fetched = await this.fetchObjects([...wanted]);
      const sessions: { item: Fetched; m: SessionManifest }[] = [];
      const projects: { item: Fetched; p: ProjectRecord }[] = [];
      const trusts: Fetched[] = [];
      const layouts: { item: Fetched; l: LayoutRecord }[] = [];
      for (const f of fetched.values()) {
        if (f.plain.type === 'session') sessions.push({ item: f, m: f.plain });
        else if (f.plain.type === 'project') projects.push({ item: f, p: f.plain });
        else if (f.plain.type === 'trust') trusts.push(f);
        else if (f.plain.type === 'layout') layouts.push({ item: f, l: f.plain });
      }
      // Most recently used first: on a first sync the conversations in use now
      // are there before the old ones (plan-naby 2.3).
      sessions.sort((a, b) => b.m.meta.lastUsedAt - a.m.meta.lastUsedAt);
      // Folders for received projects are found or made before the transaction.
      const links = await this.resolveProjectLinks(projects.map((x) => x.p));
      // Chunks the local rows do not already match.
      const chunkRows = await this.fetchChunksFor(sessions.map((x) => x.m));

      const nextDeferred = new Set<string>();
      this.s.syncTransaction(() => {
        for (const { item, p } of projects) this.applyProject(item, p, links.get(p.commonId));
        // The trust list is the device module's; noted so it is not fetched again.
        for (const t of trusts) this.s.syncPutState({ itemId: t.id, kind: 'project', localRef: 'trust', rev: t.rev, hash: '' });
        for (const { item, l } of layouts) this.applyLayout(item, l);
        for (const { item, m } of sessions) {
          if (this.o.env.isRunning(m.sessionId)) {
            nextDeferred.add(item.id);
            continue;
          }
          const rows = this.assemble(m, chunkRows);
          if (!rows) {
            nextDeferred.add(item.id);
            continue;
          }
          this.applySession(item, m, rows);
        }
        for (const d of deletes) this.applyRemoteDelete(d.id, d.rev);
        this.s.syncSetMeta(SYNC_META.cursor, String(page.next));
        this.s.syncSetMeta(DEFERRED_META, nextDeferred.size ? JSON.stringify([...nextDeferred]) : undefined);
      });
      this.report.deferred = nextDeferred.size;
      deferred = nextDeferred;
      cursor = page.next;
      if (!page.has_more) break;
    }
  }

  private async fetchObjects(ids: string[]): Promise<Map<string, Fetched>> {
    const out = new Map<string, Fetched>();
    let queue = [...ids];
    while (queue.length > 0) {
      const batch = queue.slice(0, SYNC_LIMITS.batchItems);
      queue = queue.slice(batch.length);
      const res = await this.o.client.getObjects(batch);
      queue.unshift(...res.remaining);
      for (const it of res.items) {
        if (!this.o.keys.dataKeys.has(it.key_version)) throw new StaleKeyStop();
        try {
          const plain = decodePlain(openData(this.o.keys, { userId: this.o.userId, id: it.id, rev: it.rev, keyVersion: it.key_version }, it.data));
          out.set(it.id, { id: it.id, rev: it.rev, plain });
        } catch (e) {
          if (e instanceof SyncFormatError && e.tooNew) this.report.tooNew++;
          else throw e;
        }
      }
    }
    return out;
  }

  /** Remote chunk rows by chunk item id, for every chunk the local rows do not match. */
  private async fetchChunksFor(manifests: SessionManifest[]): Promise<Map<string, SyncMessageRow[]>> {
    const need: string[] = [];
    let seen = 0;
    for (const m of manifests) {
      if (++seen % YIELD_EVERY === 0) await yieldToLoop();
      const local = this.s.syncReadMessages(m.sessionId);
      for (const c of m.chunks) {
        if (c.from + c.count <= local.length && rowsHash(local.slice(c.from, c.from + c.count)) === c.hash) continue;
        need.push(this.id('chunk', m.sessionId, c.hash));
      }
    }
    const got = await this.fetchObjects(need);
    const out = new Map<string, SyncMessageRow[]>();
    for (const [id, f] of got) if (f.plain.type === 'chunk') out.set(id, (f.plain as ChunkBody).rows);
    return out;
  }

  /** The full remote transcript, from local rows where they match and fetched chunks otherwise. */
  private assemble(m: SessionManifest, chunkRows: Map<string, SyncMessageRow[]>): SyncMessageRow[] | undefined {
    const local = this.s.syncReadMessages(m.sessionId);
    const rows: SyncMessageRow[] = [];
    for (const c of m.chunks) {
      const mine = local.slice(c.from, c.from + c.count);
      if (mine.length === c.count && rowsHash(mine) === c.hash) {
        rows.push(...mine);
        continue;
      }
      const got = chunkRows.get(this.id('chunk', m.sessionId, c.hash));
      if (!got || rowsHash(got) !== c.hash) return undefined; // not there yet: try next pass
      rows.push(...got);
    }
    return rows;
  }

  private projectRowById(commonId: string): SyncProjectRow | undefined {
    return this.s.syncListProjects().find((p) => p.commonId === commonId);
  }
  private projectRowByCwd(cwd: string): SyncProjectRow | undefined {
    return this.s.syncListProjects().find((p) => p.localCwd === cwd);
  }

  private async resolveProjectLinks(projects: ProjectRecord[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const p of projects) {
      const known = this.projectRowById(p.commonId);
      if (known?.localCwd) continue;
      let cwd: string | undefined;
      if (p.git) cwd = await this.o.env.findGitFolder?.(p.git.remote, p.git.relPath);
      else if (p.chatOnly) cwd = this.o.env.createChatFolder?.(p.title);
      if (cwd && !this.projectRowByCwd(cwd)) out.set(p.commonId, cwd);
    }
    return out;
  }

  private applyProject(item: Fetched, p: ProjectRecord, newCwd: string | undefined): void {
    const prev = this.projectRowById(p.commonId);
    const localCwd = prev?.localCwd ?? newCwd;
    this.s.syncPutProject({
      commonId: p.commonId,
      ...(localCwd ? { localCwd } : {}),
      enabled: p.enabled,
      ...(p.title !== undefined ? { title: p.title } : {}),
      idKind: p.idKind,
      chatOnly: p.chatOnly,
    });
    const base = (() => {
      const st = this.s.syncGetState(item.id);
      return st?.base ? (JSON.parse(st.base) as ProjectRecord) : undefined;
    })();
    const placeholder = placeholderCwd(p.commonId);
    const rowCwd = localCwd ?? placeholder;
    const existing = this.s.listProjects().find((x) => x.cwd === rowCwd);
    if (!existing) {
      if (localCwd && this.s.listProjects().some((x) => x.cwd === placeholder)) this.s.syncMoveProject(placeholder, localCwd);
      else this.s.upsertProject(rowCwd, { ...(p.title ? { title: p.title } : {}), ...(p.pinned ? { pinned: true } : {}) });
      this.report.projectsChanged = true;
    } else {
      // Fields the other device changed since we last agreed.
      const patch: { title?: string; pinned?: boolean } = {};
      if (p.title !== undefined && p.title !== base?.title && p.title !== existing.title) patch.title = p.title;
      if ((p.pinned ?? false) !== (base?.pinned ?? false) && (p.pinned ?? false) !== (existing.pinned ?? false)) patch.pinned = p.pinned ?? false;
      if (Object.keys(patch).length > 0) {
        this.s.upsertProject(rowCwd, patch);
        this.report.projectsChanged = true;
      }
    }
    if (localCwd && !prev?.localCwd) this.s.syncRelinkSessions(placeholder, localCwd);
    this.s.syncPutState({ itemId: item.id, kind: 'project', localRef: p.commonId, rev: item.rev, hash: projectHash(p), base: JSON.stringify(p) });
    this.report.received++;
  }

  private cwdForProject(projectId: string | undefined): string | undefined {
    if (!projectId) return undefined;
    return this.projectRowById(projectId)?.localCwd ?? placeholderCwd(projectId);
  }

  private applySession(item: Fetched, m: SessionManifest, remoteRows: SyncMessageRow[]): void {
    const project = m.projectId ? this.projectRowById(m.projectId) : undefined;
    if (project && !project.enabled) return;
    const state = this.s.syncGetState(item.id);
    const local = this.s.syncReadSession(m.sessionId);
    const agree = () =>
      this.s.syncPutState({
        itemId: item.id,
        kind: 'session',
        localRef: m.sessionId,
        rev: item.rev,
        hash: manifestHash(m),
        base: JSON.stringify({ ...m, fp: this.fingerprint(m.sessionId) }),
      });
    this.report.received++;
    const touched = this.cwdForProject(m.projectId) ?? local?.cwd;
    if (touched && !this.report.changedCwds.includes(touched)) this.report.changedCwds.push(touched);
    if (!local) {
      this.s.syncWriteSession(rowFromMeta(m.sessionId, m.meta, this.cwdForProject(m.projectId)));
      this.s.syncInsertMessages(m.sessionId, remoteRows);
      if (m.participants?.length) this.s.syncWriteParticipants(m.sessionId, m.participants);
      if (m.usage?.length) this.s.syncReplaceUsage(m.sessionId, m.usage);
      agree();
      return;
    }
    // Participants: per person, the later change wins (the store compares).
    if (m.participants?.length) this.s.syncWriteParticipants(m.sessionId, m.participants);
    const localRows = this.s.syncReadMessages(m.sessionId);
    const base = parseBase(state?.base)?.meta;
    const cwd = local.cwd ?? this.cwdForProject(m.projectId);
    const rel = relate(localRows, remoteRows);
    if (rel.kind === 'diverged') {
      this.fork(local, localRows);
      this.s.syncReplaceUsage(m.sessionId, m.usage ?? []);
      this.s.syncTruncateMessages(m.sessionId, rel.common);
      this.s.syncInsertMessages(m.sessionId, remoteRows.slice(rel.common));
      // The server's copy is the conversation now; its fields win, its learning
      // position too (what this device learned lives on in the split-off copy).
      this.s.syncWriteSession(rowFromMeta(m.sessionId, { ...m.meta, lastUsedAt: Math.max(m.meta.lastUsedAt, local.lastUsedAt) }, cwd));
      this.s.syncClearResume(m.sessionId);
      agree();
      return;
    }
    if (rel.kind === 'remote-ahead') {
      this.s.syncInsertMessages(m.sessionId, remoteRows.slice(rel.common));
      this.s.syncClearResume(m.sessionId);
    }
    // Usage follows the transcript: the longer side's records are the whole set.
    if (rel.kind !== 'local-ahead' && m.usage) this.s.syncReplaceUsage(m.sessionId, m.usage);
    const merged = mergeMeta(base, metaOf(local), m.meta);
    this.s.syncWriteSession(rowFromMeta(m.sessionId, merged, cwd));
    agree();
  }

  private fork(local: SyncSessionRow, rows: SyncMessageRow[]): void {
    const newId = `s-${this.now().toString(36)}-f-${randomBytes(4).toString('hex')}`;
    const title = this.o.env.forkTitle?.(local.title) ?? `${local.title ?? 'Conversation'} (continued on another device)`;
    this.s.syncWriteSession({ ...local, sessionId: newId, title });
    this.s.syncInsertMessages(newId, rows);
    this.s.syncReplaceUsage(newId, this.s.syncReadUsage(local.sessionId));
    this.s.syncWriteParticipants(newId, this.s.syncReadParticipants(local.sessionId));
    this.report.forked.push(newId);
  }

  private applyRemoteDelete(id: string, rev: number): void {
    const state = this.s.syncGetState(id);
    if (!state || rev <= state.rev) return;
    if (state.kind !== 'session') {
      this.s.syncPutState({ ...state, rev });
      return;
    }
    const local = this.s.syncReadSession(state.localRef);
    if (!local) {
      this.s.syncDeleteState(id);
      return;
    }
    // Deleted there, changed here: keep the change (§5.4). Agreeing on the
    // delete's rev lets the next send put the conversation back.
    const changed = this.localManifest(local)?.hash !== state.hash;
    if (changed) {
      // The server dropped this conversation's chunks with it: forget the
      // agreed chunk list so every chunk is sent again (a deleted chunk
      // answers conflict and is resent on its rev).
      this.s.syncPutState({ itemId: state.itemId, kind: state.kind, localRef: state.localRef, rev, hash: '' });
      this.needsAnotherPass = true;
      return;
    }
    this.s.syncDeleteSessionFromRemote(state.localRef);
    this.s.syncDeleteState(id);
    this.report.deletedHere++;
  }

  // ===========================================================================
  // SEND
  // ===========================================================================

  private async send(): Promise<void> {
    await this.sendTombstones();
    await this.sendProjects();
    await this.sendLayout();
    await this.sendSessions();
  }

  private async sendTombstones(): Promise<void> {
    const items: { put: PutItem; ref: string }[] = [];
    for (const t of this.s.syncListTombstones()) {
      if (t.kind !== 'session') continue;
      const id = this.id('session', t.localRef);
      const state = this.s.syncGetState(id);
      if (!state) {
        this.s.syncClearTombstone('session', t.localRef);
        continue;
      }
      items.push({ put: { id, kind: 'record', base_rev: state.rev, deleted: true }, ref: t.localRef });
    }
    const results = await this.putAll(items.map((x) => x.put));
    for (const x of items) {
      const r = results.get(x.put.id);
      if (!r) continue;
      if (r.status === 'ok') {
        this.s.syncTransaction(() => {
          this.s.syncClearTombstone('session', x.ref);
          this.s.syncDeleteState(x.put.id);
        });
        this.report.deletedThere++;
      } else if (r.status === 'conflict') {
        // Changed on another device since: the change wins; it comes back.
        this.s.syncClearTombstone('session', x.ref);
        this.needsAnotherPass = true;
      }
    }
  }

  /** Give every local project a common id; returns nothing, rows go to sync_project_map. */
  private async ensureProjectRows(): Promise<void> {
    const rows = this.s.syncListProjects();
    for (const p of this.s.listProjects()) {
      if (isPlaceholderCwd(p.cwd)) continue; // a received project waiting for its folder
      const info = this.o.env.projectInfo(p.cwd);
      if (info.excluded) continue;
      if (rows.some((r) => r.localCwd === p.cwd)) continue;
      let commonId = randomCommonId();
      let idKind: 'git' | 'random' = 'random';
      if (!info.chatOnly) {
        const g = await this.o.env.gitInfo?.(p.cwd);
        const norm = g ? normalizeGitRemote(g.remote) : undefined;
        if (g && norm) {
          const gid = gitCommonId(norm, g.relPath);
          const taken = rows.find((r) => r.commonId === gid);
          // A received project waiting for its folder: this is the folder.
          if (!taken || !taken.localCwd) {
            commonId = gid;
            idKind = 'git';
          }
        }
      }
      const prev = rows.find((r) => r.commonId === commonId);
      this.s.syncTransaction(() => {
        this.s.syncPutProject({
          commonId,
          localCwd: p.cwd,
          enabled: prev?.enabled ?? true,
          ...((prev?.title ?? p.title) ? { title: prev?.title ?? p.title } : {}),
          idKind,
          chatOnly: info.chatOnly,
        });
        if (prev && !prev.localCwd) this.s.syncRelinkSessions(placeholderCwd(commonId), p.cwd);
      });
      rows.push({ commonId, localCwd: p.cwd, enabled: prev?.enabled ?? true, idKind, chatOnly: info.chatOnly });
    }
  }

  private async projectRecord(row: SyncProjectRow): Promise<ProjectRecord> {
    let git: ProjectRecord['git'];
    if (row.idKind === 'git' && row.localCwd) {
      const g = await this.o.env.gitInfo?.(row.localCwd);
      const norm = g ? normalizeGitRemote(g.remote) : undefined;
      if (g && norm) git = { remote: norm, relPath: g.relPath };
    }
    const local = row.localCwd ? this.s.listProjects().find((p) => p.cwd === row.localCwd) : undefined;
    const title = local?.title ?? row.title;
    return {
      v: SYNC_FORMAT_VERSION,
      type: 'project',
      commonId: row.commonId,
      ...(title !== undefined ? { title } : {}),
      enabled: row.enabled,
      idKind: row.idKind,
      chatOnly: row.chatOnly,
      ...(local?.pinned ? { pinned: true } : {}),
      ...(git ? { git } : {}),
    };
  }

  private async sendProjects(): Promise<void> {
    await this.ensureProjectRows();
    const outgoing: { put: PutItem; rec: ProjectRecord; hash: string }[] = [];
    for (const row of this.s.syncListProjects()) {
      if (!row.localCwd) continue; // received, not linked here: nothing of ours to say
      if (this.o.env.projectInfo(row.localCwd).excluded) continue;
      const rec = await this.projectRecord(row);
      const hash = projectHash(rec);
      const id = this.id('project', row.commonId);
      const state = this.s.syncGetState(id);
      if (state?.hash === hash) continue;
      outgoing.push({ put: this.sealed(id, 'record', state?.rev ?? 0, rec), rec, hash });
    }
    const results = await this.putAll(outgoing.map((x) => x.put));
    for (const x of outgoing) {
      const r = results.get(x.put.id);
      if (!r) continue;
      if (r.status === 'ok') {
        this.s.syncPutState({ itemId: x.put.id, kind: 'project', localRef: x.rec.commonId, rev: r.rev, hash: x.hash, base: JSON.stringify(x.rec) });
        this.report.sent++;
      } else this.noteRefusal(r);
    }
  }

  // ---- the sidebar layout ----------------------------------------------------

  private commonIdOfCwd(cwd: string): string | undefined {
    for (const r of this.s.syncListProjects()) if (r.localCwd === cwd || placeholderCwd(r.commonId) === cwd) return r.commonId;
    return undefined;
  }
  private cwdOfCommonId(id: string): string | undefined {
    const r = this.projectRowById(id);
    if (!r) return undefined;
    return r.localCwd ?? (this.s.listProjects().some((p) => p.cwd === placeholderCwd(id)) ? placeholderCwd(id) : undefined);
  }

  private localLayout(): LayoutRecord | undefined {
    const l = this.o.env.readLayout?.();
    if (!l) return undefined;
    const map = (cwds: string[]) => cwds.map((c) => this.commonIdOfCwd(c)).filter((x): x is string => !!x);
    return {
      v: SYNC_FORMAT_VERSION,
      type: 'layout',
      order: map(l.order),
      groups: l.groups.map((g) => ({ id: g.id, name: g.name, collapsed: g.collapsed, members: map(g.cwds) })),
    };
  }

  private applyLayout(item: Fetched, remote: LayoutRecord): void {
    const state = this.s.syncGetState(item.id);
    const local = this.localLayout();
    // Changed here since we last agreed: keep ours; the send makes it the later edit.
    const changedHere = !!local && !!state && projectHash(local as never) !== state.hash;
    if (!changedHere && this.o.env.writeLayout) {
      const map = (ids: string[]) => ids.map((i) => this.cwdOfCommonId(i)).filter((x): x is string => !!x);
      this.o.env.writeLayout({
        order: map(remote.order),
        groups: remote.groups.map((g) => ({ id: g.id, name: g.name, collapsed: g.collapsed, cwds: map(g.members) })),
      });
      this.report.projectsChanged = true;
    }
    this.s.syncPutState({
      itemId: item.id,
      kind: 'project',
      localRef: 'layout',
      rev: item.rev,
      hash: changedHere ? state!.hash : projectHash(remote as never),
      base: JSON.stringify(remote),
    });
    if (changedHere) this.needsAnotherPass = true;
  }

  private async sendLayout(): Promise<void> {
    const local = this.localLayout();
    if (!local) return;
    const id = this.id('layout', 'sidebar');
    const hash = projectHash(local as never);
    const state = this.s.syncGetState(id);
    if (state?.hash === hash) return;
    const r = (await this.putAll([this.sealed(id, 'record', state?.rev ?? 0, local)])).get(id);
    if (r?.status === 'ok') {
      this.s.syncPutState({ itemId: id, kind: 'project', localRef: 'layout', rev: r.rev, hash, base: JSON.stringify(local) });
      this.report.sent++;
    } else if (r?.status === 'conflict') this.needsAnotherPass = true;
    else if (r) this.noteRefusal(r);
  }

  /** This device's manifest for a session, or undefined when it does not sync. */
  private localManifest(row: SyncSessionRow): { manifest: SessionManifest; hash: string; fresh: { ref: ChunkRef; rows: SyncMessageRow[] }[] } | undefined {
    let projectId: string | undefined;
    if (row.cwd) {
      if (isPlaceholderCwd(row.cwd)) return undefined; // received, read only here
      const p = this.projectRowByCwd(row.cwd);
      if (!p || !p.enabled) return undefined; // excluded (Teams) or turned off
      projectId = p.commonId;
    }
    const rows = this.s.syncReadMessages(row.sessionId);
    if (!rows.some((r) => r.role === 'assistant')) return undefined; // no finished turn yet
    const state = this.s.syncGetStateByRef('session', row.sessionId);
    const agreed = parseBase(state?.base)?.chunks ?? [];
    const { chunks, fresh } = chunkList(rows, agreed);
    const manifest: SessionManifest = {
      v: SYNC_FORMAT_VERSION,
      type: 'session',
      sessionId: row.sessionId,
      ...(projectId ? { projectId } : {}),
      meta: metaOf(row),
      chunks,
      participants: this.s.syncReadParticipants(row.sessionId),
      usage: this.s.syncReadUsage(row.sessionId),
    };
    return { manifest, hash: manifestHash(manifest), fresh };
  }

  private async sendSessions(): Promise<void> {
    const work: { manifest: SessionManifest; hash: string; manifestPut: PutItem; chunkPuts: PutItem[] }[] = [];
    this.chunkPlains.clear();
    let seen = 0;
    for (const row of this.s.syncListSessions()) {
      if (++seen % YIELD_EVERY === 0) await yieldToLoop();
      if (this.o.env.isRunning(row.sessionId)) continue;
      const agreedState = this.s.syncGetStateByRef('session', row.sessionId);
      const fp = parseBase(agreedState?.base)?.fp;
      if (fp && agreedState!.hash && fp === this.fingerprint(row.sessionId)) continue; // unchanged since agreed
      const lm = this.localManifest(row);
      if (!lm) continue;
      const id = this.id('session', row.sessionId);
      const state = this.s.syncGetState(id);
      if (state && state.hash === lm.hash) continue;
      const chunkPuts = lm.fresh.map((f) => {
        const id = this.id('chunk', row.sessionId, f.ref.hash);
        const plain: ChunkBody = { v: SYNC_FORMAT_VERSION, type: 'chunk', sessionId: row.sessionId, rows: f.rows };
        this.chunkPlains.set(id, plain);
        return this.sealed(id, 'chunk', 0, plain);
      });
      work.push({ manifest: lm.manifest, hash: lm.hash, manifestPut: this.sealed(id, 'record', state?.rev ?? 0, lm.manifest), chunkPuts });
    }
    if (work.length === 0) return;

    // Chunks first, all of them; a manifest goes only when all its chunks are in.
    const chunkResults = await this.putAll(work.flatMap((w) => w.chunkPuts));
    // A chunk deleted on the server earlier (after a delete or a split) answers
    // `conflict` with its current rev to a base_rev 0 upload (§9.3): send it
    // again on that rev, so the conversation is not stuck behind it.
    const again: { at: number; put: PutItem }[] = [];
    for (const w of work)
      w.chunkPuts.forEach((c, i) => {
        const r = chunkResults.get(c.id);
        if (r?.status === 'conflict') {
          const plain = this.chunkPlains.get(c.id)!;
          const redo = this.sealed(c.id, 'chunk', r.rev, plain);
          w.chunkPuts[i] = redo;
          again.push({ at: i, put: redo });
        }
      });
    if (again.length > 0) for (const [id, r] of await this.putAll(again.map((x) => x.put))) chunkResults.set(id, r);
    const ready = work.filter((w) => w.chunkPuts.every((c) => chunkResults.get(c.id)?.status === 'ok'));
    for (const w of work) for (const c of w.chunkPuts) {
      const r = chunkResults.get(c.id);
      if (r && r.status !== 'ok') this.noteRefusal(r);
    }
    const results = await this.putAll(ready.map((w) => w.manifestPut));
    const conflicts: typeof ready = [];
    for (const w of ready) {
      const r = results.get(w.manifestPut.id);
      if (!r) continue;
      if (r.status === 'ok') {
        this.agreeSent(w.manifestPut.id, w.manifest, r.rev, w.hash);
        this.report.sent++;
      } else if (r.status === 'conflict') conflicts.push(w);
      else this.noteRefusal(r);
    }
    if (conflicts.length === 0) return;
    // Refused: is the server's copy simply ours, sent before a lost response?
    const theirs = await this.fetchObjects(conflicts.map((w) => w.manifestPut.id));
    for (const w of conflicts) {
      const t = theirs.get(w.manifestPut.id);
      if (t && t.plain.type === 'session' && manifestHash(t.plain) === w.hash) this.agreeSent(w.manifestPut.id, w.manifest, t.rev, w.hash);
      else this.needsAnotherPass = true; // someone else's: merge on the next receive
    }
  }

  private agreeSent(id: string, m: SessionManifest, rev: number, hash: string): void {
    this.s.syncPutState({ itemId: id, kind: 'session', localRef: m.sessionId, rev, hash, base: JSON.stringify({ ...m, fp: this.fingerprint(m.sessionId) }) });
  }

  /**
   * A cheap stand-in for "has this session changed since we agreed": its
   * fields, its project link, its row count and last seq. Reading and hashing
   * every message of every session on each pass would cost the whole database
   * (166 MB on a real one) once a minute; this costs one small query each.
   */
  private fingerprint(sessionId: string): string | undefined {
    const row = this.s.syncReadSession(sessionId);
    if (!row) return undefined;
    const tail = this.s.syncMessageTail(sessionId);
    return sha256Hex(
      JSON.stringify([metaOf(row), row.cwd ?? '', this.projectRowByCwd(row.cwd ?? '')?.enabled ?? null, tail.count, tail.lastSeq, this.s.syncExtrasTail(sessionId)]),
    );
  }

  private noteRefusal(r: PutResult): void {
    if (r.status === 'quota_exceeded') this.report.quotaExceeded = true;
    if (r.status === 'stale_key') this.report.staleKey = true;
  }

  private sealed(id: string, kind: 'chunk' | 'record', baseRev: number, plain: SyncPlain): PutItem {
    const { data, keyVersion } = sealData(this.o.keys, { userId: this.o.userId, id, rev: baseRev + 1 }, encodePlain(plain));
    return { id, kind, base_rev: baseRev, key_version: keyVersion, data };
  }

  /** Send in batches that respect the item and body limits. */
  private async putAll(items: PutItem[]): Promise<Map<string, PutResult>> {
    const out = new Map<string, PutResult>();
    let batch: PutItem[] = [];
    let size = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      const res = await this.o.client.putObjects(batch);
      for (const r of res.results) out.set(r.id, r);
      batch = [];
      size = 0;
    };
    for (const it of items) {
      const n = 'data' in it ? it.data.length : 0;
      if (n > SYNC_LIMITS.itemBytes) {
        this.report.oversize++;
        continue;
      }
      if (batch.length >= SYNC_LIMITS.batchItems || (batch.length > 0 && size + n > PUT_BODY_BUDGET)) await flush();
      batch.push(it);
      size += n;
    }
    await flush();
    return out;
  }
}

/**
 * LINK A RECEIVED PROJECT TO A FOLDER ON THIS DEVICE (plan-naby 2.3). Until
 * then its conversations sit under a placeholder and are read only. Linking
 * moves every place the placeholder is named to the folder, in one
 * transaction. A folder that is already a project is refused: merging two
 * projects needs the user's say, and their memories may conflict (§3).
 */
export function linkProjectFolder(store: Store & SyncStore, commonId: string, folder: string): void {
  const row = store.syncListProjects().find((r) => r.commonId === commonId);
  if (!row) throw new Error('no such synced project');
  if (row.localCwd) throw new Error('the project already has a folder on this device');
  if (store.listProjects().some((p) => p.cwd === folder)) throw new Error('that folder is already a project');
  store.syncTransaction(() => {
    const placeholder = placeholderCwd(commonId);
    if (store.listProjects().some((p) => p.cwd === placeholder)) store.syncMoveProject(placeholder, folder);
    else store.upsertProject(folder, { ...(row.title ? { title: row.title } : {}) });
    store.syncRelinkSessions(placeholder, folder);
    store.syncPutProject({ ...row, localCwd: folder });
  });
}
