/**
 * usage-card-rows.test.mjs — the Settings usage and budget cards list registry providers only.
 * Legacy (Claude Code, Kiro) and unknown rows are dropped from what the cards render; the server
 * payload still carries them and still counts them toward the combined cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';
import { summarizeUsage } from '../lib/usage.mjs';

const view = await import(join(APP_ROOT, 'web/app/src/usageView.js'));

const payload = () => ({
  providerOptions: [
    { id: 'anthropic', label: 'Anthropic', legacy: false }, { id: 'gemini', label: 'Gemini', legacy: false },
    { id: 'openrouter', label: 'OpenRouter', legacy: false },
    { id: 'claude-code', label: 'Claude Code (legacy)', legacy: true }, { id: 'kiro-cli', label: 'Kiro (legacy)', legacy: true },
  ],
  byProvider: [
    { provider: 'anthropic', calls: 3, legacy: false }, { provider: 'claude-code', calls: 2, legacy: true },
    { provider: 'kiro-cli', calls: 1, legacy: true }, { provider: 'unknown', calls: 1, legacy: false },
  ],
  byModel: [
    { provider: 'gemini', model: 'g' }, { provider: 'claude-code', model: 'c' }, { provider: 'kiro-cli', model: 'auto' }, { provider: 'unknown', model: 'x' },
  ],
  budgets: [
    { harness: 'anthropic', legacy: false }, { harness: 'claude-code', legacy: true }, { harness: 'kiro-cli', legacy: true },
  ],
  calls: 7,
});

test('legacy and unknown rows are not listed in any usage list', () => {
  const v = view.withoutLegacyRows(payload());
  assert.deepEqual(v.providerOptions.map((o) => o.id), ['anthropic', 'gemini', 'openrouter']);
  assert.deepEqual(v.byProvider.map((p) => p.provider), ['anthropic']);
  assert.deepEqual(v.byModel.map((m) => m.provider), ['gemini']);
  assert.deepEqual(v.budgets.map((b) => b.harness), ['anthropic']);
  assert.equal(v.calls, 7, 'totals are the server\'s and are left alone');
});

test('a real server payload has no legacy or unknown row after the filter', () => {
  const usage = summarizeUsage({ period: 'all' });
  const v = view.withoutLegacyRows(usage);
  const bad = new Set(['claude-code', 'kiro-cli', 'unknown', 'unknown-harness']);
  for (const list of [v.providerOptions.map((o) => o.id), v.byProvider.map((p) => p.provider), v.byModel.map((m) => m.provider), v.budgets.map((b) => b.harness)]) {
    assert.equal(list.some((id) => bad.has(id)), false);
  }
  assert.ok(v.providerOptions.length >= 3);
  assert.ok(usage.budgets.some((b) => b.legacy), 'the server still reports legacy budgets');
});

test('null usage passes through', () => {
  assert.equal(view.withoutLegacyRows(null), null);
});

test('Gemini and OpenRouter get their own logo, shipped in web/app/public/img', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  const h = await import(join(APP_ROOT, 'web/app/src/harness.js'));
  h.setProviders({ providers: [{ id: 'anthropic', label: 'Anthropic', family: 'anthropic' }, { id: 'gemini', label: 'Gemini', family: 'google' }, { id: 'openrouter', label: 'OpenRouter', family: null }], legacy: [] });
  try {
    for (const [id, file] of [['anthropic', 'claude.svg'], ['gemini', 'gemini.svg'], ['openrouter', 'openrouter.svg']]) {
      assert.equal(h.harnessMeta(id).logo, `/img/${file}`);
      const p = join(APP_ROOT, 'web/app/public/img', file);
      assert.ok(existsSync(p), `${file} exists`);
      assert.doesNotMatch(readFileSync(p, 'utf8'), /<script|href=|xlink|<image|<style/i, `${file} is a plain SVG`);
    }
  } finally { h.setProviders(null); }
});
