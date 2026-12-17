// node --test scripts/release-draft.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planDraft } from './release-draft.mjs';

const r = (id, tag, draft) => ({ id, tag_name: tag, draft });

test('no release for the tag: create the one draft', () => {
  assert.deepEqual(planDraft([r(1, 'v1.0.0', false)], 'v1.1.0'), { action: 'create' });
});

test('one draft for the tag: reuse it (a re-run, or electron-builder got there first)', () => {
  assert.deepEqual(planDraft([r(7, 'v1.1.0', true), r(1, 'v1.0.0', false)], 'v1.1.0'), { action: 'reuse', id: 7 });
});

test('several drafts for the tag (the v1.57.0 race): stop and name them', () => {
  const p = planDraft([r(7, 'v1.1.0', true), r(8, 'v1.1.0', true), r(9, 'v1.1.0', true)], 'v1.1.0');
  assert.equal(p.action, 'error');
  assert.match(p.reason, /3 draft releases exist for v1\.1\.0 \(ids 7, 8, 9\)/);
});

test('already published: never upload into it', () => {
  const p = planDraft([r(5, 'v1.1.0', false)], 'v1.1.0');
  assert.equal(p.action, 'error');
  assert.match(p.reason, /already published/);
});
