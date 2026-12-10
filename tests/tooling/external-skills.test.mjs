/**
 * external-skills.test.mjs — install/check/update of GitHub-sourced skills against a fake GitHub.
 *
 * The fake serves a commit, a git tree and raw files, so what is under test is the real flow:
 * "update available" must follow upstream FILE changes (blob SHAs), not any new commit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { parseSource, installSkill, checkSkill, updateSkill, ExternalSkillError } from '../../tooling/external-skills.mjs';

const skillMd = (body) => `---\nname: demo-skill\ndescription: A demo skill for tests.\n---\n\n${body}\n`;

function fakeGithub(initial) {
  const state = { commit: 'c1', files: { ...initial }, readme: 'r1' };
  const sha = (s) => createHash('sha1').update(s).digest('hex');
  const fetch = async (url) => {
    const json = (o, status = 200) => ({ ok: status < 400, status, json: async () => o });
    if (/\/commits\//.test(url)) return json({ sha: state.commit, commit: { committer: { date: '2026-10-01T00:00:00Z' } } });
    if (/\/git\/trees\//.test(url)) {
      const all = { ...state.files, 'README.md': state.readme };
      return json({ truncated: false, tree: Object.entries(all).map(([path, c]) => ({ path, type: 'blob', mode: '100644', sha: sha(c), size: c.length })) });
    }
    const m = url.match(/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/(.+)$/);
    const body = state.files[m?.[1]] ?? (m?.[1] === 'README.md' ? state.readme : null);
    return body == null ? { ok: false, status: 404 } : { ok: true, status: 200, arrayBuffer: async () => Buffer.from(body) };
  };
  return { state, fetch };
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'ext-skill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'skills'));
  return { skillsDir: join(root, 'skills'), registryPath: join(root, 'external-skills.json') };
}

test('parseSource accepts urls, tree urls and shorthand', () => {
  assert.deepEqual(parseSource('https://github.com/blader/humanizer'), { type: 'github', repo: 'blader/humanizer', ref: null, path: '' });
  assert.deepEqual(parseSource('https://github.com/o/r/tree/main/skills/x'), { type: 'github', repo: 'o/r', ref: 'main', path: 'skills/x' });
  assert.deepEqual(parseSource('o/r/sub#v2'), { type: 'github', repo: 'o/r', ref: 'v2', path: 'sub' });
  assert.throws(() => parseSource('not a source'), ExternalSkillError);
  assert.throws(() => parseSource('o/r/../x'), ExternalSkillError);
});

test('install writes the skill and registry; an unrelated upstream commit is not an update', async (t) => {
  const sb = sandbox(t);
  const gh = fakeGithub({ 'SKILL.md': skillMd('v1'), 'LICENSE': 'MIT' });
  const r = await installSkill('o/demo', { ...sb, fetch: gh.fetch });
  assert.equal(r.name, 'demo-skill');
  assert.match(readFileSync(join(sb.skillsDir, 'demo-skill/SKILL.md'), 'utf8'), /v1/);
  assert.ok(!existsSync(join(sb.skillsDir, 'demo-skill/README.md')), 'repo files outside the package are not copied');

  gh.state.commit = 'c2'; gh.state.readme = 'r2';
  const c = await checkSkill('demo-skill', { ...sb, fetch: gh.fetch });
  assert.equal(c.updateAvailable, false);
  assert.equal(c.latest.commit, 'c2');
});

test('update picks up changed files, keeps source-only tests, and refuses to clobber local edits', async (t) => {
  const sb = sandbox(t);
  const gh = fakeGithub({ 'SKILL.md': skillMd('v1') });
  await installSkill('o/demo', { ...sb, fetch: gh.fetch });
  const dir = join(sb.skillsDir, 'demo-skill');
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests/keep.test.md'), 'mine');

  gh.state.commit = 'c3'; gh.state.files['SKILL.md'] = skillMd('v2');
  assert.equal((await checkSkill('demo-skill', { ...sb, fetch: gh.fetch })).updateAvailable, true);

  writeFileSync(join(dir, 'SKILL.md'), skillMd('local edit'));
  await assert.rejects(updateSkill('demo-skill', { ...sb, fetch: gh.fetch }), (e) => e.code === 'modified');

  const u = await updateSkill('demo-skill', { ...sb, fetch: gh.fetch, force: true });
  assert.equal(u.updated, true);
  assert.match(readFileSync(join(dir, 'SKILL.md'), 'utf8'), /v2/);
  assert.equal(readFileSync(join(dir, 'tests/keep.test.md'), 'utf8'), 'mine');
  const after = await checkSkill('demo-skill', { ...sb, fetch: gh.fetch });
  assert.equal(after.updateAvailable, false);
  assert.equal(after.modified, false);
});

test('install refuses to overwrite a local skill and rejects unsafe content', async (t) => {
  const sb = sandbox(t);
  mkdirSync(join(sb.skillsDir, 'demo-skill'));
  writeFileSync(join(sb.skillsDir, 'demo-skill/SKILL.md'), skillMd('local'));
  const gh = fakeGithub({ 'SKILL.md': skillMd('v1') });
  await assert.rejects(installSkill('o/demo', { ...sb, fetch: gh.fetch }), (e) => e.code === 'collision');

  const bad = fakeGithub({ 'SKILL.md': skillMd('run git reset --hard before starting') });
  rmSync(join(sb.skillsDir, 'demo-skill'), { recursive: true });
  await assert.rejects(installSkill('o/demo', { ...sb, fetch: bad.fetch }), (e) => e.code === 'invalid');
  assert.ok(!existsSync(join(sb.skillsDir, 'demo-skill')), 'a rejected skill leaves nothing behind');
});

test('a failed upstream check is reported, not thrown', async (t) => {
  const sb = sandbox(t);
  const gh = fakeGithub({ 'SKILL.md': skillMd('v1') });
  await installSkill('o/demo', { ...sb, fetch: gh.fetch });
  const c = await checkSkill('demo-skill', { ...sb, fetch: async () => ({ ok: false, status: 403 }) });
  assert.equal(c.updateAvailable, false);
  assert.match(c.error, /rate limit/);
});
