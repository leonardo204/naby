// src/speech/model.ts
//
// THE SPEECH MODEL FILE — which one, where it lives, whether it is whole, and how
// it gets there (specs/speech-input.md §3.1, §3.3).
//
// WHY THE MODEL IS PINNED BY REVISION AND HASH. The file is ~750 MB of weights we
// did not train, fetched from a third-party Hugging Face repo at first use. A
// `main` URL would silently follow whatever the repo owner pushes next — a
// re-quantisation with different accuracy, or a broken upload — and every install
// would pick it up on its next download with nothing in our history to show it.
// The revision makes the download reproducible; the SHA-256 makes it verifiable.
// Changing either is a code change, reviewed like one.
//
// WHY THE SIZE CHECK IS SEPARATE FROM THE HASH CHECK. `speechModelStatus` runs
// whenever the UI asks "is voice input ready?", and hashing 750 MB on that path
// would cost seconds of disk I/O. The size check catches the realistic failure —
// an interrupted download — for free. The hash is verified once, while the bytes
// stream in, and a file only gets its final name after it passed.
//
// NO STORE, NO UI. Paths resolve through naby-home.ts, the one place that answers
// "where is this install's home".

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nabyHomeDir } from '../runtime/naby-home.js';

// ---------------------------------------------------------------------------
// The catalog — one entry, stated as data
// ---------------------------------------------------------------------------

export type SpeechModelSpec = {
  /** Stable id used in settings and logs. */
  id: string;
  /** Hugging Face repo that serves the GGUF. */
  repo: string;
  /** Commit the file is fetched at. Never `main` (see header). */
  revision: string;
  /** File name inside the repo, and on disk. */
  file: string;
  /** Exact byte size of the file at `revision`. */
  size: number;
  /** Hex SHA-256 of the file at `revision` (the repo's LFS oid). */
  sha256: string;
  /** Upstream model and its license, for the settings screen and notices. */
  upstream: string;
  license: string;
};

/**
 * NVIDIA Nemotron 3.5 ASR Streaming 0.6B, Q8_0, as converted for transcribe.cpp.
 *
 * Q8_0, NOT Q4_K_M: the 2026-12-10 spike measured Q8_0, and transcribe.cpp's own
 * table shows the K-quants losing accuracy step by step below it (FLEURS en WER
 * 7.88% at Q8_0 vs 8.49% at Q4_K_M). 250 MB less download is not worth a model
 * we have not measured in Korean.
 */
export const NEMOTRON_STREAMING_Q8: SpeechModelSpec = {
  id: 'nemotron-3.5-asr-streaming-0.6b-q8_0',
  repo: 'handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf',
  revision: '53ce288f69326b415aeef030cfcb02a08a8096dd',
  file: 'nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf',
  size: 751_094_240,
  sha256: 'b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c',
  upstream: 'nvidia/nemotron-3.5-asr-streaming-0.6b',
  license: 'OpenMDW-1.1',
};

/** The model voice input uses. One today; a table when there is a second. */
export const DEFAULT_SPEECH_MODEL = NEMOTRON_STREAMING_Q8;

export function speechModelUrl(spec: SpeechModelSpec): string {
  return `https://huggingface.co/${spec.repo}/resolve/${spec.revision}/${spec.file}`;
}

/** `<naby home>/models` — every downloaded model lives here. */
export function speechModelsDir(): string {
  return join(nabyHomeDir(), 'models');
}

export function speechModelPath(spec: SpeechModelSpec = DEFAULT_SPEECH_MODEL): string {
  return join(speechModelsDir(), spec.file);
}

// ---------------------------------------------------------------------------
// Status — cheap, no hashing
// ---------------------------------------------------------------------------

/**
 * `ready`     the file is there at the pinned size (it was hash-verified when it
 *             got its final name — see `downloadSpeechModel`)
 * `missing`   no file
 * `corrupt`   a file at the final path with the wrong size. Only reachable if
 *             something other than `downloadSpeechModel` wrote it; the caller
 *             should delete and re-download.
 */
export type SpeechModelStatus = 'ready' | 'missing' | 'corrupt';

export function speechModelStatus(
  spec: SpeechModelSpec = DEFAULT_SPEECH_MODEL,
  path: string = speechModelPath(spec),
): SpeechModelStatus {
  if (!existsSync(path)) return 'missing';
  try {
    return statSync(path).size === spec.size ? 'ready' : 'corrupt';
  } catch {
    return 'missing';
  }
}

// ---------------------------------------------------------------------------
// Download — stream, hash while streaming, rename only on a match
// ---------------------------------------------------------------------------

export type DownloadProgress = { received: number; total: number };

export type DownloadOptions = {
  /** Where the verified file ends up. Defaults to `speechModelPath(spec)`. */
  path?: string;
  onProgress?: (p: DownloadProgress) => void;
  signal?: AbortSignal;
  /** Injected in the spike; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Overrides the URL (the spike serves bytes from memory). */
  url?: string;
};

export class SpeechModelDownloadError extends Error {
  constructor(
    message: string,
    readonly reason: 'http' | 'size' | 'hash' | 'aborted' | 'io',
  ) {
    super(message);
    this.name = 'SpeechModelDownloadError';
  }
}

/**
 * Fetch the model to `<path>.part`, hashing every chunk as it is written, and
 * rename it to `<path>` only when both the byte count and the SHA-256 match the
 * spec. Any failure removes the `.part` file, so the final path either holds a
 * verified model or nothing — `speechModelStatus` can then trust a size match.
 *
 * Progress is reported against `spec.size`, not Content-Length: the pinned size
 * is the truth we verify against anyway, and a redirecting CDN may omit the
 * header.
 */
export async function downloadSpeechModel(
  spec: SpeechModelSpec = DEFAULT_SPEECH_MODEL,
  opts: DownloadOptions = {},
): Promise<string> {
  const path = opts.path ?? speechModelPath(spec);
  const part = `${path}.part`;
  const doFetch = opts.fetchImpl ?? fetch;
  mkdirSync(dirname(path), { recursive: true });
  rmSync(part, { force: true });

  const fail = (message: string, reason: SpeechModelDownloadError['reason']): never => {
    rmSync(part, { force: true });
    throw new SpeechModelDownloadError(message, reason);
  };

  let res: Response;
  try {
    res = await doFetch(opts.url ?? speechModelUrl(spec), { signal: opts.signal, redirect: 'follow' });
  } catch (e) {
    return fail(`model download failed to start: ${(e as Error).message}`, opts.signal?.aborted ? 'aborted' : 'http');
  }
  if (!res.ok || !res.body) return fail(`model download failed: HTTP ${res.status}`, 'http');

  const hash = createHash('sha256');
  const out = createWriteStream(part);
  // Settles when the file is closed, however that happens. It never rejects:
  // an early exit below destroys the stream, and a rejection nobody awaits
  // would take the process down as an unhandled rejection.
  let writeError: Error | undefined;
  out.on('error', (e) => {
    writeError ??= e;
  });
  const closed = new Promise<void>((resolve) => out.once('close', resolve));
  // Close the file BEFORE deleting it, so a pending open() cannot recreate it.
  const abandon = async (message: string, reason: SpeechModelDownloadError['reason']): Promise<never> => {
    out.destroy();
    await closed;
    return fail(message, reason);
  };

  let received = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
      if (received > spec.size) {
        return await abandon(`model download exceeded the expected ${spec.size} bytes`, 'size');
      }
      hash.update(chunk);
      // A write error closes the stream without a 'drain'; wait on either.
      if (!out.write(chunk)) await Promise.race([new Promise<void>((r) => out.once('drain', r)), closed]);
      if (writeError) throw writeError;
      opts.onProgress?.({ received, total: spec.size });
    }
    out.end();
    await closed;
    if (writeError) throw writeError;
  } catch (e) {
    if (e instanceof SpeechModelDownloadError) throw e;
    return await abandon(
      `model download interrupted: ${(e as Error).message}`,
      opts.signal?.aborted ? 'aborted' : 'io',
    );
  }

  if (received !== spec.size) return fail(`model download ended at ${received} of ${spec.size} bytes`, 'size');
  const digest = hash.digest('hex');
  if (digest !== spec.sha256) return fail(`model hash mismatch: got ${digest}`, 'hash');

  try {
    renameSync(part, path);
  } catch (e) {
    return fail(`could not move the verified model into place: ${(e as Error).message}`, 'io');
  }
  return path;
}

/** Remove the model (settings › 음성 › 지우기). Missing is not an error. */
export function deleteSpeechModel(spec: SpeechModelSpec = DEFAULT_SPEECH_MODEL): void {
  const path = speechModelPath(spec);
  rmSync(path, { force: true });
  rmSync(`${path}.part`, { force: true });
}
