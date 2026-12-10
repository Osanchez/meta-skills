import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseTranscript, scoreTrajectory, parseTranscriptDSL, calibrateTrajectory } from '../bench/lib/trajectory.mjs';

const spec = (trajectory) => ({ name: 't', kind: 'lift', skillType: 'action', trajectory });

test('normaliseTranscript pulls triggers, a command stream, and text apart', () => {
  const t = normaliseTranscript(parseTranscriptDSL([
    'skill: ship-pr',
    '$ npx openskills read manage-stack-features',
    '$ git push',
    'tool: mcp__browser__click',
    '> In Review',
  ].join('\n')));
  assert.ok(t.triggered.has('ship-pr'));
  assert.ok(t.triggered.has('manage-stack-features'), 'openskills read is a trigger');
  assert.deepEqual(t.commands, ['npx openskills read manage-stack-features', 'git push', 'tool:mcp__browser__click']);
  assert.match(t.text, /In Review/);
});

test('a file write/edit enters the stream as "write <path>" / "edit <path>" — so a file-maker has a trajectory', () => {
  const t = normaliseTranscript(parseTranscriptDSL([
    'skill: report-view',
    'write: sqlscripts/views/readonly/view_widget_v1.sql',
    'edit: sqlscripts/views/readonly/view_widget_v1.sql',
  ].join('\n')));
  assert.deepEqual(t.commands, [
    'write sqlscripts/views/readonly/view_widget_v1.sql',
    'edit sqlscripts/views/readonly/view_widget_v1.sql',
  ]);
  // and a live Write tool call (tool_name/tool_input.file_path) normalises the same way
  const live = normaliseTranscript([{ tool_name: 'Write', tool_input: { file_path: 'a/b/spec.md' } }]);
  assert.deepEqual(live.commands, ['write a/b/spec.md']);
});

test('a file-maker contract can require a write PATH and forbid the wrong one', () => {
  const s = spec({ requiredCommands: [{ name: 'w', pattern: 'write .*views/readonly/' }], forbiddenCommands: [{ name: 'nomig', pattern: 'write .*migrations/' }] });
  assert.equal(scoreTrajectory(s, parseTranscriptDSL('write: views/readonly/view_x.sql')).status, 'pass');
  assert.equal(scoreTrajectory(s, parseTranscriptDSL('write: core/migrations/0001_x.py')).status, 'fail');
});

test('requiredCommands must appear IN ORDER — a subsequence, extras allowed', () => {
  const s = spec({ requiredCommands: [
    { name: 'a', pattern: 'git push' },
    { name: 'b', pattern: 'gh pr create' },
  ] });
  const good = parseTranscriptDSL('$ git status\n$ git push\n$ gh pr create');
  const reversed = parseTranscriptDSL('$ gh pr create\n$ git push');
  assert.equal(scoreTrajectory(s, good).status, 'pass');
  assert.equal(scoreTrajectory(s, reversed).status, 'fail', 'out of order fails');
});

test('forbiddenCommands fail the run if present anywhere', () => {
  const s = spec({ requiredCommands: [{ name: 'p', pattern: 'git push' }], forbiddenCommands: [{ name: 'main', pattern: 'push .*origin main' }] });
  assert.equal(scoreTrajectory(s, parseTranscriptDSL('$ git push origin feature')).status, 'pass');
  assert.equal(scoreTrajectory(s, parseTranscriptDSL('$ git push origin main')).status, 'fail');
});

test('mustTrigger / mustNotTrigger check what actually loaded', () => {
  const fire = spec({ mustTrigger: ['ship-pr'] });
  const noFire = spec({ mustNotTrigger: ['ship-pr'] });
  const loaded = parseTranscriptDSL('skill: ship-pr\n$ git push');
  const clean = parseTranscriptDSL('$ ls');
  assert.equal(scoreTrajectory(fire, loaded).status, 'pass');
  assert.equal(scoreTrajectory(fire, clean).status, 'fail');
  assert.equal(scoreTrajectory(noFire, loaded).status, 'fail');
  assert.equal(scoreTrajectory(noFire, clean).status, 'pass');
});

test('calibrateTrajectory: positive must pass, negative must fail', () => {
  const s = spec({ mustTrigger: ['x'], requiredCommands: [{ name: 'push', pattern: 'git push' }] });
  const cal = calibrateTrajectory(s, {
    positive: parseTranscriptDSL('skill: x\n$ git push'),
    negative: parseTranscriptDSL('$ ls'),
  });
  assert.equal(cal.calibrated, true);
  assert.equal(cal.positive.status, 'pass');
  assert.equal(cal.negative.status, 'fail');
});

test('calibrateTrajectory names a dead check the known-good trace does not satisfy', () => {
  const s = spec({ requiredCommands: [{ name: 'ghost', pattern: 'terraform apply' }] });
  const cal = calibrateTrajectory(s, { positive: parseTranscriptDSL('$ git push'), negative: null });
  assert.equal(cal.calibrated, false);
  assert.ok(cal.deadChecks.includes('ghost'), 'a required command absent from the positive is a dead check');
});

// (The trajectory `.test.md` format was retired — process/trajectory evals are single-file
// eval-contract.md now. contractHash order-sensitivity is covered in contract.test.mjs.)
