/**
 * run-skill-regression.test.mjs — the foreign-case selection behind the NEGATIVE-TRANSFER experiment.
 *
 * What is pinned here is which cases a skill is regression-tested against: never its own test, and
 * only kind: probe unless a lift test is explicitly opted in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createAgentAdapter } from '../../bench/lib/eval-harness.mjs';
import { foreignTests, regressionDir, selectForeignCases } from '../../bench/run-skill-regression.mjs';
import { parseTestFile } from '../../bench/lib/test-spec.mjs';

import { BENCH_RESULTS_DIR } from '../../lib/paths.mjs';

test('foreignTests excludes the skill under test and returns everyone else', () => {
  const { cases, errors } = foreignTests('write-skill-contract');
  assert.deepEqual(errors, [], 'every per-skill test in the corpus must parse');
  assert.ok(cases.length > 0, 'expected foreign tests to run against');
  assert.equal(cases.filter((c) => c.owner === 'write-skill-contract').length, 0,
    'a skill must never be regression-tested against its own test — that is the lift experiment');
});

test('regressionDir nests under the skill so one read yields lift and regression together', () => {
  assert.equal(regressionDir('write-skill-contract', 'write-spec', 'some-test'),
    join(BENCH_RESULTS_DIR, 'skill-write-skill-contract/regression/write-spec__some-test'));
});

test('a multi-repo test reaches every repo it declares — the cross-repo requirement was unpassable', () => {
  // bumps-all-coupled-packages declares `repos: shared-lib, web-app` and requires an edit to
  // web-app/requirements.txt, but the agent was only ever handed repos[0]. That row failed in
  // EVERY condition while the content patterns — matched across the joined diff of all trees —
  // still scored hits, so the test looked like it was measuring a two-repo release and was not.
  const adapter = createAgentAdapter({ config: {}, runScript: '/x/run.mjs' });
  const args = adapter.buildArgs('/wt/primary', { addDirs: ['/wt/web-app', '/wt/shared-lib'] });
  const dirs = args.reduce((acc, a, i) => (a === '--add-dir' ? [...acc, args[i + 1]] : acc), []);
  assert.deepEqual(dirs, ['/wt/web-app', '/wt/shared-lib']);
  assert.deepEqual(adapter.buildArgs('/wt/primary', { addDirs: [] }).filter((a) => a === '--add-dir'), [],
    'a single-repo test must not gain a stray --add-dir');
});

test('kind defaults to lift, accepts probe, and rejects a typo instead of silently defaulting', () => {
  const file = (kind) => `---\nname: t\nrepos: [web-app]\n${kind ? `kind: ${kind}\n` : ''}---\n\n`
    + '## Task\n\ndo it\n\n'
    + '## Expect\n\n```yaml\nrequiredContent:\n  - name: x\n    pattern: \'x\'\n```\n';
  assert.equal(parseTestFile(file(null)).spec.kind, 'lift');
  assert.equal(parseTestFile(file('probe')).spec.kind, 'probe');
  // A typo'd kind must not fall back to lift: that would put a regression probe back on the floor.
  const { spec, errors } = parseTestFile(file('prboe'));
  assert.equal(spec, null);
  assert.ok(errors.some((e) => /unknown kind/.test(e)), errors.join('; '));
});

test('regression selects probes only; lift tests are excluded unless explicitly opted in', () => {
  const cases = [
    { owner: 'a', kind: 'probe', spec: { name: 'p1' } },
    { owner: 'b', kind: 'lift', spec: { name: 'l1' } },
  ];
  const def = selectForeignCases(cases);
  assert.deepEqual(def.selected.map((c) => c.spec.name), ['p1'],
    'a lift test has a failing baseline by design and cannot show regression');
  const opted = selectForeignCases(cases, { includeLift: true });
  assert.deepEqual(opted.selected.map((c) => c.spec.name).sort(), ['l1', 'p1']);
});
