// electron/notification-settings.ts
//
// SETTINGS › GENERAL › SYSTEM NOTIFICATIONS — the user's switch, what the OS did
// with the last banner, a test banner, and the OS page that allows them.
//
// Kept apart from notifications.ts, whose rules (one construction site for the
// real banners, no platform branch) this file would break: the test banner is a
// second construction, and the OS settings page differs per platform.
//
// THE OS DOES NOT SAY WHETHER IT ALLOWS US. Electron has no call that reads the
// notification permission. A real banner's outcome is the only signal — `show`
// when drawn, `failed` when refused — so the status is "what happened last time",
// with the time, and the test banner is how the user asks again.
//
// The switch and the outcome live in one small file in userData: this process
// decides every banner and has no database of its own.

import { app, Notification, shell } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_NOTIFY_PREFS,
  TEST_NOTIFY_COPY,
  parseNotifyPrefs,
  systemNotifySettingsUrl,
  type NotifyLocale,
  type NotifyPermission,
  type NotifyPrefs,
} from './notification-copy.js';

const PREFS_FILE = 'notifications.json';
/** The packaged app's bundle id (electron-builder.yml `appId`). */
const BUNDLE_ID = 'dev.naby.app';
/** How long the test waits for the OS to say yes or no. */
const TEST_TIMEOUT_MS = 5_000;

let prefsCache: NotifyPrefs | undefined;

function prefsPath(): string {
  return join(app.getPath('userData'), PREFS_FILE);
}

/** The switch and the last outcome. Never throws: unreadable is the default (on). */
export function readNotifyPrefs(): NotifyPrefs {
  if (prefsCache) return prefsCache;
  try {
    prefsCache = parseNotifyPrefs(JSON.parse(readFileSync(prefsPath(), 'utf8')));
  } catch {
    prefsCache = { ...DEFAULT_NOTIFY_PREFS };
  }
  return prefsCache;
}

function writePrefs(next: NotifyPrefs): void {
  prefsCache = next;
  try {
    writeFileSync(prefsPath(), JSON.stringify(next));
  } catch {
    // Kept in memory for this run; a read-only userData is not worth an error.
  }
}

/** What the OS just did with a banner. Never throws. */
export function recordNotifyOutcome(result: 'allowed' | 'blocked'): void {
  try {
    writePrefs({ ...readNotifyPrefs(), last: { result, at: Date.now() } });
  } catch {
    /* never break a banner over its bookkeeping */
  }
}

export interface NotificationState {
  supported: boolean;
  enabled: boolean;
  permission: NotifyPermission;
  checkedAt?: number;
  /** Whether "Open system settings" has a page to open on this platform. */
  canOpenSystemSettings: boolean;
}

export function notificationState(): NotificationState {
  let supported = false;
  try {
    supported = Notification.isSupported();
  } catch {
    supported = false;
  }
  const prefs = readNotifyPrefs();
  return {
    supported,
    enabled: prefs.enabled,
    permission: !supported ? 'unsupported' : (prefs.last?.result ?? 'unknown'),
    ...(prefs.last ? { checkedAt: prefs.last.at } : {}),
    canOpenSystemSettings: systemNotifySettingsUrl(process.platform, BUNDLE_ID) !== undefined,
  };
}

/** Flip the switch. The caller takes back a pending banner when it goes off. */
export function setNotificationsEnabled(on: boolean): NotificationState {
  writePrefs({ ...readNotifyPrefs(), enabled: on });
  return notificationState();
}

/** Held so the test banner is not garbage-collected before the OS answers. */
let testLive: Notification | undefined;

/**
 * Show the fixed test banner and report what the OS did with it: 'allowed' when
 * it was drawn, 'blocked' when it was refused, unchanged when neither arrived in
 * time. Shown even when the switch is off — the user asked for this one.
 */
export function testNotification(locale: NotifyLocale): Promise<NotificationState> {
  return new Promise((resolve) => {
    try {
      if (!Notification.isSupported()) return resolve(notificationState());
      const { title, body } = TEST_NOTIFY_COPY[locale];
      try {
        testLive?.close();
      } catch {
        /* already gone */
      }
      const n = new Notification({ id: 'naby.test', title, body, silent: false });
      let done = false;
      const finish = (result?: 'allowed' | 'blocked') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (result) recordNotifyOutcome(result);
        resolve(notificationState());
      };
      const timer = setTimeout(() => finish(), TEST_TIMEOUT_MS);
      timer.unref?.();
      n.once('show', () => finish('allowed'));
      n.once('failed', () => finish('blocked'));
      n.show();
      testLive = n;
    } catch {
      resolve(notificationState());
    }
  });
}

/** Open the OS page where this app's notifications are allowed. False when there
 *  is none to open. */
export async function openSystemNotificationSettings(): Promise<boolean> {
  const url = systemNotifySettingsUrl(process.platform, BUNDLE_ID);
  if (!url) return false;
  await shell.openExternal(url);
  return true;
}
