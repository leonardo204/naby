// node --test scripts/merge-mac-feed.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeFeeds, parseFeed } from './merge-mac-feed.mjs';

const feed = (version, files, date = "'2026-12-15T02:48:34.321Z'") =>
  [
    `version: ${version}`,
    'files:',
    ...files.flatMap(([url, sha, size]) => [`  - url: ${url}`, `    sha512: ${sha}`, `    size: ${size}`]),
    `path: ${files[0][0]}`,
    `sha512: ${files[0][1]}`,
    `releaseDate: ${date}`,
    '',
  ].join('\n');

const ARM = feed('1.52.0', [
  ['Naby-1.52.0-arm64-mac.zip', 'A1==', 10],
  ['Naby-1.52.0-arm64.dmg', 'A2==', 11],
]);
const X64 = feed('1.52.0', [
  ['Naby-1.52.0-mac.zip', 'X1==', 20],
  ['Naby-1.52.0.dmg', 'X2==', 21],
]);

test('both architectures end up in one feed; the legacy path stays arm64', () => {
  const merged = parseFeed(mergeFeeds(ARM, X64), 'merged');
  assert.deepEqual(
    merged.files.map((f) => f.get('url')),
    ['Naby-1.52.0-arm64-mac.zip', 'Naby-1.52.0-arm64.dmg', 'Naby-1.52.0-mac.zip', 'Naby-1.52.0.dmg'],
  );
  assert.equal(merged.top.get('path'), 'Naby-1.52.0-arm64-mac.zip');
  assert.equal(merged.top.get('sha512'), 'A1==');
});

test("electron-updater's arch filter then picks the right zip on each Mac", () => {
  // The same rule as MacUpdater.filterFilesForArch.
  const files = parseFeed(mergeFeeds(ARM, X64), 'merged').files.map((f) => f.get('url'));
  const isArm = (u) => u.includes('arm64');
  const forArm = files.filter(isArm).find((u) => u.endsWith('.zip'));
  const forIntel = files.filter((u) => !isArm(u)).find((u) => u.endsWith('.zip'));
  assert.equal(forArm, 'Naby-1.52.0-arm64-mac.zip');
  assert.equal(forIntel, 'Naby-1.52.0-mac.zip');
});

function runCli(a, b) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  writeFileSync(join(dir, 'a.yml'), a);
  writeFileSync(join(dir, 'b.yml'), b);
  return spawnSync(process.execPath, [new URL('./merge-mac-feed.mjs', import.meta.url).pathname, join(dir, 'a.yml'), join(dir, 'b.yml')], {
    encoding: 'utf8',
  });
}

test('refuses an Intel feed that lists arm64 files (wrong architecture built)', () => {
  const r = runCli(ARM, ARM);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /wrong architecture/);
});

test('refuses feeds of different versions', () => {
  const r = runCli(ARM, X64.replace('version: 1.52.0', 'version: 1.51.2'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /version mismatch/);
});

test('refuses a feed shape it does not understand', () => {
  const r = runCli(ARM, `${X64}weird:\n  nested: thing\n`);
  assert.notEqual(r.status, 0);
});
