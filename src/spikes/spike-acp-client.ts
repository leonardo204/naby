// src/spikes/spike-acp-client.ts
//
// THE ACP RUNNER WITHOUT A LIVE AGENT (specs/agy-subagent.md §8). Drives
// `AgyAcpEngine` against a scripted ACP agent (fixtures/fake-acp-agent.mjs)
// and asserts what naby relies on:
//
//   * the gate decides every permission request: a refused write never runs,
//     an allowed one does, and a refusal that ends the turn still leaves a line
//   * a read the agent does without asking still shows as a tool call + result
//   * text chunks become ONE assistant block; usage and context size arrive
//   * the participant's system prompt is appended at session/new
//   * the model is selected; the next speech resumes the saved session and sends
//     only what is new; a session the agent no longer knows falls back to replay
//   * stop cancels the turn (`session/cancel`)
//   * agy tool calls map onto naby's vocabulary (`agyGateCall`)
//
// No credentials, no network. Part of the regression set.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcpEngine, agyGateCall, findAgyBinary, renderReplay, shutdownAgy } from '../engines/agy.js';
import { parseParticipantProfile, participantRunnerOf, toolTierOf } from '../runtime/participants.js';
import type { EngineEvent, EngineRunInput, Gate, RuntimeMessage, ToolCall } from '../runtime/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures += 1;
};

const work = mkdtempSync(join(tmpdir(), 'naby-acp-spike-'));
const LOG = join(work, 'agent.log');
writeFileSync(LOG, '');
process.env.FAKE_ACP_LOG = LOG;
const engine = new AgyAcpEngine({
  binary: process.execPath,
  spawnSpec: { command: process.execPath, args: [join(here, 'fixtures', 'fake-acp-agent.mjs')] },
});
const agentLog = () => readFileSync(LOG, 'utf8');

let resumeState: string | undefined;
const resume = {
  load: () => resumeState,
  save: (s: string | undefined) => {
    resumeState = s;
  },
};

async function speak(messages: RuntimeMessage[], gate: Gate, extra?: Partial<EngineRunInput>) {
  const events: EngineEvent[] = [];
  for await (const ev of engine.run({
    model: { providerId: 'agy', model: 'fake-low' },
    messages,
    toolSchemas: [],
    executors: {},
    gate,
    cwd: work,
    resume,
    system: 'SYS',
    signal: new AbortController().signal,
    ...extra,
  })) {
    events.push(ev);
  }
  const texts = events.filter((e): e is Extract<EngineEvent, { kind: 'text' }> => e.kind === 'text').map((e) => e.text);
  return { events, texts };
}

const allowAll: Gate = async () => ({ behavior: 'allow' });
const denyAll: Gate = async () => ({ behavior: 'deny', reason: 'no' });

async function main() {
  // ---- mapping (pure)
  const cwd = '/work/p';
  const m = (tc: object) => agyGateCall({ toolCallId: 'x', ...tc }, cwd) as ToolCall;
  check(m({ kind: 'read', locations: [{ path: '/etc/hosts' }] }).toolName === 'Read', 'read → Read');
  check(m({ kind: 'edit', locations: [{ path: '/work/p/a.ts' }] }).toolName === 'Write', 'edit in the workspace → Write');
  check(m({ kind: 'edit', locations: [{ path: '/private/work/p/a.ts' }] }).toolName === 'Write', '/private prefix is the same workspace');
  const outside = m({ kind: 'edit', locations: [{ path: '/etc/hosts' }] });
  check(toolTierOf(outside.toolName) === 'elevated', `edit outside the workspace is elevated (${outside.toolName})`);
  const bash = m({ kind: 'execute', rawInput: { CommandLine: 'rm -rf x' } });
  check(bash.toolName === 'Bash' && (bash.input as { command: string }).command === 'rm -rf x', 'execute → Bash with the command line');
  check(toolTierOf(m({ kind: 'other', name: 'mcp_srv_tool' }).toolName) === 'elevated', 'an MCP call is elevated');
  check(toolTierOf(m({ kind: 'delete', locations: [{ path: '/work/p/a' }] }).toolName) === 'elevated', 'delete is elevated');
  check(agyGateCall({ toolCallId: 'x', kind: 'switch_mode' }, cwd) === 'deny', 'switch_mode is refused');
  check(agyGateCall({ toolCallId: 'x', kind: 'think' }, cwd) === 'allow', 'think is not a tool use');
  check(findAgyBinary({ override: join(work, 'missing') }) === undefined, 'a set path that does not exist finds nothing');

  // ---- a new session gets the recent transcript only (pure)
  const long: RuntimeMessage[] = [];
  for (let k = 0; k < 50; k += 1) {
    long.push({ role: 'user', content: `old question ${k} ` + 'x'.repeat(2000) });
    long.push({ role: 'assistant', content: `old answer ${k} ` + 'y'.repeat(2000) });
  }
  long.push({ role: 'user', content: 'THE REQUEST' });
  const replay = renderReplay(long, 20_000);
  check(replay.length < 25_000, `replay is capped (${replay.length} chars)`);
  check(replay.includes('THE REQUEST') && replay.includes('old answer 49') && !replay.includes('old question 0 '), 'keeps the request and the newest rows, drops the oldest');
  check(/^\(\d+ earlier messages/.test(replay), 'says how much was left out');
  const short: RuntimeMessage[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }];
  check(!renderReplay(short).startsWith('('), 'a short transcript is sent whole, with no note');

  // ---- profile.runner (pure)
  const prof = { displayName: 'G', avatar: { kind: 'emoji', value: 'x' }, color: '#112233', mcpServers: [], skills: [] };
  check(parseParticipantProfile(prof).runner === undefined, 'no runner = naby');
  check(
    JSON.stringify(parseParticipantProfile({ ...prof, runner: { kind: 'agy', model: 'gemini-4-hydrogen-low' } }).runner) ===
      '{"kind":"agy","model":"gemini-4-hydrogen-low"}',
    'an agy runner with a model parses',
  );
  let threw = 0;
  for (const bad of [{ kind: 'codex' }, { kind: 'agy', model: 'a b' }, 'agy']) {
    try {
      parseParticipantProfile({ ...prof, runner: bad });
    } catch {
      threw += 1;
    }
  }
  check(threw === 3, 'an unknown runner or a malformed model is refused');
  check(participantRunnerOf({ runner: { kind: 'agy' } })?.kind === 'agy' && participantRunnerOf({}) === undefined, 'participantRunnerOf');

  // ---- speech 1: plain reply, system appended, model, usage, resume saved
  const u1: RuntimeMessage = { role: 'user', content: 'hello there', at: 1 };
  const r1 = await speak([u1], allowAll);
  check(r1.texts.length === 1 && r1.texts[0] === '[SYS] turn 1: hello there', `one block, system appended (${JSON.stringify(r1.texts)})`);
  const init = r1.events.find((e) => e.kind === 'init') as { providerId: string; model: string } | undefined;
  check(init?.providerId === 'agy' && init.model === 'fake-low', 'init: provider agy, the selected model');
  check(agentLog().includes('MODEL fake-low'), 'session/set_model sent');
  const res1 = r1.events.find((e) => e.kind === 'result') as Extract<EngineEvent, { kind: 'result' }> | undefined;
  check(res1?.ok === true && res1.usage?.inputTokens === 12 && res1.usage.cachedInputTokens === 2, 'usage: input includes cached');
  check(res1?.contextTokens === 123 && res1.contextWindow === 1000, 'context size from usage_update');
  check(typeof resumeState === 'string', 'resume handle saved');

  // ---- speech 2: resumes, sends only the new message
  const a1: RuntimeMessage = { role: 'assistant', content: r1.texts[0]! };
  const u2: RuntimeMessage = { role: 'user', content: 'second', at: 2 };
  const before = agentLog().split('\n').filter((l) => l === 'REQ session/new').length;
  const r2 = await speak([u1, a1, u2], allowAll);
  const after = agentLog().split('\n').filter((l) => l === 'REQ session/new').length;
  check(after === before && agentLog().includes('REQ session/resume'), 'speech 2 resumed (no new session)');
  check(r2.texts[0] === '[SYS] turn 2: second', `speech 2 continued the same session (${r2.texts[0]})`);
  const lastPrompt = agentLog().split('\n').filter((l) => l.startsWith('PROMPT ')).pop() ?? '';
  check(!lastPrompt.includes('hello there'), 'the resumed prompt does not replay history');

  // ---- a read the agent does without asking
  const r3 = await speak([{ role: 'user', content: 'please read a.txt', at: 3 }], denyAll);
  check(
    r3.events.some((e) => e.kind === 'tool_request' && e.toolName === 'Read') &&
      r3.events.some((e) => e.kind === 'tool_result' && e.toolName === 'Read' && !e.isError),
    'an unasked read shows as Read request + result',
  );
  check(r3.texts.join('') === 'it says CONTENT', 'chunks after a tool call form one block');

  // ---- the gate decides: refused write
  const asked: ToolCall[] = [];
  const r4 = await speak([{ role: 'user', content: 'write b.txt', at: 4 }], async (c) => {
    asked.push(c);
    return { behavior: 'deny', reason: 'refused by the spike' };
  });
  check(asked.length === 1 && asked[0]!.toolName === 'Write', 'the permission request reached the gate as Write');
  check(!agentLog().includes('WROTE'), 'a refused write did not run');
  check(r4.events.some((e) => e.kind === 'gate_result' && e.decision === 'deny'), 'deny gate_result emitted');
  check(r4.texts.length === 1 && /not allowed/.test(r4.texts[0]!), 'a turn that ended at a refusal still says why');

  // ---- allowed write
  const r5 = await speak([{ role: 'user', content: 'write b.txt again', at: 5 }], allowAll);
  check(agentLog().includes('WROTE') && r5.texts.join('') === 'done', 'an allowed write ran');

  // ---- a session the agent no longer knows → replay
  resumeState = JSON.parse(resumeState ?? '{}') ? JSON.stringify({ ...JSON.parse(resumeState!), sdkSessionId: 'fake-0000000000' }) : resumeState;
  const u6: RuntimeMessage = { role: 'user', content: 'after loss', at: 6 };
  const a5: RuntimeMessage = { role: 'assistant', content: 'done' };
  const r6 = await speak([{ role: 'user', content: 'write b.txt again', at: 5 }, a5, u6], allowAll);
  check(r6.texts[0] === '[SYS] turn 1: after loss', `an unknown session falls back to a new one (${r6.texts[0]})`);

  // ---- stop
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  const t0 = Date.now();
  const r7 = await speak([{ role: 'user', content: 'slow please', at: 7 }], allowAll, { signal: ac.signal });
  const res7 = r7.events.find((e) => e.kind === 'result') as { ok: boolean } | undefined;
  check(Date.now() - t0 < 2500 && res7?.ok === false && agentLog().includes('REQ session/cancel'), 'stop cancels the turn');

  shutdownAgy();
  rmSync(work, { recursive: true, force: true });
  console.log(failures === 0 ? '\nspike-acp-client: PASS' : `\nspike-acp-client: FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((err) => {
  console.error(err);
  shutdownAgy();
  process.exit(1);
});
