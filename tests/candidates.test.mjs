import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import {
  ACTIONABLE_STATUSES, InvalidTransitionError, TRANSITIONS, branchName, candidateExistsFor, candidatesForCluster, computeNextRev, createCandidate, determineKind, getCandidate, listCandidates, supersedeOlderRevisions, transition,
} from '../lib/candidates.mjs';
import { candidatePath } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

function cleanup(ids) {
  for (const id of ids) rmSync(candidatePath(id), { force: true });
}

test('determineKind: heal cluster is always bug_fixed regardless of whether the skill exists', () => {
  assert.equal(determineKind('write-skill-contract', 'heal'), 'bug_fixed');
  assert.equal(determineKind(`brand-new-${randomHex(4)}`, 'heal'), 'bug_fixed');
});

test('determineKind: authoring cluster is "new" for a nonexistent skill, "revised" for a real one', () => {
  assert.equal(determineKind(`brand-new-${randomHex(4)}`, 'authoring'), 'new');
  assert.equal(determineKind('write-skill-contract', 'authoring'), 'revised');
});

test('createCandidate + computeNextRev: sequential candidates for the same skill+kind increment rev', (t) => {
  const skillName = `ms-test-cand-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  const first = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  ids.push(first.id);
  assert.equal(first.kind, 'new');
  assert.equal(first.rev, 1);
  assert.equal(first.status, 'clustered');
  assert.equal(first.branchName, `feature/${skillName}_new_rev1`);

  const second = createCandidate({ skillName, clusterId: 'c2', clusterKind: 'authoring' });
  ids.push(second.id);
  assert.equal(second.rev, 2, 'a second candidate for the same skill+kind must bump rev');

  const healed = createCandidate({ skillName, clusterId: 'c3', clusterKind: 'heal' });
  ids.push(healed.id);
  assert.equal(healed.kind, 'bug_fixed');
  assert.equal(healed.rev, 1, 'a different kind starts its own rev sequence');
});

test('transition walks the full lifecycle and records history', (t) => {
  const skillName = `ms-test-lifecycle-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  let candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  ids.push(candidate.id);

  candidate = transition(candidate.id, 'authoring');
  candidate = transition(candidate.id, 'gated', { gateResult: { overallPass: true, structureScore: 92 } });
  candidate = transition(candidate.id, 'awaiting_review');
  candidate = transition(candidate.id, 'approved');
  candidate = transition(candidate.id, 'merged');

  assert.equal(candidate.status, 'merged');
  assert.equal(candidate.gateResult.structureScore, 92);
  assert.equal(candidate.history.length, 6, 'initial clustered + 5 transitions (no branched stage)');
  assert.equal(getCandidate(candidate.id).status, 'merged', 'persisted to disk');
});

test('transition rejects an invalid jump and leaves the record unchanged', (t) => {
  const skillName = `ms-test-badtransition-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  ids.push(candidate.id);

  assert.throws(() => transition(candidate.id, 'merged'), InvalidTransitionError);
  assert.equal(getCandidate(candidate.id).status, 'clustered', 'rejected transition must not mutate the record');
});

test('listCandidates filters by status', (t) => {
  const skillName = `ms-test-listfilter-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  const a = createCandidate({ skillName: `${skillName}-a`, clusterId: 'c1', clusterKind: 'authoring' });
  const b = createCandidate({ skillName: `${skillName}-b`, clusterId: 'c2', clusterKind: 'authoring' });
  ids.push(a.id, b.id);
  transition(a.id, 'authoring');

  const authoring = listCandidates({ status: 'authoring' });
  assert.ok(authoring.some((c) => c.id === a.id));
  assert.ok(!authoring.some((c) => c.id === b.id));
});

test('branchName matches the approved naming convention exactly', () => {
  assert.equal(
    branchName({ skillName: 'foo-bar', kind: 'bug_fixed', rev: 3 }),
    'feature/foo-bar_bug_fixed_rev3',
  );
});

// ─── cluster uniqueness is scoped to (cluster, name) ─────────────────────────

test('candidateExistsFor is scoped to (clusterId, skillName), not clusterId alone', (t) => {
  const cluster = `c-${randomHex(4)}`;
  const nameA = `ms-test-a-${randomHex(4)}`;
  const nameB = `ms-test-b-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  assert.equal(candidateExistsFor(cluster, nameA), false);
  ids.push(createCandidate({ skillName: nameA, clusterId: cluster, clusterKind: 'authoring' }).id);

  assert.equal(candidateExistsFor(cluster, nameA), true, 'the exact pair is now taken');
  // The finding this fixes: the same evidence can justify two different named skills. A cluster
  // having ONE candidate must not block a SECOND, differently-named one from the same cluster.
  assert.equal(candidateExistsFor(cluster, nameB), false, 'a different name from the same cluster is free');
});

test('a rejected candidate still blocks a retry under the SAME name (only the same name, same cluster)', (t) => {
  const cluster = `c-${randomHex(4)}`;
  const name = `ms-test-rej-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));

  const c = createCandidate({ skillName: name, clusterId: cluster, clusterKind: 'authoring' });
  ids.push(c.id);
  transition(c.id, 'authoring');
  transition(c.id, 'gated');
  transition(c.id, 'awaiting_review');
  transition(c.id, 'rejected', { failureReason: 'wrong framing' });

  assert.equal(candidateExistsFor(cluster, name), true, 'rejected still counts — same name is not silently retried');
  // But a DIFFERENT name from the same cluster — the actual point of this change — is free even
  // after a rejection, so a reviewer can try a different framing without deleting files by hand.
  assert.equal(candidateExistsFor(cluster, `${name}-v2`), false);
});

test('candidatesForCluster lists every attempt, any status, for display', (t) => {
  const cluster = `c-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));
  const a = createCandidate({ skillName: `ms-test-x-${randomHex(4)}`, clusterId: cluster, clusterKind: 'authoring' });
  const b = createCandidate({ skillName: `ms-test-y-${randomHex(4)}`, clusterId: cluster, clusterKind: 'authoring' });
  ids.push(a.id, b.id);
  transition(a.id, 'authoring');
  transition(a.id, 'failed', { failureReason: 'x' });

  const found = candidatesForCluster(cluster).map((c) => c.skillName).sort();
  assert.deepEqual(found, [a.skillName, b.skillName].sort());
  // A cluster with no candidates yet must read as an empty list, never throw or return undefined.
  assert.deepEqual(candidatesForCluster(`c-${randomHex(4)}`), []);
});

/**
 * A newer revision retires the older one, rather than leaving two drafts of one skill in the queue.
 *
 * This happened for real: `test-frontend-in-vite-container` rev3 shipped with a test the harness
 * could not parse, rev4 fixed it, and BOTH sat in `awaiting_review` — rev3 legitimately, because it
 * had been authored, had passed the gates as they stood, and nobody had rejected it. Asking a
 * person to adjudicate a draft that has already been replaced is busywork, and the older one is the
 * one they read first.
 */
test('authoring a newer revision supersedes the older one still awaiting review', () => {
  const skillName = `supersede-${randomHex(4)}`;
  const clusterId = `cluster-${randomHex(4)}`;
  const older = createCandidate({ skillName, clusterId, clusterKind: 'authoring' });
  transition(older.id, 'authoring'); transition(older.id, 'gated');
  transition(older.id, 'awaiting_review');

  const newer = createCandidate({ skillName, clusterId, clusterKind: 'authoring' });
  assert.equal(newer.rev, older.rev + 1, 'the fixture really is a later revision');
  transition(newer.id, 'authoring'); transition(newer.id, 'gated');
  transition(newer.id, 'awaiting_review');

  const retired = getCandidate(older.id);
  assert.equal(retired.status, 'superseded');
  assert.equal(retired.supersededBy, newer.id, 'the chain points forward, so history is followable');
  assert.equal(getCandidate(newer.id).status, 'awaiting_review');
  // Nothing is deleted — the record keeps its history, which is the whole reason this is not a
  // rejection or a delete.
  assert.ok(retired.history.some((h) => h.status === 'awaiting_review'));
});

/**
 * `superseded` is not `rejected`. Nobody judged the draft bad — it stopped being current. A reader
 * of the history must be able to tell a verdict on the skill from a change of subject.
 */
test('superseded is a distinct terminal status, reachable only from awaiting_review', () => {
  assert.deepEqual(TRANSITIONS.superseded, []);
  assert.ok(TRANSITIONS.awaiting_review.includes('superseded'));
  assert.ok(!TRANSITIONS.gated.includes('superseded'), 'a draft nobody has seen yet is not superseded, it is replaced');
});

test('a different skill name from the same cluster is a separate proposal, not an older revision', () => {
  const clusterId = `cluster-${randomHex(4)}`;
  const a = createCandidate({ skillName: `sup-a-${randomHex(4)}`, clusterId, clusterKind: 'authoring' });
  transition(a.id, 'authoring'); transition(a.id, 'gated'); transition(a.id, 'awaiting_review');
  const b = createCandidate({ skillName: `sup-b-${randomHex(4)}`, clusterId, clusterKind: 'authoring' });
  transition(b.id, 'authoring'); transition(b.id, 'gated'); transition(b.id, 'awaiting_review');
  assert.equal(getCandidate(a.id).status, 'awaiting_review',
    'two names from one cluster are two proposals — the same reason candidateExistsFor keys on both');
});

/**
 * The queue listed every candidate ever created, terminal `failed` records included, while calling
 * itself a review queue. Failed attempts are worth KEEPING — two egress-blocked attempts are what
 * pinned down that guard's false positives — they are just not work.
 */
test('the actionable filter drops finished history but listCandidates() still returns it', () => {
  const skillName = `actionable-${randomHex(4)}`;
  const dead = createCandidate({ skillName, clusterId: `c-${randomHex(4)}`, clusterKind: 'authoring' });
  transition(dead.id, 'failed', { failureReason: 'egress blocked' });

  const all = listCandidates().map((c) => c.id);
  const active = listCandidates({ actionable: true }).map((c) => c.id);
  assert.ok(all.includes(dead.id), 'history is never deleted');
  assert.ok(!active.includes(dead.id), 'but it is not in the queue');
  for (const c of listCandidates({ actionable: true })) {
    assert.ok(ACTIONABLE_STATUSES.includes(c.status), `${c.status} is not something a person can act on`);
  }
});

test('determineKind: extend and consolidate clusters are always revised', () => {
  assert.equal(determineKind('write-skill-contract', 'extend'), 'revised');
  assert.equal(determineKind(`brand-new-${randomHex(4)}`, 'consolidate'), 'revised');
});

test('createCandidate records reviseTarget and absorbs, and omits them otherwise', (t) => {
  const skillName = `ms-test-ext-${randomHex(4)}`;
  const ids = [];
  t.after(() => cleanup(ids));
  const ext = createCandidate({ skillName, clusterId: 'c-ext', clusterKind: 'extend', reviseTarget: { skill: skillName, overlap: 0.7 } });
  ids.push(ext.id);
  assert.equal(ext.kind, 'revised');
  assert.deepEqual(ext.reviseTarget, { skill: skillName, overlap: 0.7 });
  assert.equal('absorbs' in ext, false);
  const con = createCandidate({ skillName, clusterId: `consolidate::${skillName}`, clusterKind: 'consolidate', absorbs: ['a-one', 'b-two'] });
  ids.push(con.id);
  assert.deepEqual(con.absorbs, ['a-one', 'b-two']);
  assert.equal('reviseTarget' in con, false);
  assert.equal(getCandidate(con.id).absorbs.length, 2);
});
