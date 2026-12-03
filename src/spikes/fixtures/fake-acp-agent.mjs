// A scripted ACP agent for spike-acp-client. Speaks JSON-RPC over stdio like
// `agy acp`, with just enough behaviour to exercise naby's client:
//   prompt "write"  → a write_file tool call that asks permission; on allow it
//                     appends "WROTE" to FAKE_ACP_LOG, on deny it ends the turn
//   prompt "read"   → a workspace read that does NOT ask, then text
//   prompt "slow"   → streams until cancelled (session/cancel → stopReason cancelled)
//   anything else   → echoes the prompt text back, prefixed by the appended system prompt
import { appendFileSync } from 'node:fs';
const LOG = process.env.FAKE_ACP_LOG;
const log = (s) => LOG && appendFileSync(LOG, s + '\n');
const sessions = new Map();
let nextPerm = 1000;
const waiting = new Map();
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const ask = (params) => new Promise((res) => { const id = nextPerm++; waiting.set(id, res); send({ jsonrpc: '2.0', id, method: 'session/request_permission', params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line.trim()) void handle(JSON.parse(line));
  }
});
async function handle(m) {
  if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); return; }
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  const p = m.params ?? {};
  log('REQ ' + m.method);
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    case 'session/new': {
      const id = 'fake-' + Math.random().toString(16).slice(2, 12);
      sessions.set(id, { system: p._meta?.antigravity?.systemPrompt?.append ?? '', cwd: p.cwd, cancelled: false, turns: 0 });
      return reply({ sessionId: id, models: { availableModels: [{ modelId: 'fake-low', name: 'Fake Low' }], currentModelId: 'fake-low' }, _meta: { antigravity: { tier: { name: 'Fake Tier' } } } });
    }
    case 'session/resume': {
      if (!sessions.has(p.sessionId)) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown session' } });
      return reply({});
    }
    case 'session/set_model': log('MODEL ' + p.modelId); return reply({});
    case 'session/close': return reply({});
    case 'session/cancel': { const s = sessions.get(p.sessionId); if (s) s.cancelled = true; return; }
    case 'session/prompt': {
      const s = sessions.get(p.sessionId);
      s.turns += 1;
      const text = p.prompt.find((b) => b.type === 'text')?.text ?? '';
      // The line that carries the request: the last one — or, when naby's
      // hand-off says "respond to their latest message", the user's last line.
      const lines = text.split('\n');
      let last = lines[lines.length - 1] ?? '';
      if (/latest message/.test(last)) last = [...lines].reverse().find((l) => l.startsWith('User:')) ?? last;
      const sid = p.sessionId;
      log('PROMPT ' + JSON.stringify(text));
      const usage = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2 };
      if (/\bwrite\b/.test(last)) {
        const tc = { toolCallId: 'w1', name: 'write_file', kind: 'edit', status: 'pending', locations: [{ path: s.cwd + '/b.txt' }], rawInput: { Path: 'b.txt', Content: 'hi' } };
        update(sid, { sessionUpdate: 'tool_call', ...tc, status: 'in_progress' });
        const r = await ask({ sessionId: sid, toolCall: tc, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] });
        const allowed = r?.outcome?.outcome === 'selected' && r.outcome.optionId === 'allow';
        if (allowed) { log('WROTE'); update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'written' } }] }); update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }); }
        else update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'failed', rawOutput: 'user denied permission' });
        return reply({ stopReason: 'end_turn', usage });
      }
      if (/\bread\b/.test(last)) {
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 'r1', name: 'read_file', kind: 'read', status: 'in_progress', locations: [{ path: 'a.txt' }] });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', rawOutput: 'CONTENT' });
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'it says ' } });
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CONTENT' } });
        return reply({ stopReason: 'end_turn', usage });
      }
      if (/\bslow\b/.test(last)) {
        for (let k = 0; k < 200 && !s.cancelled; k += 1) { update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '.' } }); await sleep(20); }
        return reply({ stopReason: s.cancelled ? 'cancelled' : 'end_turn' });
      }
      update(sid, { sessionUpdate: 'usage_update', used: 123, size: 1000 });
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${s.system}] turn ${s.turns}: ${last}` } });
      return reply({ stopReason: 'end_turn', usage });
    }
    default:
      if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'nope' } });
  }
}
