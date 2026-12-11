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
import { publicRegistry } from '../lib/providers/registry.mjs';

const APP = join(APP_ROOT, 'web/app');
const src = (rel) => readFileSync(join(APP, 'src', rel), 'utf8');

test('the UI has no provider list of its own: it caches the /api/providers payload', async () => {
  const h = await import(join(APP, 'src', 'harness.js'));
  assert.equal(h.HARNESS_META, undefined, 'no hard-coded harness table');
  assert.equal(h.PROVIDER_META, undefined, 'no hard-coded provider table');
  // Before the payload arrives a provider id is just its own name; it is not "unknown" yet.
  h.setProviders(null);
  assert.equal(h.harnessMeta('gemini').unknown, false);
  // After: every registry provider is labelled from the payload, none unknown, none legacy.
  const payload = publicRegistry({}, {});
  h.setProviders(payload);
  for (const p of payload.providers) {
    const m = h.harnessMeta(p.id);
    assert.equal(m.label, p.label);
    assert.equal(m.unknown, false);
    assert.equal(m.legacy, false);
    if (m.logo) assert.ok(existsSync(join(APP, 'public', m.logo)), `${m.logo} is shipped under public/`);
  }
  assert.equal(h.harnessMeta('api').label, 'Anthropic', 'the retired id reads as anthropic');
  // The legacy fallback ships its marks, and absent must never read as a default.
  for (const id of Object.keys(h.LEGACY_RUNNERS)) {
    const m = h.harnessMeta(id);
    assert.ok(m.legacy && /\(legacy\)$/.test(m.label), `${id} is labelled legacy`);
    assert.ok(existsSync(join(APP, 'public', m.logo)), `${m.logo} is shipped under public/`);
  }
  const u = h.harnessMeta(h.UNKNOWN_HARNESS);
  assert.equal(u.logo, null);
  assert.ok(u.unknown);
  assert.equal(h.harnessMeta(null).unknown, true);
  h.setProviders(null);
});

test('the badge is rendered wherever a result, run or queue entry is shown', () => {
  const places = [
    ['views/Skills.jsx', [/<Tier3Results t3=\{t3\}/, /Measured on/, /<HarnessBadge id=\{r\.harness\}/, /<HarnessBadge id=\{resultGroupKey\(d\.tier3\)\}/]],
    ['views/Evals.jsx', [/<HarnessBadge id=\{s\.harness\}/, /<HarnessList ids=\{(?:g|row)\.harnesses\}/, /<HarnessBadge id=\{r\.harness\}/, /outcome\?\.byHarness/]],
    ['components/MeasurementQueue.jsx', [/<HarnessBadge id=\{e\.harness\}/]],
    ['components/RunProgress.jsx', [/<HarnessBadge id=\{p\?\.plan\?\.harness \?\? entry\?\.harness\}/, /<HarnessBadge id=\{p\?\.plan\?\.harness \?\? entry\.harness\}/]],
    ['views/Settings.jsx', [/<HarnessBadge id=\{b\.harness\}/]],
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
  assert.match(skills, /harnessMeta\(h\)\.text\)\.join\(' \+ '\)/, 'the folded chip says which provider, model and loop measured');
  // A display switch, not a run selector: the existing rule that runs pick their harness in
  // Settings only (web-score-breakdown.test.mjs) must still hold, so nothing here posts a harness.
  const results = skills.slice(skills.indexOf('function Tier3Results('), skills.indexOf('function Tier3Verdict('));
  assert.ok(!/api\./.test(results), 'the harness switch makes no API call');
  assert.match(results, /never pooled/);
});
