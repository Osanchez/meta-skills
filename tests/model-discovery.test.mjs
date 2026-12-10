/**
 * model-discovery.test.mjs — turning what the CLIs report into the Settings model and effort lists,
 * and reading a version out of `--version` output.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeModelsFromIds, claudeModelLabel, modelFamily } from '../lib/harness.mjs';
import { pickVersion } from '../lib/versions.mjs';

test('Claude ids become one entry per version, newest first per family, with readable labels', () => {
  const counts = new Map(Object.entries({
    'claude-opus-5-5': 40, 'claude-opus-5': 30, 'claude-opus-4-8': 20, 'claude-opus-4': 9, 'claude-opus-4-0': 9,
    'claude-opus-4-20250514': 9, // a dated snapshot of a listed version
    'claude-sonnet-5': 20, 'claude-haiku-4-5': 10, 'claude-fable-5-1': 12,
    'claude-sonnet-3-7': 9, // older than 4
    'claude-haiku-9-9': 1, // mentioned once: a stray string, not a model
  }));
  const models = claudeModelsFromIds(counts);
  assert.deepEqual(models.map((m) => m.id), [
    'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-0', 'claude-sonnet-5', 'claude-haiku-4-5',
  ]);
  assert.equal(models[1].label, 'Claude Opus 5.5');
  assert.equal(models[1].group, 'Claude Opus');
  assert.equal(claudeModelLabel('claude-sonnet-5'), 'Claude Sonnet 5');
});

test('model families group a mixed Kiro list', () => {
  assert.deepEqual(['auto', 'claude-opus-5.5', 'gpt-5.6-luna', 'glm-5'].map(modelFamily), ['Automatic', 'Claude', 'GPT', 'Other']);
});

test('pickVersion reads the version out of typical --version output', () => {
  assert.equal(pickVersion('2.1.311 (Claude Code)'), '2.1.311');
  assert.equal(pickVersion('kiro-cli 2.34.0'), '2.34.0');
  assert.equal(pickVersion('git version 2.43.0'), '2.43.0');
  assert.equal(pickVersion('Python 3.12.3'), '3.12.3');
  assert.equal(pickVersion('v24.19.0'), '24.19.0');
  assert.equal(pickVersion('no version here'), null);
});
