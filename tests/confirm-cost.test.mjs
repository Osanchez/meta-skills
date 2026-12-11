import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { confirmCost, AbortedError } from '../bench/lib/confirm-cost.mjs';

test('confirmCost is a no-op for a --skip-agent run — nothing to warn about, nothing spent', async () => {
  const result = await confirmCost({ label: 'x', plannedTrials: 4, skipAgent: true, isTTY: false });
  assert.deepEqual(result, { skipped: true });
});

test('confirmCost proceeds silently-but-warned when --yes is given, even off a TTY', async () => {
  const output = new PassThrough();
  let printed = '';
  output.on('data', (c) => { printed += c; });
  const result = await confirmCost({ label: 'report-view lift test', plannedTrials: 2, yes: true, isTTY: false, output });
  assert.equal(result.confirmed, true);
  assert.match(printed, /2 real agent invocation/);
  assert.match(printed, /--yes given, proceeding/);
});

test('confirmCost refuses unattended (no TTY, no --yes) rather than silently spending', async () => {
  await assert.rejects(
    () => confirmCost({ label: 'x', plannedTrials: 2, yes: false, isTTY: false }),
    /refusing to spend tokens unattended/,
  );
});

test('confirmCost honors a "y" typed at an interactive prompt', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.on('data', () => {}); // drain so the writable side never blocks
  const promise = confirmCost({ label: 'x', plannedTrials: 2, isTTY: true, input, output });
  input.write('y\n');
  const result = await promise;
  assert.equal(result.confirmed, true);
  assert.equal(result.viaFlag, false);
});

test('confirmCost aborts with no cost incurred when the interactive answer is not yes', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.on('data', () => {});
  const promise = confirmCost({ label: 'x', plannedTrials: 2, isTTY: true, input, output });
  input.write('n\n');
  await assert.rejects(promise, AbortedError);
});

// ── planned cost: registry rates for the agent job's (provider, model); unknown is never $0 ──────

import { plannedCost, UnpricedError } from '../bench/lib/confirm-cost.mjs';

const sink = () => { const o = new PassThrough(); let text = ''; o.on('data', (c) => { text += c; }); return { o, text: () => text }; };

test('plannedCost uses the registry rates of the (provider, model): an upper bound, dearer of input and output', () => {
  const c = plannedCost({ provider: 'anthropic', model: 'claude-sonnet-5-5', plannedTrials: 4 });
  assert.equal(c.basis, 'rates');
  assert.equal(c.perTrialMaxUsd, 1.5 * 10, '1.5M tokens at the $10 output rate');
  assert.equal(c.maxUsd, 4 * 15);
  const g = plannedCost({ provider: 'gemini', model: 'gemini-4-hydrogen', plannedTrials: 1 });
  assert.equal(g.perTrialMaxUsd, 1.5 * 7.5);
  assert.equal(plannedCost({ provider: 'api', model: 'claude-haiku-5-5', plannedTrials: 1 }).provider, 'anthropic', 'alias');
});

test('plannedCost honours rates set in config for a model the registry does not price', () => {
  const config = { providers: { openrouter: { rates: { 'vendor/x': { input: 1, output: 2 } } } } };
  assert.equal(plannedCost({ provider: 'openrouter', model: 'vendor/x', plannedTrials: 2, config }).maxUsd, 2 * 1.5 * 2);
});

test('a provider that reports its own cost is not unpriced, but has no upfront figure', () => {
  const c = plannedCost({ provider: 'openrouter', model: 'vendor/unlisted', plannedTrials: 3 });
  assert.equal(c.basis, 'reported');
  assert.equal(c.maxUsd, null, 'no figure is invented');
});

test('an unpriced model (no rates, provider reports none) is UNKNOWN cost, never $0', () => {
  const c = plannedCost({ provider: 'anthropic', model: 'claude-future-9', plannedTrials: 2 });
  assert.equal(c.basis, 'unpriced');
  assert.equal(c.maxUsd, null);
  assert.equal(plannedCost({ provider: 'claude-code', model: 'sonnet', plannedTrials: 1 }).basis, 'unpriced', 'a retired id has no rates');
});

test('confirmCost REFUSES an unpriced run even with --yes, unless the unknown cost is confirmed', async () => {
  const { o, text } = sink();
  await assert.rejects(
    () => confirmCost({ label: 'x', plannedTrials: 2, provider: 'anthropic', model: 'claude-future-9', yes: true, isTTY: false, output: o }),
    (e) => e instanceof UnpricedError && /unpriced/.test(e.message) && /--confirm-unpriced/.test(e.message),
  );
  assert.match(text(), /Planned cost: UNKNOWN/);
  assert.doesNotMatch(text(), /\$0\.00/, 'unknown is never printed as zero');
  const ok = sink();
  const r = await confirmCost({ label: 'x', plannedTrials: 2, provider: 'anthropic', model: 'claude-future-9', yes: true, confirmUnpriced: true, isTTY: false, output: ok.o });
  assert.equal(r.confirmed, true);
  assert.equal(r.unpriced, true);
  assert.match(ok.text(), /--confirm-unpriced given/);
});

test('confirmCost: an unpriced run can also be confirmed at an interactive prompt that says the cost is unknown', async () => {
  const input = new PassThrough();
  const { o, text } = sink();
  const p = confirmCost({ label: 'x', plannedTrials: 1, provider: 'gemini', model: 'gemini-9-unknown', isTTY: true, input, output: o });
  input.write('y\n');
  const r = await p;
  assert.equal(r.unpriced, true);
  assert.match(text(), /The cost is unknown\. Continue anyway/);
  const no = new PassThrough();
  const q = confirmCost({ label: 'x', plannedTrials: 1, provider: 'gemini', model: 'gemini-9-unknown', isTTY: true, input: no, output: sink().o });
  no.write('n\n');
  await assert.rejects(q, AbortedError);
});

test('confirmCost prints a planned dollar ceiling for a priced run and names the provider', async () => {
  const { o, text } = sink();
  await confirmCost({ label: 'x', plannedTrials: 2, provider: 'anthropic', model: 'claude-sonnet-5-5', yes: true, isTTY: false, output: o });
  assert.match(text(), /provider: anthropic/);
  assert.match(text(), /at most \$30\.00/);
  assert.match(text(), /against claude-sonnet-5-5/);
});

test('confirmCost with no provider asks the agent job: the default is priced, so --yes alone proceeds', async () => {
  const { o, text } = sink();
  const r = await confirmCost({ label: 'x', plannedTrials: 1, yes: true, isTTY: false, output: o, config: {} });
  assert.equal(r.confirmed, true);
  assert.equal(r.unpriced, false);
  assert.match(text(), /claude-sonnet-5-5/);
});

test('confirmCost: --skip-agent is exempt even for an unpriced model', async () => {
  assert.deepEqual(await confirmCost({ label: 'x', plannedTrials: 2, provider: 'anthropic', model: 'claude-future-9', skipAgent: true }), { skipped: true });
});
