// src/cli/process-report.ts
//
// Developer command for F1 process measurement
// (specs/process-factory-principles.md §4.3):
//
//   npm run report:process -- --days 7
//
// Reads `<naby home>/logs` (NABY_HOME, else ~/.naby) through the same runtime
// functions the `naby_process_report` tool uses. Read-only: it opens no store
// and writes nothing.

import { join } from 'node:path';
import { homedir } from 'node:os';
import { ACTIVITY_LOG_DIR_NAME } from '../runtime/activity-log.js';
import { NABY_HOME_DIR_NAME } from '../runtime/naby-home.js';
import { buildProcessReport, clampReportDays } from '../runtime/process-report.js';

function parseDays(argv: readonly string[]): number | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--days') return Number(argv[i + 1]);
    if (a.startsWith('--days=')) return Number(a.slice('--days='.length));
  }
  return undefined;
}

const raw = parseDays(process.argv.slice(2));
if (raw !== undefined && !Number.isFinite(raw)) {
  console.error('usage: npm run report:process -- [--days N]   (N in 1..30, default 7)');
  process.exit(2);
}
const days = clampReportDays(raw);
// NABY_HOME → ~/.naby. NABY_DB_PATH is deliberately not consulted: tests point
// it at temp databases, and this command is for reading the real log.
const home = process.env.NABY_HOME || join(homedir(), NABY_HOME_DIR_NAME);
const dir = join(home, ACTIVITY_LOG_DIR_NAME);
console.log(`(reading ${dir})\n`);
process.stdout.write(await buildProcessReport(dir, days));
