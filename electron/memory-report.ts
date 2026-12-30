// electron/memory-report.ts
//
// "Save Memory Report…" (View menu): what this app's memory is made of, written
// to `<naby home>/logs` on the machine where it grew.
//
// WHY IT EXISTS. A main process left running for a day held about 700MB that no
// isolated run could reproduce. Only the long-running process itself can answer
// for it, and a packaged app started normally has no inspector to attach to.
//
// WHAT IT ANSWERS. Two different things look the same from outside: objects
// still referenced (a leak) and pages V8 grew once and never gave back. So the
// numbers are taken BEFORE and AFTER the snapshot, which collects garbage first:
// a heap that shrinks was garbage, a heap that stays is in the snapshot, and
// used vs committed separates both from pages merely held.
//
// THE SNAPSHOT CONTAINS THE HEAP'S STRINGS: conversations, and any key in memory.
// It is written owner-only, never sent anywhere, and only the newest
// MAX_SNAPSHOTS are kept. The dialog says so before anything is written.
//
// `writeMemoryReport` has no runtime `electron` import (metrics are passed in),
// so `npm run spike:memory-report` runs it in plain Node. The dialog half is
// memory-report-dialog.ts.

import { execFile } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as v8 from 'node:v8';

/** Snapshots run to gigabytes; two is enough to compare. */
export const MAX_SNAPSHOTS = 2;

const SNAPSHOT_RE = /^memory-.*\.heapsnapshot$/;
const COMMAND_TIMEOUT_MS = 30_000;

export type MemoryReportOptions = {
  dir: string;
  version: string;
  /** Electron's own processes (`app.getAppMetrics()`); empty outside Electron. */
  appMetrics: () => ReadonlyArray<{ pid: number; type: string }>;
  now?: Date;
  /** Test seam; defaults to V8's blocking writer. */
  writeSnapshot?: (path: string) => void;
};

export type MemoryReportResult = {
  reportPath: string;
  /** Absent when the snapshot was skipped or failed; `snapshotError` says why. */
  snapshotPath?: string;
  snapshotError?: string;
};

function run(command: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? undefined : stdout);
    });
  });
}

type ProcessRow = { pid: number; ppid: number; rssMB: number; name: string };

/** `root` and everything below it, from `ps -axo pid=,ppid=,rss=,comm=`. The
 *  executable only, never its arguments: those can carry tokens. */
export function processTree(ps: string, root: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), rssMB: Math.round(Number(m[3]) / 1024), name: m[4]! });
  }
  const inTree = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows) {
      if (inTree.has(row.ppid) && !inTree.has(row.pid)) {
        inTree.add(row.pid);
        grew = true;
      }
    }
  }
  return rows.filter((row) => inTree.has(row.pid));
}

async function measure(opts: MemoryReportOptions): Promise<Record<string, unknown>> {
  const ps = process.platform === 'win32' ? undefined : await run('ps', ['-axo', 'pid=,ppid=,rss=,comm=']);
  return {
    at: new Date().toISOString(),
    memoryUsage: process.memoryUsage(),
    heap: v8.getHeapStatistics(),
    heapSpaces: v8.getHeapSpaceStatistics(),
    electronProcesses: opts.appMetrics(),
    processTree: ps === undefined ? undefined : processTree(ps, process.pid),
    // macOS only: what each region of the main process is (V8, malloc, WASM…).
    footprint:
      process.platform === 'darwin' ? (await run('footprint', ['-p', String(process.pid)]))?.split('\n') : undefined,
  };
}

/** Why a snapshot must not be attempted, or undefined. A full disk would take
 *  the SQLite database down with it, so this asks for generous room. */
function noRoomFor(dir: string): string | undefined {
  try {
    const fs = statfsSync(dir);
    const free = fs.bavail * fs.bsize;
    const needed = process.memoryUsage().heapUsed * 4 + 1024 ** 3;
    if (free < needed) {
      return `not enough disk space: ${Math.round(free / 1024 ** 2)}MB free, ${Math.round(needed / 1024 ** 2)}MB wanted`;
    }
  } catch {
    /* cannot tell — let the write itself decide */
  }
  return undefined;
}

function pruneSnapshots(dir: string): void {
  // The names start with the ISO time, so name order is age order.
  const old = readdirSync(dir).filter((name) => SNAPSHOT_RE.test(name)).sort().reverse().slice(MAX_SNAPSHOTS);
  for (const name of old) rmSync(join(dir, name), { force: true });
}

/** Write the report. BLOCKS the whole process while V8 writes the snapshot. */
export async function writeMemoryReport(opts: MemoryReportOptions): Promise<MemoryReportResult> {
  mkdirSync(opts.dir, { recursive: true });
  const now = opts.now ?? new Date();
  const base = join(opts.dir, `memory-${now.toISOString().replace(/[:.]/g, '-')}`);
  const reportPath = `${base}.json`;
  const report: Record<string, unknown> = {
    version: opts.version,
    platform: `${process.platform}-${process.arch}`,
    pid: process.pid,
    uptimeHours: Number((process.uptime() / 3600).toFixed(2)),
    before: await measure(opts),
  };
  const save = (): void => {
    writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });
    chmodSync(reportPath, 0o600);
  };
  // Saved first: if V8 dies writing the snapshot, the numbers are still there.
  save();

  const snapshotPath = `${base}.heapsnapshot`;
  let snapshotError = noRoomFor(opts.dir);
  if (!snapshotError) {
    try {
      // Created owner-only up front; V8 truncates the file and keeps its mode.
      closeSync(openSync(snapshotPath, 'w', 0o600));
      const started = Date.now();
      (opts.writeSnapshot ?? ((path) => void v8.writeHeapSnapshot(path)))(snapshotPath);
      report.snapshot = { ms: Date.now() - started, sizeMB: Math.round(statSync(snapshotPath).size / 1024 ** 2) };
    } catch (err) {
      snapshotError = err instanceof Error ? err.message : String(err);
      rmSync(snapshotPath, { force: true });
    }
  }
  if (snapshotError) report.snapshotError = snapshotError;
  report.after = await measure(opts);
  save();
  pruneSnapshots(opts.dir);
  return snapshotError ? { reportPath, snapshotError } : { reportPath, snapshotPath };
}
