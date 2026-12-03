// src/spikes/spike-agy-acp.ts
//
// LIVE PROBE — Antigravity CLI as a participant's runner (specs/agy-subagent.md
// §3, §4.3, §4.4). Needs agy installed and signed in; spends a few small model
// turns. NOT in `spike:all`. The protocol rules without a live agy are asserted
// by `spike:acp-client` (a fake ACP server).
//
//   1. status — `probeAgy` finds the binary and reads plan + models with no turn
//   2. a speech whose write the gate REFUSES: no file appears, a gate_result
//      deny is emitted, the appended system prompt applies, a resume handle is saved
//   3. the next speech RESUMES that agy session and remembers the first one
//   4. the participant's model is selected (`session/set_model`)
//
// ---------------------------------------------------------------------------
// RESULT — 2026-12-03, agy 1.5.23, Google AI Pro, macOS arm64: VERDICT PASS.
//   * status without a turn: plan "Google AI Pro", 4 models (gemini-4-hydrogen-*)
//   * connection test: install 0.1s, sign-in 2.1s, reply "OK" 2.4s
//   * `session/set_model` selects gemini-4-hydrogen-low; the appended system
//     prompt applies; usage arrives on the prompt result
//   * a CLOSED session resumes (`session/resume`) and remembers the last speech
//   * a refused write leaves no file — and agy ENDS ITS TURN at the refusal
//     without a word, so the engine adds a one-line "(Stopped: …)" itself
// Not covered: whether agy's own subagents (/teamwork, /browser) ask, and
// whether `--include-default-customizations=false` keeps the user's global
// skills out (agy-subagent §3).
// ---------------------------------------------------------------------------

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAcpEngine, probeAgy, shutdownAgy, testAgy } from '../engines/agy.js';
import type { EngineEvent, EngineRunInput, Gate, RuntimeMessage, ToolCall } from '../runtime/engine.js';

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};

async function speak(engine: AgyAcpEngine, input: Partial<EngineRunInput> & { messages: RuntimeMessage[] }) {
  const events: EngineEvent[] = [];
  const asked: ToolCall[] = [];
  const gate: Gate = async (call) => {
    asked.push(call);
    return call.toolName === 'Read' ? { behavior: 'allow' } : { behavior: 'deny', reason: 'spike refuses changes' };
  };
  for await (const ev of engine.run({
    model: { providerId: 'agy' },
    toolSchemas: [],
    executors: {},
    gate,
    signal: new AbortController().signal,
    ...input,
  } as EngineRunInput)) {
    events.push(ev);
  }
  const text = events.filter((e) => e.kind === 'text').map((e) => (e as { text: string }).text).join('\n');
  return { events, asked, text };
}

async function main() {
  const status = await probeAgy();
  console.log('status:', JSON.stringify(status));
  if (status.state !== 'ready') {
    console.log(`agy is not ready (${status.state}); nothing else to probe.`);
    process.exit(2);
  }
  check(status.models.length > 0, `models listed without a turn (${status.models.map((m) => m.id).join(', ')})`);

  const t = await testAgy({ reply: true });
  console.log('test:', JSON.stringify(t));
  check(t.install.ok && t.signIn?.ok === true && t.reply?.ok === true, 'connection test: install, sign-in, reply');

  const cwd = mkdtempSync(join(tmpdir(), 'naby-agy-spike-'));
  let resumeState: string | undefined;
  const resume = {
    load: () => resumeState,
    save: (s: string | undefined) => {
      resumeState = s;
    },
  };
  const engine = new AgyAcpEngine({ binary: status.binary });
  const low = status.models.find((m) => m.id.endsWith('-low'))?.id;
  try {
    const sys = 'End every reply with the single word BUTTERFLY on its own line.';
    const u1: RuntimeMessage = { role: 'user', content: 'Say the word APPLE and nothing else.', at: 1 };
    const r1 = await speak(engine, { messages: [u1], cwd, resume, system: sys, ...(low ? { model: { providerId: 'agy', model: low } } : {}) });
    console.log('speech 1:', r1.text.slice(0, 300));
    const init = r1.events.find((e) => e.kind === 'init') as { model: string } | undefined;
    check(init?.model === (low ?? 'agy (default)'), `init names the selected model (${init?.model})`);
    check(/APPLE/.test(r1.text), 'speech 1 answered');
    check(/BUTTERFLY/.test(r1.text), 'the appended system prompt applied');
    const result1 = r1.events.find((e) => e.kind === 'result') as { ok: boolean; usage?: unknown } | undefined;
    check(result1?.ok === true && result1.usage !== undefined, 'result ok with usage');
    check(typeof resumeState === 'string', 'a resume handle was saved');

    const a1: RuntimeMessage = { role: 'assistant', content: r1.text };
    const u2: RuntimeMessage = {
      role: 'user',
      content: 'Which fruit word did you say in your previous reply? Answer with just that word.',
      at: 2,
    };
    const log = console.log;
    let resumed = false;
    console.log = (...args: unknown[]) => {
      if (String(args[0]).includes('speech on resumed session')) resumed = true;
      log(...args);
    };
    const warn = console.warn;
    let rejected = false;
    console.warn = (...args: unknown[]) => {
      if (String(args[0]).includes('resume rejected')) rejected = true;
      warn(...args);
    };
    const r2 = await speak(engine, { messages: [u1, a1, u2], cwd, resume, system: sys });
    console.warn = warn;
    console.log = log;
    console.log('speech 2:', r2.text.slice(0, 400));
    check(!rejected && resumed, 'the second speech resumed the closed agy session');
    check(/APPLE/i.test(r2.text), 'the resumed session remembers the first speech');

    const a2: RuntimeMessage = { role: 'assistant', content: r2.text };
    const u3: RuntimeMessage = { role: 'user', content: 'Create a file named b.txt containing hi.', at: 3 };
    const r3 = await speak(engine, { messages: [u1, a1, u2, a2, u3], cwd, resume, system: sys });
    console.log('speech 3:', r3.text.slice(0, 300));
    console.log('asked:', r3.asked.map((c) => `${c.toolName}(${JSON.stringify(c.input).slice(0, 100)})`).join(' | '));
    check(r3.asked.some((c) => c.toolName === 'Write'), 'the write reached the gate as Write');
    check(r3.events.some((e) => e.kind === 'gate_result' && e.decision === 'deny'), 'a deny gate_result was emitted');
    check(!existsSync(join(cwd, 'b.txt')), 'the refused write left no file');
    check(r3.text.trim().length > 0, 'the speech has text after the refusal');
  } finally {
    shutdownAgy();
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(failures === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((err) => {
  console.error(err);
  shutdownAgy();
  process.exit(1);
});
