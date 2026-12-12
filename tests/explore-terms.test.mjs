import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exploreView, EXPLORE_REASON_TERMS } from '../web/app/src/exploreTerms.js';

test('an old candidate with no exploration record shows nothing', () => {
  assert.equal(exploreView({}), null);
  assert.equal(exploreView({ repoAccess: { enabled: true } }), null);
  assert.equal(exploreView(null), null);
});

test('every reason lib/explore.mjs and lib/author.mjs record has plain words', () => {
  for (const r of ['disabled', 'brief', 'no_repos', 'model_no_tools', 'sandbox', 'spend_headroom', 'no_verified_findings', 'refusal', 'error']) {
    const v = exploreView({ repoAccess: { exploration: { status: 'skipped', reason: r, repoContext: false } } });
    assert.equal(v.kind, 'none');
    assert.equal(v.text, EXPLORE_REASON_TERMS[r]);
  }
  assert.match(exploreView({ repoAccess: { exploration: { repoContext: false, reason: 'weird' } } }).text, /no reason was recorded/);
});

test('a used exploration carries repos, turns, cost, citations and the findings text', () => {
  const v = exploreView({
    repoAccess: { exploration: { status: 'ok', repoContext: true, repos: ['alpha'], turns: 7, costUsd: 0.42, citationsKept: 5, citationsDropped: 2 } },
    repoFindings: { text: 'alpha:src/a.mjs:10 does X', repos: ['alpha'] },
  });
  assert.deepEqual(v, { kind: 'used', repos: ['alpha'], turns: 7, costUsd: 0.42, kept: 5, dropped: 2, findings: 'alpha:src/a.mjs:10 does X' });
});

test('a running exploration is reported as running', () => {
  assert.equal(exploreView({ repoAccess: { exploration: { status: 'running', repoContext: false } } }).kind, 'running');
});
