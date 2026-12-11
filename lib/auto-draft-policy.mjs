/**
 * auto-draft-policy.mjs — may the UNATTENDED path spend a model call on this cluster?
 *
 * A strictly narrower filter than `pre-author-gates.mjs`, and it runs only on clusters those gates
 * have already passed. The hard gates answer "is there a procedure here at all"; this answers "is
 * the evidence strong enough that nobody needs to be asked first". A human clicking Author in the
 * Clusters tab is deliberately held to the looser bar — a person is the judgement the queue exists
 * to apply, and asking them to clear the unattended bar would make the button pointless.
 *
 * What auto-draft IS: a candidate reaches `awaiting_review` without anyone clicking. What it is
 * NOT, and will not become: anything live. There is no path from generation to production that a
 * person has not approved, and this does not create one.
 *
 * **The similarity score is not the brain here.** Measured on 26 held-out labelled pairs it scores
 * 31.6% precision at its own threshold, and by band it is at chance anywhere near it. Identity
 * (procedure-signature.mjs) is required; the score is admitted only as an optional floor and is
 * unset by default, because a number that cannot separate should not be asked to.
 */

import { clusterIdentity } from './procedure-signature.mjs';
import { motifSimilarity } from './cluster-motif.mjs';

/** Distinct sessions before the unattended path may act. Three, always — the human button stays at
 *  two. A two-session procedure is real evidence and it is not evidence nobody needs to look at. */
export const AUTO_DRAFT_MIN_SUPPORT = 3;
/**
 * Distinct days, and BLOCKING here where the shared gate grades it.
 *
 * `pre-author-gates.mjs` blocks on one day only from three sessions upward and warns below, because
 * measured across 62 clusters the unconditional form refused exactly one — and that one was the
 * most transferable thing in the corpus. That trade is right for a human who can read the warning.
 * It is wrong unattended: many sessions crammed into one afternoon is the strongest project-blob
 * signal there is, and nobody is reading the warning.
 */
export const AUTO_DRAFT_MIN_DAYS = 2;

/**
 * Repos an auto-draft may describe.
 *
 * On top of `not-harness-selfwork`, not instead of it. That gate is a structural rule about write
 * trees and it has already been weakened once by accident — a union over members let one session's
 * pytest run lift it for four that never left `.ai-shared`. An allowlist keyed on the repo NAME is
 * a second, independent lock: if the structural rule is ever loosened for the human button, the
 * unattended path does not follow it.
 */
export const DEFAULT_REPO_ALLOWLIST = [];

/**
 * No cap on how many drafts the unattended path creates, by default. What stops it producing the
 * same skill twice is the duplicate check (pre-author `novelty`, which also covers candidates that
 * are queued but not drafted yet), not a count. Set either to a number to bring a cap back.
 */
export const DEFAULT_MAX_PER_DAY = null;
export const DEFAULT_PAUSE_AT_QUEUE_DEPTH = null;

/** Config reader, mirroring `preAuthorPolicy()` so the two are configured the same way. */
export function autoDraftPolicy(config) {
  const m = config?.clustering?.motif || {};
  const a = m.autoDraft || {};
  return {
    enabled: m.unattendedAuthoring === true,
    minSupport: a.minSupport ?? AUTO_DRAFT_MIN_SUPPORT,
    // Follows the pre-author setting (clustering.preAuthor.requireDistinctDays), off by default.
    requireDistinctDays: config?.clustering?.preAuthor?.requireDistinctDays === true,
    minDistinctDays: a.minDistinctDays ?? AUTO_DRAFT_MIN_DAYS,
    requireIdentityMatch: a.requireIdentityMatch ?? true,
    // null means "not applied", not "zero". Phase 2 of the auto-draft plan names a number from
    // HUMAN labels or this stays null; a floor invented before that measurement would be the
    // session-level threshold's mistake repeated at a new grain.
    minScore: a.minScore ?? null,
    repoAllowlist: a.repoAllowlist ?? DEFAULT_REPO_ALLOWLIST,
    maxAutoDraftsPerDay: a.maxAutoDraftsPerDay ?? DEFAULT_MAX_PER_DAY,
    pauseAtQueueDepth: a.pauseAtQueueDepth ?? DEFAULT_PAUSE_AT_QUEUE_DEPTH,
  };
}

/** One member per distinct session — the same reduction every gate here reasons over. */
function independentMembers(members = []) {
  const bySession = new Map();
  for (const m of members) if (!bySession.has(m.sessionId)) bySession.set(m.sessionId, m);
  return [...bySession.values()];
}

/** The repos a cluster's writes actually landed in, from the write path rather than from
 *  `repoName` — which is `basename(cwd)` and describes where the terminal was. */
export function writeRepos(members = []) {
  const out = new Set();
  for (const m of members) {
    for (const b of (m.writeBuckets?.length ? m.writeBuckets : [m.writeBucket]).filter(Boolean)) {
      if (b === 'no-writes') continue;
      const head = String(b).split('/')[0];
      if (head) out.add(head);
    }
  }
  return [...out].sort();
}

/** Mean pairwise similarity across one representative window per session. Reported always, applied
 *  only when a floor is configured. */
export function meanPairwiseScore(members = []) {
  const reps = independentMembers(members);
  if (reps.length < 2) return null;
  const scores = [];
  for (let i = 0; i < reps.length; i++) {
    for (let j = i + 1; j < reps.length; j++) scores.push(motifSimilarity(reps[i], reps[j]));
  }
  return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
}

/**
 * May the unattended path author this cluster?
 *
 * @param cluster  a motif cluster, already through `preAuthorGates`
 * @param opts.preAuthorPassed  the gates' verdict. Asserted rather than recomputed: the caller has
 *                              it, and recomputing invites the two to disagree.
 * @param opts.queueDepth       candidates currently sitting at `awaiting_review`
 * @param opts.createdToday     auto-drafts already created today
 *
 * Returns EVERY refusal, not the first. A cluster that fails on four counts should say so — a
 * reason list that stops at the first one reads as "fix this and it will fire".
 */
export function eligibleForAutoDraft(cluster, opts = {}) {
  const {
    policy, preAuthorPassed, queueDepth = 0, createdToday = 0,
  } = opts;
  const p = policy || autoDraftPolicy(opts.config);
  const members = independentMembers(cluster.members || []);
  const reasons = [];
  const refuse = (id, detail) => reasons.push({ id, detail });

  if (!p.enabled) {
    refuse('enabled', 'clustering.motif.unattendedAuthoring is off. It stays off until the auto-draft '
      + 'rule has a measured precision against labels made by people');
  }

  if (preAuthorPassed !== true) {
    refuse('hard-gates', 'the pre-author checks did not pass. Auto-draft only narrows what they already '
      + 'allow and never replaces them');
  }

  const support = cluster.support ?? members.length;
  if (support < p.minSupport) {
    refuse('support', `${support} distinct session(s), needs ${p.minSupport} unattended `
      + '(the Author button a person clicks needs fewer, on purpose)');
  }

  const daySupport = cluster.daySupport ?? new Set(members.map((m) => m.day).filter(Boolean)).size;
  if (p.requireDistinctDays && daySupport < p.minDistinctDays) {
    refuse('distinct-days', `${daySupport} distinct day(s), needs ${p.minDistinctDays}. A person drafting `
      + 'only gets a warning, but this blocks here because nobody is watching');
  }

  const identity = cluster.identity ?? clusterIdentity(cluster.members || []);
  if (p.requireIdentityMatch && !identity.ok) {
    refuse('identity', `no shared procedure signature: ${identity.why}`);
  }

  const repos = writeRepos(cluster.members || []);
  const allowed = repos.filter((r) => p.repoAllowlist.includes(r));
  if (!allowed.length) {
    refuse('repo-allowlist', repos.length
      ? `writes land in ${repos.join(', ')}, none of them on the auto-draft allowlist `
        + `(${p.repoAllowlist.join(', ')})`
      : 'nothing was written anywhere, so there is no repo to credit this procedure to');
  }

  const score = meanPairwiseScore(cluster.members || []);
  if (p.minScore != null && !(score >= p.minScore)) {
    refuse('score-band', `mean pairwise similarity ${score === null ? 'unmeasurable' : score.toFixed(3)} `
      + `below the configured floor ${p.minScore}`);
  }

  // At least one window that changed something AND proved it. `not-plumbing` accepts a member on
  // `handedOff && intentRuns >= 4` — read some files, post a comment — which is a reasonable bar for
  // a human to look at and not one to spend money on unattended.
  if (!members.some((m) => m.changed && m.verified)) {
    refuse('substance', 'no window both changed something and checked it. Work that only hands off '
      + 'should not be drafted unless a person looks at it first');
  }

  if (p.maxAutoDraftsPerDay != null && createdToday >= p.maxAutoDraftsPerDay) {
    refuse('rate-limit', `${createdToday} auto-draft(s) already created today, cap is ${p.maxAutoDraftsPerDay}`);
  }
  if (p.pauseAtQueueDepth != null && queueDepth >= p.pauseAtQueueDepth) {
    refuse('queue-full', `${queueDepth} draft(s) awaiting review, paused at ${p.pauseAtQueueDepth}. `
      + 'Nobody has cleared the queue, so nothing more is added to it');
  }

  return {
    ok: reasons.length === 0,
    reasons,
    reasonIds: reasons.map((r) => r.id),
    clause: identity.clause,
    identity,
    support,
    daySupport,
    repos,
    // Reported whether or not a floor is applied, so the number is visible without being in charge.
    meanScore: score,
    scoreApplied: p.minScore != null,
    evaluatedAt: new Date().toISOString(),
  };
}
