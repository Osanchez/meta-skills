/**
 * score.test.mjs — the deterministic scorer must separate a good result from a bad one.
 *
 * This is the calibration the meta-skills steering doc insists on before any number from this
 * system is called evidence: point the scorer at a KNOWN-GOOD tree and a KNOWN-BAD tree and prove
 * it says pass to one and fail to the other. Trees are constructed inline (scoreTest takes a plain
 * { repo: { touched, diffText } } map), so these are fast and need no git — collectTree's real-git
 * behaviour is covered separately at the end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scoreTest, collectTree, aggregateOnce, aggregateRepeats } from '../../bench/lib/score.mjs';

// A minimal spec exercising all four check kinds.
const SPEC = {
  name: 'demo', repos: ['web-app'],
  expect: {
    requiredFiles: { 'web-app': ['views/readonly/view_x_v1.sql'] },
    forbiddenFiles: { 'web-app': ['x/models.py'] },
    requiredContent: [{ name: 'creates view', pattern: 'create or replace view reporting\\.view_x_v1' }],
    forbiddenContent: [{ name: 'no hardcoded account', pattern: 'account_id\\s*=\\s*\\d+' }],
  },
};

const tree = (touched, diffText) => ({ 'web-app': { touched, diffText } });

test('a good tree passes every check', () => {
  const r = scoreTest(SPEC, tree(
    ['views/readonly/view_x_v1.sql'],
    'create or replace view reporting.view_x_v1 as select ... where account_id = current_account_id();'));
  assert.equal(r.status, 'pass');
  assert.equal(r.checks.requiredContent.found, 1);
  assert.equal(r.checks.requiredContent.total, 1);
});

test('a missing required file fails', () => {
  const r = scoreTest(SPEC, tree([], 'create or replace view reporting.view_x_v1 as select 1;'));
  assert.equal(r.status, 'fail');
  assert.equal(r.checks.requiredFiles.pass, false);
});

test('touching a forbidden file fails (misread as a schema change)', () => {
  const r = scoreTest(SPEC, tree(
    ['views/readonly/view_x_v1.sql', 'x/models.py'],
    'create or replace view reporting.view_x_v1 as select 1;'));
  assert.equal(r.status, 'fail');
  assert.equal(r.checks.forbiddenFiles.pass, false);
});

test('a forbiddenContent hit fails even when everything required is present', () => {
  const r = scoreTest(SPEC, tree(
    ['views/readonly/view_x_v1.sql'],
    'create or replace view reporting.view_x_v1 as select ... where account_id = 1;'));
  assert.equal(r.status, 'fail');
  assert.equal(r.checks.forbiddenContent.pass, false);
  assert.deepEqual(r.checks.forbiddenContent.hits, ['no hardcoded account']);
});

test('a repo with no working tree is error (excluded), never fail', () => {
  const r = scoreTest(SPEC, {});
  assert.equal(r.status, 'error');
  assert.equal(r.checks, null);
});

test('requiredContent reports a found/total gradient — the lift signal', () => {
  const spec = { name: 'g', repos: ['web-app'], expect: {
    requiredFiles: {}, forbiddenFiles: {}, forbiddenContent: [],
    requiredContent: [
      { name: 'a', pattern: 'alpha' }, { name: 'b', pattern: 'bravo' }, { name: 'c', pattern: 'charlie' },
    ] } };
  const r = scoreTest(spec, tree(['f'], 'alpha bravo only'));
  assert.equal(r.status, 'fail');           // not all present
  assert.equal(r.checks.requiredContent.found, 2);
  assert.equal(r.checks.requiredContent.total, 3);
});

test('aggregateOnce counts passes over runnable tests; errored are excluded from the denominator', () => {
  const results = [
    { name: 'a', status: 'pass' }, { name: 'b', status: 'fail' }, { name: 'c', status: 'error' },
  ];
  assert.deepEqual(aggregateOnce(results), { score: 1, total: 2, errored: 1 });
});

test('aggregateRepeats: consistentPasses requires passing EVERY repeat', () => {
  const repeats = [
    [{ name: 'a', status: 'pass' }, { name: 'b', status: 'pass' }],
    [{ name: 'a', status: 'pass' }, { name: 'b', status: 'fail' }],
  ];
  const agg = aggregateRepeats(repeats);
  const a = agg.tests.find((t) => t.name === 'a');
  const b = agg.tests.find((t) => t.name === 'b');
  assert.equal(a.consistent, true);
  assert.equal(b.consistent, false);
  assert.equal(agg.consistentPasses, 1);
  assert.equal(agg.score, 1);   // only 'a' passed every repeat
});

// ── collectTree against real git: untracked files are included in the haystack ─
test('collectTree includes untracked new files in touched + diffText', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-score-'));
  try {
    const git = (a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 't@t']); git(['config', 'user.name', 't']);
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    git(['add', '.']); git(['commit', '-qm', 'base']);
    mkdirSync(join(dir, 'views/readonly'), { recursive: true });
    writeFileSync(join(dir, 'views/readonly/view_x_v1.sql'), 'create or replace view reporting.view_x_v1 as select 1;\n');
    const { touched, diffText } = collectTree(dir);
    assert.ok(touched.includes('views/readonly/view_x_v1.sql'));
    assert.match(diffText, /view_x_v1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
