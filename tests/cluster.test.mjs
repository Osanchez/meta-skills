import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { writeJsonAtomic } from '../lib/store.mjs';
import { sessionFinalizedPath } from '../lib/paths.mjs';
import { shapeKey, detectAuthoringCandidates, detectAuthoringGroups, detectHealCandidates } from '../lib/cluster.mjs';
import { createCandidate } from '../lib/candidates.mjs';
import { randomHex } from './corpus.mjs';

const TEST_CONFIG = {
  clustering: {
    authoring: { minOccurrences: 3, windowDays: 30 },
    heal: { minFailures: 2, windowDays: 30 },
  },
};

function fakeSession({ repoName, tools, outcome, ageDays = 0 }) {
  const sessionId = `cluster-test-${randomHex(4)}`;
  const finalizedAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
  const steps = tools.map((tool_name, i) => ({ ts: finalizedAt, tool_name, tool_use_id: `t${i}`, tool_input: {}, tool_response: {} }));
  const record = { sessionId, repoName, outcome, finalizedAt, startedAt: finalizedAt, endedAt: finalizedAt, stepCount: steps.length, turnCount: 1, steps };
  writeJsonAtomic(sessionFinalizedPath(sessionId), record, { mode: 0o600 });
  return record;
}

function cleanup(sessions) {
  for (const s of sessions) rmSync(sessionFinalizedPath(s.sessionId), { force: true });
}

test('shapeKey groups by repo + distinct tool set, independent of step order', () => {
  const a = shapeKey({ repoName: 'repo1', steps: [{ tool_name: 'Bash' }, { tool_name: 'Edit' }] });
  const b = shapeKey({ repoName: 'repo1', steps: [{ tool_name: 'Edit' }, { tool_name: 'Bash' }] });
  assert.equal(a, b);
});

test('detectAuthoringCandidates surfaces a shape that recurs >= minOccurrences and ignores the rest', async () => {
  const repoName = `repo-${randomHex(3)}`;
  const recurring = Array.from({ length: 2 }, () => fakeSession({ repoName, tools: ['Bash', 'Edit'], outcome: 'success' }));
  const oneOff = fakeSession({ repoName, tools: ['Write'], outcome: 'success' });
  // No outcome gate: a session labelled failure (or unknown) is still work, and still counts.
  const failed = fakeSession({ repoName, tools: ['Bash', 'Edit'], outcome: 'failure' });
  const all = [...recurring, oneOff, failed];

  try {
    const candidates = await detectAuthoringCandidates(all, TEST_CONFIG);
    assert.equal(candidates.length, 1, 'only the recurring shape should surface');
    assert.equal(candidates[0].occurrences, 3, 'the failure-labelled session counts toward the threshold');
    assert.equal(candidates[0].repoName, repoName);
    assert.equal(candidates[0].kind, 'authoring');
  } finally {
    cleanup(all);
  }
});

test('detectAuthoringCandidates excludes sessions outside the clustering window', async () => {
  const repoName = `repo-${randomHex(3)}`;
  const inWindow = Array.from({ length: 3 }, () => fakeSession({ repoName, tools: ['Bash'], outcome: 'success' }));
  const stale = fakeSession({ repoName, tools: ['Bash'], outcome: 'success', ageDays: 90 });
  const all = [...inWindow, stale];

  try {
    const candidates = await detectAuthoringCandidates(all, TEST_CONFIG);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].occurrences, 3, 'the stale session must not count toward the threshold');
  } finally {
    cleanup(all);
  }
});

test('detectHealCandidates surfaces a recurring FAILURE shape, separate from authoring', () => {
  const repoName = `repo-${randomHex(3)}`;
  const failing = Array.from({ length: 2 }, () => fakeSession({ repoName, tools: ['Bash'], outcome: 'failure' }));
  const succeeding = fakeSession({ repoName, tools: ['Bash'], outcome: 'success' });
  const all = [...failing, succeeding];

  try {
    const candidates = detectHealCandidates(all, TEST_CONFIG);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].kind, 'heal');
    assert.equal(candidates[0].occurrences, 2);
  } finally {
    cleanup(all);
  }
});

test('detectHealCandidates below the failure threshold surfaces nothing', () => {
  const repoName = `repo-${randomHex(3)}`;
  const all = [fakeSession({ repoName, tools: ['Bash'], outcome: 'failure' })];
  try {
    assert.equal(detectHealCandidates(all, TEST_CONFIG).length, 0);
  } finally {
    cleanup(all);
  }
});

// ─── on-demand authoring ─────────────────────────────────────────────────────

test('detectAuthoringGroups returns EVERY successful shape, flagged against the threshold', async () => {
  // The gap this closes: at one developer's volume almost nothing reaches minOccurrences, so the
  // automatic path correctly proposes nothing while real clusters sit unused. Measured on a live
  // install: 4 successes, 4 distinct shapes, zero at 3.
  const sessions = [
    fakeSession({ repoName: 'r', tools: ['Bash'], outcome: 'success' }),
    fakeSession({ repoName: 'r', tools: ['Bash'], outcome: 'success' }),
    fakeSession({ repoName: 'r', tools: ['Edit'], outcome: 'success' }),
  ];
  const groups = (await detectAuthoringGroups(sessions, TEST_CONFIG)).filter((g) => g.repoName === 'r');

  assert.equal(groups.length, 2, 'both shapes are returned, not just qualifying ones');
  for (const g of groups) {
    assert.equal(g.meetsThreshold, false, 'neither reaches 3');
    assert.equal(g.minOccurrences, 3, 'the bar is reported alongside the count');
  }
  assert.equal(groups.find((g) => g.occurrences === 2).sessionIds.length, 2);
  cleanup(sessions);
});

test('the automatic path is a strict subset of the groups — the two cannot disagree', async () => {
  const sessions = [
    fakeSession({ repoName: 'r2', tools: ['Bash'], outcome: 'success' }),
    fakeSession({ repoName: 'r2', tools: ['Bash'], outcome: 'success' }),
    fakeSession({ repoName: 'r2', tools: ['Bash'], outcome: 'success' }),
    fakeSession({ repoName: 'r2', tools: ['Edit'], outcome: 'success' }),
  ];
  const groups = (await detectAuthoringGroups(sessions, TEST_CONFIG)).filter((g) => g.repoName === 'r2');
  const auto = (await detectAuthoringCandidates(sessions, TEST_CONFIG)).filter((g) => g.repoName === 'r2');

  // detectAuthoringCandidates is DERIVED from detectAuthoringGroups, so a future change to what a
  // cluster is cannot make the manual and automatic paths see different clusters.
  assert.equal(auto.length, 1);
  assert.equal(auto[0].occurrences, 3);
  assert.ok(groups.some((g) => g.clusterId === auto[0].clusterId && g.meetsThreshold));
  assert.equal(groups.filter((g) => g.meetsThreshold).length, auto.length);
  cleanup(sessions);
});

test('a manually authored candidate records that a human, not a detector, made the call', async () => {
  // `occurrences: 1` from a detector requiring 3 is judgement, not evidence of recurrence. A reader
  // of the review queue must be able to tell those apart.
  const manual = createCandidate({
    skillName: 'hand-picked', clusterId: 'authoring::r::Bash', clusterKind: 'authoring',
    sourceSessionIds: ['a'], trigger: 'manual', thresholdOverridden: true, occurrences: 1,
  });
  assert.equal(manual.trigger, 'manual');
  assert.equal(manual.thresholdOverridden, true);
  assert.equal(manual.occurrences, 1);
  // And the default stays honest for the automatic path.
  const auto = createCandidate({
    skillName: 'detected', clusterId: 'authoring::r::Edit', clusterKind: 'authoring', sourceSessionIds: ['b', 'c', 'd'],
  });
  assert.equal(auto.trigger, 'auto');
  assert.equal(auto.thresholdOverridden, false);
});
