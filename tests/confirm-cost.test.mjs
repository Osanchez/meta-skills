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
