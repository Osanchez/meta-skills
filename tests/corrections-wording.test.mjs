import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCorrection } from '../lib/corrections.mjs';

// Labelled fixtures for the correction wording (decisions.md, T1).
const CORRECTIONS = [
  // flat negation
  "no, that's wrong",
  "No. That's not what I asked",
  "that's not what I asked for",
  'nope, not like that',
  'no, use the staging DB',
  'actually, that is incorrect',
  // undo
  'undo',
  'undo that',
  'revert that',
  'please revert the change',
  'put it back',
  'can you put that back?',
  'roll back the last change',
  'actually, undo the last commit',
  // wrong target
  'wrong file',
  "that's the wrong file",
  'not that function',
  'not that one, the other one',
  'you edited the wrong file',
  // broke something
  'you broke the tests',
  'that broke the build',
  "you've broken the login page",
  'it broke the CLI',
  // stop and redo
  'stop, do it the other way',
  'stop',
  'stop doing that',
  'try it again, differently',
  // repeated instructions
  'I said use pnpm',
  'again, use tabs',
  'I told you to keep the old API',
  'as I said, no new dependencies',
  'instead, use yarn',
  "don't touch the config",
];

const NON_CORRECTIONS = [
  // politeness
  'no problem',
  'no worries',
  "no thanks, that's all",
  'no rush',
  'no need, thanks',
  "don't worry about it",
  'never mind, that is fine',
  'looks good',
  'thanks, carry on',
  'ok',
  'yes please',
  // actually as addition
  'actually, also add a test',
  'actually, can you also update the docs',
  // questions
  'is that wrong?',
  'why did you revert that?',
  'did you break the tests?',
  'what does the wrong-file error mean?',
  'how do I undo a git commit?',
  // requests that mention the words
  'please add a test for the wrong-input case',
  'write a revert command for the CLI',
  'add a check that rejects the wrong file type',
  'the error message says wrong password, can you improve it?',
  // code and log text
  'TypeError: wrong argument type at line 3',
  'Error: ENOENT no such file or directory',
  "assert.equal(result, 'wrong'); // error path",
  'const wrong = new Error("bad")',
  '2026-12-11 ERROR wrong schema in migration',
  'Traceback (most recent call last):',
  // the agent's own text
  "I'll revert the change now.",
  "I've fixed the wrong import.",
  'Done. I undid the edit.',
  'Let me stop the server and rerun the tests.',
  "Here's the diff after the revert.",
];

test('fixture sets are large enough', () => {
  assert.ok(CORRECTIONS.length >= 25);
  assert.ok(NON_CORRECTIONS.length >= 25);
});

test('every correction fixture is flagged', () => {
  const missed = CORRECTIONS.filter((t) => classifyCorrection(t) === null);
  assert.deepEqual(missed, []);
});

test('no non-correction fixture is flagged', () => {
  const flagged = NON_CORRECTIONS.filter((t) => classifyCorrection(t) !== null).map((t) => [t, classifyCorrection(t)]);
  assert.deepEqual(flagged, []);
});
