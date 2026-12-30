// src/spikes/spike-memory-report.ts
//
// electron/memory-report.ts in plain Node, against a temp directory: the real
// V8 snapshot, the file modes, what survives a failed snapshot, and pruning.
//
// Run: npm run spike:memory-report

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_SNAPSHOTS, processTree, writeMemoryReport } from '../../electron/memory-report.js';

const checks: Array<{ name: string; pass: boolean; evidence: string }> = [];
const record = (name: string, pass: boolean, evidence: string): void => void checks.push({ name, pass, evidence });

const dir = mkdtempSync(join(tmpdir(), 'naby-memory-report-'));
const base = { dir, version: '0.0.0-test', appMetrics: () => [{ pid: process.pid, type: 'Browser' }] };
const mode = (path: string): number => statSync(path).mode & 0o777;

try {
  const ok = await writeMemoryReport({ ...base, now: new Date('2026-01-01T00:00:00Z') });
  const report = JSON.parse(readFileSync(ok.reportPath, 'utf8'));
  record(
    '(a) the report has numbers from before and after the snapshot',
    report.before?.heap?.used_heap_size > 0 && report.after?.heap?.used_heap_size > 0 && report.version === '0.0.0-test',
    `before=${report.before?.heap?.used_heap_size} after=${report.after?.heap?.used_heap_size}`,
  );
  const snapshot = ok.snapshotPath ? JSON.parse(readFileSync(ok.snapshotPath, 'utf8')) : undefined;
  record('(b) the snapshot is a real, complete V8 snapshot', snapshot?.snapshot?.node_count > 0, `nodes=${snapshot?.snapshot?.node_count}`);
  if (process.platform !== 'win32') {
    record(
      '(c) both files are readable by the owner only',
      mode(ok.reportPath) === 0o600 && !!ok.snapshotPath && mode(ok.snapshotPath) === 0o600,
      `report=${mode(ok.reportPath).toString(8)} snapshot=${ok.snapshotPath && mode(ok.snapshotPath).toString(8)}`,
    );
    record(
      '(d) this process is in the process tree',
      report.before.processTree?.some((p: { pid: number }) => p.pid === process.pid),
      `rows=${report.before.processTree?.length}`,
    );
  }

  const failed = await writeMemoryReport({
    ...base,
    now: new Date('2026-01-02T00:00:00Z'),
    writeSnapshot: () => {
      throw new Error('disk gone');
    },
  });
  const left = readdirSync(dir).filter((n) => n.includes('2026-01-02'));
  record(
    '(e) a failed snapshot keeps the numbers, says why, and leaves no empty snapshot',
    failed.snapshotError === 'disk gone' && failed.snapshotPath === undefined && left.length === 1 && left[0]!.endsWith('.json'),
    `error=${failed.snapshotError} files=${left.join(',')}`,
  );

  writeFileSync(join(dir, '2026-01-01.jsonl'), '');
  for (const day of ['03', '04', '05']) {
    await writeMemoryReport({
      ...base,
      now: new Date(`2026-01-${day}T00:00:00Z`),
      writeSnapshot: (path) => writeFileSync(path, '{}'),
    });
  }
  const files = readdirSync(dir);
  const snapshots = files.filter((n) => n.endsWith('.heapsnapshot')).sort();
  record(
    '(f) only the newest snapshots are kept, and other logs are untouched',
    snapshots.length === MAX_SNAPSHOTS && snapshots[0]!.includes('01-04') && files.includes('2026-01-01.jsonl'),
    snapshots.join(','),
  );

  const tree = processTree('  10 1 2048 /App/Naby\n 12 11 1024 /bin/child b\n 11 10 1024 /bin/a\n 99 1 1 /bin/other\n', 10);
  record('(g) the tree follows children listed before their parents, and nothing else', tree.map((p) => p.pid).join() === '10,12,11', tree.map((p) => `${p.pid}:${p.name}`).join(' '));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failedChecks = checks.filter((c) => !c.pass).length;
for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  [${c.evidence}]`);
console.log(`\n${checks.length - failedChecks}/${checks.length} passed`);
if (failedChecks > 0) process.exit(1);
