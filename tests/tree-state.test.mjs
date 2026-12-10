/**
 * tree-state.test.mjs — a folder the user collapsed must STAY collapsed.
 *
 * The bug: revealing the open file's ancestors was computed inline on every render and passed down
 * as the collapsed set, so it overrode the user's own clicks. Any ancestor of the open file could
 * not be collapsed — the chevron updated state, the next render undid it, and the folder sprang
 * back open with nothing on screen to say why. Invisible with a file open at the package root
 * (nothing is an ancestor), which is the default; it appeared the moment you opened a file inside
 * a folder, i.e. the normal case.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revealAncestors, toggleCollapsed } from '../web/app/src/treeState.js';

test('a collapse after the reveal is the users decision and is not undone', () => {
  const afterOpen = revealAncestors(new Set(), 'tests/fixtures/foo/positive/x.sql');
  assert.equal(toggleCollapsed(afterOpen, 'tests').has('tests'), true);
});

test('reveal is unconditional — WHEN it is called is the whole contract', () => {
  // Stated because the failed first draft of this test assumed otherwise. Calling it again with an
  // unchanged open path re-opens a folder the user just closed, which IS the original bug; the
  // function is not what prevents that, the effect's `[openPath]` dependency is. The source-level
  // guard for that lives in web-view-imports.test.mjs, because nothing here can see a render.
  const collapsed = toggleCollapsed(new Set(), 'tests');
  assert.equal(revealAncestors(collapsed, 'tests/a.md').has('tests'), false);
});

test('opening a file inside a collapsed folder still reveals it', () => {
  // The behaviour the reveal exists for — a deep link or a scaffolded test must not land selected
  // inside a closed folder.
  const collapsed = new Set(['tests', 'tests/fixtures']);
  const next = revealAncestors(collapsed, 'tests/fixtures/foo/positive/x.sql');
  assert.equal(next.has('tests'), false);
  assert.equal(next.has('tests/fixtures'), false);
  assert.equal(next.has('tests/fixtures/foo'), false, 'every ancestor, not just the first');
});

test('an unrelated collapsed folder is left alone', () => {
  const next = revealAncestors(new Set(['assets', 'tests']), 'tests/a.md');
  assert.deepEqual([...next], ['assets']);
});

test('reveal returns the SAME set when nothing changed — it feeds a setState updater', () => {
  // A fresh Set every call is a state change every call, which is a render loop.
  const collapsed = new Set(['assets']);
  assert.equal(revealAncestors(collapsed, 'SKILL.md'), collapsed, 'a root file has no ancestors');
  assert.equal(revealAncestors(collapsed, 'tests/a.md'), collapsed, 'ancestor already expanded');
  assert.equal(revealAncestors(collapsed, null), collapsed, 'nothing open');
});

test('toggle is its own inverse and does not mutate the input', () => {
  const before = new Set(['assets']);
  const closed = toggleCollapsed(before, 'tests');
  assert.deepEqual([...before], ['assets'], 'the previous state is untouched');
  assert.equal(closed.has('tests'), true);
  assert.equal(toggleCollapsed(closed, 'tests').has('tests'), false);
});
