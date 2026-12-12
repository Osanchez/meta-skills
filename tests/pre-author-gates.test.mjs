import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  preAuthorGates, preAuthorPolicy, preAuthorExemption, requirePreAuthorClearance,
  PreAuthorGateError, overrideRecord, proxyDescription, sessionClusterView,
  MIN_SUPPORT, MIN_DISTINCT_DAYS, REQUIRE_DISTINCT_DAYS, MIN_PROMPT_COHESION, MIN_PROMPT_OVERLAP, HARD_BLOCK_DAYS_AT_SUPPORT,
} from '../lib/pre-author-gates.mjs';
import { DEFAULTS as REJECTION_DEFAULTS } from '../lib/rejections.mjs';
import { profileSession } from '../lib/cluster-intent.mjs';

/**
 * Every test injects `findOverlaps`. The real one reads the installed skill corpus off disk, so a
 * test that let it run would pass or fail depending on which skills the developer happens to have
 * — and would make the novelty check the only gate whose verdict is not reproducible.
 */
const passingOverlaps = () => ({ nearest: { skill: 'x', overlap: 0.1 }, matches: [], isDuplicate: false, comparedAgainst: 5 });
const duplicateOverlaps = () => ({ nearest: { skill: 'report-view', overlap: 0.82 }, matches: [], isDuplicate: true, comparedAgainst: 5 });
const emptyCorpusOverlaps = () => ({ nearest: null, matches: [], isDuplicate: false, comparedAgainst: 0 });

/**
 * A window pool for the null-percentile blob strategy — production callers (scheduler,
 * autodraft-dryrun) build one from every cluster's members, so the tests provide the same thing.
 * Ten windows of mostly-disjoint vocabulary: a fixture cluster whose members genuinely share terms
 * clears the null easily, and one whose members share nothing lands at its floor.
 */
const testWindowPool = [
  ['pool-1', ['review', 'ticket-ref', 'spec']], ['pool-2', ['fix', 'validation', 'utc']],
  ['pool-3', ['worker', 'register', 'heartbeat']], ['pool-4', ['okta', 'users', 'mapping']],
  ['pool-5', ['frontend', 'vitest', 'schedule']], ['pool-6', ['pipeline', 'coverage', 'yarn']],
  ['pool-7', ['docs', 'steering', 'catalog']], ['pool-8', ['summary', 'window', 'prompt']],
  ['pool-9', ['gitleaks', 'secret', 'allowlist']], ['pool-10', ['pilot', 'playbook', 'diagnostics']],
].map(([sessionId, words]) => ({ sessionId, terms: new Set(words), tickets: [] }));

const gates = (cluster, opts = {}) => preAuthorGates(cluster, 'ms-test-skill', {
  findOverlaps: passingOverlaps, windowPool: testWindowPool, ...opts,
});
const checkFor = (result, id) => result.checks.find((c) => c.id === id);
const ids = (result) => result.checks.map((c) => c.id);

/** A member that closes a loop: it changed something and proved it. */
function member(sessionId, over = {}) {
  return {
    sessionId,
    day: '2026-08-21',
    terms: new Set(['billing', 'worker', 'payload']),
    tickets: [],
    changed: true,
    verified: true,
    delivered: false,
    handedOff: false,
    recovered: false,
    intentRuns: 6,
    subgoalPath: ['explore', 'patch', 'verify'],
    eligible: true,
    ineligibleReasons: [],
    ...over,
  };
}

function cluster(members, over = {}) {
  return {
    clusterId: 'procedure::a',
    repoName: 'web-app',
    writeBucket: 'web-app/tests',
    procedure: 'explore → patch → verify',
    verificationSink: ['pytest'],
    integrationSurface: ['github'],
    members,
    ...over,
  };
}

const twoDayPair = () => [member('s-a', { day: '2026-08-21' }), member('s-b', { day: '2026-08-22' })];

// ─── support ────────────────────────────────────────────────────────────────

test('a single session blocks on support — one occurrence is an anecdote, not a recurrence', () => {
  const r = gates(cluster([member('s-a')]));
  assert.equal(r.pass, false);
  assert.deepEqual(r.blocking.map((c) => c.id), ['support']);
  assert.equal(r.support, 1);
  assert.match(checkFor(r, 'support').detail, /needs 2/);
});

/**
 * Support counts DISTINCT SESSIONS, never members. Motif clustering cuts one session into many
 * windows; if each window counted, a cluster of 54 slices of one afternoon would clear every
 * support threshold this pipeline has.
 */
test('several members from the same session are one piece of evidence, not several', () => {
  const r = gates(cluster([
    { ...member('s-a'), day: '2026-08-21' },
    { ...member('s-a'), day: '2026-08-22' },
    { ...member('s-a'), day: '2026-08-23' },
  ]));
  assert.equal(r.support, 1, 'three windows of one session is support 1');
  assert.ok(r.blocking.some((c) => c.id === 'support'));
});

test('two distinct sessions clear support and the whole gate set passes', () => {
  const r = gates(cluster(twoDayPair()));
  assert.equal(checkFor(r, 'support').pass, true);
  assert.equal(r.pass, true, `blocked by ${r.blocking.map((c) => c.id).join(', ')}`);
  assert.equal(MIN_SUPPORT, 2, 'the fixture is built against this threshold');
});

// ─── distinct days ──────────────────────────────────────────────────────────

/**
 * The day rule is now graded: blocking from HARD_BLOCK_DAYS_AT_SUPPORT sessions upward, a warning
 * below it. Measured across 62 live clusters it refused exactly ONE — the PR-review cluster, the
 * most transferable thing in the corpus — while `support` refused 44 and `not-plumbing` 18. It was
 * not carrying the precision; it was costing the one good candidate. Several sessions crammed into
 * one day is still the strongest blob signal there is, so it stays blocking there.
 */
test('three sessions in one afternoon block on distinct-days even though support passes', () => {
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-21' }),
    member('s-c', { day: '2026-08-21' }),
  ]), { requireDistinctDays: true });
  assert.equal(r.support, 3);
  assert.equal(r.daySupport, 1);
  assert.equal(checkFor(r, 'support').pass, true, 'support is not the thing that failed');
  assert.deepEqual(r.blocking.map((c) => c.id), ['distinct-days']);
  assert.equal(MIN_DISTINCT_DAYS, 2, 'the fixture is built against this threshold');
  assert.equal(HARD_BLOCK_DAYS_AT_SUPPORT, 3, 'and against the support at which the day rule blocks');
});

test('with the default config a same-day cluster passes the distinct-days gate', () => {
  const same = cluster([
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-21' }),
    member('s-c', { day: '2026-08-21' }),
  ]);
  const r = gates(same);
  assert.equal(r.daySupport, 1);
  assert.ok(!ids(r).includes('distinct-days'), 'the check is not run when the setting is off');
  assert.ok(!r.blocking.some((c) => c.id === 'distinct-days'));
  assert.ok(!r.warnings.some((c) => c.id === 'distinct-days'));
  assert.equal(preAuthorPolicy(null).requireDistinctDays, false);
  assert.equal(REQUIRE_DISTINCT_DAYS, false);
  assert.equal(gates(same, { requireDistinctDays: true }).blocking.some((c) => c.id === 'distinct-days'), true);
});

test('TWO sessions in one afternoon warn rather than block — the rule that was costing the PR review', () => {
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-21' }),
  ]), { requireDistinctDays: true });
  assert.equal(r.daySupport, 1);
  assert.equal(checkFor(r, 'distinct-days').severity, 'warn');
  assert.ok(!r.blocking.some((c) => c.id === 'distinct-days'), 'a two-session pair is not blocked on days');
  assert.ok(r.warnings.some((c) => c.id === 'distinct-days'), 'but it is recorded, not waved through silently');
  assert.equal(r.pass, true);
});

/**
 * The harness working on itself. Seven of the nine clusters that passed every other gate on the
 * live corpus were "edit something under .ai-shared/ or scripts/ai, run this repo's own selftest,
 * commit" — real changes, really proven, and completely untransferable.
 */
test('a cluster that only writes into this repo\'s tooling and only runs its own selftest is refused', () => {
  const harness = (id, day) => member(id, {
    day, writeBuckets: ['skill-library/.ai-shared/metaskills'], writeBucket: 'skill-library/.ai-shared/metaskills',
  });
  const r = gates(cluster([harness('s-a', '2026-08-21'), harness('s-b', '2026-08-22')], {
    verificationSink: ['npm run ms:selftest', 'node <script>'],
    integrationSurface: [],
  }));
  assert.equal(r.pass, false);
  assert.ok(r.blocking.some((c) => c.id === 'not-harness-selfwork'));
  assert.match(checkFor(r, 'not-harness-selfwork').detail, /harness working on itself/);
});

test('reaching an external system lifts the harness rule, even with edits in the same tree', () => {
  const harness = (id, day) => member(id, {
    day,
    writeBuckets: ['skill-library/.ai-shared/metaskills'],
    writeBucket: 'skill-library/.ai-shared/metaskills',
    verificationSink: ['npm run ms:selftest'],
    integrationSurface: ['github'],
  });
  const r = gates(cluster([harness('s-a', '2026-08-21'), harness('s-b', '2026-08-22')], {
    verificationSink: ['npm run ms:selftest'],
    integrationSurface: ['github'],
  }));
  assert.equal(checkFor(r, 'not-harness-selfwork').pass, true, 'the escape hatch is the external surface');
});

test("a product repo's own runner also lifts it — the edits are incidental, the proof is not", () => {
  const harness = (id, day) => member(id, {
    day,
    writeBuckets: ['skill-library/bench'],
    writeBucket: 'skill-library/bench',
    verificationSink: ['pytest <target>'],
  });
  const r = gates(cluster([harness('s-a', '2026-08-21'), harness('s-b', '2026-08-22')], {
    verificationSink: ['pytest <target>'],
    integrationSurface: [],
  }));
  assert.equal(checkFor(r, 'not-harness-selfwork').pass, true);
});

/**
 * The escape hatch is measured PER SESSION, and this is the case that forced it.
 *
 * `cluster.verificationSink` is the UNION over every member, so a single session that ran pytest
 * once lifted the ban for four others that were pure `.ai-shared` edits proved with `ms:selftest`.
 * It stayed invisible only because `podman exec <c> python3.11 -m pytest` produced an empty sink —
 * pytest appeared in 1 of 121 live windows. Repairing that verb detection took it to 23 and
 * immediately admitted two harness clusters this gate exists to refuse.
 */
test('ONE session running a product runner does not lift the rule for four that did not', () => {
  const selfWork = (id, day, over = {}) => member(id, {
    day,
    writeBuckets: ['skill-library/.ai-shared/metaskills'],
    writeBucket: 'skill-library/.ai-shared/metaskills',
    verificationSink: ['npm run ms:selftest'],
    ...over,
  });
  const members = [
    selfWork('s-a', '2026-08-21'),
    selfWork('s-b', '2026-08-22'),
    selfWork('s-c', '2026-08-23'),
    selfWork('s-d', '2026-08-24'),
    // The one that reached a product runner. Its sink is real, and it is one session in five.
    selfWork('s-e', '2026-08-25', { verificationSink: ['pytest <target>'] }),
  ];
  const r = gates(cluster(members, {
    // Exactly what detectMotifClusters builds: the union across members.
    verificationSink: ['npm run ms:selftest', 'pytest <target>'],
    integrationSurface: [],
  }));
  assert.equal(checkFor(r, 'not-harness-selfwork').pass, false,
    'a union that lets one member speak for four is the error independentMembers exists to prevent');
});

/**
 * A one-session cluster trivially has one day. Reporting that as a SECOND independent failure
 * doubles the noise in a refusal and invites a reader to think two different things went wrong.
 */
test('distinct-days is not reported at all when support already failed', () => {
  const r = gates(cluster([member('s-a')]));
  assert.ok(!ids(r).includes('distinct-days'), `checks were ${ids(r).join(', ')}`);
});

// ─── eligibility ────────────────────────────────────────────────────────────

test('an ineligible member blocks, and the refusal repeats that member\'s own reasons', () => {
  const reasons = ['only inspect intents (search, read, git status/diff/log) — a state look, not work'];
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21' }),
    member('s-b', { day: '2026-08-22', eligible: false, ineligibleReasons: reasons }),
  ]));
  assert.equal(r.pass, false);
  assert.ok(r.blocking.some((c) => c.id === 'eligibility'));
  assert.match(checkFor(r, 'eligibility').detail, /only inspect intents/,
    'the refusal has to carry the reason, not just the count');
});

// ─── not-plumbing ───────────────────────────────────────────────────────────

test('sessions that only looked around and handed over block on not-plumbing', () => {
  const looked = (id, day) => member(id, {
    day, changed: false, verified: false, handedOff: false, recovered: false,
    subgoalPath: ['explore', 'deliver'],
  });
  const r = gates(cluster([looked('s-a', '2026-08-21'), looked('s-b', '2026-08-22')]));
  assert.equal(r.pass, false);
  assert.ok(r.blocking.some((c) => c.id === 'not-plumbing'));
  assert.match(checkFor(r, 'not-plumbing').detail, /0\/2/);
});

test('members that changed something and proved it clear not-plumbing', () => {
  const r = gates(cluster(twoDayPair()));
  const check = checkFor(r, 'not-plumbing');
  assert.equal(check.pass, true);
  assert.match(check.detail, /2\/2 members close a loop/);
  assert.match(check.detail, /patch, verify/, 'the subgoals beyond explore/deliver are named');
});

// ─── not-a-blob ─────────────────────────────────────────────────────────────

test('sessions that asked for unrelated things and share no ticket block as a blob', () => {
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21', terms: new Set(['ldap', 'bind', 'referral']) }),
    member('s-b', { day: '2026-08-22', terms: new Set(['react', 'dashboard', 'chart']) }),
  ]));
  assert.ok(r.blocking.some((c) => c.id === 'not-a-blob'));
  // The verdict names its strategy, and the refusal reads as substance — not as a bar constant that
  // may not even be in force under the configured strategy.
  assert.match(checkFor(r, 'not-a-blob').detail, /^\[containment\]/);
  assert.match(checkFor(r, 'not-a-blob').detail, /asked for different things/);
});

/**
 * The escape hatch that keeps the blob guard from refusing real work: two sessions on the same
 * ticket are direct evidence they are the same job, whatever words the human happened to type.
 */
test('a shared ticket key rescues a cluster whose prompts have nothing in common', () => {
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21', terms: new Set(['ldap', 'bind', 'referral']), tickets: ['PROJ-777'] }),
    member('s-b', { day: '2026-08-22', terms: new Set(['react', 'dashboard', 'chart']), tickets: ['PROJ-777', 'PROJ-108'] }),
  ]));
  assert.equal(checkFor(r, 'not-a-blob').pass, true);
  assert.match(checkFor(r, 'not-a-blob').detail, /shared ticket PROJ-777/);
  assert.ok(!checkFor(r, 'not-a-blob').detail.includes('PROJ-108'), 'only the INTERSECTION is shared');
});

/** An unmeasurable cohesion must not be rendered as a measured one. `0.000` and "no prompts were
 *  captured" are the same number and completely different facts. */
/** UNMEASURABLE is a WARNING at the gate, not a block — per the cohesion research: no measure
 *  separates the classes, so refusing work on absent evidence guarantees refusing real work. It is
 *  still never a PASS. */
test('no prompts on any member reports cohesion UNMEASURED, never a passing score', () => {
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21', terms: new Set() }),
    member('s-b', { day: '2026-08-22', terms: new Set() }),
  ]));
  const detail = checkFor(r, 'not-a-blob').detail;
  assert.equal(r.promptCohesion, null, 'null, not 0');
  assert.match(detail, /UNMEASURED/);
  assert.ok(!/0\.000/.test(detail), `an unmeasured cohesion must not render as a number: ${detail}`);
});

// ─── novelty ────────────────────────────────────────────────────────────────

test('a cluster the library already covers blocks on novelty', () => {
  const r = gates(cluster(twoDayPair()), { findOverlaps: duplicateOverlaps });
  assert.equal(r.pass, false);
  assert.deepEqual(r.blocking.map((c) => c.id), ['novelty']);
  assert.match(checkFor(r, 'novelty').detail, /already covered by "report-view"/);
});

test('an empty corpus reads as "no corpus", never as "not a duplicate"', () => {
  const r = gates(cluster(twoDayPair()), { findOverlaps: emptyCorpusOverlaps });
  const check = checkFor(r, 'novelty');
  assert.equal(check.severity, 'warn', 'nothing to compare against cannot be a blocking verdict');
  assert.match(check.detail, /nothing to compare against/);
  assert.match(check.detail, /UNMEASURED/);
  assert.match(check.detail, /never as "not a duplicate"/i,
    'the detail must not let an unrun comparison read as an established novelty');
  assert.equal(r.pass, true);
  assert.ok(!r.blocking.some((c) => c.id === 'novelty'), 'an unrun comparison cannot block either');
  // It must still SURFACE. `warnings` is built from failed warn-severity checks, so recording an
  // unmeasured comparison as `pass: true` hid it from every reader that renders warnings — "not
  // measured" displayed as nothing at all is "not measured" displayed as "measured and fine".
  assert.equal(check.pass, false, 'unmeasured is not a pass');
  assert.ok(r.warnings.some((c) => c.id === 'novelty'), 'and it reaches the warnings a reader sees');
});

test('an overlap check that throws is recorded as UNMEASURED, not as a pass', () => {
  const r = gates(cluster(twoDayPair()), {
    findOverlaps: () => { throw new Error('skills dir unreadable'); },
  });
  const check = checkFor(r, 'novelty');
  assert.equal(check.pass, false);
  assert.equal(check.severity, 'warn');
  assert.match(check.detail, /skills dir unreadable/);
  assert.match(check.detail, /UNMEASURED, not passed/);
  assert.ok(r.warnings.some((c) => c.id === 'novelty'), 'a failed measurement has to surface somewhere');
  assert.equal(r.pass, true, 'a broken instrument does not block — it is reported');
});

// ─── proxy description ──────────────────────────────────────────────────────

/**
 * The novelty check runs before any prose exists, so it compares a description synthesised from the
 * cluster's facets. That approximation is the thing this pipeline's own rules say must stay
 * labelled, because an unlabelled proxy is indistinguishable from a measurement.
 */
test('the description novelty is checked against is labelled a proxy on the result', () => {
  const members = twoDayPair();
  const r = gates(cluster(members));
  assert.equal(r.proxyDescriptionIsProxy, true);
  assert.equal(r.proxyDescription, proxyDescription(cluster(members), members));
  assert.match(r.proxyDescription, /web-app/);
  assert.match(r.proxyDescription, /writes under web-app\/tests/);
  assert.match(r.proxyDescription, /pytest/);
  assert.match(r.proxyDescription, /billing/, 'the prompt terms are part of what is compared');
});

test('a no-writes cluster does not claim a write directory in its proxy description', () => {
  const members = twoDayPair();
  const text = proxyDescription(cluster(members, { writeBucket: 'no-writes' }), members);
  assert.ok(!/writes under/.test(text), text);
});

// ─── preferred support ──────────────────────────────────────────────────────

test('preferred-support is advisory: it warns and never blocks', () => {
  const r = gates(cluster(twoDayPair(), { preferredSupport: 4 }));
  assert.equal(r.pass, true, 'a judgement call must not stop authoring');
  assert.equal(r.blocking.length, 0);
  assert.ok(r.warnings.some((c) => c.id === 'preferred-support'));
  assert.equal(checkFor(r, 'preferred-support').severity, 'warn');
});

test('preferred-support is silent once support reaches it', () => {
  const r = gates(cluster(twoDayPair(), { preferredSupport: 2 }));
  assert.ok(!ids(r).includes('preferred-support'));
});

// ─── policy ─────────────────────────────────────────────────────────────────

test('preAuthorPolicy reads the thresholds from config and falls back per-field', () => {
  assert.deepEqual(preAuthorPolicy(null), {
    minSupport: MIN_SUPPORT,
    requireDistinctDays: false,
    minDistinctDays: MIN_DISTINCT_DAYS,
    minPromptCohesion: MIN_PROMPT_COHESION,
    minPromptOverlap: MIN_PROMPT_OVERLAP,
    hardBlockDaysAtSupport: HARD_BLOCK_DAYS_AT_SUPPORT,
    refuseHarnessSelfWork: true,
    blobStrategy: undefined,
    // What a rejected draft does to later drafts — report-only by default (lib/rejections.mjs).
    rejectionMemory: REJECTION_DEFAULTS,
    deadEnd: { enabled: true, maxFailedShare: 0.5 },
    reviseInPlace: true,
    reviseMinOverlap: 0.6,
  });
  const p = preAuthorPolicy({ clustering: { preAuthor: { minSupport: 5 } } });
  assert.equal(p.minSupport, 5);
  assert.equal(p.minDistinctDays, MIN_DISTINCT_DAYS, 'an unset field keeps the default, not undefined');
});

test('a raised minSupport from policy actually changes the verdict', () => {
  const c = cluster(twoDayPair());
  assert.equal(gates(c).pass, true);
  assert.equal(gates(c, { minSupport: 3 }).pass, false, 'the threshold is read, not hardcoded at call time');
});

// ─── override ───────────────────────────────────────────────────────────────

test('overrideRecord refuses an empty, missing or one-word reason — there is no force flag', () => {
  const blocked = gates(cluster([member('s-a')]));
  assert.throws(() => overrideRecord(blocked, ''), /written reason/);
  assert.throws(() => overrideRecord(blocked, undefined), /written reason/);
  assert.throws(() => overrideRecord(blocked, '   '), /written reason/);
  assert.throws(() => overrideRecord(blocked, 'looks fine'), /at least 12 characters/,
    '10 characters is not an argument someone can disagree with');
});

test('overrideRecord names who overrode what, so the refusal stays in the record', () => {
  const blocked = gates(cluster([member('s-a')]));
  const rec = overrideRecord(blocked, '  one session but it is the documented worker registration flow  ', 'sam');
  assert.equal(rec.overridden, true);
  assert.equal(rec.by, 'sam');
  assert.equal(rec.reason, 'one session but it is the documented worker registration flow', 'trimmed');
  assert.deepEqual(rec.blockedBy, ['support'], 'the record says which gate was overridden');
  assert.ok(!Number.isNaN(Date.parse(rec.at)));
});

// ─── clearance ──────────────────────────────────────────────────────────────

/**
 * The gate is enforced at the paid call, not only at the paths that create candidates. A candidate
 * that arrived through a path which never ran the gates must be refused: refusing is free, and
 * authoring an unchecked cluster is the exact cost this whole layer exists to avoid.
 */
test('a candidate with no pre-author result is refused rather than authored', () => {
  assert.throws(
    () => requirePreAuthorClearance({ id: 'cand-1', clusterKind: 'authoring', preAuthor: null }),
    (err) => err instanceof PreAuthorGateError && /skips the gates/.test(err.message),
  );
});

test('a hand-written brief is exempt — there is no cluster to measure', () => {
  const candidate = { id: 'cand-2', brief: 'write a skill for registering agent clusters' };
  assert.equal(preAuthorExemption(candidate), 'brief');
  assert.deepEqual(requirePreAuthorClearance(candidate), { cleared: true, exempt: 'brief' });
});

test('a heal cluster is exempt — the skill already exists, novelty is the wrong question', () => {
  const candidate = { id: 'cand-3', clusterKind: 'heal' };
  assert.equal(preAuthorExemption(candidate), 'heal');
  assert.deepEqual(requirePreAuthorClearance(candidate), { cleared: true, exempt: 'heal' });
});

test('a passing gate result clears authoring', () => {
  const pre = gates(cluster(twoDayPair()));
  assert.deepEqual(requirePreAuthorClearance({ id: 'cand-4', clusterKind: 'authoring', preAuthor: pre }),
    { cleared: true, exempt: null });
});

test('a blocked candidate throws, and the message carries every blocking check', () => {
  const pre = gates(cluster([member('s-a')]));
  assert.throws(
    () => requirePreAuthorClearance({ id: 'cand-5', clusterKind: 'authoring', preAuthor: pre }),
    (err) => err instanceof PreAuthorGateError
      && /pre-author gates blocked cand-5/.test(err.message)
      && /support —/.test(err.message)
      && err.result === pre,
  );
});

test('a written override clears a blocked candidate; a bare truthy override does not', () => {
  const pre = gates(cluster([member('s-a')]));
  const candidate = { id: 'cand-6', clusterKind: 'authoring', preAuthor: pre };
  assert.deepEqual(
    requirePreAuthorClearance({ ...candidate, preAuthorOverride: { reason: 'documented one-off procedure, authored deliberately' } }),
    { cleared: true, exempt: null, overridden: true },
  );
  assert.throws(
    () => requirePreAuthorClearance({ ...candidate, preAuthorOverride: { force: true } }),
    PreAuthorGateError,
    'a boolean force must not be a way past the gate',
  );
});

// ─── session-grain adapter ──────────────────────────────────────────────────

const ts = '2026-08-21T09:00:00.000Z';
const bash = (command, stderr = '') => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });
const write = (file_path) => ({ ts, tool_name: 'Write', tool_input: { file_path } });

const prReview = (sessionId, startedAt, file, prompt) => ({
  sessionId,
  repoName: 'web-app',
  outcome: 'success',
  startedAt,
  finalizedAt: startedAt,
  prompt,
  steps: [
    bash('python github_tool.py pr view 14487'),
    bash('grep -rn schedule web-app/'),
    write(file),
    bash('pytest tests/'),
    bash('python jira_tool.py issue PROJ-777'),
  ],
});

test('sessionClusterView adapts a shape-key group into the member shape the gates read', () => {
  const sessions = [
    prReview('s-a', '2026-08-21T09:00:00.000Z', '/home/dev/web-app/tests/a_test.py', 'review the PR on PROJ-777'),
    prReview('s-b', '2026-08-22T14:00:00.000Z', '/home/dev/web-app/tests/b_test.py', 'review the follow-up PR on PROJ-777'),
    prReview('s-z', '2026-08-23T14:00:00.000Z', '/home/dev/web-app/tests/z_test.py', 'unrelated'),
  ];
  const view = sessionClusterView({ clusterId: 'shape::1', sessionIds: ['s-a', 's-b'] }, sessions);

  assert.equal(view.grain, 'session',
    'the record has to say which question was answered — session grain is coarser than motif grain');
  assert.equal(view.support, 2);
  assert.equal(view.daySupport, 2);
  assert.equal(view.members.length, 2, 'a session id not in the group is not pulled in');
  assert.deepEqual(view.members.map((m) => m.day), ['2026-08-21', '2026-08-22']);
  assert.deepEqual(view.members.map((m) => m.tickets), [['PROJ-777'], ['PROJ-777']]);
  assert.equal(view.repoName, 'web-app');
  assert.equal(view.writeBucket, 'web-app/tests');
  assert.deepEqual(view.verificationSink, ['pytest']);
  assert.ok(view.members.every((m) => m.terms instanceof Set), 'the gates read terms as a Set');
});

test('sessionClusterView drops a session id it has no record for instead of emitting a hole', () => {
  const sessions = [prReview('s-a', '2026-08-21T09:00:00.000Z', '/home/dev/web-app/tests/a_test.py', 'review the PR')];
  const view = sessionClusterView({ clusterId: 'shape::2', sessionIds: ['s-a', 'gone'] }, sessions);
  assert.equal(view.members.length, 1);
  assert.equal(view.support, 1, 'a missing session must not inflate support');
});

test('a session-grain view feeds straight into the gates and passes on real work', () => {
  const sessions = [
    prReview('s-a', '2026-08-21T09:00:00.000Z', '/home/dev/web-app/tests/a_test.py', 'review the PR on PROJ-777'),
    prReview('s-b', '2026-08-22T14:00:00.000Z', '/home/dev/web-app/tests/b_test.py', 'review the follow-up PR on PROJ-777'),
  ];
  const view = sessionClusterView({ clusterId: 'shape::3', sessionIds: ['s-a', 's-b'] }, sessions);
  const r = gates(view);
  assert.equal(r.pass, true, `blocked by ${r.blocking.map((c) => `${c.id}: ${c.detail}`).join(' | ')}`);
  assert.equal(checkFor(r, 'not-plumbing').pass, true, 'the profiled members carry changed/verified');
});

/**
 * The recall bug the overlap coefficient exists to fix.
 *
 * Jaccard divides by the UNION, so it punishes length asymmetry — and captured prompts are wildly
 * asymmetric. Measured on a genuine pair of PR reviews this gate refused: one session opened with a
 * 66-term context handoff, the next said `lets review PROJ-10001` (two terms after normalization).
 * They share `review`. Jaccard **0.0149**, below the 0.10 bar; overlap coefficient **0.500**. One
 * person wrote a paragraph and one wrote four words, and the guard concluded they had asked for
 * different things.
 */
test('a long prompt and a short one that share their only real term are not a blob', () => {
  const long = new Set(['review', ...Array.from({ length: 65 }, (_, i) => `word${i}`)]);
  const short = new Set(['review', 'ticket-ref']);
  const members = [
    member('s-a', { day: '2026-08-21', terms: long }),
    member('s-b', { day: '2026-08-22', terms: short }),
  ];
  // Under the DEFAULT strategy: the pair's overlap (0.5) towers over a null of near-disjoint draws.
  const r = gates(cluster(members));
  assert.equal(checkFor(r, 'not-a-blob').pass, true, 'length asymmetry alone must not refuse a cluster');

  // And the LEGACY strategy's overlap-coefficient rescue — the reason two measures exist — is
  // pinned under that strategy explicitly, since it is where the rule lives.
  const legacy = gates(cluster(members), { blobStrategy: 'absolute' });
  const d = checkFor(legacy, 'not-a-blob');
  assert.equal(d.pass, true);
  assert.match(d.detail, /jaccard .* · overlap /, 'both measures are reported');
});

/**
 * The poison hole. A cluster with no verification sink needed only `support` to pass, and
 * `not-plumbing` accepts a member on `handedOff && intentRuns >= 4` — read some files, post a
 * comment. Measured before this gate: 57 of 111 windows had no sink, and EIGHT no-sink clusters
 * were blocked only by `support`, i.e. each was one repeat away from being authored on zero
 * evidence that anything works. A skill with no verification gate is the failure mode this pipeline
 * exists to avoid.
 */
test('a cluster that never ran a test, build or linter is refused however often it recurred', () => {
  const commenter = (id, day) => member(id, {
    day, changed: false, verified: false, handedOff: true, recovered: false, intentRuns: 8,
    subgoalPath: ['explore', 'reproduce', 'deliver'], verificationSink: [],
  });
  const r = gates(cluster([
    commenter('s-a', '2026-08-21'), commenter('s-b', '2026-08-22'), commenter('s-c', '2026-08-23'),
  ], { verificationSink: [], integrationSurface: ['jira'] }));
  assert.equal(r.support, 3, 'support is not what fails here');
  assert.equal(checkFor(r, 'support').pass, true);
  assert.equal(r.pass, false);
  assert.ok(r.blocking.some((c) => c.id === 'no-verification-sink'));
  assert.match(checkFor(r, 'no-verification-sink').detail, /no prove step/);
});

test('a real sink clears it, and the detail says how many sessions actually ran one', () => {
  const r = gates(cluster(twoDayPair(), { verificationSink: ['pytest <target>'] }));
  assert.equal(checkFor(r, 'no-verification-sink').pass, true);
  assert.match(checkFor(r, 'no-verification-sink').detail, /pytest <target>/);
});

test('sessions whose only verification is `python3 -m unittest discover -s tests` clear no-verification-sink', () => {
  const ts = new Date().toISOString();
  const step = (command) => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr: '' } });
  const profiles = ['u1', 'u2', 'u3'].map((id) => profileSession({
    sessionId: id, repoName: 'service', outcome: 'success', startedAt: ts, finalizedAt: ts, stepCount: 3,
    steps: [
      step('grep -rn handler service/'),
      { ts, tool_name: 'Write', tool_input: { file_path: '/w/service/app.py' } },
      step('cd docs/benchmark/xl/fixture/service && python3 -m unittest discover -s tests'),
    ],
  }));
  const sinks = [...new Set(profiles.flatMap((p) => p.verificationSink))];
  assert.deepEqual(sinks, ['unittest']);
  const r = gates(cluster([
    member('s-a', { day: '2026-08-21', verificationSink: profiles[0].verificationSink }),
    member('s-b', { day: '2026-08-22', verificationSink: profiles[1].verificationSink }),
    member('s-c', { day: '2026-08-23', verificationSink: profiles[2].verificationSink }),
  ], { verificationSink: sinks }));
  assert.equal(checkFor(r, 'no-verification-sink').pass, true);
});

// ─── final-run ──────────────────────────────────────────────────────────────
const withRuns = (...runs) => runs.map((fr, i) => member(`s-${i}`, { day: `2026-08-2${i + 1}`, finalRun: fr }));

test('final-run blocks when every member ended with failing checks', () => {
  const r = gates(cluster(withRuns('failure', 'failure')));
  assert.equal(checkFor(r, 'final-run').pass, false);
  assert.ok(r.blocking.some((c) => c.id === 'final-run'));
  assert.equal(r.pass, false);
});

test('final-run passes when 1 of 3 members with a verdict failed', () => {
  const r = gates(cluster(withRuns('failure', 'success', 'success')));
  assert.equal(checkFor(r, 'final-run').pass, true);
  assert.ok(!r.blocking.some((c) => c.id === 'final-run'));
});

test('final-run with no verdicts is an UNMEASURED warning, never a pass', () => {
  const r = gates(cluster(withRuns(null, undefined)));
  const c = checkFor(r, 'final-run');
  assert.equal(c.pass, false);
  assert.equal(c.severity, 'warn');
  assert.match(c.detail, /UNMEASURED/);
  assert.ok(r.warnings.some((w) => w.id === 'final-run'));
});

test('final-run can be disabled and its share is configurable', () => {
  assert.ok(!ids(gates(cluster(withRuns('failure', 'failure')), { deadEnd: { enabled: false } })).includes('final-run'));
  const r = gates(cluster(withRuns('failure', 'success', 'success')), { deadEnd: { maxFailedShare: 0.3 } });
  assert.equal(checkFor(r, 'final-run').pass, false);
});

// ─── revise in place ────────────────────────────────────────────────────────
const dupWith = (extra) => () => ({
  nearest: { skill: 'report-view', overlap: 0.82, ...extra }, matches: [], isDuplicate: true, comparedAgainst: 5,
});
const okRuns = () => withRuns('success', 'success');

test('a live duplicate redirects to a revision instead of blocking', () => {
  const r = gates(cluster(okRuns()), { findOverlaps: dupWith({}), reviseInPlace: true });
  const n = checkFor(r, 'novelty');
  assert.equal(n.severity, 'redirect');
  assert.equal(n.pass, false);
  assert.deepEqual(r.reviseTarget, { skill: 'report-view', overlap: 0.82 });
  assert.equal(r.pass, true, 'redirect is not a BLOCK');
  assert.ok(!r.warnings.some((w) => w.id === 'novelty'), 'and not a WARN');
});

test('a pending-draft duplicate still blocks, and a split never redirects', () => {
  const pending = gates(cluster(okRuns()), { findOverlaps: dupWith({ pending: true }), reviseInPlace: true });
  assert.ok(pending.blocking.some((c) => c.id === 'novelty'));
  assert.equal(pending.reviseTarget, null);
  const split = gates(cluster(okRuns()), { findOverlaps: dupWith({ relationship: { kind: 'split' } }), reviseInPlace: true });
  assert.ok(split.blocking.some((c) => c.id === 'novelty'));
  assert.equal(split.reviseTarget, null);
});

test('without reviseInPlace a live duplicate blocks as before; below minOverlap it blocks', () => {
  assert.ok(gates(cluster(okRuns()), { findOverlaps: dupWith({}) }).blocking.some((c) => c.id === 'novelty'));
  const low = gates(cluster(okRuns()), { findOverlaps: dupWith({ overlap: 0.5 }), reviseInPlace: true });
  assert.ok(low.blocking.some((c) => c.id === 'novelty'));
});

test('preAuthorPolicy carries the dead-end and revise-in-place settings; consolidate is exempt', () => {
  const p = preAuthorPolicy({});
  assert.deepEqual(p.deadEnd, { enabled: true, maxFailedShare: 0.5 });
  assert.equal(p.reviseInPlace, true);
  assert.equal(p.reviseMinOverlap, 0.6);
  assert.equal(preAuthorExemption({ clusterKind: 'consolidate' }), 'consolidate');
  assert.deepEqual(requirePreAuthorClearance({ id: 'c', clusterKind: 'consolidate' }), { cleared: true, exempt: 'consolidate' });
});
