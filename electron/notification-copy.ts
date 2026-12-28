// electron/notification-copy.ts
//
// WHAT AN OS NOTIFICATION IS ALLOWED TO SAY — and nothing about how it is shown.
//
// Split out of `notifications.ts` so it imports NOTHING (not even `electron`),
// for the same reason the runtime separates pure rules from IO: the words on a
// banner and the guard on what may become one are decidable without a compositor,
// a notification daemon or a display server, and therefore testable
// (`npm run spike:notify`).
//
// WHY THE WORDS LIVE IN THE MAIN PROCESS AT ALL. Preload's founding rule is one
// named function per channel and no generic escape hatch, precisely so the
// reachable IPC surface is auditable by reading it. A channel that took a title
// and a body would hand any script that achieves execution in the page a
// system-level banner generator — an OS-drawn, app-branded box saying whatever it
// liked. So the renderer picks a KIND from this catalogue and supplies one
// bounded label; it cannot author a sentence.
//
// WHY A COUNT IS COMPUTED HERE AND NOT SENT ACROSS THE BRIDGE. The banner now
// says how many runs finished, and the obvious shortcut — let the renderer pass
// the number — would breach the rule above by degrees: a count is one more field
// the page controls, and "17 conversations finished" is a sentence it authored.
// So the renderer keeps sending exactly one bounded label per finished run, main
// TALLIES those calls (`addRunFinished`), and the tally reaches the words here.
// The reducer lives in this file rather than beside the `Notification` instance
// because it is the part that is decidable without a compositor, and therefore
// the part `npm run spike:notify` can assert.

/**
 * The messages this app is allowed to put on the desktop. An enum, because the
 * renderer picks from it — a string it supplied would be a sentence it authored.
 */
export type NotifyKind = 'session-done' | 'needs-you' | 'teams-message';

/** Every kind, in one place, so the guard below cannot drift from the type. */
export const NOTIFY_KINDS: readonly NotifyKind[] = ['session-done', 'needs-you', 'teams-message'];

/** The two languages the app ships (shared/i18n). Anything else falls back to
 *  English rather than failing: a wrong-language banner is recoverable, no
 *  banner is the bug this feature exists to fix. */
export type NotifyLocale = 'en' | 'ko';

/** Longest label that reaches the OS. A banner truncates anyway; doing it here
 *  means the cut is ours and predictable. */
export const NOTIFY_LABEL_MAX = 80;

/** The catalogue. `title` is fixed; `body` takes the sanitized label (or its own
 *  fallback when there is none) and how many runs the one live banner now stands
 *  for.
 *
 *  ONE finished run must still read like one finished run. The count is not
 *  printed at all when it is 1, because "1 conversations finished" is the tell
 *  that a machine wrote the sentence — and this is the case the user sees most.
 *  Above 1 the banner leads with the number, because THAT is the news; the label
 *  names only the most recent, which is why it is introduced as "latest". */
const COPY: Record<
  NotifyKind,
  Record<NotifyLocale, { title: string; body: (label: string, count: number) => string }>
> = {
  'session-done': {
    // 2026-12-28: "naby / <project> / what it did". The project is the
    // subtitle (bannerLayout), the label is the first sentence of the run's
    // reply, so the body is the news itself rather than "Finished: <the
    // session's first message>".
    en: {
      title: 'naby',
      body: (label, count) => {
        if (count > 1) {
          return label ? `${count} finished — latest: ${label}` : `${count} conversations finished while you were away.`;
        }
        return label || 'A conversation finished while you were away.';
      },
    },
    ko: {
      title: '나비 알림',
      body: (label, count) => {
        if (count > 1) {
          return label ? `작업 ${count}개가 끝났어요 — 마지막: ${label}` : `자리를 비운 사이에 작업 ${count}개가 끝났어요.`;
        }
        return label || '자리를 비운 사이에 작업이 끝났어요.';
      },
    },
  },
  // A turn is PAUSED on the user: a tool approval or a check-in question. This
  // is a different promise from 'session-done' — nothing finished; something is
  // waiting, and it will time out if nobody answers — so it gets its own banner
  // (its own OS identifier) rather than being folded into the finished count.
  'needs-you': {
    en: {
      title: 'naby needs your answer',
      body: (label, count) => {
        if (count > 1) {
          return label
            ? `${count} conversations are waiting for you — latest: ${label}`
            : `${count} conversations are waiting for your answer.`;
        }
        return label ? `Waiting for you: ${label}` : 'A conversation is waiting for your answer.';
      },
    },
    ko: {
      title: '나비가 답을 기다려요',
      body: (label, count) => {
        if (count > 1) {
          return label
            ? `대화 ${count}개가 답을 기다려요 — 마지막: ${label}`
            : `대화 ${count}개가 답을 기다려요.`;
        }
        return label ? `확인이 필요해요: ${label}` : '확인이 필요한 대화가 있어요.';
      },
    },
  },
  // A Teams message the user has MISSED (teams-graph §8.2). The label is
  // "sender · chat: first words" — someone else's text, so the title is fixed
  // and the sender always comes first; the main side sanitizes it like any label.
  'teams-message': {
    en: {
      title: 'Missed Teams message',
      body: (label, count) => {
        if (count > 1) return label ? `${count} missed messages — latest: ${label}` : `${count} Teams messages are still unread.`;
        return label || 'A Teams message is still unread.';
      },
    },
    ko: {
      title: '놓친 Teams 메시지',
      body: (label, count) => {
        if (count > 1) return label ? `놓친 메시지 ${count}개 — 마지막: ${label}` : `아직 안 읽은 Teams 메시지가 ${count}개 있어요.`;
        return label || '아직 안 읽은 Teams 메시지가 있어요.';
      },
    },
  },
};

/**
 * What the ONE live banner currently stands for: how many runs have finished
 * since the user last saw it, and what to call the most recent of them.
 *
 * The main process keeps exactly one of these, next to the one `Notification`
 * instance, because that is the only place it can live — the renderer cannot
 * hold a `Notification`, and a count kept per-window would restart every time a
 * window closed.
 */
export interface RunsFinishedState {
  /** Runs finished since the last reset. 0 means there is nothing to show. */
  count: number;
  /** The most recent run's already-sanitized label. May be empty. */
  label: string;
}

/** Nothing has finished — the state after a reset, and before the first run. */
export const NO_RUNS_FINISHED: RunsFinishedState = { count: 0, label: '' };

/**
 * Fold one more finished run into the live banner's state.
 *
 * THE NEWEST LABEL WINS, including when it is empty. The copy above calls the
 * label "latest", so carrying a previous run's title forward would make the
 * banner name the wrong conversation — a banner that is quietly wrong is worse
 * than one that falls back to counting.
 *
 * Returns a NEW object; the caller decides when to adopt it, exactly as
 * `rememberStatuses` does on the renderer side.
 */
export function addRunFinished(
  state: RunsFinishedState,
  label: string,
): RunsFinishedState {
  return { count: asNotifyCount(state.count + 1), label };
}

/** Whether this state has anything to put on screen. */
export function hasRunsToReport(state: RunsFinishedState): boolean {
  return state.count > 0;
}

/** Clamp whatever arrives to a whole, positive, sayable number of runs. Main
 *  owns the tally so this should never fire — but a banner reading "NaN
 *  conversations finished" would be an OS-drawn box with this app's name on it,
 *  and the cost of not being able to produce one is a single `Math` call. */
export function asNotifyCount(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 1;
  return n < 1 ? 1 : n;
}

/**
 * Make a label safe to hand to the OS: no control characters, no newlines, one
 * run of spaces, bounded length.
 *
 * THE LABEL IS TREATED AS HOSTILE, because it is model- and user-authored text.
 * A raw newline in a banner is a second line the app did not write; a bidi
 * override is a line that reads backwards. A notification is not a place to
 * render content, it is a place to NAME it.
 */
export function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const flat = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= NOTIFY_LABEL_MAX) return flat;
  return `${flat.slice(0, NOTIFY_LABEL_MAX - 1)}…`;
}

/** Narrow whatever crossed the bridge to a locale we have words for. */
export function asNotifyLocale(raw: unknown): NotifyLocale {
  return raw === 'ko' ? 'ko' : 'en';
}

/** Whether a value names a message in the catalogue. An unknown kind is a
 *  REFUSAL upstream, not a fallback: falling back would let a caller reach the
 *  catalogue by guessing. */
export function isNotifyKind(raw: unknown): raw is NotifyKind {
  return typeof raw === 'string' && (NOTIFY_KINDS as readonly string[]).includes(raw);
}

/** The exact strings a given request produces. Pure — the whole point is that
 *  this is decidable without an OS.
 *
 *  `count` is REQUIRED rather than defaulted to 1: every call site now has a
 *  tally to hand over, and a default would let a new one silently render the
 *  singular sentence for a banner standing in for ten runs. */
export function notificationCopy(
  kind: NotifyKind,
  locale: NotifyLocale,
  label: string,
  count: number,
): { title: string; body: string } {
  const entry = COPY[kind][locale];
  return { title: entry.title, body: entry.body(label, asNotifyCount(count)) };
}

/**
 * Where the project goes on the banner (2026-12-28: banners are per project).
 *
 * macOS has a subtitle line, so the banner reads title / project / body —
 * "나비 알림 / job-manager / 담당 선정 기능을 배포했습니다." Windows and Linux
 * have none; there the project is the body's first line, written by us (the
 * label itself can never carry a newline: `sanitizeLabel`). No project — a
 * conversation outside any folder — leaves the banner as it was. Pure.
 */
export function bannerLayout(
  copy: { title: string; body: string },
  project: string,
  platform: string,
): { title: string; subtitle?: string; body: string } {
  if (!project) return copy;
  if (platform === 'darwin') return { title: copy.title, subtitle: project, body: copy.body };
  return { title: copy.title, body: `${project}\n${copy.body}` };
}

// ---------------------------------------------------------------------------
// Settings › General › System notifications
// ---------------------------------------------------------------------------
//
// THE OS DOES NOT SAY WHETHER IT ALLOWS US. Electron has no call that reads the
// macOS (or Windows) notification permission. What it does have is the outcome of
// a real banner: `show` when the OS drew it, `failed` when it refused. So the
// status in Settings is "what the OS did the last time naby tried", with the time,
// and a test banner is how the user asks again.

/** What the OS did with the last banner naby tried to show. */
export type NotifyPermission = 'allowed' | 'blocked' | 'unknown' | 'unsupported';

/** The user's switch and the last outcome, as stored in userData/notifications.json. */
export interface NotifyPrefs {
  enabled: boolean;
  last?: { result: 'allowed' | 'blocked'; at: number };
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = { enabled: true };

/** Read the stored prefs. Anything unreadable is the default: notifications on,
 *  nothing known — a broken file must not silence the app. */
export function parseNotifyPrefs(raw: unknown): NotifyPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTIFY_PREFS };
  const r = raw as Record<string, unknown>;
  const enabled = typeof r.enabled === 'boolean' ? r.enabled : true;
  const l = r.last as Record<string, unknown> | undefined;
  const last =
    l && (l.result === 'allowed' || l.result === 'blocked') && typeof l.at === 'number' && Number.isFinite(l.at)
      ? { result: l.result as 'allowed' | 'blocked', at: l.at as number }
      : undefined;
  return last ? { enabled, last } : { enabled };
}

/** The test banner. Fixed text like every other kind; not reachable from `notify:show`. */
export const TEST_NOTIFY_COPY: Record<NotifyLocale, { title: string; body: string }> = {
  en: { title: 'naby notifications work', body: 'This is how naby lets you know when work finishes or needs you.' },
  ko: { title: '나비 알림이 잘 와요', body: '작업이 끝나거나 확인이 필요할 때 이렇게 알려 드려요.' },
};

/** Where the OS keeps this app's notification switch, or undefined when there is
 *  no page to open (Linux desktops differ too much to guess). */
export function systemNotifySettingsUrl(platform: string, bundleId: string): string | undefined {
  if (platform === 'darwin') {
    return `x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${encodeURIComponent(bundleId)}`;
  }
  if (platform === 'win32') return 'ms-settings:notifications';
  return undefined;
}
