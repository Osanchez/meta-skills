import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compressPath, spineText, spineOf, redThenGreen, windowShape } from '../lib/window-shape.mjs';

/** A step the intent classifier will read as a shell run, with an optional failure. */
const bash = (command, failed = false) => ({
  type: 'step', ts: '2026-08-20T10:00:00.000Z', tool_name: 'Bash',
  tool_input: { command },
  tool_response: failed ? { stdout: '', stderr: 'FAILED' } : { stdout: 'ok', stderr: '' },
});
const edit = (file) => ({
  type: 'step', ts: '2026-08-20T10:00:00.000Z', tool_name: 'Edit',
  tool_input: { file_path: file }, tool_response: { filePath: file },
});
const win = (steps) => [{ startStep: 0, endStep: steps.length - 1 }, { steps }];

test('a repeated cycle renders as a cycle, not as a run-on', () => {
  const path = ['patch', 'explore', 'verify', 'diagnose', 'explore', 'verify', 'explore', 'verify', 'explore', 'verify'];
  const text = spineText(path);
  assert.match(text, /\(explore → verify\) ×3/);
  assert.ok(text.length < path.join(' → ').length, 'the compressed form must be shorter than the raw path');
});

test('adjacent duplicates collapse with a count', () => {
  assert.equal(spineText(['explore', 'explore', 'explore', 'verify']), 'explore ×3 → verify');
});

test('a path with no repetition is left alone', () => {
  assert.equal(spineText(['explore', 'patch', 'verify']), 'explore → patch → verify');
});

test('compressPath is total — it never drops or invents a subgoal', () => {
  for (const path of [
    ['a'], ['a', 'b'], ['a', 'a'], ['a', 'b', 'a', 'b', 'a', 'b'],
    ['a', 'b', 'c', 'a', 'b', 'c', 'd'], ['a', 'b', 'b', 'a', 'b', 'b'],
  ]) {
    const back = compressPath(path).flatMap((g) => Array(g.times).fill(g.block).flat());
    assert.deepEqual(back, path, `compressing ${path.join(',')} lost or invented a step`);
  }
});

test('the spine says WHICH subgoal failed, which a flat subgoalPath cannot', () => {
  const spine = spineOf(...win([
    edit('/repo/app/validator.py'),
    bash('pytest tests/test_validator.py', true),
    edit('/repo/app/validator.py'),
    bash('pytest tests/test_validator.py'),
  ]));
  const verifies = spine.filter((s) => s.subgoal === 'verify');
  assert.ok(verifies.length >= 2, 'both verification runs must appear in the spine');
  assert.equal(verifies[0].failed, true, 'the first verify failed');
  assert.equal(verifies[verifies.length - 1].failed, false, 'the last verify passed');
});

test('red-then-green is the fix-loop signature, and needs a failure BEFORE a pass', () => {
  assert.equal(redThenGreen([
    { subgoal: 'verify', failed: true }, { subgoal: 'verify', failed: false },
  ]), true);
  assert.equal(redThenGreen([
    { subgoal: 'verify', failed: false }, { subgoal: 'verify', failed: false },
  ]), false, 'never failing is not a fix loop');
});

test('a window that ends BROKEN is not red-then-green', () => {
  assert.equal(redThenGreen([
    { subgoal: 'verify', failed: true },
    { subgoal: 'verify', failed: false },
    { subgoal: 'verify', failed: true },
  ]), false, 'a failure after the last pass means the window ended broken, not recovered');
});

test('runners are normalised so a container exec reaches the same name as a bare run', () => {
  const a = windowShape(...win([edit('/r/x.py'), bash('podman exec app-tools pytest tests/x.py')]));
  const b = windowShape(...win([edit('/r/x.py'), bash('pytest tests/x.py')]));
  assert.deepEqual(a.runners, b.runners,
    'the container name is per-machine and must not fork the runner a reader sees');
});

test('a window that proved nothing says so LOUDLY — null, never an empty list', () => {
  const s = windowShape(...win([bash('grep -rn foo .'), bash('sed -n 1,40p a.py')]));
  assert.equal(s.runners, null);
  assert.equal(s.outcome.verified, false);
});

test('the four outcome flags are kept apart', () => {
  const s = windowShape(...win([edit('/r/x.py'), bash('pytest tests/x.py')]));
  assert.equal(s.outcome.changed, true);
  assert.equal(s.outcome.verified, true);
  assert.equal(s.outcome.delivered, false, 'running a test is not delivering');
  assert.equal(s.outcome.handedOff, false);
});

test('an empty window yields an empty spine rather than throwing', () => {
  assert.deepEqual(spineOf({ startStep: 0, endStep: -1 }, { steps: [] }), []);
  assert.deepEqual(windowShape(null, null).spine, []);
});

/**
 * The three verification states, which used to be two.
 *
 * A `verify` subgoal with no recognised runner rendered as "nothing was run to check this window",
 * directly under a spine that said `verify` — a flat contradiction on 46 of 152 live windows. A
 * verification the sink cannot NAME is still a verification.
 */
test('a window checked with an unnamed runner is not the same as one that ran nothing', () => {
  const checked = windowShape(...win([
    edit('/r/server.mjs'),
    bash('curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8095/api/health'),
  ]));
  const nothing = windowShape(...win([bash('grep -rn foo .'), bash('sed -n 1,40p a.py')]));

  assert.equal(nothing.runners, null);
  assert.equal(nothing.checkedWithoutRunner, null, 'a window that never verified has nothing to show');

  if (checked.verifiedInSpine && !checked.runners) {
    assert.ok(checked.checkedWithoutRunner?.length,
      'a verify step with no named runner must say WHAT it ran, not imply it ran nothing');
  }
});

test('a named runner suppresses the unnamed-runner state entirely', () => {
  const s = windowShape(...win([edit('/r/x.py'), bash('pytest tests/x.py')]));
  assert.ok(s.runners?.length);
  assert.equal(s.checkedWithoutRunner, null, 'the two states are exclusive');
});
