/**
 * web-routes.test.mjs — starts the real app (createApp) on an ephemeral port and exercises
 * every route with real HTTP requests, the same way the manual smoke test did. No GH_TOKEN is
 * configured, so nothing reaches origin; any candidate/branch created here is cleaned up in t.after.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { rmSync } from 'node:fs';
import { createApp } from '../web/server.mjs';
import { createCandidate, transition } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir, REPO_ROOT, WORKTREES_DIR } from '../lib/paths.mjs';
import { randomHex, randomWord } from './corpus.mjs';

function testConfig(overrides = {}) {
  return {
    authoring: {},
    scheduler: { jobs: {} },
    delivery: {},
    web: { port: 0, bindHost: '127.0.0.1' },
    ...overrides,
  };
}

async function startTestApp(config = testConfig()) {
  const { server, sseHub } = createApp(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, sseHub, base: `http://127.0.0.1:${port}` };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: REPO_ROOT }).trim();
}

function cleanupCandidateGit(candidate) {
  const worktreePath = `${WORKTREES_DIR}/${candidate.branchName.replace(/\//g, '_')}`;
  try { git(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
  try { git(['branch', '-D', candidate.branchName]); } catch { /* never created */ }
  rmSync(candidatePath(candidate.id), { force: true });
  rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
}

function awaitingReviewCandidate(skillName) {
  let c = createCandidate({ skillName, clusterId: `route-test-${randomHex(3)}`, clusterKind: 'authoring' });
  writeStagedSkill(c.id, skillName, [{
    path: 'SKILL.md',
    content: `---
name: ${skillName}
description: |
  A thorough description well past one hundred characters so the length check clears easily.
  Use when testing. Do NOT use for anything real.
metadata:
  skillport:
    category: engineering
    tags: [a, b]
    lastReviewed: "2026-08-18"
---
## Procedure
1. test
## Constraints
- NEVER break
## Output
Returns a summary.
`,
  }]);
  c = transition(c.id, 'authoring');
  c = transition(c.id, 'gated', { gateResult: { overallPass: true, structureScore: 95 } });
  return transition(c.id, 'awaiting_review');
}

test('GET /api/health reports readiness, not on/off switches', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  // The switches are gone: what the header reports now is whether each stage CAN run.
  assert.equal('enabled' in body.authoring, false, 'no authoring switch');
  assert.ok(['anthropic', 'gemini', 'openrouter'].includes(body.authoring.provider));
  assert.deepEqual(Object.keys(body.authoring.keySet).sort(), ['anthropic', 'gemini', 'openrouter']);
  for (const v of Object.values(body.authoring.keySet)) assert.equal(typeof v, 'boolean', 'a key is reported as set or unset, never its value');
  assert.equal('cliFound' in body.authoring, false, 'no binary checks');
  assert.equal(typeof body.sandbox, 'string', 'the sandbox mode is reported');
  assert.equal('prMode' in body.delivery, false, 'no delivery mode');
  assert.equal(typeof body.delivery.ghTokenConfigured, 'boolean');
  assert.equal(body.capture.enabled, false, 'capture = a folder records and an agent can be read; neither is so here');
  assert.deepEqual({ folders: body.capture.folders, agents: body.capture.agents, error: body.capture.error }, { folders: 0, agents: [], error: null });
  assert.equal(typeof body.capture.hooks.installed, 'boolean', 'the optional hooks are reported apart from it');
});

test('GET /api/metrics/summary and /api/metrics/skills return real data, not stubs', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const summary = await (await fetch(`${base}/api/metrics/summary`)).json();
  // MCP resolve/fetch counters are gone — the summary is now purely capture-plane.
  assert.equal('contextEvents' in summary, false, 'no MCP-call counters in the summary');
  assert.ok(typeof summary.sessions.finalizedCount === 'number');

  const skills = await (await fetch(`${base}/api/metrics/skills`)).json();
  assert.ok(skills.skills.length > 0, 'the real skill-scores.json has entries');
  const withDescription = skills.skills.find((s) => s.description);
  assert.ok(withDescription, 'skills are enriched with SKILL.md frontmatter (description)');
  assert.ok(Array.isArray(withDescription.tags));
  assert.ok(Array.isArray(withDescription.breakdown));
});

test('GET /api/metrics/classification returns the three axes for real sessions', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const c = await (await fetch(`${base}/api/metrics/classification`)).json();
  assert.ok(Array.isArray(c.workTypes), 'work-type distribution');
  assert.ok(Array.isArray(c.featureAreas), 'feature-area distribution');
  assert.ok(Array.isArray(c.repos), 'repo distribution');
  assert.equal(typeof c.sessionsConsidered, 'number');
  // The old single-axis facets endpoint is gone.
  assert.equal((await fetch(`${base}/api/metrics/facets`)).status, 404);
});

test('candidate lifecycle over HTTP: list, get, diff, file, gates, approve', async (t) => {
  const { server, base } = await startTestApp();
  const skillName = `ms-route-test-${randomWord()}`;
  const candidate = awaitingReviewCandidate(skillName);
  t.after(() => { server.close(); cleanupCandidateGit(candidate); });

  const listRes = await (await fetch(`${base}/api/candidates?status=awaiting_review`)).json();
  assert.ok(listRes.candidates.some((c) => c.id === candidate.id));

  const getRes = await (await fetch(`${base}/api/candidates/${candidate.id}`)).json();
  assert.equal(getRes.candidate.id, candidate.id);
  // The review header reads the STAGED SKILL.md: a block-scalar description folds to one line, and
  // a category nested under metadata is still found.
  assert.match(getRes.skill.description, /^A thorough description .* Do NOT use for anything real\.$/);
  assert.equal(getRes.skill.category, 'engineering');
  assert.equal(getRes.skill.owner, null, 'a new skill with no declared owner reports none, not a guess');
  assert.equal(getRes.skill.ownerSource, 'unknown');
  assert.equal(getRes.opensPrOnApprove, false, 'by default Approve pushes the branch and leaves the PR to the Open PR button');

  const diffRes = await (await fetch(`${base}/api/candidates/${candidate.id}/diff`)).json();
  assert.equal(diffRes.kind, 'new');
  assert.equal(diffRes.files[0].status, 'added');

  const fileRes = await (await fetch(`${base}/api/candidates/${candidate.id}/file?path=SKILL.md`)).json();
  assert.match(fileRes.content, new RegExp(`name: ${skillName}`));

  const gatesRes = await fetch(`${base}/api/candidates/${candidate.id}/gates`, { method: 'POST' });
  assert.equal(gatesRes.status, 200);
  const gatesBody = await gatesRes.json();
  // A FAILING re-run must leave the candidate in awaiting_review. `failed` is terminal, so moving
  // there would make one failed check a one-way door and end the edit/re-check loop the review page
  // exists for. (It also was not even a legal transition — that path threw.)
  assert.equal(gatesBody.candidate.status, 'awaiting_review');
  assert.equal(typeof gatesBody.candidate.gateResult.structureScore, 'number');
  // This fixture ships no tests/, and Tests gate blocks for candidates — so the re-run does not pass.
  const testsGate = gatesBody.candidate.gateResult.rows.find((r) => r.id === 'tests');
  assert.equal(testsGate.pass, false);
  assert.equal(testsGate.advisory, false, 'Tests gate blocks for a candidate, unlike for the shipped corpus');

  // The approval standard travels with the candidate, so the UI renders the same rule the route
  // enforces rather than recomputing it and risking the two disagreeing.
  assert.ok(Array.isArray(getRes.approval.checks));

  // This candidate passed the free gates but no agent has ever measured it, so approval is REFUSED.
  // 409, not 200: the request was understood, the state does not allow it. Enforced in the route
  // and not merely by a greyed-out button — a POST straight here would otherwise ship a skill with
  // no evidence it helps, which is the failure this whole layer exists to prevent.
  const approveRes = await fetch(`${base}/api/candidates/${candidate.id}/approve`, { method: 'POST' });
  assert.equal(approveRes.status, 409);
  const approveBody = await approveRes.json();
  assert.equal(approveBody.approval.canApprove, false);
  const failed = approveBody.approval.checks.filter((c) => !c.pass).map((c) => c.id);
  // Tier 3 is the load-bearing blocker: the free gates passed, so without this the candidate would
  // have shipped on structural checks alone.
  assert.ok(failed.includes('tier3'), 'an unmeasured skill cannot be approved');
  // The fixture also trips `advisory`, and that is worth stating rather than asserting around: the
  // advisory rubric is a deliberately higher bar for NEW candidates than for the shipped corpus
  // (30 of 35 existing skills exceed the token ceiling alone), so a minimal stub failing it is the
  // rule working, not a broken fixture.
  // The fixture also trips `advisory` and `gates-pass` (it ships no tests/, which Tests gate blocks on
  // for candidates). Both are the rules working rather than broken fixtures: the advisory rubric is
  // a deliberately higher bar for NEW candidates than the shipped corpus is held to, and a skill
  // with no test can never be measured, so it could never be approved anyway.
  assert.ok(failed.every((id) => ['tier3', 'advisory', 'gates-pass'].includes(id)), `unexpected blocker: ${failed}`);
  // And it stayed put rather than half-transitioning.
  const after = await (await fetch(`${base}/api/candidates/${candidate.id}`)).json();
  assert.equal(after.candidate.status, 'awaiting_review');
});

test('reject sets status and records the reason', async (t) => {
  const { server, base } = await startTestApp();
  const skillName = `ms-route-reject-${randomWord()}`;
  const candidate = awaitingReviewCandidate(skillName);
  t.after(() => { server.close(); cleanupCandidateGit(candidate); });

  const res = await fetch(`${base}/api/candidates/${candidate.id}/reject`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'not needed' }),
  });
  const body = await res.json();
  assert.equal(body.candidate.status, 'rejected');
  assert.equal(body.candidate.rejectionReason, 'not needed');
});

test('a 404 candidate id returns 404, not a crash', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());
  const res = await fetch(`${base}/api/candidates/does-not-exist`);
  assert.equal(res.status, 404);
});

test('schedules: GET, PATCH an unknown job 404s, PATCH a known job persists', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const listed = await (await fetch(`${base}/api/schedules`)).json();
  assert.ok('capture-ingest' in listed.schedules);

  const badPatch = await fetch(`${base}/api/schedules/not-a-job`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(badPatch.status, 404);
});

test('runs: POST run-now returns a runId immediately, GET run/log reflect the finished job', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const startRes = await fetch(`${base}/api/schedules/canary-monitor/run`, { method: 'POST' });
  assert.equal(startRes.status, 202);
  const { runId } = await startRes.json();
  assert.ok(runId);

  await new Promise((resolve) => setTimeout(resolve, 150));
  const runRes = await (await fetch(`${base}/api/runs/${runId}`)).json();
  assert.equal(runRes.run.status, 'success');

  const logRes = await fetch(`${base}/api/runs/${runId}/log`);
  const logText = await logRes.text();
  assert.match(logText, /starting "canary-monitor"/);
});

test('run cancellation is honestly unimplemented (501), not faked', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());
  const res = await fetch(`${base}/api/runs/whatever/cancel`, { method: 'POST' });
  assert.equal(res.status, 501);
});

test('Host header guard rejects a spoofed host even against the real app', async (t) => {
  // fetch()/undici treat Host as a forbidden header and silently ignore an override, so this
  // needs node:http directly to actually send a spoofed Host and prove the server-side guard —
  // not just the pure isAllowedHost() unit already covered in web-core.test.mjs.
  const { server } = await startTestApp();
  t.after(() => server.close());
  const port = server.address().port;

  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/health', headers: { Host: 'evil.example.com' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 400);
});

test('a session not yet labelled is reported differently from one labelled inconclusive', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());
  const d = await (await fetch(`${base}/api/sessions`)).json();
  for (const s of d.sessions || []) {
    if (s.outcome === 'success' || s.outcome === 'failure') continue;
    if (s.outcomeSignals) {
      // Looked at, nothing conclusive found.
      assert.match(s.reason, /inconclusive/i, `${s.sessionId} was labelled — say so`);
      assert.doesNotMatch(s.reason, /not labelled yet/i);
    } else {
      // Never looked at. Saying "could not be confirmed" here claims an investigation that never
      // happened, and hides that the fix is simply to run the job.
      assert.match(s.reason, /not labelled yet/i, `${s.sessionId} has no signals — it is queued, not judged`);
      assert.match(s.reason, /capture-ingest/, 'and it names the job that resolves it');
    }
  }
});

/**
 * A cluster row must carry the work it was grouped FROM. Without it the page asks a reviewer to
 * name a skill after `repo::Bash+Edit+Write` while the authoring model downstream receives the full
 * transcripts — the person making the judgement call sees strictly less than the model executing
 * it, which is how an unnameable queue happens.
 */
test('GET /api/clusters carries the evidence behind each group, not just its shape key', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const { clusters } = await (await fetch(`${base}/api/clusters`)).json();
  if (!clusters.length) return; // no successful sessions in this sandboxed run — nothing to exercise

  for (const c of clusters) {
    const ev = c.evidence;
    assert.ok(ev, `${c.clusterId} carries evidence`);
    assert.ok(ev.headline, 'a plain-language headline, not the shape key');
    assert.equal(ev.sessions.length, c.sessionIds.length, 'every clustered session is represented');
    for (const s of ev.sessions) {
      assert.ok(s.blurb || s.title, `${s.sessionId} says what it did`);
      assert.ok(Array.isArray(s.areas) && Array.isArray(s.commits));
    }
    // Held-back commands are COUNTED. A top-N list that silently truncated would read as
    // "everything they ran", which is the same failure this system exists to catch elsewhere.
    assert.equal(typeof ev.navigationCommands, 'number');
    assert.ok(ev.distinctCommands >= ev.topCommands.length);
    // "Shared" must mean every session, not merely somewhere in the group.
    for (const area of ev.sharedAreas) {
      assert.equal(ev.areas.find((a) => a.value === area)?.sessions, ev.sessions.length,
        `${area} claimed as shared must appear in all ${ev.sessions.length} sessions`);
    }
    // Nothing on this page may print a developer's home directory.
    for (const f of ev.topFiles) assert.doesNotMatch(f.value, /^\/(home|Users)\//);
  }
});

test('POST /api/clusters/author allows a SECOND, different-named skill from the same cluster', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());
  const { candidatePath } = await import('../lib/paths.mjs');
  const { rmSync } = await import('node:fs');
  const { randomWord } = await import('./corpus.mjs');

  const clusters = await (await fetch(`${base}/api/clusters`)).json();
  const target = clusters.clusters[0];
  if (!target) return; // no successful sessions in this sandboxed run — nothing to exercise

  const nameA = `ms-route-a-${randomWord()}`;
  const nameB = `ms-route-b-${randomWord()}`;
  let idA; let idB;
  try {
    const rA = await fetch(`${base}/api/clusters/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: target.clusterId, skillName: nameA }),
    });
    assert.equal(rA.status, 201);
    idA = (await rA.json()).candidate.id;

    // The same name again must still 409 — that is the one real duplicate.
    const rDup = await fetch(`${base}/api/clusters/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: target.clusterId, skillName: nameA }),
    });
    assert.equal(rDup.status, 409);

    // A DIFFERENT name from the SAME cluster must succeed — the behavior this change adds.
    const rB = await fetch(`${base}/api/clusters/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: target.clusterId, skillName: nameB }),
    });
    assert.equal(rB.status, 201, 'a second named skill from the same evidence must not be blocked');
    idB = (await rB.json()).candidate.id;

    const after = await (await fetch(`${base}/api/clusters`)).json();
    const row = after.clusters.find((c) => c.clusterId === target.clusterId);
    const names = row.candidates.map((c) => c.skillName).sort();
    assert.deepEqual(names, [nameA, nameB].sort(), 'both attempts are listed, not merged into one flag');
  } finally {
    if (idA) rmSync(candidatePath(idA), { force: true });
    if (idB) rmSync(candidatePath(idB), { force: true });
  }
});

test('GET /api/evals returns one stated row per skill, not only the ones with runs', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());
  const d = await (await fetch(`${base}/api/evals`)).json();
  const skills = await (await fetch(`${base}/api/skills`)).json();

  assert.ok(Array.isArray(d.states) && d.states.length, 'the state definitions are served with the data');
  assert.deepEqual(d.steps.map((s) => s.id), ['lift', 'regression']);
  // Every skill appears. A skill nobody measured is the most important row on this page; omitting
  // it would let an unevaluated library render as an evaluated one.
  assert.equal(d.rows.length, skills.skills.length);

  const ids = new Set(d.states.map((s) => s.id));
  for (const r of d.rows) {
    assert.ok(ids.has(r.state), `${r.skill} is in a defined state (${r.state})`);
    assert.ok(Array.isArray(r.runs));
    assert.ok(r.measuredRuns <= r.runCount);
    // Every state except confirmed must name its way out, or it is a label, not a process. The way
    // out is a COMMAND when one can work, and a REASON when it cannot: a skill with no tests would
    // be told to run `run-skill-test.mjs <skill>`, which exits "no lift tests" — a command that can
    // only fail is worse than none, because it reads as a broken tool rather than as missing work.
    if (r.state !== 'confirmed') {
      assert.ok(r.nextCommand || r.nextBlockedReason, `${r.skill} (${r.state}) names a next step`);
      assert.ok(!(r.nextCommand && r.nextBlockedReason), `${r.skill} names one way out, not two`);
    }
    // Ids, not duplicated run objects — one copy of a run, so the two views cannot disagree.
    for (const k of ['lift', 'regression']) {
      const id = r.latest[k];
      assert.ok(id === null || typeof id === 'string', `latest.${k} is an evalId or null`);
      if (id) assert.ok(r.runs.some((x) => x.evalId === id), 'the id resolves inside runs');
    }
  }
});

test('library-eval API: run history and a per-skill overlap series', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  // The state dir is per-test and empty, so this exercises the NO-HISTORY path — the state a fresh
  // install is in, and the one that must not read as "measured and fine".
  const runs = await (await fetch(`${base}/api/library-evals`)).json();
  assert.ok(Array.isArray(runs.runs), 'runs is always an array, never absent');

  const list = await (await fetch(`${base}/api/skills`)).json();
  const name = list.skills[0].name;
  const series = await (await fetch(`${base}/api/library-evals/overlap/${encodeURIComponent(name)}`)).json();
  assert.equal(series.skill, name);
  assert.deepEqual(series.points, [], 'no recorded runs yet');
  assert.equal(series.firstRecordedAt, null, 'absence stays null, never a fabricated date');
  assert.equal(series.delta, null, 'no trend can be stated from no history');

  // Now record one, and the same endpoints must reflect it.
  const { runLibraryEval } = await import('../lib/library-eval.mjs');
  await runLibraryEval({ log: () => {} });
  const after = await (await fetch(`${base}/api/library-evals`)).json();
  assert.equal(after.runs.length, 1);
  assert.equal(after.runs[0].firstRun, true, 'the first run is a baseline, not a clean bill');
  assert.equal(after.runs[0].perSkillRecorded, true);
  assert.equal(after.runs[0].nearest, undefined, 'the bulky per-skill map is not shipped in the list view');

  const series2 = await (await fetch(`${base}/api/library-evals/overlap/${encodeURIComponent(name)}`)).json();
  assert.equal(series2.points.length, 1);
  assert.ok(series2.firstRecordedAt, 'the series now knows when recording began');
  assert.equal(series2.delta, null, 'one point is still not a trend');
});

test('skills API: list, detail, file — and refuses path traversal', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const list = await (await fetch(`${base}/api/skills`)).json();
  assert.ok(list.skills.length > 0, 'the real .ai-shared/skills/ has entries');
  const sample = list.skills[0];
  assert.ok(sample.ownership, 'every skill carries ownership');
  assert.ok(['git', 'frontmatter', 'unknown'].includes(sample.ownership.ownerSource));
  assert.equal(typeof sample.health.rubric.total, 'number');

  const detail = await (await fetch(`${base}/api/skills/${sample.name}`)).json();
  assert.ok(Array.isArray(detail.tree) && detail.tree.length > 0);
  assert.ok(detail.evaluation.advisory.rows.length > 0);
  // The expanded detail carries the three test tiers + change history + revision.
  assert.ok('structure' in detail, 'gate 4 score joined into the detail');
  assert.ok(Array.isArray(detail.history), 'git-derived change history');
  // Every FILE node carries who last changed it, so the package explorer can show it without a
  // second round trip. Present-and-null is the "git has no answer" state and is meaningful; the
  // key missing entirely would let the client silently render nothing for a tracked file.
  const fileNodes = [];
  (function walk(nodes) { for (const n of nodes) (n.type === 'dir' ? walk(n.children || []) : fileNodes.push(n)); })(detail.tree);
  assert.ok(fileNodes.length > 0, 'the package has files');
  for (const n of fileNodes) assert.ok('lastChanged' in n, `${n.path} carries lastChanged`);
  const committed = fileNodes.filter((n) => n.lastChanged && !n.lastChanged.uncommitted);
  assert.ok(committed.length > 0, 'a committed skill has at least one file with git history');
  for (const n of committed) assert.ok(n.lastChanged.author && n.lastChanged.sha && n.lastChanged.date);
  assert.ok('tier3' in detail, 'tier 3 status present (null until an A/B is run)');
  assert.ok(Array.isArray(detail.nearest), 'detail carries nearest neighbours by description overlap');
  assert.ok('nearest' in sample, 'the list carries the single closest neighbour');
  assert.ok(sample.health && typeof sample.health.rubric.total === 'number', 'list carries health signals');
  assert.equal(typeof sample.revision, 'number', 'list carries the revision (commit count)');

  const file = await (await fetch(`${base}/api/skills/${sample.name}/file?path=SKILL.md`)).json();
  assert.match(file.content, /^---/);

  // The hole this endpoint was written to avoid: join() normalises, so containment must be explicit.
  for (const bad of ['../../../../../../etc/passwd', '/etc/passwd']) {
    const res = await fetch(`${base}/api/skills/${sample.name}/file?path=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, `${bad} must be refused, not served`);
  }
  assert.equal((await fetch(`${base}/api/skills/no-such-skill`)).status, 404);
  assert.equal((await fetch(`${base}/api/skills/${sample.name}/file`)).status, 400, 'missing path param');
});

test('skills API reports calibration, and keeps "no tests" distinct from "calibrated"', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  // write-regression-probe ships a test WITH committed known-good/known-bad fixtures.
  const withTests = await (await fetch(`${base}/api/skills/write-regression-probe`)).json();
  assert.ok(withTests.calibration, 'calibration is always present, never omitted');
  assert.ok(withTests.calibration.tests > 0);
  assert.equal(typeof withTests.calibration.allCalibrated, 'boolean');
  for (const r of withTests.calibration.results) {
    assert.equal(typeof r.test, 'string');
    assert.ok(['lift', 'probe'].includes(r.kind));
    // Discrimination is only measured when a test carries a negative fixture. Positive-only tests
    // (the default now) report it as null, not 0 — a positive-only ruler is unverified for
    // discrimination, not a ruler that discriminates on nothing.
    assert.ok(r.discriminatingChecks === null || typeof r.discriminatingChecks === 'number');
    assert.equal(typeof r.totalChecks, 'number');
  }

  // write-skill-contract ships no tests/ directory — and that must NOT read as calibrated. An
  // absence of evidence is not a clean result, and collapsing the two is how an unmeasured skill
  // starts looking checked.
  const noTests = await (await fetch(`${base}/api/skills/write-skill-contract`)).json();
  assert.equal(noTests.calibration.tests, 0);
  assert.notEqual(noTests.calibration.allCalibrated, true);
});

test('schedules API exposes pipeline ORDER and which job spends money', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const d = await (await fetch(`${base}/api/schedules`)).json();

  // Order is the fact the job grid hides: enabling a stage before the one that feeds it looks
  // configured and silently achieves nothing.
  assert.ok(Array.isArray(d.stages) && d.stages.length > 0);
  assert.deepEqual(d.stages.map((s) => s.n), [...d.stages.map((s) => s.n)].sort((a, b) => a - b));
  assert.equal(d.pipeline['capture-ingest'].stage, 1);
  assert.ok(d.pipeline.cluster.stage > d.pipeline['capture-ingest'].stage);
  assert.ok(d.pipeline.author.stage > d.pipeline.cluster.stage);

  // `author` makes model calls and `tier3-watch` queues live agent runs; they are the only jobs
  // that spend. If another one ever starts spending, this fails rather than letting the cost go
  // unlabelled in the UI. tier3-watch must say it spends nothing until its monthly cap is set.
  const spenders = Object.entries(d.pipeline).filter(([, v]) => v.spends).map(([k]) => k).sort();
  assert.deepEqual(spenders, ['author', 'tier3-watch']);
  assert.match(d.descriptions['tier3-watch'].note, /queues nothing until/);

  // Human review is a stage with no job, on purpose — no schedule can approve a skill.
  assert.ok(d.stages.some((s) => s.job === null), 'the human step is shown as a stage');

  // library-eval must not let a green run read as "the skills are good".
  assert.match(d.descriptions['library-eval'].note, /nothing static regressed/i);
  assert.match(d.descriptions['library-eval'].note, /does not re-run the empirical tests/i);
});

test('staged file edit: saves, reads back, and refuses a path outside the package', async (t) => {
  const { server, base } = await startTestApp();
  const skillName = `ms-edit-${randomWord()}`;
  const candidate = awaitingReviewCandidate(skillName);
  t.after(() => { server.close(); cleanupCandidateGit(candidate); });

  const put = await fetch(`${base}/api/candidates/${candidate.id}/file?path=SKILL.md`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: `---\nname: ${skillName}\n---\nedited by hand\n` }),
  });
  assert.equal(put.status, 200);

  const back = await (await fetch(`${base}/api/candidates/${candidate.id}/file?path=SKILL.md`)).json();
  assert.match(back.content, /edited by hand/);

  // The allowlist is the security boundary, not the UI. A review page that could write an arbitrary
  // path would be a browser-reachable write primitive aimed at the repo.
  for (const bad of ['../../../etc/passwd', '/etc/passwd', 'nested/deep/file.md']) {
    const res = await fetch(`${base}/api/candidates/${candidate.id}/file?path=${encodeURIComponent(bad)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'x' }),
    });
    assert.equal(res.status, 400, `${bad} must be refused`);
  }

  const files = await (await fetch(`${base}/api/candidates/${candidate.id}/files`)).json();
  assert.ok(files.files.includes('SKILL.md'));
});

test('staged package: create a folder, create a file in it, delete the folder recursively', async (t) => {
  const { server, base } = await startTestApp();
  const skillName = `ms-tree-${randomWord()}`;
  const candidate = awaitingReviewCandidate(skillName);
  t.after(() => { server.close(); cleanupCandidateGit(candidate); });

  // tests/ is created with the package. Tests gate still fails until something PARSEABLE is in it — an
  // empty folder is not coverage — but the reviewer has an obvious place to put one.
  const initial = await (await fetch(`${base}/api/candidates/${candidate.id}/files`)).json();
  assert.ok(initial.dirs.includes('tests'), 'tests/ exists even when empty');
  assert.equal(initial.skillName, skillName, 'the tree is rooted at the skill folder');

  const mk = await fetch(`${base}/api/candidates/${candidate.id}/dir`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'tests/fixtures' }),
  });
  assert.equal(mk.status, 201);

  await fetch(`${base}/api/candidates/${candidate.id}/file?path=tests/fixtures/note.md`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'x' }),
  });
  const withFile = await (await fetch(`${base}/api/candidates/${candidate.id}/files`)).json();
  assert.ok(withFile.files.includes('tests/fixtures/note.md'));

  // Deleting a folder takes its contents with it — that is the point, and why the UI confirms first.
  const del = await fetch(`${base}/api/candidates/${candidate.id}/path?path=tests/fixtures`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).kind, 'directory');
  const after = await (await fetch(`${base}/api/candidates/${candidate.id}/files`)).json();
  assert.ok(!after.files.includes('tests/fixtures/note.md'), 'the file inside went with the folder');
  assert.ok(!after.dirs.includes('tests/fixtures'));
});

test('delete refuses SKILL.md, traversal, and directories outside the package shape', async (t) => {
  const { server, base } = await startTestApp();
  const skillName = `ms-del-${randomWord()}`;
  const candidate = awaitingReviewCandidate(skillName);
  t.after(() => { server.close(); cleanupCandidateGit(candidate); });

  // A package without SKILL.md is not a skill — the gates would then report a schema failure for a
  // file the reviewer deleted rather than a defect in the draft.
  const skill = await fetch(`${base}/api/candidates/${candidate.id}/path?path=SKILL.md`, { method: 'DELETE' });
  assert.equal(skill.status, 400);

  // join() NORMALISES, so an un-contained delete would resolve cleanly OUT of staging.
  for (const bad of ['../../../tmp', '/tmp', 'nope']) {
    const res = await fetch(`${base}/api/candidates/${candidate.id}/path?path=${encodeURIComponent(bad)}`, { method: 'DELETE' });
    assert.equal(res.status, 400, `${bad} must be refused`);
  }

  // A directory that could never hold a file is not a directory this package may contain.
  const badDir = await fetch(`${base}/api/candidates/${candidate.id}/dir`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'assets/deep' }),
  });
  assert.equal(badDir.status, 400, 'nesting is allowed only under tests/');
});

test('an unserved-work row explains itself: verdict, the reasons that fired, and its evidence', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const dead = await (await fetch(`${base}/api/metrics/dead?kind=unservedWork`)).json();
  assert.ok(dead.unservedWork, 'the payload is { rows, corpus }, never a bare array');
  assert.ok(Array.isArray(dead.unservedWork.rows));
  // What the rows were derived FROM, stated once rather than recited per row.
  assert.equal(typeof dead.unservedWork.corpus.consideredSessions, 'number');
  assert.ok(Array.isArray(dead.unservedWork.corpus.harnessObservation.bySource));

  if (!dead.unservedWork.rows.length) return; // nothing captured on this machine — not a failure

  const row = dead.unservedWork.rows[0];
  assert.ok(['unserved', 'not-routed', 'excluded'].includes(row.verdict));
  // Support is three separate numbers. Merging sessions and days into one is the thing this
  // pipeline has repeatedly had to stop doing.
  assert.equal(typeof row.sessions, 'number');
  assert.equal(typeof row.days, 'number');
  assert.equal(typeof row.attributableSessions, 'number');
  // A skill-coverage match is a vocabulary proxy and the record says so, so no consumer can render
  // it as a measurement.
  assert.equal(row.coverageIsProxy, true);
  // An excluded row must name why. A lead must have nothing blocking it.
  const blocking = row.reasons.filter((r) => !r.advisory);
  if (row.verdict === 'excluded') assert.ok(blocking.length > 0, 'excluded rows name a blocking reason');
  else assert.equal(blocking.length, 0, 'a lead has no blocking reason');

  const d = await (await fetch(`${base}/api/metrics/unserved/${row.id}`)).json();
  assert.equal(d.evidence.length, row.sessionIds.length);
  for (const e of d.evidence) {
    assert.equal(typeof e.sessionId, 'string');
    // A session with no ticket or PR reports null rather than an invented summary.
    assert.ok(e.title === null || typeof e.title === 'string');
    assert.ok(['success', 'failure', 'unknown'].includes(e.outcome));
  }
  assert.equal(typeof d.successes, 'number');
  assert.ok(d.successes <= d.evidence.length);
  // Whether anything has already been done about it, so a handled row stops reading as untouched.
  assert.ok(Array.isArray(d.related));
  // The `caveats` array is GONE — every sentence in it is now a decided field on the row.
  assert.equal('caveats' in d, false);

  const missing = await fetch(`${base}/api/metrics/unserved/usw_does_not_exist`);
  assert.equal(missing.status, 404);
});

/**
 * The dashboard's widget-board layout, over real HTTP.
 *
 * The load-bearing assertion is the LAST one: the GET response ships the grid geometry the
 * validator uses. Without it the client would carry its own copy of the column counts, and the
 * first time the two disagreed the symptom would be items silently clamped on save — which reads
 * to a user as the board losing their arrangement rather than as a version mismatch.
 */
test('the dashboard layout saves, reloads, resets, and refuses a malformed payload', async (t) => {
  const { server, base } = await startTestApp();
  t.after(async () => {
    await fetch(`${base}/api/dashboard/layout`, { method: 'DELETE' });
    server.close();
  });

  const put = (body) => fetch(`${base}/api/dashboard/layout`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  // Never customised is an EMPTY layout, not a copy of the shipped arrangement — that is what
  // lets the frontend registry own the defaults without a migration every time one changes.
  await fetch(`${base}/api/dashboard/layout`, { method: 'DELETE' });
  const fresh = await (await fetch(`${base}/api/dashboard/layout`)).json();
  assert.deepEqual(fresh.layouts, {});
  assert.deepEqual(fresh.dismissed, []);

  const saved = await (await put({
    layouts: { lg: [{ i: 'unserved-work', x: 0, y: 0, w: 6, h: 7, minW: 3, minH: 4 }] },
    dismissed: ['capture-health'],
  })).json();
  assert.deepEqual(saved.layouts.lg[0], { i: 'unserved-work', x: 0, y: 0, w: 6, h: 7, minW: 3, minH: 4 });
  assert.deepEqual(saved.dismissed, ['capture-health']);

  const reread = await (await fetch(`${base}/api/dashboard/layout`)).json();
  assert.deepEqual(reread.layouts.lg, saved.layouts.lg, 'the arrangement survives a reload');

  const bad = await put({ layouts: { xl: [] } });
  assert.equal(bad.status, 400, 'a breakpoint the validator does not know is a client disagreement, not a coercion');

  const reset = await (await fetch(`${base}/api/dashboard/layout`, { method: 'DELETE' })).json();
  assert.deepEqual(reset.layouts, {});

  // The grid geometry rides along with every response so the client cannot disagree about it.
  for (const payload of [fresh, saved, reset]) {
    assert.deepEqual(payload.grid.breakpoints, ['lg', 'md', 'sm']);
    assert.equal(typeof payload.grid.columns.lg, 'number');
  }
});

/**
 * Motif clustering + the pre-author gates, over real HTTP.
 *
 * These seed their own corpus rather than relying on whatever the isolated state dir happens to
 * hold. The existing `/api/clusters/author` test above early-returns when there are no sessions,
 * which is honest but means it exercises nothing in a clean sandbox — the gate behaviour is exactly
 * the thing that must not be tested vacuously, because "no candidate was created" is the correct
 * outcome of both a working gate and a broken detector.
 */
/**
 * A fixture day, N days before NOW — never an absolute date.
 *
 * `detectAuthoringGroups` filters on `withinWindow(s, clustering.authoring.windowDays)`, a 30-day
 * window measured from `Date.now()`. These fixtures were pinned to literal days (2026-08-01/02),
 * which put them inside the window when they were written and silently outside it a month later:
 * the suite passed on 2026-08-31 and failed on 2026-09-01 with "the seeded session forms a
 * shape-key group", which points at clustering rather than at the calendar.
 *
 * This is the same class the skill tests already hit with pinned VERSION numbers, and the rule
 * there applies here: remove the class, do not reset the clock. A relative day cannot age out.
 * Callers keep their relative spacing (same day / one day apart), which is what the distinct-days
 * gate actually reads.
 */
function daysAgo(n) {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function motifSession(sessionId, { day, prompt, dir, sink }) {
  const at = (n) => `${day}T${String(9 + n).padStart(2, '0')}:00:00.000Z`;
  const bash = (command, n) => ({ type: 'step', ts: at(n), tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr: '' } });
  const write = (file_path, n) => ({ type: 'step', ts: at(n), tool_name: 'Write', tool_input: { file_path }, tool_response: {} });
  return {
    sessionId,
    repoName: 'route-test-repo',
    outcome: 'success',
    startedAt: at(0),
    endedAt: at(5),
    finalizedAt: at(5),
    stepCount: 6,
    turnCount: 1,
    prompt,
    steps: [
      bash(`grep -rn schedule ${dir}`, 0),
      write(`${dir}/thing.py`, 1),
      bash(sink, 2),
      write(`${dir}/other.py`, 3),
      bash(sink, 4),
      bash('git commit -m "PROJ-90001: route test"', 5),
    ],
  };
}

test('POST /api/clusters/motifs/author refuses a blocked cluster, and takes an override only with a written reason', async (t) => {
  const { server, base } = await startTestApp();
  const { saveSession, deleteSession } = await import('../lib/session-store/index.mjs');
  const { candidatePath } = await import('../lib/paths.mjs');
  const { rmSync } = await import('node:fs');

  // THREE sessions, same procedure, all on the SAME DAY. Three is deliberate: the day rule is graded
  // now — blocking from `hardBlockDaysAtSupport` (3) upward, a warning below it — because measured
  // across 62 live clusters the unconditional form refused exactly one cluster, and that cluster was
  // the PR review, the most transferable thing in the corpus. Several sessions crammed into one day
  // is still the strongest blob signal there is, and that is what this pins.
  // The distinct-days gate is off by default; this test pins its blocking form, so turn it on and put it back.
  const { patchConfigOverride } = await import('../lib/config.mjs');
  patchConfigOverride({ 'clustering.preAuthor.requireDistinctDays': true });
  const ids = [`route-motif-a-${randomHex(4)}`, `route-motif-b-${randomHex(4)}`, `route-motif-c-${randomHex(4)}`];
  await saveSession(motifSession(ids[0], {
    day: daysAgo(3), prompt: 'add a scheduler interval floor to the invoice job', dir: '/w/app/invoices', sink: 'pytest tests/',
  }));
  await saveSession(motifSession(ids[1], {
    day: daysAgo(3), prompt: 'add a scheduler interval floor to the invoice job settings', dir: '/w/app/invoices', sink: 'pytest tests/',
  }));
  await saveSession(motifSession(ids[2], {
    day: daysAgo(3), prompt: 'add a scheduler interval floor to the invoice job form', dir: '/w/app/invoices', sink: 'pytest tests/',
  }));
  t.after(async () => {
    patchConfigOverride({ 'clustering.preAuthor.requireDistinctDays': false });
    server.close();
    for (const id of ids) await deleteSession(id);
  });

  const listed = await (await fetch(`${base}/api/clusters/motifs`)).json();
  assert.ok(listed.clusters.length, 'the seeded sessions produce at least one motif cluster');
  assert.match(listed.calibrationNote, /not been validated/i, 'the detector states its own standing');
  const target = listed.clusters.find((c) => c.sessionIds.length > 2);
  assert.ok(target, 'the three same-procedure sessions cluster together');
  assert.equal(target.daySupport, 1, 'all three sessions fall on one day');
  assert.ok(target.preAuthor, 'every cluster carries its pre-author gate result inline');

  const name = `ms-window-route-${randomWord()}`;
  let candidateId;
  try {
    const blocked = await fetch(`${base}/api/clusters/motifs/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: target.clusterId, skillName: name }),
    });
    assert.equal(blocked.status, 422, 'a three-session one-afternoon pileup is not authored on its own');
    const body = await blocked.json();
    assert.ok(body.preAuthor.blocking.some((b) => b.id === 'distinct-days'),
      'the refusal names the check that blocked, not just "gates failed"');

    // A reason too short to be an argument is not an override.
    const tooShort = await fetch(`${base}/api/clusters/motifs/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clusterId: target.clusterId, skillName: name, override: { reason: 'ok' } }),
    });
    assert.equal(tooShort.status, 400, 'a stub reason is a refused override, not a server error');

    const allowed = await fetch(`${base}/api/clusters/motifs/author`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clusterId: target.clusterId,
        skillName: name,
        override: { reason: 'both sessions are the same invoice-scheduling procedure; authoring deliberately' },
      }),
    });
    assert.equal(allowed.status, 201, 'a written reason proceeds');
    const created = (await allowed.json()).candidate;
    candidateId = created.id;
    assert.equal(created.preAuthor.pass, false, 'the record keeps the failed gate result, not just the override');
    assert.match(created.preAuthorOverride.reason, /same invoice-scheduling procedure/);
    assert.deepEqual(created.preAuthorOverride.blockedBy.includes('distinct-days'), true,
      'the override records WHAT it overrode');
  } finally {
    if (candidateId) rmSync(candidatePath(candidateId), { force: true });
  }
});

test('POST /api/clusters/author refuses a one-session shape-key group before any model is paid', async (t) => {
  const { server, base } = await startTestApp();
  const { saveSession, deleteSession } = await import('../lib/session-store/index.mjs');

  // One session. The shape-key detector has always been able to offer this for on-demand authoring;
  // what changes is that authoring it now costs a written reason, because `occurrences: 1` from a
  // detector that requires 3 is a judgement call, not evidence of recurrence.
  const id = `route-shape-${randomHex(4)}`;
  await saveSession(motifSession(id, {
    day: daysAgo(2), prompt: 'one-off change nobody has made twice', dir: '/w/app/solo', sink: 'pytest tests/',
  }));
  t.after(async () => { server.close(); await deleteSession(id); });

  const { clusters } = await (await fetch(`${base}/api/clusters`)).json();
  const target = clusters.find((c) => c.sessionIds.includes(id));
  // Names the two ways this can fail, because the bare "forms a group" assertion sent a reader to
  // the clustering code when the actual cause was the fixture's date falling out of the window.
  assert.ok(target, 'the seeded session forms a shape-key group '
    + '(if this fails, check the fixture is inside clustering.authoring.windowDays before suspecting the detector)');

  const r = await fetch(`${base}/api/clusters/author`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clusterId: target.clusterId, skillName: `ms-shape-route-${randomWord()}` }),
  });
  assert.equal(r.status, 422);
  const body = await r.json();
  assert.ok(body.preAuthor.blocking.some((b) => b.id === 'support'), 'one session blocks on support');
  assert.match(body.error, /override/, 'the refusal tells the reader how to proceed deliberately');
});

/**
 * The review queue is a QUEUE. It used to fetch every candidate ever created — terminal `failed`
 * records included — while rendering "No candidates awaiting review" when empty.
 */
test('GET /api/candidates?scope=active drops finished history, and says how much it hid', async (t) => {
  const { server, base } = await startTestApp();
  const { candidatePath } = await import('../lib/paths.mjs');
  const { rmSync } = await import('node:fs');
  const skillName = `route-scope-${randomWord()}`;
  const dead = createCandidate({ skillName, clusterId: `c-${randomHex(4)}`, clusterKind: 'authoring' });
  transition(dead.id, 'failed', { failureReason: 'egress blocked' });
  t.after(() => { server.close(); rmSync(candidatePath(dead.id), { force: true }); });

  const all = await (await fetch(`${base}/api/candidates`)).json();
  const active = await (await fetch(`${base}/api/candidates?scope=active`)).json();

  assert.equal(all.scope, 'all', 'the default is unchanged, so no existing caller loses rows');
  assert.ok(all.candidates.some((c) => c.id === dead.id));
  assert.equal(active.scope, 'active');
  assert.ok(!active.candidates.some((c) => c.id === dead.id), 'a failed attempt is history, not work');
  assert.ok(active.totalIncludingHistory >= all.candidates.length,
    '"the queue is empty" and "everything here is history" must not look the same');
});

test('skills API: the detail carries the process contract, and its real-run check is its own route', async (t) => {
  const { server, base } = await startTestApp();
  t.after(() => server.close());

  const detail = await (await fetch(`${base}/api/skills/write-skill-contract`)).json();
  assert.equal(detail.contract.present, true);
  assert.equal(detail.contract.calibrated, true, 'every shipped contract is calibrated (check-contracts enforces it)');
  const happy = detail.contract.cases.find((c) => c.name === 'author-new-contract');
  assert.ok(happy.required.length > 0, 'the required commands reach the client');
  assert.ok('structure' in detail && !('gate4' in detail), 'the structure score travels under its name');

  const reality = await (await fetch(`${base}/api/skills/write-skill-contract/contract/reality`)).json();
  assert.ok(['accepted', 'partial', 'forbidden', 'unverifiable', 'no-data'].includes(reality.verdict));
  assert.equal((await fetch(`${base}/api/skills/no-such-skill/contract/reality`)).status, 404);
  assert.equal((await fetch(`${base}/api/skills/..%2F..%2Fetc/contract/reality`)).status, 404, 'a non-skill name never reaches a path');
});
