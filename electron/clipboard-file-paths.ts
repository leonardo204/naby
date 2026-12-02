// electron/clipboard-file-paths.ts
//
// THE FILES A FILE MANAGER PUT ON THE CLIPBOARD (specs/chat-file-attachments.md §3.1).
//
// Chromium does not hand a paste event the files Finder copied unless they are
// images — the event carries only the names as text (2026-12-02 field check:
// pasting a copied PDF typed "2004win_04.pdf"). The paths are on the system
// clipboard in native formats only the main process can read, so the composer
// asks here, synchronously, while it decides what the paste is:
//
//   all      text/uri-list (file:// URLs)
//   macOS    NSFilenamesPboardType (every copied file, a plist) → public.file-url (first only)
//   Windows  FileNameW (the first file, UTF-16)
//
// Same order and formats Orca reads (stablyai/orca clipboard-copied-file-paths.ts).
// The parsing is pure and kept apart from Electron so it can be checked alone.

import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LIST_MAX_BYTES = 256 * 1024;

export type ClipboardFile = { path: string; size?: number; modified?: number; folder?: boolean };

type Reader = { readBuffer: (format: string) => Buffer };

const XML_ENTITIES: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' };

function decodeXml(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|apos|gt|lt|quot));/g, (_m, dec?: string, hex?: string, name?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : XML_ENTITIES[name ?? ''] ?? '',
  );
}

/** Paths in Finder's legacy filenames plist. */
export function pathsFromFilenamesPlist(plist: string): string[] {
  return Array.from(plist.matchAll(/<string>([^<]*)<\/string>/g), (m) => decodeXml(m[1] ?? '')).filter(Boolean);
}

/** Local paths from file:// URLs (one per line; `#` lines are comments). */
export function pathsFromUriList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.startsWith('file://')) continue;
    try {
      out.push(fileURLToPath(line));
    } catch {
      /* not a local file URL */
    }
  }
  return out;
}

/** The first path of a Windows FileNameW buffer (UTF-16LE, NUL-terminated). */
export function pathFromFileNameW(buf: Buffer): string | null {
  if (buf.length < 2) return null;
  const s = buf.toString('utf16le');
  const end = s.indexOf('\0');
  const p = (end >= 0 ? s.slice(0, end) : s).trim();
  return p || null;
}

function text(reader: Reader, format: string): string {
  try {
    const b = reader.readBuffer(format);
    return b.length > 0 && b.length <= LIST_MAX_BYTES ? b.toString('utf8') : '';
  } catch {
    return '';
  }
}

/** The copied files' paths on this platform, or [] when none. Never throws. */
export function readCopiedFilePaths(reader: Reader, platform: NodeJS.Platform = process.platform): string[] {
  try {
    // Every platform first: Electron exposes the copied files' URLs here (on
    // macOS it is how it names Finder's file URLs — all of them, where
    // public.file-url holds only the first).
    const listedUris = pathsFromUriList(text(reader, 'text/uri-list'));
    if (listedUris.length > 0) return listedUris;
    if (platform === 'darwin') {
      const listed = pathsFromFilenamesPlist(text(reader, 'NSFilenamesPboardType'));
      if (listed.length > 0) return listed;
      const url = text(reader, 'public.file-url').trim();
      return url ? pathsFromUriList(url) : [];
    }
    if (platform === 'win32') {
      const p = pathFromFileNameW(reader.readBuffer('FileNameW'));
      return p ? [p] : [];
    }
    return [];
  } catch {
    return [];
  }
}

/** Each path with what the chip shows (size, folder). Only a path that is gone is dropped. */
export function describeCopiedFiles(paths: readonly string[]): ClipboardFile[] {
  const out: ClipboardFile[] = [];
  for (const path of paths) {
    try {
      const st = statSync(path);
      out.push(st.isDirectory() ? { path, folder: true } : { path, size: st.size, modified: st.mtimeMs });
    } catch (err) {
      // Only a file that is GONE is dropped. A file the process may not stat
      // (macOS privacy-protected folders for a terminal-launched app: EPERM)
      // is still the file the user copied — the chip just has no size.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') out.push({ path });
    }
  }
  return out;
}
