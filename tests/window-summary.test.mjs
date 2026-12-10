import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  windowFingerprint, cachedSummary, summariseBatch, summariseCorpus,
  loadSummaryCache, saveSummaryCache, renderWindow,
} from '../lib/window-summary.mjs';

const session = (over = {}) => ({
  sessionId: 's-1',
  prompt: 'fix the thing',
  steps: [
    { tool_name: 'Bash', tool_input: { command: 'grep -rn version_match web-app/' } },
    { tool_name: 'Write', tool_input: { file_path: '/home/dev/web-app/billing/a.py' } },
    { tool_name: 'Bash', tool_input: { command: 'pytest tests/worker/' } },
  ],
  ...over,
});
const motif = (over = {}) => ({ motifId: 's-1#1', sessionId: 's-1', startStep: 0, endStep: 2, ...over });

/** An OpenAI-shaped provider response, which is what every provider in author.mjs returns. */
const reply = (obj) => async () => ({
  choices: [{ message: { role: 'assistant', content: JSON.stringify(obj) }, finish_reason: 'stop' }],
});

const wipe = () => saveSummaryCache({});

test('the cache key is the window CONTENT, not its motif id', () => {
  const a = windowFingerprint(motif(), session());
  // Same steps, renumbered window: re-segmentation renumbers every motif in a session, so an
  // id-keyed cache would serve this summary for a window it does not describe.
  const renamed = windowFingerprint(motif({ motifId: 's-1#7' }), session());
  assert.equal(a, renamed, 'renumbering a window must not invalidate or misroute its summary');

  // A change OUTSIDE the window's span does not invalidate it — the fingerprint covers the slice,
  // not the session, so summarising is not re-paid for every later step in a 1,000-step day.
  const laterStep = windowFingerprint(motif(), session({
    steps: [...session().steps, { tool_name: 'Bash', tool_input: { command: 'git commit' } }],
  }));
  assert.equal(a, laterStep, 'work after the window is not this window');

  // A change INSIDE it must.
  const inside = session();
  inside.steps[1] = { tool_name: 'Write', tool_input: { file_path: '/home/dev/web-app/somewhere/else.py' } };
  assert.notEqual(a, windowFingerprint(motif(), inside), 'changing what the window did must invalidate it');
});

test('summariseBatch returns one summary per window, keyed by motifId', async () => {
  const batch = [{ motif: motif(), session: session(), turns: { asked: 'fix the thing' } }];
  const got = await summariseBatch(batch, {
    chatCompletion: reply({ 's-1#1': { goal: 'fix agent version match', covers: 'the fix and its verification', moves: 'reproduced the failure as a test, patched, re-ran it clean', proved: 'pytest' } }),
  });
  assert.equal(got.size, 1);
  assert.deepEqual(got.get('s-1#1'), { goal: 'fix agent version match', covers: 'the fix and its verification', moves: 'reproduced the failure as a test, patched, re-ran it clean', proved: 'pytest' });
});

/**
 * A response that will not parse yields NO summaries rather than partial guesses.
 *
 * This is not defensive padding — it is the behaviour that made a real bug visible. The first live
 * run read `res.content` where the provider returns `choices[0].message.content`, so all 119
 * windows came back undefined. Because an unparseable batch writes nothing, the run reported
 * `FAILED 119` instead of filling the cache with empty summaries that would then have been shown
 * on a labelling screen as though they were evidence.
 */
test('an unparseable response writes nothing at all', async (t) => {
  t.after(wipe);
  wipe();
  const windows = [{ motif: motif(), session: session(), turns: {} }];
  const r = await summariseCorpus(windows, { chatCompletion: async () => ({ nonsense: true }) });
  assert.equal(r.written, 0);
  assert.equal(r.failed, 1, 'the gap is COUNTED, not swallowed');
  assert.deepEqual(loadSummaryCache(), {});
});

test('a summary with no goal is refused rather than cached as blank', async (t) => {
  t.after(wipe);
  wipe();
  const windows = [{ motif: motif(), session: session(), turns: {} }];
  const r = await summariseCorpus(windows, { chatCompletion: reply({ 's-1#1': { goal: '   ', covers: 'c', moves: 'x', proved: 'y' } }) });
  assert.equal(r.written, 0);
  assert.equal(r.failed, 1);
  assert.equal(cachedSummary(motif(), session()), null, 'reads as unsummarised, never as an empty summary');
});

test('a cached window is not paid for twice', async (t) => {
  t.after(wipe);
  wipe();
  const windows = [{ motif: motif(), session: session(), turns: {} }];
  await summariseCorpus(windows, { chatCompletion: reply({ 's-1#1': { goal: 'g', covers: 'c', moves: 'd', proved: 'p' } }) });

  let calls = 0;
  const r = await summariseCorpus(windows, {
    chatCompletion: async () => { calls += 1; return reply({})(); },
  });
  assert.equal(calls, 0, 'nothing was sent');
  assert.equal(r.cached, 1);
  assert.equal(cachedSummary(motif(), session()).goal, 'g');
});

/** `--dry-run` must render the prompt and call NOTHING — the cheap way to see what would be sent. */
test('dryRun sends nothing and reports the batch count', async (t) => {
  t.after(wipe);
  wipe();
  let calls = 0;
  const windows = [{ motif: motif(), session: session(), turns: { asked: 'fix the thing' } }];
  const r = await summariseCorpus(windows, {
    dryRun: true,
    chatCompletion: async () => { calls += 1; return reply({})(); },
  });
  assert.equal(calls, 0);
  assert.equal(r.dryRun, true);
  assert.equal(r.toSummarise, 1);
  assert.match(r.samplePrompt, /s-1#1/);
});

test('renderWindow shows the window ask, not the session prompt', () => {
  const text = renderWindow(motif(), session({ prompt: 'the SESSION opened with this' }), { asked: 'this window asked THIS' });
  assert.match(text, /this window asked THIS/);
  assert.equal(/the SESSION opened with this/.test(text), false,
    "the session's first prompt described different work for 112 of 119 windows");
});

/**
 * The whitelist that has dropped a new contract field twice.
 *
 * `covers` at v2 and `moves` at v3 both reached the cache, both were required by `cachedSummary`,
 * and both rendered as a blank on the card because `windowEvidence` named three fields and the
 * contract had four. Asserted against the CONTRACT rather than a hardcoded list, so a v4 field that
 * never reaches the card fails here instead of on screen.
 */
test('every contract field survives the trip to the card', async () => {
  const { windowEvidence } = await import('../lib/motif-worklist.mjs');
  const motif = { motifId: 's-x#1', sessionId: 's-x', startStep: 0, endStep: 0, index: 0 };
  const session = { steps: [{ ts: '2026-08-20T10:00:00.000Z', tool_name: 'Bash', tool_input: { command: 'pytest' } }] };
  const entry = {
    goal: 'g', covers: 'c', moves: 'm', proved: 'p', at: new Date().toISOString(),
  };
  const cache = { [windowFingerprint(motif, session, null)]: entry };
  const out = windowEvidence(motif, session, { summaries: cache });
  for (const field of ['goal', 'covers', 'moves', 'proved']) {
    assert.equal(out.summary?.[field], entry[field],
      `\`${field}\` is in the contract and in the cache but never reaches the card`);
  }
  assert.ok(!('at' in (out.summary || {})), 'internals must not ride along — that is why this is a whitelist');
});
