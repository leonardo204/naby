// electron/spike-speech-entry.ts
//
// Electron-side harness for `npm run spike:speech-electron`
// (src/spikes/spike-speech-electron.ts). Drives the REAL SpeechController in a
// real Electron main process: it forks the built `speech-worker.mjs` as a
// utilityProcess, which must resolve the unbundled `transcribe-cpp` and load
// its native library — the part no plain-Node spike can reach.
//
// Input: NABY_HOME (with models/<file> in place) and SPIKE_SPEECH_WAV (16 kHz
// mono PCM16). Output: one JSON line after MARK on stdout.

import { app } from 'electron';
import { readFileSync, writeSync } from 'node:fs';
import { SpeechController, type SpeechEvent } from './speech.js';

const MARK = '##SPIKESPEECH##';

function readPcm16(path: string): Float32Array {
  const b = readFileSync(path);
  let o = 12;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'data') {
      const out = new Float32Array(size / 2);
      for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(o + 8 + i * 2) / 32768;
      return out;
    }
    o += 8 + size + (size & 1);
  }
  throw new Error('no data chunk');
}

function report(result: Record<string, unknown>): void {
  writeSync(1, `${MARK}${JSON.stringify(result)}\n`);
}

app.whenReady().then(async () => {
  const events: SpeechEvent[] = [];
  const logs: string[] = [];
  // SPIKE_SPEECH_WORKER: fork a worker from a PACKAGED app.asar instead of the
  // dev build, to prove the native library loads from the installed layout.
  const speech = new SpeechController({
    emit: (e) => events.push(e),
    log: (m) => logs.push(m),
    ...(process.env.SPIKE_SPEECH_WORKER ? { workerPath: process.env.SPIKE_SPEECH_WORKER } : {}),
  });
  const owner = 'wc:1';
  // The browser path (§3.6) hears events through host listeners, not frames.
  const heard: { kind: string; owner?: string }[] = [];
  speech.addListener((e, o) => heard.push({ kind: e.kind, ...(o ? { owner: o } : {}) }));
  try {
    const status = speech.status();
    const pcm = readPcm16(process.env.SPIKE_SPEECH_WAV ?? '');
    // Prewarm, then give the model time to load, as a hover before a click would.
    speech.prewarm();
    await new Promise((r) => setTimeout(r, 6000));
    const t0 = Date.now();
    const id = await speech.start(owner, { language: 'ko' });
    const openMs = Date.now() - t0;

    // A foreign owner must not be able to feed or finish this stream.
    speech.feed('wc:2', id, new Float32Array(1280).fill(0.5));
    let foreignFinishRefused = false;
    try {
      await speech.finish('wc:2', id);
    } catch {
      foreignFinishRefused = true;
    }

    for (let i = 0; i < pcm.length; i += 1280) {
      speech.feed(owner, id, pcm.slice(i, i + 1280));
      await new Promise((r) => setTimeout(r, 5));
    }
    const text = await speech.finish(owner, id);

    // A second stream reuses the warm worker.
    const t1 = Date.now();
    const id2 = await speech.start(owner, { language: 'ko' });
    const reopenMs = Date.now() - t1;
    speech.cancel(owner, id2);

    report({
      ok: true,
      status,
      openMs,
      reopenMs,
      text,
      textEvents: events.filter((e) => e.kind === 'text').length,
      errors: events.filter((e) => e.kind === 'error'),
      foreignFinishRefused,
      listenerTextEvents: heard.filter((h) => h.kind === 'text' && h.owner === owner).length,
      logs,
    });
  } catch (e) {
    report({ ok: false, error: (e as Error).message, logs, events });
  } finally {
    speech.dispose();
    app.quit();
  }
});
