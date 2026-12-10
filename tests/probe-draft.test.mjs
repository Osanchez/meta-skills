/**
 * probe-draft.test.mjs — creating, editing and agent-drafting probes.
 *
 * The properties worth pinning are not "it writes a file". They are the ones that stop a bad probe
 * reaching the pool, because an uncalibrated or malformed probe does not fail loudly — it reports
 * "no regression" for the WHOLE library, and `foreignTests` throws on any pool parse error, so one
 * bad file stops every regression run whichever skill you were looking at.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  probePath, listProbes, writeProbe, deleteProbe, calibrateProbe,
  validateProbeProposal, draftProbeProposal,
  InvalidProbePathError, PROBE_SKILL,
} from '../lib/probe-draft.mjs';
import { PROBES_DIR, SKILLS_DIR } from '../lib/paths.mjs';

// The worked example the shipped write-regression-probe skill carries: its Positive fixture is a
// complete, calibrated probe file, so it serves as the known-good probe here.
const EXAMPLE = join(SKILLS_DIR, PROBE_SKILL, 'tests', 'write-regression-probe.authors-probe.example.md');
const good = () => readFileSync(EXAMPLE, 'utf8')
  .match(/## Positive\s+### [^\n]+\s+````markdown\n([\s\S]*?)\n````/)[1] + '\n';
const tmp = (n) => `zz-test-${n}`;

/**
 * Every mutating test works in its OWN directory, never the shipped pool.
 *
 * Not fastidiousness: a malformed probe is a library-wide outage, because `foreignTests` throws on
 * any pool parse error. The first run of these tests seeded one into the real `.ai-shared/probes/`
 * and broke two tests in another file running in parallel — the failure this seam now prevents.
 */
const POOL = mkdtempSync(join(tmpdir(), 'probe-pool-'));
const cleanup = (n) => rmSync(probePath(n, POOL), { force: true });

test('a probe is addressed by NAME — a path from the client cannot escape the pool', () => {
  for (const bad of ['../evil', 'a/b', '/etc/passwd', 'UPPER', 'x', '', null, 'a'.repeat(65)]) {
    assert.throws(() => probePath(bad), InvalidProbePathError, `rejected: ${bad}`);
  }
  assert.equal(probePath('go-json'), join(PROBES_DIR, 'go-json.test.md'));
});

test('writing a probe CALIBRATES it in the same call — "saved" is not an outcome', (t) => {
  const n = tmp('cal'); t.after(() => cleanup(n));
  const r = writeProbe(n, good().replace('name: truncate-helper', `name: ${n}`), { expectExisting: false, dir: POOL });
  assert.equal(r.calibrated, true);
  assert.equal(r.positive, 'pass');
  assert.equal(r.negative, 'fail');
  assert.ok(r.discriminatingChecks > 0);
});

test('an uncalibrated probe is written but SAYS so — it cannot pass silently', (t) => {
  const n = tmp('uncal'); t.after(() => cleanup(n));
  // A DEAD CHECK: no correct answer can satisfy it, so the positive fixture fails and the probe
  // cannot discriminate. Injected rather than substituted, so the fixture cannot silently stop
  // being broken if the shipped probe's own patterns are edited.
  const broken = good()
    .replace('name: truncate-helper', `name: ${n}`)
    .replace('requiredContent:', "requiredContent:\n  - name: impossible\n    pattern: 'ZZZ_NO_ANSWER_HAS_THIS'");
  const r = writeProbe(n, broken, { expectExisting: false, dir: POOL });
  assert.equal(r.calibrated, false, 'a probe that cannot discriminate is reported, not accepted quietly');
  assert.ok(r.reasons.length > 0 || r.deadChecks.length > 0, 'and it says why');
});

test('create and update are explicit — neither can be the other by accident', (t) => {
  const n = tmp('mode'); t.after(() => cleanup(n));
  const content = good().replace('name: truncate-helper', `name: ${n}`);
  writeProbe(n, content, { expectExisting: false, dir: POOL });
  // A second "create" must not clobber somebody else's probe.
  assert.throws(() => writeProbe(n, content, { expectExisting: false, dir: POOL }), /already exists/);
  // An "update" of something deleted must not resurrect it.
  deleteProbe(n, POOL);
  assert.throws(() => writeProbe(n, content, { expectExisting: true, dir: POOL }), /no such probe/);
});

test('deleting the last probe reports that the pool is empty', (t) => {
  const n = tmp('del'); t.after(() => cleanup(n));
  writeProbe(n, good().replace('name: truncate-helper', `name: ${n}`), { expectExisting: false, dir: POOL });
  const r = deleteProbe(n, POOL);
  assert.equal(r.deleted, n);
  // The one that mattered to surface: an empty pool is not "a probe fewer", it is every regression
  // run in the library having nothing to measure. The caller is told, so the UI can say it.
  assert.equal(r.poolEmpty, true, 'removing the last probe reports the pool is now empty');
  assert.ok(!existsSync(probePath(n, POOL)));
  assert.ok(!listProbes(POOL).includes(n));
});

test('a malformed neighbour surfaces on every probe read — one bad file stops the whole suite', (t) => {
  const healthy = tmp('ok'); const bad = tmp('bad');
  t.after(() => { cleanup(healthy); cleanup(bad); });
  writeProbe(healthy, good().replace('name: truncate-helper', `name: ${healthy}`), { expectExisting: false, dir: POOL });
  writeProbe(bad, '---\nname: nope\n---\n\nnot a probe\n', { expectExisting: false, dir: POOL });
  // Not "that probe is broken" — `foreignTests` throws on ANY pool parse error, so a HEALTHY
  // probe's own calibration has to carry its neighbours' errors too, or a reader looking at the
  // good one would think the suite is fine.
  const other = calibrateProbe(healthy, POOL);
  assert.ok(other.calibrated, 'the healthy probe itself still discriminates');
  assert.ok(other.parseErrors.length > 0, 'and it reports that the POOL does not parse');
});

test('a proposal is validated before anything is written', () => {
  const base = { path: 'valid-name.test.md', content: good() };
  assert.throws(() => validateProbeProposal([]), /exactly one file/);
  assert.throws(() => validateProbeProposal([{ ...base, path: 'sub/valid-name.test.md' }]), /bare filename/);
  assert.throws(() => validateProbeProposal([{ ...base, path: 'valid-name.md' }]), /<name>\.test\.md/);
  // A name too short to be a probe filename is refused before the content is looked at.
  assert.throws(() => validateProbeProposal([{ ...base, path: 'x.test.md' }]), /lower-case letters/);
  // The load-bearing one: a LIFT test in the pool is a parse error, and its floored baseline can
  // never show a drop, so it would read as "no regression" forever.
  assert.throws(() => validateProbeProposal([{ ...base, content: base.content.replace('kind: probe', 'kind: lift') }]),
    /not `kind: probe`/);
  assert.throws(() => validateProbeProposal([{ ...base, content: base.content.replace('## Negative', '## Nope') }]),
    /missing its "## Negative"/);
  assert.equal(validateProbeProposal([base]), 'valid-name');
});

test('the drafted proposal is validated and NOTHING is written', async (t) => {
  const n = tmp('agent'); t.after(() => cleanup(n));
  const content = good().replace('name: truncate-helper', `name: ${n}`);
  const proposal = await draftProbeProposal({
    chatCompletion: async () => ({
      choices: [{ message: { content: JSON.stringify({
        files: [{ path: `${n}.test.md`, content }],
        rationale: 'catches write-db-tests over-reach',
        coverageAdded: 'none — web-app already covered',
      }) } }],
    }),
  });
  assert.equal(proposal.name, n);
  assert.equal(proposal.rationale, 'catches write-db-tests over-reach');
  assert.ok(!existsSync(probePath(n, POOL)), 'drafting writes nothing — applying is a separate step');
});

test('a draft that is a lift test is REFUSED, not written', async () => {
  await assert.rejects(() => draftProbeProposal({
    chatCompletion: async () => ({
      choices: [{ message: { content: JSON.stringify({
        files: [{ path: 'sneaky.test.md', content: good().replace('kind: probe', 'kind: lift') }],
      }) } }],
    }),
  }), /not `kind: probe`/);
});

test('automated revision stops at one — past that the model converges on its own checker', async () => {
  await assert.rejects(() => draftProbeProposal({
    reviseFrom: { files: [], calibration: {}, revisions: 1 },
    chatCompletion: async () => ({ choices: [{ message: { content: '{}' } }] }),
  }), /revision limit reached/);
});
