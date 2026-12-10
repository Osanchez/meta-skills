import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { draftCaseFromUse, verbPattern, appendCase, DRAFT_PLACEHOLDERS } from '../lib/case-draft.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const session = {
  sessionId: 'kiro-abc12345',
  turns: [{ ask: 'ship my branch for PROJ-1', stepRuns: [[0, 3]] }],
  steps: [bash('npx openskills read ship-pr'), bash('git push -u origin b'), bash('python3 .ai-shared/integrations/jira_tool.py status PROJ-1 "PR Created"'), { tool_name: 'Read', tool_input: { file_path: 'x' } }],
};

test('verbPattern: the first two words, or a script and its subcommand, escaped', () => {
  assert.equal(verbPattern('git push -u origin b'), 'git push');
  assert.equal(verbPattern('python3 .ai-shared/integrations/jira_tool.py status PROJ-1'), 'jira_tool\\.py status');
});

test('a GOOD run becomes the trace; a BAD run becomes the counter, with a trace left to write', () => {
  const good = draftCaseFromUse({ session, stepIndex: 0, skill: 'ship-pr', as: 'good' });
  assert.match(good.block, /task: ship my branch for PROJ-1/);
  assert.match(good.block, /```trace\nskill: ship-pr\n\$ git push -u origin b\n\$ python3 .*jira_tool\.py status/);
  assert.match(good.block, /required:\n {2}- git push\n {2}- jira_tool\\.py status/);
  const bad = draftCaseFromUse({ session, stepIndex: 0, skill: 'ship-pr', as: 'bad' });
  assert.match(bad.block, /```counter\nskill: ship-pr\n\$ git push/);
  assert.match(bad.block, /# write the known-GOOD run/);
});

const CONTRACT = `---
skill: s
type: action
mutation: true
---

## case: base
\`\`\`yaml
task: do it
required:
  - git push
\`\`\`
\`\`\`trace
skill: s
$ git push origin b
\`\`\`
\`\`\`counter
skill: s
$ ls
\`\`\`
`;

test('appendCase: refuses placeholders and uncalibrated cases; writes only a calibrating contract', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'append-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 's'));
  writeFileSync(join(dir, 's', 'eval-contract.md'), CONTRACT);
  const draft = draftCaseFromUse({ session, stepIndex: 0, skill: 's', as: 'good' }).block;
  const placeholder = await appendCase('s', draft, { skillsDir: dir });
  assert.equal(placeholder.ok, false);
  assert.match(placeholder.errors[0], /placeholder text/);
  assert.ok(DRAFT_PLACEHOLDERS.some((p) => draft.includes(p)));

  const dead = '## case: dead\n```yaml\ntask: x\nrequired:\n  - never-runs\n```\n```trace\nskill: s\n$ git push\n```\n';
  const r1 = await appendCase('s', dead, { skillsDir: dir });
  assert.equal(r1.ok, false, 'a required command the good trace never ran is a dead check');
  assert.equal(readFileSync(join(dir, 's', 'eval-contract.md'), 'utf8'), CONTRACT, 'nothing written');

  const good = '## case: real\n```yaml\ntask: x\nrequired:\n  - git push\nforbidden:\n  - --force\n```\n```trace\nskill: s\n$ git push origin b\n```\n```counter\nskill: s\n$ git push --force\n```\n';
  const checked = await appendCase('s', good, { skillsDir: dir, write: false });
  assert.equal(checked.ok, true);
  assert.equal(readFileSync(join(dir, 's', 'eval-contract.md'), 'utf8'), CONTRACT, 'a check writes nothing');
  const saved = await appendCase('s', good, { skillsDir: dir });
  assert.equal(saved.ok, true);
  assert.match(readFileSync(join(dir, 's', 'eval-contract.md'), 'utf8'), /## case: real/);
});

test('verbPattern skips assignments, cd and echo to the real program; prose comes from said.before/after', () => {
  assert.equal(verbPattern('REPO=example-org/web-app; PR=14730 gh api "repos/$REPO/pulls/$PR"'), 'gh api');
  assert.equal(verbPattern('cd /x && npm run build'), 'npm run');
  const s = { sessionId: 's1', turns: [{ ask: 'go', stepRuns: [[0, 1]] }], steps: [
    { tool_name: 'Skill', tool_input: { skill: 'x' }, said: { before: ['Loading the skill.'] } },
    { ...bash('git push -u origin b'), said: { after: ['Pushed.'] } },
  ] };
  const d = draftCaseFromUse({ session: s, stepIndex: 0, skill: 'x' }).block;
  assert.match(d, /> Loading the skill\.\nskill: x\n\$ git push -u origin b\n> Pushed\./);
  assert.ok(!d.includes('[object Object]'));
});

test('a | inside quotes is not a pipe', async () => {
  const { topLevelSegments } = await import('../lib/case-draft.mjs');
  assert.deepEqual(topLevelSegments(`gh api x --jq '.[] | .a' 2>&1 | tail -5`), [`gh api x --jq '.[] | .a' 2>&1`, 'tail -5']);
  assert.equal(verbPattern(`REPO=a; PR=1\necho "== x =="\ngh api "repos/$REPO" --jq '.[] | "\\(.user.login)"'`), 'gh api');
});
