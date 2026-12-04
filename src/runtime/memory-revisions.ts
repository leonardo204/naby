// src/runtime/memory-revisions.ts
//
// EVERY MEMORY CHANGE LEAVES A REVISION (specs/memory-pages.md §8).
//
// R40 says the history is written INSIDE the store, so no caller can forget it.
// Both drivers call `installMemoryRevisions(this)` at the end of their
// constructor: it wraps the memory write methods on that instance, reads the
// row before, lets the write happen, reads it after, and appends one
// `memory_revisions` row per real change — labelled with whoever
// `runAsMemoryActor` says is writing (default `system`).
//
// WHAT IS RECORDED. Facts (not session-scoped ones — they end with their
// session and stay out of pages, memory-pages R1), pages, page membership and
// brief mode. Bookkeeping writes — injection stamps, corroboration, review
// timestamps, summaries — are not changes a person would want to read or undo.
//
// A FAILED RECORD NEVER FAILS THE WRITE. The history is for the person; the
// write is what the turn needed.
//
// `revertMemoryRevision` is the other half (R41/R42): it writes the earlier
// value as a NEW change through the same store methods, so the revert is itself
// recorded and the history is never rewritten.

import type {
  MemoryActorContext,
  MemoryBriefMode,
  MemoryItem,
  MemoryPage,
  MemoryPageInput,
  MemoryRevision,
  MemoryRevisionInput,
  MemoryRevisionOp,
  MemoryRevisionTarget,
  Store,
} from './store/store.js';

/** The fact fields a revision keeps. */
export function factSnapshot(item: MemoryItem): Record<string, unknown> {
  return {
    value: item.value,
    status: item.status,
    scope: item.scope,
    scopeKey: item.scopeKey,
    key: item.key,
    type: item.type,
    source: item.provenance.source,
    ...(item.tier ? { tier: item.tier } : {}),
    ...(item.archivedAt !== undefined ? { archivedAt: item.archivedAt } : {}),
    ...(item.supersededAt !== undefined ? { supersededAt: item.supersededAt } : {}),
    ...(item.supersededBy ? { supersededBy: item.supersededBy } : {}),
    ...(item.supersededReason ? { supersededReason: item.supersededReason } : {}),
  };
}

/** The page fields a revision keeps (not the imported body — it can be large
 *  and is replaced wholesale by a re-import, which records its sha instead). */
export function pageSnapshot(page: MemoryPage): Record<string, unknown> {
  return {
    category: page.category,
    slug: page.slug,
    title: page.title,
    aliases: [...page.aliases],
    scope: page.scope,
    scopeKey: page.scopeKey,
    ...(page.description ? { description: page.description } : {}),
    ...(page.userNote ? { userNote: page.userNote } : {}),
    ...(page.importSha256 ? { importSha256: page.importSha256 } : {}),
    ...(page.archivedAt !== undefined ? { archivedAt: page.archivedAt } : {}),
  };
}

const RECORDED = Symbol.for('naby.memoryRevisionsInstalled');

/**
 * A hook run after a fact is CREATED, inside the same actor label. memory-pages
 * registers one that files the new fact into its default page (it cannot be
 * imported here — memory-pages imports the tool layer, which would make the
 * store drivers import it too). One hook; a later registration replaces it.
 */
type FactCreatedHook = (store: Store, item: MemoryItem) => void;
const HOOK_KEY = Symbol.for('naby.memoryFactCreatedHook');
export function onMemoryFactCreated(hook: FactCreatedHook | undefined): void {
  (globalThis as Record<symbol, unknown>)[HOOK_KEY] = hook;
}
function factCreatedHook(): FactCreatedHook | undefined {
  return (globalThis as Record<symbol, unknown>)[HOOK_KEY] as FactCreatedHook | undefined;
}

type Fn = (...args: never[]) => unknown;

/**
 * Wrap the memory write methods of one store instance. Idempotent per instance.
 * Exported for the two drivers' constructors; feature code never calls it.
 */
export function installMemoryRevisions(store: Store): void {
  const target = store as unknown as Record<string | symbol, unknown>;
  if (target[RECORDED]) return;
  target[RECORDED] = true;

  const record = (rev: Omit<MemoryRevisionInput, 'actor'>): void => {
    try {
      const ctx = store.currentMemoryActor();
      store.appendMemoryRevision({
        ...rev,
        actor: ctx.actor,
        ...(ctx.reason && !rev.reason ? { reason: ctx.reason } : {}),
        ...(ctx.sessionId && !rev.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...(ctx.groupId && !rev.groupId ? { groupId: ctx.groupId } : {}),
      });
    } catch {
      /* the history must never fail the write */
    }
  };
  const recordFact = (op: MemoryRevisionOp, before: MemoryItem | undefined, after: MemoryItem | undefined) => {
    const subject = after ?? before;
    if (!subject || subject.scope === 'session') return;
    record({
      targetKind: 'fact',
      targetId: subject.id,
      op,
      ...(before ? { before: factSnapshot(before) } : {}),
      ...(after ? { after: factSnapshot(after) } : {}),
    });
  };
  const wrap = <K extends keyof Store>(name: K, make: (orig: Store[K]) => Store[K]) => {
    const orig = (store[name] as unknown as Fn).bind(store) as unknown as Store[K];
    target[name as string] = make(orig);
  };
  const byId = (id: string) => {
    try {
      return store.getMemoryById(id);
    } catch {
      return undefined;
    }
  };

  wrap('putMemory', (orig) => (req) => {
    let before: MemoryItem | undefined;
    try {
      before = store.getScopedMemory(req.scope, req.scopeKey).find((m) => m.key === req.key);
    } catch {
      before = undefined;
    }
    const after = orig(req);
    if (!before) {
      recordFact('create', undefined, after);
      try {
        factCreatedHook()?.(store, after);
      } catch {
        /* filing must never fail the write */
      }
    }
    else if (before.value !== after.value) recordFact('edit', before, after);
    else if (before.status !== after.status) recordFact(after.status === 'confirmed' ? 'confirm' : 'edit', before, after);
    return after;
  });

  wrap('updateMemoryValue', (orig) => (id, value, at) => {
    const before = byId(id);
    const after = orig(id, value, at);
    if (before && after && before.value !== after.value) recordFact('edit', before, after);
    return after;
  });

  wrap('reviseMemoryValue', (orig) => (id, value, provenance, at) => {
    const before = byId(id);
    const after = orig(id, value, provenance, at);
    if (before && after && before.value !== after.value) recordFact('edit', before, after);
    return after;
  });

  wrap('confirmMemory', (orig) => (id) => {
    const before = byId(id);
    orig(id);
    const after = byId(id);
    if (before && after && before.status !== after.status) recordFact('confirm', before, after);
  });

  wrap('setMemoryTierState', (orig) => (id, patch) => {
    const before = byId(id);
    const after = orig(id, patch);
    if (before && after && before.tier !== after.tier) {
      const op: MemoryRevisionOp =
        after.tier === 'anchored' ? 'anchor' : before.tier === 'anchored' ? 'unanchor' : 'tier';
      recordFact(op, before, after);
    }
    return after;
  });

  wrap('archiveMemory', (orig) => (ids, at) => {
    const before = ids.map(byId);
    const n = orig(ids, at);
    ids.forEach((id, i) => {
      const b = before[i];
      const a = byId(id);
      if (b && a && b.archivedAt === undefined && a.archivedAt !== undefined) recordFact('archive', b, a);
    });
    return n;
  });

  wrap('restoreMemory', (orig) => (id, at) => {
    const before = byId(id);
    const changed = orig(id, at);
    if (changed) recordFact('restore', before, byId(id));
    return changed;
  });

  wrap('supersedeMemory', (orig) => (oldId, newId, at, reason) => {
    const before = byId(oldId);
    const changed = orig(oldId, newId, at, reason);
    if (changed) recordFact('supersede', before, byId(oldId));
    return changed;
  });

  wrap('revertSupersession', (orig) => (id, at) => {
    const before = byId(id);
    const changed = orig(id, at);
    if (changed) recordFact('unsupersede', before, byId(id));
    return changed;
  });

  wrap('deleteMemory', (orig) => (sel) => {
    if ('id' in sel) {
      const before = byId(sel.id);
      orig(sel);
      if (before && before.scope !== 'session') {
        // R44: a deleted fact's values do not stay in its history.
        try {
          store.clearMemoryRevisionValues('fact', before.id);
        } catch {
          /* best effort */
        }
        record({ targetKind: 'fact', targetId: before.id, op: 'delete' });
      }
      return;
    }
    orig(sel);
    record({
      targetKind: 'fact',
      targetId: '*',
      op: 'delete',
      reason: `source:${sel.source}${sel.sessionId ? ` session:${sel.sessionId}` : ''}`,
    });
  });

  // -- pages ---------------------------------------------------------------

  wrap('putMemoryPage', (orig) => (input) => {
    const before = input.id ? store.getMemoryPage(input.id) : undefined;
    const after = orig(input);
    const b = before ? pageSnapshot(before) : undefined;
    const a = pageSnapshot(after);
    if (!b) record({ targetKind: 'page', targetId: after.id, op: 'create', after: a });
    else if (JSON.stringify(b) !== JSON.stringify(a)) record({ targetKind: 'page', targetId: after.id, op: 'edit', before: b, after: a });
    return after;
  });

  wrap('setMemoryPageOf', (orig) => (memoryIds, pageId) => {
    const before = new Map(store.listMemoryMemberships(memoryIds).map((m) => [m.memoryId, m.pageId]));
    orig(memoryIds, pageId);
    for (const id of memoryIds) {
      const was = before.get(id);
      if (was === pageId) continue;
      record({
        targetKind: 'fact',
        targetId: id,
        op: 'move',
        before: { pageId: was ?? null },
        after: { pageId: pageId ?? null },
      });
    }
  });

  wrap('setMemoryBrief', (orig) => (memoryId, mode) => {
    const was: MemoryBriefMode = store.listMemoryMemberships([memoryId])[0]?.brief ?? 'auto';
    orig(memoryId, mode);
    if (was !== mode) record({ targetKind: 'brief', targetId: memoryId, op: 'brief', before: { brief: was }, after: { brief: mode } });
  });

  wrap('setMemoryPageArchived', (orig) => (id, archivedAt) => {
    const before = store.getMemoryPage(id);
    if (!before) return orig(id, archivedAt);
    const ctx = store.currentMemoryActor();
    const groupId = ctx.groupId ?? `g-${id}-${Date.now().toString(36)}`;
    return store.runAsMemoryActor({ ...ctx, groupId }, () => {
      if (archivedAt !== undefined && before.archivedAt === undefined) {
        // File the members out first, as recorded moves in the same group, so
        // reverting the archive puts them back (R5 + R41).
        const members = store
          .listMemoryMemberships()
          .filter((m) => m.pageId === id)
          .map((m) => m.memoryId);
        if (members.length > 0) store.setMemoryPageOf(members, undefined);
      }
      const after = orig(id, archivedAt);
      if (after && (before.archivedAt === undefined) !== (after.archivedAt === undefined)) {
        record({
          targetKind: 'page',
          targetId: id,
          op: after.archivedAt !== undefined ? 'archive' : 'restore',
          before: pageSnapshot(before),
          after: pageSnapshot(after),
          groupId,
        });
      }
      return after;
    });
  });

  wrap('deleteMemoryPage', (orig) => (id) => {
    const before = store.getMemoryPage(id);
    orig(id);
    if (before) {
      try {
        store.clearMemoryRevisionValues('page', id);
      } catch {
        /* best effort */
      }
      record({ targetKind: 'page', targetId: id, op: 'delete' });
    }
  });
}

// ---------------------------------------------------------------------------
// Reverting (R41, R42)
// ---------------------------------------------------------------------------

export type RevertResult =
  | { ok: true; reverted: number }
  | { ok: false; reason: 'missing' | 'unsupported' | 'gone' | 'later-changes' | 'failed'; detail?: string };

/** Ops that can be undone, by target kind. A delete cannot: its values were
 *  cleared on purpose (R44). */
export function revisionRevertible(rev: MemoryRevision): boolean {
  if (rev.op === 'delete') return false;
  if (rev.targetKind === 'fact') {
    return ['create', 'edit', 'move', 'supersede', 'archive', 'restore', 'anchor', 'unanchor'].includes(rev.op);
  }
  if (rev.targetKind === 'brief') return rev.op === 'brief';
  if (rev.targetKind === 'page') return ['create', 'edit', 'archive', 'restore'].includes(rev.op);
  return false;
}

/** Later revisions of the same target (R41: "something changed since"). Reverts
 *  of this very revision are not counted. */
export function laterChanges(store: Store, rev: MemoryRevision): MemoryRevision[] {
  // Newest first (both drivers order by time, then insertion): everything
  // listed before `rev` was written after it.
  const all = store.listMemoryRevisions({ targetKind: rev.targetKind, targetIds: [rev.targetId], since: rev.at });
  const idx = all.findIndex((r) => r.id === rev.id);
  return (idx < 0 ? all : all.slice(0, idx)).filter((r) => r.reason !== `revert:${rev.id}`);
}

function revertOne(store: Store, rev: MemoryRevision, now: number): boolean {
  const b = rev.before ?? {};
  switch (rev.targetKind) {
    case 'fact': {
      if (rev.op === 'move') {
        store.setMemoryPageOf([rev.targetId], typeof b.pageId === 'string' ? b.pageId : undefined);
        return true;
      }
      const item = store.getMemoryById(rev.targetId);
      if (!item) return false;
      switch (rev.op) {
        case 'create':
          // Undo a learning: archive (restorable), not delete.
          return store.archiveMemory([item.id], now) > 0 || item.archivedAt !== undefined;
        case 'edit':
          if (typeof b.value !== 'string') return false;
          // R42: the value goes back through the ordinary edit path.
          return !!store.updateMemoryValue(item.id, b.value, now);
        case 'supersede':
          return store.revertSupersession(item.id, now);
        case 'archive':
          return store.restoreMemory(item.id, now);
        case 'restore':
          return store.archiveMemory([item.id], now) > 0;
        case 'anchor':
          return !!store.setMemoryTierState(item.id, {
            tier: (b.tier as MemoryItem['tier']) ?? 'long',
            tierSince: now,
            anchorOrigin: null,
          });
        case 'unanchor':
          return !!store.setMemoryTierState(item.id, {
            tier: 'anchored',
            tierSince: now,
            anchorOrigin: 'user',
            anchorBlocked: false,
          });
        default:
          return false;
      }
    }
    case 'brief': {
      const mode = b.brief;
      if (mode !== 'auto' && mode !== 'on' && mode !== 'off') return false;
      store.setMemoryBrief(rev.targetId, mode);
      return true;
    }
    case 'page': {
      const page = store.getMemoryPage(rev.targetId);
      if (!page) return false;
      if (rev.op === 'create') return !!store.setMemoryPageArchived(page.id, now);
      if (rev.op === 'archive') return !!store.setMemoryPageArchived(page.id, undefined);
      if (rev.op === 'restore') return !!store.setMemoryPageArchived(page.id, now);
      if (rev.op === 'edit') {
        const input: MemoryPageInput = {
          id: page.id,
          category: typeof b.category === 'string' ? b.category : page.category,
          slug: typeof b.slug === 'string' ? b.slug : page.slug,
          title: typeof b.title === 'string' ? b.title : page.title,
          aliases: Array.isArray(b.aliases) ? (b.aliases as string[]) : page.aliases,
          scope: page.scope,
          scopeKey: page.scopeKey,
          description: typeof b.description === 'string' ? b.description : '',
          userNote: typeof b.userNote === 'string' ? b.userNote : '',
          at: now,
        };
        store.putMemoryPage(input);
        return true;
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * Revert one revision — or, when it belongs to a group, the whole group (R41).
 * Refuses with `later-changes` when the target changed since, unless `force`.
 * The revert is recorded as new revisions by `actor: 'revert'`.
 */
export function revertMemoryRevision(
  store: Store,
  revisionId: string,
  opts: { force?: boolean; now?: number } = {},
): RevertResult {
  const rev = store.getMemoryRevision(revisionId);
  if (!rev) return { ok: false, reason: 'missing' };
  const group = rev.groupId ? store.listMemoryRevisions({ groupId: rev.groupId }) : [rev];
  if (!group.every(revisionRevertible)) return { ok: false, reason: 'unsupported' };
  if (!opts.force) {
    const inGroup = new Set(group.map((r) => r.id));
    const later = group.flatMap((r) => laterChanges(store, r)).filter((r) => !inGroup.has(r.id));
    if (later.length > 0) return { ok: false, reason: 'later-changes', detail: `${later.length}` };
  }
  const now = Math.trunc(opts.now ?? Date.now());
  const ctx = store.currentMemoryActor();
  let reverted = 0;
  try {
    store.runAsMemoryActor({ actor: 'revert', reason: `revert:${rev.id}`, ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) }, () => {
      // Newest first, so a group unwinds in reverse order of how it was made.
      for (const r of [...group].sort((a, b) => b.at - a.at)) {
        if (revertOne(store, r, now)) reverted += 1;
      }
    });
  } catch (e) {
    return { ok: false, reason: 'failed', detail: e instanceof Error ? e.message : String(e) };
  }
  return reverted > 0 ? { ok: true, reverted } : { ok: false, reason: 'gone' };
}

/** Revisions that concern one target kind, for display. */
export function revisionsFor(store: Store, kind: MemoryRevisionTarget, ids: readonly string[], limit = 100): MemoryRevision[] {
  return store.listMemoryRevisions({ targetKind: kind, targetIds: ids, limit });
}

/**
 * A view of `store` whose every call runs labelled `ctx` (memory-pages §8.1).
 * For ASYNC work — the memory jobs await a model between writes, so a single
 * synchronous `runAsMemoryActor` cannot span them; labelling each call can.
 */
export function labelMemoryWrites<S extends Pick<Store, 'runAsMemoryActor'>>(store: S, ctx: MemoryActorContext): S {
  if (typeof store.runAsMemoryActor !== 'function') return store;
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function' || prop === 'runAsMemoryActor' || prop === 'currentMemoryActor') {
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      }
      return (...args: unknown[]) => target.runAsMemoryActor(ctx, () => (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}

/** Which actor a memory job's writes carry. */
export function memoryJobActor(kind: string): MemoryActorContext {
  switch (kind) {
    case 'review':
      return { actor: 'review' };
    case 'tidy':
      return { actor: 'tidy' };
    case 'reflection':
      return { actor: 'reflection' };
    case 'archive':
      return { actor: 'retention' };
    case 'filing':
      return { actor: 'filing' };
    case 'journal':
      return { actor: 'journal' };
    default:
      return { actor: 'system', reason: kind };
  }
}
