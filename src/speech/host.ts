// src/speech/host.ts
//
// THE SPEECH HOST SEAM (specs/speech-input.md §3.6, S5).
//
// Voice input from a BROWSER (the same PC's browser, or a phone over Tailscale)
// reaches the speech engine through the shell server's `/ws/speech`. The engine
// is owned by the Electron main process (`electron/speech.ts`), and the shell
// server runs in that same process — but neither can import the other: the shell
// must not import `electron`, and main cannot import the Next graph. So, exactly
// like the credential bridge (providers/resolve.ts), main installs an object on a
// well-known global and the shell reads it. Under plain `node server.mjs` nothing
// installs it, and `/ws/speech` answers "unavailable".
//
// OWNERS ARE STRINGS. A stream belongs to whoever opened it: a desktop window
// (`wc:<webContents id>`) or one browser WebSocket (`ws:<uuid>`). Every call that
// touches a stream names its owner, and the host refuses any other.

import type { SpeechModelStatus } from './model.js';

export type SpeechHostStatus = {
  model: SpeechModelStatus | 'downloading';
  download?: { received: number; total: number };
  modelBytes: number;
  /** OS microphone permission of THIS machine — meaningless to a remote browser. */
  mic: string;
};

export type SpeechHostEvent =
  | { kind: 'status'; status: SpeechHostStatus }
  | { kind: 'text'; id: string; committed: string; tentative: string }
  | { kind: 'error'; id: string; reason: string; message: string };

export interface SpeechHost {
  status(): SpeechHostStatus;
  startDownload(): void;
  cancelDownload(): void;
  deleteModel(): void;
  prewarm(): void;
  start(owner: string, opts?: { language?: string; vocabulary?: string[] }): Promise<string>;
  feed(owner: string, id: string, pcm: Float32Array): void;
  finish(owner: string, id: string): Promise<string>;
  cancel(owner: string, id: string): void;
  /** The owner went away (window closed, socket dropped): end its streams. */
  releaseOwner(owner: string): void;
  /**
   * Hear every event. `owner` is set for stream events (text, error) and absent
   * for broadcast ones (status). Returns an unsubscriber.
   */
  addListener(fn: (event: SpeechHostEvent, owner?: string) => void): () => void;
}

const HOST_KEY = '__nabySpeechHost';
type Host = { [HOST_KEY]?: SpeechHost };

export function installSpeechHost(host: SpeechHost): void {
  (globalThis as Host)[HOST_KEY] = host;
}

export function getSpeechHost(): SpeechHost | undefined {
  return (globalThis as Host)[HOST_KEY];
}

export function clearSpeechHost(): void {
  delete (globalThis as Host)[HOST_KEY];
}

/** 16-bit little-endian PCM (what the browser sends) → float32 in [-1, 1). */
export function int16ToFloat32(bytes: Uint8Array): Float32Array {
  const n = bytes.byteLength >> 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}
