/**
 * versions.test.mjs — reading a version out of `--version` output.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickVersion, collectVersions } from '../lib/versions.mjs';

test('pickVersion reads the version out of typical --version output', () => {
  assert.equal(pickVersion('2.1.311 (Claude Code)'), '2.1.311');
  assert.equal(pickVersion('git version 2.43.0'), '2.43.0');
  assert.equal(pickVersion('Python 3.12.3'), '3.12.3');
  assert.equal(pickVersion('v24.19.0'), '24.19.0');
  assert.equal(pickVersion('no version here'), null);
});

test('the version list has no Claude Code or Kiro row: meta-skills no longer runs either', async () => {
  const { items } = await collectVersions({ fresh: true });
  assert.ok(!items.some((i) => i.id === 'claude-code' || i.id === 'kiro-cli'));
  assert.ok(items.some((i) => i.id === 'node'));
});
