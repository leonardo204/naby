// src/runtime/sync/merge.ts
//
// CONFLICTS (skill-hub-sync §5.4), as pure functions.
//
// TRANSCRIPTS are append-only, so two copies of one conversation either agree,
// or one extends the other, or they DIVERGED: both devices continued the same
// conversation offline. Nothing is merged inside a transcript. The copy the
// server already holds (uploaded first) stays the conversation; the other
// device's copy becomes a separate conversation, "continued on another device".
//
// SESSION FIELDS are merged three ways against what the two last agreed on: a
// field only one side changed takes that side; a field both changed takes the
// server's (first uploaded). Last-used time and the learning position only move
// forward, whichever side is ahead.

import type { SessionMeta } from './codec.js';
import type { SyncMessageRow } from './store.js';

/** How many leading rows the two transcripts share exactly. */
export function commonPrefix(a: readonly SyncMessageRow[], b: readonly SyncMessageRow[]): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i]!.seq === b[i]!.seq && a[i]!.role === b[i]!.role && a[i]!.payload === b[i]!.payload) i++;
  return i;
}

export type TranscriptRelation =
  | { kind: 'same' }
  | { kind: 'local-ahead'; common: number }
  | { kind: 'remote-ahead'; common: number }
  | { kind: 'diverged'; common: number };

export function relate(local: readonly SyncMessageRow[], remote: readonly SyncMessageRow[]): TranscriptRelation {
  const common = commonPrefix(local, remote);
  if (common === local.length && common === remote.length) return { kind: 'same' };
  if (common === remote.length) return { kind: 'local-ahead', common };
  if (common === local.length) return { kind: 'remote-ahead', common };
  return { kind: 'diverged', common };
}

const FIELDS: (keyof SessionMeta)[] = [
  'providerId',
  'title',
  'createdAt',
  'pinned',
  'pinnedAt',
  'noLearn',
  'fastGrowth',
  'handoff',
  'rollingSummary',
  'rollingSummaryUpto',
  'parentSessionId',
];

const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);

export function mergeMeta(base: SessionMeta | undefined, local: SessionMeta, remote: SessionMeta): SessionMeta {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS) {
    const l = local[f];
    const r = remote[f];
    const b = base?.[f];
    const v = base && same(r, b) && !same(l, b) ? l : r;
    if (v !== undefined) out[f] = v;
  }
  out.lastUsedAt = Math.max(local.lastUsedAt, remote.lastUsedAt);
  const lr = local.reflection;
  const rr = remote.reflection;
  if (lr || rr) {
    out.reflection = {
      lastSeq: Math.max(lr?.lastSeq ?? -1, rr?.lastSeq ?? -1),
      reflectedAt: Math.max(lr?.reflectedAt ?? 0, rr?.reflectedAt ?? 0),
    };
  }
  return out as SessionMeta;
}
