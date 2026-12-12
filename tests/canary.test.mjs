import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { reconcilePrs, scoreMergedSkill, checkMergedSkills } from '../lib/canary.mjs';
import {
  createCandidate, transition, getCandidate, listCandidates,
} from '../lib/candidates.mjs';
import { readNdjson } from '../lib/store.mjs';
import { saveSession, deleteSession } from '../lib/session-store/index.mjs';
import { AUDIT_LOG_PATH, candidatePath } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';
import { revisionsFor } from '../lib/skill-revisions.mjs';

function cleanupCandidate(id) {
  rmSync(candidatePath(id), { force: true });
}

function approvedCandidate(skillName, delivery = {}) {
  const candidate = createCandidate({ skillName, clusterId: `c-${randomHex(3)}`, clusterKind: 'authoring' });
  transition(candidate.id, 'authoring');
  transition(candidate.id, 'gated');
  transition(candidate.id, 'awaiting_review');
  return transition(candidate.id, 'approved', { delivery: { branchName: candidate.branchName, pushed: true, prUrl: null, ...delivery } });
}

function mergedCandidate(skillName, mergedAt) {
  const approved = approvedCandidate(skillName, { prUrl: `https://github.test/example-org/dev-tools/pull/${randomHex(2)}` });
  return transition(approved.id, 'merged', { mergedAt });
}

/** In-memory only — for scoreMergedSkill, a pure function that never touches the session store. */
function fakeSession({ skillName, outcome, finalizedAt = new Date().toISOString() }) {
  const sessionId = `canary-test-${randomHex(4)}`;
  const steps = skillName
    ? [{ ts: finalizedAt, tool_name: 'Skill', tool_use_id: 't0', tool_input: { skill: skillName }, tool_response: {} }]
    : [];
  return {
    sessionId, repoName: 'test-repo', outcome, finalizedAt,
    startedAt: finalizedAt, endedAt: finalizedAt, stepCount: steps.length, turnCount: 1, steps,
  };
}

/** Persisted via the real session-store router (whatever backend config.storage.backend names —
 *  sqlite by default), so checkMergedSkills's own loadFinalizedSessions() call actually sees it.
 *  Writing the finalized JSON straight to disk would only be visible to the `local` backend. */
async function seedSession(opts) {
  const record = fakeSession(opts);
  await saveSession(record);
  return record;
}

async function cleanupSessions(sessions) {
  for (const s of sessions) await deleteSession(s.sessionId);
}

const config = { canary: { minSamples: 3, failureRateThreshold: 0.5 } };

test('reconcilePrs: MERGED transitions the candidate to merged and records mergedAt + commit sha', (t) => {
  const skillName = `ms-test-canary-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName, { prUrl: 'https://github.test/example-org/dev-tools/pull/1' });
  t.after(() => cleanupCandidate(candidate.id));

  let args = null;
  // github_tool.py `get --json` shape: the raw GitHub REST pull object.
  const execGithub = (a) => { args = a; return JSON.stringify({ state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00.000Z', merge_commit_sha: 'abc123' }); };
  const result = reconcilePrs({ config: { delivery: { ghToken: 'tok' } }, execGithub });

  assert.deepEqual(args, ['-R', 'example-org/dev-tools', 'get', '1', '--json'], 'asks the PR\'s own repo, never the cwd default');

  assert.equal(result.merged, 1);
  const updated = getCandidate(candidate.id);
  assert.equal(updated.status, 'merged');
  assert.equal(updated.mergedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(updated.mergeCommitSha, 'abc123');
});

test('reconcilePrs: CLOSED (unmerged) transitions the candidate to failed', (t) => {
  const skillName = `ms-test-canary-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName, { prUrl: 'https://github.test/example-org/dev-tools/pull/2' });
  t.after(() => cleanupCandidate(candidate.id));

  const execGithub = () => JSON.stringify({ state: 'closed', merged: false, merged_at: null, merge_commit_sha: 'zzz' });
  const result = reconcilePrs({ config: { delivery: { ghToken: 'tok' } }, execGithub });

  assert.equal(result.closed, 1);
  assert.equal(getCandidate(candidate.id).status, 'failed');
});

test('reconcilePrs: still OPEN, or no PR yet, or no GH_TOKEN — left untouched and counted as skipped', (t) => {
  const withPr = approvedCandidate(`ms-test-canary-${randomHex(4)}`, { prUrl: 'https://github.test/pull/3' });
  const noPr = approvedCandidate(`ms-test-canary-${randomHex(4)}`, {});
  t.after(() => { cleanupCandidate(withPr.id); cleanupCandidate(noPr.id); });

  const execGithub = () => JSON.stringify({ state: 'open', merged: false, merged_at: null });
  const result = reconcilePrs({ config: { delivery: { ghToken: 'tok' } }, execGithub });

  assert.equal(getCandidate(withPr.id).status, 'approved', 'OPEN is not evidence of anything yet');
  assert.equal(getCandidate(noPr.id).status, 'approved', 'no PR to ask about at all');
  assert.ok(result.skipped >= 1);
});

test('scoreMergedSkill: fewer than minSamples post-merge invocations is insufficient_data, never a clean pass', () => {
  const skillName = `ms-test-score-${randomHex(4)}`;
  const candidate = { skillName, mergedAt: '2026-01-01T00:00:00.000Z' };
  const sessions = [
    fakeSession({ skillName, outcome: 'success', finalizedAt: '2026-01-02T00:00:00.000Z' }),
    fakeSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-03T00:00:00.000Z' }),
  ];

  const canary = scoreMergedSkill(candidate, sessions, config);
  assert.equal(canary.status, 'insufficient_data');
  assert.equal(canary.invocations, 2);
});

test('scoreMergedSkill: majority failures at/above minSamples is regressed; excludes pre-merge and unrelated sessions', () => {
  const skillName = `ms-test-score-${randomHex(4)}`;
  const otherSkill = `ms-test-other-${randomHex(4)}`;
  const candidate = { skillName, mergedAt: '2026-01-01T00:00:00.000Z' };
  const relevant = [
    fakeSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-02T00:00:00.000Z' }),
    fakeSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-03T00:00:00.000Z' }),
    fakeSession({ skillName, outcome: 'success', finalizedAt: '2026-01-04T00:00:00.000Z' }),
  ];
  const excluded = [
    fakeSession({ skillName, outcome: 'failure', finalizedAt: '2025-12-31T00:00:00.000Z' }), // pre-merge
    fakeSession({ skillName: otherSkill, outcome: 'failure', finalizedAt: '2026-01-05T00:00:00.000Z' }), // different skill
  ];
  const all = [...relevant, ...excluded];

  const canary = scoreMergedSkill(candidate, all, config);
  assert.equal(canary.invocations, 3);
  assert.equal(canary.failures, 2);
  assert.equal(canary.status, 'regressed');
});

test('scoreMergedSkill: a healthy majority-success skill is ok', () => {
  const skillName = `ms-test-score-${randomHex(4)}`;
  const candidate = { skillName, mergedAt: '2026-01-01T00:00:00.000Z' };
  const sessions = [
    fakeSession({ skillName, outcome: 'success', finalizedAt: '2026-01-02T00:00:00.000Z' }),
    fakeSession({ skillName, outcome: 'success', finalizedAt: '2026-01-03T00:00:00.000Z' }),
    fakeSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-04T00:00:00.000Z' }),
  ];

  const canary = scoreMergedSkill(candidate, sessions, config);
  assert.equal(canary.status, 'ok');
});

test('checkMergedSkills: persists canary on the candidate, opens exactly one heal candidate on regression, and does not re-flag an already-flagged skill', async (t) => {
  const skillName = `ms-test-heal-${randomHex(4)}`;
  const mergedAt = '2026-01-01T00:00:00.000Z';
  const candidate = mergedCandidate(skillName, mergedAt);
  const sessions = await Promise.all([
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-02T00:00:00.000Z' }),
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-03T00:00:00.000Z' }),
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-04T00:00:00.000Z' }),
  ]);
  const createdIds = [candidate.id];
  t.after(async () => {
    createdIds.forEach(cleanupCandidate);
    await cleanupSessions(sessions);
  });

  const first = await checkMergedSkills({ config });
  assert.equal(first.regressedNow, 1);
  assert.equal(first.healCreated, 1);

  const updated = getCandidate(candidate.id);
  assert.equal(updated.canary.status, 'regressed');
  assert.equal(updated.canary.invocations, 3);

  const healCandidates = listCandidates().filter((c) => c.clusterId === `canary::${skillName}`);
  assert.equal(healCandidates.length, 1);
  assert.equal(healCandidates[0].skillName, skillName);
  assert.equal(healCandidates[0].kind, 'bug_fixed');
  createdIds.push(healCandidates[0].id);

  // Re-run: still regressed, but must not create a second heal candidate or double-count.
  const second = await checkMergedSkills({ config });
  assert.equal(second.regressedNow, 0, 'already-flagged regression must not re-fire');
  assert.equal(second.healCreated, 0);
  const stillOne = listCandidates().filter((c) => c.clusterId === `canary::${skillName}`);
  assert.equal(stillOne.length, 1);
});

test('checkMergedSkills records an audit entry naming the merged candidate and the heal candidate it created', async (t) => {
  const skillName = `ms-test-audit-${randomHex(4)}`;
  const mergedAt = '2026-01-01T00:00:00.000Z';
  const candidate = mergedCandidate(skillName, mergedAt);
  const sessions = await Promise.all([
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-02T00:00:00.000Z' }),
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-03T00:00:00.000Z' }),
    seedSession({ skillName, outcome: 'failure', finalizedAt: '2026-01-04T00:00:00.000Z' }),
  ]);
  const createdIds = [candidate.id];
  t.after(async () => {
    createdIds.forEach(cleanupCandidate);
    await cleanupSessions(sessions);
  });

  await checkMergedSkills({ config });

  const heal = listCandidates().find((c) => c.clusterId === `canary::${skillName}`);
  createdIds.push(heal.id);

  const auditEntries = readNdjson(AUDIT_LOG_PATH).filter((e) => e.action === 'canary_regression_detected' && e.skillName === skillName);
  assert.equal(auditEntries.length, 1);
  assert.equal(auditEntries[0].candidateId, candidate.id);
  assert.equal(auditEntries[0].healCandidateId, heal.id);
});

test('scoreMergedSkill: window is [mergedAt, nextMergedAt); closed window is superseded and rev1 ignores rev3 sessions', () => {
  const skillName = `ms-test-win-${randomHex(4)}`;
  const t = (d) => `2026-01-${d}T00:00:00.000Z`;
  const cands = [
    { id: 'r1', skillName, status: 'merged', mergedAt: t('01') },
    { id: 'r2', skillName, status: 'merged', mergedAt: t('10') },
    { id: 'r3', skillName, status: 'merged', mergedAt: t('20') },
  ];
  const sessions = [
    ...['02', '03', '04'].map((d) => fakeSession({ skillName, outcome: 'failure', finalizedAt: t(d) })),
    fakeSession({ skillName, outcome: 'success', finalizedAt: t('12') }),
    ...['21', '22'].map((d) => fakeSession({ skillName, outcome: 'success', finalizedAt: t(d) })),
  ];
  const revs = revisionsFor(skillName, cands);
  const [s1, s2, s3] = cands.map((c, i) => scoreMergedSkill(c, sessions, config, revs[i]));

  assert.equal(s1.invocations, 3, 'rev1 only sees its own window');
  assert.equal(s1.status, 'superseded', 'closed window never reads regressed');
  assert.equal(s1.scoredStatus, 'regressed');
  assert.deepEqual(s1.revision, { generation: 1, of: 3 });
  assert.equal(s2.invocations, 1);
  assert.equal(s3.invocations, 2);
  assert.equal(s3.status, 'insufficient_data');
});

test('scoreMergedSkill: zero uses in an open window is untouched, distinct from insufficient_data', () => {
  const skillName = `ms-test-untouched-${randomHex(4)}`;
  const c = { id: 'u1', skillName, status: 'merged', mergedAt: '2026-01-01T00:00:00.000Z' };
  const [rev] = revisionsFor(skillName, [c]);
  assert.equal(scoreMergedSkill(c, [], config, rev).status, 'untouched');
  assert.equal(scoreMergedSkill(c, [], config).status, 'untouched');
});

test('checkMergedSkills: regression confined to a superseded revision raises no heal', async (t) => {
  const skillName = `ms-test-closed-${randomHex(4)}`;
  const first = mergedCandidate(skillName, '2026-01-01T00:00:00.000Z');
  const second = mergedCandidate(skillName, '2026-01-10T00:00:00.000Z');
  const sessions = await Promise.all(['02', '03', '04'].map((d) => (
    seedSession({ skillName, outcome: 'failure', finalizedAt: `2026-01-${d}T00:00:00.000Z` }))));
  t.after(async () => { cleanupCandidate(first.id); cleanupCandidate(second.id); await cleanupSessions(sessions); });

  const result = await checkMergedSkills({ config });
  assert.equal(result.healCreated, 0);
  assert.equal(getCandidate(first.id).canary.status, 'superseded');
  assert.equal(getCandidate(second.id).canary.status, 'untouched');
  assert.equal(listCandidates().filter((c) => c.clusterId === `canary::${skillName}`).length, 0);
});
