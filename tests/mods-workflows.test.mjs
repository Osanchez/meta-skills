/**
 * mods-workflows.test.mjs — the Assets tab's two new sources: Claude Code mods and Kiro workflow
 * recipes. Scanners against temp fixture trees, then the routes over a real HTTP server.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanSource, readMod, listModNames, parsePluginList, installState, installCommand } from '../lib/mod-scan.mjs';
import { parseYamlSubset } from '../tooling/workflows-lib.mjs';
import { validateRecipe, listRecipes, recipeSummary, outputRefs, projectionStatus } from '../lib/workflow-recipe.mjs';
import { createRouter } from '../web/router.mjs';
import { registerModRoutes } from '../web/routes/mods.mjs';
import { registerWorkflowRoutes } from '../web/routes/workflows.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'ms-assets-'));
function write(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

const MODULE = `
import type { Register } from 'claude-code'
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'review-center', description: 'Open it' })
    await $.tool.register({
      name: 'report_step',
      description: 'Report a step',
      inputSchema: {},
    })
    void $.ui.open({ id: 'rjt-pane', title: 'Review' })
    return next(e)
  })
  on("tool.call", async ($, e, next) => next(e))
  on('ui.render', { component: 'Pane' }, async () => null)
}
`;

function fixtureMod(dir, name = 'demo-mod', extra = {}) {
  write(dir, `${name}/.claude-plugin/plugin.json`, { name, version: '0.2.0', description: 'A demo', types: './types/index.d.ts' });
  write(dir, `${name}/hooks/hooks.json`, { modules: ['./register.tsx'] });
  write(dir, `${name}/hooks/register.tsx`, MODULE);
  write(dir, `${name}/types/index.d.ts`, 'export type X = 1\n');
  write(dir, `${name}/tests/pane.test.ts`, "test('one', async () => {})\ntest(\"two\", async () => {})\n");
  write(dir, `${name}/README.md`, '# Demo\n');
  write(dir, `${name}/mod.meta.json`, { companionSkill: 'review-jira-ticket', owner: 'Someone', tags: ['jira'], ...extra });
  // Engine-written types must never be listed as the mod's own files.
  write(dir, `${name}/.claude-plugin/types/claude-code/index.d.ts`, 'declare module "claude-code" {}\n');
}

test('scanSource reads the literals a hooks module declares', () => {
  const s = scanSource(MODULE);
  assert.deepEqual(s.events.sort(), ['session.start', 'tool.call', 'ui.render']);
  assert.deepEqual(s.commands, ['review-center']);
  assert.deepEqual(s.tools, ['report_step']);
  assert.deepEqual(s.panes, ['rjt-pane']);
});

test('readMod reads a package, counts tests, and leaves engine-written types out', async () => {
  const dir = tmp();
  fixtureMod(dir);
  mkdirSync(join(dir, 'not-a-mod'));
  assert.deepEqual(await listModNames(dir), ['demo-mod']);
  const m = await readMod('demo-mod', dir);
  assert.equal(m.version, '0.2.0');
  assert.equal(m.hasTypes, true);
  assert.equal(m.testFiles, 1);
  assert.equal(m.testCases, 2);
  assert.equal(m.companionSkill, 'review-jira-ticket');
  assert.deepEqual(m.problems, []);
  assert.ok(!m.files.some((f) => f.startsWith('.claude-plugin/types/')), 'engine types listed as source');
  assert.ok(m.files.includes('hooks/register.tsx'));
  assert.equal(await readMod('../etc', dir), null, 'a name that escapes the mods dir is refused');
});

test('readMod reports the sync pipeline\'s own problems instead of throwing', async () => {
  const dir = tmp();
  write(dir, 'bad/.claude-plugin/plugin.json', { name: 'other' });
  write(dir, 'bad/hooks/hooks.json', { modules: ['./missing.ts', './two.ts'] });
  write(dir, 'gone/.claude-plugin/plugin.json', { name: 'gone', version: '1.0.0', description: 'x' });
  write(dir, 'gone/hooks/hooks.json', { modules: ['./missing.ts'] });
  const m = await readMod('bad', dir);
  const has = (mod, s) => assert.ok(mod.problems.some((p) => p.includes(s)), `expected "${s}" in ${JSON.stringify(mod.problems)}`);
  has(m, 'must equal the folder name');
  has(m, 'is not semver');
  has(m, 'exactly one path');
  assert.ok(m.problems.every((p) => !p.startsWith('mod bad:')), 'the pipeline prefix is stripped for display');
  has(await readMod('gone', dir), 'does not exist');
});

test('a symlink inside a mod is not followed or listed', async () => {
  const dir = tmp();
  fixtureMod(dir);
  symlinkSync('/etc', join(dir, 'demo-mod', 'escape'));
  assert.ok(!(await readMod('demo-mod', dir)).files.some((f) => f.startsWith('escape')));
});

test('install state is unknown, not "not installed", when the CLI cannot be asked', () => {
  assert.equal(installState('x', { available: false, reason: 'no cli', plugins: [] }).state, 'unknown');
  const listed = { available: true, plugins: parsePluginList([{ id: 'x@app-mods', version: '1', scope: 'user', enabled: true }]) };
  assert.deepEqual(listed.plugins[0], { name: 'x', marketplace: 'app-mods', version: '1', scope: 'user', enabled: true });
  assert.equal(installState('x', listed).state, 'installed');
  assert.equal(installState('y', listed).state, 'not-installed');
  assert.equal(installCommand('x'), '/plugin install x --marketplace <owner>/<library-repo>');
});

test('the shared YAML reader reads the recipe subset and refuses what it cannot read', () => {
  const doc = parseYamlSubset(`
name: build-and-review   # trailing comment
inputs:
  task: prompt
steps:
  - type: step
    id: plan
    agent: wf-planner
    prompt: |
      Outline {{task}}.
      Do not edit files.
  - type: repeat
    id: loop
    maxIterations: 3
    onMaxIterations: pause
    stopWhen: "{{review.output}} contains APPROVED"
    steps:
    - type: step
      id: review
      agent: wf-reviewer
      prompt: 'Say APPROVED'
  - type: parallel
    id: fan
    joinPolicy: all
    branches: [[], []]
`);
  assert.equal(doc.name, 'build-and-review');
  assert.equal(doc.inputs.task, 'prompt');
  assert.equal(doc.steps[0].prompt, 'Outline {{task}}.\nDo not edit files.\n');
  assert.equal(doc.steps[1].maxIterations, 3);
  assert.equal(doc.steps[1].steps[0].id, 'review');
  assert.deepEqual(doc.steps[2].branches, [[], []]);
  assert.throws(() => parseYamlSubset('a: &x 1\nb: *x\n'), /anchors/);
  assert.throws(() => parseYamlSubset('a: 1\na: 2\n'), /duplicate key/);
});

test('validateRecipe catches structure and reference mistakes, and counts what it saw', () => {
  const ok = validateRecipe({
    name: 'r', inputs: { task: 'prompt' }, modelId: 'claude-sonnet',
    steps: [
      { type: 'step', id: 'plan', agent: 'planner', prompt: 'Plan {{task}}' },
      { type: 'parallel', id: 'p', joinPolicy: 'all', branches: [
        [{ type: 'step', id: 'a', agent: 'coder', prompt: 'Do {{plan.output}}' }],
        { type: 'step', id: 'b', agent: 'coder', prompt: 'Also {{plan.output}}' },
      ] },
      { type: 'step', id: 'join', agent: 'reviewer', prompt: 'Merge {{a.output}} {{b.output}}', modelId: 'claude-haiku' },
    ],
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.stats.steps, 4);
  assert.deepEqual(ok.stats.agents, { planner: 1, coder: 2, reviewer: 1 });
  assert.deepEqual(ok.stats.models.sort(), ['claude-haiku', 'claude-sonnet']);

  const bad = validateRecipe({
    name: 'r',
    steps: [
      { type: 'step', id: 'x', agent: 'a', prompt: '{{previous.output}} {{later.output}}' },
      { type: 'step', id: 'x', agent: 'a', prompt: 'p' },
      { type: 'repeat', id: 'loop', steps: [], maxIterations: 0, onMaxIterations: 'explode' },
      { type: 'parallel', id: 'par', joinPolicy: 'some', branches: [[{ type: 'step', id: 'c', agent: 'a', prompt: 'p' }], [{ type: 'step', id: 'd', agent: 'a', prompt: '{{c.output}}' }]] },
      { type: 'watch', id: 'w', handler: 'github-pr', config: {} },
      { type: 'nope', id: 'z' },
    ],
  });
  const has = (s) => assert.ok(bad.errors.some((e) => e.includes(s)), `expected an error containing "${s}"; got:\n${bad.errors.join('\n')}`);
  has('has no previous sibling');
  has('names no node');
  has('duplicate id');
  has('onMaxIterations must be');
  has('maxIterations must be a positive integer');
  has('joinPolicy must be');
  has('sibling parallel branch');
  has('github-pr watch needs');
  has("type 'nope' is not one of");
  assert.deepEqual(outputRefs('a {{ x.output }} b {{y}}'), ['x.output', 'y']);
});

test('listRecipes lets JSON win a stem conflict and reports the loser', async () => {
  const dir = tmp();
  write(dir, 'dup.workflow.yaml', 'name: dup\nsteps: []\n');
  write(dir, 'dup.workflow.json', { name: 'dup', steps: [] });
  write(dir, 'broken.workflow.json', '{ not json');
  write(dir, 'notes.md', '# not a recipe');
  write(dir, 'renamed.workflow.json', { name: 'other', steps: [{ type: 'step', id: 's', agent: 'a', prompt: 'p' }] });
  const list = await listRecipes(dir);
  assert.deepEqual(list.map((e) => e.stem), ['broken', 'dup', 'renamed']);
  // The pipeline's rule, now the hub's too: a name that differs from its file stem is an error.
  assert.ok(list.find((e) => e.stem === 'renamed').errors.some((e) => e.includes('must equal the file stem')));
  const dup = list.find((e) => e.stem === 'dup');
  assert.equal(dup.file, 'dup.workflow.json');
  assert.ok(dup.warnings.some((w) => w.includes('wins')));
  assert.equal(list.find((e) => e.stem === 'broken').recipe, null);
  assert.equal(recipeSummary(list.find((e) => e.stem === 'broken')).errorCount, 1);
});

test('projectionStatus says which repos hold a copy and whether it matches', () => {
  const a = tmp(); const b = tmp();
  write(a, '.kiro/workflows/r.workflow.json', 'SRC');
  write(b, '.kiro/workflows/r.workflow.json', 'OLD');
  const st = projectionStatus('r.workflow.json', 'SRC', [{ name: 'a', path: a }, { name: 'b', path: b }]);
  assert.deepEqual(st.filter((s) => s.repo !== 'skill-library').map((s) => [s.repo, s.projected, s.inSync]), [['a', true, true], ['b', true, false]]);
});

async function serve(register) {
  const router = createRouter();
  register(router);
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('mod routes list, detail, and serve only package files', async () => {
  const modsDir = tmp(); const skillsDir = tmp();
  fixtureMod(modsDir);
  write(skillsDir, 'review-jira-ticket/SKILL.md', '---\nname: review-jira-ticket\n---\n');
  const listInstalled = async () => ({ available: false, reason: 'test', plugins: [] });
  const { server, base } = await serve((r) => registerModRoutes(r, { modsDir, skillsDir, listInstalled, repoRoot: tmp() }));
  try {
    const list = await (await fetch(`${base}/api/mods`)).json();
    assert.equal(list.mods.length, 1);
    assert.equal(list.mods[0].companionSkillExists, true);
    assert.equal(list.mods[0].install.state, 'unknown');
    assert.equal(list.mods[0].owner, 'Someone');
    assert.equal(list.mods[0].readme, undefined, 'the list stays light');
    const detail = await (await fetch(`${base}/api/mods/demo-mod`)).json();
    assert.equal(detail.readme, '# Demo\n');
    const file = await (await fetch(`${base}/api/mods/demo-mod/file?path=hooks/register.tsx`)).json();
    assert.match(file.content, /report_step/);
    assert.equal((await fetch(`${base}/api/mods/demo-mod/file?path=../../etc/passwd`)).status, 400);
    assert.equal((await fetch(`${base}/api/mods/demo-mod/file?path=.claude-plugin/types/claude-code/index.d.ts`)).status, 404);
    assert.equal((await fetch(`${base}/api/mods/nope`)).status, 404);
  } finally { server.close(); }
});

test('workflow routes list recipes and return the parsed tree with its errors', async () => {
  const workflowsDir = tmp(); const repo = tmp();
  write(workflowsDir, 'ship.workflow.json', { name: 'ship', description: 'Ship it', steps: [{ type: 'step', id: 's', agent: 'a', prompt: '{{previous.output}}' }] });
  write(repo, '.kiro/workflows/ship.workflow.json', 'stale');
  const { server, base } = await serve((r) => registerWorkflowRoutes(r, { workflowsDir, repos: () => [{ name: 'web-app', path: repo }] }));
  try {
    const list = await (await fetch(`${base}/api/workflows`)).json();
    assert.equal(list.workflows[0].name, 'ship');
    assert.equal(list.workflows[0].errorCount, 1);
    const d = await (await fetch(`${base}/api/workflows/ship`)).json();
    assert.equal(d.recipe.steps[0].id, 's');
    assert.ok(d.errors[0].includes('previous sibling'));
    assert.deepEqual(d.projections.find((p) => p.repo === 'web-app'), { repo: 'web-app', projected: true, inSync: false, path: join(repo, '.kiro/workflows/ship.workflow.json') });
    assert.equal((await fetch(`${base}/api/workflows/missing`)).status, 404);
  } finally { server.close(); }
});
