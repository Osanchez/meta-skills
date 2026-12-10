/**
 * library-eval.test.mjs — the continuous, library-wide regression job.
 *
 * Same standard as skill-eval.test.mjs: every assertion is about DISCRIMINATION. A regression
 * detector that reports "clean" on a corpus that got worse is the exact failure this layer exists
 * to prevent, and it is indistinguishable from a working one unless a test forces it to see a real
 * drop and a real recovery.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  skillDescription, descriptionOverlap, corpusOverlap, libraryHealth, tier3Vintage, TIER3_STATE,
  snapshotLibrary, diffSnapshots, tier3Debt, listSkillNames, COLLISION_THRESHOLD,
  skillOverlapHistory,
} from '../lib/library-eval.mjs';
import { skillContentHash } from '../lib/skill-eval.mjs';

function tmpSkills(skills) {
  const root = mkdtempSync(join(tmpdir(), 'ms-lib-eval-'));
  for (const [name, content] of Object.entries(skills)) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'SKILL.md'), content);
  }
  return root;
}

const skillMd = ({ name, description = 'Use when testing. Do NOT use for anything real.', body = 'Steps.\n' }) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;

// ─── frontmatter description ─────────────────────────────────────────────────

test('skillDescription reads both the plain and the block-scalar form', () => {
  assert.equal(skillDescription('---\nname: x\ndescription: One line here.\n---\n'), 'One line here.');
  assert.equal(
    skillDescription('---\nname: x\ndescription: |\n  First line.\n  Second line.\nowner: alex\n---\n'),
    'First line. Second line.',
  );
});

test('skillDescription returns empty rather than guessing when there is no frontmatter', () => {
  assert.equal(skillDescription('# Just a heading\n'), '');
  assert.equal(skillDescription(''), '');
});

// ─── overlap ─────────────────────────────────────────────────────────────────

test('descriptionOverlap separates near-duplicates from unrelated skills', () => {
  const a = 'Create and run a Auth0 Pro login setup through the Identity REST API.';
  const b = 'Create and run an Okta login setup through the Identity REST API.';
  const c = 'Restore a Postgres dump into the local podman stack and browse a tenant.';
  assert.ok(descriptionOverlap(a, b) > 0.5, 'near-duplicates must score high');
  assert.ok(descriptionOverlap(a, c) < 0.15, 'unrelated skills must score low');
  // An unreadable description must not read as "no collision risk" by scoring 0 against everything.
  assert.equal(descriptionOverlap('', a), 0);
});

test('corpusOverlap sinks shared boilerplate that plain Jaccard counts as collision', () => {
  // The calibration finding, pinned. Three skills built from ONE template: two are about the same
  // subject (auth0/okta), the third is unrelated (dumps). Plain Jaccard scores the unrelated pair
  // high because the template words dominate; IDF weighting has to separate them.
  const tmpl = (subject, verb) => `${verb} a ${subject} job. Use when the user wants a ${subject} `
    + 'job created, its fields set, assigned to a worker group, or run. Triggers on "create a '
    + `${subject} job", "configure ${subject}". Do NOT use for other types.`;
  const skills = [
    { name: 'auth0', tokens: 1, description: tmpl('auth0 login setup', 'Create') },
    { name: 'okta', tokens: 1, description: tmpl('okta login setup', 'Create') },
    { name: 'dumps', tokens: 1, description: tmpl('postgres restore', 'Create') },
  ];
  const { docs, score } = corpusOverlap(skills);
  const by = (n) => docs.find((d) => d.name === n).terms;
  const related = score(by('auth0'), by('okta'));
  const unrelated = score(by('auth0'), by('dumps'));
  assert.ok(related > unrelated, `related ${related} must outrank unrelated ${unrelated}`);
  // And the boilerplate must be discounted hard enough that the two are not near-equal, which is
  // the failure plain Jaccard has on this input.
  const plainRelated = descriptionOverlap(skills[0].description, skills[1].description);
  const plainUnrelated = descriptionOverlap(skills[0].description, skills[2].description);
  assert.ok((related - unrelated) > (plainRelated - plainUnrelated),
    'IDF weighting must separate the pairs MORE than plain Jaccard does');
});

test("corpusOverlap drops OTHER skills' names but keeps a skill's own", () => {
  // A "do NOT use for X — that is skill-y" clause is good routing. Counting the mention as shared
  // vocabulary punishes exactly the skills that route best. A skill's own name is subject matter,
  // not a cross-reference, so it stays.
  const skills = [
    { name: 'load-dump', description: 'load-dump restores a database dump. Do NOT use for build-ui.' },
    { name: 'build-ui', description: 'Compile the frontend bundle and serve it.' },
    { name: 'other-a', description: 'Unrelated filler about networking and switches.' },
    { name: 'other-b', description: 'Unrelated filler about printers and toner.' },
  ];
  const { docs } = corpusOverlap(skills);
  const bag = (n) => docs.find((d) => d.name === n).terms;
  assert.equal(bag('load-dump').has('build-ui'), false, "another skill's name must be dropped");
  assert.equal(bag('load-dump').has('load-dump'), true, "a skill's own name is subject matter");
  assert.equal(bag('load-dump').has('database'), true, 'ordinary content words survive');
});

test('naming another skill cannot raise the overlap, but sharing subject matter can', () => {
  // The discriminating version: a corpus big enough that IDF is non-degenerate, and two variants of
  // the SAME skill — one adding a cross-reference by name, one adding a real shared content word.
  // Only the second may move the score. (With a 2-skill corpus every shared term has IDF 0 and both
  // variants read 0.000, which would let a broken implementation pass.)
  const filler = [
    { name: 'other-a', description: 'Filler about networking switches and VLAN trunk ports.' },
    { name: 'other-b', description: 'Filler about printers, toner cartridges and duplex trays.' },
    { name: 'other-c', description: 'Filler about payroll exports and tax withholding tables.' },
  ];
  const target = { name: 'build-ui', description: 'Compile the frontend bundle with vite and serve it.' };
  const score = (desc) => {
    const c = corpusOverlap([{ name: 'load-dump', description: desc }, target, ...filler]);
    const g = (n) => c.docs.find((d) => d.name === n).terms;
    return c.score(g('load-dump'), g('build-ui'));
  };
  const base = 'Restore a database dump into the local stack.';
  const plain = score(base);
  const naming = score(`${base} Do NOT use for build-ui.`);
  const sharing = score(`${base} It also has to compile the frontend bundle with vite.`);

  assert.equal(naming, plain, 'a cross-reference by name must not move the score at all');
  assert.ok(sharing > plain, `real shared subject matter must raise it (${sharing} vs ${plain})`);
});

test('libraryHealth reports nearest neighbours per skill, ranked and capped', () => {
  const skills = [
    { name: 'a', tokens: 1, description: 'Auth0 login setup via the Identity API.' },
    { name: 'b', tokens: 1, description: 'Okta login setup via the Identity API.' },
    { name: 'c', tokens: 1, description: 'Restore a Postgres dump into the local podman stack.' },
  ];
  const h = libraryHealth(skills, { perSkill: 1 });
  assert.equal(h.nearest.a.length, 1, 'perSkill caps the list');
  assert.equal(h.nearest.a[0].skill, 'b', 'nearest is the most similar, not the first found');
  assert.equal(h.nearest.b[0].skill, 'a', 'the relation is symmetric');
  // Every skill gets an entry, even one with no meaningful neighbour — an absent key would read as
  // "not computed" and a missing skill as "no risk".
  assert.ok('c' in h.nearest);
});

test('libraryHealth ranks every pair, not only the ones over the threshold', () => {
  const skills = [
    { name: 'a', tokens: 100, description: 'Create and run a Auth0 login setup via the REST API.' },
    { name: 'b', tokens: 100, description: 'Create and run an Okta login setup via the REST API.' },
    { name: 'c', tokens: 100, description: 'Restore a Postgres dump into the local stack.' },
  ];
  const h = libraryHealth(skills);
  // The ranked list is the primary output precisely because the threshold may flag nothing.
  assert.ok(h.topOverlaps.length >= 1);
  assert.deepEqual(h.topOverlaps[0].pair, ['a', 'b']);
  assert.equal(h.maxOverlap, h.topOverlaps[0].overlap);
  assert.equal(h.totalTokens, 300);
  assert.equal(h.descriptionCollisionsApproximate, true);
  assert.equal(h.collisionThreshold, COLLISION_THRESHOLD);
});

test('libraryHealth names skills with no readable description instead of scoring them clean', () => {
  const h = libraryHealth([
    { name: 'a', tokens: 10, description: '' },
    { name: 'b', tokens: 10, description: 'Something specific about login setups.' },
  ]);
  assert.deepEqual(h.withoutDescription, ['a']);
  assert.equal(h.maxOverlap, 0);
});

// ─── vintage ─────────────────────────────────────────────────────────────────

test('tier3Vintage distinguishes current, stale, and unknown vintage', () => {
  assert.equal(tier3Vintage('sha256:aa', 'sha256:aa'), TIER3_STATE.CURRENT);
  assert.equal(tier3Vintage('sha256:aa', 'sha256:bb'), TIER3_STATE.STALE);
  // A result with no fingerprint is neither current nor stale — asserting either would be a guess.
  assert.equal(tier3Vintage(null, 'sha256:aa'), TIER3_STATE.UNKNOWN_VINTAGE);
  assert.equal(tier3Vintage('sha256:aa', null), TIER3_STATE.UNKNOWN_VINTAGE);
});

test('skillContentHash changes when any file in the skill dir changes', () => {
  const root = tmpSkills({ s: skillMd({ name: 's' }) });
  try {
    const before = skillContentHash(join(root, 's'));
    assert.match(before, /^sha256:[0-9a-f]{64}$/);
    // A reference file, not SKILL.md — progressive disclosure puts the real commands there, so a
    // SKILL.md-only fingerprint would call an edited skill unchanged.
    mkdirSync(join(root, 's', 'references'), { recursive: true });
    writeFileSync(join(root, 's', 'references', 'r.md'), 'new content\n');
    assert.notEqual(skillContentHash(join(root, 's')), before);
    assert.equal(skillContentHash(join(root, 'nope')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── snapshot + diff ─────────────────────────────────────────────────────────

test('snapshotLibrary reports Tier 3 as unmeasured rather than absent', () => {
  const root = tmpSkills({ alpha: skillMd({ name: 'alpha' }), beta: skillMd({ name: 'beta' }) });
  try {
    assert.deepEqual(listSkillNames(root), ['alpha', 'beta']);
    const snap = snapshotLibrary({ skillsDir: root, at: '2026-01-01T00:00:00.000Z' });
    assert.equal(snap.skills.length, 2);
    for (const s of snap.skills) {
      assert.equal(s.tier3.liftMeasured, false);
      assert.equal(s.tier3.liftVintage, TIER3_STATE.UNMEASURED);
      assert.equal(s.tier3.regressionVintage, TIER3_STATE.UNMEASURED);
      assert.equal(s.tier3.outcomePassRateDelta, null);
    }
    const debt = tier3Debt(snap);
    assert.deepEqual(debt.lift.unmeasured, ['alpha', 'beta']);
    assert.deepEqual(debt.lift.current, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('diffSnapshots catches a rubric drop, a new anti-pattern, and lost test coverage', () => {
  const base = {
    at: 'T0',
    skills: [{
      name: 'a', contentHash: 'sha256:1', tokens: 100, rubricTotal: 12, rubricMax: 14, rubricPass: true,
      advisoryPassed: 8, advisoryTotal: 8, safetyPass: true, safetyWarnings: 0, antiPatterns: [],
      machinePaths: 0, testSpecs: 2, testErrors: 0, description: 'x',
      tier3: { liftMeasured: false, liftVintage: TIER3_STATE.UNMEASURED, outcomePassRateDelta: null, liftK: null, liftConsistencyMeasurable: false, regressionMeasured: false, regressionVintage: TIER3_STATE.UNMEASURED, regressionPassRateDelta: null, regressionRunsPerCondition: null, regressedCases: [], weakProbes: [] },
    }],
    health: { skillCount: 1, totalTokens: 100, maxOverlap: 0, topOverlaps: [], descriptionCollisions: [], withoutDescription: [] },
  };
  const worse = structuredClone(base);
  worse.at = 'T1';
  Object.assign(worse.skills[0], { rubricTotal: 9, antiPatterns: ['anti.kitchen-sink'], testSpecs: 0, tokens: 400 });
  worse.health.totalTokens = 400;

  const d = diffSnapshots(base, worse);
  const metrics = d.regressions.map((r) => r.metric).sort();
  assert.deepEqual(metrics, ['antiPatterns', 'rubric', 'testCoverage']);
  assert.equal(d.regressions.find((r) => r.metric === 'rubric').from, 12);
  assert.equal(d.regressions.find((r) => r.metric === 'rubric').to, 9);
  assert.equal(d.tokenGrowth, 300);
  assert.equal(d.firstRun, false);

  // And the other direction: the same diff must report a recovery as an improvement, not silence.
  const back = diffSnapshots(worse, base);
  assert.equal(back.regressions.length, 0);
  assert.ok(back.improvements.some((r) => r.metric === 'rubric'));
});

test('diffSnapshots treats a safety hit as a regression and its removal as an improvement', () => {
  const mk = (safetyPass) => ({
    at: 'T', skills: [{
      name: 'a', contentHash: 'sha256:1', tokens: 100, rubricTotal: 12, rubricMax: 14, rubricPass: true,
      advisoryPassed: 8, advisoryTotal: 8, safetyPass, safetyWarnings: 0, antiPatterns: [],
      machinePaths: 0, testSpecs: 1, testErrors: 0, description: 'x',
      tier3: { liftMeasured: false, liftVintage: TIER3_STATE.UNMEASURED, outcomePassRateDelta: null, liftK: null, liftConsistencyMeasurable: false, regressionMeasured: false, regressionVintage: TIER3_STATE.UNMEASURED, regressionPassRateDelta: null, regressionRunsPerCondition: null, regressedCases: [], weakProbes: [] },
    }],
    health: { skillCount: 1, totalTokens: 100, maxOverlap: 0, topOverlaps: [], descriptionCollisions: [], withoutDescription: [] },
  });
  assert.equal(diffSnapshots(mk(true), mk(false)).regressions[0].metric, 'safety');
  assert.equal(diffSnapshots(mk(false), mk(true)).improvements[0].metric, 'safety');
});

test('a Tier-3 result vanishing is a regression; going stale is not', () => {
  const t3 = (over) => ({
    liftMeasured: true, liftVintage: TIER3_STATE.CURRENT, outcomePassRateDelta: 0.5, liftK: 3,
    liftConsistencyMeasurable: true, regressionMeasured: true, regressionVintage: TIER3_STATE.CURRENT,
    regressionPassRateDelta: 0, regressionRunsPerCondition: 3, regressedCases: [], weakProbes: [], ...over,
  });
  const mk = (tier3, contentHash = 'sha256:1') => ({
    at: 'T', skills: [{
      name: 'a', contentHash, tokens: 100, rubricTotal: 12, rubricMax: 14, rubricPass: true,
      advisoryPassed: 8, advisoryTotal: 8, safetyPass: true, safetyWarnings: 0, antiPatterns: [],
      machinePaths: 0, testSpecs: 1, testErrors: 0, description: 'x', tier3,
    }],
    health: { skillCount: 1, totalTokens: 100, maxOverlap: 0, topOverlaps: [], descriptionCollisions: [], withoutDescription: [] },
  });

  const lost = diffSnapshots(mk(t3()), mk(t3({ liftMeasured: false, liftVintage: TIER3_STATE.UNMEASURED, outcomePassRateDelta: null })));
  assert.ok(lost.regressions.some((r) => r.metric === 'liftEvidence'));

  // Editing the skill makes the old number describe text that no longer exists. That is scheduled
  // work, not a fault — reporting it as a regression would cry wolf on every skill edit.
  const stale = diffSnapshots(mk(t3()), mk(t3({ liftVintage: TIER3_STATE.STALE }), 'sha256:2'));
  assert.deepEqual(stale.regressions, []);
});

test('an empirical lift drop is only reported when both sides measured the SAME revision', () => {
  const mk = (delta, vintage, contentHash) => ({
    at: 'T', skills: [{
      name: 'a', contentHash, tokens: 100, rubricTotal: 12, rubricMax: 14, rubricPass: true,
      advisoryPassed: 8, advisoryTotal: 8, safetyPass: true, safetyWarnings: 0, antiPatterns: [],
      machinePaths: 0, testSpecs: 1, testErrors: 0, description: 'x',
      tier3: {
        liftMeasured: true, liftVintage: vintage, outcomePassRateDelta: delta, liftK: 3,
        liftConsistencyMeasurable: true, regressionMeasured: false, regressionVintage: TIER3_STATE.UNMEASURED,
        regressionPassRateDelta: null, regressionRunsPerCondition: null, regressedCases: [], weakProbes: [],
      },
    }],
    health: { skillCount: 1, totalTokens: 100, maxOverlap: 0, topOverlaps: [], descriptionCollisions: [], withoutDescription: [] },
  });
  const same = diffSnapshots(mk(0.75, TIER3_STATE.CURRENT, 'sha256:1'), mk(0.25, TIER3_STATE.CURRENT, 'sha256:1'));
  assert.ok(same.regressions.some((r) => r.metric === 'lift'));

  // Across revisions the two numbers measured different text; comparing them reports the edit.
  const across = diffSnapshots(mk(0.75, TIER3_STATE.CURRENT, 'sha256:1'), mk(0.25, TIER3_STATE.STALE, 'sha256:2'));
  assert.ok(!across.regressions.some((r) => r.metric === 'lift'));
});

test('the worst description overlap getting worse is a regression even with nothing over the threshold', () => {
  const mk = (maxOverlap) => ({
    at: 'T', skills: [],
    health: {
      skillCount: 0, totalTokens: 0, maxOverlap, collisionThreshold: COLLISION_THRESHOLD,
      topOverlaps: [{ pair: ['a', 'b'], overlap: maxOverlap }], descriptionCollisions: [], withoutDescription: [],
    },
  });
  assert.ok(diffSnapshots(mk(0.30), mk(0.55)).regressions.some((r) => r.metric === 'maxDescriptionOverlap'));
  // Epsilon-guarded: rounding noise must not manufacture an event.
  assert.deepEqual(diffSnapshots(mk(0.300), mk(0.310)).regressions, []);
});

test('the first run records a baseline and claims no regressions', () => {
  const next = snapshotLibrary({ skillsDir: tmpSkills({ a: skillMd({ name: 'a' }) }), at: 'T0' });
  const d = diffSnapshots(null, next);
  assert.equal(d.firstRun, true);
  assert.deepEqual(d.regressions, []);
  assert.deepEqual(d.added, ['a']);
  assert.equal(d.tokenGrowth, null);
});

test('tier3Debt names K<3 results as not-consistency-measurable rather than settled', () => {
  const snap = {
    at: 'T', skills: [{
      name: 'a', tier3: {
        liftMeasured: true, liftVintage: TIER3_STATE.CURRENT, liftK: 1, liftConsistencyMeasurable: false,
        regressionVintage: TIER3_STATE.UNMEASURED,
      },
    }],
  };
  const debt = tier3Debt(snap);
  assert.deepEqual(debt.underpowered, [{ skill: 'a', k: 1 }]);
  assert.deepEqual(debt.lift.current, ['a']);
  assert.deepEqual(debt.regression.unmeasured, ['a']);
});

// ─── recorded overlap history ────────────────────────────────────────────────

test('skillOverlapHistory skips runs that predate per-skill recording instead of drawing zeros', () => {
  const root = mkdtempSync(join(tmpdir(), 'ms-hist-'));
  const path = join(root, 'library-evals.jsonl');
  writeFileSync(path, [
    // An old-format run: no `nearest` map at all. It cannot speak about this skill.
    JSON.stringify({ at: '2026-01-01T00:00:00.000Z', maxOverlap: 0.5 }),
    JSON.stringify({ at: '2026-01-02T00:00:00.000Z', nearest: { a: [{ skill: 'b', overlap: 0.20 }] } }),
    // A run where the skill exists but has no neighbour — a real state, distinct from unmeasured.
    JSON.stringify({ at: '2026-01-03T00:00:00.000Z', nearest: { a: [] } }),
    JSON.stringify({ at: '2026-01-04T00:00:00.000Z', nearest: { a: [{ skill: 'b', overlap: 0.31 }] } }),
  ].join('\n') + '\n');
  try {
    const h = skillOverlapHistory('a', { path });
    assert.equal(h.points.length, 3, 'the pre-recording run is skipped, not zeroed');
    assert.equal(h.runsWithoutPerSkillData, 1, 'and it is COUNTED, so a short series looks short');
    assert.equal(h.firstRecordedAt, '2026-01-02T00:00:00.000Z');
    assert.equal(h.points[1].overlap, null, 'no neighbour is null, never 0 — a 0 would claim "no overlap"');
    assert.equal(h.points[1].nearest, null);
    assert.equal(h.latest.overlap, 0.31);
    assert.equal(h.delta, 0.11);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('skillOverlapHistory states no trend from a single point, and none at all from none', () => {
  const root = mkdtempSync(join(tmpdir(), 'ms-hist2-'));
  const path = join(root, 'library-evals.jsonl');
  try {
    writeFileSync(path, JSON.stringify({ at: '2026-01-02T00:00:00.000Z', nearest: { a: [{ skill: 'b', overlap: 0.2 }] } }) + '\n');
    const one = skillOverlapHistory('a', { path });
    assert.equal(one.points.length, 1);
    assert.equal(one.delta, null, 'one point is not a trend');

    // A skill absent from every recorded run has no series — and no fabricated start date.
    const none = skillOverlapHistory('zzz', { path });
    assert.deepEqual(none.points, []);
    assert.equal(none.firstRecordedAt, null);
    assert.equal(none.latest, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── the combined-score snapshot the Dashboard trend reads ───────────────────

test('scoreDistribution reports the denominator and never averages away a failure to score', async () => {
  const { scoreDistribution } = await import('../lib/library-eval.mjs');
  const root = tmpSkills({
    // A structurally plausible skill and a near-empty one — the point is the SHAPE of the result,
    // not the exact numbers, which belong to combinedScore's own tests.
    'alpha-skill': skillMd({ name: 'alpha-skill' }),
    'beta-skill': skillMd({ name: 'beta-skill', body: 'x\n' }),
  });
  try {
    const d = await scoreDistribution({ skillsDir: root });
    assert.equal(d.of, 2, 'the denominator is the whole corpus, not just what scored');
    assert.equal(d.scored + d.unscored, d.of, 'every skill is either scored or counted as unscored');
    if (d.scored > 0) {
      assert.equal(typeof d.avg, 'number');
      assert.equal(typeof d.median, 'number');
      assert.ok(d.passing >= 0 && d.passing <= d.scored);
      assert.ok(d.withTests >= 0 && d.withTests <= d.scored);
    } else {
      assert.equal(d.avg, null, 'nothing scored must read as null, never as 0 — 0 is a real score');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an empty corpus yields null averages, not zeros', async () => {
  const { scoreDistribution } = await import('../lib/library-eval.mjs');
  const root = tmpSkills({});
  try {
    const d = await scoreDistribution({ skillsDir: root });
    assert.equal(d.scored, 0);
    assert.equal(d.avg, null, 'an average of nothing is not 0/100 — a real corpus can score 0');
    assert.equal(d.median, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
