/**
 * git-labels.test.mjs — the "last changed" field must never assert an author it does not have.
 *
 * The field answers "who last changed this file" from git history. Three states have to stay
 * distinguishable, and the failure mode is the same one this whole system exists to catch: a
 * confident, plausible, wrong answer. Crediting an uncommitted edit to the previous committer is
 * exactly that — the name is real, the claim is false, and nothing on screen says so.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relTime, lastChangedLabel, lastChangedTitle, lastChangedHint } from '../web/app/src/gitLabels.js';

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();

test('a committed file reports who and when, as a real timestamp', () => {
  const label = lastChangedLabel({ sha: 'abc1234', date: iso(3), author: 'Ada Lovelace', subject: 'x', uncommitted: false });
  assert.match(label, /^Ada Lovelace · \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
});

test('an uncommitted change is NOT credited to the previous committer', () => {
  // The whole point of the flag. `author` here is whoever made the change BEFORE this one.
  const label = lastChangedLabel({ sha: 'abc1234', date: iso(9), author: 'Ada Lovelace', subject: 'x', uncommitted: true });
  assert.match(label, /^uncommitted/);
  assert.ok(!/·\s*\d{4}-/.test(label), 'the stale commit date must not be shown as the change date');
  assert.match(label, /was Ada Lovelace/, 'the previous author is still offered, plainly labelled as previous');
});

test('an untracked file has no author to offer and does not invent one', () => {
  assert.equal(lastChangedLabel({ sha: null, date: null, author: null, subject: null, uncommitted: true }), 'uncommitted');
});

test('no git entry renders NOTHING — an unanswerable field must not read as an empty one', () => {
  // The staged draft in the review queue lives outside a repo, so this is its normal state.
  assert.equal(lastChangedLabel(null), '');
  assert.equal(lastChangedLabel(undefined), '');
  assert.equal(lastChangedLabel({ sha: null, date: null, author: null, uncommitted: false }), '');
});

test('the tooltip falls back to the bare path when there is nothing to add', () => {
  assert.equal(lastChangedTitle('tests/foo.md', null), 'tests/foo.md');
  const t = lastChangedTitle('tests/foo.md', { sha: 'abc1234', date: iso(1.5), author: 'Ada', subject: 'PROJ-1: x', uncommitted: false });
  assert.match(t, /^tests\/foo\.md\n/);
  assert.match(t, /Last changed: Ada · \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+/);
  assert.match(t, /abc1234 PROJ-1: x/);
});

test('the tooltip does not offer a commit for a change that has none', () => {
  const t = lastChangedTitle('tests/foo.md', { sha: 'abc1234', date: iso(1), author: 'Ada', subject: 'old', uncommitted: true });
  assert.ok(!/abc1234/.test(t), 'the last COMMIT is not the change being described');
  assert.match(lastChangedHint({ uncommitted: true }), /since the last commit/);
});

test('relTime is a real timestamp and never renders a bad date as a number', () => {
  assert.equal(relTime(null), '');
  assert.equal(relTime('not-a-date'), '');
  assert.match(relTime(iso(45)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  assert.doesNotMatch(relTime(iso(800)), /ago/);
});
