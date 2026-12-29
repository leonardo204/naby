// electron/compile-cache.ts
//
// NODE'S ON-DISK COMPILE CACHE FOR THE MAIN PROCESS.
//
// The embedded Next server (electron/next-server.ts) runs inside this process,
// and on every launch V8 parsed and compiled the whole server again: `next`,
// the shell's `.next-prod/server` chunks, the runtime. None of that changes
// between launches of one installed version, so `module.enableCompileCache()`
// keeps the compiled code under userData and later launches skip the work.
//
// The cache is keyed by file content, so an update that changes a file simply
// misses for that file and writes a new entry; there is nothing to invalidate.
// Node writes the cache at process exit; Electron's quit path does not always
// get there, so `flushServerCompileCache()` is also called once boot is done.
//
// Failure is never fatal: a read-only or full disk only costs the speed-up.

import { createRequire } from 'node:module';
import { join } from 'node:path';

type CompileCacheModule = {
  enableCompileCache?: (dir?: string) => { status: number; message?: string; directory?: string };
  flushCompileCache?: () => void;
  constants?: { compileCacheStatus?: Record<string, number> };
};

const nodeModule = createRequire(import.meta.url)('node:module') as CompileCacheModule;

export const COMPILE_CACHE_DIR_NAME = 'compile-cache';

export type CompileCacheResult = 'enabled' | 'already-enabled' | 'unavailable' | 'failed';

export function enableServerCompileCache(userDataDir: string): CompileCacheResult {
  if (typeof nodeModule.enableCompileCache !== 'function') return 'unavailable';
  try {
    const out = nodeModule.enableCompileCache(join(userDataDir, COMPILE_CACHE_DIR_NAME));
    const codes = nodeModule.constants?.compileCacheStatus ?? {};
    if (out.status === codes.ENABLED) return 'enabled';
    if (out.status === codes.ALREADY_ENABLED) return 'already-enabled';
    return 'failed';
  } catch {
    return 'failed';
  }
}

export function flushServerCompileCache(): void {
  try {
    nodeModule.flushCompileCache?.();
  } catch {
    // Best effort: the next exit or the next launch writes it instead.
  }
}
