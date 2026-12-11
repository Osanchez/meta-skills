import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isVerificationTarget, INTENTS, verbIntent, stepIntent, collapseIntents, segmentSubgoals, sessionEnvelope, eligibility, SUBGOALS,
} from '../lib/intents.mjs';
import { commandVerbs } from '../lib/cluster-evidence.mjs';

const deps = { commandVerbs };
const bash = (command, stderr = '') => ({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });

/**
 * The rule the whole module exists to enforce: `git status` and `git checkout` are primitives any
 * competent model already emits. They may appear inside a procedure; they may never BE one.
 */
test('git state-looks and git atoms are typed apart, and neither is a procedure', () => {
  assert.equal(verbIntent('git status'), INTENTS.VCS_INSPECT);
  assert.equal(verbIntent('git diff'), INTENTS.VCS_INSPECT);
  assert.equal(verbIntent('git log'), INTENTS.VCS_INSPECT);
  assert.equal(verbIntent('git checkout'), INTENTS.VCS_MUTATE);
  assert.equal(verbIntent('git commit'), INTENTS.VCS_MUTATE);
  assert.equal(verbIntent('echo'), INTENTS.PLUMBING);
  assert.equal(verbIntent('pwd'), INTENTS.PLUMBING);
});

test('verbs map to the intent that matters, not to the binary', () => {
  assert.equal(verbIntent('pytest'), INTENTS.TEST);
  assert.equal(verbIntent('npm run ms:selftest'), INTENTS.TEST);
  assert.equal(verbIntent('ruff'), INTENTS.TEST);
  assert.equal(verbIntent('npm run build'), INTENTS.BUILD);
  assert.equal(verbIntent('podman exec web-app-dev'), INTENTS.RUN);
  assert.equal(verbIntent('systemctl restart metaskills'), INTENTS.DEPLOY);
  assert.equal(verbIntent('gh pr create'), INTENTS.DELIVER);
  assert.equal(verbIntent('python jira_tool.py'), INTENTS.DELIVER);
  assert.equal(verbIntent('grep'), INTENTS.SEARCH);
  assert.equal(verbIntent('cat'), INTENTS.READ);
});

test("a Bash call's intent is its most significant command, not its first", () => {
  // `grep x && pytest` is a test run that happened to grep first. Taking the head would file the
  // most informative thing a session did under "search".
  assert.equal(stepIntent(bash('grep -rn foo . && pytest tests/'), deps).intent, INTENTS.TEST);
  assert.equal(stepIntent(bash('git status && git diff'), deps).intent, INTENTS.VCS_INSPECT);
});

test('plumbing is dropped and repeated intents collapse into one run carrying its length', () => {
  const steps = [bash('echo hi'), bash('grep a'), bash('grep b'), bash('grep c'), bash('pytest')];
  const runs = collapseIntents(steps, deps);
  assert.deepEqual(runs.map((r) => r.intent), [INTENTS.SEARCH, INTENTS.TEST]);
  assert.equal(runs[0].count, 3, 'the run length is kept — it is the cost signal, not noise');
});

/**
 * `|fragment| = 1` is the brief's hard rule and the one that keeps the library clean: one command
 * is a tool call. A session that only looked at VCS state has no procedure in it at any length.
 */
test('the eligibility gate rejects state-looks, single fragments, and work that proved nothing', () => {
  const onlyLooking = sessionEnvelope({ steps: [bash('git status'), bash('git diff'), bash('git log')] }, deps);
  const gate = eligibility(onlyLooking);
  assert.equal(gate.eligible, false);
  assert.match(gate.reasons.join(' '), /only inspect intents/);

  const oneFragment = eligibility(sessionEnvelope({ steps: [bash('pytest')] }, deps));
  assert.equal(oneFragment.eligible, false);
  assert.match(oneFragment.reasons.join(' '), /fewer than 3 intent fragments/);

  const readOnly = eligibility(sessionEnvelope({
    steps: [bash('grep a'), bash('cat b'), { tool_name: 'Read', tool_input: { file_path: 'x.py' } }, bash('ls')],
  }, deps));
  assert.equal(readOnly.eligible, false, 'a read-heavy research session distils no procedure');
});

test('a change-then-prove session is eligible and its loop-closing facets are recorded', () => {
  const env = sessionEnvelope({
    steps: [
      bash('grep -rn createView web-app/'),
      { tool_name: 'Edit', tool_input: { file_path: '/home/dev/web-app/billing/views.py' } },
      bash('pytest tests/test_views.py'),
      bash('git commit -m "PROJ-1: fix"'),
    ],
  }, deps);
  assert.equal(eligibility(env).eligible, true);
  assert.equal(env.changed, true);
  assert.equal(env.verified, true);
  assert.equal(env.delivered, true);
  assert.deepEqual(env.subgoalPath, [SUBGOALS.EXPLORE, SUBGOALS.PATCH, SUBGOALS.VERIFY, SUBGOALS.DELIVER]);
});

/**
 * error → diagnosis → fix → re-verify is the single most valuable pattern to capture, and it is
 * invisible at the command level: the same `grep` is exploration before a failure and diagnosis
 * after one.
 */
test('exploration after a failed verify is typed as diagnosis, and recovery is detected', () => {
  const env = sessionEnvelope({
    steps: [
      { tool_name: 'Write', tool_input: { file_path: 'a/x.py' } },
      bash('pytest tests/', 'E   AssertionError'),
      bash('grep -rn AssertionError tests/'),
      { tool_name: 'Edit', tool_input: { file_path: 'a/x.py' } },
      bash('pytest tests/'),
    ],
  }, deps);
  assert.ok(env.subgoalPath.includes(SUBGOALS.DIAGNOSE), 'the post-failure look is diagnosis, not exploration');
  assert.equal(env.recovered, true);
});

test('unittest is a test runner like pytest, so `python3 -m unittest discover` is a verification', () => {
  assert.equal(verbIntent('unittest'), INTENTS.TEST);
  assert.equal(isVerificationTarget('unittest'), true);
  assert.equal(isVerificationTarget('python3 -m unittest discover -s tests'), true);
});
