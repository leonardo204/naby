#!/usr/bin/env node
// scripts/merge-mac-feed.mjs — one macOS update feed for two architectures.
//
// usage: node scripts/merge-mac-feed.mjs <arm64 latest-mac.yml> <x64 latest-mac.yml> > latest-mac.yml
//
// WHY. The Apple Silicon and Intel builds run on different runners, and each
// electron-builder run writes its own latest-mac.yml listing only its own files.
// Whichever is uploaded last would win, and the other architecture's users
// would be offered the wrong build (or none). electron-updater's MacUpdater
// reads ONE feed and picks by file name: on an arm64 Mac it prefers files whose
// name contains "arm64"; on an Intel Mac it drops those. So the right feed is
// simply both file lists in one document.
//
// The top-level `path` / `sha512` (legacy single-file fields) stay the arm64
// build's: that is what every installed copy has been reading so far, and no
// Intel install predates this feed.
//
// NO DEPENDENCIES on purpose: the job that runs this has no `npm ci`. The feed
// is a small fixed shape written by electron-builder, read here line by line
// and checked strictly; anything unexpected fails the job rather than
// publishing a feed we did not understand.

import { readFileSync } from 'node:fs';

function fail(msg) {
  console.error(`[merge-mac-feed] ${msg}`);
  process.exit(1);
}

/** Parse electron-builder's latest-mac.yml: top-level scalars plus `files`. */
export function parseFeed(text, label) {
  const top = new Map();
  const files = [];
  let inFiles = false;
  let current;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    let m;
    if ((m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(raw))) {
      inFiles = m[1] === 'files' && m[2] === '';
      current = undefined;
      if (!inFiles) top.set(m[1], m[2]);
      continue;
    }
    if (!inFiles) fail(`${label}: unexpected line outside files: ${raw}`);
    if ((m = /^ {2}- ([A-Za-z0-9_]+):\s*(.*)$/.exec(raw))) {
      current = new Map([[m[1], m[2]]]);
      files.push(current);
      continue;
    }
    if ((m = /^ {4}([A-Za-z0-9_]+):\s*(.*)$/.exec(raw)) && current) {
      current.set(m[1], m[2]);
      continue;
    }
    fail(`${label}: unexpected line in files: ${raw}`);
  }
  if (!top.has('version')) fail(`${label}: no version`);
  if (files.length === 0) fail(`${label}: no files`);
  for (const f of files) {
    for (const key of ['url', 'sha512', 'size']) {
      if (!f.get(key)) fail(`${label}: a file entry has no ${key}`);
    }
  }
  return { top, files };
}

const unquote = (v) => v.replace(/^['"]|['"]$/g, '');

export function mergeFeeds(armText, x64Text) {
  const arm = parseFeed(armText, 'arm64 feed');
  const x64 = parseFeed(x64Text, 'x64 feed');
  const armVersion = unquote(arm.top.get('version'));
  const x64Version = unquote(x64.top.get('version'));
  if (armVersion !== x64Version) fail(`version mismatch: arm64 ${armVersion}, x64 ${x64Version}`);
  const isArm = (f) => unquote(f.get('url')).includes('arm64');
  if (!arm.files.every(isArm)) fail('the arm64 feed lists a file without "arm64" in its name');
  // Keep only x64 entries from the Intel feed; an arm64 name there would mean
  // the Intel job built the wrong architecture.
  if (x64.files.some(isArm)) fail('the x64 feed lists an arm64 file — the Intel job built the wrong architecture');
  const urls = new Set();
  for (const f of [...arm.files, ...x64.files]) {
    const url = unquote(f.get('url'));
    if (urls.has(url)) fail(`duplicate file in the merged feed: ${url}`);
    urls.add(url);
  }

  const lines = [];
  for (const [key, value] of arm.top) {
    if (key === 'version') {
      lines.push(`version: ${value}`);
      lines.push('files:');
      for (const f of [...arm.files, ...x64.files]) {
        let first = true;
        for (const [k, v] of f) {
          lines.push(`${first ? '  - ' : '    '}${k}: ${v}`);
          first = false;
        }
      }
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [armPath, x64Path] = process.argv.slice(2);
  if (!armPath || !x64Path) fail('usage: merge-mac-feed.mjs <arm64 latest-mac.yml> <x64 latest-mac.yml>');
  process.stdout.write(mergeFeeds(readFileSync(armPath, 'utf8'), readFileSync(x64Path, 'utf8')));
}
