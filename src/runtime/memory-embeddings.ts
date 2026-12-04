// src/runtime/memory-embeddings.ts
//
// SEMANTIC SEARCH OVER MEMORY — the pure half (specs/memory-pages.md §9a).
//
// What gets embedded (facts, pages, journal entries), the text each is
// embedded from, a content hash so only changed rows are re-embedded (R58),
// cosine scoring, and the status a person sees (R58a). No model runtime and
// no filesystem here: the shell runs the model (onnxruntime-web, wasm) and
// downloads its files; this module decides WHAT and reports HOW IT WENT.
//
// THE MODEL (R57, measured 2026-12-04 on 539 real facts, query = the fact's
// English key, target = its mostly-Korean value): bekko-embedding-v1-a8m
// hit@1 57.4% / hit@5 82.4% at 27.7 ms per text, against multilingual-e5-small
// (int8) 50.9% / 79.6% at 71.8 ms. bekko is MIT, needs no prefixes, 384 dims.

import { fileableFact, liveFact } from './memory-pages.js';
import type { MemoryEmbedding, MemoryItem, Store } from './store/store.js';

export type EmbeddingModelFile = { name: string; url: string; sha256: string; bytes: number };

export type EmbeddingModel = {
  id: string;
  label: string;
  dims: number;
  /** Text before a query / a stored text (e5-style models). '' for bekko. */
  queryPrefix: string;
  passagePrefix: string;
  maxTokens: number;
  files: readonly EmbeddingModelFile[];
  license: string;
};

const BEKKO_REV = 'c721113d59a1d91b447450324f51c4b3332c924a';
const bekkoUrl = (path: string) => `https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m/resolve/${BEKKO_REV}/${path}`;

export const EMBEDDING_MODELS: readonly EmbeddingModel[] = [
  {
    id: `bekko-embedding-v1-a8m@${BEKKO_REV.slice(0, 7)}`,
    label: 'bekko-embedding-v1-a8m',
    dims: 384,
    queryPrefix: '',
    passagePrefix: '',
    maxTokens: 256,
    license: 'MIT',
    files: [
      { name: 'model.onnx', url: bekkoUrl('onnx/model.onnx'), sha256: '96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7', bytes: 130_099_079 },
      { name: 'tokenizer.json', url: bekkoUrl('tokenizer.json'), sha256: '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392', bytes: 34_363_442 },
      { name: 'tokenizer_config.json', url: bekkoUrl('tokenizer_config.json'), sha256: '2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4', bytes: 46_634 },
    ],
  },
];

export const DEFAULT_EMBEDDING_MODEL = EMBEDDING_MODELS[0]!;

export function embeddingModel(id?: string): EmbeddingModel {
  return EMBEDDING_MODELS.find((m) => m.id === id) ?? DEFAULT_EMBEDDING_MODEL;
}

/** Total download size of a model, bytes. */
export function modelBytes(m: EmbeddingModel): number {
  return m.files.reduce((n, f) => n + f.bytes, 0);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const MEMORY_EMBEDDINGS_ENABLED_KEY = 'memory.embeddings.enabled';
export const MEMORY_EMBEDDINGS_MODEL_KEY = 'memory.embeddings.model';

export function readEmbeddingsEnabled(store: Pick<Store, 'getSetting'>): boolean {
  try {
    return store.getSetting(MEMORY_EMBEDDINGS_ENABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// What gets embedded (R58)
// ---------------------------------------------------------------------------

export type EmbeddingTarget = { kind: MemoryEmbedding['targetKind']; id: string; text: string; hash: string };

/** A short, stable content hash (FNV-1a 64 as hex). Not a security hash: it
 *  only decides whether a row's text changed since it was embedded. */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 2246822519) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** The text a fact is embedded from: its value (the key adds nothing a person reads). */
export function factText(f: Pick<MemoryItem, 'value'>): string {
  return f.value.slice(0, 1200);
}

/** Everything that should have an embedding now, with its text and hash. */
export function embeddingTargets(store: Store): EmbeddingTarget[] {
  const out: EmbeddingTarget[] = [];
  const add = (kind: EmbeddingTarget['kind'], id: string, text: string) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t) out.push({ kind, id, text: t, hash: contentHash(t) });
  };
  for (const f of store.listTieredMemory()) {
    if (fileableFact(f) && liveFact(f)) add('fact', f.id, factText(f));
  }
  for (const p of store.listMemoryPages()) {
    add('page', p.id, [p.title, ...p.aliases, p.description ?? '', p.userNote ?? ''].join(' ').slice(0, 1200));
  }
  for (const e of store.listMemoryJournal({ limit: 2000 })) add('journal', e.id, `${e.title} ${e.body}`.slice(0, 1200));
  return out;
}

/** Targets whose stored embedding is missing or stale, and stored embeddings
 *  whose target is gone. */
export function embeddingWork(store: Store, modelId: string): { todo: EmbeddingTarget[]; gone: { kind: EmbeddingTarget['kind']; id: string }[]; total: number } {
  const targets = embeddingTargets(store);
  const stored = new Map(store.listMemoryEmbeddings({ modelId }).map((e) => [`${e.targetKind}\u0000${e.targetId}`, e]));
  const todo: EmbeddingTarget[] = [];
  const live = new Set<string>();
  for (const t of targets) {
    const k = `${t.kind}\u0000${t.id}`;
    live.add(k);
    if (stored.get(k)?.contentHash !== t.hash) todo.push(t);
  }
  const gone = [...stored.keys()].filter((k) => !live.has(k)).map((k) => {
    const [kind, id] = k.split('\u0000');
    return { kind: kind as EmbeddingTarget['kind'], id: id! };
  });
  return { todo, gone, total: targets.length };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** Dot product of two unit vectors = their cosine. */
export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i += 1) s += a[i]! * b[i]!;
  return s;
}

/** Normalize in place to unit length; returns false for a zero / non-finite vector. */
export function normalize(v: Float32Array): boolean {
  let s = 0;
  for (let i = 0; i < v.length; i += 1) s += v[i]! * v[i]!;
  if (!Number.isFinite(s) || s === 0) return false;
  const n = Math.sqrt(s);
  for (let i = 0; i < v.length; i += 1) v[i] = v[i]! / n;
  return true;
}

/** Score every stored embedding of the given kinds against a query vector. */
export function scoreEmbeddings(
  query: Float32Array,
  stored: readonly MemoryEmbedding[],
  kinds: ReadonlySet<MemoryEmbedding['targetKind']> = new Set(['fact', 'page']),
): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of stored) if (kinds.has(e.targetKind)) out.set(e.targetId, cosine(query, e.vector));
  return out;
}

/** Top-k of a score map, best first. */
export function topScores(scores: ReadonlyMap<string, number>, k: number): { id: string; score: number }[] {
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([id, score]) => ({ id, score }));
}

// ---------------------------------------------------------------------------
// Status (R58a)
// ---------------------------------------------------------------------------

export type EmbeddingState = 'off' | 'downloading' | 'indexing' | 'ready' | 'degraded' | 'error';

export type EmbeddingStatus = {
  state: EmbeddingState;
  model: string;
  /** Download size, bytes. */
  bytes: number;
  /** 0..1 while downloading. */
  progress?: number;
  /** Indexing progress. */
  indexed?: number;
  total?: number;
  /** When it last answered a search, and how long it took. */
  lastSearchAt?: number;
  lastSearchMs?: number;
  /** Texts embedded today. */
  today?: number;
  /** degraded: how many failed; error: why (one line). */
  failures?: number;
  error?: string;
  /** When it will try again after an error. */
  retryAt?: number;
  /** Bumped on every ready → error move, for the one-time toast. */
  errorSeq?: number;
};

/** The self-check rule (R58a): right size, finite, fast enough. */
export function selfCheckProblem(v: Float32Array | undefined, dims: number, ms: number, maxMs = 5000): string | undefined {
  if (!v) return 'no vector';
  if (v.length !== dims) return `wrong size (${v.length}, expected ${dims})`;
  for (let i = 0; i < v.length; i += 1) if (!Number.isFinite(v[i]!)) return 'not a number in the vector';
  if (ms > maxMs) return `too slow (${Math.round(ms)} ms)`;
  return undefined;
}

/** Back-off after consecutive errors: 1, 2, 4 … minutes, at most 30. */
export function embeddingRetryDelayMs(failures: number): number {
  return Math.min(30, 2 ** Math.max(0, failures - 1)) * 60_000;
}
