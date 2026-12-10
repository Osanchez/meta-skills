import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOB_STRATEGIES, DEFAULT_BLOB_STRATEGY, blobStrategy, assessBlob,
} from '../lib/blob-guard.mjs';
import { SETTABLE_SETTINGS } from '../lib/config.mjs';

const member = (sessionId, words, over = {}) => ({
  sessionId, terms: new Set(words), tickets: [], ...over,
});

/** A pool with clear structure: three sessions about reviews, three about the stack. Windows in
 *  the pool carry a session id because the null draws one window per session, mirroring how the
 *  observed group was reduced. */
const pool = [
  member('p1', ['review', 'ticket-ref', 'spec']),
  member('p2', ['fix', 'validation', 'utc']),
  member('p3', ['worker', 'register', 'heartbeat']),
  member('p4', ['billing', 'okta', 'orders']),
  member('p5', ['frontend', 'vitest', 'schedule']),
  member('p6', ['pipeline', 'coverage', 'yarn']),
  member('p7', ['docs', 'steering', 'catalog']),
  member('p8', ['summary', 'window', 'prompt']),
  member('p9', ['gitleaks', 'secret', 'allowlist']),
  member('p10', ['pilot', 'playbook', 'diagnostics']),
];

// ─── the registry and the Settings dropdown cannot drift ────────────────────────────────────────

/**
 * The Settings page renders `SETTABLE_SETTINGS['clustering.preAuthor.blobStrategy'].values` as a
 * dropdown, and the gate resolves names against BLOB_STRATEGIES. Two lists, two files — this test
 * is what keeps them one list. A strategy added without being exposed is invisible; an exposed name
 * that does not exist silently falls back, which is a dropdown option that lies.
 */
test('every registered strategy is settable, and every settable value exists', () => {
  const settable = SETTABLE_SETTINGS['clustering.preAuthor.blobStrategy'].values;
  assert.deepEqual([...settable].sort(), Object.keys(BLOB_STRATEGIES).sort());
  assert.ok(settable.includes(DEFAULT_BLOB_STRATEGY));
});

test('an unknown configured name falls back to the default AND says so in the verdict', () => {
  const s = blobStrategy({ clustering: { preAuthor: { blobStrategy: 'made-up' } } });
  assert.equal(s.name, DEFAULT_BLOB_STRATEGY);
  assert.equal(s.misconfigured, 'made-up');
  const v = assessBlob([member('a', ['x']), member('b', ['y'])], {
    strategy: s, windowPool: pool,
  });
  assert.match(v.detail, /made-up.*is unknown/);
});

// ─── the shared-ticket rescue outranks every strategy ───────────────────────────────────────────

test('a shared ticket passes without consulting any strategy', () => {
  const v = assessBlob([
    member('a', ['completely'], { tickets: ['PROJ-1'] }),
    member('b', ['different'], { tickets: ['PROJ-1'] }),
  ], { config: {} });
  assert.equal(v.pass, true);
  assert.match(v.detail, /shared ticket PROJ-1/);
});

// ─── containment (default — research rec. 1) ────────────────────────────────────────────────────

test('shared content vocabulary passes; disjoint content vocabulary blocks', () => {
  const coherent = assessBlob([
    member('a', ['review', 'ticket-ref', 'spec', 'comments']),
    member('b', ['review', 'ticket-ref', 'closeout']),
  ], { config: {}, windowPool: pool });
  assert.equal(coherent.strategy, 'containment');
  assert.equal(coherent.pass, true, coherent.detail);
  assert.match(coherent.detail, /df \d/, 'shared terms carry their document frequency, so a close call is visible');

  const blob = assessBlob([
    member('a', ['review', 'spec']),
    member('b', ['worker', 'heartbeat']),
    member('c', ['yarn', 'coverage']),
  ], { config: {}, windowPool: pool });
  assert.equal(blob.pass, false, blob.detail);
});

/**
 * THE FINDING THAT REFRAMED THIS MODULE (research §3): boilerplate the whole corpus shares is not
 * cohesion — "both windows say npm/selftest/test" predicts `same` only because the corpus is one
 * project, which is exactly the project-blob signal the gate exists to refuse. A blob agreeing
 * only on high-df vocabulary must NOT pass, however perfectly its members overlap.
 */
test('agreement on corpus-wide boilerplate is not cohesion', () => {
  // `common` appears in every pool window, so its df is far above the 10% cut.
  const noisy = pool.map((m) => ({ ...m, terms: new Set([...m.terms, 'common']) }));
  const v = assessBlob([
    member('a', ['common', 'ldap', 'bind']),
    member('b', ['common', 'react', 'chart']),
  ], { config: {}, windowPool: noisy });
  assert.equal(v.pass, false, v.detail);
  assert.match(v.detail, /boilerplate/);
});

/** Terse summaries and different procedures look identical to a vocabulary measure — which is why
 *  "no content vocabulary" is UNMEASURED, never a block. The gate maps null to a WARNING. */
test('a member with no content vocabulary is UNMEASURED, not guilty', () => {
  const v = assessBlob([member('a', []), member('b', ['react', 'chart'])], { config: {}, windowPool: pool });
  assert.equal(v.pass, null);
  assert.match(v.detail, /UNMEASURED/);
});

test('containment without a pool is UNMEASURED — no silent fallback to the stale bars', () => {
  const v = assessBlob([member('a', ['x', 'y']), member('b', ['x', 'z'])], { config: {} });
  assert.equal(v.strategy, 'containment');
  assert.equal(v.pass, null);
  assert.match(v.detail, /UNMEASURED/);
});

/** summaryTerms outrank prompt terms when present — measured, scoring the summary instead of the
 *  prompt∪summary union moved AUC 0.757 → 0.832 (research §2.3). */
test('the summary is the document when it exists', () => {
  const v = assessBlob([
    member('a', ['prompt', 'words'], { summaryTerms: new Set(['migrate', 'schema']) }),
    member('b', ['other', 'prompt'], { summaryTerms: new Set(['migrate', 'partition']) }),
  ], { config: {}, windowPool: pool });
  assert.equal(v.pass, true, v.detail);
  assert.match(v.detail, /summary/);
});

// ─── fisher-surprise (research rec. 2) ─────────────────────────────────────────────────────────

test('fisher-surprise: surprising overlap passes, chance-level overlap blocks, ambiguity abstains', () => {
  const cfg = { clustering: { preAuthor: { blobStrategy: 'fisher-surprise' } } };
  const coherent = assessBlob([
    member('a', ['review', 'ticket-ref', 'spec', 'comments']),
    member('b', ['review', 'ticket-ref', 'spec', 'closeout']),
  ], { config: cfg, windowPool: pool });
  assert.equal(coherent.strategy, 'fisher-surprise');
  assert.equal(coherent.pass, true, coherent.detail);
  assert.match(coherent.detail, /p = /, 'the p-value is reported, never hidden behind the boolean');

  const blob = assessBlob([
    member('a', ['review', 'spec']),
    member('b', ['worker', 'heartbeat']),
  ], { config: cfg, windowPool: pool });
  assert.equal(blob.pass, false, blob.detail);
  assert.match(blob.detail, /chance/);
});

// ─── null-percentile (research rec. 3 — demoted to a reporting scale) ──────────────────────────

test('null-percentile still runs when selected, exactly enumerated and seedless', () => {
  const cfg = { clustering: { preAuthor: { blobStrategy: 'null-percentile' } } };
  const run = () => assessBlob([
    member('a', ['review', 'ticket-ref']),
    member('b', ['review', 'spec']),
  ], { config: cfg, windowPool: pool });
  const one = run(); const two = run();
  assert.equal(one.strategy, 'null-percentile');
  assert.deepEqual(one.measured, two.measured, 'exact enumeration: no seed, no sampling error');
  assert.match(one.detail, /DOCUMENTED FAILURE|ranks a boilerplate blob|Prefer containment/i,
    'the verdict carries its own demotion — a reader must see why not to trust it');
  assert.ok(one.measured.p > 0, '(r+1)/(B+1) can never report an exact zero (Phipson & Smyth 2010)');
});

// ─── absolute (legacy baseline) ────────────────────────────────────────────────────────────────

test('the legacy strategy still runs when selected, and labels its own verdict', () => {
  const cfg = { clustering: { preAuthor: { blobStrategy: 'absolute' } } };
  const v = assessBlob([
    member('a', ['review', 'ticket-ref']),
    member('b', ['review', 'ticket-ref', 'spec']),
  ], { config: cfg });
  assert.equal(v.strategy, 'absolute');
  assert.equal(v.pass, true, v.detail);

  const low = assessBlob([
    member('a', ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']),
    member('b', ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']),
  ], { config: cfg });
  assert.equal(low.pass, false);
  assert.match(low.detail, /below both bars/);
});
