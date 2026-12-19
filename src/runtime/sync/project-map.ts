// src/runtime/sync/project-map.ts
//
// PROJECT COMMON IDS (skill-hub-sync §5.5). A project is a folder path on each
// device; across devices it is a common id:
//
//   * GIT: derived from the normalized remote and the path inside the repo, so
//     two devices that opened the same repository before ever syncing still
//     meet as one project. SSH and HTTPS spellings of a remote are the same.
//   * EVERYTHING ELSE (chat-only projects included): a random id minted once.
//     A matching folder name or title never merges two projects.

import { randomUUID } from 'node:crypto';
import { sha256Hex } from './crypto.js';

/**
 * `git@github.com:Org/Repo.git`, `ssh://git@github.com/Org/Repo`,
 * `https://user:pw@GitHub.com/Org/Repo.git/` → `github.com/org/repo`.
 * Lowercased whole: hosting services treat owner and name case-insensitively.
 */
export function normalizeGitRemote(url: string): string | undefined {
  let s = url.trim();
  if (!s) return undefined;
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(s);
  if (scp) s = `${scp[1]}/${scp[2]}`;
  else {
    s = s.replace(/^[a-z+]+:\/\//i, '');
    s = s.replace(/^[^@/]+@/, '');
  }
  s = s.replace(/:\d+(?=\/)/, '');
  s = s.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!s.includes('/')) return undefined;
  return s.toLowerCase();
}

/**
 * A remote another device can clone (plan-naby 2.3b), or undefined. Only the
 * network forms git clones from a URL — https, ssh, git, and scp-style
 * `user@host:path`; a local path or `file://` means nothing elsewhere, and
 * transport helpers (`ext::`) are never passed on. Credentials in an http(s)
 * URL (`https://user:token@host/…`) are removed, and an ssh password with
 * them; the ssh user name (`git@`) stays, it is not a secret.
 */
export function cloneableGitUrl(url: string): string | undefined {
  const s = url.trim();
  if (!s || s.startsWith('-') || /\s/.test(s)) return undefined;
  if (/^[^@/:\s]+@[^:/\s]+:[^/].*$/.test(s) && !s.includes('://')) return s;
  const m = /^(https?|ssh|git):\/\/(?:([^@/]*)@)?([^/@]+\/.+)$/i.exec(s);
  if (!m) return undefined;
  const scheme = m[1]!.toLowerCase();
  const user = m[2];
  const rest = m[3]!;
  if (scheme === 'ssh' && user && !user.includes(':')) return `ssh://${user}@${rest}`;
  return `${scheme}://${rest}`;
}

export function gitCommonId(normalizedRemote: string, relPath: string): string {
  const rel = relPath.replace(/\\/g, '/').replace(/^\.?\/*/, '').replace(/\/+$/, '');
  return `git:${sha256Hex(`${normalizedRemote}|${rel}`).slice(0, 32)}`;
}

export function randomCommonId(): string {
  return `r:${randomUUID()}`;
}
