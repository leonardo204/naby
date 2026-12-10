// src/speech/engine.ts
//
// THE LOCAL SPEECH ENGINE — a thin, owned surface over `transcribe-cpp`
// (specs/speech-input.md §3).
//
// WHY A WRAPPER AND NOT THE PACKAGE DIRECTLY. Three things belong to naby, not to
// the binding, and each would otherwise be re-decided by every caller:
//
//   1. THE STREAM SETTINGS. `attContextRight: 3` (240 ms look-ahead) is a measured
//      choice — 0 dropped the last word in the 2026-12-10 spike, 1 is rejected by
//      the model, 6/13 add latency for no gain we saw. It lives here once.
//   2. THE FAILURE SHAPE. The binding is FFI over a native library. On a machine
//      where the platform package did not install (an unsupported arch, a
//      stripped installer, a missing VC++ runtime on Windows) the import itself
//      throws. Callers get one typed error that says which of those it was, not
//      a koffi stack.
//   3. THE LIFETIME. A transcribe-cpp Session hosts one active stream; we give each
//      stream its own session and dispose both together, so a caller cannot leak
//      a session by forgetting the second half of a two-step teardown.
//
// The package is imported LAZILY. This module sits in the runtime tree, and the
// runtime must load on machines where voice input is never turned on — an eager
// import would make a missing native library everybody's problem.
//
// NO UI, NO ELECTRON, NO STORE. PCM in, text out. Capture, resampling and IPC are
// the host's job (§3.4).

import type * as Transcribe from 'transcribe-cpp';

/** Sample rate the model takes. Mono float32 in [-1, 1]. */
export const SPEECH_SAMPLE_RATE = 16_000;

/**
 * Right attention context for the cache-aware streaming encoder, in 80 ms frames.
 * 3 → 240 ms look-ahead (see header, point 1).
 */
export const SPEECH_ATT_CONTEXT_RIGHT = 3;

/** Language hint passed when the model lists it; otherwise the model auto-detects. */
export const SPEECH_DEFAULT_LANGUAGE = 'ko';

export class SpeechEngineUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: 'native-missing' | 'model-load',
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SpeechEngineUnavailableError';
  }
}

export type SpeechText = {
  /** Append-only, stable. Render solid. */
  committed: string;
  /** Volatile suffix that may still change. Render faded. */
  tentative: string;
};

export type SpeechStreamOptions = {
  /** BCP-47-ish code; ignored (auto-detect) when the model does not list it. */
  language?: string;
  /** Custom terms in priority order. The spike saw little effect; kept for parity. */
  vocabulary?: readonly string[];
};

let binding: Promise<typeof Transcribe> | undefined;

/** Load `transcribe-cpp` once. Rejects with `SpeechEngineUnavailableError`. */
function loadBinding(): Promise<typeof Transcribe> {
  binding ??= import('transcribe-cpp').catch((e: unknown) => {
    binding = undefined; // let a later call retry (e.g. after a reinstall)
    throw new SpeechEngineUnavailableError(
      `speech engine native library could not be loaded: ${(e as Error).message}`,
      'native-missing',
      { cause: e },
    );
  });
  return binding;
}

export class SpeechStream {
  #session: Transcribe.Session;
  #stream: Transcribe.Stream;
  #closed = false;

  /** @internal — use `SpeechEngine.openStream`. */
  constructor(session: Transcribe.Session, stream: Transcribe.Stream) {
    this.#session = session;
    this.#stream = stream;
  }

  /**
   * Feed one chunk. The buffer is BORROWED by native code until the promise
   * resolves — do not reuse it for the next capture block before then.
   */
  async feed(pcm: Float32Array): Promise<SpeechText> {
    this.#assertOpen();
    await this.#stream.feed(pcm);
    return this.text;
  }

  /** Flush buffered audio and commit everything. Returns the final text. */
  async finalize(): Promise<string> {
    this.#assertOpen();
    await this.#stream.finalize();
    const { committed, tentative } = this.#stream.text;
    return (committed + tentative).trim();
  }

  get text(): SpeechText {
    const { committed, tentative } = this.#stream.text;
    return { committed, tentative };
  }

  /** End the stream and free its session. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#stream.reset();
    } finally {
      this.#session.dispose();
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('speech stream is closed');
  }
}

export class SpeechEngine {
  #model: Transcribe.TranscribeModel;
  #languages: ReadonlySet<string>;

  private constructor(model: Transcribe.TranscribeModel) {
    this.#model = model;
    this.#languages = new Set(model.capabilities?.languages ?? []);
  }

  /** Load a GGUF model. Rejects with `SpeechEngineUnavailableError`. */
  static async load(modelPath: string): Promise<SpeechEngine> {
    const t = await loadBinding();
    try {
      return new SpeechEngine(await t.TranscribeModel.load(modelPath));
    } catch (e) {
      throw new SpeechEngineUnavailableError(
        `speech model could not be loaded from ${modelPath}: ${(e as Error).message}`,
        'model-load',
        { cause: e },
      );
    }
  }

  /** Languages the loaded model lists, as it spells them (`ko-KR`, not `ko`). */
  get languages(): ReadonlySet<string> {
    return this.#languages;
  }

  /**
   * The model's own code for `language`, or undefined when it lists none.
   * Nemotron lists locales (`ko-KR`); callers say `ko`. An exact match wins, then
   * the first listed locale of that language.
   */
  resolveLanguage(language: string): string | undefined {
    if (this.#languages.has(language)) return language;
    const prefix = `${language.toLowerCase()}-`;
    for (const l of this.#languages) if (l.toLowerCase().startsWith(prefix)) return l;
    return undefined;
  }

  async openStream(opts: SpeechStreamOptions = {}): Promise<SpeechStream> {
    const language = this.resolveLanguage(opts.language ?? SPEECH_DEFAULT_LANGUAGE);
    const session = this.#model.createSession();
    try {
      const stream = await session.stream({
        commitPolicy: 'stable_prefix',
        ...(language ? { language } : {}),
        ...(opts.vocabulary?.length ? { vocabulary: opts.vocabulary } : {}),
        family: { kind: 'parakeet', attContextRight: SPEECH_ATT_CONTEXT_RIGHT },
      } as Transcribe.StreamOptions);
      return new SpeechStream(session, stream);
    } catch (e) {
      session.dispose();
      throw e;
    }
  }

  dispose(): void {
    this.#model.dispose();
  }
}
