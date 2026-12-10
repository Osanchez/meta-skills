/**
 * run-never-started.test.mjs — a run whose agent never launched must not read as a success.
 *
 * THE INCIDENT, 2026-08-31. A lift run of `bump-shared-lib` was submitted from the UI. Thirteen
 * seconds later the queue said `done`, the cost column was empty, and nothing anywhere said a word
 * about an error. What had actually happened: the systemd unit's PATH does not cover
 * `~/.local/bin`, so all six trials died on `spawnSync claude ENOENT` before an agent ever started.
 *
 * Four separate defects had to line up, and every one of them is the same shape — a silent no-op
 * producing a confident, plausible, wrong result, which is the bug class .claude/rules/metaskills.md
 * already names as this system's recurring failure:
 *
 *   1. `agentRan: !skipAgent` recorded INTENT, not fact, so six never-started trials counted as
 *      measurements — and `skill-eval-log` sums cost over `agentRan !== false`, so they became
 *      measurements that merely cost nothing.
 *   2. The session `end` record was an unconditional `status: 'success'`; it said `failed` only if
 *      something THREW, and a spawn failure returns a string rather than throwing.
 *   3. `tier3-runner` keys the queue entry on the child's EXIT CODE, which was 0.
 *   4. The queue's own error would have been `exit code 1` even had it fired — the useful sentence
 *      was in the eval log, which nothing joined against.
 *
 * These tests pin the contract at the seams rather than re-running the CLIs, which would need a
 * real agent. What is asserted is that the SHAPE of a not-started trial is distinguishable from
 * both a real trial and a deliberately skipped one, and that the consumers treat it correctly.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';
import { costPerRun } from '../lib/run-cost.mjs';

const readBench = (f) => readFileSync(join(APP_ROOT, 'bench', f), 'utf8');

test('the runners record whether the agent RAN, never whether it was meant to', () => {
  for (const f of ['run-skill-test.mjs', 'run-skill-regression.mjs']) {
    const src = readBench(f);
    assert.ok(!/agentRan: !skipAgent/.test(src),
      `${f}: agentRan must not be the intention \`!skipAgent\` — a failed spawn recorded true`);
    assert.match(src, /const agentRan = !skipAgent && agent\?\.started !== false/,
      `${f}: agentRan is the conjunction of "we tried" and "it started"`);
    // The two reasons an agent produced nothing mean opposite things about the run — one is a free
    // plumbing check, the other a broken install — so they are never collapsed into one flag.
    // Bound once (`const agentOutcome = …`) so the eval record and the step stream carry the same
    // value; the expression itself is what is pinned.
    assert.match(src, /agentOutcome(?::| =) skipAgent \? 'skipped' : \(agent\?\.started === false \? 'not-started' : 'ran'\)/,
      `${f}: skipped and not-started stay distinguishable`);
  }
});

test('a session where the agent never launched logs FAILED and exits non-zero', () => {
  for (const f of ['run-skill-test.mjs', 'run-skill-regression.mjs']) {
    const src = readBench(f);
    assert.match(src, /if \(notStarted\.length\) \{/, `${f}: not-started trials are collected`);
    assert.match(src, /status: 'failed', error/, `${f}: and end the session as failed, with a reason`);
    // Load-bearing: tier3-runner reads the EXIT CODE, so logging the failure without failing the
    // process would leave the queue entry saying `done` exactly as it did during the incident.
    assert.match(src, /process\.exitCode = 1/, `${f}: and fail the process, which is what the queue reads`);
  }
});

test('ENOENT is reported as a non-start, with the binary named and the fix stated', () => {
  const src = readFileSync(join(APP_ROOT, 'bench/lib/eval-harness.mjs'), 'utf8');
  // `spawnSync claude ENOENT` is technically accurate and operationally useless — it was the only
  // trace the incident left, and it named neither the resolved path nor what to do about it.
  assert.match(src, /could not start the agent: "\$\{bin\}" was not found on PATH/);
  assert.match(src, /BENCH_CLAUDE_BIN/, 'the message names the override that fixes it');
  assert.match(src, /started = e\.code !== 'ENOENT'/, 'and a non-start is flagged as one');
});

test('serve.sh resolves the claude binary, not just node', () => {
  const src = readFileSync(join(APP_ROOT, 'bin/serve.sh'), 'utf8');
  // The unit inherits a minimal PATH. serve.sh already knew that about node and had to learn it
  // about the agent CLI, which is what a Tier-3 run actually shells out to.
  assert.match(src, /resolve_claude\(\)/);
  assert.match(src, /export BENCH_CLAUDE_BIN=/);
  assert.match(src, /\$HOME\/\.local\/bin\/claude/, 'the common install location is searched');
  // Not fatal: the server does far more than Tier-3 runs.
  assert.match(src, /WARNING — could not find the 'claude' CLI/);
});

/**
 * The consumer half. A not-started trial must not reach the cost average at all — not as a priced
 * trial, and not as an "unpriced" one either, because unpriced means "it ran and we could not read
 * the price" and this did not run.
 */
test('a not-started trial contributes to no average and is not counted as unpriced work', () => {
  const sessions = [{
    skill: 'a', kind: 'lift', model: null,
    trials: [
      // Shaped exactly like the six from the incident: agentRan false, an error, no usage.
      { skill: 'a', kind: 'lift', agentRan: false, agentOutcome: 'not-started', usage: null,
        agentError: 'could not start the agent: "claude" was not found on PATH.' },
      { skill: 'a', kind: 'lift', agentRan: false, agentOutcome: 'not-started', usage: null,
        agentError: 'could not start the agent: "claude" was not found on PATH.' },
    ],
  }];
  const c = costPerRun({ skill: 'a', kind: 'lift', readSessions: () => sessions });
  assert.equal(c.basis, 'none', 'nothing was measured, so there is no figure');
  assert.equal(c.costPerRunUsd, null);
  assert.equal(c.trials, 0);
  assert.equal(c.unpricedTrials, 0,
    'not "two trials we could not price" — two trials that never happened');
});
