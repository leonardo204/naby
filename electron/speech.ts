// electron/speech.ts
//
// THE SPEECH CONTROLLER — main-process side of voice input
// (specs/speech-input.md §3.3, §3.4, §7).
//
// Main owns three things the renderer must not:
//
//   1. THE MODEL FILE. Status, the one download in flight, and its cancellation.
//      The renderer asks; it never names a path or a URL.
//   2. THE MICROPHONE PERMISSION. On macOS the TCC prompt can only be raised from
//      main (`systemPreferences.askForMediaAccess`). Without the
//      `com.apple.security.device.audio-input` entitlement the signed app gets no
//      prompt and no audio at all — see build/entitlements.mac.plist.
//   3. THE WORKER. `speech-worker.mjs` runs as a `utilityProcess`, forked on the
//      first recording and killed after `IDLE_KILL_MS` without one, so the ~400 MB
//      engine is not resident for a user who spoke once this morning.
//
// THE AUDIO DOES NOT STOP HERE. PCM arrives over IPC from the renderer, is relayed
// to the worker unchanged, and is never written anywhere. Text comes back the same
// way, to the webContents that opened the stream and no other.

import { systemPreferences, utilityProcess, type UtilityProcess, type WebFrameMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SPEECH_MODEL,
  SpeechModelDownloadError,
  deleteSpeechModel,
  downloadSpeechModel,
  speechModelPath,
  speechModelStatus,
  type SpeechModelStatus,
} from '../src/speech/model.js';
import type { SpeechHost } from '../src/speech/host.js';

/** Kill the worker after this long with no stream open. */
const IDLE_KILL_MS = 5 * 60_000;
/** Opening the first stream loads the model; a cold disk can take seconds. */
const OPEN_TIMEOUT_MS = 30_000;
/** `finalize` on a short utterance takes tens of ms; this only catches a hang. */
const FINISH_TIMEOUT_MS = 15_000;

export type MicPermission = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';

export type SpeechStatus = {
  model: SpeechModelStatus | 'downloading';
  /** Present while downloading. */
  download?: { received: number; total: number };
  /** Bytes the model takes on disk, for the "download 751 MB?" prompt. */
  modelBytes: number;
  mic: MicPermission;
};

export type SpeechEvent =
  | { kind: 'status'; status: SpeechStatus }
  | { kind: 'text'; id: string; committed: string; tentative: string }
  | { kind: 'error'; id: string; reason: string; message: string };

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type StreamRec = { owner: string; opened?: Pending; finished?: Pending };

/** A frame whose preload listens for speech events, and the webContents it is in. */
export type SpeechSubscriber = { owner: string; frame: WebFrameMain };

export type SpeechControllerDeps = {
  /**
   * Deliver an event to the subscribed frames of one webContents (by id), or of
   * every webContents when `owner` is undefined. Defaults to `sendToSubscribers`.
   */
  emit?: (event: SpeechEvent, owner?: string) => void;
  log?: (msg: string) => void;
  /** Overridable for tests; defaults to the built sibling of main.mjs. */
  workerPath?: string;
};

export class SpeechController implements SpeechHost {
  #deps: SpeechControllerDeps;
  #log: (msg: string) => void;
  #worker: UtilityProcess | undefined;
  #streams = new Map<string, StreamRec>();
  #idleTimer: NodeJS.Timeout | undefined;
  #download: { abort: AbortController; received: number } | undefined;
  #subscribers = new Map<string, SpeechSubscriber>();
  #emit: (event: SpeechEvent, owner?: string) => void;
  #listeners = new Set<(event: SpeechEvent, owner?: string) => void>();

  constructor(deps: SpeechControllerDeps) {
    this.#deps = deps;
    this.#log = deps.log ?? ((m) => console.log(m));
    const toFrames = deps.emit ?? ((event: SpeechEvent, owner?: string) => this.sendToSubscribers(event, owner));
    // Frames (desktop windows) AND host listeners (browser sockets, §3.6) hear
    // every event; each side filters by owner itself.
    this.#emit = (event, owner) => {
      toFrames(event, owner);
      for (const fn of this.#listeners) {
        try {
          fn(event, owner);
        } catch {
          // one listener's failure is not the others'
        }
      }
    };
  }

  /** Hear every event (the browser socket bridge, §3.6). Returns an unsubscriber. */
  addListener(fn: (event: SpeechEvent, owner?: string) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  // -- event delivery --------------------------------------------------------
  //
  // ONLY TO FRAMES THAT ASKED. The composer lives in a subframe, so the top-frame
  // `webContents.send` never reached it (the download sat at 0%); sending to every
  // frame instead reached frames that have no preload, and Electron logged an
  // "ipcNative missing" error for each — twelve a second while recording. A frame
  // subscribes when its preload's `speech.onEvent` is first called.

  subscribe(owner: string, frame: WebFrameMain): void {
    this.#subscribers.set(`${frame.processId}:${frame.routingId}`, { owner, frame });
  }

  sendToSubscribers(event: SpeechEvent, owner?: string): void {
    for (const [key, sub] of this.#subscribers) {
      if (owner !== undefined && sub.owner !== owner) continue;
      try {
        if ((sub.frame as { detached?: boolean }).detached) {
          this.#subscribers.delete(key);
          continue;
        }
        sub.frame.send('speech:event', event);
      } catch {
        // navigated away or gone: forget it; a live frame re-subscribes on mount
        this.#subscribers.delete(key);
      }
    }
  }

  // -- status & permission -------------------------------------------------

  micPermission(): MicPermission {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return 'unknown';
    try {
      return systemPreferences.getMediaAccessStatus('microphone') as MicPermission;
    } catch {
      return 'unknown';
    }
  }

  status(): SpeechStatus {
    const base = { modelBytes: DEFAULT_SPEECH_MODEL.size, mic: this.micPermission() };
    if (this.#download) {
      return { ...base, model: 'downloading', download: { received: this.#download.received, total: DEFAULT_SPEECH_MODEL.size } };
    }
    return { ...base, model: speechModelStatus() };
  }

  /**
   * Raise the OS prompt if it was never answered. macOS only: Windows has no
   * per-app prompt API (the privacy switch is in Settings), so there the status is
   * reported and getUserMedia's own failure tells the renderer the rest.
   */
  async ensureMicPermission(): Promise<MicPermission> {
    if (process.platform === 'darwin' && this.micPermission() === 'not-determined') {
      try {
        await systemPreferences.askForMediaAccess('microphone');
      } catch (e) {
        this.#log(`[speech] askForMediaAccess failed: ${(e as Error).message}`);
      }
    }
    return this.micPermission();
  }

  // -- model download --------------------------------------------------------

  /** Start the download if none is running. Progress and the end go out as `status` events. */
  startDownload(): void {
    if (this.#download || speechModelStatus() === 'ready') return;
    if (speechModelStatus() === 'corrupt') deleteSpeechModel();
    const abort = new AbortController();
    const dl = { abort, received: 0 };
    this.#download = dl;
    let lastEmit = 0;
    this.#emitStatus();
    downloadSpeechModel(DEFAULT_SPEECH_MODEL, {
      signal: abort.signal,
      onProgress: ({ received }) => {
        dl.received = received;
        const now = Date.now();
        if (now - lastEmit > 250) {
          lastEmit = now;
          this.#emitStatus();
        }
      },
    })
      .then(() => {
        this.#log('[speech] model downloaded and verified');
        // The FIRST load of a fresh install takes ~30 s (measured 25.9 s from a
        // packaged app, 2026-12-10; later loads open in milliseconds — compiled
        // GPU code is cached). Pay it now, in the background, rather than on the
        // user's first recording. The idle timer frees the worker afterwards.
        this.prewarm();
      })
      .catch((e: unknown) => {
        const reason = e instanceof SpeechModelDownloadError ? e.reason : 'io';
        if (reason !== 'aborted') this.#log(`[speech] model download failed (${reason}): ${(e as Error).message}`);
      })
      .finally(() => {
        if (this.#download === dl) this.#download = undefined;
        this.#emitStatus();
      });
  }

  cancelDownload(): void {
    this.#download?.abort.abort();
  }

  deleteModel(): void {
    this.cancelDownload();
    this.#killWorker('model deleted');
    deleteSpeechModel();
    this.#emitStatus();
  }

  // -- streams ---------------------------------------------------------------

  /**
   * Fork the worker and load the model ahead of the first recording, so pressing
   * the mic does not wait the ~4 s a cold start costs (S2 measurement). Called
   * when the pointer reaches the mic button. Arms the idle timer, so a hover that
   * never becomes a recording still gives the memory back.
   */
  prewarm(): void {
    if (speechModelStatus() !== 'ready') return;
    const fresh = !this.#worker;
    const worker = this.#ensureWorker();
    if (fresh) worker.postMessage({ t: 'warm', modelPath: speechModelPath() });
    if (this.#streams.size === 0) this.#armIdle();
  }

  /** Open a stream owned by `owner` (`wc:<webContents id>` or `ws:<socket id>`). Resolves with its id once the engine is ready. */
  async start(owner: string, opts: { language?: string; vocabulary?: string[] } = {}): Promise<string> {
    if (speechModelStatus() !== 'ready') throw new Error('speech model is not downloaded');
    const worker = this.#ensureWorker();
    const id = randomUUID();
    const rec: StreamRec = { owner };
    this.#streams.set(id, rec);
    this.#clearIdle();
    const opened = new Promise((resolve, reject) => {
      rec.opened = { resolve, reject, timer: setTimeout(() => reject(new Error('speech engine did not open in time')), OPEN_TIMEOUT_MS) };
    });
    worker.postMessage({ t: 'open', id, modelPath: speechModelPath(), language: opts.language, vocabulary: opts.vocabulary });
    try {
      await opened;
    } catch (e) {
      this.#drop(id);
      throw e;
    } finally {
      if (rec.opened) clearTimeout(rec.opened.timer);
      rec.opened = undefined;
    }
    return id;
  }

  /** Relay one PCM chunk. Unknown or foreign ids are dropped silently. */
  feed(owner: string, id: string, pcm: Float32Array): void {
    const rec = this.#streams.get(id);
    if (!rec || rec.owner !== owner || !this.#worker) return;
    this.#worker.postMessage({ t: 'feed', id, pcm });
  }

  /** Flush and close; resolves with the final text. */
  async finish(owner: string, id: string): Promise<string> {
    const rec = this.#streams.get(id);
    if (!rec || rec.owner !== owner || !this.#worker) throw new Error('no such speech stream');
    const done = new Promise((resolve, reject) => {
      rec.finished = { resolve, reject, timer: setTimeout(() => reject(new Error('speech engine did not finish in time')), FINISH_TIMEOUT_MS) };
    });
    this.#worker.postMessage({ t: 'finish', id });
    try {
      return (await done) as string;
    } finally {
      this.#drop(id);
    }
  }

  cancel(owner: string, id: string): void {
    const rec = this.#streams.get(id);
    if (!rec || rec.owner !== owner) return;
    this.#worker?.postMessage({ t: 'cancel', id });
    this.#drop(id);
  }

  /** A window went away: end everything it owned. */
  releaseOwner(owner: string): void {
    for (const [id, rec] of this.#streams) if (rec.owner === owner) this.cancel(owner, id);
    for (const [key, sub] of this.#subscribers) if (sub.owner === owner) this.#subscribers.delete(key);
  }

  dispose(): void {
    this.cancelDownload();
    this.#killWorker('shutting down');
    this.#clearIdle();
  }

  // -- internals -------------------------------------------------------------

  #emitStatus(): void {
    this.#emit({ kind: 'status', status: this.status() });
  }

  #ensureWorker(): UtilityProcess {
    if (this.#worker) return this.#worker;
    const path = this.#deps.workerPath ?? join(dirname(fileURLToPath(import.meta.url)), 'speech-worker.mjs');
    const worker = utilityProcess.fork(path, [], { serviceName: 'naby-speech', stdio: 'pipe' });
    worker.stdout?.on('data', (b: Buffer) => this.#log(`[speech-worker] ${b.toString().trimEnd()}`));
    worker.stderr?.on('data', (b: Buffer) => this.#log(`[speech-worker] ${b.toString().trimEnd()}`));
    worker.on('message', (msg: unknown) => this.#onWorkerMessage(msg as Record<string, unknown>));
    worker.on('exit', (code) => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      this.#log(`[speech] worker exited (${code})`);
      for (const id of [...this.#streams.keys()]) this.#failStream(id, 'worker-exit', `speech worker exited (${code})`);
    });
    this.#worker = worker;
    return worker;
  }

  #onWorkerMessage(msg: Record<string, unknown>): void {
    const id = String(msg.id ?? '');
    const rec = this.#streams.get(id);
    if (!rec) return;
    switch (msg.t) {
      case 'opened':
        rec.opened?.resolve(undefined);
        return;
      case 'text':
        this.#emit({ kind: 'text', id, committed: String(msg.committed ?? ''), tentative: String(msg.tentative ?? '') }, rec.owner);
        return;
      case 'final':
        if (rec.finished) {
          clearTimeout(rec.finished.timer);
          rec.finished.resolve(String(msg.text ?? ''));
        }
        return;
      case 'error':
        this.#failStream(id, String(msg.reason ?? 'stream'), String(msg.message ?? 'speech error'));
        return;
    }
  }

  #failStream(id: string, reason: string, message: string): void {
    const rec = this.#streams.get(id);
    if (!rec) return;
    const err = new Error(message);
    for (const p of [rec.opened, rec.finished]) {
      if (!p) continue;
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.#emit({ kind: 'error', id, reason, message }, rec.owner);
    this.#drop(id);
  }

  #drop(id: string): void {
    this.#streams.delete(id);
    if (this.#streams.size === 0) this.#armIdle();
  }

  #armIdle(): void {
    this.#clearIdle();
    if (!this.#worker) return;
    this.#idleTimer = setTimeout(() => this.#killWorker('idle'), IDLE_KILL_MS);
    this.#idleTimer.unref?.();
  }

  #clearIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #killWorker(why: string): void {
    const w = this.#worker;
    if (!w) return;
    this.#worker = undefined;
    this.#log(`[speech] stopping worker (${why})`);
    for (const id of [...this.#streams.keys()]) this.#failStream(id, 'worker-exit', `speech worker stopped (${why})`);
    w.kill();
  }
}
