import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterClaim, buildDeck, nextItem, claimMetrics, recordClaimLabel, readClaimLabels } from '../lib/claim-verify.mjs';

const m = (id, s = id) => ({ motifId: id, sessionId: s });
const A = { clusterId: 'A', support: 3, repoName: 'web-app', writeBucket: 'web-app/tests', procedure: 'explore → patch → verify', verificationSink: ['pytest'], integrationSurface: ['container', 'http'], members: [m('a1'), m('a2'), m('a3'), m('a4')] };
const B = { clusterId: 'B', support: 2, repoName: 'dev-tools', writeBucket: 'no-writes', procedure: 'explore → reproduce', verificationSink: [], integrationSurface: ['github'], members: [m('b1'), m('b2')] };
const C = { clusterId: 'C', support: 1, members: [m('c1'), m('c2')] };

test('the claim is the cluster\'s own assertion, as one sentence', () => {
  assert.equal(clusterClaim(A), 'In web-app, changing files under web-app/tests: explore, then patch, then verify, checked with pytest, reaching container.');
  assert.equal(clusterClaim(B), 'In dev-tools, without changing files: explore, then reproduce, with no recognised check, reaching github.');
});

test('the deck: recurring clusters only, most-recurring first, an intruder from ANOTHER cluster every third card', () => {
  const deck = buildDeck([B, A, C]);
  assert.deepEqual([...new Set(deck.map((d) => d.clusterId))], ['A', 'B'], 'support-1 clusters are not checked');
  const a = deck.filter((d) => d.clusterId === 'A');
  assert.equal(a.filter((d) => d.intruder).length, 1);
  assert.equal(a[3].intruder, true, 'after the third member');
  assert.ok(a[3].motifId.startsWith('b'), 'the intruder comes from the other cluster');
  assert.equal(new Set(deck.map((d) => d.itemId)).size, deck.length);
  assert.deepEqual(buildDeck([B, A, C]).map((d) => d.itemId), deck.map((d) => d.itemId), 'deterministic');
});

test('answers: next skips answered cards; precision over members; intruder catch rate gates reliability; a changed claim is stale', () => {
  const deck = buildDeck([A, B]);
  const first = nextItem(deck, []);
  assert.equal(first.remaining, deck.length);
  const by = (id) => deck.find((d) => d.motifId === id && !d.intruder) ?? deck.find((d) => d.motifId === id);
  for (const id of ['a1', 'a2', 'a3']) recordClaimLabel(by(id), 'yes');
  recordClaimLabel(by('a4'), 'no');
  const intruder = deck.find((d) => d.clusterId === 'A' && d.intruder);
  recordClaimLabel(intruder, 'no');
  assert.throws(() => recordClaimLabel(by('b1'), 'maybe'), /answer must be one of/);
  const labels = readClaimLabels();
  assert.ok(labels.every((l) => l.by === 'human'));
  assert.equal(nextItem(deck, labels).remaining, deck.length - 5);
  const met = claimMetrics(deck, labels);
  assert.equal(met.precision, 0.75);
  assert.equal(met.intruderCatchRate, 1);
  assert.equal(met.reliable, true);
  // The claim changes (the cluster re-formed): the old answers no longer count.
  const changed = buildDeck([{ ...A, verificationSink: ['vitest'] }, B]);
  const after = claimMetrics(changed, labels);
  assert.equal(after.stale, 5);
  assert.equal(after.precision, null);
});
