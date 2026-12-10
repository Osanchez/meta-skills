/**
 * installs.test.mjs — per-user installs of skills, workflows and mods, in a sandbox home.
 *
 * What matters most: an install never overwrites a copy another source put there, an update only
 * refreshes copies this repo installed, and a copy of something gone from the source is removed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  skillStatus, installSkill, uninstallSkill, updateInstalls, skillInstallSummary, noSkillsInstalled,
  workflowStatus, installWorkflow, uninstallWorkflow, modStatus, installMod, uninstallMod, InstallError,
  INSTALL_MARKER, repoProjection, declaredRepos,
} from '../../tooling/installs-lib.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'installs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const skillsSrc = join(root, 'skills');
  const workflowsSrc = join(root, 'workflows');
  const modsSrc = join(root, 'mods');
  mkdirSync(home);
  const addSkill = (name, body = 'v1') => {
    mkdirSync(join(skillsSrc, name, 'tests'), { recursive: true });
    writeFileSync(join(skillsSrc, name, 'SKILL.md'), `---\nname: ${name}\n---\n${body}\n`);
    writeFileSync(join(skillsSrc, name, 'tests', `${name}.test.md`), 'grading rubric');
    writeFileSync(join(skillsSrc, name, 'eval-contract.md'), 'answer key');
  };
  const repo = (key) => { const r = join(root, 'repos', key); mkdirSync(r, { recursive: true }); return { key, root: r }; };
  return { root, home, skillsSrc, workflowsSrc, modsSrc, addSkill, repo };
}

test('installs a skill into the chosen harnesses only, without its tests or contract', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  const { results, status } = await installSkill('demo', ['claude-code', 'kiro'], s);
  assert.deepEqual(results.map((r) => r.action), ['installed', 'installed']);
  const byId = Object.fromEntries(status.targets.map((x) => [x.id, x.state]));
  assert.deepEqual(byId, { 'claude-code': 'installed', kiro: 'installed', cursor: 'absent', copilot: 'absent', codex: 'absent' });
  const dir = join(s.home, '.kiro/skills/demo');
  assert.ok(existsSync(join(dir, 'SKILL.md')));
  assert.ok(existsSync(join(dir, INSTALL_MARKER)));
  assert.ok(!existsSync(join(dir, 'tests')));
  assert.ok(!existsSync(join(dir, 'eval-contract.md')));
  // Claude Code also gets the OpenSkills marker, which ai:setup and `openskills read` look for.
  assert.ok(existsSync(join(s.home, '.claude/skills/demo/.openskills.json')));
  assert.ok(!existsSync(join(dir, '.openskills.json')));
});

test('an edited source reads outdated, and update refreshes only installed targets', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  await installSkill('demo', ['cursor'], s);
  s.addSkill('demo', 'v2');
  assert.equal((await skillStatus('demo', s)).targets.find((x) => x.id === 'cursor').state, 'outdated');
  const dry = await updateInstalls({ ...s, dryRun: true });
  assert.deepEqual(dry.changes.map((c) => [c.name, c.target, c.action]), [['demo', 'cursor', 'updated']]);
  assert.match(readFileSync(join(s.home, '.cursor/skills/demo/SKILL.md'), 'utf8'), /v1/);
  const { changes } = await updateInstalls(s);
  assert.equal(changes.length, 1);
  assert.match(readFileSync(join(s.home, '.cursor/skills/demo/SKILL.md'), 'utf8'), /v2/);
  const after = await skillStatus('demo', s);
  assert.deepEqual(after.targets.map((x) => x.state), ['absent', 'absent', 'installed', 'absent', 'absent']);
});

test('a file deleted from the source is deleted from the install on update', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  writeFileSync(join(s.skillsSrc, 'demo', 'extra.md'), 'x');
  await installSkill('demo', ['copilot'], s);
  rmSync(join(s.skillsSrc, 'demo', 'extra.md'));
  await updateInstalls(s);
  assert.ok(!existsSync(join(s.home, '.copilot/skills/demo/extra.md')));
});

test('a skill removed from the source is uninstalled on update', async (t) => {
  const s = sandbox(t);
  s.addSkill('gone');
  await installSkill('gone', 'all', s);
  rmSync(join(s.skillsSrc, 'gone'), { recursive: true });
  const { changes } = await updateInstalls(s);
  assert.equal(changes.filter((c) => c.action === 'removed').length, 5);
  assert.ok(!existsSync(join(s.home, '.claude/skills/gone')));
});

test('another source\'s copy is reported foreign and never replaced or removed', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  mkdirSync(join(s.home, '.kiro/skills/demo'), { recursive: true });
  writeFileSync(join(s.home, '.kiro/skills/demo/SKILL.md'), 'someone else');
  const inst = await installSkill('demo', 'all', s);
  assert.equal(inst.results.find((r) => r.id === 'kiro').action, 'skipped');
  assert.equal(readFileSync(join(s.home, '.kiro/skills/demo/SKILL.md'), 'utf8'), 'someone else');
  const un = await uninstallSkill('demo', ['kiro'], s);
  assert.equal(un.results.find((r) => r.id === 'kiro').action, 'skipped');
  await uninstallSkill('demo', 'all', s);
  assert.ok(existsSync(join(s.home, '.kiro/skills/demo/SKILL.md')));
  assert.equal((await updateInstalls(s)).changes.length, 0);
});

test('a legacy OpenSkills install from this repo counts as owned', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  const dir = join(s.home, '.claude/skills/demo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), readFileSync(join(s.skillsSrc, 'demo/SKILL.md')));
  writeFileSync(join(dir, '.openskills.json'), JSON.stringify({ source: '/x/dev-tools/.ai-shared/skills/demo' }));
  assert.equal((await skillStatus('demo', s)).targets[0].state, 'installed');
  assert.equal(await noSkillsInstalled(s), false);
  await uninstallSkill('demo', ['claude-code'], s);
  assert.ok(!existsSync(dir));
  assert.equal(await noSkillsInstalled(s), true);
});

test('unknown skills and harnesses are refused', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  await assert.rejects(installSkill('nope', 'all', s), (e) => e instanceof InstallError && e.status === 404);
  await assert.rejects(installSkill('demo', ['vim'], s), InstallError);
  await assert.rejects(installSkill('../demo', 'all', s), InstallError);
});

test('Codex installs into $HOME/.agents/skills, its user skill scope', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  await installSkill('demo', ['codex'], s);
  assert.ok(existsSync(join(s.home, '.agents/skills/demo/SKILL.md')));
  assert.ok(!existsSync(join(s.home, '.codex')));
});

test('the list summary names installed and outdated harnesses', async (t) => {
  const s = sandbox(t);
  s.addSkill('a');
  s.addSkill('b');
  await installSkill('a', ['kiro', 'cursor'], s);
  s.addSkill('a', 'v2');
  const sum = await skillInstallSummary(s);
  assert.deepEqual(sum.a, { installed: ['kiro', 'cursor'], outdated: ['kiro', 'cursor'], repos: {}, declaredRepos: [] });
  assert.deepEqual(sum.b, { installed: [], outdated: [], repos: {}, declaredRepos: [] });
});

test('workflows install per repo, keep the ownership marker, and leave a repo\'s own recipe alone', async (t) => {
  const s = sandbox(t);
  mkdirSync(s.workflowsSrc);
  writeFileSync(join(s.workflowsSrc, 'flow.workflow.json'), '{"name":"flow","steps":[]}');
  const repos = [s.repo('one'), s.repo('two'), s.repo('three')];
  mkdirSync(join(repos[2].root, '.kiro/workflows'), { recursive: true });
  writeFileSync(join(repos[2].root, '.kiro/workflows/flow.workflow.json'), 'theirs');
  const opts = { repos, workflowsSrc: s.workflowsSrc };

  const { results } = await installWorkflow('flow', 'all', opts);
  assert.deepEqual(results.map((r) => r.action), ['installed', 'installed', 'skipped']);
  const marker = JSON.parse(readFileSync(join(repos[0].root, '.kiro/workflows/.ai-shared-source.json'), 'utf8'));
  assert.deepEqual(marker.files, ['flow.workflow.json']);

  writeFileSync(join(s.workflowsSrc, 'flow.workflow.json'), '{"name":"flow","steps":[1]}');
  assert.equal((await workflowStatus('flow', opts)).targets[0].state, 'outdated');
  await updateInstalls({ home: s.home, skillsSrc: s.skillsSrc, ...opts });
  assert.equal((await workflowStatus('flow', opts)).targets[0].state, 'installed');

  await uninstallWorkflow('flow', ['one'], opts);
  assert.ok(!existsSync(join(repos[0].root, '.kiro/workflows/flow.workflow.json')));
  assert.ok(!existsSync(join(repos[0].root, '.kiro/workflows/.ai-shared-source.json')));
  assert.equal(readFileSync(join(repos[2].root, '.kiro/workflows/flow.workflow.json'), 'utf8'), 'theirs');
  await assert.rejects(installWorkflow('flow', ['nowhere'], opts), InstallError);
});

test('mods install, update and uninstall through the claude CLI', async (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.modsSrc, 'pane', '.claude-plugin'), { recursive: true });
  writeFileSync(join(s.modsSrc, 'pane', '.claude-plugin', 'plugin.json'), '{"name":"pane"}');
  let plugins = [];
  const calls = [];
  const cli = async (args) => {
    calls.push(args.join(' '));
    if (args[1] === 'list') return { ok: true, stdout: JSON.stringify(plugins), stderr: '' };
    if (args[1] === 'marketplace') return { ok: true, stdout: JSON.stringify([{ name: 'skill-library-mods', source: 'directory', path: '/repo' }]), stderr: '' };
    if (args[1] === 'install') plugins = [{ id: 'pane@skill-library-mods', version: '1.0.0', folderVersion: '1.0.0' }];
    if (args[1] === 'uninstall') plugins = [];
    if (args[1] === 'update') plugins = [{ id: 'pane@skill-library-mods', version: '1.1.0', folderVersion: '1.1.0' }];
    return { ok: true, stdout: '', stderr: '' };
  };
  const opts = { cli, modsSrc: s.modsSrc, repoRoot: '/repo' };
  assert.equal((await modStatus('pane', opts)).targets[0].state, 'absent');
  const inst = await installMod('pane', 'all', opts);
  assert.equal(inst.status.targets[0].state, 'installed');
  assert.ok(calls.includes('plugin install pane@skill-library-mods --scope user'));

  plugins = [{ id: 'pane@skill-library-mods', version: '1.0.0', folderVersion: '1.1.0' }];
  assert.equal((await modStatus('pane', opts)).targets[0].state, 'outdated');
  const up = await updateInstalls({ home: s.home, skillsSrc: s.skillsSrc, workflowsSrc: s.workflowsSrc, ...opts });
  assert.deepEqual(up.changes, [{ kind: 'mod', name: 'pane', target: 'claude-code', action: 'updated' }]);

  const un = await uninstallMod('pane', 'all', opts);
  assert.equal(un.status.targets[0].state, 'absent');
  await assert.rejects(installMod('pane', ['kiro'], opts), InstallError);
});

test('a missing claude CLI reads unknown, and install refuses with 503', async (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.modsSrc, 'pane', '.claude-plugin'), { recursive: true });
  writeFileSync(join(s.modsSrc, 'pane', '.claude-plugin', 'plugin.json'), '{"name":"pane"}');
  const cli = async () => ({ ok: false, code: 'ENOENT', stdout: '', stderr: '', error: 'spawn claude ENOENT' });
  const st = await modStatus('pane', { cli, modsSrc: s.modsSrc });
  assert.equal(st.targets[0].state, 'unknown');
  await assert.rejects(installMod('pane', 'all', { cli, modsSrc: s.modsSrc }), (e) => e.status === 503);
});

test('repoProjection reads the distribution block and defaults to on', (t) => {
  const s = sandbox(t);
  const p = join(s.root, 'ai.config.yaml');
  writeFileSync(p, 'schemaVersion: 1\n');
  assert.deepEqual(repoProjection(p), { skills: true, workflows: true });
  writeFileSync(p, 'schemaVersion: 1\ndistribution:\n  repoProjection:\n    skills: false\n    workflows: false\n');
  assert.deepEqual(repoProjection(p), { skills: false, workflows: false });
});

test('repo targets: a general skill can go into any repo, per harness project folder', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  const repos = [s.repo('one'), s.repo('two')];
  const st = await skillStatus('demo', { ...s, repos });
  assert.equal(st.targets.filter((x) => x.scope === 'repo').length, 10);
  const { results } = await installSkill('demo', ['one:claude-code', 'one:copilot', 'one:codex'], { ...s, repos });
  assert.deepEqual(results.map((r) => r.action), ['installed', 'installed', 'installed']);
  assert.ok(existsSync(join(repos[0].root, '.claude/skills/demo/SKILL.md')));
  assert.ok(existsSync(join(repos[0].root, '.github/skills/demo/SKILL.md')), 'Copilot reads a repo\'s .github/skills');
  assert.ok(existsSync(join(repos[0].root, '.agents/skills/demo/SKILL.md')), 'Codex reads a repo\'s .agents/skills');
  // A committed copy carries no machine path or timestamp, and no OpenSkills marker.
  assert.deepEqual(JSON.parse(readFileSync(join(repos[0].root, '.claude/skills/demo', INSTALL_MARKER), 'utf8')), { source: '.ai-shared/skills/demo' });
  assert.ok(!existsSync(join(repos[0].root, '.claude/skills/demo/.openskills.json')));
  // 'all' on install means the home folder only; repo targets are always named.
  await installSkill('demo', 'all', { ...s, repos });
  assert.ok(!existsSync(join(repos[1].root, '.claude/skills/demo')));
  const sum = await skillInstallSummary({ ...s, repos });
  assert.deepEqual(sum.demo.repos, { one: ['claude-code', 'copilot', 'codex'] });
});

test('repo targets follow the update, and uninstall from all removes repo copies too', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  const repos = [s.repo('one')];
  await installSkill('demo', ['one:kiro'], { ...s, repos });
  s.addSkill('demo', 'v2');
  const { changes } = await updateInstalls({ ...s, repos });
  assert.deepEqual(changes.map((c) => [c.target, c.action]), [['one:kiro', 'updated']]);
  assert.match(readFileSync(join(repos[0].root, '.kiro/skills/demo/SKILL.md'), 'utf8'), /v2/);
  await uninstallSkill('demo', 'all', { ...s, repos });
  assert.ok(!existsSync(join(repos[0].root, '.kiro/skills/demo')));
});

test('metadata.skillport.repos limits repo targets to the repos a skill supports', async (t) => {
  const s = sandbox(t);
  mkdirSync(join(s.skillsSrc, 'scoped'), { recursive: true });
  writeFileSync(join(s.skillsSrc, 'scoped', 'SKILL.md'), '---\nname: scoped\nmetadata:\n  skillport:\n    repos: [one, gone]\n---\nbody\n');
  const repos = [s.repo('one'), s.repo('two')];
  const st = await skillStatus('scoped', { ...s, repos });
  assert.deepEqual(st.repos, ['one', 'gone']);
  assert.deepEqual(st.unavailableRepos, ['gone']);
  assert.deepEqual([...new Set(st.targets.filter((x) => x.scope === 'repo').map((x) => x.repo))], ['one']);
  await assert.rejects(installSkill('scoped', ['two:claude-code'], { ...s, repos }), /supports: one, gone/);
  // A copy already in an unsupported repo still shows, so it can be removed.
  mkdirSync(join(repos[1].root, '.claude/skills/scoped'), { recursive: true });
  writeFileSync(join(repos[1].root, '.claude/skills/scoped/SKILL.md'), 'x');
  writeFileSync(join(repos[1].root, '.claude/skills/scoped', INSTALL_MARKER), JSON.stringify({ source: '.ai-shared/skills/scoped' }));
  const again = await skillStatus('scoped', { ...s, repos });
  const stray = again.targets.find((x) => x.id === 'two:claude-code');
  assert.equal(stray.supported, false);
  await uninstallSkill('scoped', ['two:claude-code'], { ...s, repos });
  assert.ok(!existsSync(join(repos[1].root, '.claude/skills/scoped')));
});

test('a copy left by the old repo projection reads legacy, is not auto-updated, and installing converts it', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo');
  const repos = [s.repo('one')];
  const dir = join(repos[0].root, '.cursor/skills/demo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), 'old');
  writeFileSync(join(dir, '.ai-shared-source.json'), JSON.stringify({ source: '.ai-shared/skills/demo' }));
  assert.equal((await skillStatus('demo', { ...s, repos })).targets.find((x) => x.id === 'one:cursor').state, 'legacy');
  assert.equal((await updateInstalls({ ...s, repos })).changes.length, 0);
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 'old');
  await installSkill('demo', ['one:cursor'], { ...s, repos });
  assert.equal((await skillStatus('demo', { ...s, repos })).targets.find((x) => x.id === 'one:cursor').state, 'installed');
  assert.ok(!existsSync(join(dir, '.ai-shared-source.json')), 'ai:sync must no longer treat it as a projection');
});

test('declaredRepos reads block and inline lists', () => {
  assert.deepEqual(declaredRepos('---\nname: a\nmetadata:\n  skillport:\n    repos:\n      - web-app\n      - shared-lib\n---\n'), ['web-app', 'shared-lib']);
  assert.deepEqual(declaredRepos('---\nname: a\nmetadata:\n  skillport:\n    repos: ["web-app"]\n---\n'), ['web-app']);
  assert.deepEqual(declaredRepos('---\nname: a\n---\n'), []);
});
