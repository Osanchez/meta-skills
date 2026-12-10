import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  writeClusterSnapshot, listClusterSnapshots, diffLatestSnapshots, KEEP_PER_KIND,
} from '../lib/cluster-snapshot.mjs';
import { CLUSTERS_DIR } from '../lib/paths.mjs';

/**
 * The module namespaces snapshots by KIND but not by test, and every test in this file shares one
 * CLUSTERS_DIR — so each test uses its own kind and removes its own files.
 */
function wipe(...kinds) {
  if (!existsSync(CLUSTERS_DIR)) return;
  for (const name of readdirSync(CLUSTERS_DIR)) {
    if (kinds.some((k) => name.startsWith(`snapshot-${k}-`))) rmSync(join(CLUSTERS_DIR, name), { force: true });
  }
}

function filesFor(kind) {
  if (!existsSync(CLUSTERS_DIR)) return [];
  return readdirSync(CLUSTERS_DIR).filter((n) => n.startsWith(`snapshot-${kind}-`)).sort();
}

/**
 * The snapshot filename is stamped from the wall clock, so writes inside the same millisecond
 * produce the same name and the later one silently replaces the earlier. Every test that writes
 * more than one snapshot therefore drives a mocked clock: without it these assertions would be a
 * race against how fast the machine happens to be, not a test of the pruning or diff logic.
 */
function clock(t, now = Date.UTC(2026, 7, 21)) {
  t.mock.timers.enable({ apis: ['Date'], now });
  return () => t.mock.timers.tick(1000);
}

const intentResult = (over = {}) => ({
  threshold: 0.27,
  minSupport: 3,
  consideredSessions: 11,
  excludedEvalRuns: 43,
  comparedPairs: 18,
  calibrationNote: 'ADVISORY — separated against seven hand-labelled pairs',
  clusters: [{
    clusterId: 'procedure::s-a',
    bucketKey: 'web-app :: bug_fix :: web-app/tests :: pytest',
    repoName: 'web-app',
    procedure: 'explore → patch → verify',
    support: 3,
    daySupport: 2,
    sessionIds: ['s-a', 's-b', 's-c'],
    links: [{ a: 's-a', b: 's-b', score: 0.41 }, { a: 's-a', b: 's-c', score: 0.33 }],
  }],
  rejected: [{ sessionId: 'look-only', reasons: ['only inspect intents'] }],
  ...over,
});

// ─── what a snapshot preserves ──────────────────────────────────────────────

/**
 * The reason snapshots exist at all: after the fact, "the queue was empty" and "the detector
 * refused everything" are indistinguishable unless the refusals were written down alongside the
 * clusters and the threshold that produced them.
 */
test('a snapshot records the clusters, the threshold and the refusals', (t) => {
  t.after(() => wipe('unit-basic'));
  const record = writeClusterSnapshot('unit-basic', intentResult(), { runId: 'run-1' });

  assert.equal(record.kind, 'unit-basic');
  assert.equal(record.runId, 'run-1', 'caller metadata rides along');
  assert.equal(record.threshold, 0.27);
  assert.equal(record.minSupport, 3);
  assert.equal(record.consideredSessions, 11);
  assert.equal(record.excludedEvalRuns, 43, 'how much of the corpus was excluded is part of the verdict');
  assert.match(record.calibrationNote, /ADVISORY/);
  assert.deepEqual(record.refused, [{ sessionId: 'look-only', reasons: ['only inspect intents'] }]);

  const [cluster] = record.clusters;
  assert.equal(cluster.clusterId, 'procedure::s-a');
  assert.equal(cluster.support, 3);
  assert.deepEqual(cluster.sessionIds, ['s-a', 's-b', 's-c']);
  assert.equal(cluster.weakestLink, 0.33, 'complete linkage is only reviewable if the worst edge is kept');

  assert.deepEqual(listClusterSnapshots('unit-basic')[0], record, 'what was written is what reads back');
});

test('a shape-key result records `occurrences` and `refusedMotifs` under the same fields', (t) => {
  t.after(() => wipe('unit-shape'));
  const record = writeClusterSnapshot('unit-shape', {
    minOccurrences: 3,
    clusters: [{ clusterId: 'shape::1', shapeKey: 'web-app :: Bash,Grep', occurrences: 2, meetsThreshold: false }],
    refusedMotifs: [{ motifId: 'm-1', reasons: ['single fragment'] }],
  });
  assert.equal(record.minSupport, 3, 'minOccurrences and minSupport are the same fact under two names');
  assert.equal(record.clusters[0].support, 2);
  assert.equal(record.clusters[0].bucketKey, 'web-app :: Bash,Grep');
  assert.equal(record.clusters[0].meetsSupport, false);
  assert.equal(record.refused.length, 1, 'both detectors name their refusals differently — both are kept');
  assert.equal(record.clusters[0].weakestLink, null, 'no links is null, not a fabricated score');
});

test('the refusal list is capped so a debug artifact cannot grow without bound', (t) => {
  t.after(() => wipe('unit-cap'));
  const many = Array.from({ length: 250 }, (_, i) => ({ sessionId: `s-${i}`, reasons: ['x'] }));
  const record = writeClusterSnapshot('unit-cap', { clusters: [], rejected: many });
  assert.equal(record.refused.length, 200);
  assert.equal(record.refused[0].sessionId, 's-0', 'the cap drops the tail, not the head');
});

// ─── pruning ────────────────────────────────────────────────────────────────

test('writing past KEEP_PER_KIND prunes oldest-first and leaves exactly KEEP_PER_KIND', (t) => {
  t.after(() => wipe('unit-prune'));
  const tick = clock(t);
  for (let i = 0; i < KEEP_PER_KIND + 4; i++) {
    writeClusterSnapshot('unit-prune', { clusters: [{ clusterId: `c-${i}` }] });
    tick();
  }

  const kept = listClusterSnapshots('unit-prune', KEEP_PER_KIND + 10);
  assert.equal(filesFor('unit-prune').length, KEEP_PER_KIND, 'the cap is enforced on disk, not just in the listing');
  assert.equal(kept.length, KEEP_PER_KIND);
  assert.equal(kept[0].clusters[0].clusterId, `c-${KEEP_PER_KIND + 3}`, 'newest first');
  assert.equal(kept[kept.length - 1].clusters[0].clusterId, 'c-4', 'the four oldest were the ones dropped');
});

// ─── diffing ────────────────────────────────────────────────────────────────

/** Returning `{appeared: [], disappeared: []}` for a kind with no history would read as "nothing
 *  changed", which is the one answer the snapshot cannot support. */
test('diffLatestSnapshots returns null below two snapshots, never an empty diff', (t) => {
  t.after(() => wipe('unit-diff-null'));
  assert.equal(diffLatestSnapshots('unit-diff-null'), null, 'no snapshots at all');
  writeClusterSnapshot('unit-diff-null', { clusters: [{ clusterId: 'c-1' }], threshold: 0.27 });
  assert.equal(diffLatestSnapshots('unit-diff-null'), null, 'one snapshot has nothing to compare against');
});

test('diffLatestSnapshots names what appeared, what disappeared and what moved the threshold', (t) => {
  t.after(() => wipe('unit-diff'));
  const tick = clock(t);
  writeClusterSnapshot('unit-diff', {
    clusters: [{ clusterId: 'c-keep' }, { clusterId: 'c-gone' }], threshold: 0.27, consideredSessions: 11,
  });
  tick();
  writeClusterSnapshot('unit-diff', {
    clusters: [{ clusterId: 'c-keep' }, { clusterId: 'c-new' }], threshold: 0.30, consideredSessions: 14,
  });

  const diff = diffLatestSnapshots('unit-diff');
  assert.deepEqual(diff.appeared, ['c-new']);
  assert.deepEqual(diff.disappeared, ['c-gone']);
  assert.deepEqual(diff.thresholdChanged, { from: 0.27, to: 0.30 },
    'a cluster that vanished because the bar moved is a different story from one the corpus lost');
  assert.deepEqual(diff.corpusChanged, { from: 11, to: 14 });
  assert.ok(Date.parse(diff.from) < Date.parse(diff.to), 'from is the older of the two');
});

test('an unchanged threshold and corpus report null rather than a no-op range', (t) => {
  t.after(() => wipe('unit-diff-same'));
  const tick = clock(t);
  writeClusterSnapshot('unit-diff-same', { clusters: [{ clusterId: 'c-1' }], threshold: 0.27, consideredSessions: 11 });
  tick();
  writeClusterSnapshot('unit-diff-same', { clusters: [{ clusterId: 'c-1' }], threshold: 0.27, consideredSessions: 11 });

  const diff = diffLatestSnapshots('unit-diff-same');
  assert.equal(diff.thresholdChanged, null);
  assert.equal(diff.corpusChanged, null);
  assert.deepEqual(diff.appeared, []);
  assert.deepEqual(diff.disappeared, []);
});

// ─── kinds are independent ──────────────────────────────────────────────────

/**
 * Two detectors run against the same corpus and write into the same directory. If their snapshots
 * shared a budget, the noisier one would evict the other's history; if they shared a diff, every
 * run would report the whole of one detector as "appeared".
 */
test('one kind does not prune the other', (t) => {
  t.after(() => wipe('unit-kind-a', 'unit-kind-b'));
  const tick = clock(t);
  writeClusterSnapshot('unit-kind-b', { clusters: [{ clusterId: 'b-first' }] });
  tick();
  for (let i = 0; i < KEEP_PER_KIND + 3; i++) {
    writeClusterSnapshot('unit-kind-a', { clusters: [{ clusterId: `a-${i}` }] });
    tick();
  }
  assert.equal(filesFor('unit-kind-a').length, KEEP_PER_KIND);
  assert.equal(filesFor('unit-kind-b').length, 1, 'kind b survived kind a blowing through its own cap');
});

test('one kind does not diff against the other', (t) => {
  t.after(() => wipe('unit-kind-c', 'unit-kind-d'));
  const tick = clock(t);
  writeClusterSnapshot('unit-kind-c', { clusters: [{ clusterId: 'c-1' }], threshold: 0.27 });
  tick();
  writeClusterSnapshot('unit-kind-d', { clusters: [{ clusterId: 'd-1' }], threshold: 0.99 });
  tick();

  assert.equal(diffLatestSnapshots('unit-kind-c'), null,
    'kind c still has one snapshot — kind d is not its history');
  writeClusterSnapshot('unit-kind-c', { clusters: [{ clusterId: 'c-2' }], threshold: 0.27 });
  const diff = diffLatestSnapshots('unit-kind-c');
  assert.deepEqual(diff.appeared, ['c-2']);
  assert.deepEqual(diff.disappeared, ['c-1']);
  assert.equal(diff.thresholdChanged, null, 'kind d moving its threshold is not kind c changing');
});
