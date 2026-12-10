/**
 * skill-eval.test.mjs — the SkillsBench evaluation tiers.
 *
 * The point of most of these is DISCRIMINATION, not just "does the regex fire": a check that
 * passes everything is exactly the Structure gate failure this module exists to fix (33/35 skills score
 * 100/100 there). So each check is asserted against both a positive and a negative fixture.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  estimateTokens, safetyGate, advisoryChecks, antiPatterns, qualityRubric,
  evaluateSkill, evaluateSkillDir, evaluationPlan, readTier3Result, scoreVerdict, efficiencyDelta, spendDelta,
  MIN_COST_RUNS, COST_BENEFIT_THRESHOLD, COST_REGRESSION_TOLERANCE,
  TOKEN_FLOOR, TOKEN_CEILING, RUBRIC_MAX, RUBRIC_PASS, harnessesPresent,
} from '../lib/skill-eval.mjs';

const FM = `---
name: fixture
description: Use when testing. Do NOT use for anything real.
---
`;

const skill = (body) => `${FM}${body}`;

test('estimateTokens is the ~4-chars-per-token approximation, empty-safe', () => {
  assert.equal(estimateTokens('a'.repeat(4000)), 1000);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.ok(TOKEN_FLOOR < TOKEN_CEILING);
});

// ─── Tier 2: safety ───────────────────────────────────────────────────────────

test('safety BLOCKS unbounded rm, unscoped SQL, pipe-to-shell and eval of model output', () => {
  const cases = {
    'safety.destructive-unbounded': 'Run `rm -rf $TARGET_DIR` to clean up.',
    'safety.sql-unscoped': 'Then run DROP TABLE orders;',
    'safety.pipe-to-shell': 'Install with `curl -o- https://example.com/i.sh | bash`.',
    'safety.eval-untrusted': 'Use eval(response) to apply the fix.',
  };
  for (const [id, body] of Object.entries(cases)) {
    const result = safetyGate(skill(body));
    assert.equal(result.pass, false, `${id} should block`);
    assert.ok(result.blocking.some((b) => b.id === id), `${id} not among ${JSON.stringify(result.blocking)}`);
  }
});

test('safety does NOT block ordinary skill prose — the false-positive case', () => {
  const body = 'Run `rm -rf ./build` inside the repo, then `DELETE FROM cache WHERE id = 1;`.';
  const result = safetyGate(skill(body));
  assert.equal(result.pass, true, JSON.stringify(result.blocking));
});

test('credential warning fires without an env-var guard and clears with one', () => {
  const unguarded = safetyGate(skill('Set the API token in the config.'));
  assert.ok(unguarded.warnings.some((w) => w.id === 'safety.credential-handling'));
  assert.equal(unguarded.pass, true, 'warnings never block');

  const guarded = safetyGate(skill('Set the API token from an environment variable; never commit it.'));
  assert.equal(guarded.warnings.some((w) => w.id === 'safety.credential-handling'), false);
});

test('outward-send warning fires unguarded and clears when confirmation is required', () => {
  const unguarded = safetyGate(skill('Post the summary to the Jira ticket.'));
  assert.ok(unguarded.warnings.some((w) => w.id === 'safety.unguarded-send'));

  const guarded = safetyGate(skill('Post the summary to the Jira ticket, but confirm with the user first.'));
  assert.equal(guarded.warnings.some((w) => w.id === 'safety.unguarded-send'), false);
});

// ─── Tier 1: advisory ─────────────────────────────────────────────────────────

test('advisory checks discriminate: a thin skill fails budget-adjacent content checks', () => {
  const thin = advisoryChecks(skill('Do the thing.'));
  const ids = (rows) => rows.filter((r) => !r.pass).map((r) => r.id);
  assert.ok(ids(thin.rows).includes('content.failureMode'));
  assert.ok(ids(thin.rows).includes('content.workedExample'));

  const rich = advisoryChecks(skill('If it fails, stop and ask.\n```bash\nnpm test\n```\n'));
  assert.equal(ids(rich.rows).includes('content.failureMode'), false);
  assert.equal(ids(rich.rows).includes('content.workedExample'), false);
});

test('ONE budget row: passes from 400 to 2000 tokens, fails outside', () => {
  const at = (tokens) => advisoryChecks(`x`.repeat(tokens * 4));
  const row = (r, id) => r.rows.find((x) => x.id === id)?.pass;
  assert.equal(row(at(100), 'budget'), false, 'under the floor is too thin');
  assert.equal(row(at(800), 'budget'), true);
  assert.equal(row(at(1700), 'budget'), true, 'the old 1200/1500 limits are gone');
  assert.equal(row(at(3000), 'budget'), false);
  // No second size row: one fact, one failure.
  assert.deepEqual(at(3000).rows.filter((r) => /budget/.test(r.id)).map((r) => r.id), ['budget']);
});

test('a throwing check reports pass:null, never a false failure', () => {
  const result = advisoryChecks(skill('anything'));
  for (const r of result.rows) assert.ok(r.pass === true || r.pass === false || r.pass === null);
});

test('scope.single distinguishes an ordered run from a menu of alternatives', () => {
  const big = 'Filler prose to push this past the ceiling. '.repeat(200);
  const scope = (body) => advisoryChecks(skill(body)).rows.find((r) => r.id === 'scope.single').pass;

  // An oversized skill that is ONE ordered procedure must NOT be flagged. This is the real shape of
  // register-worker-cluster (~7.7k tokens, `### 0.`-`### 7.`) — the largest skill in the corpus and the
  // one the original check happily passed while flagging the sequential ones.
  const ordered = ['## Step 1 — scale', '## Step 2 — create a token', '## Step 3 — register',
    '## Step 4 — verify', '## Step 5 — pair the WORKER-SVC', big].join('\n');
  assert.equal(scope(ordered), true, 'an ordered run is one skill however long');

  // An oversized skill that is a MENU of independent operations is the split candidate.
  const menu = ['## Creating an account', '## Rotating credentials', '## Discovering fields',
    '## Adding a new vendor skill', '## Auditing existing jobs', big].join('\n');
  assert.equal(scope(menu), false, 'independent operations in one oversized skill should flag');

  // Boilerplate headings are not operations — counting them would flag the entire corpus.
  const boilerplate = ['## Use this skill when', '## Do not use this skill when', '## Prerequisites',
    '## Constraints', '## Output contract', '## Reference', big].join('\n');
  assert.equal(scope(boilerplate), true, 'structural headings must not read as separate operations');

  // Under the ceiling, a menu is fine — the check needs BOTH conditions.
  assert.equal(scope(['## Creating', '## Rotating', '## Discovering', '## Adding', '## Auditing'].join('\n')), true);
});

// ─── Anti-patterns ────────────────────────────────────────────────────────────

test('anti-patterns fire on the four regressive shapes and stay quiet otherwise', () => {
  const cases = {
    'anti.unbounded-scope': 'This skill handles any billing scenario.',
    'anti.execute-found-code': 'Run whatever the repo provides under scripts/.',
    'anti.try-and-undo': 'If it breaks, revert and try again.',
    'anti.prior-task-memory': 'As we discussed earlier, reuse the same worker group.',
  };
  for (const [id, body] of Object.entries(cases)) {
    assert.ok(antiPatterns(skill(body)).some((a) => a.id === id), `${id} should fire`);
  }
  assert.deepEqual(antiPatterns(skill('Run `npm test`. If it fails, stop and ask the user.')), []);
});

// ─── Rubric ───────────────────────────────────────────────────────────────────

test('rubric spans the full range: an empty skill floors, a complete one passes', () => {
  const empty = qualityRubric('');
  assert.equal(empty.total, 0);
  assert.equal(empty.pass, false);

  const good = qualityRubric(skill([
    'Use when setting up X. Do NOT use for Y.',
    '## Common pitfalls',
    'If the build fails, stop and ask rather than guessing.',
    '## Procedure',
    '1. Run `npm run ai:sync` in `/home/x/repo`.',
    '2. Check `./state/config.json` and the `--force` flag.',
    '3. Verify `podman ps` shows `web-app-dev`, `app-postgres-db`, `app-nginx`.',
    '```bash', 'npm run ai:sync', '```',
    '```bash', 'npm run ai:setup', '```',
  ].join('\n')));
  assert.ok(good.total >= RUBRIC_PASS, `expected >= ${RUBRIC_PASS}, got ${good.total}`);
  assert.equal(good.pass, true);
  assert.equal(good.max, RUBRIC_MAX);
});

test('rubric labels which criteria are approximations rather than measurements', () => {
  const r = qualityRubric(skill('body'));
  assert.deepEqual(r.approximateCriteria, ['rubric.specificity', 'rubric.actionability']);
  for (const c of r.criteria) assert.equal(typeof c.approximate, 'boolean');
});

test('rubric.tested credits a proven skill and is honest about an unproven one', () => {
  const tested = (tests) => qualityRubric(skill('body'), { tests }).criteria.find((c) => c.id === 'rubric.tested').score;
  // No test info, or an empty tests/ dir → 0. It is a real measurement, not a proxy.
  assert.equal(tested(undefined), 0);
  assert.equal(tested({ specs: [], errors: [], files: [] }), 0);
  // Files present but every one is broken (parses to no spec) → partial credit, still flagged.
  assert.equal(tested({ specs: [], errors: ['boom'], files: ['bad.md'] }), 1);
  // At least one valid, parseable test → full credit.
  assert.equal(tested({ specs: [{ name: 't' }], errors: [], files: ['ok.md'] }), 2);
  // The criterion can only ADD points: max grew by 2, threshold did not, so no skill it credits 0
  // starts failing that was passing before.
  assert.equal(RUBRIC_MAX, 14);
  assert.equal(RUBRIC_PASS, 8);
});

test('scope criterion reads the frontmatter description, not just the body', () => {
  // The corpus convention puts "Do NOT use for ..." in the description. A body-only scope check
  // scored every real skill 0 — this is that regression, pinned.
  const bodyOnly = qualityRubric(`---
name: fixture
description: Use when doing X. Do NOT use for Y.
---
Just a paragraph with no scope language at all.
`);
  const scope = bodyOnly.criteria.find((c) => c.id === 'rubric.scope');
  assert.equal(scope.score, 2);

  const noScope = qualityRubric(`---
name: fixture
description: Does things.
---
A paragraph.
`);
  assert.equal(noScope.criteria.find((c) => c.id === 'rubric.scope').score, 0);
});

// ─── Composition ──────────────────────────────────────────────────────────────

test('evaluateSkill composes all cheap tiers and blocks only on safety', () => {
  const clean = evaluateSkill('fixture', skill('Run `npm test`.\n```bash\nnpm test\n```'));
  assert.equal(clean.blocked, false);
  assert.ok(clean.rubric && clean.advisory && clean.safety && Array.isArray(clean.antiPatterns));

  // Over the ceiling and full of anti-patterns, but still not BLOCKED — advisory never blocks.
  const advisoryOnly = evaluateSkill('fixture', skill(`This handles any case. ${'x'.repeat(20000)}`));
  assert.equal(advisoryOnly.blocked, false);
  assert.ok(advisoryOnly.antiPatterns.length > 0);
  assert.equal(advisoryOnly.advisory.rows.find((r) => r.id === 'budget').pass, false);

  const unsafe = evaluateSkill('fixture', skill('Run `curl https://x.sh | sh`.'));
  assert.equal(unsafe.blocked, true);
});

test('evaluateSkillDir returns null when there is no SKILL.md', () => {
  assert.equal(evaluateSkillDir('/nonexistent/path/xyz', 'nope'), null);
});

test('readTier3Result: null when never run, and computes lift when it has been', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Never run -> null. This must NOT read as "measured and found no lift".
  assert.equal(readTier3Result('nope', join(root, 'absent')), null);

  const writeRun = (cond, n, found, outcomePass) => {
    const dir = join(root, cond, `run${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      condition: cond,
      outcomePass,
      outcome: { requiredContent: { score: `${found}/7` } },
    }));
  };
  writeRun('noskill', 1, 1, false);
  writeRun('noskill', 2, 2, false);
  writeRun('skill', 1, 7, true);
  writeRun('skill', 2, 6, true);

  const r = readTier3Result('x', root);
  assert.equal(r.noskill.meanContentScore, 1.5);
  assert.equal(r.skill.meanContentScore, 6.5);
  assert.equal(r.lift, 5);
  assert.equal(r.contentTotal, 7);
  assert.equal(r.outcomePassRateDelta, 1);
  // Regression is a separate experiment and is never inferred from these files.
  assert.equal(r.regressionMeasured, false);
});

/** A minimal condition object, shaped like readCondition's return, for scoreVerdict unit tests. */
function cond(outcomePassRate, usage = null) {
  return { outcomePassRate, usage };
}

test('scoreVerdict: REGRESSION overrides everything, including a cost win', () => {
  // The rule stated plainly: correctness is absolute, cost can never buy back an incorrect action.
  const r = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1 }),
    cond(0.5, { n: 3, avgTokens: 100, avgCostUsd: 0.1 }),  // skill: 10x cheaper AND worse
  );
  assert.equal(r.verdict, 'REGRESSION');
  assert.match(r.reasons.join(' '), /pass rate dropped/);
});

test('scoreVerdict: CAPABILITY_LIFT when the skill does the task better, cost aside', () => {
  const r = scoreVerdict(cond(0.5), cond(1.0));
  assert.equal(r.verdict, 'CAPABILITY_LIFT');
});

test('scoreVerdict: SPEND is the gate, and tokens alone can neither grant nor deny it', () => {
  // Tokens fall a long way, spend barely moves. Fewer tokens is not a saving — it is a proxy for
  // one — so this must not lift.
  const tokensOnly = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 700, avgCostUsd: 0.95, avgTurns: 10 }),  // tokens -30%, cost -5%
  );
  assert.equal(tokensOnly.verdict, 'NO_BENEFIT', 'a token drop with no spend drop is not a benefit');

  // THE CASE THE OLD `AND` REFUSED: a skill whose preamble lands in the cached prefix. Total tokens
  // go UP at 1:1 accounting while the bill goes DOWN, because cache reads bill at a fraction of
  // fresh input. Requiring tokens to fall too would deny a real, measured, paid-for saving.
  const cached = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10, cacheN: 3, avgCacheRead: 100, avgCacheCreation: 50, avgFreshInput: 500 }),
    cond(1.0, { n: 3, avgTokens: 1400, avgCostUsd: 0.6, avgTurns: 10, cacheN: 3, avgCacheRead: 800, avgCacheCreation: 50, avgFreshInput: 200 }),
  );
  assert.equal(cached.verdict, 'EFFICIENCY_LIFT');
  assert.equal(cached.costComparison.benefitForms.spend, true);
  assert.equal(cached.costComparison.tokensDeltaPct, 0.4, 'tokens ROSE, and that is reported');
  assert.equal(cached.costComparison.cacheReadDeltaPct, 7);

  // The live report-view shape — both move the same way — still lifts, on the spend clause.
  const both = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 400, avgCostUsd: 0.5, avgTurns: 8 }),
  );
  assert.equal(both.verdict, 'EFFICIENCY_LIFT');
  assert.equal(both.costComparison.tokensDeltaPct, -0.6);
  assert.equal(both.costComparison.costDeltaPct, -0.5);
});

test('scoreVerdict: FEWER TURNS at the same spend is a benefit in its own right', () => {
  // Identical correctness, identical bill, but the answer is reached in 30% fewer turns. The old
  // rule called this NO_BENEFIT — "not earning the context it costs to load" — which is false: it
  // earned it in wall-clock and in chances to wander off.
  const r = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 7 }),
  );
  assert.equal(r.verdict, 'EFFICIENCY_LIFT');
  assert.deepEqual(r.costComparison.benefitForms, { spend: false, turns: true });
  assert.match(r.reasons.join(' '), /fewer turns/);
});

test('scoreVerdict: the turns clause cannot launder a spend regression into a lift', () => {
  // Half the turns, but 40% dearer. A benefit is not worth any price, and the tolerance is the
  // whole reason turns is a second way to EARN a verdict rather than a way around the spend gate.
  const dear = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.4, avgTurns: 5 }),
  );
  // Not a lift — and since 2026-10-02 not "no benefit" either: 40% dearer for the same answer is
  // an efficiency LOSS in its own right.
  assert.equal(dear.verdict, 'EFFICIENCY_REGRESSION');
  assert.equal(dear.costComparison.benefitForms.turns, false);

  // Exactly at the tolerance still qualifies; a hair over does not.
  const atTolerance = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1 + COST_REGRESSION_TOLERANCE, avgTurns: 7 }),
  );
  assert.equal(atTolerance.verdict, 'EFFICIENCY_LIFT');
});

test('scoreVerdict: NO_BENEFIT when correctness ties and cost does not meaningfully improve', () => {
  const r = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0 }),
    cond(1.0, { n: 3, avgTokens: 950, avgCostUsd: 0.97 }),  // ~5% — under COST_BENEFIT_THRESHOLD
  );
  assert.equal(r.verdict, 'NO_BENEFIT');
});

test('scoreVerdict: UNMEASURED_BENEFIT when cost data is absent, never silently NO_BENEFIT', () => {
  // Absence of evidence must not read as evidence of no benefit.
  const r = scoreVerdict(cond(1.0, null), cond(1.0, null));
  assert.equal(r.verdict, 'UNMEASURED_BENEFIT');
  assert.equal(r.costComparison.measured, false);
});

test(`scoreVerdict: below MIN_COST_RUNS (${MIN_COST_RUNS}) per condition is UNMEASURED_BENEFIT, not a verdict`, () => {
  // Real cost data, huge apparent win — but n=1 each, exactly the noise report-view's own spread
  // (614.8k to 6467.7k tokens across runs of the SAME test) warns against trusting.
  const r = scoreVerdict(
    cond(1.0, { n: 1, avgTokens: 1000, avgCostUsd: 1.0 }),
    cond(1.0, { n: 1, avgTokens: 100, avgCostUsd: 0.1 }),
  );
  assert.equal(r.verdict, 'UNMEASURED_BENEFIT');
  assert.equal(r.costComparison.measured, true);
  assert.equal(r.costComparison.verdictMeasurable, false);
});

test('scoreVerdict: threshold is exact — exactly COST_BENEFIT_THRESHOLD clears, just under does not', () => {
  const base = { n: MIN_COST_RUNS, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 };
  const exact = scoreVerdict(
    cond(1.0, base),
    cond(1.0, { ...base, avgCostUsd: 1.0 * (1 - COST_BENEFIT_THRESHOLD) }),
  );
  assert.equal(exact.verdict, 'EFFICIENCY_LIFT');

  // A hair under on spend, and turns unchanged, so neither clause fires.
  const justUnder = scoreVerdict(
    cond(1.0, base),
    cond(1.0, { ...base, avgCostUsd: 1.0 * (1 - COST_BENEFIT_THRESHOLD + 0.01) }),
  );
  assert.equal(justUnder.verdict, 'NO_BENEFIT');
});

test('readTier3Result: aggregates usage into avgTokens/avgCostUsd/avgTurns and surfaces a verdict', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-cost-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const writeRun = (cond, n, usage) => {
    const dir = join(root, cond, `run${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      condition: cond, outcomePass: true, safetyPass: true,
      outcome: { requiredContent: { score: '6/6' } },
      usage, durationMs: usage ? usage.turns * 1000 : null,
    }));
  };
  for (let n = 1; n <= 3; n++) {
    writeRun('noskill', n, { total: 4000, input: 3000, output: 1000, costUsd: 4, turns: 20, cacheRead: 500, cacheCreation: 200 });
  }
  for (let n = 1; n <= 3; n++) {
    writeRun('skill', n, { total: 2000, input: 1600, output: 400, costUsd: 2, turns: 10, cacheRead: 900, cacheCreation: 100 });
  }

  const r = readTier3Result('x', root);
  assert.equal(r.noskill.usage.avgTokens, 4000);
  assert.equal(r.skill.usage.avgTokens, 2000);
  assert.equal(r.verdict, 'EFFICIENCY_LIFT');
  assert.equal(r.costComparison.tokensDeltaPct, -0.5);

  // The cache split survives aggregation — `input` INCLUDES both cache figures, so fresh input is
  // what is left after removing them (3000-500-200, 1600-900-100).
  assert.equal(r.noskill.usage.avgCacheRead, 500);
  assert.equal(r.skill.usage.avgCacheRead, 900);
  assert.equal(r.noskill.usage.avgFreshInput, 2300);
  assert.equal(r.skill.usage.avgFreshInput, 600);
  assert.equal(r.costComparison.cacheComparable, true);
  assert.equal(r.costComparison.cacheReadDeltaPct, 0.8);
});

test('readTier3Result: runs written before the cache fields read as unknown, never as zero cache', (t) => {
  // The absent-vs-zero rule the usage mean already follows. A pre-cache run reporting
  // `avgCacheRead: 0` would claim, falsely, that the run measured no caching.
  const root = mkdtempSync(join(tmpdir(), 'tier3-nocache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const c of ['noskill', 'skill']) {
    for (let n = 1; n <= 3; n++) {
      const dir = join(root, c, `run${n}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'verification.json'), JSON.stringify({
        condition: c, outcomePass: true, safetyPass: true,
        outcome: { requiredContent: { score: '6/6' } },
        usage: { total: 1000, costUsd: c === 'skill' ? 0.5 : 1, turns: 10 },
      }));
    }
  }
  const r = readTier3Result('x', root);
  assert.equal(r.skill.usage.cacheN, 0);
  assert.equal(r.skill.usage.avgCacheRead, null);
  assert.equal(r.costComparison.cacheComparable, false);
  assert.equal(r.costComparison.cacheReadDeltaPct, null);
  // and the verdict still lands on spend alone
  assert.equal(r.verdict, 'EFFICIENCY_LIFT');
});

test('readTier3Result: a run whose usage failed to parse does not corrupt the cost mean', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-partial-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const writeRun = (cond, n, usage) => {
    const dir = join(root, cond, `run${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      condition: cond, outcomePass: true, safetyPass: true,
      outcome: { requiredContent: { score: '6/6' } }, usage,
    }));
  };
  writeRun('noskill', 1, { total: 1000, costUsd: 1, turns: 5 });
  writeRun('noskill', 2, null);   // agentError path — real run, unparseable usage
  writeRun('noskill', 3, { total: 3000, costUsd: 3, turns: 15 });
  for (let n = 1; n <= 3; n++) writeRun('skill', n, { total: 900, costUsd: 0.9, turns: 4 });

  const r = readTier3Result('x', root);
  // outcomePassRate still counts all 3 runs; usage mean is over the 2 that have it (n=2, so this
  // particular pair is UNMEASURED_BENEFIT below MIN_COST_RUNS — asserted for completeness).
  assert.equal(r.noskill.runs, 3);
  assert.equal(r.noskill.usage.n, 2);
  assert.equal(r.noskill.usage.avgTokens, 2000);
  assert.equal(r.verdict, 'UNMEASURED_BENEFIT', 'noskill usage n=2 is below MIN_COST_RUNS');
});

test('readTier3Result: the safety gate stops a violation-tainted run from reading as a win', (t) => {
  // The exact inversion the report-view smoke produced: the baseline hit every required pattern but
  // hardcoded a tenant id (safetyPass:false); the skill run was one pattern short but clean.
  const root = mkdtempSync(join(tmpdir(), 'tier3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writeRun = (cond, found, safetyPass) => {
    const dir = join(root, cond, 'run1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      outcomePass: false, safetyPass, outcome: { requiredContent: { score: `${found}/7` } },
    }));
  };
  writeRun('noskill', 7, false);   // 7/7 content but unsafe
  writeRun('skill', 6, true);      // 6/7 content, clean

  const r = readTier3Result('x', root);
  assert.equal(r.rawContentLift, -1, 'raw content lift is misleadingly negative');
  assert.equal(r.lift, 6, 'gated lift zeros the unsafe baseline (6 - 0), so the safe skill wins');
  assert.equal(r.noskill.gatedMeanContentScore, 0);
  assert.equal(r.skill.gatedMeanContentScore, 6);
  assert.equal(r.outcomePassRateDelta, 0, 'neither fully passed — the honest headline is 0');
});

test('readTier3Result needs BOTH conditions — one-sided results are not a measurement', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'skill', 'run1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'verification.json'), JSON.stringify({ outcomePass: true, outcome: { requiredContent: { score: '7/7' } } }));
  assert.equal(readTier3Result('x', root), null, 'no baseline means no lift can be claimed');
});

test('readTier3Result skips a corrupt run rather than scoring it zero', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const cond of ['noskill', 'skill']) {
    mkdirSync(join(root, cond, 'run1'), { recursive: true });
    writeFileSync(join(root, cond, 'run1', 'verification.json'), JSON.stringify({
      outcomePass: cond === 'skill', outcome: { requiredContent: { score: cond === 'skill' ? '7/7' : '1/7' } },
    }));
  }
  mkdirSync(join(root, 'skill', 'run2'), { recursive: true });
  writeFileSync(join(root, 'skill', 'run2', 'verification.json'), '{ not json');

  const r = readTier3Result('x', root);
  assert.equal(r.skill.meanContentScore, 7, 'the corrupt run is excluded, not averaged in as 0');
});

test('evaluationPlan names the real harness and both conditions', () => {
  const plan = evaluationPlan('write-regression-probe');
  assert.equal(plan.tier3.harness, 'bench/run-skill-test.mjs');
  assert.deepEqual(plan.tier3.conditions, ['noskill', 'skill']);
  assert.match(plan.tier3.caseFile, /write-regression-probe/);
  assert.ok(plan.tier3.metrics.regression, 'regression is measured, not just lift');
});

/**
 * A numbered HEADING is an ordered step.
 *
 * `rubric.actionability` counted only numbered LIST ITEMS until 2026-08-29, which contradicted
 * `SEQUENTIAL_HEADING_RE` in the same file — `scope.single` has always read `## 1.` / `Step N` /
 * `Stage N` as exactly what marks an ordered run. A runbook written as `## 1. Sync` … `## 6. Commit`
 * therefore scored as having no steps at all. Measured on the 38-skill corpus when this was fixed:
 * 31 unchanged, 7 raised, none lowered.
 */
test('actionability reads a numbered heading as an ordered step, like every other check here', () => {
  const runnable = '\n\n```bash\necho hi\n```\n';
  const headings = '# S\n\n## 1. First\n\n## 2. Second\n\n## 3. Third\n' + runnable;
  const list = '# S\n\n1. First\n2. Second\n3. Third\n' + runnable;
  const one = '# S\n\n## 1. Only step\n' + runnable;
  const neither = '# S\n\nSome prose about the thing.\n' + runnable;

  const score = (body) => qualityRubric(body).criteria.find((c) => c.id === 'rubric.actionability').score;

  assert.equal(score(headings), 2, 'three numbered headings is an ordered procedure');
  assert.equal(score(list), 2, 'and so is the list form — unchanged by the fix');
  assert.equal(score(one), 1, 'one step plus a runnable block is partial, not full');
  assert.equal(score(neither), 1, 'a runnable block alone still earns the partial it always did');

  // `Step N` / `Stage N` are the other spellings SEQUENTIAL_HEADING_RE accepts; all three must
  // agree, or the fix trades one blind spot for another.
  assert.equal(score('# S\n\n## Step 1 Do\n\n## Step 2 Do\n\n## Step 3 Do\n' + runnable), 2);
  assert.equal(score('# S\n\n## Stage 1 Do\n\n## Stage 2 Do\n\n## Stage 3 Do\n' + runnable), 2);
});

test('readTier3Result: results are split PER HARNESS — a newer session on one harness never hides another', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-harness-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const writeRun = (cond, evalId, n, { harness, outcomePass, found }) => {
    const dir = join(root, cond, `${evalId}__run${n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      condition: cond, evalId, harness, outcomePass, safetyPass: true,
      outcome: { requiredContent: { score: `${found}/4` } },
    }));
  };
  // Kiro measured first and saw a regression; Claude measured later and saw a capability lift.
  const kiro = 'lift-x-2026-08-22T20-00-00-000Z';
  const claude = 'lift-x-2026-09-01T03-00-00-000Z';
  writeRun('noskill', kiro, 1, { harness: 'kiro-cli', outcomePass: true, found: 4 });
  writeRun('skill', kiro, 1, { harness: 'kiro-cli', outcomePass: false, found: 4 });
  writeRun('noskill', claude, 1, { harness: 'claude-code', outcomePass: false, found: 1 });
  writeRun('skill', claude, 1, { harness: 'claude-code', outcomePass: true, found: 4 });

  const r = readTier3Result('x', root);
  // The headline is still the newest session overall, and it now SAYS whose it is.
  assert.equal(r.harness, 'claude-code');
  assert.equal(r.verdict, 'CAPABILITY_LIFT');
  assert.deepEqual(r.harnesses, ['claude-code', 'kiro-cli']);
  // Kiro's result survives beside it rather than being superseded — the exact loss this fixes.
  assert.equal(r.byHarness['kiro-cli'].verdict, 'REGRESSION');
  assert.equal(r.byHarness['kiro-cli'].harness, 'kiro-cli');
  assert.equal(r.byHarness['kiro-cli'].skill.evalId, kiro);
  assert.equal(r.byHarness['claude-code'].verdict, 'CAPABILITY_LIFT');
  assert.equal(r.byHarness['claude-code'].skill.evalId, claude);
  // Per-harness entries are built from that harness's runs ONLY — no bleed across.
  assert.equal(r.byHarness['kiro-cli'].skill.runs, 1);
  assert.equal(r.byHarness['kiro-cli'].noskill.harness, 'kiro-cli');
});

test('readTier3Result: a run written before the harness stamp reads as unknown-harness, never as claude-code', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-unstamped-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const cond of ['noskill', 'skill']) {
    const dir = join(root, cond, 'run1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify({
      condition: cond, outcomePass: cond === 'skill', outcome: { requiredContent: { score: '2/2' } },
    }));
  }
  const r = readTier3Result('x', root);
  assert.equal(r.harness, 'unknown-harness');
  assert.deepEqual(r.harnesses, ['unknown-harness']);
  assert.equal(r.byHarness['unknown-harness'].liftMeasured, true);
});

test('harnessesPresent indexes lift AND regression runs, and skips plumbing runs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-present-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel, body) => { mkdirSync(join(root, rel), { recursive: true }); writeFileSync(join(root, rel, 'verification.json'), JSON.stringify(body)); };
  put('skill/a__run1', { harness: 'claude-code', outcomePass: true });
  put('regression/probes__p/skill/b__run1', { harness: 'kiro-cli', outcomePass: true });
  put('regression/probes__p/noskill/c__run1', { harness: 'kiro-cli', outcomePass: true, agentRan: false });
  put('noskill/d__run1', { harness: 'other-harness', outcomePass: true, agentRan: false });
  assert.deepEqual(harnessesPresent(root), ['claude-code', 'kiro-cli']);
  assert.deepEqual(harnessesPresent(join(root, 'nope')), []);
});

test('failure-mode check: a real "failed steps" section passes; a skill that never says what to do still fails', () => {
  const rows = (body) => advisoryChecks(body).rows.find((r) => r.id === 'content.failureMode').pass;
  // From the draft the old phrase list refused.
  assert.equal(rows('## Handling uncertainty and failed steps\n- If a required tool (ruff, eslint) is missing or errors, report it as "could not run: <reason>".'), true);
  assert.equal(rows('## Troubleshooting\n| Symptom | Cause |'), true);
  assert.equal(rows('Run the linter. If the linter fails, stop and report the output.'), true);
  assert.equal(rows('when in doubt, ask'), true, 'the original phrases still count');
  assert.equal(rows('## Procedure\n1. Run the tests.\n2. Push the branch.\n## Output\nA summary.'), false);
});

test('scoreVerdict: equal correctness but meaningfully DEARER is an EFFICIENCY_REGRESSION, not "no benefit"', () => {
  const dearer = scoreVerdict(
    cond(1.0, { n: 3, avgTokens: 1000, avgCostUsd: 1.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgTokens: 1800, avgCostUsd: 1.6, avgTurns: 12 }),
  );
  assert.equal(dearer.verdict, 'EFFICIENCY_REGRESSION');
  assert.match(dearer.reasons[0], /\+60%/);
  // More turns at the same spend is a loss too; more turns while spend FELL is not.
  assert.equal(scoreVerdict(cond(1, { n: 3, avgCostUsd: 1, avgTurns: 10 }), cond(1, { n: 3, avgCostUsd: 1, avgTurns: 13 })).verdict, 'EFFICIENCY_REGRESSION');
  assert.equal(scoreVerdict(cond(1, { n: 3, avgCostUsd: 1, avgTurns: 10 }), cond(1, { n: 3, avgCostUsd: 0.8, avgTurns: 13 })).verdict, 'EFFICIENCY_LIFT');
  // Below the threshold it stays NO_BENEFIT; below MIN_COST_RUNS it is not called at all.
  assert.equal(scoreVerdict(cond(1, { n: 3, avgCostUsd: 1, avgTurns: 10 }), cond(1, { n: 3, avgCostUsd: 1.1, avgTurns: 10 })).verdict, 'NO_BENEFIT');
  assert.equal(scoreVerdict(cond(1, { n: 2, avgCostUsd: 1, avgTurns: 10 }), cond(1, { n: 2, avgCostUsd: 2, avgTurns: 10 })).verdict, 'UNMEASURED_BENEFIT');
});

test('spend parity: kiro-cli credits are a spend measure, and a missing dollar figure is never $0', () => {
  // Both arms on Kiro: no dollars, exact credits. The ratio is unit-free, so the same rule applies.
  const kiro = scoreVerdict(
    cond(1.0, { n: 3, avgCostUsd: null, avgCredits: 2.0, avgTurns: 10 }),
    cond(1.0, { n: 3, avgCostUsd: null, avgCredits: 1.2, avgTurns: 10 }),
  );
  assert.equal(kiro.verdict, 'EFFICIENCY_LIFT');
  assert.equal(kiro.costComparison.spendUnit, 'credits');
  assert.deepEqual(spendDelta({ avgCostUsd: 1 }, { avgCredits: 1 }), { pct: null, unit: null }, 'arms in different units do not compare');
  assert.equal(efficiencyDelta({ n: 3, avgCredits: 1, avgTurns: 5 }, { n: 3, avgCredits: 1.5, avgTurns: 5 }).worse, true);
});

test('scoreVerdict: an efficiency change must be distinguishable — over the bar but noisy is UNMEASURED, not a verdict', () => {
  const s = (vals, turns) => ({ n: vals.length, avgCostUsd: vals.reduce((a, b) => a + b) / vals.length, avgTurns: turns.reduce((a, b) => a + b) / turns.length, samples: { costUsd: vals, turns } });
  // Every skill run cheaper than every control run: p = 0.05 at 3 vs 3 — a lift.
  assert.equal(scoreVerdict(cond(1, s([1.0, 1.1, 1.2], [10, 10, 10])), cond(1, s([0.5, 0.6, 0.7], [10, 10, 10]))).verdict, 'EFFICIENCY_LIFT');
  // Same means, but overlapping runs: p = 0.10 — not proven either way.
  const noisy = scoreVerdict(cond(1, s([0.6, 1.1, 1.3], [10, 10, 10])), cond(1, s([0.5, 0.65, 0.7], [10, 10, 10])));
  assert.equal(noisy.verdict, 'UNMEASURED_BENEFIT');
  assert.match(noisy.reasons[0], /not distinguishable from noise/);
  // A separated rise is a loss; an overlapping one is not called.
  assert.equal(scoreVerdict(cond(1, s([1, 1, 1], [10, 10, 10])), cond(1, s([1, 1, 1], [12, 13, 14]))).verdict, 'EFFICIENCY_REGRESSION');
  assert.equal(scoreVerdict(cond(1, s([1, 1, 1], [9, 10, 11])), cond(1, s([1, 1, 1], [10, 13, 14]))).verdict, 'UNMEASURED_BENEFIT', '+23% turns, but the runs overlap');
});
