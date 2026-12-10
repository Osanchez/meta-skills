/**
 * cluster-motif.mjs — cluster MOTIFS (procedure windows cut out of sessions by motifs.mjs) rather
 * than whole sessions.
 *
 * Same similarity stack as cluster-intent.mjs, at a different grain, and the grain is the whole
 * point. Session-level clustering answers "were these two working days similar?"; motif-level
 * clustering answers "did this procedure happen more than once?", which is the only question a
 * skill can be authored from.
 *
 * Two rules here exist only because the unit changed:
 *
 *  1. **Support counts distinct SESSIONS, never motifs.** Fifty-four windows cut out of one long
 *     session is one session's worth of evidence, and a support number that counted windows would
 *     read as overwhelming recurrence for something that happened once. Distinct DAYS is reported
 *     beside it, because three sessions in one afternoon is not three independent recurrences
 *     either — that distinction is what "library-grade recurrence" has to mean.
 *  2. **Prompt terms are dropped for same-session pairs.** Every window cut out of one session
 *     carries that session's prompt verbatim, so the terms facet would hand every within-session
 *     pair a free 0.17 and glue unrelated windows back into the blob the segmentation just took
 *     apart.
 *
 * ADVISORY, exactly like the session-level detector, and for a stronger reason: its threshold is
 * inherited from a session-grain separation on seven hand-labelled pairs, and nothing has yet shown
 * that number transfers to windows. `bench/calibrate-motifs.mjs` is where that gets answered, on a
 * held-out split. Until it has labels, this reports `unvalidated` and never a precision figure.
 */

import { segmentCorpus } from './motifs.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { agglomerateCompleteLinkage, groupLinks, blockPairs } from './linkage.mjs';
import { similarity, areaIdfIndex, SIMILARITY_THRESHOLD, STABLE_BAND, blockingKeys } from './cluster-intent.mjs';
import { clusterIdentity } from './procedure-signature.mjs';

/** Distinct SESSIONS a motif cluster must appear in before it is a recurrence at all. */
export const MIN_MOTIF_SUPPORT = 2;
/** Support at which the cluster is strong enough for authoring to be offered by default. */
export const PREFERRED_MOTIF_SUPPORT = 3;

/**
 * Pairwise similarity between two motifs.
 *
 * Delegates to the session-level `similarity()` so the two grains can never drift apart in what
 * they consider "the same procedure" — with the one documented correction for same-session pairs.
 */
/**
 * A small prior for "same kind of job, same external system".
 *
 * Stated as a rule rather than fitted: the integration-surface facet in cluster-intent.mjs was added
 * after watching the metric fail on one labelled pair, which is why that calibration is not
 * independent evidence. This does not repeat that — it is a fixed, declared bonus applied before any
 * motif pair has been labelled, so the hold-out in bench/calibrate-motifs.mjs measures it honestly.
 *
 * It exists because reviewing two different PRs writes to different files and runs different
 * checks; what those two runs share is the work TYPE and the system they talked to.
 */
export const FAMILY_BONUS = 0.05;

export function motifSimilarity(a, b, opts = {}) {
  // Same-session pairs: drop the prompt-terms facet. Every window of one session carries that
  // session's prompt verbatim, so counting it hands every within-session pair a free boost and
  // glues back together exactly what the segmentation took apart.
  const base = a.sessionId === b.sessionId
    ? similarity({ ...a, terms: new Set() }, { ...b, terms: new Set() }, opts)
    : similarity(a, b, opts);
  const sameFamily = a.taskType && a.taskType !== 'unknown' && a.taskType === b.taskType;
  const sharedSurface = (a.integrationSurface || []).some((x) => (b.integrationSurface || []).includes(x));
  return sameFamily && sharedSurface ? Math.min(1, base + FAMILY_BONUS) : base;
}

/** Distinct sessions / days / tickets behind a group — the three different things "it happened
 *  three times" can mean, kept apart instead of collapsed into one number. */
export function supportOf(members) {
  const sessions = new Set(members.map((m) => m.sessionId));
  const days = new Set(members.map((m) => m.day).filter(Boolean));
  const tickets = new Set(members.flatMap((m) => m.tickets || []));
  return {
    support: sessions.size,
    motifCount: members.length,
    daySupport: days.size,
    ticketSupport: tickets.size,
    sessionIds: [...sessions],
    days: [...days].sort(),
    tickets: [...tickets].sort(),
  };
}

/** What the members have in common, as a line a reader can name a skill from. */
function motifBucketKey(members) {
  const sinks = [...new Set(members.flatMap((m) => m.verificationSink))].sort();
  const surfaces = [...new Set(members.flatMap((m) => m.integrationSurface))].sort();
  return [
    members[0].repoName,
    members[0].writeBucket,
    sinks.join('+') || 'no-verify',
    surfaces.join('+') || 'no-surface',
  ].join(' :: ');
}

/** The subgoal path shared by the most members — the closest thing to "the procedure" itself. */
function modalPath(members) {
  const counts = new Map();
  for (const m of members) {
    // Collapse repeats: explore>patch>explore>patch and explore>patch are the same procedure run
    // a different number of times.
    const key = m.subgoalPath.filter((s, i) => s !== m.subgoalPath[i - 1]).join(' → ');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '';
}

/**
 * The full motif detector: real sessions → windows → clusters, with every refusal reported.
 *
 * `minSupport` counts distinct sessions. A cluster below it is still RETURNED (flagged
 * `meetsSupport: false`) for the same reason the session detector returns sub-threshold groups: the
 * cluster is real, the threshold is a policy about what may be authored unattended.
 */
export function detectMotifClusters(sessions, {
  threshold = SIMILARITY_THRESHOLD,
  minSupport = MIN_MOTIF_SUPPORT,
  segmentOpts = {},
  // Resolved by the CALLER (see facetWeights' note on why similarity must not read config itself)
  // and threaded down, so a floor set in Settings reaches the pairwise loop.
  weights,
  coverageFloor,
} = {}) {
  const { real, excluded } = partitionRealSessions(sessions);
  // No outcome gate — see detectProcedureClusters. The window substance rule decides eligibility.
  const seg = segmentCorpus(real, segmentOpts);
  const motifs = seg.motifs;

  const candidatePairs = blockPairs(motifs, blockingKeys);
  // See areaIdfIndex: df is a property of the corpus, so it is built once over every window being
  // clustered rather than per pair.
  const areaIdf = areaIdfIndex(motifs);
  const scores = new Map();
  const scoreKey = (i, j) => (i < j ? `${i}:${j}` : `${j}:${i}`);
  for (const pair of candidatePairs) {
    const [i, j] = pair.split(':').map(Number);
    scores.set(scoreKey(i, j), motifSimilarity(motifs[i], motifs[j], {
      ...(weights ? { weights } : {}),
      ...(coverageFloor !== undefined ? { coverageFloor } : {}),
      areaIdf,
    }));
  }
  const pairScore = (i, j) => scores.get(scoreKey(i, j)) ?? 0;

  const groups = agglomerateCompleteLinkage(motifs.length, pairScore, threshold);
  const links = groupLinks(groups, pairScore, (i) => motifs[i].motifId);

  const clusters = groups.map((g) => {
    const members = g.map((i) => motifs[i]);
    const sup = supportOf(members);
    const ids = new Set(members.map((m) => m.motifId));
    return {
      clusterId: `motif::${members.map((m) => m.motifId).sort()[0]}`,
      kind: 'motif',
      bucketKey: motifBucketKey(members),
      repoName: members[0].repoName,
      writeBucket: members[0].writeBucket,
      procedure: modalPath(members),
      verificationSink: [...new Set(members.flatMap((m) => m.verificationSink))].sort(),
      integrationSurface: [...new Set(members.flatMap((m) => m.integrationSurface))].sort(),
      ...sup,
      meetsSupport: sup.support >= minSupport,
      // "Strong enough to offer authoring by default" is a HIGHER bar than "is a real recurrence",
      // and the two are reported separately so neither can be quoted for the other.
      meetsPreferredSupport: sup.support >= PREFERRED_MOTIF_SUPPORT,
      motifIds: members.map((m) => m.motifId),
      links: links.filter((l) => ids.has(l.a) && ids.has(l.b)),
      // Does this cluster carry ONE procedure identity, and by which clause?
      //
      // Attached here rather than computed by every reader, and reported beside the similarity
      // score rather than folded into it. The score is what grouped these members; identity is a
      // separate, discrete question about whether they are the same procedure — and given that the
      // score is at chance near its own threshold (31.6% precision on held-out labelled pairs), the
      // two must stay legible apart. `auto-draft-policy.mjs` reads this; nothing else gates on it.
      identity: clusterIdentity(members),
      members,
    };
  });

  clusters.sort((a, b) => b.support - a.support || b.motifCount - a.motifCount
    || a.clusterId.localeCompare(b.clusterId));

  return {
    clusters,
    motifCount: motifs.length,
    refusedMotifs: seg.refused,
    excludedEvalRuns: excluded.length,
    consideredSessions: real.length,
    comparedPairs: candidatePairs.size,
    turnBoundaryCoverage: seg.turnBoundaryCoverage,
    threshold,
    minSupport,
    preferredSupport: PREFERRED_MOTIF_SUPPORT,
    stableBand: STABLE_BAND,
    calibrationNote: 'Advisory only. The match threshold has not been validated for work windows. '
      + 'It was set from seven hand-labelled pairs of whole sessions on one install, and nothing yet shows '
      + 'it carries over to shorter windows. The traits used to compare windows were fixed before any '
      + 'window pair was labelled, so the hold-out in bench/calibrate-motifs.mjs can count as real '
      + 'evidence. Treat these groups as suggestions. Drafting from one is a person\'s call, and the '
      + 'pre-author checks record it.',
  };
}
