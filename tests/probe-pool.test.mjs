/**
 * probe-pool.test.mjs — probes belong to no skill, and the layout enforces it.
 *
 * THE DEFECT THIS CLOSES. A probe is a control task: it states everything it needs, asserts no
 * skill's conventions, and an unaided agent passes it every time. But every test had to live under
 * some skill's `tests/` dir, so the corpus's single probe was filed under `write-db-tests` — for no
 * reason but that it had to go somewhere. `foreignTests` excludes a skill's own directory (right
 * for a lift test, which would otherwise measure that skill's own lift), so `write-db-tests` became
 * the one skill that could never be regression-tested against the one probe in the library. A blind
 * spot created purely by file placement.
 *
 * The second reason the pool is shared is cost. Per-skill probes make a full sweep O(skills^2):
 * every skill added is another probe every other skill must run. A fixed shared pool makes it
 * O(skills x probes), which is what keeps regression testing affordable as the library grows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverProbes, discoverSkillTestsFor } from '../bench/lib/discover.mjs';
import { foreignTests, selectForeignCases } from '../bench/run-skill-regression.mjs';
import { SKILLS_DIR } from '../lib/paths.mjs';

const PROBE = `---
name: sample
repos: [web-app]
kind: probe
---

## Task

Do an ordinary thing.

## Expect

\`\`\`yaml
requiredContent:
  - name: does the thing
    pattern: 'thing'
\`\`\`
`;

function withDir(fn) {
  const d = mkdtempSync(join(tmpdir(), 'probe-pool-'));
  try { return fn(d); } finally { rmSync(d, { recursive: true, force: true }); }
}

test('the probe pool is identical for every skill — which is what bounds the cost', () => {
  // Not merely "nobody is excluded": the SET is the same. This is the property that makes a sweep
  // O(skills x probes) instead of O(skills^2), so it is asserted rather than assumed.
  const setFor = (s) => selectForeignCases(foreignTests(s).cases, {}).selected
    .map((c) => `${c.owner}/${c.spec.name}`).sort().join(',');
  const a = setFor('write-db-tests');
  for (const skill of ['write-skill-contract', 'write-spec', 'ship-pr']) {
    assert.equal(setFor(skill), a, `${skill} runs against the same pool`);
  }
});

test('a kind: probe test under a skill is an ERROR, not a second home', () => {
  // One home, or the two drift and the blind spot comes back under a different name.
  withDir((root) => {
    const tests = join(root, 'tests');
    mkdirSync(tests, { recursive: true });
    writeFileSync(join(tests, 'x.test.md'), PROBE);
    const r = discoverSkillTestsFor(root);
    assert.equal(r.specs.length, 0, 'it is not silently accepted as a skill test');
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /may not live under a skill/);
    assert.match(r.errors[0], /\.ai-shared\/probes\//, 'and the error says where it belongs');
  });
});

test('a kind: lift file in the probe pool is an ERROR — its baseline cannot show a drop', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'wrong.test.md'), PROBE.replace('kind: probe', 'kind: lift'));
    const r = discoverProbes(dir);
    assert.equal(r.specs.length, 0);
    assert.match(r.errors[0], /must be `kind: probe`/);
  });
});

test('a mis-named file in the pool is reported, never skipped', () => {
  // A probe with a typo'd filename that is silently ignored is a control task nobody runs, while
  // the pool still looks populated — the exact silent-no-op shape this system keeps re-finding.
  withDir((dir) => {
    writeFileSync(join(dir, 'forgot-the-suffix.md'), PROBE);
    writeFileSync(join(dir, 'README.md'), '# docs, deliberately exempt\n');
    const r = discoverProbes(dir);
    assert.equal(r.specs.length, 0);
    assert.equal(r.errors.length, 1, 'README.md is exempt; the mis-named probe is not');
    assert.match(r.errors[0], /must be named <name>\.test\.md/);
  });
});

test('no probe is left behind under a skill', () => {
  // Guards the migration itself: a probe re-added under a skill would be caught by the parse error
  // above, but only if something actually reads that skill's tests. This looks directly.
  for (const d of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || !existsSync(join(SKILLS_DIR, d.name, 'tests'))) continue;
    const { errors } = discoverSkillTestsFor(join(SKILLS_DIR, d.name));
    assert.deepEqual(errors, [], `${d.name}: no stray probe, and its tests parse`);
  }
});
