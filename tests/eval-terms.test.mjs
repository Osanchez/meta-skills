/**
 * eval-terms.test.mjs — the plain-English layer must not be where an honest number turns friendly.
 *
 * The UI is the easiest place to launder an unmeasured result into a reassuring one, so the
 * sentences are asserted like any other reader: absence says absence, a floor effect says it cannot
 * detect, and a low run count says so out loud.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TERMS, explainLift, explainRegression } from '../web/app/src/evalTerms.js';
import { hardcodedMachinePaths } from '../lib/skill-eval.mjs';

test('an unmeasured regression never reads as a clean one', () => {
  const s = explainRegression(null);
  assert.match(s, /Not measured/i);
  assert.match(s, /absence of evidence/i);
  assert.doesNotMatch(s, /no (problem|effect|regression) (was )?found/i);
});

test('an all-weak-probe result says the experiment could not have detected a drop', () => {
  const s = explainRegression({
    casesMeasured: 2, outcomePassRateDelta: 0, runsPerCondition: 3,
    weakProbes: ['a__x', 'b__y'], contentRegressed: [], rawContentDelta: 0,
  });
  assert.match(s, /weak probe/i);
  assert.match(s, /could not have shown up/i);
});

test('a low run count is stated in the sentence, not left to the reader', () => {
  const s = explainRegression({
    casesMeasured: 1, outcomePassRateDelta: -0.5, runsPerCondition: 1,
    weakProbes: [], contentRegressed: ['a__x'], rawContentDelta: -2,
  });
  assert.match(s, /-50pp/);
  assert.match(s, /indicative, not a verdict/i);
  assert.match(s, /Content quality dropped/i);
});

test('unmeasured lift says so rather than reporting a zero', () => {
  assert.match(explainLift(null), /has not been measured/i);
  assert.match(explainLift({ liftMeasured: false }), /has not been measured/i);
});

test('every term carries both a short and a long definition', () => {
  for (const [id, t] of Object.entries(TERMS)) {
    assert.ok(t.label && t.short && t.long, `${id} is missing a label/short/long`);
    assert.ok(t.long.length > t.short.length, `${id}: the long form should actually explain more`);
  }
});

/**
 * The hardcoded-machine-path check. Pinned against the two shapes it must tell apart, because the
 * naive versions of this check are both useless: SKILL.md-only finds nothing, and all-prose flags
 * the registry table that documents the standard layout on purpose.
 */
test('a runnable command with a machine-specific path is flagged', () => {
  const md = ['```bash', 'ls /home/dev/projects/web-app', '```'].join('\n');
  assert.deepEqual(hardcodedMachinePaths(md), ['ls /home/dev/projects/web-app']);
  assert.equal(hardcodedMachinePaths('```bash\ncd /Users/someone/repo\n```').length, 1);
});

test('a path documented as a default in prose or a table is NOT flagged', () => {
  // The registry table is correct and useful: it publishes the standard developer layout. Only a
  // path an agent will RUN is a problem.
  const md = '| `web-app` | `/home/dev/projects/web-app` | https://... |\n'
    + 'The default layout lives under /home/dev/ on a typical workstation.';
  assert.deepEqual(hardcodedMachinePaths(md), []);
});

test('a comment inside a code fence is prose, not a command', () => {
  const md = ['```bash', '# /home/dev/... is the default; resolve instead', 'repo:path -- web-app', '```'].join('\n');
  assert.deepEqual(hardcodedMachinePaths(md), []);
});

test('the resolver call the check steers people toward is itself clean', () => {
  const md = ['```bash', 'REPO_PATH=$(node ~/dev-tools/scripts/repo-path.mjs web-app)', '```'].join('\n');
  assert.deepEqual(hardcodedMachinePaths(md), [], '~ is machine-independent and must not be flagged');
});
