// src/spikes/spike-speech.ts
//
// SPIKE: local speech engine, S1 (specs/speech-input.md §3, §11 S1, §12).
//
// Asserted against the REAL modules:
//   MODEL FILE (§3.3)
//     (a) The catalog pins a revision (never `main`) and resolves under
//         <naby home>/models.
//     (b) Status: missing → corrupt (wrong size) → ready (pinned size), with no
//         hashing on that path.
//     (c) Download: a matching stream lands at the final path with no `.part`
//         left and progress reported; a hash mismatch, a short body, an
//         over-long body and an HTTP error each throw their own reason and
//         leave NOTHING at the final path.
//   ENGINE (§3.1, §3.2) — needs the real model, see below
//     (d) The model loads and lists its languages.
//     (e) Each fixture streams in 80 ms chunks: `committed` only ever grows by
//         appending, the first text appears within 1.5 s of audio, the stream
//         keeps up with real time, and the final text carries the fixture's
//         expected words.
//     (f) A closed stream refuses to feed, and close is idempotent.
//
// THE MODEL IS NOT DOWNLOADED BY DEFAULT. It is 750 MB. The engine section looks
// for it at $NABY_SPEECH_MODEL, then at the real ~/.naby/models (READ only — the
// spike's own home is a temp dir), and is reported SKIPPED when neither exists.
// Set NABY_SPEECH_DOWNLOAD=1 to fetch it into the temp home first (the full
// pinned download, hash-verified — the real network path of (c)).
//
// Fixtures are macOS TTS (voice "Yuna"), 16 kHz mono PCM16 — easier than a human
// in an office, so these numbers are a floor on difficulty, not a field result.

import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, truncateSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const TMP_DIR = mkdtempSync(join(tmpdir(), 'naby-spike-speech-'));
process.env.NABY_DB_PATH = join(TMP_DIR, 'app.db');
process.env.NABY_HOME = TMP_DIR;

const {
  DEFAULT_SPEECH_MODEL,
  SpeechModelDownloadError,
  downloadSpeechModel,
  speechModelPath,
  speechModelStatus,
  speechModelUrl,
  speechModelsDir,
} = await import('../speech/model.js');
const { SpeechEngine, SPEECH_SAMPLE_RATE } = await import('../speech/engine.js');
type SpeechModelSpec = import('../speech/model.js').SpeechModelSpec;

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const skipped: string[] = [];
function record(name: string, pass: boolean, evidence: string): void {
  checks.push({ name, pass, evidence });
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'speech');

// ---------------------------------------------------------------------------
// (a) catalog
// ---------------------------------------------------------------------------

function checkCatalog(): void {
  const url = speechModelUrl(DEFAULT_SPEECH_MODEL);
  record(
    '(a) catalog pins a 40-hex revision and resolves under <home>/models',
    /^[0-9a-f]{40}$/.test(DEFAULT_SPEECH_MODEL.revision) &&
      url.includes(`/resolve/${DEFAULT_SPEECH_MODEL.revision}/`) &&
      !url.includes('/resolve/main/') &&
      speechModelsDir() === join(TMP_DIR, 'models') &&
      speechModelPath() === join(TMP_DIR, 'models', DEFAULT_SPEECH_MODEL.file),
    `url=${url} path=${speechModelPath()}`,
  );
}

// ---------------------------------------------------------------------------
// (b) status
// ---------------------------------------------------------------------------

function checkStatus(): void {
  const spec: SpeechModelSpec = { ...DEFAULT_SPEECH_MODEL, file: 'status-probe.gguf', size: 4096 };
  const path = join(TMP_DIR, 'status-probe.gguf');
  const missing = speechModelStatus(spec, path);
  writeFileSync(path, Buffer.alloc(100));
  const corrupt = speechModelStatus(spec, path);
  truncateSync(path, spec.size);
  const ready = speechModelStatus(spec, path);
  record(
    '(b) status: missing → corrupt (wrong size) → ready (pinned size)',
    missing === 'missing' && corrupt === 'corrupt' && ready === 'ready',
    `${missing} → ${corrupt} → ${ready}`,
  );
}

// ---------------------------------------------------------------------------
// (c) download, against an in-memory fetch
// ---------------------------------------------------------------------------

function fakeFetch(body: Uint8Array | null, status = 200): typeof fetch {
  return (async () => {
    if (!body) return new Response(null, { status });
    // Serve in several chunks so progress and the streaming hash both run.
    const chunks = [body.subarray(0, 7), body.subarray(7, 300), body.subarray(300)];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) if (ch.byteLength) c.enqueue(ch);
        c.close();
      },
    });
    return new Response(stream, { status });
  }) as typeof fetch;
}

async function checkDownload(): Promise<void> {
  const bytes = new Uint8Array(1000).map((_, i) => (i * 31) % 251);
  const spec: SpeechModelSpec = {
    ...DEFAULT_SPEECH_MODEL,
    file: 'dl-probe.gguf',
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const path = join(TMP_DIR, 'dl', spec.file);
  const leftovers = () => [existsSync(path), existsSync(`${path}.part`)];

  // matching
  const progress: number[] = [];
  const got = await downloadSpeechModel(spec, {
    path,
    url: 'mem://ok',
    fetchImpl: fakeFetch(bytes),
    onProgress: (p) => progress.push(p.received),
  });
  const okFile = got === path && existsSync(path) && !existsSync(`${path}.part`);
  const okBytes = okFile && Buffer.compare(readFileSync(path), Buffer.from(bytes)) === 0;
  record(
    '(c1) matching download lands at the final path, no .part, progress to the full size',
    okFile && okBytes && progress.length === 3 && progress.at(-1) === spec.size,
    `progress=${progress.join(',')} status=${speechModelStatus(spec, path)}`,
  );
  rmSync(path, { force: true });

  // failures — each must leave nothing behind
  const cases: { name: string; reason: string; fetchImpl: typeof fetch }[] = [
    { name: 'hash mismatch', reason: 'hash', fetchImpl: fakeFetch(bytes.map((b) => b ^ 1)) },
    { name: 'short body', reason: 'size', fetchImpl: fakeFetch(bytes.subarray(0, 900)) },
    { name: 'over-long body', reason: 'size', fetchImpl: fakeFetch(new Uint8Array(1200)) },
    { name: 'HTTP 404', reason: 'http', fetchImpl: fakeFetch(null, 404) },
  ];
  for (const c of cases) {
    let reason = 'none';
    try {
      await downloadSpeechModel(spec, { path, url: 'mem://x', fetchImpl: c.fetchImpl });
    } catch (e) {
      reason = e instanceof SpeechModelDownloadError ? e.reason : `other: ${(e as Error).message}`;
    }
    const [finalLeft, partLeft] = leftovers();
    record(
      `(c2) ${c.name} → '${c.reason}', nothing at the final path or .part`,
      reason === c.reason && !finalLeft && !partLeft,
      `reason=${reason} final=${finalLeft} part=${partLeft}`,
    );
  }
}

// ---------------------------------------------------------------------------
// (d)–(f) engine
// ---------------------------------------------------------------------------

/** Parse a RIFF/WAVE file holding 16 kHz mono PCM16 or float32. */
function readWav(path: string): Float32Array {
  const b = readFileSync(path);
  let fmt = 0;
  let bits = 0;
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    const body = o + 8;
    if (id === 'fmt ') {
      fmt = b.readUInt16LE(body);
      const channels = b.readUInt16LE(body + 2);
      const rate = b.readUInt32LE(body + 4);
      bits = b.readUInt16LE(body + 14);
      if (channels !== 1 || rate !== SPEECH_SAMPLE_RATE) throw new Error(`${path}: need 16 kHz mono`);
    } else if (id === 'data') {
      if (fmt === 1 && bits === 16) {
        const out = new Float32Array(size / 2);
        for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(body + i * 2) / 32768;
        return out;
      }
      if (fmt === 3 && bits === 32) {
        return new Float32Array(b.buffer.slice(b.byteOffset + body, b.byteOffset + body + size));
      }
      throw new Error(`${path}: unsupported WAV format ${fmt}/${bits}`);
    }
    o = body + size + (size & 1);
  }
  throw new Error(`${path}: no data chunk`);
}

const FIXTURE_EXPECT: { file: string; words: string[] }[] = [
  { file: 'ko-meeting.wav', words: ['회의록', '정리'] },
  { file: 'ko-sales.wav', words: ['분기', '매출', '엑셀', '차트'] },
  // English terms come back transliterated (콘플루언스, 지라 …) — the correction
  // layer's job, not the engine's. Only the Korean words are asserted here.
  { file: 'ko-terms.wav', words: ['문서', '요약', '티켓'] },
];

async function findModel(): Promise<string | undefined> {
  const explicit = process.env.NABY_SPEECH_MODEL;
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const real = join(homedir(), '.naby', 'models', DEFAULT_SPEECH_MODEL.file);
  if (speechModelStatus(DEFAULT_SPEECH_MODEL, real) === 'ready') return real;
  if (process.env.NABY_SPEECH_DOWNLOAD === '1') {
    console.log(`downloading ${DEFAULT_SPEECH_MODEL.file} into the temp home …`);
    let last = 0;
    return downloadSpeechModel(DEFAULT_SPEECH_MODEL, {
      onProgress: ({ received, total }) => {
        const pct = Math.floor((received / total) * 10);
        if (pct > last) {
          last = pct;
          process.stdout.write(`${pct * 10}% `);
        }
      },
    }).finally(() => process.stdout.write('\n'));
  }
  return undefined;
}

async function checkEngine(): Promise<void> {
  const modelPath = await findModel();
  if (!modelPath) {
    skipped.push('(d)–(f) engine: no model (set NABY_SPEECH_MODEL or NABY_SPEECH_DOWNLOAD=1)');
    return;
  }

  const t0 = performance.now();
  const engine = await SpeechEngine.load(modelPath);
  const loadMs = performance.now() - t0;
  record(
    "(d) model loads, lists Korean, and 'ko' resolves to the model's locale",
    engine.resolveLanguage('ko') === 'ko-KR' && engine.resolveLanguage('xx') === undefined,
    `load ${loadMs.toFixed(0)} ms; ${engine.languages.size} languages; ko → ${engine.resolveLanguage('ko')}`,
  );

  try {
    const chunk = SPEECH_SAMPLE_RATE * 0.08;
    for (const fx of FIXTURE_EXPECT) {
      const pcm = readWav(join(FIXTURES, fx.file));
      const audioSec = pcm.length / SPEECH_SAMPLE_RATE;
      const stream = await engine.openStream();
      let prevCommitted = '';
      let appendOnly = true;
      let firstAt: number | undefined;
      let maxFeed = 0;
      const s0 = performance.now();
      for (let i = 0; i < pcm.length; i += chunk) {
        const f0 = performance.now();
        const { committed, tentative } = await stream.feed(pcm.subarray(i, i + chunk));
        maxFeed = Math.max(maxFeed, performance.now() - f0);
        if (!committed.startsWith(prevCommitted)) appendOnly = false;
        prevCommitted = committed;
        if (firstAt === undefined && (committed + tentative).trim()) {
          firstAt = Math.min(i + chunk, pcm.length) / SPEECH_SAMPLE_RATE;
        }
      }
      const text = await stream.finalize();
      const totalMs = performance.now() - s0;
      stream.close();
      const missing = fx.words.filter((w) => !text.includes(w));
      record(
        `(e) ${fx.file}: append-only, first text ≤ 1.5 s, faster than real time, expected words`,
        appendOnly &&
          firstAt !== undefined &&
          firstAt <= 1.5 &&
          totalMs < audioSec * 1000 &&
          missing.length === 0,
        `"${text}" | audio ${audioSec.toFixed(1)} s, first text @${firstAt?.toFixed(2)} s, ` +
          `total ${totalMs.toFixed(0)} ms, max feed ${maxFeed.toFixed(0)} ms, missing=[${missing.join(',')}]`,
      );
    }

    const s = await engine.openStream();
    s.close();
    let refused = false;
    try {
      await s.feed(new Float32Array(1280));
    } catch {
      refused = true;
    }
    let idempotent = true;
    try {
      s.close();
    } catch {
      idempotent = false;
    }
    record('(f) closed stream refuses to feed; close is idempotent', refused && idempotent, `refused=${refused} idempotent=${idempotent}`);
  } finally {
    engine.dispose();
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<boolean> {
  checkCatalog();
  checkStatus();
  await checkDownload();
  await checkEngine();

  console.log('\n=== SPIKE-SPEECH — local speech engine (S1, specs/speech-input.md) ===\n');
  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  for (const s of skipped) console.log(`[SKIP] ${s}`);
  console.log(
    `\nSPIKE-SPEECH: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length}` +
      `${skipped.length ? `, ${skipped.length} skipped` : ''})\n`,
  );
  return allPass;
}

try {
  if (!(await main())) process.exitCode = 1;
} catch (e) {
  console.error('SPIKE-SPEECH crashed:', e);
  process.exitCode = 1;
} finally {
  rmSync(TMP_DIR, { recursive: true, force: true });
}
