/**
 * support-paths.test.mjs — in a domain library, everything the hub keeps besides the skills is read
 * from and written to the private support folder, never the library repo; and which folders the
 * folder picker may list.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DOMAIN_LIBRARY, git, writeFiles, skillMd } from '../helpers/domain-library.mjs';

const { SUPPORT_ROOT, AI_SHARED_DIR } = await import('../../lib/roots.mjs');
const { ensureSupport } = await import('../../lib/library-support.mjs');
const settings = await import('../../tooling/repo-settings.mjs');
const { resolveRepoPath, configuredRepoNames, resolveConfiguredRepos } = await import('../../tooling/repo-path.mjs');
const { MACHINE_ENV_CANDIDATES, loadMachineEnv } = await import('../../tooling/machine-env.mjs');
const mcps = await import('../../tooling/mcps-lib.mjs');
const mods = await import('../../tooling/mods-lib.mjs');
const workflows = await import('../../tooling/workflows-lib.mjs');

const PERSONAL = join(AI_SHARED_DIR, 'personal');
const REPOS_YAML = `repos:
  devtools:
    root: /definitely/not/here
  zz-alpha:
    root: /definitely/not/here/zz-alpha
    detect: ["zz-alpha-marker"]
`;

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'support-paths-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The library repo has no change at all, ignored files included. */
const assertLibraryUntouched = () => assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain', '--ignored'), '');

beforeEach(() => {
  rmSync(SUPPORT_ROOT, { recursive: true, force: true });
  ensureSupport();
  writeFiles(AI_SHARED_DIR, { 'context/repos.yaml': REPOS_YAML });
});

test('adding a repo and setting a path write only under the support folder', (t) => {
  const home = tempDir(t);
  const env = {};
  const side = join(home, 'side');
  const alpha = join(home, 'alpha');
  mkdirSync(side);
  mkdirSync(alpha);
  const opts = { home, env }; // no root: the default is what is under test

  settings.addRepo({ key: 'zz-side', path: side }, opts);
  settings.setRepoPath('zz-alpha', alpha, opts);
  assert.deepEqual(readdirSync(PERSONAL).filter((f) => f.startsWith('repo')).sort(), ['repo-roots.env', 'repos.added.json']);
  assert.match(readFileSync(join(PERSONAL, 'repo-roots.env'), 'utf8'), new RegExp(`^METASKILLS_REPO_ROOT_ZZ_ALPHA=${alpha}$`, 'm'));

  const rows = settings.repoLocations(opts).map(({ key, origin, override, path }) => ({ key, origin, override, path }));
  assert.deepEqual(rows, [
    { key: 'devtools', origin: 'registry', override: null, path: DOMAIN_LIBRARY },
    { key: 'zz-alpha', origin: 'registry', override: alpha, path: alpha },
    { key: 'zz-side', origin: 'added', override: null, path: side },
  ]);
  assertLibraryUntouched();

  settings.clearRepoPath('zz-alpha', opts);
  settings.removeRepo('zz-side', opts);
  assert.deepEqual(settings.readAddedRepos(), []);
  assertLibraryUntouched();
});

test('repo-path and machine-env read the support folder; the library key is still the repo', (t) => {
  const home = tempDir(t);
  const alpha = join(home, 'alpha');
  mkdirSync(alpha);
  writeFiles(AI_SHARED_DIR, { 'personal/repo-roots.env': `METASKILLS_REPO_ROOT_ZZ_ALPHA=${alpha}\n` });

  assert.deepEqual(configuredRepoNames(), ['devtools', 'zz-alpha']);
  assert.equal(resolveRepoPath('zz-alpha', { env: {} }).path, alpha);
  assert.deepEqual(resolveConfiguredRepos({ env: {}, names: ['zz-alpha'] }).available.map((r) => r.path), [alpha]);
  assert.equal(resolveRepoPath('library').path, DOMAIN_LIBRARY);

  assert.deepEqual(MACHINE_ENV_CANDIDATES, [join(PERSONAL, 'repo-roots.env')]);
  const env = {};
  assert.deepEqual(loadMachineEnv({ env }).applied, ['METASKILLS_REPO_ROOT_ZZ_ALPHA']);
  assert.equal(env.METASKILLS_REPO_ROOT_ZZ_ALPHA, alpha);
});

test('MCP servers are read from the support folder, and what was installed is recorded there', async (t) => {
  const home = tempDir(t);
  writeFiles(AI_SHARED_DIR, { 'mcp/zz-server/mcp.meta.json': JSON.stringify({ description: 'x', url: 'http://127.0.0.1:9/mcp' }) });
  assert.ok((await mcps.canonicalMcps()).includes('zz-server'));
  await mcps.installMcp('zz-server', ['cursor'], { home });
  assert.ok(existsSync(join(PERSONAL, 'mcp-installs.json')));
  assert.equal((await mcps.mcpStatus('zz-server', { home })).targets.find((x) => x.id === 'cursor').ours, true);
  assert.deepEqual(await mcps.updateMcps({ home }), { changes: [], errors: [] });
  await mcps.uninstallMcp('zz-server', ['cursor'], { home });
  assert.equal(mcps.mcpRemovedByUser('cursor', 'zz-server'), true);
  assertLibraryUntouched();
});

test('mods and workflows are listed from the support folder with paths relative to it', async () => {
  writeFiles(AI_SHARED_DIR, {
    'mods/zz-mod/.claude-plugin/plugin.json': JSON.stringify({ name: 'zz-mod', version: '1.0.0', description: 'x' }),
    'workflows/zz-flow.workflow.json': JSON.stringify({ name: 'zz-flow', description: 'x', steps: [] }),
  });
  assert.equal(mods.MOD_INVENTORY_PATH, join(AI_SHARED_DIR, 'generated/mod-inventory.json'));
  assert.equal(workflows.WORKFLOW_INVENTORY_PATH, join(AI_SHARED_DIR, 'generated/workflow-inventory.json'));
  const mod = (await mods.buildModInventory()).mods.find((m) => m.name === 'zz-mod');
  assert.equal(mod.path, '.ai-shared/mods/zz-mod');
  const flow = (await workflows.buildWorkflowInventory()).workflows.find((w) => w.name === 'zz-flow');
  assert.equal(flow.file, '.ai-shared/workflows/zz-flow.workflow.json');
});

test('repo projection reads the support registry and never takes an evals folder for a skill', async () => {
  const { resolveRepos } = await import('../../tooling/generate-bootstrap.mjs');
  const { SKILLS_SRC, canonicalSkillNames } = await import('../../tooling/generate-skills.mjs');
  assert.deepEqual((await resolveRepos([], { quiet: true })).map(({ key, root }) => ({ key, root })), [{ key: 'devtools', root: DOMAIN_LIBRARY }]);
  assert.equal(SKILLS_SRC, join(AI_SHARED_DIR, 'skills'));
  writeFiles(SKILLS_SRC, { 'write-brief/eval-contract.md': '# Contract\n', '.history/write-brief/x/eval-contract.md': '# Old\n' });
  assert.deepEqual(await canonicalSkillNames(), []);
  writeFiles(SKILLS_SRC, { 'zz-real/SKILL.md': skillMd('zz-real') });
  assert.deepEqual(await canonicalSkillNames(), ['zz-real']);
});

test('session facets read the taxonomy and the registry from the support folder', async (t) => {
  const facets = await import('../../lib/session-facets.mjs');
  facets.__resetFacetCaches();
  t.after(facets.__resetFacetCaches);
  writeFiles(AI_SHARED_DIR, { 'context/spec-taxonomy.yaml': 'componentTypes:\n  zz-area:\n    keywords: [zzkeyword]\nlanguages: [zzlang]\n' });
  assert.equal(facets.canonicalRepoName('zz-alpha-marker'), 'zz-alpha');
  assert.deepEqual(facets.deriveComponentTypes({ steps: [{ tool_name: 'Bash', tool_input: { command: 'run zzkeyword' } }] }), ['zz-area']);
});

test('browsing works under METASKILLS_REPOS_DIR and is refused elsewhere', (t) => {
  const base = tempDir(t);
  const [home, projects, other] = ['home', 'projects', 'projects-other'].map((d) => join(base, d));
  for (const d of [home, join(projects, 'game', '.git'), join(projects, 'plain', 'deep'), other]) mkdirSync(d, { recursive: true });
  symlinkSync(other, join(projects, 'escape'));
  const opts = { home, env: { METASKILLS_REPOS_DIR: projects } };

  const start = settings.browseDirs('', opts);
  assert.equal(start.path, home);
  assert.deepEqual(start.roots, [home, projects]);

  const listing = settings.browseDirs(projects, opts);
  assert.deepEqual(listing.entries.map((e) => [e.name, e.git]), [['game', true], ['plain', false]]);
  assert.equal(listing.parent, null, 'the folder above is not listed');
  assert.equal(settings.browseDirs(join(projects, 'plain', 'deep'), opts).parent, join(projects, 'plain'));

  const refused = (path, o = opts) => assert.throws(() => settings.browseDirs(path, o), (e) => e.status === 403, path);
  refused(base);
  refused(other); // shares the folder's name as a prefix
  refused(join(projects, '..'));
  refused(join(projects, 'escape')); // a link out of it
  refused(projects, { home, env: {} });
});

test('METASKILLS_REPOS_DIR adds no root when it is missing or relative, and none twice', (t) => {
  const home = tempDir(t);
  const inner = join(home, 'code');
  mkdirSync(inner);
  const roots = (dir) => settings.browseDirs('', { home, env: { METASKILLS_REPOS_DIR: dir } }).roots;
  assert.deepEqual(roots(join(home, 'gone')), [home]);
  assert.deepEqual(roots('code'), [home]);
  assert.deepEqual(roots(home), [home]);
  assert.deepEqual(roots(inner), [home, inner]);
  assert.equal(settings.browseDirs(inner, { home, env: { METASKILLS_REPOS_DIR: inner } }).parent, home, 'still inside the home folder');
});
