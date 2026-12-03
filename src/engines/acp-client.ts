// src/engines/acp-client.ts
//
// A MINIMAL AGENT CLIENT PROTOCOL (ACP) CLIENT — specs/agy-subagent.md §6.
//
// ACP is JSON-RPC 2.0 over a child process's stdio, one JSON object per line.
// The client (naby) sends `initialize`, `session/new`, `session/prompt`; the
// agent streams `session/update` notifications and, before a consequential tool
// call, asks the client with a `session/request_permission` REQUEST that must be
// answered before the agent continues. That request is the seam naby's gate
// hangs on.
//
// Generic on purpose: nothing here knows Antigravity. `agy.ts` supplies the
// command line and maps agy's tool calls onto naby's gate; another ACP agent
// would reuse this file unchanged.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type AcpSpawnSpec = {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
};

/** A JSON-RPC error the agent answered with. */
export class AcpError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    this.data = data;
  }
}

/** ACP's "authentication required" (`-32000`), or an agent that says so in words. */
export function isAcpAuthError(err: unknown): boolean {
  if (!(err instanceof AcpError)) return false;
  return err.code === -32000 || /auth|log ?in|sign ?in|credential/i.test(err.message);
}

/** One option of a permission request (`allow_once`, `reject_once`, …). */
export type AcpPermissionOption = { optionId: string; name?: string; kind: string };

/** The tool call an update or a permission request describes. Loose: agents add fields. */
export type AcpToolCall = {
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  name?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: { path: string; line?: number }[];
  content?: unknown[];
  [k: string]: unknown;
};

export type AcpPermissionRequest = {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
};

/** A `session/update` payload's `update` field. */
export type AcpSessionUpdate = { sessionUpdate: string; [k: string]: unknown };

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

/** What the permission handler answers: an option id, or `cancelled`. */
export type AcpPermissionAnswer = { optionId: string } | 'cancelled';

export type AcpExit = { code: number | null; signal: NodeJS.Signals | null; stderrTail: string };

const STDERR_TAIL = 4000;

export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly updateHandlers = new Map<string, (u: AcpSessionUpdate) => void>();
  private readonly permissionHandlers = new Map<string, (r: AcpPermissionRequest) => Promise<AcpPermissionAnswer>>();
  private buf = '';
  private stderrTail = '';
  private closed = false;
  /** Settles when the process exits, for whatever reason. Never rejects. */
  readonly exited: Promise<AcpExit>;

  private constructor(spec: AcpSpawnSpec) {
    this.child = spawn(spec.command, [...spec.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(spec.env ? { env: spec.env } : {}),
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d: string) => this.onData(d));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-STDERR_TAIL);
    });
    this.exited = new Promise<AcpExit>((resolve) => {
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        this.closed = true;
        const err = new AcpError(-32099, `ACP agent exited (code ${code ?? 'none'}${signal ? `, ${signal}` : ''})`);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        resolve({ code, signal, stderrTail: this.stderrTail });
      };
      this.child.once('exit', done);
      this.child.once('error', (e) => {
        this.stderrTail = (this.stderrTail + String(e)).slice(-STDERR_TAIL);
        done(null, null);
      });
    });
  }

  static start(spec: AcpSpawnSpec): AcpConnection {
    return new AcpConnection(spec);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** The last few KB the agent wrote to stderr — for an error message. */
  get stderr(): string {
    return this.stderrTail;
  }

  request<T = unknown>(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    if (this.closed) return Promise.reject(new AcpError(-32099, 'ACP agent is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      this.pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      if (opts?.timeoutMs) {
        timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new AcpError(-32098, `ACP ${method} timed out after ${opts.timeoutMs}ms`));
        }, opts.timeoutMs);
      }
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params });
  }

  /** Route this session's `session/update` notifications to `handler`. Returns the unsubscribe. */
  onUpdate(sessionId: string, handler: (u: AcpSessionUpdate) => void): () => void {
    this.updateHandlers.set(sessionId, handler);
    return () => {
      if (this.updateHandlers.get(sessionId) === handler) this.updateHandlers.delete(sessionId);
    };
  }

  /** Answer this session's permission requests with `handler`. With no handler a request is REJECTED. */
  onPermission(sessionId: string, handler: (r: AcpPermissionRequest) => Promise<AcpPermissionAnswer>): () => void {
    this.permissionHandlers.set(sessionId, handler);
    return () => {
      if (this.permissionHandlers.get(sessionId) === handler) this.permissionHandlers.delete(sessionId);
    };
  }

  close(): void {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {
      /* already gone */
    }
    this.child.kill();
  }

  private write(msg: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(msg)}\n`);
    } catch {
      /* the exit handler rejects what is pending */
    }
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // not protocol output
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (!method && hasId) {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
      const err = msg.error as { code?: number; message?: string; data?: unknown } | undefined;
      if (err) p.reject(new AcpError(err.code ?? -32603, err.message ?? 'ACP error', err.data));
      else p.resolve(msg.result);
      return;
    }
    if (method === 'session/update') {
      const params = msg.params as { sessionId?: string; update?: AcpSessionUpdate } | undefined;
      const h = params?.sessionId ? this.updateHandlers.get(params.sessionId) : undefined;
      if (h && params?.update) {
        try {
          h(params.update);
        } catch (e) {
          console.warn('[acp] update handler threw:', e);
        }
      }
      return;
    }
    if (method === 'session/request_permission' && hasId) {
      const req = msg.params as AcpPermissionRequest;
      void this.answerPermission(msg.id, req);
      return;
    }
    // Any other agent→client request (fs/*, terminal/*): naby advertises none of
    // those capabilities, so it answers "not supported" rather than hanging the agent.
    if (method && hasId) {
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `${method} is not supported` } });
    }
  }

  private async answerPermission(id: unknown, req: AcpPermissionRequest): Promise<void> {
    const handler = req?.sessionId ? this.permissionHandlers.get(req.sessionId) : undefined;
    let answer: AcpPermissionAnswer;
    try {
      answer = handler ? await handler(req) : rejectOption(req.options);
    } catch (e) {
      console.warn('[acp] permission handler threw; rejecting:', e);
      answer = rejectOption(req.options);
    }
    const outcome = answer === 'cancelled' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: answer.optionId };
    this.write({ jsonrpc: '2.0', id, result: { outcome } });
  }
}

/** The option that refuses ONCE (never an "always" rule the agent would store), or cancel. */
export function rejectOption(options: readonly AcpPermissionOption[] | undefined): AcpPermissionAnswer {
  const o = options?.find((x) => x.kind === 'reject_once') ?? options?.find((x) => x.kind?.startsWith('reject'));
  return o ? { optionId: o.optionId } : 'cancelled';
}

/** The option that allows ONCE — naby's gate decides every call; nothing is granted for good. */
export function allowOption(options: readonly AcpPermissionOption[] | undefined): AcpPermissionAnswer {
  const o = options?.find((x) => x.kind === 'allow_once');
  return o ? { optionId: o.optionId } : rejectOption(options);
}
