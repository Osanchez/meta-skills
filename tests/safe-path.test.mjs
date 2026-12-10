/**
 * safe-path.test.mjs — containment for caller-supplied file paths.
 *
 * Written against a real hole: /api/candidates/:id/file passed `query.path` straight into
 * join(base, path). join NORMALISES, so `../../../../etc/passwd` resolved cleanly out of the
 * package and the file was served. These cases are that bug, pinned.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveWithin } from '../lib/safe-path.mjs';

const ROOT = '/srv/skills/report-view';

test('accepts paths inside the root', () => {
  assert.equal(resolveWithin(ROOT, 'SKILL.md'), `${ROOT}/SKILL.md`);
  assert.equal(resolveWithin(ROOT, 'references/notes.md'), `${ROOT}/references/notes.md`);
  assert.equal(resolveWithin(ROOT, './SKILL.md'), `${ROOT}/SKILL.md`);
  // Traversal that stays inside is fine — containment, not a ban on "..".
  assert.equal(resolveWithin(ROOT, 'references/../SKILL.md'), `${ROOT}/SKILL.md`);
});

test('refuses traversal out of the root', () => {
  for (const p of ['../secrets', '../../etc/passwd', '../../../../../../etc/passwd', 'a/../../b']) {
    assert.equal(resolveWithin(ROOT, p), null, `${p} must be refused`);
  }
});

test('refuses absolute paths — resolve() would discard the root entirely', () => {
  assert.equal(resolveWithin(ROOT, '/etc/passwd'), null);
  assert.equal(resolveWithin(ROOT, 'C:\\Windows\\win.ini'), null);
});

test('refuses empty, non-string and NUL-bearing input', () => {
  for (const p of ['', null, undefined, 42, {}, 'a\0b']) {
    assert.equal(resolveWithin(ROOT, p), null);
  }
});

test('a sibling directory sharing a name prefix is not "inside"', () => {
  // /srv/skills/report-view-backup must not pass a naive startsWith check against /srv/skills/report-view.
  assert.equal(resolveWithin('/srv/skills/report-view', '../report-view-backup/SKILL.md'), null);
});

test('the root itself resolves, and is contained', () => {
  assert.equal(resolveWithin(ROOT, '.'), ROOT);
});
