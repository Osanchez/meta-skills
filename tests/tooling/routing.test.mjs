import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gradeRouting, routingPrompts, librarySkills } from '../../bench/run-routing.mjs';
import { readRoutingResult } from '../../bench/lib/routing-result.mjs';
import { getHarness, skillSet } from '../../bench/lib/eval-harness.mjs';

test('gradeRouting: right skill loads = pass; a different one alongside it is still a confusion', () => {
  const fire = { skill: 'ship-pr', expected: 'fire' };
  assert.deepEqual(gradeRouting(fire, ['ship-pr']), { status: 'pass', correct: true, confusedWith: [] });
  assert.deepEqual(gradeRouting(fire, ['commit-and-deliverables']), { status: 'fail', correct: false, confusedWith: ['commit-and-deliverables'] });
  assert.deepEqual(gradeRouting(fire, ['ship-pr', 'jira-github-integration']).confusedWith, ['jira-github-integration']);
  const noFire = { skill: 'ship-pr', expected: 'no-fire' };
  assert.equal(gradeRouting(noFire, ['commit-and-deliverables']).status, 'pass', 'another skill may rightly load');
  assert.equal(gradeRouting(noFire, ['ship-pr']).status, 'fail');
  assert.equal(gradeRouting(fire, null).status, 'error', 'no tool log is unmeasured');
});

test('routingPrompts reads every contract\'s trigger block; the library is every skill with a SKILL.md', () => {
  const lib = librarySkills();
  assert.ok(lib.length >= 1 && lib.includes('write-skill-contract'));
  const p = routingPrompts(['write-skill-contract']);
  assert.ok(p.some((x) => x.expected === 'fire') && p.some((x) => x.expected === 'no-fire'));
  assert.ok(p.every((x) => x.skill === 'write-skill-contract' && x.id.startsWith('write-skill-contract::')));
});

test('isolation installs a whole library on both harnesses, and asserts exactly that set', () => {
  assert.deepEqual(skillSet(['b', 'a']), ['a', 'b']);
  assert.deepEqual(skillSet(null), []);
  const lib = ['write-regression-probe', 'write-skill-contract'];
  const iso = getHarness('claude-code').isolate(lib);
  try { assert.deepEqual(iso.installed, lib); } finally { iso.cleanup(); }
  const wt = mkdtempSync(join(tmpdir(), 'route-wt-'));
  try {
    getHarness('kiro-cli').prepareWorktree(wt, lib);
    for (const s of lib) assert.ok(existsSync(join(wt, '.kiro', 'skills', s, 'SKILL.md')));
  } finally { rmSync(wt, { recursive: true, force: true }); }
});

test('readRoutingResult: newest session per prompt, rates per skill and library, harnesses kept apart', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (harness, evalId, rec) => {
    const d = join(root, harness, evalId);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `${rec.id.replace(/:/g, '_')}__run${rec.run}.json`), JSON.stringify({ evalId, agentRan: true, run: 1, ...rec }));
  };
  put('claude-code', 'routing-_library-2026-01', { id: 'a::should-fire-1', skill: 'a', expected: 'fire', correct: false, loaded: [], confusedWith: [] });
  put('claude-code', 'routing-_library-2026-02', { id: 'a::should-fire-1', skill: 'a', expected: 'fire', correct: false, loaded: ['b'], confusedWith: ['b'] });
  put('claude-code', 'routing-_library-2026-01', { id: 'a::must-not-fire-1', skill: 'a', expected: 'no-fire', correct: true, loaded: [], confusedWith: [] });
  put('kiro-cli', 'routing-_library-2026-03', { id: 'a::should-fire-1', skill: 'a', expected: 'fire', correct: true, loaded: ['a'], confusedWith: [] });
  const r = readRoutingResult({ root });
  const cc = r['claude-code'];
  assert.equal(cc.prompts.length, 2, 'the subset session refreshed one prompt and kept the other');
  assert.deepEqual(cc.prompts.find((p) => p.id === 'a::should-fire-1').confusedWith, { b: 1 }, 'newest session wins');
  assert.equal(cc.library.accuracy, 0.5);
  assert.deepEqual(cc.library.topConfusions, [{ from: 'a', to: 'b', count: 1 }]);
  assert.equal(r['kiro-cli'].library.fireRate, 1, 'kiro read separately');
  assert.equal(readRoutingResult({ root: join(root, 'none') }), null);
});
