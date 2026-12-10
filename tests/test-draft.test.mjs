/**
 * test-draft.test.mjs — the draft-a-test flow, exercised with an injected fake model.
 *
 * What it must hold: only tests/ paths are ever writable (SKILL.md refused by construction),
 * nothing is written at draft time, apply calibrates in the same call, the automated revision
 * stops at one, and a skill that already ships a usable test 409s rather than accumulating drafts.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// SKILLS_DIR must point at a scratch corpus BEFORE the module under test loads it. paths.mjs
// honours METASKILLS_SKILLS_DIR? It does not — so the tests operate on a real temp skill inside
// the live SKILLS_DIR namespace is NOT acceptable. Instead: everything here goes through the
// exported pure pieces (assertTestPath, validateProposal, prompt builders) plus draft/apply against
// a TEMP skill created under the real SKILLS_DIR and removed in after(). The name is namespaced so
// a crashed run cannot collide with a real skill.
import {
  assertTestPath, validateProposal, buildDraftMessages, buildReviseMessages,
  draftTestProposal, applyTestProposal, hasUsableTest, InvalidTestPathError, MAX_REVISIONS,
} from '../lib/test-draft.mjs';
import { SKILLS_DIR } from '../lib/paths.mjs';

const SKILL = 'zz-test-draft-scratch';
const DIR = join(SKILLS_DIR, SKILL);

// A minimal proposal that PARSES and CALIBRATES: the positive fixture satisfies the one required
// pattern, the negative one does not.
const SPEC_MD = (positiveBody) => `---
name: scratch-case
repos: [web-app]
---

## Task

Write MAGIC_MARKER_42 to scratch/out.txt.

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - scratch/out.txt
requiredContent:
  - name: carries the magic marker
    pattern: 'MAGIC_MARKER_42'
\`\`\`

## Positive

### scratch/out.txt
\`\`\`
${positiveBody}
\`\`\`

## Negative

### scratch/out.txt
\`\`\`
nothing here
\`\`\`
`;

/** ONE file per test — the fixtures are sections of it, not a directory and not a second file. */
const GOOD_PROPOSAL = [{ path: 'tests/scratch-case.md', content: SPEC_MD('MAGIC_MARKER_42') }];

const fakeChat = (files) => async () => ({ choices: [{ message: { content: JSON.stringify({ files }) } }] });

before(() => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, 'SKILL.md'), '---\nname: zz-test-draft-scratch\ndescription: scratch\n---\n\nScratch body.\n');
});
after(() => rmSync(DIR, { recursive: true, force: true }));

test('path validation refuses everything outside tests/', () => {
  for (const p of ['SKILL.md', 'references/x.md', '../evil', '/etc/passwd', 'tests/../SKILL.md',
    'tests\\win.md', 'tests', 'C:/x', '']) {
    assert.throws(() => assertTestPath(p), InvalidTestPathError, `must refuse: ${JSON.stringify(p)}`);
  }
  assert.equal(assertTestPath('tests/a.md'), 'tests/a.md');
  assert.equal(assertTestPath('tests/t.md'), 'tests/t.md');
});

test('a proposal must ship a spec and BOTH fixture arms — else it cannot be calibrated', () => {
  assert.throws(() => validateProposal([{ path: 'tests/fixtures/x.md', content: 'x' }]), /no tests\/<name>\.md spec/);
  // A spec with only a Positive is the subtler failure: it proves the assertions describe a real
  // answer and nothing at all about whether they can FAIL.
  const md = SPEC_MD('MAGIC_MARKER_42');
  const posOnly = { path: 'tests/scratch-case.md', content: md.slice(0, md.indexOf('## Negative')) };
  assert.throws(() => validateProposal([posOnly]), /no "## Negative" section/);
  assert.deepEqual(validateProposal(GOOD_PROPOSAL), GOOD_PROPOSAL);
});

test('drafting writes NOTHING — the proposal is only a proposal', async () => {
  const out = await draftTestProposal(SKILL, { chatCompletion: fakeChat(GOOD_PROPOSAL), config: {} });
  assert.equal(out.files.length, 1);
  assert.equal(out.revised, false);
  assert.ok(!existsSync(join(DIR, 'tests')), 'draft must not create tests/');
});

test('a proposal touching SKILL.md is refused at draft time, before any reviewer sees it', async () => {
  await assert.rejects(
    draftTestProposal(SKILL, {
      chatCompletion: fakeChat([...GOOD_PROPOSAL, { path: 'SKILL.md', content: 'overwritten' }]),
      config: {},
    }),
    InvalidTestPathError,
  );
  assert.match(readFileSync(join(DIR, 'SKILL.md'), 'utf8'), /Scratch body/, 'SKILL.md untouched');
});

test('apply writes only tests/, calibrates in the same call, and the verdict is honest', () => {
  const r = applyTestProposal(SKILL, GOOD_PROPOSAL);
  assert.deepEqual(r.applied.sort(), GOOD_PROPOSAL.map((f) => f.path).sort());
  assert.ok(existsSync(join(DIR, 'tests/scratch-case.md')));
  assert.equal(r.calibration.allCalibrated, true, 'good fixture passes, bad fails → calibrated');
  assert.equal(r.parseErrors.length, 0);
  assert.equal(hasUsableTest(SKILL), true);
});

test('a skill that already ships a usable test refuses a new draft without force', async () => {
  const err = await draftTestProposal(SKILL, { chatCompletion: fakeChat(GOOD_PROPOSAL), config: {} })
    .then(() => null, (e) => e);
  assert.ok(err, 'must reject');
  assert.equal(err.code, 'HAS_TEST');
  const forced = await draftTestProposal(SKILL, { chatCompletion: fakeChat(GOOD_PROPOSAL), config: {}, force: true });
  assert.equal(forced.files.length, 1);
});

test('an uncalibrated apply reports dead checks by name, never as success', () => {
  // Positive fixture misses the required pattern → dead check → uncalibrated, with the reason.
  const dead = [{ path: 'tests/scratch-case.md', content: SPEC_MD('no marker') }];
  const r = applyTestProposal(SKILL, dead);
  assert.equal(r.calibration.allCalibrated, false);
  const bad = r.calibration.results.find((x) => !x.calibrated);
  assert.ok(bad.deadChecks.includes('carries the magic marker'), 'the dead check is NAMED');
  // Restore the calibrated state for any later assertions.
  applyTestProposal(SKILL, GOOD_PROPOSAL);
});

test('the automated revision round is capped at MAX_REVISIONS', async () => {
  assert.equal(MAX_REVISIONS, 1);
  const reviseFrom = { files: GOOD_PROPOSAL, calibration: { results: [] }, revisions: 1 };
  await assert.rejects(
    draftTestProposal(SKILL, { chatCompletion: fakeChat(GOOD_PROPOSAL), config: {}, force: true, reviseFrom }),
    /revision limit/,
  );
  // Below the cap it runs, and uses the revise prompt.
  const ok = await draftTestProposal(SKILL, {
    chatCompletion: fakeChat(GOOD_PROPOSAL), config: {}, force: true,
    reviseFrom: { ...reviseFrom, revisions: 0 },
  });
  assert.equal(ok.revised, true);
});

test('the revise prompt carries the calibration failures, not just "try again"', () => {
  const msgs = buildReviseMessages({
    skillName: SKILL,
    files: GOOD_PROPOSAL,
    calibration: { results: [{ test: 'scratch-case', calibrated: false, reasons: ['positive fixture scores fail, not pass'], deadChecks: ['carries the magic marker'] }] },
  });
  const user = msgs.find((m) => m.role === 'user').content;
  assert.match(user, /positive fixture scores fail/);
  assert.match(user, /carries the magic marker/);
  assert.match(user, /never by weakening a check/);
});

test('the draft prompt teaches the dead-check rule and mirrors a real shipped test', () => {
  const msgs = buildDraftMessages({ skillName: SKILL, skillContent: 'body', exampleTest: '<!-- name: x -->' });
  const user = msgs.find((m) => m.role === 'user').content;
  assert.match(user, /DEAD check/);
  assert.match(user, /EVERY[\s\S]{0,40}requiredContent pattern must match/);
  assert.match(user, /<!-- name: x -->/, 'the real example is embedded');
});
