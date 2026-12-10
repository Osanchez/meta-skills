/**
 * cluster-snapshot.mjs — persist what each detector run actually produced.
 *
 * Every detector in this pipeline recomputes from scratch on each request, which is fine for
 * correctness and useless for review: when a cluster that was on screen yesterday is gone today,
 * there is no way to tell whether the corpus changed, a threshold moved, or the detector broke. The
 * clusters were the one pipeline artifact that left no trace.
 *
 * Snapshots are diagnostic, never authoritative. Nothing reads one back to make a decision — the
 * live detector is always re-run — so a stale snapshot can mislead a reader but cannot mislead the
 * pipeline. They are capped and pruned oldest-first, because an unbounded debug log in the state
 * directory is a different kind of bug.
 */

import { join } from 'node:path';
import { CLUSTERS_DIR } from './paths.mjs';
import { writeJsonAtomic, readJson, listDir, removeFile } from './store.mjs';

/** How many snapshots to keep per detector kind. */
export const KEEP_PER_KIND = 20;

/**
 * A monotonic suffix, because the ISO timestamp alone is not unique.
 *
 * `writeJsonAtomic` renames over whatever is there, so two snapshots written in the same
 * millisecond silently overwrote each other: 25 writes left 10 files. That is worse than losing
 * history — `KEEP_PER_KIND` then holds far fewer than it claims, and `diffLatestSnapshots` can
 * compare against a much older run than "the previous one", or return null (which a reader is told
 * to read as "nothing to compare against") when two runs genuinely did happen. Two detectors in one
 * scheduler tick is exactly the shape that triggers it.
 *
 * The counter is fixed-width and comes AFTER the fixed-width timestamp, so the lexical sort every
 * function here relies on stays chronological.
 */
let seq = 0;

function snapshotName(kind, at) {
  seq = (seq + 1) % 100000;
  return `snapshot-${kind}-${at.replace(/[:.]/g, '-')}-${String(seq).padStart(5, '0')}.json`;
}

/**
 * Write one snapshot and prune the kind back to KEEP_PER_KIND.
 *
 * The full member list is dropped: it is the largest part of the payload and it is reproducible
 * from the session store. What is kept is what a reader cannot reconstruct after the fact — which
 * groups formed, how strongly, under which threshold, and what the detector refused.
 */
export function writeClusterSnapshot(kind, result, meta = {}) {
  const at = new Date().toISOString();
  const record = {
    kind,
    at,
    ...meta,
    threshold: result.threshold ?? null,
    minSupport: result.minSupport ?? result.minOccurrences ?? null,
    consideredSessions: result.consideredSessions ?? null,
    excludedEvalRuns: result.excludedEvalRuns ?? null,
    motifCount: result.motifCount ?? null,
    comparedPairs: result.comparedPairs ?? null,
    calibrationNote: result.calibrationNote ?? null,
    clusters: (result.clusters || []).map((c) => ({
      clusterId: c.clusterId,
      bucketKey: c.bucketKey ?? c.shapeKey ?? null,
      repoName: c.repoName ?? null,
      procedure: c.procedure ?? null,
      support: c.support ?? c.occurrences ?? null,
      daySupport: c.daySupport ?? null,
      motifCount: c.motifCount ?? null,
      meetsSupport: c.meetsSupport ?? c.meetsThreshold ?? null,
      sessionIds: c.sessionIds ?? [],
      motifIds: c.motifIds ?? null,
      weakestLink: c.links?.length ? Math.min(...c.links.map((l) => l.score)) : null,
    })),
    // Refusals are half the value of a snapshot: "the queue is empty" and "the detector rejected
    // everything" look identical without them.
    refused: (result.refusedMotifs || result.rejected || []).slice(0, 200),
  };
  writeJsonAtomic(join(CLUSTERS_DIR, snapshotName(kind, at)), record);
  prune(kind);
  return record;
}

function filesFor(kind) {
  return listDir(CLUSTERS_DIR)
    .filter((e) => e.isFile() && e.name.startsWith(`snapshot-${kind}-`) && e.name.endsWith('.json'))
    .map((e) => e.name)
    .sort();
}

function prune(kind) {
  const files = filesFor(kind);
  for (const name of files.slice(0, Math.max(0, files.length - KEEP_PER_KIND))) {
    removeFile(join(CLUSTERS_DIR, name));
  }
}

/**
 * Write only when the detector's output actually MOVED.
 *
 * The routes recompute on every GET, so writing unconditionally would turn a page refresh into a
 * snapshot and a 20-deep history into "the last twenty times someone opened the tab". The point of
 * the log is to answer "what changed and when", which requires that an entry mean something changed.
 */
export function writeClusterSnapshotIfChanged(kind, result, meta = {}) {
  const [latest] = listClusterSnapshots(kind, 1);
  if (latest && fingerprint(latest) === fingerprintOf(kind, result)) {
    return { written: false, record: latest };
  }
  return { written: true, record: writeClusterSnapshot(kind, result, meta) };
}

function fingerprint(record) {
  return JSON.stringify([
    record.threshold, record.minSupport, record.consideredSessions, record.excludedEvalRuns,
    record.motifCount,
    (record.clusters || []).map((c) => [c.clusterId, c.support, c.daySupport, c.motifCount]),
  ]);
}

function fingerprintOf(kind, result) {
  return fingerprint({
    threshold: result.threshold ?? null,
    minSupport: result.minSupport ?? result.minOccurrences ?? null,
    consideredSessions: result.consideredSessions ?? null,
    excludedEvalRuns: result.excludedEvalRuns ?? null,
    motifCount: result.motifCount ?? null,
    clusters: (result.clusters || []).map((c) => ({
      clusterId: c.clusterId,
      support: c.support ?? c.occurrences ?? null,
      daySupport: c.daySupport ?? null,
      motifCount: c.motifCount ?? null,
    })),
  });
}

/** Newest-first snapshot summaries for a kind (or every kind when `kind` is omitted). */
export function listClusterSnapshots(kind = null, limit = KEEP_PER_KIND) {
  const names = kind
    ? filesFor(kind)
    : listDir(CLUSTERS_DIR).filter((e) => e.isFile() && e.name.startsWith('snapshot-')).map((e) => e.name).sort();
  return names.slice(-limit).reverse()
    .map((name) => readJson(join(CLUSTERS_DIR, name)))
    .filter(Boolean);
}

/**
 * What changed between the two most recent snapshots of a kind — the question a snapshot exists to
 * answer. Returns null when there is nothing to compare against, never an empty diff that reads as
 * "nothing changed".
 */
export function diffLatestSnapshots(kind) {
  const [current, previous] = listClusterSnapshots(kind, 2);
  if (!current || !previous) return null;
  const ids = (s) => new Set(s.clusters.map((c) => c.clusterId));
  const now = ids(current); const before = ids(previous);
  return {
    kind,
    from: previous.at,
    to: current.at,
    appeared: [...now].filter((id) => !before.has(id)),
    disappeared: [...before].filter((id) => !now.has(id)),
    thresholdChanged: current.threshold !== previous.threshold
      ? { from: previous.threshold, to: current.threshold } : null,
    corpusChanged: current.consideredSessions !== previous.consideredSessions
      ? { from: previous.consideredSessions, to: current.consideredSessions } : null,
  };
}
