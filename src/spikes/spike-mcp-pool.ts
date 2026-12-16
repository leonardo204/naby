// src/spikes/spike-mcp-pool.ts — MCP servers connected when needed and kept
// between turns (mcp-pool.ts). A fake connect function stands in for servers.
//
// Run: NABY_DB_PATH=<tmp>/app.db npm run spike:mcp-pool

export {};

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const { loadMcpToolsetPooled, resetMcpPoolForTests, closeMcpPool, mcpPoolKey } = await import(
  '../runtime/mcp-pool.js'
);
type Entry = import('../runtime/store/store.js').McpEntry;
type Conn = import('../runtime/mcp.js').McpConnection;

const checks: { name: string; pass: boolean }[] = [];
function record(name: string, pass: boolean, evidence: string) {
  checks.push({ name, pass });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}\n        evidence: ${evidence}`);
}

if (!process.env.NABY_DB_PATH) {
  console.error('set NABY_DB_PATH to a temp path');
  process.exit(2);
}

let connects = 0;
let closes = 0;
let failNextCall = false;
let failConnect = false;
const connectDelayMs = 300;
const fakeConnect = async (entry: Entry): Promise<Conn> => {
  connects++;
  await new Promise((r) => setTimeout(r, connectDelayMs));
  if (failConnect) throw new Error('refused');
  const name = `mcp__${entry.name}__ping`;
  return {
    entry,
    toolSchemas: [{ name, description: 'ping', parameters: { type: 'object', properties: {} } }],
    executors: {
      [name]: async () => {
        if (failNextCall) {
          failNextCall = false;
          return { content: `MCP tool "ping" on server "${entry.name}" failed: socket closed`, isError: true };
        }
        return { content: 'pong', isError: false };
      },
    },
    toolAnnotations: {},
    fingerprint: 'fp1',
    serverInfo: {},
    close: async () => {
      closes++;
    },
  } as Conn;
};
const entry: Entry = { name: 'slow', transport: 'http', url: 'https://example.invalid/mcp' };
const ctx = { toolCall: { toolCallId: 'c', toolName: 'mcp__slow__ping', input: {} } } as never;

resetMcpPoolForTests();
// p1: first ever load connects (nothing cached) and returns the tools.
let t = Date.now();
let load = await loadMcpToolsetPooled([entry], {}, fakeConnect);
record('p1 first load connects up front', connects === 1 && load.toolSchemas.length === 1 && Date.now() - t >= connectDelayMs - 20, `connects=${connects} ms=${Date.now() - t}`);

// p2: second load in the same process reuses the live connection — no wait.
t = Date.now();
load = await loadMcpToolsetPooled([entry], {}, fakeConnect);
const fast = Date.now() - t;
await load.closeAll();
record('p2 next turn reuses the connection, closeAll closes nothing', connects === 1 && fast < 50 && closes === 0, `connects=${connects} ms=${fast} closes=${closes}`);

// p3: the tool list was written to the cache file under the naby home.
const file = join(dirname(process.env.NABY_DB_PATH), 'cache', 'mcp-tools.json');
const written = existsSync(file) ? readFileSync(file, 'utf8') : '';
record('p3 tool list cached on disk, without the URL', written.includes('mcp__slow__ping') && !written.includes('example.invalid'), `file=${file} bytes=${written.length}`);

// p4: after a "restart" (pool forgotten, cache file kept) the load does not
// connect at all; the first CALL does.
await closeMcpPool();
resetMcpPoolForTests();
connects = 0;
t = Date.now();
load = await loadMcpToolsetPooled([entry], {}, fakeConnect);
const lazyMs = Date.now() - t;
record('p4 restart: tools come from the cache with no connect', connects === 0 && lazyMs < 50 && load.toolSchemas.length === 1, `connects=${connects} ms=${lazyMs}`);
const out = await load.executors['mcp__slow__ping']!({}, ctx);
record('p5 the first call connects and runs', connects === 1 && out.content === 'pong', `connects=${connects} out=${out.content}`);

// p6: a call whose connection died reconnects once and succeeds.
failNextCall = true;
const out2 = await load.executors['mcp__slow__ping']!({}, ctx);
record('p6 a dropped connection is reopened once', connects === 2 && out2.content === 'pong', `connects=${connects} out=${out2.content}`);

// p7: a server that cannot connect on first call is a tool error, not a throw.
resetMcpPoolForTests();
const other: Entry = { name: 'down', transport: 'http', url: 'https://down.invalid/mcp' };
failConnect = true;
const failed = await loadMcpToolsetPooled([other], {}, fakeConnect);
record('p7 an unknown server that is down is a failure entry', failed.failures.length === 1 && failed.toolSchemas.length === 0, JSON.stringify(failed.failures));
failConnect = false;

// p8: an edited entry is a different key, and the old connection is closed.
resetMcpPoolForTests();
closes = 0;
const before = await loadMcpToolsetPooled([entry], {}, fakeConnect);
await before.executors['mcp__slow__ping']!({}, ctx); // open the connection
const edited: Entry = { ...entry, url: 'https://example.invalid/mcp2' } as Entry;
await loadMcpToolsetPooled([edited], {}, fakeConnect);
record('p8 an edited entry drops the old connection', mcpPoolKey(entry) !== mcpPoolKey(edited) && closes === 1, `closes=${closes}`);

await closeMcpPool();
const failedCount = checks.filter((c) => !c.pass).length;
console.log(`\n${checks.length - failedCount}/${checks.length} passed`);
process.exit(failedCount ? 1 : 0);
