import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  eligibleForAutoDraft, autoDraftPolicy, writeRepos, meanPairwiseScore,
  AUTO_DRAFT_MIN_SUPPORT, AUTO_DRAFT_MIN_DAYS, DEFAULT_REPO_ALLOWLIST,
} from '../lib/auto-draft-policy.mjs';

/** A member that closes a loop, in an allowlisted product repo, proved with a real runner. */
function member(sessionId, over = {}) {
  return {
    sessionId,
    day: '2026-08-21',
    repoName: 'web-app',
    writeBucket: 'web-app/appmain/frontend',
    writeBuckets: ['web-app/appmain/frontend'],
    verificationSink: ['npx vitest <target>'],
    integrationSurface: ['container'],
    subgoalPath: ['explore', 'patch', 'verify'],
    transitions: { 'explore>patch': 0.5, 'patch>verify': 0.5 },
    writeDirs: ['web-app/appmain/frontend/src/utils'],
    terms: new Set(['schedule', 'validation']),
    tickets: [],
    intents: ['search', 'write', 'test'],
    changed: true,
    verified: true,
    handedOff: false,
    intentRuns: 6,
    taskType: 'bugfix',
    ...over,
  };
}

/** Three sessions, three days — the shape that clears support and days. */
const threeGood = () => [
  member('s-a', { day: '2026-08-21' }),
  member('s-b', { day: '2026-08-22' }),
  member('s-c', { day: '2026-08-23' }),
];

function cluster(members, over = {}) {
  const sessions = new Set(members.map((m) => m.sessionId));
  const days = new Set(members.map((m) => m.day).filter(Boolean));
  return {
    clusterId: 'motif::x#1',
    kind: 'motif',
    bucketKey: 'web-app :: web-app/appmain/frontend :: vitest :: container',
    support: sessions.size,
    daySupport: days.size,
    members,
    ...over,
  };
}

/** The policy with the flag ON, which every test below needs — otherwise `enabled` masks the
 *  reason under test. The flag itself has its own test. */
// The shipped allowlist is empty (nothing is a product repo until someone says so), so the suite
// names the product repo its fixtures use.
const enabled = (over = {}) => ({
  ...autoDraftPolicy({ clustering: { motif: { unattendedAuthoring: true, autoDraft: { repoAllowlist: ['web-app'] } } } }),
  ...over,
});

/** `policy` is pulled OUT of the rest before spreading — spreading it back over the computed
 *  policy replaced the whole object with the override, which silently turned the flag off. */
const run = (c, { policy: over, ...rest } = {}) => eligibleForAutoDraft(c, {
  policy: enabled(over), preAuthorPassed: true, ...rest,
});

// ─── the happy path ──────────────────────────────────────────────────────────

test('three sessions across three days, one identity, an allowlisted repo — eligible', () => {
  const r = run(cluster(threeGood()));
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.clause, 'strong-sink');
  assert.equal(r.support, 3);
  assert.deepEqual(r.repos, ['web-app']);
});

// ─── the flag ────────────────────────────────────────────────────────────────

/**
 * The switch is the whole point. Nothing that follows can turn it on, and the check runs FIRST so
 * that a reader of the reasons sees it before anything else.
 */
test('with unattendedAuthoring off, nothing is eligible however good the cluster is', () => {
  const r = eligibleForAutoDraft(cluster(threeGood()), {
    policy: autoDraftPolicy({ clustering: { motif: { unattendedAuthoring: false } } }),
    preAuthorPassed: true,
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('enabled'));
});

test('the default config has the flag off', () => {
  assert.equal(autoDraftPolicy({}).enabled, false);
  assert.equal(autoDraftPolicy({ clustering: { motif: {} } }).enabled, false);
});

// ─── each reason blocks on its own ───────────────────────────────────────────

/**
 * This layer only ever NARROWS what the pre-author gates allowed. It never substitutes for them,
 * and it must never be possible to reach the model call by satisfying the policy alone.
 */
test('a cluster the hard gates refused is never eligible, whatever else it clears', () => {
  const r = eligibleForAutoDraft(cluster(threeGood()), {
    policy: enabled(), preAuthorPassed: false,
  });
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('hard-gates'));
});

test('two sessions is enough for a human to be offered the button, not for the unattended path', () => {
  const r = run(cluster([member('s-a', { day: '2026-08-21' }), member('s-b', { day: '2026-08-22' })]));
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('support'));
  assert.equal(AUTO_DRAFT_MIN_SUPPORT, 3);
});

/**
 * The shared gate GRADES this — blocking from three sessions up, a warning below — because measured
 * across 62 clusters the unconditional form refused exactly one, and that one was the most
 * transferable thing in the corpus. That trade is right for a human who can read the warning and
 * wrong when nobody is reading it.
 */
test('three sessions in one day is blocked here, though the shared gate only warns', () => {
  const sameDay = threeGood().map((m) => ({ ...m, day: '2026-08-21' }));
  const r = run(cluster(sameDay), { policy: { requireDistinctDays: true } });
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('distinct-days'));
  assert.ok(!run(cluster(sameDay)).reasonIds.includes('distinct-days'), 'off by default');
  assert.equal(AUTO_DRAFT_MIN_DAYS, 2);
});

/**
 * Identity needs a STRICT majority of sessions, so a 4-session cluster where 2 agree is refused.
 * Half is not enough: authoring from it would describe whichever half the sampled windows came
 * from. (Two of three IS a majority and does hold — the bar is `floor(n/2) + 1`, not "nearly all".)
 */
test('no shared procedure identity blocks, and says which sessions failed to agree', () => {
  const elsewhere = (id, day) => member(id, {
    day,
    writeBucket: 'web-app/billing/worker',
    writeBuckets: ['web-app/billing/worker'],
    writeDirs: ['web-app/billing/worker'],
    verificationSink: ['pytest <target>'],
    integrationSurface: [],
  });
  const half = [
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-22' }),
    elsewhere('s-c', '2026-08-23'),
    // A fourth that agrees with neither pair, so no clause reaches three of four.
    member('s-d', {
      day: '2026-08-24',
      writeBucket: 'web-app/core/models',
      writeBuckets: ['web-app/core/models'],
      writeDirs: ['web-app/core/models'],
      verificationSink: ['npm run ms:selftest'],
      integrationSurface: [],
    }),
  ];
  const r = run(cluster(half));
  assert.equal(r.ok, false, JSON.stringify(r.reasons));
  assert.ok(r.reasonIds.includes('identity'));
  assert.match(r.reasons.find((x) => x.id === 'identity').detail, /sessions share one clause/);
});

/**
 * The allowlist is a SECOND lock, independent of `not-harness-selfwork`.
 *
 * That structural gate has already been weakened once by accident — a union over members let one
 * session's pytest run lift it for four that never left `.ai-shared`. If it is ever loosened again,
 * for the human button or otherwise, the unattended path must not follow.
 */
test('harness self-work is refused by the allowlist even if every other check passes', () => {
  const selfWork = threeGood().map((m) => ({
    ...m,
    writeBucket: 'skill-library/.ai-shared/metaskills',
    writeBuckets: ['skill-library/.ai-shared/metaskills'],
    writeDirs: ['skill-library/.ai-shared/metaskills/lib'],
  }));
  const r = run(cluster(selfWork));
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('repo-allowlist'));
  assert.ok(!DEFAULT_REPO_ALLOWLIST.includes('skill-library'));
  assert.deepEqual(DEFAULT_REPO_ALLOWLIST, [], 'no repo is allowlisted until it is configured');
});

test('a cluster that wrote nothing anywhere has no repo to attribute the procedure to', () => {
  const noWrites = threeGood().map((m) => ({
    ...m, writeBucket: 'no-writes', writeBuckets: [], writeDirs: [],
  }));
  const r = run(cluster(noWrites));
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('repo-allowlist'));
});

/**
 * `not-plumbing` accepts a member on `handedOff && intentRuns >= 4` — read some files, post a
 * comment. Reasonable for a human to look at; not something to spend a model call on unattended.
 */
test('handoff-only work is refused: something must have been changed AND proved', () => {
  const handoffOnly = threeGood().map((m) => ({
    ...m, changed: false, verified: false, handedOff: true,
  }));
  const r = run(cluster(handoffOnly));
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('substance'));
});

// ─── the score is support, never the brain ───────────────────────────────────

/**
 * Measured on 26 held-out labelled pairs, the similarity score is 31.6% precise at its own
 * threshold and at chance in the band around it. It is reported here and applied only when someone
 * configures a floor — and no floor is configured by default, because a number that cannot separate
 * should not be asked to.
 */
test('no score floor is configured by default, and the score is reported rather than applied', () => {
  const r = run(cluster(threeGood()));
  assert.equal(r.scoreApplied, false);
  assert.equal(typeof r.meanScore, 'number');
  assert.equal(autoDraftPolicy({}).minScore, null);
});

test('a configured score floor blocks, and names the number it measured', () => {
  // Three windows in the same area but pointed at different files and runners: a real cluster's
  // mean pairwise score, rather than the 1.0 that identical fixtures produce.
  const varied = [
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-22', writeDirs: ['web-app/appmain/frontend/src/components'], terms: new Set(['form']) }),
    member('s-c', { day: '2026-08-23', writeDirs: ['web-app/appmain/frontend/src/views'], terms: new Set(['list']) }),
  ];
  const r = run(cluster(varied), { policy: { minScore: 0.99 } });
  assert.equal(r.ok, false, JSON.stringify(r.reasons));
  assert.ok(r.reasonIds.includes('score-band'));
  assert.equal(r.scoreApplied, true);
  assert.match(r.reasons.find((x) => x.id === 'score-band').detail, /below the configured floor/);
});

// ─── caps ────────────────────────────────────────────────────────────────────

test('there is no cap by default: many drafts today and a long queue do not block', () => {
  const r = run(cluster(threeGood()), { createdToday: 50, queueDepth: 50 });
  assert.ok(!r.reasonIds.includes('rate-limit'), JSON.stringify(r.reasons));
  assert.ok(!r.reasonIds.includes('queue-full'), JSON.stringify(r.reasons));
});

test('a configured daily cap still blocks once it is reached', () => {
  const r = run(cluster(threeGood()), { createdToday: 1, policy: { maxAutoDraftsPerDay: 1 } });
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('rate-limit'));
});

test('a configured queue pause still stops auto-draft from growing the queue', () => {
  const r = run(cluster(threeGood()), { queueDepth: 5, policy: { pauseAtQueueDepth: 5 } });
  assert.equal(r.ok, false);
  assert.ok(r.reasonIds.includes('queue-full'));
});

// ─── reporting ───────────────────────────────────────────────────────────────

/** Every refusal, not the first. A list that stops at one reason reads as "fix this and it fires". */
test('all failing reasons are returned together', () => {
  const bad = [member('s-a', {
    day: '2026-08-21',
    writeBucket: 'skill-library/.ai-shared',
    writeBuckets: ['skill-library/.ai-shared'],
    writeDirs: ['skill-library/.ai-shared/lib'],
    changed: false,
    verified: false,
  })];
  const r = run(cluster(bad), { policy: { requireDistinctDays: true } });
  assert.equal(r.ok, false);
  for (const id of ['support', 'distinct-days', 'identity', 'repo-allowlist', 'substance']) {
    assert.ok(r.reasonIds.includes(id), `expected ${id} in ${r.reasonIds.join(', ')}`);
  }
});

test('writeRepos reads the repo off the write path, not off repoName', () => {
  // `repoName` is basename(cwd) — where the terminal was, not what was worked on. The live
  // gate-passing cluster reads `unknown-repo :: web-app/appmain/frontend` for exactly this reason.
  const members = [member('s-a', { repoName: 'unknown-repo' })];
  assert.deepEqual(writeRepos(members), ['web-app']);
});

test('meanPairwiseScore is null for a single session rather than a misleading zero', () => {
  assert.equal(meanPairwiseScore([member('s-a')]), null);
  assert.equal(typeof meanPairwiseScore(threeGood()), 'number');
});
