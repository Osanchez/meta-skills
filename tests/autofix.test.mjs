/**
 * autofix.test.mjs — the agent revision pass, exercised without calling a model.
 *
 * The properties worth pinning are the honest ones: it writes only the staged copy, and it
 * RE-MEASURES rather than trusting the model's claim to have fixed things.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { autofixCandidate, buildAutofixMessages, autofixMessagesFor } from '../lib/autofix.mjs';
import { createCandidate, transition, getCandidate, updateCandidate } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir, SKILLS_DIR } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

function stagedCandidate(skillName, gateResult) {
  const c = createCandidate({ skillName, clusterId: `c-${randomHex(3)}`, clusterKind: 'authoring' });
  writeStagedSkill(c.id, skillName, [{ path: 'SKILL.md', content: `---\nname: ${skillName}\n---\noriginal body\n` }]);
  transition(c.id, 'authoring');
  transition(c.id, 'gated', { gateResult });
  return transition(c.id, 'awaiting_review', { gateResult });
}
const cleanup = (c) => {
  rmSync(candidatePath(c.id), { force: true });
  rmSync(stagingSkillDir(c.id, c.skillName), { recursive: true, force: true });
};

const FAILING = { overallPass: false, structureScore: 40, rows: [
  { id: 'structure.trigger.negative', label: 'Structure — negative trigger language', pass: false },
] };

test('the revision prompt carries the failures and forbids weakening content', () => {
  const msgs = buildAutofixMessages({
    skillName: 'demo', content: '---\nname: demo\n---\nx',
    failedRows: [{ label: 'negative triggers', findings: ['none found'], expected: 'E', fix: 'F' }],
  });
  const user = msgs[1].content;
  assert.match(user, /negative triggers/);
  assert.match(user, /found: none found/);
  // Without this the cheapest way to pass a check is to delete whatever trips it.
  assert.match(user, /Do NOT weaken or delete content/);
  assert.match(user, /Never reference \.claude\/skills\//);
});

test('a revision writes the STAGED copy only, never the canonical skill', async (t) => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  t.after(() => cleanup(c));

  const chatCompletion = async () => ({
    choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: 'revised body' }] }) } }],
  });
  await autofixCandidate(c.id, {
    chatCompletion,
    runGates: async () => ({ overallPass: true, structureScore: 90, rows: [] }),
  });

  assert.match(readFileSync(join(stagingSkillDir(c.id, name), 'SKILL.md'), 'utf8'), /revised body/);
  // The canonical library is written by the merge step after a human approves. An auto-fix that
  // touched it would put model output into the library with nobody having looked.
  assert.throws(() => readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8'));
});

test('the result is RE-MEASURED — a revision that made things worse reads as worse', async (t) => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  t.after(() => cleanup(c));

  // The model claims success; the re-run disagrees. The re-run is what counts.
  const worse = { overallPass: false, structureScore: 10, rows: [
    { id: 'structure.trigger.negative', label: 'a', pass: false },
    { id: 'structure.desc.length', label: 'b', pass: false },
  ] };
  const r = await autofixCandidate(c.id, {
    chatCompletion: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: 'worse' }] }) } }] }),
    runGates: async () => worse,
  });

  assert.equal(r.failedBefore, 1);
  assert.equal(r.failedAfter, 2);
  assert.equal(r.improved, false, 'more failures after must never report as improved');
  // The re-measured result is what gets stored, not the pre-fix one.
  assert.equal(getCandidate(c.id).gateResult.structureScore, 10);
});

test('nothing failing means nothing to fix — it does not call the model', async (t) => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, { overallPass: true, structureScore: 100, rows: [] });
  t.after(() => cleanup(c));

  let called = false;
  const r = await autofixCandidate(c.id, { chatCompletion: async () => { called = true; return {}; } });
  assert.equal(r.changed, false);
  assert.equal(called, false, 'a model call with nothing to fix is pure spend');
});

test('auto-fix refuses a candidate that is not awaiting review', async (t) => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  transition(c.id, 'approved');
  t.after(() => cleanup(c));
  await assert.rejects(() => autofixCandidate(c.id), /awaiting review/);
});

test('the re-measure grades a draft on the draft bar — Tests gate stays blocking', async (t) => {
  // Found live: auto-fix re-ran the gates WITHOUT requireTests, so Tests/Contract came back as
  // advisory rows after a revision, unlike after authoring or "Re-run all gates".
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  t.after(() => cleanup(c));
  let seen = null;
  await autofixCandidate(c.id, {
    chatCompletion: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: 'x' }] }) } }] }),
    runGates: async (dir, skill, opts) => { seen = opts; return { overallPass: false, rows: [] }; },
  });
  assert.equal(seen?.requireTests, true);
});

test('autofixableRows: only failing checks a revision can change — a duplicate call is the reviewer\'s', async () => {
  const { autofixableRows } = await import('../lib/autofix.mjs');
  const rows = [
    { id: 'tests', pass: false },
    { id: 'advisory.content.failureMode', advisory: true, pass: false },
    { id: 'advisory.duplicate', advisory: true, pass: false },
    { id: 'duplicate', pass: false },
    { id: 'schema', pass: true },
    { id: 'advisory.safety', advisory: true, pass: null },
  ];
  assert.deepEqual(autofixableRows({ rows }).map((r) => r.id), ['tests', 'advisory.content.failureMode']);
  // Nothing it can act on: the review page hides the section.
  assert.equal(autofixableRows({ rows: [{ id: 'advisory.duplicate', advisory: true, pass: false }] }).length, 0);
  assert.equal(autofixableRows(null).length, 0);
});

test('saved repo findings are appended to the Auto-fix prompt and no exploration is run', async (t) => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  t.after(() => cleanup(c));
  updateCandidate(c.id, { repoFindings: { text: '- Uses pnpm. web-app:package.json:5', repos: ['web-app'] } });

  const seen = [];
  const chatCompletion = async (req) => {
    seen.push(req.messages);
    return { choices: [{ message: { content: JSON.stringify({ files: [{ path: 'SKILL.md', content: 'revised body' }] }) } }] };
  };
  await autofixCandidate(c.id, {
    config: { authoring: { explore: { reuseForAutofix: true } } },
    chatCompletion, runGates: async () => ({ overallPass: true, structureScore: 90, rows: [] }),
  });
  assert.equal(seen.length, 1, 'one revision call, and no explorer call (there is no explorer seam in Auto-fix)');
  const user = seen[0][seen[0].length - 1].content;
  assert.match(user, /<repo_findings>\n- Uses pnpm\. web-app:package\.json:5\n<\/repo_findings>/);
  assert.match(user, /cite a path that appears in the findings/);
});

test('Auto-fix messages are unchanged without saved findings or with reuseForAutofix off', () => {
  const name = `ms-autofix-${randomHex(4)}`;
  const c = stagedCandidate(name, FAILING);
  try {
    const plain = autofixMessagesFor(getCandidate(c.id), { authoring: { explore: { reuseForAutofix: true } } }).messages;
    assert.doesNotMatch(plain[1].content, /repo_findings/);
    const withSaved = { ...getCandidate(c.id), repoFindings: { text: '- x a:b:1' } };
    assert.equal(autofixMessagesFor(withSaved, { authoring: { explore: { reuseForAutofix: false } } }).messages[1].content, plain[1].content);
    assert.match(autofixMessagesFor(withSaved, { authoring: { explore: {} } }).messages[1].content, /repo_findings/);
  } finally { cleanup(c); }
});
