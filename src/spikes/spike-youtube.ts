// src/spikes/spike-youtube.ts
//
// READING A YOUTUBE VIDEO (src/runtime/youtube.ts) — offline, with a fake
// YouTube. The field report (2026-12-24): a talk went to a browser agent that
// watched it frame by frame for eight minutes because the web page's caption
// URL came back empty.
//
//   (a) a YouTube link in any common shape gives its id; anything else does not
//   (b) the transcript comes from the player API, as timed paragraphs, with the
//       description's chapters and the saved full copy
//   (c) a long transcript is read in parts: maxChars cuts at a paragraph and
//       says where to read on; from/to pick a window
//   (d) an empty caption file falls back to yt-dlp; both failing says so and
//       names the slower ways, without pretending
//   (e) frames go through the desktop host into naby's own directory; with no
//       host the tool says it needs the desktop app
//   (f) both tools are on every turn, read-only to the ledger and the plan-mode
//       floor; the transcript is outside content for memory; it stays loaded
//
// Run: npm run spike:youtube

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmpRoot = mkdtempSync(join(tmpdir(), 'naby-youtube-'));
process.env.NABY_HOME = tmpRoot;
delete process.env.NABY_DB_PATH;

const yt = await import('../runtime/youtube.js');
const { buildToolset, Outbox } = await import('../runtime/tools.js');
const { classifyToolConsequence } = await import('../runtime/checkin.js');
const { phase1HarnessFloor } = await import('../runtime/gate.js');
const { isExternalContentTool } = await import('../runtime/memory-gate.js');

type Check = { name: string; pass: boolean; evidence: string };
const checks: Check[] = [];
const check = (name: string, pass: boolean, evidence: string) => checks.push({ name, pass, evidence });

const ID = 'qMaY2YdrClU';
const PLAYER = {
  playabilityStatus: { status: 'OK' },
  videoDetails: {
    title: 'A talk about asking well',
    author: 'Example Channel',
    lengthSeconds: '538',
    shortDescription: 'Intro line\n\n00:00 Why personas backfire\n01:15 Give a goal\n03:22 Give tools\n\nmore text',
  },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=x&caps=asr', languageCode: 'en', kind: 'asr', name: { runs: [{ text: 'English (auto-generated)' }] } }],
    },
  },
};
const JSON3 = {
  events: [
    { tStartMs: 0, dDurationMs: 538000 },
    { tStartMs: 80, segs: [{ utf8: 'where' }, { utf8: ' you tell' }, { utf8: ' the model' }] },
    { tStartMs: 1750, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 12000, segs: [{ utf8: 'you are an excellent data scientist.' }] },
    { tStartMs: 41000, segs: [{ utf8: 'and the pace is picking up.' }] },
    { tStartMs: 75000, segs: [{ utf8: 'Altitude means the goal behind the task.' }] },
  ],
};

function fakeFetch(opts: { captions?: unknown; playerStatus?: number } = {}): typeof globalThis.fetch {
  return (async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/youtubei/v1/player')) {
      return new Response(JSON.stringify(PLAYER), { status: opts.playerStatus ?? 200 });
    }
    if (u.includes('timedtext') || u.includes('fake-ytdlp-sub')) {
      const body = opts.captions === undefined ? JSON.stringify(JSON3) : String(opts.captions);
      return new Response(body, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
}

async function main(): Promise<boolean> {
  // (a)
  const shapes = [
    `https://www.youtube.com/watch?v=${ID}&t=42s`,
    `https://youtu.be/${ID}?si=abc`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `youtube.com/watch?v=${ID}`,
    ID,
  ];
  const ids = shapes.map((s) => yt.parseYouTubeVideoId(s));
  const nots = ['https://example.com/watch?v=qMaY2YdrClU', 'https://www.youtube.com/@channel', 'hello'].map((s) => yt.parseYouTubeVideoId(s));
  check('(a) every common YouTube link shape gives the id, and nothing else does', ids.every((i) => i === ID) && nots.every((i) => i === undefined), `${ids.join(',')} | ${nots.join(',')}`);

  // (b)
  const mediaDir = () => join(tmpRoot, 'media', 'youtube');
  const noYtDlp = async () => undefined;
  const transcript = yt.makeYouTubeTranscript({ fetchImpl: fakeFetch(), ytDlp: noYtDlp, mediaDir });
  const ctx = { toolCall: { toolCallId: 't', toolName: yt.YOUTUBE_TRANSCRIPT_TOOL_NAME, input: {} }, signal: new AbortController().signal };
  const out = await transcript({ url: `https://youtu.be/${ID}` }, ctx);
  const savedPath = join(mediaDir(), ID, 'transcript.en.txt');
  check(
    '(b) the transcript arrives with title, length, chapters and timed paragraphs, and a saved full copy',
    !out.isError &&
      out.content.includes('# A talk about asking well') &&
      out.content.includes('length: 8:58') &&
      out.content.includes('- 1:15 Give a goal') &&
      out.content.includes('[0:00] where you tell the model you are an excellent data scientist.') &&
      out.content.includes('[0:41] and the pace is picking up.') &&
      out.content.includes('generated by speech recognition') &&
      existsSync(savedPath) &&
      readFileSync(savedPath, 'utf8').includes('Altitude means'),
    out.content.slice(0, 400).replace(/\n/g, ' ⏎ '),
  );

  // (c)
  const long = await transcript({ url: ID, maxChars: 90 }, ctx);
  const win = await transcript({ url: ID, from: '1:00', to: '2:00' }, ctx);
  check(
    '(c) maxChars cuts at a paragraph and says where to read on; from/to pick a window',
    long.content.includes('read on with from="') && !long.content.includes('Altitude') &&
      win.content.includes('Altitude means') && !win.content.includes('where you tell') && win.content.includes('(1:00–2:00)'),
    `${long.content.split('\n').slice(-2).join(' ⏎ ')} | ${win.content.split('## Transcript')[1]?.slice(0, 120)}`,
  );

  // (d)
  const ytDlpJson = JSON.stringify({
    title: 'A talk about asking well',
    channel: 'Example Channel',
    duration: 538,
    description: '',
    automatic_captions: { 'en-orig': [{ ext: 'json3', url: 'https://fake-ytdlp-sub/en' }], 'ko-en': [{ ext: 'json3', url: 'https://fake-ytdlp-sub/ko' }] },
  });
  let fbCalls = 0;
  const emptyThenSubs: typeof globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/youtubei/v1/player')) return new Response(JSON.stringify(PLAYER), { status: 200 });
    if (u.includes('timedtext')) return new Response('', { status: 200 });
    if (u.includes('fake-ytdlp-sub')) {
      fbCalls++;
      return new Response(JSON.stringify(JSON3), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof globalThis.fetch;
  const fb = await yt.makeYouTubeTranscript({ fetchImpl: emptyThenSubs, ytDlp: async () => ytDlpJson, mediaDir })({ url: ID }, ctx);
  const none = await yt.makeYouTubeTranscript({ fetchImpl: fakeFetch({ captions: '' }), ytDlp: noYtDlp, mediaDir })({ url: ID }, ctx);
  check(
    '(d) an empty caption file falls back to yt-dlp (spoken-language track, not a machine translation); both failing says so',
    !fb.isError && fb.content.includes('read with yt-dlp') && fb.content.includes('Altitude means') && fbCalls === 1 &&
      none.isError === true && none.content.includes('caption file came back empty') && none.content.includes('yt-dlp is not installed') &&
      none.content.includes(yt.YOUTUBE_FRAMES_TOOL_NAME) && none.content.includes('# A talk about asking well'),
    `${fb.content.split('\n').find((l) => l.includes('yt-dlp'))} | ${none.content.split('\n').slice(-2).join(' ⏎ ')}`,
  );

  // (e)
  const seen: Array<{ videoId: string; times: number[]; outDir: string }> = [];
  const host = {
    async captureYouTubeFrames(input: { videoId: string; times: number[]; outDir: string }) {
      seen.push(input);
      return {
        frames: input.times.filter((t) => t < 500).map((t) => ({ time: t, path: join(input.outDir, `${t}.jpg`), width: 1920, height: 1080 })),
        failed: input.times.filter((t) => t >= 500).map((t) => ({ time: t, error: 'past the end' })),
        duration: 538,
      };
    },
  };
  const frames = yt.makeYouTubeFrames({ fetchImpl: fakeFetch(), mediaDir, host: () => host });
  const f1 = await frames({ url: ID, times: ['0:42', '160', '1:15', '0:42', '9:00', 'soon'] }, ctx);
  const f2 = await frames({ url: ID, count: 4 }, ctx);
  const noHost = await yt.makeYouTubeFrames({ fetchImpl: fakeFetch(), mediaDir, host: () => undefined })({ url: ID, times: ['1:00'] }, ctx);
  check(
    '(e) frames: times parsed, de-duplicated and sorted, written under naby home; count spreads evenly; no host → needs the desktop app',
    JSON.stringify(seen[0]?.times) === JSON.stringify([42, 75, 160, 540]) &&
      seen[0]!.outDir === join(mediaDir(), ID, 'frames') &&
      f1.content.includes('0:42 →') && f1.content.includes('9:00: not captured') && f1.content.includes('1 time(s) could not be read') &&
      JSON.stringify(seen[1]?.times) === JSON.stringify(yt.evenlySpacedTimes(538, 4)) &&
      noHost.isError === true && noHost.content.includes('desktop app'),
    `${JSON.stringify(seen.map((s) => s.times))} | ${noHost.content.slice(0, 80)}`,
  );

  // (f)
  const set = buildToolset(new Outbox());
  const names = set.toolSchemas.map((s) => s.name);
  const floor = phase1HarnessFloor(names, { cause: 'plan-mode' });
  const call = (toolName: string) => ({ toolCallId: 'c', toolName, input: {} });
  const floorDecisions = await Promise.all(yt.YOUTUBE_TOOL_NAMES.map(async (n) => (await floor(call(n))).behavior));
  check(
    '(f) both tools on every turn, observations to the ledger, allowed in plan mode; transcript is outside content and always loaded',
    yt.YOUTUBE_TOOL_NAMES.every((n) => names.includes(n) && typeof set.executors[n] === 'function') &&
      yt.YOUTUBE_TOOL_NAMES.every((n) => classifyToolConsequence(n) === 'observation') &&
      floorDecisions.every((b) => b === 'allow') &&
      isExternalContentTool(yt.YOUTUBE_TRANSCRIPT_TOOL_NAME) &&
      yt.youtubeTranscriptSchema.alwaysLoad === true,
    `${names.filter((n) => n.includes('youtube')).join(',')}`,
  );

  // pure helpers
  check(
    '(g) helpers: timestamps both ways, chapters only for a real list, track choice prefers a person-made ko/en track',
    yt.parseTimestamp('1:02:03') === 3723 && yt.parseTimestamp('2:03') === 123 && yt.parseTimestamp('75') === 75 &&
      yt.formatTimestamp(3723) === '1:02:03' && yt.formatTimestamp(75) === '1:15' &&
      yt.chaptersFromDescription('see 3:10 for the demo').length === 0 &&
      yt.chaptersFromDescription('0:00 a\n1:00 b').length === 2 &&
      yt.pickTrack([
        { url: 'a', languageCode: 'en', name: 'en', auto: true },
        { url: 'b', languageCode: 'ko', name: 'ko', auto: false },
      ])?.url === 'b' &&
      yt.pickTrack([{ url: 'a', languageCode: 'en', name: 'en', auto: true }])?.url === 'a',
    'parseTimestamp / formatTimestamp / chaptersFromDescription / pickTrack',
  );

  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    console.log(`[${c.pass ? 'PASS' : 'FAIL'}] ${c.name}`);
    console.log(`        evidence: ${c.evidence}`);
  }
  console.log(`\nSPIKE-YOUTUBE: ${allPass ? 'ALL PASS' : 'FAILURES PRESENT'} (${checks.filter((c) => c.pass).length}/${checks.length})\n`);
  return allPass;
}

try {
  const ok = await main();
  process.exit(ok ? 0 : 1);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
