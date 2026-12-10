import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectMotifClusters, motifSimilarity, supportOf, MIN_MOTIF_SUPPORT, PREFERRED_MOTIF_SUPPORT, FAMILY_BONUS,
} from '../lib/cluster-motif.mjs';
import { SIMILARITY_THRESHOLD } from '../lib/cluster-intent.mjs';
import { segmentSession } from '../lib/motifs.mjs';

const T0 = Date.parse('2026-08-20T09:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

const bash = (command, ts, stderr = '') => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });
const write = (file_path, ts) => ({ ts, tool_name: 'Write', tool_input: { file_path } });
const edit = (file_path, ts) => ({ ts, tool_name: 'Edit', tool_input: { file_path } });

const PROMPT = 'work through the review comments on the billing PR';

/**
 * One "answer a PR comment" job: look, patch, prove, patch again, re-prove, post back. Offset in
 * minutes.
 *
 * SIX collapsed intent runs, because `MIN_WINDOW_RUNS` is 6 and a shorter window is refused before
 * it can ever be clustered — at the old floor of 3 a "cluster" could be three `sed → Edit → git
 * stash && node --test` stubs, which is three tool calls rather than a recurring procedure. The
 * intents alternate because consecutive steps of one intent COLLAPSE into a single run.
 */
const job = (n, dir, tOff) => [
  bash(`grep -rn thing${n} web-app/`, at(tOff)),
  write(`/home/dev/web-app/${dir}/f${n}.py`, at(tOff + 1)),
  bash('pytest tests/test_views.py', at(tOff + 2)),
  edit(`/home/dev/web-app/${dir}/g${n}.py`, at(tOff + 3)),
  bash('pytest tests/test_views.py', at(tOff + 4)),
  bash('python github_tool.py pr comment 14487', at(tOff + 5)),
];

function session(sessionId, steps, extra = {}) {
  return {
    sessionId, repoName: 'web-app', outcome: 'success', prompt: PROMPT,
    startedAt: steps[0]?.ts || at(0), finalizedAt: at(999), steps, ...extra,
  };
}

/**
 * THE CENTRAL RULE at this grain. Fifty-four windows cut out of one long session is ONE session's
 * worth of evidence; a support number that counted windows would read as overwhelming recurrence
 * for something that happened once, and that number is what decides whether a skill may be authored.
 */
test('support counts distinct sessions, not the windows cut out of one', () => {
  const oneDay = session('sess-one-day', [
    ...job(1, 'billing', 0), ...job(2, 'billing', 45), ...job(3, 'billing', 90),
  ]);
  const r = detectMotifClusters([oneDay]);
  assert.equal(r.motifCount, 3, 'the session really did yield three similar windows');
  assert.equal(r.clusters.length, 1);

  const c = r.clusters[0];
  assert.equal(c.motifCount, 3);
  assert.equal(c.support, 1, 'three windows out of one session is one recurrence');
  assert.deepEqual(c.sessionIds, ['sess-one-day']);
  assert.equal(c.meetsSupport, false, `support 1 is below MIN_MOTIF_SUPPORT (${MIN_MOTIF_SUPPORT})`);
  assert.equal(c.meetsPreferredSupport, false);

  // supportOf is the piece that has to keep the three meanings of "it happened three times" apart.
  assert.deepEqual(supportOf(c.members).support, 1);
  assert.deepEqual(supportOf(c.members).motifCount, 3);
});

/**
 * Distinct DAYS is the other half of the same argument: three sessions in one afternoon is not
 * three independent recurrences. Reported beside support so neither number can be quoted for the
 * other.
 */
test('day support counts calendar days, so two sessions in one afternoon are one day of evidence', () => {
  const r = detectMotifClusters([
    session('sess-morning', job(1, 'billing', 0)),
    session('sess-afternoon', job(2, 'billing', 200)),   // +3h20m — same date
  ]);
  assert.equal(r.motifCount, 2);
  const c = r.clusters[0];
  assert.equal(c.support, 2);
  assert.equal(c.daySupport, 1);
  assert.deepEqual(c.days, ['2026-08-20']);
  assert.equal(c.meetsSupport, true);
  assert.equal(c.meetsPreferredSupport, PREFERRED_MOTIF_SUPPORT <= 2);

  const spread = detectMotifClusters([
    session('sess-day-one', job(1, 'billing', 0)),
    session('sess-day-two', job(2, 'billing', 60 * 26)),  // next day
  ]);
  assert.equal(spread.clusters[0].daySupport, 2, 'the same two sessions a day apart is two days of evidence');
});

/**
 * Every window cut out of one session carries that session's prompt VERBATIM, so scoring the terms
 * facet on a within-session pair hands it a free constant and glues back together exactly the blob
 * the segmentation just took apart. The correction has to make the same-session pair score STRICTLY
 * lower than the identical windows would score across sessions.
 */
test('prompt terms are dropped for a same-session pair, never counted as agreement', () => {
  const seg = segmentSession(session('sess-terms', [
    ...job(1, 'billing', 0), ...job(2, 'orders', 45),
  ]));
  assert.equal(seg.motifs.length, 2);
  const [a, b] = seg.motifs;
  assert.equal(a.sessionId, b.sessionId);
  // Terms are set here rather than taken from segmentation: a window's terms now come from ITS OWN
  // turn in the transcript, and a synthetic fixture has no transcript to recover one from. What is
  // under test is `motifSimilarity`'s same-session rule, not how terms are derived.
  a.terms = new Set(['review', 'ticket-ref', 'billing']);
  b.terms = new Set(['review', 'ticket-ref', 'billing']);
  assert.notDeepEqual(a.writeDirs, b.writeDirs, 'at least one facet must differ or the two scores tie at 1.0');

  const same = motifSimilarity(a, b);
  // The ONLY difference is the sessionId; the terms Sets are the same object either way.
  const across = motifSimilarity({ ...a, sessionId: 'sess-x' }, { ...b, sessionId: 'sess-y' });
  assert.ok(same < across,
    `same-session pair scored ${same.toFixed(3)}, cross-session ${across.toFixed(3)} — the free terms boost is back`);
});

/**
 * THE TICKET KEY IS A PARAMETER, NOT THE PROCEDURE.
 *
 * Measured on the live corpus: one "review a ticket" procedure fragmented into ten-plus support-1
 * motif clusters, because the ticket key is the most distinctive token a prompt carries and no two
 * reviews share one. `promptTerms` now runs the prompt through `normalizeIdentifiers()` first, so
 * `PROJ-10001` and `PROJ-10002` both reduce to `ticket-ref` — the same argument the verification sink
 * already makes for the test FILE and the container NAME, applied to the thing a human types.
 *
 * The fixture is deliberately a pair that has nothing else to link it: different write buckets,
 * different runners, no shared external system. Its only agreement is the shape of the work and the
 * words in the prompt, which is exactly the case the un-normalised tokenizer lost.
 */
test('two ticket reviews differing only in their ticket key clear the threshold that raw keys kept them under', () => {
  const review = (sessionId, ticket, area, file, runner, grepFor) => session(sessionId, [
    bash(`grep -rn ${grepFor} ${area}/`, at(0)),
    write(`/home/dev/dev-tools/${area}/${file}`, at(1)),
    bash(runner, at(2)),
    edit(`/home/dev/dev-tools/${area}/${file}`, at(3)),
    bash(`grep -rn ${grepFor} ${area}/`, at(4)),
    bash(runner, at(5)),
  ], { repoName: 'dev-tools', prompt: `lets review ${ticket}` });

  const a = segmentSession(review('sess-review-a', 'PROJ-10001', '.ai-shared/metaskills/lib', 'motifs.mjs', 'node --test tests/motifs.test.mjs', 'motif')).motifs[0];
  const b = segmentSession(review('sess-review-b', 'PROJ-10002', 'gocode/cmd/pilot', 'runner.go', 'go test ./cmd/pilot/...', 'playbook')).motifs[0];

  assert.deepEqual([...a.terms].sort(), ['review', 'ticket-ref'],
    'the ticket key must be normalized away at capture, not compared and then discounted');
  assert.deepEqual([...a.terms].sort(), [...b.terms].sort());
  // Nothing else links this pair — if any of these tie, the terms facet is not what is being measured.
  assert.equal(a.writeBucket === b.writeBucket, false);
  assert.deepEqual(a.verificationSink.filter((s) => b.verificationSink.includes(s)), []);
  assert.deepEqual(a.integrationSurface, []);
  assert.deepEqual(b.integrationSurface, []);

  const score = motifSimilarity(a, b);
  // The same pair as the OLD tokenizer produced it: the ticket key survives as its own token, so the
  // two prompts share `review` and disagree on everything else.
  const beforeNormalization = motifSimilarity(
    { ...a, terms: new Set(['review', 'proj-10001']) },
    { ...b, terms: new Set(['review', 'proj-10002']) },
  );
  assert.ok(score > beforeNormalization,
    `normalized ${score.toFixed(3)} must beat un-normalised ${beforeNormalization.toFixed(3)}`);
  assert.ok(beforeNormalization < SIMILARITY_THRESHOLD,
    `un-normalised ${beforeNormalization.toFixed(3)} has to actually fall short, or this test pins nothing`);
  assert.ok(score >= SIMILARITY_THRESHOLD,
    `normalized ${score.toFixed(3)} is still below the threshold — the fragmentation is not fixed`);

  // And end to end: one cluster of two sessions, where the raw keys gave two clusters of one.
  const r = detectMotifClusters([
    review('sess-review-a', 'PROJ-10001', '.ai-shared/metaskills/lib', 'motifs.mjs', 'node --test tests/motifs.test.mjs', 'motif'),
    review('sess-review-b', 'PROJ-10002', 'gocode/cmd/pilot', 'runner.go', 'go test ./cmd/pilot/...', 'playbook'),
  ]);
  assert.equal(r.motifCount, 2);
  assert.equal(r.clusters.length, 1, 'one procedure run twice is one cluster, not two support-1 singletons');
  assert.equal(r.clusters[0].support, 2);
});

/**
 * Tier-3 eval runs are captured exactly like a developer's session, and `repoName` is only
 * basename(cwd), so they arrive as `web-app-noskill-1`. Measured once: 43 of 71 captured sessions
 * were eval worktrees. They must be excluded from detection AND counted — a corpus that silently
 * shrank is indistinguishable from a capture that stopped working.
 */
test('eval-worktree sessions are excluded from detection and counted, never silently dropped', () => {
  const real = session('sess-real', job(1, 'billing', 0));
  const r = detectMotifClusters([
    real,
    session('sess-noskill', job(2, 'billing', 45), { repoName: 'web-app-noskill-1' }),
    session('sess-skill', job(3, 'billing', 90), { repoName: 'web-app-skill-3' }),
    session('sess-stamped', job(4, 'billing', 135), { synthetic: 'eval-run' }),
  ]);
  assert.equal(r.excludedEvalRuns, 3);
  assert.equal(r.consideredSessions, 1);
  assert.equal(r.motifCount, 1);
  assert.deepEqual(r.clusters.flatMap((c) => c.sessionIds), ['sess-real'],
    'a benchmark worktree must never become evidence for growing the library it measures');
  assert.match(r.turnBoundaryCoverage, /0\/1 sessions carry user-turn boundaries/);
});

/**
 * The threshold at this grain is INHERITED from a session-level separation on seven hand-labelled
 * pairs; nothing has shown it transfers to windows. The result has to say so itself, so no caller
 * can read a formed cluster as a validated one.
 */
test('the result states its own standing as advisory and unvalidated at this grain', () => {
  const r = detectMotifClusters([session('sess-a', job(1, 'billing', 0))]);
  assert.match(r.calibrationNote, /not been validated/i);
  assert.match(r.calibrationNote, /advisory/i);
  assert.equal(r.minSupport, MIN_MOTIF_SUPPORT);
  assert.equal(r.preferredSupport, PREFERRED_MOTIF_SUPPORT);
  assert.deepEqual(r.refusedMotifs, [], 'refusals are reported as a list, not as a missing count');
});

/**
 * Write directories are compared as three-segment BUCKETS, not leaf paths.
 *
 * Two runs of the same procedure land on different features — `web-app/tests/worker-version-match` and
 * `web-app/tests/api` — and with exact directories those score zero against each other. The bucket
 * is the unit that generalizes; the leaf is the parameter. Pinned as a delta so it cannot be
 * satisfied by the pair merely being similar for other reasons.
 */
test('two windows under one bucket but different leaves score above the same pair keyed on leaves', () => {
  // Four segments deep, so the bucket (three) genuinely differs from the leaf. A three-segment
  // path is its own bucket and would make the assertion vacuous.
  const a = segmentSession(session('bucket-a', job(1, 'appmain/frontend/src/worker-version-match', 0))).motifs[0];
  const b = segmentSession(session('bucket-b', job(2, 'appmain/frontend/src/api', 0))).motifs[0];
  assert.ok(a && b, 'both windows survive the floor');
  assert.notDeepEqual(a.writeDirs, b.writeDirs, 'the leaf directories genuinely differ');
  assert.deepEqual(a.writeBuckets, b.writeBuckets, 'but they share a three-segment bucket');

  const withBuckets = motifSimilarity(a, b);
  const leafOnly = motifSimilarity({ ...a, writeBuckets: undefined }, { ...b, writeBuckets: undefined });
  assert.ok(withBuckets > leafOnly,
    `buckets must beat leaves (${withBuckets.toFixed(3)} vs ${leafOnly.toFixed(3)})`);
});

/**
 * The family prior. Reviewing two different PRs writes to different files and runs different checks;
 * what those runs share is the work TYPE and the external system they talked to. Stated as a fixed,
 * declared bonus applied BEFORE any motif pair was labelled — unlike the integration-surface facet
 * at session grain, which was added after watching the metric fail on a labelled pair and is
 * therefore not independent evidence for its own threshold.
 */
test('a shared work type AND a shared integration surface add the family bonus, and neither alone does', () => {
  // Deliberately DIFFERENT write areas. Two identical windows already score 1.0, where the bonus is
  // clamped away and the test would prove nothing — which is exactly the case the bonus exists for
  // anyway: two runs of one procedure that landed in different parts of the tree.
  const a = segmentSession(session('fam-a', job(1, 'billing', 0))).motifs[0];
  const b = segmentSession(session('fam-b', job(2, 'appmain/frontend/src', 0))).motifs[0];
  const base = motifSimilarity(
    { ...a, taskType: 'review', integrationSurface: ['github'] },
    { ...b, taskType: 'bugfix', integrationSurface: ['github'] },
  );
  const surfaceOnly = motifSimilarity(
    { ...a, taskType: 'review', integrationSurface: ['github'] },
    { ...b, taskType: 'review', integrationSurface: ['jira'] },
  );
  const both = motifSimilarity(
    { ...a, taskType: 'review', integrationSurface: ['github'] },
    { ...b, taskType: 'review', integrationSurface: ['github'] },
  );
  assert.ok(both > base, 'a shared work type with a shared surface lifts the score');
  assert.ok(both > surfaceOnly, 'a shared work type alone does not');
  assert.equal(Number((both - base).toFixed(4)), FAMILY_BONUS, 'and the lift is exactly the declared bonus');
  const unknown = motifSimilarity(
    { ...a, taskType: 'unknown', integrationSurface: ['github'] },
    { ...b, taskType: 'unknown', integrationSurface: ['github'] },
  );
  assert.ok(unknown < both, "'unknown' is not a work type two motifs can share");
});
