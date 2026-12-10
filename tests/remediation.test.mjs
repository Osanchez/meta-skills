/**
 * remediation.test.mjs — every failing check must tell a reviewer what to do about it.
 *
 * The gap this closes: the review breakdown printed `structure.trigger.negative — fail` and nothing
 * else. A reviewer could see that something failed without learning what was expected or how to
 * satisfy it, which makes the breakdown decorative.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REMEDIATION, GATE_GROUPS, enrichRows, rowFindings, fixBrief, groupRows } from '../lib/remediation.mjs';
import { runGates } from '../lib/gates.mjs';
import { SKILLS_DIR } from '../lib/paths.mjs';

test('every check the LIVE corpus can fail carries fix guidance', async () => {
  // Calibrated against the real corpus rather than a fixture: a remediation map that covers only
  // the ids someone remembered is exactly the gap this exists to close.
  const skills = readdirSync(SKILLS_DIR).filter((n) => !n.startsWith('.'));
  const seen = new Set();
  const gaps = new Set();
  for (const s of skills) {
    const r = await runGates(join(SKILLS_DIR, s), s);
    for (const row of enrichRows(r.rows)) {
      seen.add(row.id);
      if (row.pass === false && !row.fix) gaps.add(row.id);
    }
  }
  assert.ok(seen.size >= 20, `expected to observe the real check set, saw ${seen.size}`);
  assert.deepEqual([...gaps], [], 'these failing checks give a reviewer nothing to act on');
});

test("a row's own hint wins over the generic map", () => {
  // Advisory checks ship remediation WITH the check. Overwriting it with something generic would
  // replace specific advice with vaguer advice.
  const [row] = enrichRows([{ id: 'advisory.budget', pass: false, hint: 'split it into focused skills' }]);
  assert.equal(row.fix, 'split it into focused skills');
});

test('an unknown check id gets NO invented guidance', () => {
  const [row] = enrichRows([{ id: 'gate9.not-a-real-check', pass: false }]);
  assert.equal(row.fix, null);
  assert.equal(row.expected, null);
});

test('rowFindings decodes each structured shape the gates actually emit', () => {
  assert.deepEqual(rowFindings({ errors: ['missing SKILL.md'] }), ['missing SKILL.md']);
  assert.deepEqual(rowFindings({ missing: ['assets/x.md'] }), ['assets/x.md']);
  assert.deepEqual(rowFindings({ blocking: [{ label: 'unscoped SQL', why: 'no WHERE' }] }), ['unscoped SQL — no WHERE']);
  assert.deepEqual(rowFindings({ matches: [{ skill: 'ship-pr', overlap: 0.42 }] }), ['ship-pr (0.420)']);
  assert.deepEqual(rowFindings({}), []);
});

test('the fix brief contains ONLY failures, and names the upgrade skill', () => {
  const rows = [
    { id: 'structure.trigger.negative', label: 'Structure — negative trigger language', pass: false },
    { id: 'structure.desc.length', label: 'Structure — description length', pass: true },
  ];
  const brief = fixBrief({ skillName: 'demo', rows });
  assert.match(brief, /skill-upgrade-assistant/);
  assert.match(brief, /negative trigger language/);
  // A brief listing what already passes buries the thing to fix.
  assert.ok(!brief.includes('description length'), 'passing checks must not pad the brief');
  // It must not send an agent at the generated copies.
  assert.match(brief, /\.ai-shared\/skills\/demo\//);
  assert.match(brief, /Never edit \.claude\//);
  // And it must not invite weakening a test to go green.
  assert.match(brief, /Do not weaken a test/);
});

test('REMEDIATION entries are one-sentence and actionable, not essays', () => {
  for (const [id, m] of Object.entries(REMEDIATION)) {
    assert.ok(m.expected?.length > 20, `${id} says what is expected`);
    assert.ok(m.fix?.length > 20, `${id} says what to do`);
    // The review page renders these inline; a paragraph there is a paragraph nobody reads.
    assert.ok(m.expected.length < 260, `${id} expected is too long for an inline row`);
  }
});

test('gate groups carry what they test AND what they do not prove', () => {
  // The second field is the load-bearing one. Without it a column of ticks reads as "this skill is
  // good", which only the empirical group can support — 33 of 35 skills score 100/100 structurally.
  for (const g of GATE_GROUPS) {
    assert.ok(g.title && g.tests?.length > 40, `${g.id} says what it tests`);
    assert.ok(g.proves?.length > 20, `${g.id} says what it does NOT prove`);
    assert.equal(typeof g.match, 'function');
  }
  const empirical = GATE_GROUPS.find((g) => g.id === 'empirical');
  assert.match(empirical.proves, /ONLY step/, 'the empirical group must claim its unique standing');
});

test('every real check lands in exactly one group — none silently vanish', async () => {
  const r = await runGates(join(SKILLS_DIR, 'ship-pr'), 'ship-pr');
  const { groups, ungrouped } = groupRows(enrichRows(r.rows));
  assert.deepEqual(ungrouped, [], 'an unmatched check would disappear from the review page');
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  assert.equal(total, r.rows.length, 'every row is claimed exactly once');
  // Ordering matters: safety must be claimed before the advisory catch-all.
  assert.ok(groups.find((g) => g.id === 'safety').rows.some((x) => x.id === 'advisory.safety'));
});

test('a check that has NOT run is never counted as passing', async () => {
  // The bug this pins: `behavioral-eval` reports pass === null until an agent runs, and bucketing
  // null with true rendered "all pass" on a skill nobody had ever measured. Absence reading as
  // success is the failure this whole layer exists to prevent.
  const r = await runGates(join(SKILLS_DIR, 'ship-pr'), 'ship-pr');
  const rows = enrichRows(r.rows);
  const tier3 = rows.find((x) => x.id === 'behavioral-eval');
  assert.equal(tier3.pass, null, 'unmeasured Tier 3 is null, not false and not true');
  assert.notEqual(tier3.pass, true);
  // And it must carry the guidance that turns "not run" into an action.
  assert.ok(tier3.fix, 'a not-run check still tells the reviewer what to do');
});
