// electron/remote-access-watch.ts
//
// REMOTE ACCESS, KEEPING IT UP ON ITS OWN (specs/remote-access.md R17a).
//
// The reconcile used to run only at boot, on wake and on a switch flip. After a
// reboot naby is a login item and races the Tailscale app: when naby asks
// first, Tailscale is still starting, the reconcile finds `not-running`, and
// nothing ever asks again. The serve entry outlives the reboot, so phones are
// sent to the PREVIOUS launch's port and fail, while opening Settings (whose
// status poll retries) quietly fixes it - "naby says it is on".
//
// This module owns the timer that closes that gap:
//
//   * not serving -> retry after 10s, doubling, capped at 2 min;
//   * serving     -> a light check every 5 min (Tailscale restarted, logged
//                    out, or its serve config was reset underneath us).
//
// Pure: no Electron import, the clock is injected, so spike:remote-access
// drives it with a fake clock.

/** First retry after a failed reconcile. */
export const REMOTE_RETRY_FIRST_MS = 10_000;
/** Retry backoff ceiling. */
export const REMOTE_RETRY_MAX_MS = 120_000;
/** Health check interval while serving. */
export const REMOTE_HEALTH_MS = 5 * 60_000;

/** When to look again; undefined = do not (switch off). */
export function nextWatchDelay(s: { enabled: boolean; live: boolean; failures: number }): number | undefined {
  if (!s.enabled) return undefined;
  if (s.live) return REMOTE_HEALTH_MS;
  const n = Math.max(0, Math.min(s.failures, 16));
  return Math.min(REMOTE_RETRY_FIRST_MS * 2 ** n, REMOTE_RETRY_MAX_MS);
}

export type WatchTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

export const realTimers: WatchTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // Never keep the process alive just to poll Tailscale.
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type RemoteWatch = {
  /** Re-plan after any reconcile (boot, wake, switch, status heal, own tick).
   *  A success resets the backoff. */
  arm(): void;
  stop(): void;
};

export function createRemoteWatch(opts: {
  state: () => { enabled: boolean; live: boolean; disposed: boolean };
  /** Runs one reconcile (the caller serialises it). */
  tick: () => Promise<void>;
  timers?: WatchTimers;
}): RemoteWatch {
  const timers = opts.timers ?? realTimers;
  let handle: unknown;
  let failures = 0;
  let stopped = false;

  const clear = (): void => {
    if (handle !== undefined) timers.clear(handle);
    handle = undefined;
  };

  const arm = (): void => {
    clear();
    const s = opts.state();
    if (stopped || s.disposed) return;
    if (s.live || !s.enabled) failures = 0;
    const ms = nextWatchDelay({ enabled: s.enabled, live: s.live, failures });
    if (ms === undefined) return;
    handle = timers.set(() => {
      handle = undefined;
      if (!opts.state().live) failures += 1;
      void opts
        .tick()
        .catch(() => {})
        .finally(() => {
          // The tick's reconcile already called arm(); only re-plan if it did not.
          if (handle === undefined) arm();
        });
    }, ms);
  };

  return {
    arm,
    stop() {
      stopped = true;
      clear();
    },
  };
}
