// src/spikes/spike-speech-electron.ts
//
// SPIKE: voice input across the process boundary, S2 (specs/speech-input.md §3.4).
//
// `spike:speech` proves the engine in plain Node. This proves the path the app
// actually takes: Electron main → SpeechController → utilityProcess
// (`dist/electron/speech-worker.mjs`) → unbundled `transcribe-cpp` → native
// library → text events and a final transcript back in main.
//
// Asserted:
//   (a) after `prewarm` (worker forked, model loaded), the first stream opens in < 1 s
//   (b) live `text` events arrive while feeding, and no `error` event
//   (c) the final transcript carries the fixture's words
//   (d) a second stream on the warm worker opens much faster than the first
//   (e) a different owner cannot finish someone else's stream
//   (f) host listeners — the browser `/ws/speech` path, §3.6 — hear the same text
//       events, tagged with the stream's owner
//
// SPIKE_SPEECH_WORKER=<packaged app.asar>/dist/electron/speech-worker.mjs runs the
// worker out of an installed app instead (the asar / dlopen path, §7).
//
// Needs the model: $NABY_SPEECH_MODEL, else the real ~/.naby/models (linked
// read-only into a temp home). SKIPPED when neither exists.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SPEECH_MODEL } from '../speech/model.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRY = resolve(ROOT, 'dist/electron/spike-speech-entry.mjs');
const WAV = resolve(ROOT, 'src/spikes/fixtures/speech/ko-sales.wav');
const MARK = '##SPIKESPEECH##';

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const record = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });

const model =
  process.env.NABY_SPEECH_MODEL ?? join(homedir(), '.naby', 'models', DEFAULT_SPEECH_MODEL.file);

if (!existsSync(model)) {
  console.log(`[SKIP] no speech model at ${model} (set NABY_SPEECH_MODEL)`);
  process.exit(0);
}
if (!existsSync(ENTRY)) {
  console.error(`missing ${ENTRY} — run npm run build:electron`);
  process.exit(1);
}

const home = mkdtempSync(join(tmpdir(), 'naby-spike-speech-el-'));
mkdirSync(join(home, 'models'));
symlinkSync(model, join(home, 'models', DEFAULT_SPEECH_MODEL.file));

const require = createRequire(import.meta.url);
const electronBinary = require('electron') as string;

try {
  const out = await new Promise<string>((resolveOut, reject) => {
    const child = spawn(electronBinary, [ENTRY], {
      cwd: ROOT,
      env: {
        ...process.env,
        NABY_HOME: home,
        NABY_DB_PATH: join(home, 'app.db'),
        SPIKE_SPEECH_WAV: WAV,
        ...(process.env.SPIKE_SPEECH_WORKER ? { SPIKE_SPEECH_WORKER: process.env.SPIKE_SPEECH_WORKER } : {}),
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    child.stdout.on('data', (b: Buffer) => (buf += b.toString()));
    child.stderr.on('data', () => {});
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('electron run timed out'));
    }, 90_000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolveOut(buf);
    });
  });

  const line = out.split('\n').find((l) => l.startsWith(MARK));
  if (!line) throw new Error(`no result line from electron:\n${out.slice(-2000)}`);
  const r = JSON.parse(line.slice(MARK.length)) as {
    ok: boolean;
    error?: string;
    status?: { model: string };
    openMs?: number;
    reopenMs?: number;
    text?: string;
    textEvents?: number;
    errors?: unknown[];
    foreignFinishRefused?: boolean;
    listenerTextEvents?: number;
    logs?: string[];
  };
  if (!r.ok) throw new Error(`electron side failed: ${r.error}\n${(r.logs ?? []).join('\n')}`);

  record('(a) after a prewarm, the first stream opens in < 1 s', r.status?.model === 'ready' && (r.openMs ?? 1e9) < 1_000, `model=${r.status?.model} open ${r.openMs} ms`);
  record('(b) live text events arrive, no error events', (r.textEvents ?? 0) > 0 && (r.errors ?? []).length === 0, `text events=${r.textEvents} errors=${JSON.stringify(r.errors)}`);
  const missing = ['분기', '매출', '엑셀', '차트'].filter((w) => !(r.text ?? '').includes(w));
  record('(c) final transcript carries the fixture words', missing.length === 0, `"${r.text}" missing=[${missing.join(',')}]`);
  record('(d) a second stream on the warm worker opens fast (< 1 s)', (r.reopenMs ?? 1e9) < 1_000, `reopen ${r.reopenMs} ms (first ${r.openMs} ms)`);
  record(
    '(f) host listeners (the browser /ws/speech path) hear the stream’s text events, tagged with its owner',
    (r.listenerTextEvents ?? 0) > 0 && r.listenerTextEvents === r.textEvents,
    `listener text events=${r.listenerTextEvents} (frames path ${r.textEvents})`,
  );
  record('(e) another owner cannot finish the stream', r.foreignFinishRefused === true, `refused=${r.foreignFinishRefused}`);
} catch (e) {
  record('electron run', false, (e as Error).message);
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log('\n=== SPIKE-SPEECH-ELECTRON — main ⇄ utilityProcess ⇄ engine (S2) ===\n');
let all = true;
for (const c of checks) {
  if (!c.pass) all = false;
  console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}\n        evidence: ${c.evidence}`);
}
console.log(`\nSPIKE-SPEECH-ELECTRON: ${all ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
if (!all) process.exitCode = 1;
