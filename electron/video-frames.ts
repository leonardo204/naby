// electron/video-frames.ts
//
// STILLS FROM A YOUTUBE VIDEO, taken by the app itself (src/runtime/youtube.ts,
// `naby_youtube_frames`).
//
// The field report (2026-12-24): to see what was on screen, naby handed a video
// to Aside, whose browser agent played it and judged frame after frame — eight
// minutes for one talk. The pixels need no judgement to fetch, only to read, so
// the fetching moved here: a hidden window opens YouTube's embedded player,
// seeks to each moment through the player's own API, pauses, and draws the
// <video> element onto a canvas. About a second a frame, at the stream's own
// resolution (1080p where the video has it), with no controls or overlays in
// the picture — the canvas sees only the video.
//
// WHY THE CANVAS WORKS. The embedded player feeds its <video> from a blob URL on
// the youtube.com origin, and the script that draws it runs in that same page,
// so the canvas is not tainted. Opening the googlevideo.com stream directly
// (ffmpeg, yt-dlp) is refused with 403 without the player's token; the player
// mints its own.
//
// WHY A REFERRER. Without one the embed refuses to play (YouTube now requires
// the embedding site to identify itself).
//
// ISOLATION. Its own in-memory session (no cookies of the user's, nothing kept),
// audio muted, no navigation away from the embed, no new windows, and one
// capture at a time. The window is never shown and is destroyed after each call.

import { BrowserWindow, session } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const MAX_FRAMES = 20;
const LOAD_TIMEOUT_MS = 30_000;
const FRAME_TIMEOUT_MS = 20_000;
const PARTITION = 'naby-video-frames';
const REFERRER = 'https://naby.app/';

export interface CaptureInput {
  videoId: string;
  times: number[];
  outDir: string;
}

export interface CaptureResult {
  frames: Array<{ time: number; path: string; width: number; height: number }>;
  failed: Array<{ time: number; error: string }>;
  duration?: number;
}

/** "m-ss" / "h-mm-ss" for a file name. */
export function frameFileName(t: number): string {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  const tenths = Math.round((t - s) * 10);
  const base = h > 0 ? `${h}-${String(m).padStart(2, '0')}-${ss}` : `${m}-${ss}`;
  return `${base}${tenths ? `.${tenths}` : ''}.jpg`;
}

/** Runs IN the embed page: wait for the player, wait out an ad, report the
 *  length or an error. Returns JSON-able data only. */
const READY_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let v, mp;
  for (let i = 0; i < 150; i++) {
    v = document.querySelector('video');
    mp = document.querySelector('#movie_player');
    if (v && mp && typeof mp.seekTo === 'function') break;
    const err = document.querySelector('.ytp-error-content-wrap-reason, .ytp-error');
    if (err && err.textContent && err.textContent.trim()) return { error: err.textContent.trim().slice(0, 200) };
    await sleep(100);
  }
  if (!v || !mp || typeof mp.seekTo !== 'function') return { error: 'the player did not load' };
  for (let i = 0; i < 300 && mp.classList.contains('ad-showing'); i++) await sleep(200);
  if (mp.classList.contains('ad-showing')) return { error: 'an advertisement did not finish' };
  try { mp.setPlaybackQualityRange('hd1080'); } catch (e) {}
  const duration = typeof mp.getDuration === 'function' ? mp.getDuration() : v.duration;
  return { duration: Number(duration) || 0 };
})()`;

/** Runs IN the embed page: seek to t, let a frame arrive, pause, draw it. */
function captureScript(t: number): string {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const v = document.querySelector('video');
      const mp = document.querySelector('#movie_player');
      if (!v || !mp) return { error: 'the player went away' };
      mp.seekTo(${t}, true);
      mp.playVideo();
      for (let i = 0; i < 120; i++) {
        if (Math.abs(v.currentTime - ${t}) < 1.5 && v.readyState >= 3 && v.videoWidth > 0) break;
        await sleep(100);
      }
      await sleep(400);
      mp.pauseVideo();
      await sleep(200);
      if (!v.videoWidth) return { error: 'no picture at this moment' };
      const c = document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      return { at: v.currentTime, width: c.width, height: c.height, data: c.toDataURL('image/jpeg', 0.88) };
    } catch (e) {
      return { error: String(e && e.message || e) };
    }
  })()`;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function captureOnce(input: CaptureInput, log: (m: string) => void): Promise<CaptureResult> {
  const ses = session.fromPartition(PARTITION, { cache: false });
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: { session: ses, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.webContents.setAudioMuted(true);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const result: CaptureResult = { frames: [], failed: [] };
  try {
    const url = `https://www.youtube.com/embed/${input.videoId}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&iv_load_policy=3`;
    await withTimeout(win.loadURL(url, { httpReferrer: REFERRER }), LOAD_TIMEOUT_MS, 'loading the player');
    const ready = (await withTimeout(win.webContents.executeJavaScript(READY_SCRIPT), LOAD_TIMEOUT_MS + 30_000, 'starting the player')) as {
      error?: string;
      duration?: number;
    };
    if (ready.error) throw new Error(ready.error);
    if (ready.duration) result.duration = ready.duration;
    for (const t of input.times) {
      if (result.duration && t > result.duration) {
        result.failed.push({ time: t, error: `past the end of the video (${Math.floor(result.duration)}s)` });
        continue;
      }
      try {
        const r = (await withTimeout(win.webContents.executeJavaScript(captureScript(t)), FRAME_TIMEOUT_MS, 'the frame')) as {
          error?: string;
          width?: number;
          height?: number;
          data?: string;
        };
        if (r.error || !r.data) {
          result.failed.push({ time: t, error: r.error ?? 'no picture' });
          continue;
        }
        const path = join(input.outDir, frameFileName(t));
        writeFileSync(path, Buffer.from(r.data.slice(r.data.indexOf(',') + 1), 'base64'));
        result.frames.push({ time: t, path, width: r.width ?? 0, height: r.height ?? 0 });
      } catch (e) {
        result.failed.push({ time: t, error: e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
  log(`[video-frames] ${input.videoId}: ${result.frames.length} frame(s), ${result.failed.length} failed`);
  return result;
}

/** One capture at a time: two hidden players would only fight for bandwidth. */
let chain: Promise<unknown> = Promise.resolve();

/** Install the host the runtime's `naby_youtube_frames` looks for. */
export function installVideoFrameHost(log: (m: string) => void): void {
  (globalThis as { __nabyVideoFrameHost?: unknown }).__nabyVideoFrameHost = {
    captureYouTubeFrames(input: CaptureInput): Promise<CaptureResult> {
      if (!VIDEO_ID.test(input.videoId)) return Promise.reject(new Error('not a YouTube video id'));
      const times = input.times.filter((t) => Number.isFinite(t) && t >= 0).slice(0, MAX_FRAMES);
      if (times.length === 0) return Promise.reject(new Error('no moments to capture'));
      const run = chain.then(() => captureOnce({ ...input, times }, log));
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
