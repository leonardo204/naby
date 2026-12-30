// electron/preload.ts
//
// THE BRIDGE — design §1. Compiled to `preload.cjs`, NOT an ESM module:
// a SANDBOXED preload must be CommonJS, and `sandbox: true` is not negotiable
// here (design §1 keeps every Electron 43 security default on). A sandboxed
// preload still gets `contextBridge` and `ipcRenderer`, which is all a bridge
// needs, so the sandbox costs us nothing.
//
// WHAT CROSSES, AND WHY THAT IS ALL
// Exactly one value and one helper. `ipcRenderer` is NEVER exposed wholesale —
// handing the renderer a general-purpose channel means every current and future
// `ipcMain` handler is reachable from any script that achieves execution in the
// page. When IPC handlers do arrive (F1-04's key entry is the first), each gets
// its own named function here and validates `event.senderFrame` on the main
// side; there is deliberately no `invoke(channel, ...)` escape hatch to add
// them through.
//
// WHY THE TOKEN COMES FROM argv AND NOT FROM IPC
// `additionalArguments` (see boot.ts) is delivered before any page script runs,
// so the credential is present from the renderer's first instruction. An IPC
// fetch would be async, and page code could observe the window in which the
// token is not yet there. A foreign page cannot read argv and cannot reach this
// isolated world, so argv is strictly the tighter channel.
//
// STRUCTURED CLONE governs everything that crosses (design §1): symbols and
// prototypes are dropped, and an error thrown in an `ipcMain.handle` handler
// arrives with only its `.message`. Anything that must survive the trip travels
// as plain data — which is why the error taxonomy is data, not exception types.

import { contextBridge, ipcRenderer, webUtils } from 'electron';

// ---------------------------------------------------------------------------
// Subscriptions die with the frame that made them
// ---------------------------------------------------------------------------
//
// This preload also runs in every same-origin SUBFRAME (`nodeIntegrationInSub
// Frames`), and the project iframes subscribe through it (speech events, update
// status, the Settings menu item). The renderer's `ipcRenderer` outlives any
// one iframe, and removing an iframe does NOT run its React effect cleanups — so
// an `ipcRenderer.on` listener whose callback came from that iframe stayed on
// the emitter after the iframe was gone, and through that callback held the
// iframe's whole JS realm: about 16MB each, measured on 1.59.7 once the
// workspace started unmounting project iframes it no longer shows.
//
// So every listener added here is recorded, and the frame's `pagehide` (which
// does fire when an iframe is removed) takes them all off. The unsubscriber
// handed to the page still works and is idempotent with this.
const frameSubscriptions = new Set<() => void>();

function subscribe(channel: string, listener: Parameters<typeof ipcRenderer.on>[1]): () => void {
  ipcRenderer.on(channel, listener);
  const off = (): void => {
    if (!frameSubscriptions.delete(off)) return;
    ipcRenderer.off(channel, listener);
  };
  frameSubscriptions.add(off);
  return off;
}

type PageHideTarget = { addEventListener?: (type: 'pagehide', fn: (event: { persisted?: boolean }) => void) => void };
(globalThis as unknown as PageHideTarget).addEventListener?.('pagehide', (event) => {
  // A page kept in the back/forward cache comes back with its listeners intact;
  // only a document that is really going away lets go of them.
  if (event.persisted) return;
  for (const off of [...frameSubscriptions]) off();
});

const TOKEN_HEADER = 'x-naby-session-token';
const TOKEN_PREFIX = '--naby-session-token=';
const ORIGIN_PREFIX = '--naby-origin=';

function readArg(prefix: string): string {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
}

const sessionToken = readArg(TOKEN_PREFIX);
const serverOrigin = readArg(ORIGIN_PREFIX);

/**
 * The shape `nabyFetch` resolves to.
 *
 * IT IS PLAIN DATA, AND THAT IS FORCED, NOT STYLISTIC. `contextBridge` copies
 * OWN ENUMERABLE properties and drops prototypes — the same structured-clone
 * discipline design §1 states for IPC. `Response` carries `status`, `ok` and
 * `headers` as GETTERS ON ITS PROTOTYPE, so a `Response` handed across the
 * bridge arrives with every one of them `undefined`: the call appears to
 * succeed and silently yields nothing. (SPIKE-04 caught exactly this.)
 *
 * So the response is flattened here, on the privileged side, into a value that
 * survives the crossing. The same rule applies to every function added to this
 * bridge later — return data, never a host object.
 */
export type NabyResponse = {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  body: string;
};

/**
 * Page-side fetch that carries the session token explicitly.
 *
 * The HttpOnly cookie the guard sets on first navigation already authenticates
 * same-origin traffic, so this is not strictly required — it exists so that page
 * code can authenticate a request WITHOUT depending on ambient cookie behaviour
 * (which varies for service workers and `credentials: 'omit'` callers). Same-
 * origin is enforced here as well as in the server, so a bug in page code cannot
 * turn this into a token exfiltration primitive.
 */
async function nabyFetch(
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<NabyResponse> {
  const url = new URL(input, serverOrigin || undefined);
  if (serverOrigin && url.origin !== serverOrigin) {
    throw new Error(`naby: refusing to attach the session token to ${url.origin}`);
  }
  const res = await fetch(url.toString(), {
    method: init?.method ?? 'GET',
    body: init?.body,
    headers: { ...(init?.headers ?? {}), [TOKEN_HEADER]: sessionToken },
    credentials: 'same-origin',
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { ok: res.ok, status: res.status, headers, body: await res.text() };
}

// ---------------------------------------------------------------------------
// F1-04 — credential and provider channels (contract §1.3)
// ---------------------------------------------------------------------------
//
// This is the first IPC on the bridge, and it is deliberately built the way the
// header above promised: ONE NAMED FUNCTION PER CHANNEL, each hardcoding its
// channel name. There is no `invoke(channel, payload)` here, because such a
// helper would make every present and future `ipcMain.handle` — including ones
// added by code that never considered the renderer a threat — reachable from
// any script that achieves execution in the page. The cost of the rule is a
// line per channel; the benefit is that the reachable IPC surface is exactly
// this list and is auditable by reading it.
//
// WHAT DOES NOT EXIST HERE, AND MUST NOT: any way to READ a key. `status`
// answers `{stored, backend, secure}`. There is no `credentials.get`, no
// `credentials.reveal`, and no channel on the main side that would answer one.
// A stored key travels exactly one way — from the vault into the engine, in the
// main process — and never crosses back through this file.
//
// Every one of these resolves to the `Result<T>` envelope (contract §1.2) as
// PLAIN DATA. Same rule as `nabyFetch`: nothing that relies on a prototype
// survives the crossing, so main never returns a host object and never throws.

type Result<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; detail?: string } };

const credentials = {
  /** `{stored, backend, secure}` for one provider. NEVER the key. */
  status: (providerId: string): Promise<Result<{ stored: boolean; backend: string; secure: boolean }>> =>
    ipcRenderer.invoke('credential:status', { providerId }),

  /**
   * Store (or replace) a provider key.
   *
   * `acknowledgeInsecure` is how the "no secure store on this machine" case is
   * handled without either lying or bricking the app: main REFUSES with
   * CREDENTIAL_INSECURE unless it is set, and the UI only sets it after the
   * user has been shown the warning and confirmed. See credentials.ts.
   */
  set: (
    providerId: string,
    key: string,
    opts?: { acknowledgeInsecure?: boolean },
  ): Promise<Result<{ secure: boolean }>> =>
    ipcRenderer.invoke('credential:set', {
      providerId,
      key,
      acknowledgeInsecure: opts?.acknowledgeInsecure === true,
    }),

  clear: (providerId: string): Promise<Result<void>> =>
    ipcRenderer.invoke('credential:clear', { providerId }),
};

const providers = {
  /** Stored profiles (no secrets — contract §4), each with a `stored` flag. */
  list: (): Promise<Result<unknown[]>> => ipcRenderer.invoke('provider:list'),
  /** The five kinds and the fields each needs, from `describeProviders()`. */
  describe: (): Promise<Result<unknown>> => ipcRenderer.invoke('provider:describe'),
  upsert: (profile: unknown): Promise<Result<void>> => ipcRenderer.invoke('provider:upsert', profile),
  select: (sessionId: string, providerId: string): Promise<Result<void>> =>
    ipcRenderer.invoke('provider:select', { sessionId, providerId }),
};

const onboarding = {
  /** F1-06. `{onboarded, configured, skipped, security}`. */
  state: (): Promise<Result<unknown>> => ipcRenderer.invoke('onboarding:state'),
  /** Records an explicit dismissal, so "skip" does not loop forever. */
  complete: (): Promise<Result<void>> => ipcRenderer.invoke('onboarding:complete'),
};

// ---------------------------------------------------------------------------
// CO-05 — ChatGPT subscription-OAuth (DEV-ONLY, flag-sealed)
// ---------------------------------------------------------------------------
//
// One named function per channel, like every other bridge here. Each resolves to
// plain data (`ChatgptOauthStatus`) — labels only, NEVER a token. `available`
// reflects the dev seal on the main side, so a build with the flag off has
// `available:false` and the renderer never even offers the sign-in. There is no
// read path to the stored tokens, by construction: `signIn` stores them in the
// vault and returns only `{email, accountId}`; nothing hands them back.

type ChatgptOauthStatus = {
  available: boolean;
  signedIn: boolean;
  email: string | null;
  accountId: string | null;
};

const chatgptOauth = {
  /** `{available, signedIn, email, accountId}`. Labels only, never a token. */
  status: (): Promise<Result<ChatgptOauthStatus>> => ipcRenderer.invoke('chatgpt-oauth:status'),
  /** Run the browser PKCE sign-in; resolves with the new status once stored. */
  signIn: (): Promise<Result<ChatgptOauthStatus>> => ipcRenderer.invoke('chatgpt-oauth:signin'),
  /** Clear the stored token set. Idempotent. */
  signOut: (): Promise<Result<ChatgptOauthStatus>> => ipcRenderer.invoke('chatgpt-oauth:signout'),
};

// ---------------------------------------------------------------------------
// F1-09 — auto-update (contract §1.3)
// ---------------------------------------------------------------------------
//
// `update:status` is the FIRST M→R channel on this bridge, so it is also the
// first place the one-function-per-channel rule has to be restated for a
// direction it has not covered before. It holds: `onStatus` hardcodes its
// channel name and there is no `on(channel, fn)` helper, for the same reason
// there is no `invoke(channel, payload)` — a generic listener registrar would
// let page code subscribe to every present and future main→renderer message.
//
// TWO THINGS THE CALLBACK MUST NOT SEE, both of which the naive wiring leaks:
//
//   1. `IpcRendererEvent`. It carries `sender` — a live `ipcRenderer` — so
//      passing the event through would hand the renderer the exact object this
//      whole file exists to withhold, through the back door of an event
//      listener. Only `status` crosses.
//   2. A raw `ipcRenderer.off` binding. The unsubscriber returned below closes
//      over the wrapper, so the caller can detach its own listener and nothing
//      else.
//
// The status object is plain data by construction (see updater.ts) — the same
// structured-clone discipline as everything else here.

type UpdateStatus = {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'unsupported';
  version?: string;
  percent?: number;
  reason?: string;
  error?: string;
  releasesUrl: string;
  currentVersion: string;
};

const updates = {
  /** Current status, for a component that mounted after the last push. */
  get: (): Promise<Result<UpdateStatus>> => ipcRenderer.invoke('update:get'),

  /** User-initiated check. Resolves when the check settles, not when it starts. */
  check: (): Promise<Result<UpdateStatus>> => ipcRenderer.invoke('update:check'),

  /** Restart into an already-downloaded update. No-op unless state is `ready`. */
  install: (): Promise<Result<void>> => ipcRenderer.invoke('update:install'),

  /**
   * Open the public releases page in the user's browser.
   *
   * This is the whole point of the `unsupported` state: on an unsigned macOS
   * build the app CANNOT update itself (Squirrel.Mac validates against the
   * running app's designated requirement), so the UI must offer a real way
   * forward rather than a disabled button.
   */
  openReleasesPage: (): Promise<Result<void>> => ipcRenderer.invoke('update:open-releases'),

  /** Subscribe to `update:status`. Returns an unsubscriber. */
  onStatus: (fn: (status: UpdateStatus) => void): (() => void) => {
    const wrapped = (_event: unknown, status: UpdateStatus): void => {
      fn(status);
    };
    return subscribe('update:status', wrapped);
  },
};

/**
 * The "what changed" popup's three facts.
 *
 * SEPARATE FROM `updates` even though both concern versions, because they
 * answer opposite questions: `updates` is about a version the user does not
 * have yet, this is about the one they just got. Folding the watermark into the
 * update status would also put a WRITE on a status object that is pushed to
 * every window.
 *
 * `currentVersion` is naby's `app.getVersion()`. The shell's `/api/version`
 * reports the cockpit package's version, which is a different number — a
 * renderer that used it would compare the wrong two things.
 */
const whatsNew = {
  /**
   * `{currentVersion, lastSeenVersion, freshInstall}`.
   *
   * `lastSeenVersion` is null when nothing has been recorded — a brand-new
   * installation, an installation older than the watermark itself, or a file
   * that could not be read. `freshInstall` is what tells the first of those
   * three from the other two: it is latched in main at boot, before this launch
   * can create any of the state it is derived from.
   */
  get: (): Promise<
    Result<{ currentVersion: string; lastSeenVersion: string | null; freshInstall: boolean }>
  > => ipcRenderer.invoke('whats-new:get'),

  /** Record a version as announced. Idempotent; last write wins. */
  markSeen: (version: string): Promise<Result<void>> =>
    ipcRenderer.invoke('whats-new:seen', version),
};

/**
 * The file operations the web shell cannot do for itself: three for the chat
 * file browser's rows and right-click menu, plus the folder chooser that
 * "add/open a project" starts from.
 *
 * PROJECT-RELATIVE ON PURPOSE. The three browser operations take `{cwd, rel}`
 * and never an absolute path: main joins them and checks containment before it
 * calls `shell`, so this bridge cannot be used to reveal, open or trash
 * anything outside the project the user has open. There is no `read`, no
 * `write` and no `move` here — only the operations the browser genuinely lacks.
 * `pickFolder` is the one exception to the `{cwd, rel}` shape, because it is
 * how a project is chosen before there is a `cwd` at all; it returns only what
 * the user picked by hand.
 *
 * The renderer FEATURE-DETECTS this (`window.naby?.fsOps`): where it is absent
 * (a plain browser tab), every operation falls back to the local server —
 * open/reveal to `/api/fs-op`'s OS launchers, delete to the server's permanent
 * `/api/fs-op` delete, and the folder chooser to `/api/pick-folder`. The bridge
 * stays preferred where it is visible: `fs:trash` is recoverable where the
 * server's `rm` is not, and main's `absWithin` check runs in a process the page
 * cannot influence.
 */
const fsOps = {
  /** Open the OS file manager with the item selected. */
  reveal: (target: { cwd: string; rel: string }): Promise<Result<void>> =>
    ipcRenderer.invoke('fs:reveal', target),

  /** Hand the file to the OS default application for its extension. Fails as a
   *  Result (never a rejection) when the OS has no handler for it. */
  open: (target: { cwd: string; rel: string }): Promise<Result<void>> =>
    ipcRenderer.invoke('fs:open', target),

  /** Move the item to the OS trash — recoverable, unlike the server's `rm`. */
  trash: (target: { cwd: string; rel: string }): Promise<Result<void>> =>
    ipcRenderer.invoke('fs:trash', target),

  /**
   * Begin an OS drag carrying these files, so they can be dropped into Finder,
   * Explorer, or any other application that takes files.
   *
   * MUST BE CALLED FROM `dragstart`, and it REPLACES the HTML drag rather than
   * accompanying it: once the OS takes the gesture, no in-page drop target sees
   * it. That is why the tree asks for this only when a modifier says the user
   * meant to go outside — the same drag cannot serve both.
   *
   * A LIST, because the tree can drag a multi-selection. Project-relative like
   * its siblings: main joins and contains every path before the OS sees it, and
   * refuses the whole drag if any one of them escapes.
   */
  startDrag: (target: { cwd: string; rels: string[] }): Promise<Result<void>> =>
    ipcRenderer.invoke('fs:startDrag', target),

  /**
   * The OS folder chooser behind "add/open a project" — resolves to the chosen
   * POSIX path, or `null` when the user cancels.
   *
   * NOT PROJECT-RELATIVE, unlike its three siblings: it is how a project gets
   * chosen in the first place, so there is no `cwd` yet to be relative to. It
   * still cannot see anything on its own — the value is whatever the user
   * selected in person, in a panel drawn by the OS.
   *
   * NOT A `Result` EITHER, and deliberately: the caller has exactly one branch
   * ("a folder" or "nothing"), the same `{folder: string | null}` contract the
   * web fallback route answers with. Cancelling is the normal outcome, and a
   * refused call is equally "no folder was chosen" as far as the picker's
   * caller can act on it — so the envelope is unwrapped here rather than
   * pushed onto every call site as a second, undistinguishable branch.
   *
   * `message` is the prompt shown above the panel (macOS only, per Electron).
   * `defaultPath` is the folder it opens at; main validates it and opens at
   * home when it is not an existing absolute directory.
   */
  pickFolder: async (message?: string, defaultPath?: string): Promise<string | null> => {
    const res: Result<string | null> = await ipcRenderer.invoke('fs:pickFolder', {
      message,
      defaultPath,
    });
    return res.ok ? res.value : null;
  },
};

// ---------------------------------------------------------------------------
// OS notifications — the reach the desktop build did not have
// ---------------------------------------------------------------------------
//
// One named function, and it takes NO TEXT. `kind` selects a message from a
// fixed catalogue in the main process, `locale` picks en or ko, and `label` is
// the single variable field (a session title) that main sanitizes and truncates
// before it ever reaches the OS.
//
// THAT SHAPE IS THE POINT. A `notify(title, body)` channel would hand any script
// that achieves execution in the page an OS-drawn banner with this app's name on
// it, saying whatever it liked — the same class of hole the no-`invoke`-helper
// rule at the top of this file exists to prevent. The renderer decides WHETHER
// to notify (only it knows if the user is already looking at that session); it
// does not decide what naby says.
//
// FEATURE-DETECTED by the renderer (`window.naby?.notifications`): in a plain
// browser it is absent and the app falls back to its badge, exactly as before.
const notifications = {
  /** Report ONE finished run. Call it once per run: main keeps the tally and
   *  shows a single banner that REPLACES its predecessor and says how many runs
   *  it stands for, so a phone conversation held over Telegram no longer greets
   *  the user with ten identical banners at unlock. Passing a count from here
   *  instead would be the renderer authoring the sentence.
   *
   *  Resolves `{shown}` — false when the OS refused (notifications off, no
   *  daemon, permission denied), never a rejection. */
  sessionDone: (input: { locale?: 'en' | 'ko'; label?: string; project?: string }): Promise<Result<{ shown: boolean }>> =>
    ipcRenderer.invoke('notify:show', {
      kind: 'session-done',
      locale: input.locale ?? 'en',
      label: input.label ?? '',
      project: input.project ?? '',
    }),
  /** Report ONE turn that is paused on the user (a tool approval or a check-in
   *  question). Same shape and same rules as `sessionDone`, but its own banner:
   *  a run finishing must never overwrite the only notice that something is
   *  blocked waiting for an answer. */
  needsYou: (input: { locale?: 'en' | 'ko'; label?: string; project?: string }): Promise<Result<{ shown: boolean }>> =>
    ipcRenderer.invoke('notify:show', {
      kind: 'needs-you',
      locale: input.locale ?? 'en',
      label: input.label ?? '',
      project: input.project ?? '',
    }),
  /** Settings › General › System notifications. `permission` is what the OS did
   *  with the last banner ('allowed' | 'blocked'), 'unknown' before any, and
   *  'unsupported' where the platform has none — the OS offers no way to ask. */
  state: (): Promise<Result<NotificationStateView>> => ipcRenderer.invoke('notify:state'),
  setEnabled: (on: boolean): Promise<Result<NotificationStateView>> => ipcRenderer.invoke('notify:set-enabled', { on }),
  /** Show the fixed test banner and resolve with what the OS did. */
  test: (locale?: 'en' | 'ko'): Promise<Result<NotificationStateView>> =>
    ipcRenderer.invoke('notify:test', { locale: locale ?? 'en' }),
  openSystemSettings: (): Promise<Result<{ opened: boolean }>> => ipcRenderer.invoke('notify:open-system-settings'),
};

type NotificationStateView = {
  supported: boolean;
  enabled: boolean;
  permission: 'allowed' | 'blocked' | 'unknown' | 'unsupported';
  checkedAt?: number;
  canOpenSystemSettings: boolean;
};

/**
 * Application-menu commands the renderer carries out. Today only Settings
 * (Cmd/Ctrl+,, bound in menu-template.ts so it fires wherever focus is).
 */
const appMenu = {
  /** Subscribe to the Settings menu item. Returns an unsubscriber. */
  onOpenSettings: (fn: () => void): (() => void) => {
    const wrapped = (): void => {
      fn();
    };
    return subscribe('app-menu:open-settings', wrapped);
  },
};

/**
 * Voice input (specs/speech-input.md §3.4). The renderer captures and resamples
 * the microphone itself; this bridge carries PCM to main and text back.
 *
 * `feed` is fire-and-forget (`send`, not `invoke`): twelve 80 ms blocks a second
 * would otherwise each wait on a round trip. Main checks the frame, the stream's
 * owner and the block size; a bad call is dropped, not answered.
 *
 * Events are one channel with a `kind`: `status` (model download progress, to
 * every window), `text` and `error` (to the window that opened the stream).
 */
const speech = {
  status: (): Promise<Result<unknown>> => ipcRenderer.invoke('speech:status'),
  /** macOS: raises the TCC prompt if never answered. Resolves `{mic}`. */
  ensureMic: (): Promise<Result<{ mic: string }>> => ipcRenderer.invoke('speech:ensure-mic'),
  /** Load the engine ahead of the first recording (pointer reached the mic). */
  prewarm: (): Promise<Result<null>> => ipcRenderer.invoke('speech:prewarm'),
  download: (): Promise<Result<unknown>> => ipcRenderer.invoke('speech:download'),
  cancelDownload: (): Promise<Result<null>> => ipcRenderer.invoke('speech:cancel-download'),
  deleteModel: (): Promise<Result<unknown>> => ipcRenderer.invoke('speech:delete-model'),
  start: (opts?: { language?: string; vocabulary?: string[] }): Promise<Result<{ id: string }>> =>
    ipcRenderer.invoke('speech:start', opts ?? {}),
  feed: (id: string, pcm: Float32Array): void => {
    ipcRenderer.send('speech:feed', { id, pcm });
  },
  finish: (id: string): Promise<Result<{ text: string }>> => ipcRenderer.invoke('speech:finish', { id }),
  cancel: (id: string): Promise<Result<null>> => ipcRenderer.invoke('speech:cancel', { id }),
  onEvent: (fn: (event: unknown) => void): (() => void) => {
    const wrapped = (_e: unknown, payload: unknown): void => {
      fn(payload);
    };
    const off = subscribe('speech:event', wrapped);
    // Tell main THIS frame listens: events go only to frames that asked, never
    // to a same-origin frame without this preload (which logs an ipcNative error
    // per message — twelve a second while recording).
    ipcRenderer.send('speech:subscribe');
    return off;
  },
};

/**
 * browser-access R1/R8: open this machine's browser on naby, cut every browser
 * off, and count them. The one-time code never reaches this side — main opens
 * the URL itself.
 */
const browserAccess = {
  open: (): Promise<Result<null>> => ipcRenderer.invoke('browser-access:open'),
  revoke: (): Promise<Result<{ revoked: number }>> => ipcRenderer.invoke('browser-access:revoke'),
  status: (): Promise<Result<{ available: boolean; connected: number }>> =>
    ipcRenderer.invoke('browser-access:status'),
};

/**
 * remote-access (specs/remote-access.md R8, R14, R19, R30): the office PC's
 * Settings → Remote access. Pairing is window-only (R8): the one-time code
 * rides the returned URL/QR to THIS screen and nowhere else. Shapes are
 * `RemoteAccessStatus` / `RemoteDevice` in src/runtime/remote-access.ts.
 */
const remoteAccess = {
  status: (): Promise<Result<unknown>> => ipcRenderer.invoke('remote-access:status'),
  setEnabled: (on: boolean): Promise<Result<unknown>> =>
    ipcRenderer.invoke('remote-access:set-enabled', { on }),
  pairDevice: (): Promise<Result<{ url: string; shortCode: string; expiresAt: number; qrSvg: string }>> =>
    ipcRenderer.invoke('remote-access:pair'),
  cancelPair: (): Promise<Result<null>> => ipcRenderer.invoke('remote-access:cancel-pair'),
  revokeDevice: (id: string): Promise<Result<{ revoked: boolean }>> =>
    ipcRenderer.invoke('remote-access:revoke-device', { id }),
  revokeAllDevices: (): Promise<Result<{ revoked: number }>> =>
    ipcRenderer.invoke('remote-access:revoke-all'),
  setOpenAtLogin: (on: boolean): Promise<Result<{ openAtLogin: boolean }>> =>
    ipcRenderer.invoke('remote-access:set-open-at-login', { on }),
};

contextBridge.exposeInMainWorld('naby', {
  /** Per-launch session token (design §5.4). Required on every request. */
  sessionToken,
  /** `http://127.0.0.1:<ephemeral port>` — the only origin this app talks to. */
  serverOrigin,
  /** Header name, so page code never has to hardcode the wire name. */
  tokenHeader: TOKEN_HEADER,
  /** Resolves to plain data — see NabyResponse. Never a `Response`. */
  fetch: nabyFetch,
  /** F1-04 — key entry and status. No read path, by construction. */
  credentials,
  /** F1-04 — provider profiles and the registry's self-description. */
  providers,
  /** F1-06 — first-run wizard state. */
  onboarding,
  /** F1-09 — auto-update status and controls. */
  updates,
  /** The "what changed" watermark: naby's own version, and the last one this
   *  installation was told about. */
  whatsNew,
  /** CO-05 — DEV-ONLY ChatGPT subscription sign-in. `available:false` unless the
   *  dev seal is open; no read path to the stored tokens. */
  chatgptOauth,
  /** Reveal-in-Finder, open-with-default-app and move-to-trash for the file
   *  browser, all scoped to the open project by a containment check in the main
   *  process. */
  fsOps,
  /** OS notifications, from a fixed catalogue. The renderer picks the message
   *  and supplies one bounded label; it cannot compose the text. */
  notifications,
  /** Application-menu commands (Settings, Cmd/Ctrl+,). */
  appMenu,
  /** Settings → Browser support: open in browser, disconnect browsers. */
  browserAccess,
  /** Settings → Remote access (Tailscale): switch, devices, pairing. */
  remoteAccess,
  /** Voice input: model download, microphone permission, PCM in, text out. */
  speech,
  /** Resolve a File dropped from the OS (Finder/Explorer) to its absolute path.
   *  `File.path` was removed in Electron 32, so this is the only supported way to
   *  recover the on-disk path of a dragged file — used to insert an absolute path
   *  into the chat input and to copy dropped files into the project. Pure passthrough
   *  to `webUtils.getPathForFile`; it reveals only the path of a file the user just
   *  chose to drop, nothing it can enumerate on its own. */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  /** The files Finder / Explorer copied, read from the system clipboard by the
   *  main process — a paste event does not carry them unless they are images
   *  (specs/chat-file-attachments.md §3.1). Synchronous so the paste handler can
   *  decide on the spot; [] when nothing was copied as files. */
  copiedFiles: (): Array<{ path: string; size?: number; modified?: number; folder?: boolean }> => {
    try {
      const v: unknown = ipcRenderer.sendSync('clipboard:copied-files');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  },
});
