/**
 * web-harness-identity.test.mjs — every surface that shows a Tier-3 result names the harness.
 *
 * Why: Kiro and Claude Code have different success rates on the same skill, and the results layer
 * keeps them apart (skill-eval.test.mjs proves that). Separation the reader cannot see is not
 * separation — a "measured" chip with no engine on it invites treating a Kiro pass as a Claude
 * pass. These are source assertions (no JSX renderer here), pinning that the badge — with the
 * product mark — is rendered where a verdict, a run or a queue entry is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';
import { HARNESSES } from '../bench/lib/eval-harness.mjs';

const APP = join(APP_ROOT, 'web/app');
const src = (rel) => readFileSync(join(APP, 'src', rel), 'utf8');

test('the harness metadata covers exactly the bench harnesses, each with a logo that exists', async () => {
  const { HARNESS_META, harnessMeta, UNKNOWN_HARNESS } = await import(join(APP, 'src', 'harness.js'));
  assert.deepEqual(Object.keys(HARNESS_META).sort(), [...HARNESSES].sort(), 'UI ids match bench/lib/eval-harness.mjs');
  for (const m of Object.values(HARNESS_META)) {
    assert.ok(m.logo?.startsWith('/img/'), `${m.id} has a logo path`);
    assert.ok(existsSync(join(APP, 'public', m.logo)), `${m.logo} is shipped under public/`);
  }
  // Absent must never read as a default: an unstamped run is unknown, with no mark.
  const u = harnessMeta(UNKNOWN_HARNESS);
  assert.equal(u.logo, null);
  assert.ok(u.unknown);
  assert.equal(harnessMeta(null).unknown, true);
});

test('the badge is rendered wherever a result, run or queue entry is shown', () => {
  const places = [
    ['views/Skills.jsx', [/<Tier3Results t3=\{t3\}/, /Measured on/, /<HarnessBadge id=\{r\.harness\}/, /<HarnessBadge id=\{d\.tier3\.harness\}/]],
    ['views/Evals.jsx', [/<HarnessBadge id=\{s\.harness\}/, /<HarnessList ids=\{(?:g|row)\.harnesses\}/, /<HarnessBadge id=\{r\.harness\}/, /outcome\?\.byHarness/]],
    ['components/MeasurementQueue.jsx', [/<HarnessBadge id=\{e\.harness\}/]],
    ['components/RunProgress.jsx', [/<HarnessBadge id=\{p\?\.plan\?\.harness \?\? entry\?\.harness\}/, /<HarnessBadge id=\{p\?\.plan\?\.harness \?\? entry\.harness\}/]],
    ['views/Settings.jsx', [/<HarnessBadge id=\{current\}/]],
  ];
  for (const [file, patterns] of places) {
    const text = src(file);
    assert.match(text, /HarnessBadge\.jsx/, `${file} imports the badge`);
    for (const re of patterns) assert.match(text, re, `${file} renders ${re}`);
  }
  // The badge itself draws the product mark, and falls back to an explicit unknown, not a blank.
  const badge = src('components/HarnessBadge.jsx');
  assert.match(badge, /<img src=\{m\.logo\}/);
  assert.match(badge, /border-dashed/);
});

test('the Tier-3 gate header names the harness(es), and the per-harness switch is display only', () => {
  const skills = src('views/Skills.jsx');
  assert.match(skills, /harnessMeta\(h\)\.label\)\.join\(' \+ '\)/, 'the folded chip says which engine(s) measured');
  // A display switch, not a run selector: the existing rule that runs pick their harness in
  // Settings only (web-score-breakdown.test.mjs) must still hold, so nothing here posts a harness.
  const results = skills.slice(skills.indexOf('function Tier3Results('), skills.indexOf('function Tier3Verdict('));
  assert.ok(!/api\./.test(results), 'the harness switch makes no API call');
  assert.match(results, /never pooled/);
});
