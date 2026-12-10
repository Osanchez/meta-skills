import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  syntheticCwdReason, evalRunReason, isEvalRun, partitionRealSessions, describeExclusion,
} from '../lib/session-provenance.mjs';
import { detectUnservedWork } from '../lib/unserved-work.mjs';
import { detectAuthoringGroups } from '../lib/cluster.mjs';

const TEST_CONFIG = { clustering: { authoring: { minOccurrences: 3, windowDays: 30 }, heal: { minFailures: 2, windowDays: 30 } } };

function sess({ id, repoName, synthetic = null, outcome = 'success', tools = ['Bash'] }) {
  const ts = new Date().toISOString();
  const record = {
    sessionId: id, repoName, outcome, startedAt: ts, finalizedAt: ts, stepCount: tools.length,
    steps: tools.map((tool_name, i) => ({ ts, tool_name, tool_use_id: `t${i}`, tool_input: { command: 'psql -c "SELECT 1"' }, tool_response: {} })),
  };
  if (synthetic) record.synthetic = synthetic;
  return record;
}

/**
 * The signal has to be the PATH, not the directory name. `bench/lib/worktree.mjs` labels a worktree
 * `<repo>-<condition>-<n>`, but that is a convention a future change can break; being under the
 * system temp dir is what a real checkout is never true of.
 */
test('a cwd under the system temp dir is an eval worktree, whatever it is called', () => {
  assert.equal(syntheticCwdReason(join(tmpdir(), 'skilltest-abc', 'web-app-noskill-1')), 'temp-worktree');
  assert.equal(syntheticCwdReason(join(tmpdir(), 'anything-at-all')), 'temp-worktree');
  assert.equal(syntheticCwdReason('/home/dev/web-app'), null);
  assert.equal(syntheticCwdReason(null), null);
});

test('an explicit bench env stamp wins over the path', () => {
  assert.equal(syntheticCwdReason('/home/dev/web-app', { METASKILLS_EVAL_RUN: 'eval-123' }), 'eval-run');
});

test('a capture-time stamp is authoritative; a name match is reported as INFERRED', () => {
  assert.deepEqual(evalRunReason(sess({ id: 'a', repoName: 'web-app', synthetic: 'temp-worktree' })),
    { reason: 'temp-worktree', inferred: false });
  // Backfill for the 43 sessions captured before the stamp existed. Inferred, and it says so: a
  // developer with a real directory called `foo-skill-1` is misclassified by it and must see why.
  assert.deepEqual(evalRunReason(sess({ id: 'b', repoName: 'web-app-noskill-1' })),
    { reason: 'eval-worktree-name', inferred: true });
  assert.deepEqual(evalRunReason(sess({ id: 'test-sess-x', repoName: 'web-app' })),
    { reason: 'test-fixture', inferred: true });
  assert.equal(evalRunReason(sess({ id: 'c', repoName: 'web-app' })), null);
});

test('a repo whose name merely CONTAINS skill is not an eval worktree', () => {
  // `-skill-<n>` is the label shape. Anything else is a real repo until proven otherwise, because a
  // false positive here silently deletes real evidence from every detector at once.
  assert.equal(isEvalRun(sess({ id: 'd', repoName: 'skills-service' })), false);
  assert.equal(isEvalRun(sess({ id: 'e', repoName: 'my-skill-repo' })), false);
  assert.equal(isEvalRun(sess({ id: 'f', repoName: 'web-app-skill-12' })), true);
});

test('the exclusion is reported, not silent', () => {
  const { real, excluded } = partitionRealSessions([
    sess({ id: 'r1', repoName: 'web-app' }),
    sess({ id: 'x1', repoName: 'web-app-noskill-1' }),
    sess({ id: 'x2', repoName: 'web-app-skill-1' }),
  ]);
  assert.equal(real.length, 1);
  assert.equal(excluded.length, 2);
  assert.match(describeExclusion(excluded), /2 sessions excluded from detection/);
  assert.equal(describeExclusion([]), null);
});

/**
 * The control arm of a Tier-3 A/B runs with NO skills installed by design, so every `noskill` trial
 * is a skill gap by construction. Measured before this filter: 8 of 16 gaps on the dashboard sat on
 * `*-noskill-*` repos — the benchmark was the pipeline's largest source of evidence for growing the
 * library it was measuring.
 */
test('eval worktrees never reach the detectors', async () => {
  const evalRuns = Array.from({ length: 4 }, (_, i) => sess({ id: `ev${i}`, repoName: 'web-app-noskill-1' }));
  const groups = await detectAuthoringGroups(evalRuns, TEST_CONFIG);
  assert.equal(groups.length, 0, 'four identical eval sessions must not become a cluster');
  assert.equal(groups.excludedEvalRuns, 4, 'and the count is carried, not dropped');
  assert.equal(detectUnservedWork(evalRuns).rows.length, 0);
});
