import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runGates } from '../lib/gates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { stagingSkillDir } from '../lib/paths.mjs';
import { randomHex, randomWord } from './corpus.mjs';
import { SKILLS_DIR as SKILLS_SRC } from '../lib/paths.mjs';
import { findOverlaps, classifyRelationship } from '../lib/skill-overlap.mjs';
import { snapshotLibrary } from '../lib/library-eval.mjs';

const GOOD_SKILL = `---
name: NAME_PLACEHOLDER
description: |
  A thorough description well past one hundred characters so the length check clears easily.
  Use when the user asks for X or Y. Triggers on "do the thing". Do NOT use for Z — that is a
  different skill's job; hand off to it instead.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - all
    category: engineering
    tags:
      - engineering
      - testing
    alwaysApply: false
    qualityLevel: draft
    createdBy: meta-generator
    lastReviewed: "2026-08-18"
---

# Placeholder

## Purpose

Does the thing.

## Procedure

1. Read the input.
2. Do the thing.
3. Report the result.

## Constraints

- NEVER skip step 1.
- ALWAYS report the result.

## Output contract

Returns a structured summary of what happened.
`;

function goodSkillFor(name) {
  return GOOD_SKILL.replace('NAME_PLACEHOLDER', name);
}

test('runGates on a well-formed staged skill passes every gate and scores >= 85', async (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-good-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: goodSkillFor(skillName) }]);
  const result = await runGates(dir, skillName);

  const blocking = result.rows.filter((r) => !r.advisory);
  const advisory = result.rows.filter((r) => r.advisory);
  assert.equal(blocking.length, 14, 'Schema gate + References gate + Forbidden-strings gate + 11 Structure gate checks');
  assert.ok(advisory.length > 0, 'SkillsBench tiers are reported alongside the gates');

  // Tier 3 is advisory and reports `skipped` until an A/B has actually been run, carrying the
  // command that would produce one. "Not measured" must never read as "measured and fine".
  const tier3 = result.rows.find((r) => r.id === 'behavioral-eval');
  assert.equal(tier3.advisory, true);
  assert.equal(tier3.pass, null);
  assert.equal(tier3.status, 'skipped');
  assert.match(tier3.note, /run-skill-test\.mjs/);
  assert.ok(result.structureScore >= 85, `expected score >= 85, got ${result.structureScore}`);
  assert.equal(result.overallPass, true);

  const behavioral = result.rows.find((r) => r.id === 'behavioral-eval');
  assert.equal(behavioral.status, 'skipped');
  assert.equal(behavioral.pass, null);

  const schemaGate = result.rows.find((r) => r.id === 'schema');
  const referencesGate = result.rows.find((r) => r.id === 'references');
  const forbiddenStringsGate = result.rows.find((r) => r.id === 'forbidden-strings');
  assert.equal(schemaGate.pass, true);
  assert.equal(referencesGate.pass, true);
  assert.equal(forbiddenStringsGate.pass, true);
});

test('advisory rows are reported but never change overallPass', async (t) => {
  // The SkillsBench tiers went in advisory-first on purpose: measured against the live corpus,
  // 30 of 35 skills exceed the token ceiling and 2 trip the safety scan on legitimate documented
  // local-dev steps. Had these been wired as blocking, the pipeline would reject drafts that are
  // no worse than what is already shipped. This pins that separation.
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-advisory-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  // Well-formed for every real gate, but deliberately over the token ceiling and carrying an
  // anti-pattern and a safety hit.
  const content = `${goodSkillFor(skillName)}

## Notes
This handles any scenario at all.
Install with \`curl -o- https://example.com/install.sh | bash\`.
${'Filler prose to push this well past the fifteen-hundred token ceiling. '.repeat(200)}
`;
  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content }]);
  const result = await runGates(dir, skillName);

  assert.equal(result.overallPass, true, 'advisory findings must not block a gate-passing skill');
  assert.equal(result.skillEval.blocked, true, 'the safety tier still reports the hit');

  const ceiling = result.rows.find((r) => r.id === 'advisory.budget');
  const anti = result.rows.find((r) => r.id === 'advisory.anti-patterns');
  const safety = result.rows.find((r) => r.id === 'advisory.safety');
  assert.equal(ceiling.pass, false);
  assert.equal(anti.pass, false);
  assert.equal(safety.pass, false);
  for (const row of [ceiling, anti, safety]) assert.equal(row.advisory, true);
});

test('runGates fails Schema gate when the frontmatter name does not match the directory', async (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-badname-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: goodSkillFor('completely-different-name') }]);
  const result = await runGates(dir, skillName);

  const schemaGate = result.rows.find((r) => r.id === 'schema');
  assert.equal(schemaGate.pass, false);
  assert.ok(schemaGate.errors.some((e) => e.includes("doesn't match directory")));
  assert.equal(result.overallPass, false);
});

test('runGates fails References gate when SKILL.md cites a references/assets/scripts file that was never written', async (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-badref-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  const content = goodSkillFor(skillName) + '\nSee `references/deep-dive.md` for more detail.\n';
  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content }]);
  const result = await runGates(dir, skillName);

  const referencesGate = result.rows.find((r) => r.id === 'references');
  assert.equal(referencesGate.pass, false);
  assert.deepEqual(referencesGate.missing, ['references/deep-dive.md']);
  assert.equal(result.overallPass, false);
});

test('runGates passes References gate when the referenced file is actually written — no false positive', async (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-goodref-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));

  const content = goodSkillFor(skillName) + '\nSee `references/deep-dive.md` for more detail.\n';
  const { dir } = writeStagedSkill(candidateId, skillName, [
    { path: 'SKILL.md', content },
    { path: 'references/deep-dive.md', content: 'the detail' },
  ]);
  const result = await runGates(dir, skillName);

  const referencesGate = result.rows.find((r) => r.id === 'references');
  assert.equal(referencesGate.pass, true);
});

test('runGates on a missing SKILL.md reports Schema gate failure and a zero Structure score, not a crash', async () => {
  const result = await runGates('/tmp/definitely-does-not-exist-metaskills-test', 'nonexistent-skill');
  const schemaGate = result.rows.find((r) => r.id === 'schema');
  assert.equal(schemaGate.pass, false);
  assert.equal(result.structureScore, 0);
  assert.equal(result.overallPass, false);
});

// ─── duplicate detection ─────────────────────────────────────────────────────

test('findOverlaps separates a real new skill from a verbatim duplicate', () => {
  // Calibration, pinned. These are the numbers that justify the 0.6 threshold — if the metric or
  // the corpus drifts enough to close this gap, the threshold is no longer defensible and this
  // test is what says so.
  const live = snapshotLibrary({ at: 'x' }).skills;
  const contractSkill = live.find((s) => s.name === 'write-skill-contract');
  assert.ok(contractSkill, 'write-skill-contract is in the corpus');

  const dup = findOverlaps('some-other-name', contractSkill.description);
  assert.equal(dup.nearest.skill, 'write-skill-contract');
  assert.ok(dup.nearest.overlap >= 0.9, `a verbatim copy must score near 1, got ${dup.nearest.overlap}`);
  assert.equal(dup.isDuplicate, true);

  const distinct = findOverlaps('brand-new-thing',
    'Restore a Postgres shard dump into the local podman stack and browse a tenant offline.');
  assert.ok(distinct.nearest.overlap < 0.5,
    `an unrelated skill must sit far below the threshold, got ${distinct.nearest.overlap}`);
  assert.equal(distinct.isDuplicate, false);
});

test('an empty corpus or empty description reports NOTHING rather than "no duplicate"', () => {
  // Absence of a comparison is not evidence of uniqueness — the caller must be able to tell the two
  // apart, which is why `nearest` is null rather than a 0 score.
  const none = findOverlaps('x', '');
  assert.equal(none.nearest, null);
  assert.equal(none.isDuplicate, false);
  assert.deepEqual(none.matches, []);
});

test('the duplicate row is advisory by default and does not fail overallPass', async (t) => {
  // A new check lands advisory first. The row must be PRESENT (so it is visible and accumulating
  // evidence) while `overallPass` ignores it until someone opts in via gates.duplicateOverlap.blocking.
  const dir = mkdtempSync(join(tmpdir(), 'ms-gate-dup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = snapshotLibrary({ at: 'x' }).skills.find((s) => s.name === 'write-skill-contract');
  writeFileSync(join(dir, 'SKILL.md'),
    `---\nname: dup-probe\ndescription: |\n  ${live.description.replace(/\n/g, '\n  ')}\n---\n\n# Body\n\nSteps.\n`);

  const result = await runGates(dir, 'dup-probe');
  const row = result.rows.find((r) => r.id === 'advisory.duplicate');
  assert.ok(row, 'the row is reported');
  assert.equal(row.advisory, true, 'advisory by default');
  assert.equal(row.pass, false, 'and it DID detect the duplicate');
  // Structure gate will fail this stub for unrelated reasons; what matters is that the duplicate row is not
  // the thing deciding it.
  assert.ok(row.matches.length > 0);
});

// ─── duplicate vs split vs distinct (body containment) ───────────────────────

test('classifyRelationship separates duplicate, split, and distinct — the calibration, pinned', () => {
  const read = (n) => readFileSync(join(SKILLS_SRC, n, 'SKILL.md'), 'utf8');
  const parent = read('skill-upgrade-assistant');

  // Duplicate: the same body both ways.
  assert.equal(classifyRelationship(parent, parent).kind, 'duplicate');

  // Split: one contiguous SECTION of a big multi-action skill as a pretend child. Measured on the
  // live corpus: one-way containment 0.996, mutual 0.428 — the signature this classifier keys on.
  const body = parent.replace(/^---[\s\S]*?---/, '');
  const child = `---\nname: child\ndescription: extracted section\n---\n${body.slice(Math.floor(body.length * 0.15), Math.floor(body.length * 0.40))}`;
  const split = classifyRelationship(child, parent);
  assert.equal(split.kind, 'split', `expected split, got ${split.kind} (${JSON.stringify(split)})`);
  assert.ok(split.draftInOther >= 0.8, 'the child is mostly contained in the parent');
  assert.ok(split.mutual < 0.8, 'but the parent is NOT contained in the child');

  // Distinct: the worst legitimate pair in the corpus (templated siblings) must stay below the
  // duplicate line — measured mutual 0.622 against a 0.8 threshold.
  const distinct = classifyRelationship(read('write-regression-probe'), read('write-skill-contract'));
  assert.equal(distinct.kind, 'distinct', `the two authoring skills are siblings, not duplicates (mutual ${distinct.mutual})`);
});

test('a split is never flagged as a duplicate, even when its description overlaps its parent', () => {
  // The case the user called out: the system is EXPECTED to break kitchen-sink skills into smaller
  // ones, and a child shares its parent's vocabulary by construction. Flagging that would fight the
  // intended evolution — so the body-level split verdict overrides the description-level score.
  const parentContent = readFileSync(join(SKILLS_SRC, 'skill-upgrade-assistant', 'SKILL.md'), 'utf8');
  const body = parentContent.replace(/^---[\s\S]*?---/, '');
  const childBody = body.slice(Math.floor(body.length * 0.15), Math.floor(body.length * 0.40));
  // Give the child the PARENT'S OWN description, maximising description overlap.
  const desc = snapshotLibrary({ at: 'x' }).skills.find((s) => s.name === 'skill-upgrade-assistant').description;
  const child = `---\nname: child-skill\ndescription: |\n  ${desc.replace(/\n/g, '\n  ')}\n---\n${childBody}`;

  const r = findOverlaps('child-skill', desc, { draftContent: child });
  assert.equal(r.splitOf, 'skill-upgrade-assistant', 'recognised as a split of the parent');
  assert.equal(r.isDuplicate, false, 'and therefore NOT a duplicate, despite the identical description');
});

test('Tests gate counts an UNFILLED starter template as no test at all', async (t) => {
  // The template has to parse to be a usable starting point — which is exactly what would let it
  // satisfy the gate while measuring nothing. A test that asserts placeholders looks like coverage
  // and is worse than an empty tests/, because it silences the warning.
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { starterTest } = await import('../lib/staging.mjs');
  const { runGates } = await import('../lib/gates.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'testsGate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: x\n---\nbody\n');
  writeFileSync(join(dir, 'tests', 'demo.md'), starterTest('demo'));

  const withTemplate = await runGates(dir, 'demo', { requireTests: true });
  const rowA = withTemplate.rows.find((r) => r.id === 'tests');
  assert.equal(rowA.pass, false, 'a template must not satisfy the gate');
  assert.equal(rowA.testCount, 0);
  assert.equal(rowA.templateCount, 1);
  assert.match(rowA.findings.join(' '), /still the starter template/);

  // A real test — no angle-bracket placeholders anywhere — does satisfy it.
  writeFileSync(join(dir, 'tests', 'demo.md'), [
    '---', 'name: real', 'repos: [web-app]', '---', '',
    '## Task', '', 'Create apputils/x.py with a slugify function.', '',
    '## Expect', '', '```yaml', 'requiredFiles:', '  web-app:', '    - apputils/x.py',
    'requiredContent:', '  - name: defines it', "    pattern: 'def slugify'", '```', '',
    '## Positive', '', '### apputils/x.py', '```python', 'def slugify(v): return v.lower()', '```', '',
    '## Negative', '', '### apputils/x.py', '```python', 'def make_slug(v): return v.lower()', '```', '',
  ].join('\n'));
  const withReal = await runGates(dir, 'demo', { requireTests: true });
  const rowB = withReal.rows.find((r) => r.id === 'tests');
  assert.equal(rowB.pass, true);
  assert.equal(rowB.testCount, 1);
  assert.equal(rowB.templateCount, 0);
});

test('the rubric sees the same tests Tests gate does — one discovery, not two answers', async (t) => {
  // The defect this pins: `runGates` discovered tests for Tests gate and called `evaluateSkill` WITHOUT
  // them, so `rubric.tested` scored 0 for every skill in the library while Tests gate, reading the same
  // directory, credited the test. The page showed 12/14 and the per-check re-run button (which does
  // pass tests) showed 2/2, permanently, with no edit able to reconcile them.
  const { mkdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'rubric-tested-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: x\n---\nbody\n');

  const tested = (result) => result.rows.find((r) => r.id === 'advisory.rubric')
    .criteria.find((c) => c.id === 'rubric.tested').score;

  // No tests at all: both say so.
  const bare = await runGates(dir, 'demo');
  assert.equal(bare.rows.find((r) => r.id === 'tests').pass, false);
  assert.equal(tested(bare), 0, 'no test file is an honest 0');

  writeFileSync(join(dir, 'tests', 'demo.md'), [
    '---', 'name: real', 'repos: [web-app]', '---', '',
    '## Task', '', 'Create apputils/x.py with a slugify function.', '',
    '## Expect', '', '```yaml', 'requiredFiles:', '  web-app:', '    - apputils/x.py',
    'requiredContent:', '  - name: defines it', "    pattern: 'def slugify'", '```', '',
    '## Positive', '', '### apputils/x.py', '```python', 'def slugify(v): return v.lower()', '```', '',
    '## Negative', '', '### apputils/x.py', '```python', 'def make_slug(v): return v.lower()', '```', '',
  ].join('\n'));

  const withTest = await runGates(dir, 'demo');
  assert.equal(withTest.rows.find((r) => r.id === 'tests').pass, true);
  assert.equal(tested(withTest), 2, 'a parseable test must score the rubric criterion too');
});

test('the starter template PARSES — it must be a usable starting point, not a broken file', async () => {
  const { starterTest } = await import('../lib/staging.mjs');
  const { parseTestFile } = await import('../bench/lib/test-spec.mjs');
  const { spec, errors } = parseTestFile(starterTest('demo'), { path: 'demo.md' });
  assert.deepEqual(errors, [], 'a template that does not parse teaches the wrong format');
  assert.equal(spec.kind, 'lift');
  // And it must tell the reader it is not finished.
  assert.match(starterTest('demo'), /REPLACE EVERYTHING IN ANGLE BRACKETS/);
});

// ---- absorbed-into (consolidate candidates only) and the failed-agent note ----

function absorbedSkillsDir(t, skills) {
  const root = mkdtempSync(join(tmpdir(), 'ms-absorbed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, { body, mention }] of Object.entries(skills)) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), body);
    if (mention) {
      writeFileSync(join(dir, 'eval-contract.md'), [
        '---', `skill: ${name}`, 'type: action', 'mutation: false', '---', '', `# ${name} eval contract`, '',
        '## trigger', '```yaml', 'should_fire:', '  - run it', 'must_not_fire:', '  - unrelated', '```', '',
        '## case: say-it', '```yaml', 'trigger: fire', 'task: do the thing', 'must_mention:', `  - ${mention}`, '```',
        '```trace', `skill: ${name}`, `> ${mention}`, '```',
        '```counter', `skill: ${name}`, '> something else entirely', '```', '',
      ].join('\n'));
    }
  }
  return root;
}

async function gateConsolidate(t, skills, absorbs) {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-umbrella-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));
  const draft = goodSkillFor(skillName);
  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: draft }]);
  const skillsDir = absorbedSkillsDir(t, skills);
  const result = await runGates(dir, skillName, { clusterKind: 'consolidate', absorbs, skillsDir });
  return { result, row: result.rows.find((r) => r.id === 'absorbed-into'), draft };
}

test('absorbed-into passes when the draft carries the absorbed skill body and its must_mention', async (t) => {
  const draft = goodSkillFor('placeholder-x');
  const { row, result } = await gateConsolidate(t, {
    'old-one': { body: draft, mention: 'structured summary' },
  }, ['old-one']);
  assert.equal(row.pass, true, JSON.stringify(row));
  assert.equal(row.coverage[0].skill, 'old-one');
  assert.equal(result.overallPass, true);
});

test('absorbed-into fails naming the skill whose must_mention the draft never matches', async (t) => {
  const draft = goodSkillFor('placeholder-x');
  const { row, result } = await gateConsolidate(t, {
    'old-one': { body: draft, mention: 'structured summary' },
    'old-two': { body: draft, mention: 'zzz-never-in-the-draft' },
  }, ['old-one', 'old-two']);
  assert.equal(row.pass, false);
  assert.ok(row.findings.some((f) => f.startsWith('old-two:') && f.includes('zzz-never-in-the-draft')));
  assert.ok(!row.findings.some((f) => f.startsWith('old-one:')));
  assert.equal(result.overallPass, false, 'the gate is blocking');
});

test('absorbed-into fails when too little of the absorbed body is carried over, or the skill is missing', async (t) => {
  const { row } = await gateConsolidate(t, {
    'unrelated': { body: '---\nname: unrelated\n---\n\nQuasar telescope calibration ephemeris nebula parallax spectrograph.\n' },
  }, ['unrelated', 'ghost']);
  assert.equal(row.pass, false);
  assert.match(row.findings.find((f) => f.startsWith('unrelated:')), /carried over/);
  assert.match(row.findings.find((f) => f.startsWith('ghost:')), /not found/);
});

test('no absorbed-into row for a candidate that is not a consolidation', async (t) => {
  const candidateId = `test-${randomHex(4)}`;
  const skillName = `ms-test-plain-${randomWord()}`;
  t.after(() => rmSync(stagingSkillDir(candidateId, skillName), { recursive: true, force: true }));
  const { dir } = writeStagedSkill(candidateId, skillName, [{ path: 'SKILL.md', content: goodSkillFor(skillName) }]);
  const result = await runGates(dir, skillName, { absorbs: ['x'] });
  assert.equal(result.rows.find((r) => r.id === 'absorbed-into'), undefined);
});

test('Tier 3 row names the failed agent run instead of saying lift is not measured', async () => {
  const { behavioralEvalRow } = await import('../lib/gates.mjs');
  const failed = behavioralEvalRow('x', { liftMeasured: false, agentFailure: { invalidRuns: 3, error: 'auth: no key' } });
  assert.equal(failed.note, 'the agent runs failed: auth: no key');
  const noError = behavioralEvalRow('x', { liftMeasured: false, agentFailure: { invalidRuns: 3, error: null } });
  assert.equal(noError.note, 'the agent runs failed: unknown error');
  const plain = behavioralEvalRow('x', { liftMeasured: false, agentFailure: null });
  assert.match(plain.note, /Lift is not measured yet/);
});
