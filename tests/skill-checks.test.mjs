/**
 * skill-checks.test.mjs — re-running ONE check, and reporting it against its own last run.
 *
 * The behaviour worth protecting is not "the number is right" (skill-eval owns that) but the two
 * ways a before/after can lie: a first run must not render as "unchanged", and a check whose id
 * does not exist must fail loudly rather than return a plausible-looking miss.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from '../lib/paths.mjs';
import { computeChecks, runCheck, runGroup, listChecks, CHECK_GROUPS } from '../lib/skill-checks.mjs';

const NAME = 'zz-check-fixture';
const DIR = join(SKILLS_DIR, NAME);

function writeSkill(body) {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, 'SKILL.md'), `---
name: ${NAME}
description: |
  A fixture skill used only by the skill-checks tests. It exists to be edited between two runs of
  the same check so the before/after path has something real to compare. Triggers on nothing.
metadata:
  skillport:
    category: release
    tags: [fixture, testing]
---

${body}
`);
}

test.afterEach(() => rmSync(DIR, { recursive: true, force: true }));

test('every check carries a stable id and a group the UI knows how to scale', () => {
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  const rows = computeChecks(NAME);
  assert.ok(rows.length > 10, 'the free tiers are all enumerated');
  for (const r of rows) {
    assert.ok(r.id, 'every row is addressable');
    assert.ok(CHECK_GROUPS[r.group], `${r.id} is in a known group`);
    // `pass` must be derivable without knowing whether 1 means a point or a boolean.
    assert.ok(['boolean', 'object'].includes(typeof r.pass), `${r.id} states pass/fail or null`);
  }
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'no id appears twice');
});

test('the first run of a check reports no comparison, rather than "unchanged"', () => {
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  const r = runCheck(NAME, 'rubric.actionability');
  assert.equal(r.previous, null, 'nothing was measured before');
  assert.equal(r.delta, null, 'so there is no delta — not a zero');
  assert.equal(r.changed, null, 'and "changed" is unknown, not false');
});

test('a second run reports the delta against the first, and picks up an edit on disk', () => {
  // One numbered heading and a fenced block scores 1: some ordered structure, but under the bar.
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  const before = runCheck(NAME, 'rubric.actionability');
  assert.equal(before.check.value, 1);

  // Three numbered headings clears it. The check must read the FILE, not a cached evaluation.
  writeSkill('# Fixture\n\n## 1. First\n\n```bash\necho hi\n```\n\n## 2. Second\n\n## 3. Third\n');
  const after = runCheck(NAME, 'rubric.actionability');
  assert.equal(after.check.value, 2, 'the edit was picked up');
  assert.equal(after.previous.value, 1, 'and the previous run is reported');
  assert.equal(after.delta, 1);
  assert.equal(after.changed, true);
});

test('an unchanged re-run says so without inventing movement', () => {
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  runCheck(NAME, 'rubric.example');
  const again = runCheck(NAME, 'rubric.example');
  assert.equal(again.changed, false);
  assert.equal(again.delta, 0, 'a real zero, because there IS a previous measurement');
});

test('an unknown check id is an error, never a quiet miss', () => {
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  assert.throws(() => runCheck(NAME, 'rubric.nonsense'), /no such check/);
  assert.throws(() => runGroup(NAME, 'nonsense'), /no such check group/);
  assert.throws(() => computeChecks('zz-not-a-skill'), /no such skill/);
});

test('a group re-run covers exactly that group, and listChecks reports the last run', () => {
  writeSkill('# Fixture\n\n## 1. Do the thing\n\n```bash\necho hi\n```\n');
  const { results } = runGroup(NAME, 'rubric');
  assert.equal(results.length, computeChecks(NAME).filter((r) => r.group === 'rubric').length);
  assert.ok(results.every((r) => r.check.group === 'rubric'), 'nothing outside the group ran');

  const listed = listChecks(NAME);
  const one = listed.checks.find((c) => c.id === 'rubric.scope');
  assert.ok(one.lastRun?.at, 'a re-run is remembered');
  const untouched = listed.checks.find((c) => c.group === 'structure');
  assert.equal(untouched.lastRun, null, 'and a check in another group was not silently stamped');
});
