import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WORK_ROLES, workRoleOf, sinkFamily, bucketFamily, intentSketch, sketchDistance,
  signatureOf, signaturesMatch, clusterIdentity, rolesCompatible, SKETCH_TAU,
} from '../lib/procedure-signature.mjs';
import { segmentSession } from '../lib/motifs.mjs';

const T0 = Date.parse('2026-08-20T09:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

const bash = (command, ts, stderr = '') => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });
const write = (file_path, ts) => ({ ts, tool_name: 'Write', tool_input: { file_path } });
const edit = (file_path, ts) => ({ ts, tool_name: 'Edit', tool_input: { file_path } });

function session(sessionId, steps, prompt, extra = {}) {
  return {
    sessionId, repoName: 'web-app', outcome: 'success', prompt,
    startedAt: steps[0]?.ts || at(0), finalizedAt: at(999), steps, ...extra,
  };
}

/** The first eligible window of a one-window session — the unit every assertion here is about. */
function windowOf(sessionId, steps, prompt, extra) {
  const r = segmentSession(session(sessionId, steps, prompt, extra));
  const m = r.motifs.find((x) => x.eligible);
  assert.ok(m, `fixture ${sessionId} produced no eligible window: `
    + `${JSON.stringify(r.motifs.map((x) => x.ineligibleReasons))}`);
  return m;
}

// ── The three fixtures the plan names, built from the shapes the live corpus actually contains ──

/**
 * PR/ticket review: read code across repos, compose a markdown document in scratch space, post it
 * to the ticket, read the comments back.
 *
 * The two variants deliberately differ the way the real pair does — one opens with a 66-term
 * context handoff and the other says `lets review PROJ-10001`, prompts whose Jaccard is 0.0149.
 * Identity must not care: no facet it reads is the prompt.
 */
const reviewJob = (ticket, tOff) => [
  bash('grep -rn version_match web-app/billing/', at(tOff)),
  bash("sed -n '1,80p' web-app/billing/billing_common.py", at(tOff + 1)),
  write(`/tmp/${ticket}-spec.md`, at(tOff + 2)),
  bash(`python jira_tool.py comment ${ticket} "$(cat /tmp/${ticket}-spec.md)"`, at(tOff + 3)),
  bash('grep -rn showVersionWarning web-app/appmain/frontend/src', at(tOff + 4)),
  bash(`python jira_tool.py get-comments ${ticket} --limit 20`, at(tOff + 5)),
];

/** Container-verify, frontend: change web-app frontend source, prove it with vitest and eslint. */
const vitestJob = (n, tOff) => [
  bash('grep -rn scheduleValidation web-app/appmain/frontend/src', at(tOff)),
  write(`/home/dev/web-app/appmain/frontend/src/utils/v${n}.js`, at(tOff + 1)),
  bash('npx vitest run src/utils/scheduleValidation.test.js', at(tOff + 2)),
  edit(`/home/dev/web-app/appmain/frontend/src/utils/w${n}.js`, at(tOff + 3)),
  bash('npx vitest run src/utils/formValidation.test.js', at(tOff + 4)),
  bash("sed -n '1,40p' web-app/appmain/frontend/src/utils/formValidation.js", at(tOff + 5)),
  bash('npx eslint src/utils/', at(tOff + 6)),
];

/** Container-verify, backend: same role and area, proved with pytest inside the util container. */
const pytestJob = (n, tOff) => [
  bash('grep -rn get_app_version web-app/billing/', at(tOff)),
  write(`/home/dev/web-app/billing/p${n}.py`, at(tOff + 1)),
  bash('podman exec app-tools python3.11 -m pytest tests/worker-version-match/ -v', at(tOff + 2)),
  edit(`/home/dev/web-app/billing/q${n}.py`, at(tOff + 3)),
  bash('podman exec app-tools python3.11 -m pytest tests/worker-version-match/ -v', at(tOff + 4)),
  bash("sed -n '1,40p' web-app/billing/billing_common.py", at(tOff + 5)),
  bash('podman exec app-tools python3.11 -m ruff check billing/', at(tOff + 6)),
];

/** Land a PR: no source change at all — push, open it, comment, transition the ticket. */
const landJob = (pr, tOff) => [
  bash('git log -1 --format=%cI', at(tOff)),
  bash(`curl -s -H "Authorization: Bearer x" https://api.github.com/repos/example-org/web-app/pulls/${pr}`, at(tOff + 1)),
  bash(`python github_tool.py --repo example-org/web-app comment ${pr} "@coderabbitai resolve"`, at(tOff + 2)),
  bash(`curl -s https://api.github.com/repos/example-org/web-app/pulls/${pr}/comments`, at(tOff + 3)),
  bash(`python jira_tool.py transition PROJ-1007${pr} "In Review"`, at(tOff + 4)),
  bash('git push origin HEAD', at(tOff + 5)),
];

/**
 * Harness self-work: edit this repo's own tooling, prove it with this repo's own suite.
 *
 * The read on line 5 is `bench/`, not a second `.ai-shared/` path, and that is load-bearing rather
 * than decorative. `strong-area` reads `primaryAreas`, which `window-facets.mjs` fills only at
 * top-2 rank AND >= 2 DISTINCT taxonomy keywords; a transcript that says `metaskills` and nothing
 * else trips one keyword, so `devtools-tooling` came back as INCIDENTAL and the negative below
 * would have passed because the field was empty — an accident of a thin fixture, not a property of
 * the clause. `bench/` is the second `devtools-tooling` keyword, and with it the pair carries
 * `primaryAreas: ['devtools-tooling']` (the single largest area in the live corpus, 35 of 119
 * windows) and `changedRepos: ['devtools']` for real. Verified: role, write bucket, sink families,
 * surface set and subgoal sketch are byte-identical to the pre-`bench/` fixture, so every other
 * assertion in this file is measuring what it was measuring before.
 */
const selfWorkJob = (n, tOff) => [
  bash('grep -n runGates .ai-shared/metaskills/lib/gates.mjs', at(tOff)),
  write(`/home/dev/dev-tools/.ai-shared/metaskills/lib/m${n}.mjs`, at(tOff + 1)),
  bash('npm run ms:selftest', at(tOff + 2)),
  edit(`/home/dev/dev-tools/.ai-shared/metaskills/lib/n${n}.mjs`, at(tOff + 3)),
  bash('npm run ai:selftest', at(tOff + 4)),
  bash("sed -n '1,40p' bench/lib/calibrate.mjs", at(tOff + 5)),
  bash('node --test .ai-shared/metaskills/tests/gates.test.mjs', at(tOff + 6)),
];

/**
 * A web-app invoice job: change the invoice report source, prove it with pytest.
 *
 * Two variants of this differ in write bucket on purpose — `billing/` against
 * `messaging/` — so `strong-sink` cannot carry them and `strong-area` is the only clause left.
 * That is the case the clause exists for: same role, same repo, both about `reporting`, proved a
 * way that is not `npm run <this repo's own suite>`.
 */
const invoiceJob = (dir, n, tOff) => [
  bash('grep -rn report_summary web-app/billing/ --include=*.py', at(tOff)),
  write(`/home/dev/web-app/${dir}/invoice_${n}.py`, at(tOff + 1)),
  bash('pytest tests/report/ -v', at(tOff + 2)),
  edit(`/home/dev/web-app/${dir}/worker_${n}.py`, at(tOff + 3)),
  bash('pytest tests/report/ -v', at(tOff + 4)),
  bash("sed -n '1,40p' web-app/billing/invoice_report.py", at(tOff + 5)),
  bash('ruff check billing/', at(tOff + 6)),
];

/**
 * Two windows that land in DIFFERENT areas of web-app but both edit one shared library file.
 *
 * `bucketFamily` is a two-segment path prefix, so it says `web-app/billing` for one and
 * `web-app/messaging` for the other and refuses the pair — while the evidence that they are the
 * same job is sitting in `writeFiles` as the identical `shared-lib/core/version_common.py`.
 */
// The product repo is named so it sorts BEFORE the shared library: a window's write bucket breaks
// ties alphabetically, and this test needs the two windows' buckets to differ.
const sharedFileJob = (dir, n, tOff) => [
  bash(`grep -rn version_match app-server/${dir}/`, at(tOff)),
  write(`/home/dev/app-server/${dir}/a${n}.py`, at(tOff + 1)),
  bash('pytest tests/version/ -v', at(tOff + 2)),
  edit('/home/dev/shared-lib/core/version_common.py', at(tOff + 3)),
  bash('pytest tests/version/ -v', at(tOff + 4)),
  bash(`sed -n '1,40p' app-server/${dir}/a${n}.py`, at(tOff + 5)),
  edit(`/home/dev/app-server/${dir}/b${n}.py`, at(tOff + 6)),
  bash('pytest tests/version/ -v', at(tOff + 7)),
];

/**
 * Overlay facets onto a real window.
 *
 * Used ONLY to hold everything else constant while moving one facet — the difference between
 * "this pair was refused by the guard under test" and "this pair was refused by something else in
 * the fixture I did not notice". Every positive in this file is built from an unmodified window.
 */
const withFacets = (motif, facets) => ({ ...motif, ...facets });

// ── workRole ─────────────────────────────────────────────────────────────────────────────────────

/**
 * `workRole` is computed from the WINDOW. `motif.taskType` is `classifySession().workType` — a
 * session-level label copied onto every window of that session — so two windows of one working day
 * carry the same taskType however different the work was. This is the distinction the whole
 * identity layer rests on.
 */
test('workRole is per-window, and separates review from fix inside ONE session', () => {
  const r = segmentSession(session('sess-mixed', [
    ...reviewJob('PROJ-10001', 0),
    // A ≥20-minute idle gap is a boundary signal motifs.mjs already cuts on.
    ...vitestJob(1, 60),
  ], 'lets review PROJ-10001'));
  const eligible = r.motifs.filter((m) => m.eligible);
  assert.equal(eligible.length, 2, 'the two jobs are cut into two windows');

  const roles = eligible.map(workRoleOf);
  assert.deepEqual(roles, [WORK_ROLES.REVIEW, WORK_ROLES.FIX]);
  assert.equal(eligible[0].taskType, eligible[1].taskType,
    'taskType is the SESSION label and cannot tell these apart — which is why workRole exists');
});

test('a window that writes only to scratch and hands off is review, not fix', () => {
  assert.equal(workRoleOf(windowOf('s-review', reviewJob('PROJ-10001', 0), 'lets review PROJ-10001')),
    WORK_ROLES.REVIEW);
});

test('a window that changes nothing and hands off is land', () => {
  assert.equal(workRoleOf(windowOf('s-land', landJob(7, 0), 'ship it')), WORK_ROLES.LAND);
});

test('a window whose writes land in a test tree is test, not fix', () => {
  const w = windowOf('s-test', [
    bash('grep -rn factory_boy web-app/tests/', at(0)),
    write('/home/dev/web-app/tests/worker-version/test_a.py', at(1)),
    bash('podman exec app-tools python3.11 -m pytest tests/worker-version/ -v', at(2)),
    write('/home/dev/web-app/tests/worker-version/test_b.py', at(3)),
    bash('podman exec app-tools python3.11 -m pytest tests/worker-version/ -v', at(4)),
    bash("sed -n '1,20p' web-app/tests/worker-version/test_a.py", at(5)),
    bash('podman exec app-tools python3.11 -m ruff check tests/', at(6)),
  ], 'add coverage for the version match');
  assert.equal(workRoleOf(w), WORK_ROLES.TEST);
});

/**
 * Changed source and never proved it is UNKNOWN, deliberately — not `fix`.
 *
 * A procedure with no prove step is precisely what `no-verification-sink` refuses, and naming it
 * `fix` would let it earn identity from a rule that reads roles, smuggling it past a gate by a
 * different door.
 */
test('changed but never verified is unknown, so it can never earn identity', () => {
  const w = windowOf('s-unproven', [
    bash('grep -rn thing web-app/', at(0)),
    write('/home/dev/web-app/billing/a.py', at(1)),
    bash('sed -n 1,20p web-app/billing/a.py', at(2)),
    edit('/home/dev/web-app/billing/b.py', at(3)),
    bash('grep -rn other web-app/', at(4)),
    edit('/home/dev/web-app/billing/c.py', at(5)),
  ], 'change the thing');
  assert.equal(workRoleOf(w), WORK_ROLES.UNKNOWN);
  assert.equal(rolesCompatible(WORK_ROLES.UNKNOWN, WORK_ROLES.UNKNOWN), false,
    'two unknowns are not a match — unknown is the absence of a role, not a role');
});

// ── sinkFamily ───────────────────────────────────────────────────────────────────────────────────

/**
 * The runner is the procedure; the container, the target file and the invocation style are
 * parameters. `verificationSink` already strips the container and the target — this drops the
 * invocation, which was leaving `npx vitest <target>` and `vitest` as two different strings and so
 * a Jaccard of ZERO between two windows running the same suite.
 */
test('sinkFamily collapses invocation style, container and target to one runner', () => {
  for (const v of ['npx vitest <target>', 'vitest', 'vitest run', 'node_modules/.bin/vitest <target>']) {
    assert.equal(sinkFamily(v), 'vitest', v);
  }
  for (const v of ['pytest <target>', 'podman exec pytest', 'docker exec app-tools pytest tests/']) {
    assert.equal(sinkFamily(v), 'pytest', v);
  }
  assert.equal(sinkFamily('npx eslint <target>'), 'lint');
  assert.equal(sinkFamily('ruff'), 'lint');
});

/**
 * This repo's own suites are one family AND a generic one. `npm run ms:selftest` appears in
 * essentially every dev-tools session, so sharing it is not evidence of a shared procedure —
 * measured: 44 of 121 live windows name it, against 6 for vitest and 1 for pytest.
 */
test('the workspace own-suite runners collapse together and do not discriminate', () => {
  for (const v of ['npm run ms:selftest', 'npm run ai:selftest', 'npm run ai:check', 'node --test x']) {
    assert.equal(sinkFamily(v), 'repo-selftest', v);
  }
  const a = signatureOf(windowOf('s-self-a', selfWorkJob(1, 0), 'continue the metaskills plan'));
  assert.ok(a.sinkFamilies.includes('repo-selftest'));
  assert.deepEqual(a.discriminatingSinks, [],
    'a self-work window offers nothing identity can key on');
});

// ── bucketFamily and sketch ──────────────────────────────────────────────────────────────────────

test('bucketFamily keeps a repo area together and refuses no-writes and scratch', () => {
  assert.equal(bucketFamily('web-app/appmain/frontend'), 'web-app/appmain');
  assert.equal(bucketFamily('web-app/appmain/components'), 'web-app/appmain');
  assert.notEqual(bucketFamily('web-app/billing/x'), bucketFamily('web-app/appmain/frontend'));
  assert.equal(bucketFamily('no-writes'), null, 'sharing "we wrote nothing" links nothing');
  assert.equal(bucketFamily('tmp'), null, 'scratch space is not a place work lands');
});

test('intentSketch collapses repeats, and distance tolerates one edit in three', () => {
  assert.deepEqual(intentSketch(['explore', 'explore', 'patch', 'patch', 'verify']),
    ['explore', 'patch', 'verify']);
  assert.equal(sketchDistance(['explore', 'patch', 'verify'], ['explore', 'patch', 'verify']), 0);
  // A window that lost its trailing `deliver` to the cut is still the same procedure.
  assert.ok(sketchDistance(['explore', 'patch', 'verify', 'deliver'], ['explore', 'patch', 'verify']) <= SKETCH_TAU);
  // Looking around is not landing a PR.
  assert.ok(sketchDistance(['explore', 'reproduce'], ['patch', 'deliver']) > SKETCH_TAU);
});

// ── signaturesMatch: the three fixtures ──────────────────────────────────────────────────────────

/**
 * The PR/ticket-review pair, which `strong-sink` can never carry: review writes only to scratch and
 * often runs no test at all. `strong-surface` is the clause that has to hold it, and it is
 * repo-agnostic on purpose — "review a ticket" is the same procedure wherever it is run, which is
 * exactly what makes it worth a skill.
 */
test('two ticket reviews match on strong-surface, despite different tickets and prompts', () => {
  const a = windowOf('s-rev-a', reviewJob('PROJ-10001', 0), 'lets review PROJ-10001');
  const b = windowOf('s-rev-b', reviewJob('PROJ-10002', 0),
    'Context Handoff: PROJ-10002 — Report Export Drops Rows in Large Files. Where this '
    + 'came from: working in dev-tools on branch ai-shared-rework using the review workflow, '
    + 'with the worker stack up and the ticket already triaged by another engineer');
  const m = signaturesMatch(a, b);
  assert.equal(m.ok, true, m.why);
  assert.equal(m.clause, 'strong-surface');
});

/**
 * `repoName` is `basename(cwd)` — where the terminal was, not what was worked on. Two windows of
 * the real review procedure come back as `unknown-repo` and `dev-tools` purely because the
 * sessions started in different directories, and the live gate-passing cluster reads
 * `unknown-repo :: web-app/appmain/frontend`. A repo-equality guard refused the one procedure this
 * layer exists to catch, so there is none.
 */
test('a mismatched repoName does not block identity — it describes the cwd, not the work', () => {
  const a = windowOf('s-rev-c', reviewJob('PROJ-10001', 0), 'lets review PROJ-10001',
    { repoName: 'unknown-repo' });
  const b = windowOf('s-rev-d', reviewJob('PROJ-10002', 0), 'review the okta ticket',
    { repoName: 'dev-tools' });
  assert.notEqual(a.repoName, b.repoName);
  assert.equal(signaturesMatch(a, b).ok, true);
});

test('two container-verified frontend jobs match on strong-sink', () => {
  const a = windowOf('s-fe-a', vitestJob(1, 0), 'fix the schedule validation');
  const b = windowOf('s-fe-b', vitestJob(2, 0), 'fix the form validation');
  const m = signaturesMatch(a, b);
  assert.equal(m.ok, true, m.why);
  assert.equal(m.clause, 'strong-sink');
});

/**
 * Same role, same repo, different runner and different area. The container-vs-runner distinction
 * `verificationSink` already fixed is preserved here: what a skill's verification gate gets written
 * from is `npx vitest`, and it is not `pytest`.
 */
test('frontend-vitest and backend-pytest are NOT one procedure, though both are fix in web-app', () => {
  const a = windowOf('s-fe-c', vitestJob(3, 0), 'fix the frontend');
  const b = windowOf('s-be-a', pytestJob(1, 0), 'fix the backend');
  assert.equal(workRoleOf(a), workRoleOf(b), 'both are fix');
  const m = signaturesMatch(a, b);
  assert.equal(m.ok, false);
  assert.match(m.why, /no shared/);
});

test('two ship-pr windows match each other', () => {
  const a = windowOf('s-land-a', landJob(7, 0), 'ship the PR');
  const b = windowOf('s-land-b', landJob(8, 0), 'open the pull request and move the ticket');
  const m = signaturesMatch(a, b);
  assert.equal(m.ok, true, m.why);
  assert.equal(workRoleOf(a), WORK_ROLES.LAND);
});

test('review and land are never the same procedure, even on the same surface', () => {
  const a = windowOf('s-rev-e', reviewJob('PROJ-10001', 0), 'review it');
  const b = windowOf('s-land-c', landJob(9, 0), 'ship it');
  assert.equal(signaturesMatch(a, b).ok, false);
});

/**
 * The negative that matters most. Harness self-work is refused by `not-harness-selfwork` and
 * excluded by the auto-draft repo allowlist — and it must ALSO fail to earn identity, so that
 * weakening either of those does not hand it a second route in.
 *
 * `strong-area` is the clause that put this at risk, and the assertions below check the pair really
 * does agree on everything that clause reads before checking it is refused anyway — otherwise the
 * negative passes for the wrong reason the moment a fixture detail shifts.
 */
// ── strong-area ──────────────────────────────────────────────────────────────────────────────────

/**
 * The clause's reason for existing: a shared PRIMARY feature area is a semantic claim neither of
 * the other two can make. These two windows write to different parts of web-app, so
 * `bucketFamily` disagrees and `strong-sink` cannot fire; they touch no external system, so
 * `strong-surface` cannot either. What they have is `reporting`, from `session-taxonomy.yaml`, at
 * top-2 rank with more than one keyword hit.
 */
test('two windows on one primary area in one repo match on strong-area', () => {
  const a = windowOf('s-area-a', invoiceJob('billing', 1, 0), 'fix the invoice report summary');
  const b = windowOf('s-area-b', invoiceJob('messaging', 2, 0), 'fix the invoice report dashboard');
  const [sa, sb] = [signatureOf(a), signatureOf(b)];
  assert.notEqual(sa.bucketFamily, sb.bucketFamily, 'strong-sink has nothing to key on');
  assert.deepEqual(sa.surfaceSet, [], 'and neither touched an external system, so strong-surface '
    + 'has nothing to key on either — this pair matches on the area or on nothing');

  const m = signaturesMatch(a, b);
  assert.equal(m.ok, true, m.why);
  assert.equal(m.clause, 'strong-area');
  assert.match(m.why, /reporting/);
});

/**
 * "Neither of us is about anything in particular" is not agreement.
 *
 * 24 of 119 live windows carry no primary area at all, so an unguarded clause would mint identity
 * across every one of those pairs. This is the same rule `bucketFamily` already applies to
 * `no-writes` and `rolesCompatible` applies to `unknown`.
 */
test('an empty primaryAreas on both sides never earns strong-area', () => {
  const a = windowOf('s-area-c', invoiceJob('billing', 3, 0), 'fix the invoice report summary');
  const b = windowOf('s-area-d', invoiceJob('messaging', 4, 0), 'fix the invoice report dashboard');
  assert.equal(signaturesMatch(a, b).clause, 'strong-area', 'the pair matches before the areas go');

  const blank = [withFacets(a, { primaryAreas: [] }), withFacets(b, { primaryAreas: [] })];
  const m = signaturesMatch(...blank);
  assert.equal(m.ok, false, 'nothing else changed — the area was carrying the whole match');
  assert.equal(m.clause, null);
});

/**
 * A shared area across two DIFFERENT repos is not one procedure. `reporting` work in web-app and
 * `reporting` work in the golang monorepo share a subsystem name and nothing a skill could be
 * written from — different language, different runner, different review path.
 *
 * `changedRepos` is derived from what a window WROTE, not from `basename(cwd)`; the two views
 * disagree on 63 of 119 live windows, which is why this guard reads the former.
 */
test('a shared primary area across different changedRepos does not earn strong-area', () => {
  const a = windowOf('s-area-e', invoiceJob('billing', 5, 0), 'fix the invoice report summary');
  const b = windowOf('s-area-f', invoiceJob('messaging', 6, 0), 'fix the invoice report dashboard');
  const m = signaturesMatch(a, withFacets(b, { changedRepos: ['golang'] }));
  assert.equal(m.ok, false);
  assert.match(m.why, /changed repos web-app \/ golang do not agree/);

  // And an EMPTY changedRepos on both sides is not agreement either — 43 of 119 live windows
  // changed nothing, and two windows that both changed nothing must not read as agreeing about a
  // repo.
  const empty = signaturesMatch(withFacets(a, { changedRepos: [] }), withFacets(b, { changedRepos: [] }));
  assert.equal(empty.ok, false);
  assert.match(empty.why, /do not agree/);
});

// ── strong-sink, file overlap ────────────────────────────────────────────────────────────────────

/**
 * Two windows editing literally the same file are working on the same thing even when their write
 * BUCKETS differ — a bucket is a two-segment prefix, and a prefix disagrees for reasons that have
 * nothing to do with the work.
 *
 * The overlap satisfies the AREA half of `strong-sink` only. The runner half is untouched: the pair
 * still has to share a discriminating runner, checked by the negative below.
 */
test('two windows editing the same file match on strong-sink despite different buckets', () => {
  const a = windowOf('s-file-a', sharedFileJob('billing', 1, 0), 'fix the version match');
  const b = windowOf('s-file-b', sharedFileJob('messaging', 2, 0), 'fix the payload version');
  const [sa, sb] = [signatureOf(a), signatureOf(b)];
  assert.notEqual(sa.bucketFamily, sb.bucketFamily);
  assert.deepEqual(sa.primaryAreas, [], 'and no primary area, so strong-area cannot be what fires');

  const m = signaturesMatch(a, b);
  assert.equal(m.ok, true, m.why);
  assert.equal(m.clause, 'strong-sink');
  assert.match(m.why, /editing shared-lib\/core\/version_common\.py/);
});

/**
 * File overlap is an ADDITIONAL way to satisfy the area half, never a replacement for the runner
 * half. Two windows editing one file with no shared discriminating runner have shown nothing about
 * how the work is proved — which is the part a skill's verification gate is written from, and the
 * part `no-verification-sink` exists to refuse.
 */
test('file overlap alone does not earn strong-sink without a shared discriminating runner', () => {
  const a = windowOf('s-file-c', sharedFileJob('billing', 3, 0), 'fix the version match');
  const b = windowOf('s-file-d', sharedFileJob('messaging', 4, 0), 'fix the payload version');
  const m = signaturesMatch(a, withFacets(b, { verificationSink: ['npm run ms:selftest'] }));
  assert.equal(m.ok, false, 'the shared file is still there; the shared runner is not');
  assert.match(m.why, /no shared discriminating runner/);
});

/**
 * `signatureOf` must PROJECT the new facets, because `signaturesMatch` accepts a signature as
 * readily as a raw motif — and a facet that exists on one shape and not the other is how a clause
 * silently stops firing. Absent fields default to `[]`, never `undefined`: an empty array is a real
 * answer that every guard above has to be able to read.
 */
test('signatureOf exposes the file and area facets, and defaults them to empty arrays', () => {
  const w = windowOf('s-proj', invoiceJob('billing', 9, 0), 'fix the invoice report summary');
  const s = signatureOf(w);
  assert.deepEqual(s.writeFiles, [...w.writeFiles].sort());
  assert.deepEqual(s.readFiles, [...w.readFiles].sort());
  assert.deepEqual(s.changedRepos, ['web-app']);
  assert.deepEqual(s.primaryAreas, ['reporting']);

  const bare = signatureOf({ motifId: 'x', sessionId: 'x', writeDirs: [], subgoalPath: [] });
  for (const f of ['writeFiles', 'readFiles', 'changedRepos', 'primaryAreas']) {
    assert.deepEqual(bare[f], [], `${f} defaults to [] and never undefined`);
  }

  // Matching a signature against a signature must give the same verdict as motif against motif.
  const other = windowOf('s-proj-2', invoiceJob('messaging', 10, 0), 'fix the invoice report dashboard');
  assert.deepEqual(signaturesMatch(s, signatureOf(other)), signaturesMatch(w, other));
});

// ── clusterIdentity ──────────────────────────────────────────────────────────────────────────────

/** Agreement is counted in distinct SESSIONS. Windows cut out of one session agreeing with each
 *  other is one observation, which is the rule support already follows. */
test('clusterIdentity counts sessions, not windows', () => {
  const one = segmentSession(session('s-many', [
    ...vitestJob(1, 0), ...vitestJob(2, 45), ...vitestJob(3, 90),
  ], 'fix the frontend')).motifs.filter((m) => m.eligible);
  assert.ok(one.length >= 2, 'the fixture really does yield several windows');

  const r = clusterIdentity(one);
  assert.equal(r.ok, false);
  assert.equal(r.agreeingSessions, 1);
  assert.match(r.why, /one session/);
});

test('clusterIdentity holds when a majority of sessions share one clause', () => {
  const members = [
    windowOf('s-c1', vitestJob(1, 0), 'fix a'),
    windowOf('s-c2', vitestJob(2, 0), 'fix b'),
    windowOf('s-c3', vitestJob(3, 0), 'fix c'),
  ];
  const r = clusterIdentity(members);
  assert.equal(r.ok, true, r.why);
  assert.equal(r.clause, 'strong-sink');
  assert.equal(r.agreeingSessions, 3);
});

/**
 * A cluster where the clause holds for only half is refused. Complete agreement, never a chain:
 * single-linkage chaining merged 9 of 11 sessions into one blob at the session grain, and the same
 * mistake is available here for free.
 */
test('clusterIdentity refuses a cluster that is half one procedure and half another', () => {
  const members = [
    windowOf('s-d1', vitestJob(1, 0), 'fix a'),
    windowOf('s-d2', vitestJob(2, 0), 'fix b'),
    windowOf('s-d3', pytestJob(1, 0), 'fix c'),
    windowOf('s-d4', selfWorkJob(1, 0), 'metaskills'),
  ];
  const r = clusterIdentity(members);
  assert.equal(r.ok, false);
  assert.equal(r.agreeingSessions, 2, 'only the two vitest sessions agree');
  assert.match(r.why, /2\/4 sessions share one clause/);
});

// ─── strong-skill: a DECLARED procedure outranks every inferred one ─────────────────────────────

const skill = (name, ts, args = '') => ({ ts, tool_name: 'Skill', tool_input: { skill: name, ...(args ? { args } : {}) } });

/**
 * The clause exists because every other one reads residue — a runner string, a path prefix, an
 * external host — while a `Skill` step names the procedure outright. Two windows that both invoked
 * `jira-review-ticket` ran the same documented procedure on purpose.
 */
test('two windows that invoked the same skill match on strong-skill', () => {
  const a = windowOf('sk-a', [
    skill('jira-review-ticket', at(0), 'review PROJ-10001'),
    bash('python jira_tool.py issue PROJ-10001', at(1)),
    bash('grep -rn schedule web-app/', at(2)),
    write('/tmp/review-a.md', at(3)),
    bash('python github_tool.py pr comment', at(4)),
    bash('git status', at(5)),
  ], 'lets review PROJ-10001');
  const b = windowOf('sk-b', [
    skill('jira-review-ticket', at(0), 'review PROJ-10002'),
    bash('python jira_tool.py issue PROJ-10002', at(1)),
    bash('grep -rn worker go-services/', at(2)),
    write('/tmp/review-b.md', at(3)),
    bash('python github_tool.py pr comment', at(4)),
    bash('git status', at(5)),
  ], 'lets review PROJ-10002');

  assert.deepEqual(a.skills, ['jira-review-ticket'], 'the skill reaches the window');
  const v = signaturesMatch(signatureOf(a), signatureOf(b));
  assert.equal(v.ok, true, v.why);
  assert.equal(v.clause, 'strong-skill');
  assert.match(v.why, /declared, not inferred/);
});

/** It is checked BEFORE the role gate on purpose: `workRole` is INFERRED from what the window did,
 *  and the weaker evidence must not be able to veto the stronger. */
test('a declared skill is not vetoed by a disagreeing inferred work role', () => {
  const review = windowOf('sk-role-a', [
    skill('ship-pr', at(0)),
    bash('python github_tool.py pr view 14487', at(1)),
    bash('grep -rn handler go-services/', at(2)),
    write('/tmp/notes.md', at(3)),
    bash('python github_tool.py pr comment', at(4)),
    bash('git log --oneline -5', at(5)),
  ], 'review the PR');
  const land = windowOf('sk-role-b', [
    skill('ship-pr', at(0)),
    bash('grep -rn handler web-app/', at(1)),
    edit('/home/dev/web-app/billing/billing_common.py', at(2)),
    bash('podman exec app-tools pytest tests/', at(3)),
    bash('grep -rn version_match web-app/', at(4)),
    edit('/home/dev/web-app/billing/admin.py', at(5)),
    bash('podman exec app-tools pytest tests/', at(6)),
    bash('python github_tool.py pr create', at(7)),
  ], 'land the fix');

  const roles = [signatureOf(review).workRole, signatureOf(land).workRole];
  const v = signaturesMatch(signatureOf(review), signatureOf(land));
  assert.equal(v.clause, 'strong-skill',
    `roles were ${roles.join(' / ')} — an inferred role must not overrule a declared skill`);
});

test('different skills do not match on this clause', () => {
  const a = windowOf('sk-x', [
    skill('report-view', at(0)),
    bash('grep -rn orders web-app/', at(1)),
    write('/home/dev/web-app/orders/views.py', at(2)),
    bash('podman exec app-tools pytest tests/orders', at(3)),
    bash('grep -rn widget web-app/orders/', at(4)),
    edit('/home/dev/web-app/orders/views.py', at(5)),
    bash('podman exec app-tools pytest tests/orders', at(6)),
    bash('python jira_tool.py issue PROJ-9', at(7)),
  ], 'add a report view');
  const b = windowOf('sk-y', [
    skill('commit-and-deliverables', at(0)),
    bash('grep -rn changelog .ai-shared/', at(1)),
    write('/home/dev/dev-tools/.ai-shared/notes.md', at(2)),
    bash('npm run ms:selftest', at(3)),
    bash('grep -rn version .ai-shared/', at(4)),
    edit('/home/dev/dev-tools/.ai-shared/notes.md', at(5)),
    bash('npm run ms:selftest', at(6)),
    bash('python github_tool.py pr create', at(7)),
  ], 'write the commit message');
  const v = signaturesMatch(signatureOf(a), signatureOf(b));
  assert.notEqual(v.clause, 'strong-skill', 'two different skills are two different procedures');
});

/** The honest scale of it, pinned so nobody quotes the clause as a result. */
test('a window with no Skill step carries an empty skill list, never undefined', () => {
  const w = windowOf('sk-none', [
    bash('grep -rn foo web-app/', at(0)),
    edit('/home/dev/web-app/billing/a.py', at(1)),
    bash('podman exec app-tools pytest tests/', at(2)),
    bash('grep -rn bar web-app/', at(3)),
    edit('/home/dev/web-app/billing/b.py', at(4)),
    bash('podman exec app-tools pytest tests/', at(5)),
    bash('python github_tool.py pr create', at(6)),
  ], 'fix a thing');
  assert.deepEqual(w.skills, []);
  assert.deepEqual(signatureOf(w).skills, []);
});

test('sinkFamily treats python -m unittest (demo command included) as one runner family', () => {
  assert.equal(sinkFamily('unittest'), 'unittest');
  assert.equal(sinkFamily('unittest <target>'), 'unittest');
  assert.equal(sinkFamily('cd docs/benchmark/xl/fixture/service && python3 -m unittest discover -s tests'), 'unittest');
  assert.equal(sinkFamily('python3.11 -m unittest'), 'unittest');
});
