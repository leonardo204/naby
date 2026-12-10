// electron/speech-worker.ts
//
// THE SPEECH WORKER — the `utilityProcess` that owns the native STT engine
// (specs/speech-input.md §3.4).
//
// WHY A SEPARATE PROCESS. The engine is FFI over a native library (ggml, Metal
// or Vulkan). A crash there — a driver fault, a bad model file that slips past
// the size check — kills the process it runs in. In main, that is the app. Here,
// it is this worker: main sees `exit`, fails the open stream, and the next
// recording forks a fresh one.
//
// PROTOCOL (main ⇄ worker, structured-clone messages over parentPort):
//
//   main → worker   { t: 'warm',   modelPath }                load the engine, no stream
//                   { t: 'open',   id, modelPath, language?, vocabulary? }
//                   { t: 'feed',   id, pcm: Float32Array }   16 kHz mono
//                   { t: 'finish', id }
//                   { t: 'cancel', id }
//   worker → main   { t: 'opened', id }
//                   { t: 'text',   id, committed, tentative }
//                   { t: 'final',  id, text }
//                   { t: 'error',  id, reason, message }
//
// ORDERING. Feeds arrive faster than a slow machine may process them, and the
// engine's stream is not re-entrant. Every operation on a stream is chained onto
// that stream's own promise, so feed N+1 never starts before feed N resolved and
// `finish` runs after the last feed. Different streams do not wait on each other
// (there is only ever one in practice).
//
// The engine stays loaded between recordings; main decides when the worker is
// idle long enough to kill (that is how the ~400 MB is given back).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SpeechEngine, SpeechEngineUnavailableError, type SpeechStream } from '../src/speech/engine.js';

/**
 * THE NATIVE LIBRARY MUST BE OPENED FROM OUTSIDE THE ASAR.
 *
 * `transcribe-cpp` finds its shared library with `require.resolve`, which in the
 * packaged app answers a path INSIDE `app.asar`. Node's own `require` of a
 * `.node` file is redirected to `app.asar.unpacked` by Electron, but koffi opens
 * `libtranscribe` with the OS `dlopen`, which cannot read an archive — the
 * installed app failed with `dlopen(…/app.asar/…/libtranscribe.dylib) errno=20`
 * while every dev run passed (2026-12-10, local packaged build). The files are
 * unpacked (electron-builder.yml `asarUnpack`); this points the loader at them
 * through its documented `TRANSCRIBE_LIBRARY` override. Outside a packaged app
 * the path has no `app.asar` segment and nothing changes.
 */
async function pinNativeLibraryOutsideAsar(): Promise<void> {
  if (process.env.TRANSCRIBE_LIBRARY) return;
  try {
    const { artifactDir } = await import('transcribe-cpp');
    const dir = artifactDir();
    const unpacked = dir.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
    if (unpacked === dir) return;
    const lib =
      process.platform === 'win32' ? 'transcribe.dll' : process.platform === 'darwin' ? 'libtranscribe.dylib' : 'libtranscribe.so';
    const path = join(unpacked, lib);
    if (existsSync(path)) process.env.TRANSCRIBE_LIBRARY = path;
  } catch {
    // The engine's own load reports a missing library, typed.
  }
}
const nativeReady = pinNativeLibraryOutsideAsar();

type ParentPort = {
  on(event: 'message', fn: (e: { data: unknown }) => void): void;
  postMessage(msg: unknown): void;
};

const port = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!port) throw new Error('speech-worker must run as an Electron utilityProcess');

type Inbound =
  | { t: 'warm'; modelPath: string }
  | { t: 'open'; id: string; modelPath: string; language?: string; vocabulary?: string[] }
  | { t: 'feed'; id: string; pcm: Float32Array }
  | { t: 'finish'; id: string }
  | { t: 'cancel'; id: string };

type Entry = { stream?: SpeechStream; chain: Promise<void>; dead: boolean };

let engine: SpeechEngine | undefined;
let enginePath: string | undefined;
let engineLoading: Promise<SpeechEngine> | undefined;
const streams = new Map<string, Entry>();

function post(msg: Record<string, unknown>): void {
  port!.postMessage(msg);
}

function reasonOf(e: unknown): string {
  return e instanceof SpeechEngineUnavailableError ? e.reason : 'stream';
}

async function engineFor(modelPath: string): Promise<SpeechEngine> {
  await nativeReady;
  if (engine && enginePath === modelPath) return engine;
  if (engineLoading && enginePath === modelPath) return engineLoading;
  engine?.dispose();
  engine = undefined;
  enginePath = modelPath;
  engineLoading = SpeechEngine.load(modelPath).then(
    (e) => {
      engine = e;
      engineLoading = undefined;
      return e;
    },
    (err: unknown) => {
      engineLoading = undefined;
      enginePath = undefined;
      throw err;
    },
  );
  return engineLoading;
}

/** Run `op` after everything already queued on stream `id`. Errors end the stream. */
function enqueue(id: string, op: (entry: Entry) => Promise<void>): void {
  const entry = streams.get(id);
  if (!entry || entry.dead) return;
  entry.chain = entry.chain.then(async () => {
    if (entry.dead) return;
    try {
      await op(entry);
    } catch (e) {
      entry.dead = true;
      entry.stream?.close();
      streams.delete(id);
      post({ t: 'error', id, reason: reasonOf(e), message: (e as Error).message });
    }
  });
}

port.on('message', ({ data }) => {
  const msg = data as Inbound;
  switch (msg.t) {
    case 'warm':
      // Best effort: a failure here resurfaces, typed, on the next `open`.
      engineFor(msg.modelPath).catch(() => {});
      return;
    case 'open': {
      streams.get(msg.id)?.stream?.close();
      streams.set(msg.id, { chain: Promise.resolve(), dead: false });
      enqueue(msg.id, async (entry) => {
        const e = await engineFor(msg.modelPath);
        entry.stream = await e.openStream({ language: msg.language, vocabulary: msg.vocabulary });
        post({ t: 'opened', id: msg.id });
      });
      return;
    }
    case 'feed':
      enqueue(msg.id, async (entry) => {
        if (!entry.stream) return;
        const { committed, tentative } = await entry.stream.feed(msg.pcm);
        post({ t: 'text', id: msg.id, committed, tentative });
      });
      return;
    case 'finish':
      enqueue(msg.id, async (entry) => {
        const text = entry.stream ? await entry.stream.finalize() : '';
        entry.stream?.close();
        entry.dead = true;
        streams.delete(msg.id);
        post({ t: 'final', id: msg.id, text });
      });
      return;
    case 'cancel': {
      const entry = streams.get(msg.id);
      if (!entry) return;
      entry.dead = true;
      streams.delete(msg.id);
      // Let an in-flight feed settle before freeing its session.
      void entry.chain.then(() => entry.stream?.close());
      return;
    }
  }
});
