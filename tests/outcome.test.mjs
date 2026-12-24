import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inSessionOutcome, combineOutcome, classifyTestOutput } from '../lib/outcome.mjs';

function sessionWith(steps) {
  return { sessionId: 'x', steps };
}

test('inSessionOutcome detects a failing test command from output markers', () => {
  const session = sessionWith([
    { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: '', stderr: '3 failing\nAssertionError: expected 1 to equal 2' } },
  ]);
  assert.equal(inSessionOutcome(session), 'failure');
});

test('inSessionOutcome detects a passing test command from output markers', () => {
  const session = sessionWith([
    { tool_name: 'Bash', tool_input: { command: 'pytest' }, tool_response: { stdout: '5 passed in 0.4s', stderr: '' } },
  ]);
  assert.equal(inSessionOutcome(session), 'success');
});

test('inSessionOutcome is unknown when no recognizable test command ran', () => {
  const session = sessionWith([
    { tool_name: 'Bash', tool_input: { command: 'ls -la' }, tool_response: { stdout: 'file1\nfile2', stderr: '' } },
  ]);
  assert.equal(inSessionOutcome(session), 'unknown');
});

test('inSessionOutcome takes the last run: a pass followed by a failure is a failure', () => {
  const session = sessionWith([
    { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: '2 passed', stderr: '' } },
    { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: '', stderr: '1 failing' } },
  ]);
  assert.equal(inSessionOutcome(session), 'failure');
});

test('combineOutcome: explicit feedback always wins', () => {
  assert.equal(combineOutcome({ explicitFeedback: 'down', inSession: 'success' }), 'failure');
  assert.equal(combineOutcome({ explicitFeedback: 'up', inSession: 'failure' }), 'success');
});

test('combineOutcome: the in-session verdict is the only automatic signal', () => {
  assert.equal(combineOutcome({ inSession: 'success' }), 'success');
  assert.equal(combineOutcome({ inSession: 'failure' }), 'failure');
});

test('combineOutcome: falls through to unknown when nothing is definitive', () => {
  assert.equal(combineOutcome({ inSession: 'unknown' }), 'unknown');
  assert.equal(combineOutcome({}), 'unknown');
});

test('classifyTestOutput reads structured summaries, not words that appear in test names', () => {
  // Regression: the old word-list matched "failing" inside a PASSING test's own name —
  // "# Subtest: detects a failing test command" / "ok 13 - …" — and labelled the session a failure.
  assert.equal(classifyTestOutput('# Subtest: detects a failing test command\nok 13 - detects a failing test command\n# fail 0\n'), 'success');
  assert.equal(classifyTestOutput('# tests 184\n# pass 180\n# fail 0\n'), 'success');
  assert.equal(classifyTestOutput('# tests 184\n# pass 179\n# fail 1\n'), 'failure');
  assert.equal(classifyTestOutput('tests/x.py::test_a FAILED [ 94%]\n'), 'failure');
  assert.equal(classifyTestOutput('=== 1 failed, 12 passed in 3.4s ==='), 'failure');
  assert.equal(classifyTestOutput('=== 12 passed in 3.4s ==='), 'success');
  assert.equal(classifyTestOutput('not ok 4 - something\n'), 'failure');
  // Inconclusive stays inconclusive rather than guessing.
  assert.equal(classifyTestOutput('....... [100%]'), null);
  assert.equal(classifyTestOutput('note: Error: handling is documented'), null);
});

test('inSessionOutcome takes the LAST verdict — run, fail, fix, pass is a success', () => {
  // Development is iterative. "Any failure anywhere" labelled a real session with 34 passing runs
  // and 7 failing ones as a failure, and since clustering only draws candidates from
  // outcome === 'success', that one rule starved the pipeline of every candidate.
  const step = (cmd, out) => ({ tool_name: 'Bash', tool_input: { command: cmd }, tool_response: { stdout: out } });
  const fail = step('node --test x', '# fail 2\n');
  const pass = step('node --test x', '# fail 0\n');

  assert.equal(inSessionOutcome({ steps: [fail, fail, pass] }), 'success', 'ended green');
  assert.equal(inSessionOutcome({ steps: [pass, pass, fail] }), 'failure', 'ended red');
  assert.equal(inSessionOutcome({ steps: [step('ls', 'nothing')] }), 'unknown', 'no test command at all');
  assert.equal(inSessionOutcome({ steps: [step('node --test x', '..... [100%]')] }), 'unknown', 'ran tests, said nothing conclusive');
});

test('inSessionOutcome reads a python -m unittest run after a cd prefix, like pytest', () => {
  const cmd = 'cd docs/benchmark/xl/fixture/service && python3 -m unittest discover -s tests';
  const ran = (stderr) => sessionWith([{ tool_name: 'Bash', tool_input: { command: cmd }, tool_response: { stdout: '', stderr } }]);
  assert.equal(inSessionOutcome(ran('..\n----\nRan 2 tests in 0.001s\n\nOK\n')), 'success');
  assert.equal(inSessionOutcome(ran('F.\nRan 2 tests in 0.002s\n\nFAILED (failures=1)\n')), 'failure');
});

const ranWithCode = (command, exit_code, stdout = '') =>
  sessionWith([{ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout, stderr: '', exit_code } }]);

test('inSessionOutcome falls back to the exit code when the text is inconclusive', () => {
  assert.equal(inSessionOutcome(ranWithCode('npm test', 0, 'done')), 'success');
  assert.equal(inSessionOutcome(ranWithCode('npm test', 1, 'done')), 'failure');
  assert.equal(inSessionOutcome(ranWithCode('ls', 0)), 'unknown', 'not a test command');
  assert.equal(inSessionOutcome(ranWithCode('npm test', 0, '2 failed')), 'failure', 'conclusive text wins over the code');
  for (const code of [undefined, null, '0']) assert.equal(inSessionOutcome(ranWithCode('npm test', code)), 'unknown', `exit_code ${code}`);
});

test('inSessionOutcome uses the exit code when the whole command is one test run', () => {
  for (const command of [
    'CI=1 npm test 2>&1', 'npm test 2>&1', 'CI=1 NAME="a b" npm test -- --grep x', 'npx jest src', 'npx --yes mocha',
    'python3 -m pytest -q', 'uv run pytest', 'python3 -m unittest discover -s tests', 'node --test tests/a.test.mjs',
  ]) {
    assert.equal(inSessionOutcome(ranWithCode(command, 0)), 'success', command);
    assert.equal(inSessionOutcome(ranWithCode(command, 1)), 'failure', command);
  }
});

test('inSessionOutcome ignores an exit code that may not be the test run\'s own', () => {
  for (const command of [
    'npm test | tail', 'npm test || true', 'npm test; echo done', 'npm test\necho done', 'npm test &', 'npm test & wait',
    'npm test 2>&1 | tail', 'npm test 2>&1 &', 'cd x && npm test', 'npm test && git push',
    'rg "npm test" README.md', 'git commit -m "fix npm test"', 'echo npm test', 'CI=1 echo npm test',
  ]) {
    assert.equal(inSessionOutcome(ranWithCode(command, 0)), 'unknown', command);
    assert.equal(inSessionOutcome(ranWithCode(command, 1)), 'unknown', command);
  }
});

test('labelSession judges the steps it is given and leaves the stored steps alone', async () => {
  const { labelSession } = await import('../lib/outcome.mjs');
  const { getSession, saveSession } = await import('../lib/session-store/index.mjs');
  const own = [{ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a', stderr: '' } }];
  const at = '2026-01-01T00:00:00.000Z';
  await saveSession({ sessionId: 'label-steps', repoName: 'demo', startedAt: at, endedAt: at, finalizedAt: at, outcome: 'unknown', steps: own });

  assert.deepEqual(await labelSession('label-steps'), { labeled: true, outcome: 'unknown' });
  const folded = [...own, ...ranWithCode('npm test', 1).steps];
  assert.deepEqual(await labelSession('label-steps', { steps: folded }), { labeled: true, outcome: 'failure' });
  const stored = await getSession('label-steps');
  assert.equal(stored.outcome, 'failure');
  assert.equal(stored.steps.length, 1, 'the folded steps are not written back');
});

test('finalConclusiveRun honours the span and matches inSessionOutcome on the full span', async () => {
  const { finalConclusiveRun } = await import('../lib/outcome.mjs');
  const step = (cmd, out) => ({ tool_name: 'Bash', tool_input: { command: cmd }, tool_response: { stdout: out } });
  const steps = [step('node --test x', '# fail 0\n'), step('ls', 'x'), step('node --test x', '# fail 3\n'), step('node --test x', '..... [100%]')];
  assert.equal(finalConclusiveRun(steps), 'failure', 'inconclusive trailing run is skipped');
  assert.equal(finalConclusiveRun(steps), inSessionOutcome({ steps }));
  assert.equal(finalConclusiveRun(steps, 0, 1), 'success', 'span ends before the failing run');
  assert.equal(finalConclusiveRun(steps, 1, 1), null, 'no test command in the span');
  assert.equal(finalConclusiveRun([]), null);
});
