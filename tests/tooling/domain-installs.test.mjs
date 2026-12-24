/**
 * domain-installs.test.mjs — install, export, validate and score skills of a DOMAIN library, credit
 * skills taken from GitHub, and refuse targets the hub can not write to.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync, symlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DOMAIN_LIBRARY, git, skillMd, writeFiles } from '../helpers/domain-library.mjs';

const { ensureSupport } = await import('../../lib/library-support.mjs');
ensureSupport();
const { AI_SHARED_DIR, LIVE_SKILLS_DIR } = await import('../../lib/roots.mjs');
const {
  skillStatus, installSkill, uninstallSkill, updateInstalls, skillInstallSummary, applyInstall, statusOf,
  installWorkflow, INSTALL_MARKER, InstallError,
} = await import('../../tooling/installs-lib.mjs');
const { exportSkill, ExportError, DEFAULT_OUT } = await import('../../tooling/export-skill.mjs');
const external = await import('../../tooling/external-skills.mjs');
const { validateSkillPackage } = await import('../../tooling/validate.mjs');
const { parseCredits } = await import('../../tooling/skill-requires.mjs');
const { createRouter } = await import('../../web/router.mjs');
const { registerInstallRoutes } = await import('../../web/routes/installs.mjs');
const { registerExportRoutes } = await import('../../web/routes/exports.mjs');

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STARTER = 'write-skill-contract';
const temp = (t, name = 'domain-installs-') => {
  const dir = mkdtempSync(join(process.env.METASKILLS_STATE_DIR, name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const marker = (home, name, harness = '.kiro/skills') => JSON.parse(readFileSync(join(home, harness, name, INSTALL_MARKER), 'utf8'));
const read = (...p) => readFileSync(join(...p), 'utf8');

/** Put files in the library for one test. */
function inLibrary(t, dir, files) {
  writeFiles(join(DOMAIN_LIBRARY, dir), files);
  t.after(() => rmSync(join(DOMAIN_LIBRARY, dir), { recursive: true, force: true }));
}

function setEnv(t, key, value) {
  const was = process.env[key];
  process.env[key] = value;
  t.after(() => { if (was === undefined) delete process.env[key]; else process.env[key] = was; });
}

async function serve(t, register) {
  const router = createRouter();
  register(router);
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

// ─── Installs ───────────────────────────────────────────────────────────────────────────────────

test('install, update and uninstall from both domains and a starter, with no eval files in any copy', async (t) => {
  const home = temp(t);
  const evals = join(LIVE_SKILLS_DIR, 'compare-options');
  writeFiles(evals, { 'eval-contract.md': 'answer key', 'tests/a.test.md': 'expect' });
  inLibrary(t, 'general/skills/compare-options/tests', { 'stray.md': 'expect' });
  t.after(() => rmSync(evals, { recursive: true, force: true }));

  const sources = {
    'compare-options': 'general/skills/compare-options',
    'trace-frames': 'game-development/skills/trace-frames',
    [STARTER]: `.ai-shared/skills/${STARTER}`,
  };
  for (const [name, source] of Object.entries(sources)) {
    const { results } = await installSkill(name, ['kiro'], { home });
    assert.deepEqual(results, [{ id: 'kiro', ok: true, action: 'installed' }], name);
    assert.equal(marker(home, name).source, source);
    const files = readdirSync(join(home, '.kiro/skills', name));
    assert.ok(files.includes('SKILL.md') && !files.includes('tests') && !files.includes('eval-contract.md'), files.join());
  }
  assert.ok(existsSync(join(home, '.kiro/skills/compare-options/LICENSE')));
  assert.deepEqual((await updateInstalls({ home, mcps: false })), { changes: [], errors: [] });

  const file = join(DOMAIN_LIBRARY, 'game-development/skills/trace-frames/SKILL.md');
  const before = readFileSync(file);
  t.after(() => writeFileSync(file, before));
  writeFileSync(file, `${before}\nOne more line.\n`);
  assert.deepEqual((await updateInstalls({ home, mcps: false })).changes.map((c) => [c.name, c.action]), [['trace-frames', 'updated']]);
  assert.match(read(home, '.kiro/skills/trace-frames/SKILL.md'), /One more line/);

  const summary = await skillInstallSummary({ home });
  assert.deepEqual(summary[STARTER].installed, ['kiro']);
  for (const name of Object.keys(sources)) {
    assert.equal((await uninstallSkill(name, 'all', { home })).results[0].action, 'removed');
    assert.ok(!existsSync(join(home, '.kiro/skills', name)));
  }
});

test('a copy with the old marker form is still ours; another shape is not', async (t) => {
  const home = temp(t);
  for (const [harness, source] of [['.kiro', '.ai-shared/skills/trace-frames'], ['.cursor', 'other/place/trace-frames'], ['.copilot', 'general/skills/write-brief']]) {
    writeFiles(join(home, harness, 'skills/trace-frames'), { 'SKILL.md': 'old', [INSTALL_MARKER]: JSON.stringify({ source }) });
  }
  const { targets } = await skillStatus('trace-frames', { home });
  assert.deepEqual(Object.fromEntries(targets.map((x) => [x.id, x.state])), { 'claude-code': 'absent', kiro: 'outdated', cursor: 'foreign', copilot: 'foreign', codex: 'absent' });
});

test('switching library prunes nothing; a skill this library dropped is removed', async (t) => {
  const home = temp(t);
  const other = temp(t, 'other-library-');
  const project = { key: 'project', root: temp(t, 'project-') };
  const copy = (root, name, mark) => writeFiles(join(root, name), { 'SKILL.md': skillMd(name), [INSTALL_MARKER]: JSON.stringify(mark) });
  const userDir = join(home, '.kiro/skills');
  const repoDir = join(project.root, '.kiro/skills');
  copy(userDir, 'from-other', { source: '.ai-shared/skills/from-other', repo: other });
  copy(userDir, 'dropped-here', { source: 'general/skills/dropped-here', repo: DOMAIN_LIBRARY });
  copy(userDir, 'library-gone', { source: 'general/skills/library-gone', repo: join(other, 'gone') });
  copy(repoDir, 'from-other', { source: '.ai-shared/skills/from-other' });
  writeFiles(join(home, '.claude/skills/legacy-other'), { 'SKILL.md': 'x', '.openskills.json': JSON.stringify({ source: `${other}/.ai-shared/skills/legacy-other` }) });

  // A repo copy names no library, so it is ours only when this library's history has the skill.
  writeFiles(join(DOMAIN_LIBRARY, 'general/skills/dropped-here'), { 'SKILL.md': skillMd('dropped-here') });
  git(DOMAIN_LIBRARY, 'add', 'general/skills/dropped-here');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'add');
  git(DOMAIN_LIBRARY, 'rm', '-rq', 'general/skills/dropped-here');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'drop');
  copy(repoDir, 'dropped-here', { source: 'general/skills/dropped-here' });

  const { changes, errors } = await updateInstalls({ home, repos: [project], mcps: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(changes.map((c) => [c.name, c.target, c.action]).sort(), [
    ['dropped-here', 'kiro', 'removed'], ['dropped-here', 'project:kiro', 'removed'], ['from-other', 'kiro', 'skipped'], ['library-gone', 'kiro', 'skipped'],
  ]);
  assert.deepEqual(readdirSync(userDir).sort(), ['from-other', 'library-gone']);
  assert.deepEqual(readdirSync(repoDir), ['from-other']);
  assert.ok(existsSync(join(home, '.claude/skills/legacy-other')));

  // Only an explicit uninstall removes a copy whose library is gone, though this library lacks the skill.
  assert.deepEqual((await uninstallSkill('library-gone', 'all', { home })).results, [{ id: 'kiro', ok: true, action: 'removed' }]);
  assert.deepEqual(readdirSync(userDir), ['from-other']);
  await assert.rejects(uninstallSkill('library-gone', 'all', { home }), (e) => e.status === 404);
});

test('skipped copies alone write no audit entry, from the schedule or the button; a real change does', async (t) => {
  const { runJob } = await import('../../lib/scheduler.mjs');
  const { readAudit } = await import('../../lib/audit.mjs');
  const audits = () => readAudit({ action: 'install-update' }).length;
  const home = process.env.METASKILLS_INSTALL_HOME;
  t.after(() => rmSync(join(home, '.kiro'), { recursive: true, force: true }));
  const put = (name, mark) => writeFiles(join(home, '.kiro/skills', name), { 'SKILL.md': 'older', [INSTALL_MARKER]: JSON.stringify({ source: `general/skills/${name}`, ...mark }) });
  const base = await serve(t, (r) => registerInstallRoutes(r));
  put('write-brief', { repo: join(home, 'elsewhere') });

  const before = audits();
  await runJob('install-update');
  const { changes } = await (await fetch(`${base}/api/installs/update`, { method: 'POST' })).json();
  assert.deepEqual(changes.map((c) => c.action), ['skipped']);
  assert.equal(audits(), before);

  put('compare-options', {});
  await runJob('install-update');
  assert.equal(audits(), before + 1);
});

test('an update leaves a same-named copy from another library alone; an explicit install takes it over', async (t) => {
  const home = temp(t);
  const other = temp(t, 'other-library-');
  const copy = (harness, body, mark) => writeFiles(join(home, harness, 'skills/write-brief'), { 'SKILL.md': body, [INSTALL_MARKER]: JSON.stringify({ source: '.ai-shared/skills/write-brief', ...mark }) });
  copy('.kiro', 'theirs', { repo: other });
  copy('.cursor', 'theirs', { repo: join(other, 'gone') });
  copy('.copilot', skillMd('write-brief'), { repo: other });
  copy('.agents', 'no library recorded', {});

  const skipped = (target) => ({ kind: 'skill', name: 'write-brief', target, action: 'skipped', why: 'installed from another library' });
  const { changes, errors } = await updateInstalls({ home, mcps: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(changes, [skipped('kiro'), skipped('cursor'), { kind: 'skill', name: 'write-brief', target: 'codex', action: 'updated' }]);
  for (const h of ['.kiro', '.cursor']) assert.equal(read(home, h, 'skills/write-brief/SKILL.md'), 'theirs');

  const { results } = await installSkill('write-brief', ['kiro', 'cursor', 'copilot'], { home });
  assert.ok(results.every((r) => r.ok && r.action === 'updated'));
  for (const h of ['.kiro', '.cursor', '.copilot']) {
    assert.equal(read(home, h, 'skills/write-brief/SKILL.md'), skillMd('write-brief'));
    assert.equal(marker(home, 'write-brief', `${h}/skills`).repo, DOMAIN_LIBRARY);
  }
  assert.deepEqual((await updateInstalls({ home, mcps: false })).changes, []);
});

test('a name in two domains can not be installed, updated or exported; it can be removed', async (t) => {
  const home = temp(t);
  await installSkill('write-brief', ['kiro'], { home });
  inLibrary(t, 'game-development/skills/write-brief', { 'SKILL.md': `${skillMd('write-brief')}other\n` });

  const clash = (e) => e.status === 409 && /game-development.*general/s.test(e.message);
  await assert.rejects(installSkill('write-brief', ['kiro'], { home }), (e) => e instanceof InstallError && clash(e));
  await assert.rejects(exportSkill('write-brief', 'kiro', { outDir: temp(t) }), (e) => e instanceof ExportError && clash(e));
  const { changes, errors } = await updateInstalls({ home, mcps: false });
  assert.deepEqual(changes, []);
  assert.equal(errors.length, 1);
  assert.equal((await skillStatus('write-brief', { home })).name, 'write-brief');

  const base = await serve(t, (r) => registerExportRoutes(r));
  assert.equal((await fetch(`${base}/api/exports/skill/write-brief?harness=kiro`)).status, 409);
  assert.equal((await uninstallSkill('write-brief', ['kiro'], { home })).results[0].action, 'removed');
});

test('status carries what the skill declares it needs', async (t) => {
  const home = temp(t);
  assert.deepEqual((await skillStatus('write-brief', { home })).requires.text, ['None declared']);
  inLibrary(t, 'general/skills/make-sound', { 'SKILL.md': needy('make-sound') });
  const st = await skillStatus('make-sound', { home });
  assert.deepEqual(st.requires.env, [{ name: 'SOUND_API_KEY', optional: false }]);
  assert.deepEqual(st.requires.text, ['Environment variable: SOUND_API_KEY', 'Service: Sound Lab (paid)']);
});

// ─── Targets the hub can not write to ───────────────────────────────────────────────────────────

test('in a container the home harness folders are unavailable and refused, a writable repo is not', async (t) => {
  const home = temp(t);
  const project = { key: 'project', root: temp(t, 'project-') };
  const opts = { home, repos: [project] };
  await installSkill('write-brief', ['cursor'], opts);
  writeFileSync(join(home, '.cursor/skills/write-brief/SKILL.md'), 'older');
  setEnv(t, 'METASKILLS_IN_CONTAINER', '1');

  const { targets } = await skillStatus('write-brief', opts);
  for (const x of targets) {
    assert.equal(x.unavailable, x.scope === 'user', x.id);
    if (x.unavailable) assert.match(x.reason, /container/);
  }
  const { results } = await installSkill('write-brief', ['kiro', 'project:kiro'], opts);
  assert.deepEqual(results.map((r) => [r.id, r.ok]), [['kiro', false], ['project:kiro', true]]);
  assert.match(results[0].reason, /container/);
  assert.ok(!existsSync(join(home, '.kiro')));
  const all = await installSkill('write-brief', 'all', opts);
  assert.ok(all.results.length === 5 && all.results.every((r) => !r.ok));

  const { changes, errors } = await updateInstalls({ ...opts, mcps: false });
  assert.deepEqual(changes, []);
  assert.match(errors[0].error, /container/);
  assert.equal(read(home, '.cursor/skills/write-brief/SKILL.md'), 'older');

  const base = await serve(t, (r) => registerInstallRoutes(r, { ctx: { home, repos: async () => [project] } }));
  const { skills } = await (await fetch(`${base}/api/installs/harnesses`)).json();
  assert.ok(skills.length === 5 && skills.every((h) => h.unavailable && /container/.test(h.reason)));

  process.env.METASKILLS_IN_CONTAINER = '0';
  assert.ok((await skillStatus('write-brief', opts)).targets.every((x) => !x.unavailable));
});

test('in a container an MCP registration is refused too', async (t) => {
  const mcpHome = temp(t);
  const src = join(AI_SHARED_DIR, 'mcp');
  writeFiles(src, { 'demo.mcp.json': '{"name":"demo","url":"http://127.0.0.1:9/mcp"}' });
  t.after(() => rmSync(join(src, 'demo.mcp.json')));
  setEnv(t, 'METASKILLS_IN_CONTAINER', '1');
  await assert.rejects(applyInstall('mcp', 'demo', 'install', 'all', { mcpHome }), (e) => e instanceof InstallError && /container/.test(e.message));
  assert.deepEqual(readdirSync(mcpHome), []);
});

test('a read-only folder is unavailable with the reason, for skills and workflows', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async (t) => {
  const home = temp(t);
  const root = mkdtempSync(join(process.env.METASKILLS_STATE_DIR, 'project-'));
  const project = { key: 'project', root };
  const opts = { home, repos: [project] };
  const skills = join(root, '.kiro/skills');
  const locked = [root, join(root, '.kiro'), skills];
  mkdirSync(skills, { recursive: true });
  t.after(() => { for (const d of locked) chmodSync(d, 0o755); rmSync(root, { recursive: true, force: true }); });
  await installSkill('write-brief', ['project:kiro'], opts);
  for (const d of locked) chmodSync(d, 0o555);

  const { targets } = await skillStatus('write-brief', opts);
  for (const x of targets) assert.equal(x.unavailable, x.scope === 'repo', x.id);
  assert.match(targets.find((x) => x.id === 'project:kiro').reason, /read-only/);
  const refused = [
    ...(await installSkill('write-brief', ['project:cursor'], opts)).results,
    ...(await uninstallSkill('write-brief', ['project:kiro'], opts)).results,
  ];
  assert.ok(refused.length === 2 && refused.every((r) => !r.ok && /read-only/.test(r.reason)));
  assert.ok(existsSync(join(skills, 'write-brief/SKILL.md')));

  const workflowsSrc = temp(t);
  writeFileSync(join(workflowsSrc, 'flow.workflow.json'), '{"name":"flow","steps":[]}');
  const wf = await installWorkflow('flow', 'all', { repos: [project], workflowsSrc });
  assert.match(wf.results[0].reason, /read-only/);
  assert.equal((await statusOf('workflow', 'flow', { repos: [project], workflowsSrc })).targets[0].unavailable, true);
});

// ─── Export ─────────────────────────────────────────────────────────────────────────────────────

function needy(name) {
  return `---\nname: ${name}\ndescription: "Use when a test needs a sound."\nmetadata:\n  requires-env: "SOUND_API_KEY"\n  requires-services: "Sound Lab (paid)"\n---\n\n# Sound\n\nExample: also reads OTHER_API_KEY.\n`;
}

test('an export says what to have before using it, and where it came from', async (t) => {
  inLibrary(t, 'game-development/skills/make-sound', { 'SKILL.md': needy('make-sound') });
  const outDir = temp(t);
  const r = await exportSkill('make-sound', 'kiro', { outDir, format: 'dir' });
  const md = read(r.path, 'INSTALL.md');
  assert.match(md, /## Before you use it[\s\S]*- Environment variable: SOUND_API_KEY\n- Service: Sound Lab \(paid\)/);
  assert.ok(r.warnings.includes('needs Environment variable: SOUND_API_KEY'));
  assert.ok(r.warnings.some((w) => /OTHER_API_KEY.*does not declare/.test(w)));
  const provenance = JSON.parse(read(r.path, 'make-sound/.skill-export.json'));
  assert.equal(provenance.source, 'domain-library:game-development/skills/make-sound');
  assert.deepEqual(provenance.requires, ['Environment variable: SOUND_API_KEY', 'Service: Sound Lab (paid)']);

  const plain = await exportSkill('write-brief', 'kiro', { outDir, format: 'dir' });
  assert.match(read(plain.path, 'INSTALL.md'), /Before you use it[\s\S]*None declared/);
  assert.deepEqual(plain.warnings, []);
  const starter = await exportSkill(STARTER, 'kiro', { outDir, format: 'dir' });
  assert.ok(!existsSync(join(starter.path, STARTER, 'eval-contract.md')));
  assert.ok(DEFAULT_OUT.startsWith(AI_SHARED_DIR) && !DEFAULT_OUT.startsWith(DOMAIN_LIBRARY));
});

// ─── External skills ────────────────────────────────────────────────────────────────────────────

const MIT = 'MIT License\n\nCopyright (c) Someone\n\nPermission is hereby granted, free of charge, to any person\n';
const upstreamMd = (extra = '', body = 'v1', name = 'borrowed-skill') => `---\nname: ${name}\ndescription: A borrowed skill.\n${extra}---\n\n${body}\n`;

function github(files) {
  const state = { commit: 'c1', files };
  const sha = (s) => createHash('sha1').update(s).digest('hex');
  const fetch = async (url) => {
    const json = (o) => ({ ok: true, status: 200, json: async () => o });
    if (/\/commits\//.test(url)) return json({ sha: state.commit });
    if (/\/git\/trees\//.test(url)) return json({ tree: Object.entries(state.files).map(([path, c]) => ({ path, type: 'blob', mode: '100644', sha: sha(c), size: c.length })) });
    const body = state.files[url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.+)$/)?.[1]];
    return body === undefined ? { ok: false, status: 404 } : { ok: true, status: 200, arrayBuffer: async () => Buffer.from(body) };
  };
  return { state, fetch };
}

function flat(t) {
  const root = temp(t);
  mkdirSync(join(root, 'skills'));
  return { skillsDir: join(root, 'skills'), registryPath: join(root, 'external-skills.json'), dir: join(root, 'skills/borrowed-skill') };
}

test('an external install into a domain library needs --domain, and update finds it there', async (t) => {
  const gh = github({ 'SKILL.md': upstreamMd(), LICENSE: MIT });
  const dir = join(DOMAIN_LIBRARY, 'general/skills/borrowed-skill');
  t.after(() => { rmSync(dir, { recursive: true, force: true }); external.writeRegistry({}); });
  const install = (opts) => external.installSkill('someone/thing', { fetch: gh.fetch, ...opts });

  await assert.rejects(install({}), (e) => e.code === 'domain' && /--domain.*game-development, general/.test(e.message));
  for (const domain of ['../out', '.ai-shared', 'node_modules']) await assert.rejects(install({ domain }), (e) => e.code === 'domain');
  symlinkSync(temp(t), join(DOMAIN_LIBRARY, 'linked'));
  t.after(() => rmSync(join(DOMAIN_LIBRARY, 'linked')));
  await assert.rejects(install({ domain: 'linked' }), (e) => e.code === 'domain');
  assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain', '--', 'general', 'game-development'), '');

  await install({ domain: 'general' });
  assert.ok(existsSync(join(dir, 'SKILL.md')));
  assert.ok(existsSync(join(AI_SHARED_DIR, 'external-skills.json')) && !existsSync(join(DOMAIN_LIBRARY, '.ai-shared')));
  await assert.rejects(install({ domain: 'game-development', force: true }), (e) => e.code === 'domain');

  gh.state.commit = 'c2';
  gh.state.files['SKILL.md'] = upstreamMd('', 'v2');
  assert.equal((await external.checkSkill('borrowed-skill', { fetch: gh.fetch })).modified, false);
  assert.equal((await external.updateSkill('borrowed-skill', { fetch: gh.fetch })).updated, true);
  assert.match(read(dir, 'SKILL.md'), /v2/);

  inLibrary(t, 'game-development/skills/borrowed-skill', { 'SKILL.md': upstreamMd() });
  await assert.rejects(external.updateSkill('borrowed-skill', { fetch: gh.fetch }), (e) => e.code === 'clash');
});

test('an external skill can not take the name of a skill of ours or a starter', async () => {
  for (const name of ['write-brief', STARTER]) {
    const gh = github({ 'SKILL.md': upstreamMd('', 'v1', name) });
    await assert.rejects(external.installSkill('someone/thing', { fetch: gh.fetch, domain: 'general' }), (e) => e.code === 'collision', name);
  }
});

test('a GitHub skill is credited inside its frontmatter, with the licence file of the repo above it', async (t) => {
  const sb = flat(t);
  const gh = github({ 'skills/borrowed/SKILL.md': upstreamMd('metadata:\n    version: "1"\n    nested:\n      a: b\n'), LICENSE: MIT, 'skills/other/LICENSE': 'not this one' });
  const r = await external.installSkill('someone/thing/skills/borrowed#v1', { ...sb, fetch: gh.fetch });
  const content = read(sb.dir, 'SKILL.md');
  assert.deepEqual(parseCredits(content), {
    credits: [{ author: 'someone', project: 'thing', licence: 'MIT', url: 'https://github.com/someone/thing/tree/v1/skills/borrowed' }], errors: [], declared: true,
  });
  assert.match(content, /\n {2}version: "1"\n {2}nested:\n {4}a: b\n/, 'the other keys line up with the credit');
  assert.equal(read(sb.dir, 'LICENSE'), MIT);
  assert.deepEqual(r.warnings, []);
  assert.equal((await external.checkSkill('borrowed-skill', { ...sb, fetch: gh.fetch })).modified, false, 'our credit is not a local edit');

  gh.state.commit = 'c2';
  gh.state.files['skills/borrowed/SKILL.md'] = upstreamMd('', 'v2');
  await external.updateSkill('borrowed-skill', { ...sb, fetch: gh.fetch });
  assert.equal(parseCredits(read(sb.dir, 'SKILL.md')).credits[0].author, 'someone');
  assert.equal(read(sb.dir, 'LICENSE'), MIT);
});

test('no licence is said and warned about; credits the author wrote are kept', async (t) => {
  const none = flat(t);
  const r = await external.installSkill('someone/thing', { ...none, fetch: github({ 'SKILL.md': upstreamMd() }).fetch });
  assert.equal(parseCredits(read(none.dir, 'SKILL.md')).credits[0].licence, 'no licence stated');
  assert.match(r.warnings.join(), /states no licence/);
  assert.ok(!('warnings' in external.readRegistry(none.registryPath)['borrowed-skill']));

  const own = flat(t);
  const line = '  credits: "First Author, original (MIT), https://example.test/original"\n';
  await external.installSkill('someone/thing', { ...own, fetch: github({ 'SKILL.md': upstreamMd(`metadata:\n${line}`), LICENSE: MIT }).fetch });
  assert.equal(read(own.dir, 'SKILL.md'), upstreamMd(`metadata:\n${line}`));

  const inline = flat(t);
  const w = await external.installSkill('someone/thing', { ...inline, fetch: github({ 'SKILL.md': upstreamMd('metadata: { version: "1" }\n'), LICENSE: MIT }).fetch });
  assert.equal(read(inline.dir, 'SKILL.md'), upstreamMd('metadata: { version: "1" }\n'), 'frontmatter we can not extend safely is left alone');
  assert.match(w.warnings.join(), /could not add the credit.*someone, thing \(MIT\)/);
});

test('licences are named from their text, and an unknown text is not guessed', async (t) => {
  const cases = [
    ['                                 Apache License\n                           Version 2.0, January 2004\n', '', 'Apache-2.0'],
    ['                    GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007\n', '', 'GPL-3.0'],
    ['Ask me first.\n', '', 'see the licence file'],
    ['Ask me first.\n', 'license: "Custom (v1); ask"\n', 'Custom v1 ask'],
  ];
  for (const [LICENSE, extra, want] of cases) {
    const sb = flat(t);
    await external.installSkill('someone/thing', { ...sb, fetch: github({ 'SKILL.md': upstreamMd(extra), LICENSE }).fetch });
    assert.equal(parseCredits(read(sb.dir, 'SKILL.md')).credits[0]?.licence, want);
  }
});

test('a skill installed before credits existed gets one on the next update', async (t) => {
  const sb = flat(t);
  const gh = github({ 'SKILL.md': upstreamMd(), LICENSE: MIT });
  await external.installSkill('someone/thing', { ...sb, fetch: gh.fetch });
  writeFileSync(join(sb.dir, 'SKILL.md'), upstreamMd());
  const { hashSkillDir } = await import('../../tooling/generate-skills.mjs');
  const registry = external.readRegistry(sb.registryPath);
  registry['borrowed-skill'].contentHash = await hashSkillDir(sb.dir);
  external.writeRegistry(registry, sb.registryPath);

  assert.equal((await external.updateSkill('borrowed-skill', { ...sb, fetch: gh.fetch })).updated, true);
  assert.equal(parseCredits(read(sb.dir, 'SKILL.md')).credits.length, 1);
  assert.equal((await external.updateSkill('borrowed-skill', { ...sb, fetch: gh.fetch })).updated, false);
});

// ─── Validate and judge ─────────────────────────────────────────────────────────────────────────

test('bad credits and needs are errors in our skill and warnings in a third-party one', async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'SKILL.md'), skillMd('write-thing').replace('\n---\n\n', '\nmetadata:\n  credits: "nobody"\n  requires-env: "lower_case"\n---\n\n'));
  const ours = await validateSkillPackage(dir, 'write-thing');
  assert.equal(ours.errors.filter((e) => /credits|requires-env/.test(e)).length, 2);
  const theirs = await validateSkillPackage(dir, 'write-thing', { external: true });
  assert.deepEqual(theirs.errors, []);
  assert.equal(theirs.warnings.length, 2);
});

test('the naming rule warns for a skill already in the library and stops a new one; repos may be left out', async (t) => {
  inLibrary(t, 'general/skills/reword', { 'SKILL.md': skillMd('reword') });
  const live = await validateSkillPackage(join(DOMAIN_LIBRARY, 'general/skills/reword'), 'reword');
  assert.deepEqual(live.errors, []);
  assert.ok(live.warnings.length);
  const draft = temp(t);
  writeFileSync(join(draft, 'SKILL.md'), skillMd('polish'));
  assert.ok((await validateSkillPackage(draft, 'polish')).errors.length);
});

const run = (script, ...args) => {
  const r = spawnSync(process.execPath, [join(APP, 'tooling', script), ...args], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  return { status: r.status, out: r.stdout + r.stderr };
};

test('skills:validate passes on the fixture and fails on a clash', async (t) => {
  const ok = run('validate.mjs');
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /Validated 3 skills/);
  inLibrary(t, 'game-development/skills/write-brief', { 'SKILL.md': skillMd('write-brief') });
  const clash = run('validate.mjs');
  assert.equal(clash.status, 1);
  assert.match(clash.out, /game-development\/skills\/write-brief and general\/skills\/write-brief/);
});

test('the forbidden strings check reads the skills in the domain folders', async (t) => {
  const config = join(AI_SHARED_DIR, 'context/forbidden-strings.yaml');
  const before = readFileSync(config);
  t.after(() => writeFileSync(config, before));
  writeFileSync(config, 'strings:\n  - Trace Frames\n');
  const r = run('validate.mjs');
  assert.equal(r.status, 1);
  assert.match(r.out, /game-development\/skills\/trace-frames\/SKILL\.md: contains forbidden string/);
});

test('scores cover every domain, block nothing, and stay out of the library', () => {
  const r = run('judge-skills.mjs');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(Object.keys(JSON.parse(read(AI_SHARED_DIR, 'generated/skill-scores.json'))).sort(), ['compare-options', 'trace-frames', 'write-brief']);
  assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '');
});
