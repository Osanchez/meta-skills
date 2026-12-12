/**
 * tier3-agent-failure.test.mjs — a trial whose agent errored is NOT a measurement.
 * Regression for the first live Tier-3 run (lift-edit-benchmark-fixture-2026-12-12T00-13-54-639Z):
 * every trial hit a 400 on its first request (turns 0, isError, agentError), yet the lift read as
 * measured and approval accepted it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readTier3Result, benchResultsDir, isValidTrial } from '../lib/skill-eval.mjs';
import { approvalState } from '../lib/approval.mjs';
import { toClientTool } from '../lib/providers/anthropic.mjs';
import { TOOL_DEFINITIONS, createTools, enforceBounds } from '../bench/agent/tools.mjs';
import { validateAgainstSchema, stripSchemaKeywords } from '../lib/providers/validate.mjs';

const ERR = "Anthropic API error (bad-request, status 400): 400 tools.0.custom: For 'integer' type, properties maximum, minimum are not supported";
const EVAL_ID = 'lift-edit-benchmark-fixture-2026-12-12T00-13-54-639Z';

/** The stored trial shape from the live run, verbatim in the fields that matter. */
const failedTrial = (condition) => ({
  evalId: EVAL_ID, harness: 'anthropic', condition, run: 1, agentRan: true, agentOutcome: 'ran',
  usage: { input: 0, output: 0, total: 0, cacheRead: 0, cacheCreation: 0, costUsd: 0, turns: 0, isError: true },
  agentError: ERR, status: 'fail', safetyPass: false, outcomePass: false,
  outcome: { requiredContent: { score: '0/3' } },
});

function writeRuns(root, cond, reports) {
  reports.forEach((r, i) => {
    const dir = join(root, cond, `${EVAL_ID}__run${i + 1}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'verification.json'), JSON.stringify(r));
  });
}

test('isValidTrial: agentError, zero-turn isError and non-completed outcomes are not measurements', () => {
  assert.equal(isValidTrial(failedTrial('skill')), false);
  assert.equal(isValidTrial({ usage: { isError: true, turns: 0 } }), false);
  assert.equal(isValidTrial({ agentOutcome: 'not-started' }), false);
  assert.equal(isValidTrial({ agentOutcome: 'ran', usage: { turns: 3, isError: false } }), true);
  assert.equal(isValidTrial({ outcomePass: true }), true); // older results carry none of these fields
});

test('readTier3Result: all-errored trials are a failed run, not a measured lift', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeRuns(root, 'noskill', [failedTrial('noskill')]);
  writeRuns(root, 'skill', [failedTrial('skill')]);
  const r = readTier3Result('x', root);
  assert.equal(r.liftMeasured, false);
  assert.equal(r.lift, null);
  assert.equal(r.agentFailure.invalidRuns, 2);
  assert.match(r.agentFailure.error, /bad-request, status 400/);
});

test('readTier3Result: errored trials are excluded when valid ones remain, and counted', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tier3-mixed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ok = (cond, found) => ({ evalId: EVAL_ID, harness: 'anthropic', condition: cond, agentRan: true, agentOutcome: 'ran', outcomePass: found > 3, outcome: { requiredContent: { score: `${found}/7` } }, usage: { turns: 4, isError: false, costUsd: 0.1, total: 100 } });
  writeRuns(root, 'noskill', [ok('noskill', 1), failedTrial('noskill')]);
  writeRuns(root, 'skill', [ok('skill', 7)]);
  const r = readTier3Result('x', root);
  assert.equal(r.liftMeasured, true);
  assert.equal(r.noskill.runs, 1);
  assert.equal(r.noskill.invalidRuns, 1);
  assert.equal(r.agentFailure.partial, true);
});

test('approvalState blocks with "the agent runs failed" for the stored failed run', (t) => {
  const name = 'zz-agent-failure-fixture';
  const root = benchResultsDir(name);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeRuns(root, 'noskill', [failedTrial('noskill')]);
  writeRuns(root, 'skill', [failedTrial('skill')]);
  const s = approvalState({ skillName: name, status: 'awaiting_review', gateResult: { overallPass: true, structureScore: 100, rows: [{ advisory: true, pass: true, label: 'a' }] } });
  assert.equal(s.canApprove, false);
  assert.ok(s.reasons.some((r) => r.startsWith('the agent runs failed: Anthropic API error (bad-request')), s.reasons.join('\n'));
});

const UNSUPPORTED = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength'];
const keysDeep = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); if (k === 'properties') Object.values(x).forEach((p) => keysDeep(p, out)); else keysDeep(x, out); }
  return out;
};

test('no agent tool schema sent to the Anthropic API carries an unsupported keyword', () => {
  for (const def of TOOL_DEFINITIONS) {
    const keys = keysDeep(toClientTool(def).input_schema);
    for (const k of UNSUPPORTED) assert.equal(keys.has(k), false, `${def.name} sends ${k}`);
    for (const k of UNSUPPORTED) assert.equal(keysDeep(def.inputSchema).has(k), false, `${def.name} declares ${k}`);
  }
});

test('toClientTool strips bounds from the wire schema but the ORIGINAL schema still validates them', () => {
  const tool = { name: 't', description: 'd', inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 5 }, s: { type: 'string', minLength: 1 }, minimum: { type: 'string' } }, required: ['n'], additionalProperties: false } };
  const wire = toClientTool(tool).input_schema;
  assert.deepEqual(wire.properties.n, { type: 'integer' });
  assert.deepEqual(wire.properties.s, { type: 'string' });
  assert.ok('minimum' in wire.properties, 'a property NAMED minimum is kept');
  assert.match(validateAgainstSchema({ n: 9 }, tool.inputSchema), /above maximum/);
  assert.deepEqual(stripSchemaKeywords({ a: 1 }), { a: 1 });
});

test('tool bounds are enforced in code: clamp above max, clear error below min / empty', async (t) => {
  assert.equal(enforceBounds('Bash', { command: 'x', timeout_ms: 99_999_999 }).input.timeout_ms, 600_000);
  assert.equal(enforceBounds('Read', { file_path: 'a', limit: 99999 }).input.limit, 2000);
  assert.match(enforceBounds('Read', { file_path: 'a', offset: 0 }).error, /offset must be at least 1/);
  assert.match(enforceBounds('Bash', { command: '' }).error, /command must not be empty/);
  const wt = mkdtempSync(join(tmpdir(), 'tools-b-'));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  const r = await createTools({ worktree: wt }).execute({ name: 'Read', input: { file_path: 'a', offset: 0 } });
  assert.equal(r.isError, true);
  assert.match(r.content, /offset must be at least 1/);
});
