// src/engines/agy.ts
//
// ANTIGRAVITY CLI (`agy`) AS A PARTICIPANT'S RUNNER — specs/agy-subagent.md.
//
// The user installs agy and signs in with their own Google account; naby only
// launches the UNMODIFIED binary as an ACP server (`agy acp`) and talks to it
// over stdio. naby never reads agy's credentials (they live in the OS keychain)
// and never uses agy for one-shot LLM calls — only whole agent turns of a
// participant the user designated (§1, §2: the Antigravity terms permit wrapping
// the unmodified harness via ACP and forbid a "raw model proxy").
//
// What lives here:
//   * finding the binary (a Finder-launched app does not have the shell's PATH)
//   * the connection status and the connection test the settings card shows
//   * the mapping from an agy tool call to the call naby's gate judges
//   * `AgyAcpEngine`, a runtime `Engine` that runs one participant speech
//
// THE GATE (§4.4). agy runs in its `default` mode, where it asks before every
// write, command, MCP call and out-of-workspace read (verified 2026-12-03 on
// 1.5.23 — a refused write left no file). Each ask is mapped onto naby's own
// tool vocabulary (`Read`, `Write`, `Bash`, …) and handed to the participant's
// gate, so the participant's permission level, the user's policy rules, plan
// mode and the approval card all apply unchanged. Reads inside the workspace are
// the one thing agy does without asking.

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AcpConnection,
  AcpError,
  allowOption,
  isAcpAuthError,
  rejectOption,
  type AcpPermissionAnswer,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  type AcpSpawnSpec,
  type AcpToolCall,
} from './acp-client.js';
import {
  parseSdkResumeState,
  planSdkResume,
  renderPrompt,
  renderResumePrompt,
  sdkResumeStateFor,
} from './claude-agent-sdk-engine.js';
import type { Engine, EngineEvent, EngineRunInput, RuntimeImage, ToolCall, Usage } from '../runtime/engine.js';
import { nabyHomeDir } from '../runtime/naby-home.js';

export const AGY_PROVIDER_ID = 'agy';

// ---------------------------------------------------------------------------
// Finding the binary
// ---------------------------------------------------------------------------

/** Where the official installers put agy (antigravity.google/docs/getting-started). */
export function agyDefaultPaths(platform: NodeJS.Platform = process.platform, home: string = homedir()): string[] {
  if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [join(local, 'agy', 'bin', 'agy.exe')];
  }
  return [join(home, '.local', 'bin', 'agy')];
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The agy executable: the path the user set, else the first `agy` on PATH, else
 * the installer's default location. Undefined when none exists.
 */
export function findAgyBinary(opts?: {
  override?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
  home?: string;
}): string | undefined {
  const platform = opts?.platform ?? process.platform;
  const override = opts?.override?.trim();
  if (override) return isFile(override) ? override : undefined;
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const dir of (opts?.pathEnv ?? process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = join(dir, n);
      if (isFile(p)) return p;
    }
  }
  return agyDefaultPaths(platform, opts?.home).find(isFile);
}

/** Where agy writes its ACP log when naby launched it. */
export function agyLogFile(): string {
  return join(nabyHomeDir(), 'logs', 'agy-acp.log');
}

/** The command line naby launches. Never `--dangerously-skip-permissions`. */
export function agyAcpArgs(): string[] {
  return ['acp', '--disable-telemetry', '--log-file', agyLogFile()];
}

/** A folder for a speech in a session with no project open — agy needs a cwd. */
export function agyScratchWorkspace(): string {
  const dir = join(nabyHomeDir(), 'agy-workspace');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function agySpawnSpec(binary: string): AcpSpawnSpec {
  try {
    mkdirSync(join(nabyHomeDir(), 'logs'), { recursive: true });
  } catch {
    /* the log is a convenience */
  }
  return { command: binary, args: agyAcpArgs() };
}

function startAgy(binary: string): AcpConnection {
  return AcpConnection.start(agySpawnSpec(binary));
}

const INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
};

// ---------------------------------------------------------------------------
// Status and the connection test (§4.1, §4.2)
// ---------------------------------------------------------------------------

export type AgyModel = { id: string; name: string };

export type AgyStatus =
  | { state: 'not-installed'; checkedAt: number }
  | { state: 'signed-out'; binary: string; version?: string; message: string; checkedAt: number }
  | {
      state: 'ready';
      binary: string;
      version?: string;
      tier?: string;
      models: AgyModel[];
      defaultModel?: string;
      checkedAt: number;
    }
  | { state: 'error'; binary?: string; version?: string; message: string; checkedAt: number };

export function agyVersion(binary: string, timeoutMs = 10_000): Promise<string | undefined> {
  return new Promise((resolveP) => {
    execFile(binary, ['--version'], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) return resolveP(undefined);
      const v = String(stdout).trim().split(/\s+/).pop();
      resolveP(v || undefined);
    });
  });
}

type NewSessionResult = {
  sessionId: string;
  models?: { availableModels?: { modelId: string; name?: string }[]; currentModelId?: string };
  _meta?: { antigravity?: { tier?: { name?: string } } };
};

function modelsOf(r: NewSessionResult): AgyModel[] {
  return (r.models?.availableModels ?? [])
    .filter((m) => typeof m?.modelId === 'string')
    .map((m) => ({ id: m.modelId, name: m.name || m.modelId }));
}

export type AgyStepResult = { ok: boolean; ms: number; detail?: string };

export type AgyTestResult = {
  install: AgyStepResult & { version?: string; binary?: string };
  signIn?: AgyStepResult & { tier?: string; models?: AgyModel[] };
  reply?: AgyStepResult & { text?: string; usage?: Usage };
};

/**
 * Open a session in a throwaway folder and close it. No model turn: the plan
 * and the model list come with `session/new` (verified 2026-12-03), so this
 * costs no quota. With `reply`, also send one tiny prompt (costs a little).
 */
async function withThrowawaySession<T>(
  binary: string,
  fn: (conn: AcpConnection, session: NewSessionResult, cwd: string) => Promise<T>,
): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), 'naby-agy-check-'));
  const conn = startAgy(binary);
  try {
    await conn.request('initialize', INIT_PARAMS, { timeoutMs: 20_000 });
    const session = await conn.request<NewSessionResult>('session/new', { cwd, mcpServers: [] }, { timeoutMs: 30_000 });
    try {
      return await fn(conn, session, cwd);
    } finally {
      await conn.request('session/close', { sessionId: session.sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
    }
  } finally {
    conn.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function describeError(err: unknown, conn?: AcpConnection): string {
  const base = err instanceof Error ? err.message : String(err);
  const tail = conn?.stderr.trim().split('\n').slice(-3).join(' ');
  return tail && !base.includes(tail) ? `${base} — ${tail}` : base;
}

/** The settings card's status. Cheap: `--version`, then a session that is opened and closed. */
export async function probeAgy(opts?: { override?: string }): Promise<AgyStatus> {
  const checkedAt = Date.now();
  const binary = findAgyBinary(opts);
  if (!binary) return { state: 'not-installed', checkedAt };
  const version = await agyVersion(binary);
  try {
    return await withThrowawaySession(binary, async (_conn, s) => {
      const models = modelsOf(s);
      const tier = s._meta?.antigravity?.tier?.name;
      return {
        state: 'ready' as const,
        binary,
        ...(version ? { version } : {}),
        ...(tier ? { tier } : {}),
        models,
        ...(s.models?.currentModelId ? { defaultModel: s.models.currentModelId } : {}),
        checkedAt,
      };
    });
  } catch (err) {
    const message = describeError(err);
    if (isAcpAuthError(err)) return { state: 'signed-out', binary, ...(version ? { version } : {}), message, checkedAt };
    return { state: 'error', binary, ...(version ? { version } : {}), message, checkedAt };
  }
}

/** The connection test's three steps (§4.2). `reply: false` stops before the model turn. */
export async function testAgy(opts?: { override?: string; reply?: boolean }): Promise<AgyTestResult> {
  let t = Date.now();
  const binary = findAgyBinary(opts);
  const version = binary ? await agyVersion(binary) : undefined;
  const install = {
    ok: Boolean(binary && version),
    ms: Date.now() - t,
    ...(binary ? { binary } : {}),
    ...(version ? { version } : {}),
    ...(binary && !version ? { detail: 'agy --version failed' } : {}),
  };
  if (!binary || !version) return { install };
  t = Date.now();
  const out: AgyTestResult = { install };
  try {
    await withThrowawaySession(binary, async (conn, s) => {
      const tier = s._meta?.antigravity?.tier?.name;
      out.signIn = { ok: true, ms: Date.now() - t, ...(tier ? { tier } : {}), models: modelsOf(s) };
      if (opts?.reply === false) return;
      t = Date.now();
      let text = '';
      const off = conn.onUpdate(s.sessionId, (u) => {
        if (u.sessionUpdate === 'agent_message_chunk') text += chunkText(u);
      });
      try {
        const r = await conn.request<PromptResult>(
          'session/prompt',
          { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'Reply with exactly: OK' }] },
          { timeoutMs: 120_000 },
        );
        const usage = usageOf(r);
        out.reply = { ok: text.trim().length > 0, ms: Date.now() - t, text: text.trim(), ...(usage ? { usage } : {}) };
      } finally {
        off();
      }
    });
  } catch (err) {
    const step = { ok: false, ms: Date.now() - t, detail: describeError(err) };
    if (!out.signIn) out.signIn = step;
    else out.reply = step;
  }
  return out;
}

// ---------------------------------------------------------------------------
// agy tool call → the call naby's gate judges (§4.4)
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function inputField(tc: AcpToolCall, ...keys: string[]): string | undefined {
  const raw = (tc.rawInput ?? tc.args) as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  for (const k of keys) {
    const v = str(raw[k]);
    if (v) return v;
  }
  return undefined;
}

function firstPath(tc: AcpToolCall): string | undefined {
  return tc.locations?.find((l) => typeof l?.path === 'string')?.path ?? inputField(tc, 'Path', 'path', 'AbsolutePath', 'file_path');
}

function inside(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** A path under /private/var… and /var… is the same file on macOS. */
function withinWorkspace(cwd: string | undefined, p: string | undefined): boolean {
  if (!cwd || !p) return false;
  const strip = (x: string) => x.replace(/^\/private(?=\/)/, '');
  return inside(strip(cwd), strip(p));
}

/**
 * The call naby's gate judges for one agy tool call, in naby's own vocabulary,
 * so the participant's permission level (`toolTierOf`) reads it correctly:
 *
 *   read / search / fetch  → Read / Grep / WebFetch          (level `read`)
 *   edit in the workspace  → Write                           (level `write`)
 *   edit outside it, delete, move → AgyChangeOutsideWorkspace / AgyDelete / AgyMove  (unknown → `elevated`)
 *   execute                → Bash                            (level `elevated`)
 *   anything else (MCP …)  → agy's own tool name              (unknown → `elevated`)
 *
 * `think` is not a tool use; `switch_mode` is refused outright — agy must not
 * move itself into `auto`, which runs commands without asking.
 */
export function agyGateCall(tc: AcpToolCall, cwd?: string): ToolCall | 'allow' | 'deny' {
  const kind = tc.kind ?? 'other';
  const id = tc.toolCallId;
  const agyTool = str(tc.name) ?? str(tc.title) ?? kind;
  const path = firstPath(tc);
  const base = { agyTool, ...(tc.title ? { title: tc.title } : {}) };
  switch (kind) {
    case 'think':
      return 'allow';
    case 'switch_mode':
      return 'deny';
    case 'read':
      return { toolCallId: id, toolName: 'Read', input: { ...base, file_path: path ?? '' } };
    case 'search':
      return { toolCallId: id, toolName: 'Grep', input: { ...base, pattern: inputField(tc, 'Query', 'query', 'Pattern', 'pattern') ?? tc.title ?? '' } };
    case 'fetch':
      return { toolCallId: id, toolName: 'WebFetch', input: { ...base, url: inputField(tc, 'Url', 'url', 'URL') ?? tc.title ?? '' } };
    case 'edit':
      return withinWorkspace(cwd, path)
        ? { toolCallId: id, toolName: 'Write', input: { ...base, file_path: path ?? '' } }
        : { toolCallId: id, toolName: 'AgyChangeOutsideWorkspace', input: { ...base, file_path: path ?? '' } };
    case 'delete':
      return { toolCallId: id, toolName: 'AgyDelete', input: { ...base, file_path: path ?? '' } };
    case 'move':
      return { toolCallId: id, toolName: 'AgyMove', input: { ...base, file_path: path ?? '' } };
    case 'execute':
      return {
        toolCallId: id,
        toolName: 'Bash',
        input: { ...base, command: inputField(tc, 'CommandLine', 'command', 'Command', 'cmd') ?? tc.title ?? '' },
      };
    default:
      return { toolCallId: id, toolName: agyTool, input: { ...base, ...(isObject(tc.rawInput) ? tc.rawInput : {}) } };
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// The shared agy process
// ---------------------------------------------------------------------------

const IDLE_MS = 10 * 60_000;

/**
 * ONE `agy acp` per naby server, carrying every participant speech as its own
 * ACP session. Started on first use, initialised once, closed after ten idle
 * minutes, restarted after a crash.
 */
class AgyProcess {
  private conn: AcpConnection | undefined;
  private key: string | undefined;
  private ready: Promise<AcpConnection> | undefined;
  private active = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  async acquire(spec: AcpSpawnSpec): Promise<{ conn: AcpConnection; release: () => void }> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const key = JSON.stringify([spec.command, spec.args]);
    if (!this.conn || this.conn.isClosed || this.key !== key) {
      if (this.conn && !this.conn.isClosed) this.conn.close();
      const conn = AcpConnection.start(spec);
      this.conn = conn;
      this.key = key;
      this.ready = conn.request('initialize', INIT_PARAMS, { timeoutMs: 30_000 }).then(() => conn);
      void conn.exited.then((exit) => {
        if (this.conn === conn) {
          this.conn = undefined;
          this.ready = undefined;
        }
        if (exit.code !== 0 && exit.code !== null) {
          console.warn(`[agy] acp exited with code ${exit.code}: ${exit.stderrTail.slice(-300)}`);
        }
      });
    }
    const conn = await this.ready!;
    this.active += 1;
    let released = false;
    return {
      conn,
      release: () => {
        if (released) return;
        released = true;
        this.active -= 1;
        if (this.active === 0) {
          this.idleTimer = setTimeout(() => {
            if (this.active === 0) this.conn?.close();
          }, IDLE_MS);
          this.idleTimer.unref?.();
        }
      },
    };
  }

  shutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.conn?.close();
    this.conn = undefined;
    this.ready = undefined;
  }
}

const shared = new AgyProcess();

/** Stop the shared agy process (server shutdown). */
export function shutdownAgy(): void {
  shared.shutdown();
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

type PromptResult = {
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; totalTokens?: number };
};

function chunkText(u: AcpSessionUpdate): string {
  const c = u.content as { type?: string; text?: string } | undefined;
  return c?.type === 'text' && typeof c.text === 'string' ? c.text : '';
}

function usageOf(r: PromptResult | undefined): Usage | undefined {
  const u = r?.usage;
  if (!u) return undefined;
  const cached = u.cachedReadTokens ?? 0;
  return {
    ...(typeof u.inputTokens === 'number' ? { inputTokens: u.inputTokens + cached } : {}),
    ...(typeof u.outputTokens === 'number' ? { outputTokens: u.outputTokens } : {}),
    ...(cached ? { cachedInputTokens: cached } : {}),
  };
}

function toolOutputText(tc: AcpToolCall): string {
  const parts: string[] = [];
  for (const c of tc.content ?? []) {
    const inner = (c as { content?: { type?: string; text?: string } })?.content;
    if (inner?.type === 'text' && inner.text) parts.push(inner.text);
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof tc.rawOutput === 'string') return tc.rawOutput;
  return tc.rawOutput === undefined ? '' : JSON.stringify(tc.rawOutput);
}

/** A small async queue the ACP callbacks push into and `run` drains. */
class EventQueue {
  private items: EngineEvent[] = [];
  private waiter: (() => void) | undefined;
  private done = false;
  push(ev: EngineEvent): void {
    this.items.push(ev);
    this.wake();
  }
  end(): void {
    this.done = true;
    this.wake();
  }
  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }
  async *drain(): AsyncGenerator<EngineEvent> {
    for (;;) {
      while (this.items.length > 0) yield this.items.shift()!;
      if (this.done) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }
}

/** The resume handle's account field — so the Claude engine never resumes an agy session. */
const RESUME_ACCOUNT = 'agy';

export type AgyEngineOptions = {
  /** The agy executable (already found). */
  binary: string;
  /** Replaces the command line — the spike's scripted ACP agent. */
  spawnSpec?: AcpSpawnSpec;
};

/**
 * One participant speech on agy. The participant's system prompt is APPENDED to
 * agy's own (`_meta.antigravity.systemPrompt.append`); the transcript reaches it
 * as the same text the Claude engine renders, or — when the seat's saved agy
 * session still continues this transcript — only what was said since.
 * `toolSchemas`/`executors` are not used: agy brings its own tools (naby's
 * runtime tools over MCP are the spec's second phase).
 */
export class AgyAcpEngine implements Engine {
  constructor(private readonly opts: AgyEngineOptions) {}

  async *run(input: EngineRunInput): AsyncIterable<EngineEvent> {
    const queue = new EventQueue();
    const task = this.drive(input, queue).catch((err) => {
      queue.push({ kind: 'error', message: `agy: ${describeError(err)}`, code: isAcpAuthError(err) ? 'agy_signed_out' : 'agy_error' });
      queue.push({ kind: 'result', ok: false });
    });
    void task.finally(() => queue.end());
    yield* queue.drain();
    await task;
  }

  private async drive(input: EngineRunInput, queue: EventQueue): Promise<void> {
    const cwd = input.cwd || agyScratchWorkspace();
    const { conn, release } = await shared.acquire(this.opts.spawnSpec ?? agySpawnSpec(this.opts.binary));
    try {
      const meta = input.system ? { antigravity: { systemPrompt: { append: input.system } } } : undefined;
      const saved = parseSdkResumeState(input.resume?.load());
      const planned = planSdkResume(input.messages, saved, { cwd, accountId: RESUME_ACCOUNT });
      let sessionId: string | undefined;
      let resumedFrom: number | undefined;
      let agentDefaultModel: string | undefined;
      if (planned && saved) {
        try {
          await conn.request('session/resume', { sessionId: planned, cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) }, { timeoutMs: 30_000 });
          sessionId = planned;
          resumedFrom = saved.coveredLen;
        } catch (err) {
          console.warn(`[agy] resume rejected (${describeError(err)}); replaying the transcript`);
          input.resume?.save(undefined);
        }
      }
      if (!sessionId) {
        const s = await conn.request<NewSessionResult>(
          'session/new',
          { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) },
          { timeoutMs: 30_000 },
        );
        sessionId = s.sessionId;
        agentDefaultModel = s.models?.currentModelId;
      }
      const sid = sessionId;
      console.log(`[agy] speech on ${resumedFrom !== undefined ? 'resumed' : 'new'} session ${sid}`);
      const model = input.model.model;
      if (model) {
        await conn.request('session/set_model', { sessionId: sid, modelId: model }, { timeoutMs: 15_000 }).catch((err) => {
          console.warn(`[agy] could not select model ${model}: ${describeError(err)}`);
        });
      }
      // The model that answers: the participant's pick, else the default agy
      // reported for a new session — so the usage row names a real model.
      queue.push({ kind: 'init', providerId: AGY_PROVIDER_ID, model: model ?? agentDefaultModel ?? 'agy (default)' });

      // ---- streaming state
      let text = '';
      let thought = '';
      let spoke = false;
      let lastRefused: string | undefined;
      const flush = () => {
        if (thought.trim()) queue.push({ kind: 'thinking', text: thought });
        thought = '';
        if (text.trim()) {
          queue.push({ kind: 'text', role: 'assistant', text });
          spoke = true;
        }
        text = '';
      };
      const announced = new Map<string, ToolCall>();
      const finished = new Set<string>();
      let contextTokens: number | undefined;
      let contextWindow: number | undefined;
      const announce = (tc: AcpToolCall): ToolCall => {
        const known = announced.get(tc.toolCallId);
        if (known) return known;
        flush();
        const mapped = agyGateCall(tc, cwd);
        const call: ToolCall =
          typeof mapped === 'string'
            ? { toolCallId: tc.toolCallId, toolName: str(tc.name) ?? tc.kind ?? 'agy', input: tc.rawInput ?? {} }
            : mapped;
        announced.set(tc.toolCallId, call);
        queue.push({ kind: 'tool_request', toolCallId: call.toolCallId, toolName: call.toolName, input: call.input });
        return call;
      };
      const offUpdate = conn.onUpdate(sid, (u) => {
        switch (u.sessionUpdate) {
          case 'agent_message_chunk':
            if (thought) {
              queue.push({ kind: 'thinking', text: thought });
              thought = '';
            }
            text += chunkText(u);
            break;
          case 'agent_thought_chunk':
            thought += chunkText(u);
            break;
          case 'tool_call':
          case 'tool_call_update': {
            const tc = u as unknown as AcpToolCall;
            if (!tc.toolCallId) break;
            const call = announce(tc);
            if ((tc.status === 'completed' || tc.status === 'failed') && !finished.has(tc.toolCallId)) {
              finished.add(tc.toolCallId);
              const isError = tc.status === 'failed';
              queue.push({
                kind: 'tool_result',
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                isError,
                output: { content: toolOutputText(tc), ...(isError ? { isError } : {}) },
              });
            }
            break;
          }
          case 'usage_update': {
            const used = (u as { used?: unknown }).used;
            const size = (u as { size?: unknown }).size;
            if (typeof used === 'number') contextTokens = used;
            if (typeof size === 'number') contextWindow = size;
            break;
          }
          default:
            break; // commands, titles, plans: not part of the speech
        }
      });
      const offPermission = conn.onPermission(sid, async (req: AcpPermissionRequest): Promise<AcpPermissionAnswer> => {
        if (input.signal.aborted) return 'cancelled';
        const call = announce(req.toolCall);
        const mapped = agyGateCall(req.toolCall, cwd);
        if (mapped === 'allow') return allowOption(req.options);
        if (mapped === 'deny') {
          queue.push({ kind: 'gate_result', toolCallId: call.toolCallId, toolName: call.toolName, decision: 'deny', reason: 'agy may not change its own mode' });
          return rejectOption(req.options);
        }
        const decision = await input.gate(mapped);
        queue.push({
          kind: 'gate_result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          decision: decision.behavior,
          ...(decision.behavior === 'deny' ? { reason: decision.reason } : {}),
        });
        if (input.signal.aborted) return 'cancelled';
        if (decision.behavior === 'deny') lastRefused = call.toolName;
        return decision.behavior === 'allow' ? allowOption(req.options) : rejectOption(req.options);
      });
      const onAbort = () => conn.notify('session/cancel', { sessionId: sid });
      input.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const promptText =
          resumedFrom !== undefined ? renderResumePrompt(input.messages, resumedFrom) : renderReplay(input.messages);
        const images = lastUserImages(input.messages) ?? [];
        const result = await conn.request<PromptResult>('session/prompt', {
          sessionId: sid,
          prompt: [
            { type: 'text', text: promptText },
            ...images.map((img) => ({ type: 'image', mimeType: img.media_type, data: img.data })),
          ],
        });
        flush();
        // agy ENDS ITS TURN at a refused call, without a word (verified
        // 2026-12-03 on 1.5.23). A speech with no text reads as a broken round,
        // so say what happened in one line.
        if (!spoke && lastRefused && !input.signal.aborted) {
          queue.push({ kind: 'text', role: 'assistant', text: `(Stopped: the ${lastRefused} call was not allowed.)` });
        }
        const usage = usageOf(result);
        const ok = result?.stopReason !== 'refusal' && !input.signal.aborted;
        if (ok) {
          const state = sdkResumeStateFor(input.messages, { sdkSessionId: sid, cwd, accountId: RESUME_ACCOUNT });
          if (state) input.resume?.save(state);
        }
        queue.push({
          kind: 'result',
          ok,
          ...(usage ? { usage } : {}),
          costUsd: 0,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(model ? { contextModel: model } : {}),
        });
      } finally {
        input.signal.removeEventListener('abort', onAbort);
        offUpdate();
        offPermission();
        // agy keeps the conversation on disk; the next speech resumes it.
        await conn.request('session/close', { sessionId: sid }, { timeoutMs: 5_000 }).catch(() => undefined);
      }
    } finally {
      release();
    }
  }
}

/** How much of the transcript a NEW agy session is handed, in characters. */
export const AGY_REPLAY_MAX_CHARS = 60_000;

function messageChars(m: EngineRunInput['messages'][number]): number {
  return m.role === 'tool' ? m.output.content.length : m.content.length;
}

/**
 * The transcript for a NEW agy session — the most recent part only.
 *
 * 2026-12-03 field case: the first speech of an agy participant in a long
 * session replayed the WHOLE history (~407 KB) as one prompt; agy cut the end
 * off — the request itself — and answered that nothing had arrived. The Claude
 * engine can take that replay; agy cannot. So the oldest rows are dropped until
 * the rest fits `AGY_REPLAY_MAX_CHARS`, the newest user row (the request) is
 * always kept, and the prompt says how much was left out. Later speeches resume
 * the agy session and send only what is new.
 */
export function renderReplay(messages: EngineRunInput['messages'], maxChars = AGY_REPLAY_MAX_CHARS): string {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return renderPrompt(messages);
  let budget = maxChars - messageChars(messages[lastUser]!);
  let start = lastUser;
  while (start > 0) {
    const cost = messageChars(messages[start - 1]!);
    if (cost > budget) break;
    budget -= cost;
    start -= 1;
  }
  // A tool row cannot open the history: its call is in the row before it.
  while (start < lastUser && messages[start]?.role === 'tool') start += 1;
  if (start === 0) return renderPrompt(messages);
  const prompt = renderPrompt(messages.slice(start));
  return `(${start} earlier message${start === 1 ? '' : 's'} of this conversation are not included here — ask @naby if you need them.)\n\n${prompt}`;
}

function lastUserImages(messages: EngineRunInput['messages']): RuntimeImage[] | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'user') return m.images;
  }
  return undefined;
}

export { AcpError };
/** Pure helpers, exported for the spike. */
export const __agyTest = { withinWorkspace, usageOf, toolOutputText };
