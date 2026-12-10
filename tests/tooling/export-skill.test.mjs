/**
 * export-skill.test.mjs — packaging one skill for a harness, for someone without this repo.
 *
 * What matters most: the grader's files never leave, a package that would not work for the
 * recipient (missing referenced file, spec-breaking frontmatter, a secret) is never written, and
 * the archive extracts into exactly the folder the harness reads, with scripts still executable.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, chmodSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import {
  exportSkill, checkSkillForExport, frontmatterValue, referencedPaths, harnessFor, installInstructions,
  ExportError, EXPORT_MARKER, EXPORT_HARNESSES, DESCRIPTION_MAX,
} from '../../tooling/export-skill.mjs';

const desc = (n) => 'Does one thing. '.repeat(Math.ceil(n / 16)).slice(0, n).trim();

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillsSrc = join(root, 'skills');
  const outDir = join(root, 'out');
  const addSkill = (name, { description = 'Do a thing. Use when asked to do the thing.', body = 'Run `scripts/run.sh`.', script = true } = {}) => {
    const dir = join(skillsSrc, name);
    mkdirSync(join(dir, 'tests'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: |\n  ${description}\nlicense: Apache-2.0\n---\n\n# ${name}\n\n${body}\n`);
    writeFileSync(join(dir, 'tests', `${name}.test.md`), 'grading rubric');
    writeFileSync(join(dir, 'eval-contract.md'), 'answer key');
    if (script) {
      mkdirSync(join(dir, 'scripts'));
      writeFileSync(join(dir, 'scripts', 'run.sh'), '#!/bin/bash\necho ok\n');
      chmodSync(join(dir, 'scripts', 'run.sh'), 0o755);
    }
    return dir;
  };
  return { root, skillsSrc, outDir, addSkill, opts: { skillsSrc, outDir, forbiddenStrings: [] } };
}

test('reads a block-scalar description as one line, and a plain one as is', () => {
  const md = '---\nname: demo\ndescription: |\n  First line\n  second line.\nlicense: MIT\n---\nbody';
  assert.equal(frontmatterValue(md, 'description'), 'First line second line.');
  assert.equal(frontmatterValue(md, 'name'), 'demo');
  assert.equal(frontmatterValue('---\nname: "q"\n---', 'name'), 'q');
  assert.equal(frontmatterValue('no frontmatter', 'name'), null);
});

test('finds the package paths SKILL.md points at, not look-alikes inside other paths', () => {
  assert.deepEqual(referencedPaths('run scripts/a.sh, then read references/b.md and assets/c.png. Not ~/x/scripts/d.sh'), ['assets/c.png', 'references/b.md', 'scripts/a.sh']);
});

test('exports a tar.gz holding <name>/ and INSTALL.md, without tests or the contract', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill');
  const r = await exportSkill('demo-skill', 'claude-code', s.opts);
  assert.equal(r.path, join(s.outDir, 'demo-skill-claude-code.tar.gz'));
  const members = execFileSync('tar', ['-tzf', r.path], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
  assert.ok(members.includes('INSTALL.md'));
  assert.ok(members.includes('demo-skill/SKILL.md'));
  assert.ok(members.includes('demo-skill/scripts/run.sh'));
  assert.ok(members.includes(`demo-skill/${EXPORT_MARKER}`));
  assert.ok(!members.some((m) => m.includes('tests') || m.includes('eval-contract')), `grader files leaked: ${members}`);
});

test('the INSTALL.md command extracts exactly the skill folder, script still executable', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill');
  const r = await exportSkill('demo-skill', 'kiro', s.opts);
  const target = join(s.root, 'home', '.kiro', 'skills');
  mkdirSync(target, { recursive: true });
  execFileSync('tar', ['-xzf', r.path, '-C', target, 'demo-skill']);
  assert.deepEqual(readdirSync(target), ['demo-skill'], 'INSTALL.md must not land in the skills folder');
  assert.ok(statSync(join(target, 'demo-skill', 'scripts', 'run.sh')).mode & 0o100, 'script lost its executable bit');
  const marker = JSON.parse(readFileSync(join(target, 'demo-skill', EXPORT_MARKER), 'utf8'));
  assert.equal(marker.harness, 'kiro');
  assert.equal(marker.skill, 'demo-skill');
});

test('zip and dir formats carry the same content', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill');
  const z = await exportSkill('demo-skill', 'codex', { ...s.opts, format: 'zip' });
  const zipList = execFileSync('unzip', ['-Z1', z.path], { encoding: 'utf8' });
  assert.match(zipList, /demo-skill\/SKILL\.md/);
  assert.doesNotMatch(zipList, /eval-contract|tests\//);
  const d = await exportSkill('demo-skill', 'cursor', { ...s.opts, format: 'dir' });
  assert.ok(existsSync(join(d.path, 'demo-skill', 'scripts', 'run.sh')));
  assert.ok(existsSync(join(d.path, 'INSTALL.md')));
  assert.ok(!existsSync(join(d.path, 'demo-skill', 'tests')));
});

test('refuses a skill whose SKILL.md points at a file the package does not have', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill', { body: 'Run `scripts/missing.sh`.', script: false });
  await assert.rejects(exportSkill('demo-skill', 'claude-code', s.opts), (e) => e instanceof ExportError && /scripts\/missing\.sh/.test(e.message));
  assert.ok(!existsSync(s.outDir) || readdirSync(s.outDir).length === 0, 'nothing is written when a check fails');
});

test('refuses a secret or a forbidden string anywhere in the package', async (t) => {
  const s = sandbox(t);
  const dir = s.addSkill('demo-skill');
  writeFileSync(join(dir, 'scripts', 'key.pem'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n');
  await assert.rejects(exportSkill('demo-skill', 'claude-code', s.opts), /private key/);
  rmSync(join(dir, 'scripts', 'key.pem'));
  await assert.rejects(exportSkill('demo-skill', 'claude-code', { ...s.opts, forbiddenStrings: ['echo ok'] }), /forbidden string "echo ok"/);
});

test('a description over the spec limit blocks Codex and generic, warns elsewhere, and can be overridden', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill', { description: desc(DESCRIPTION_MAX + 50) });
  await assert.rejects(exportSkill('demo-skill', 'codex', s.opts), /Codex rejects a longer one/);
  await assert.rejects(exportSkill('demo-skill', 'generic', s.opts), /strict harnesses such as Codex reject a longer one/);
  const claude = await exportSkill('demo-skill', 'claude-code', s.opts);
  assert.ok(claude.warnings.some((w) => /Codex will reject it/.test(w)));
  const forced = await exportSkill('demo-skill', 'codex', { ...s.opts, allowLongDescription: true });
  assert.ok(forced.warnings.some((w) => /description is \d+ characters/.test(w)));
});

test('a name that does not match its folder is an error', async (t) => {
  const s = sandbox(t);
  const dir = s.addSkill('demo-skill');
  const r = await checkSkillForExport(dir, 'other-name', harnessFor('claude-code'));
  assert.ok(r.errors.some((e) => /does not match the folder/.test(e)));
});

test('references to this repo are warnings, kept in the provenance file', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill', { body: 'Run `scripts/run.sh`. Then npx openskills read other-skill and see .ai-shared/docs/x.md.' });
  const r = await exportSkill('demo-skill', 'copilot', { ...s.opts, format: 'dir' });
  assert.ok(r.warnings.some((w) => /openskills/.test(w)));
  assert.ok(r.warnings.some((w) => /\.ai-shared\//.test(w)));
  const marker = JSON.parse(readFileSync(join(r.path, 'demo-skill', EXPORT_MARKER), 'utf8'));
  assert.deepEqual(marker.warnings, r.warnings);
});

test('unknown harness, format or skill are clear errors', async (t) => {
  const s = sandbox(t);
  s.addSkill('demo-skill');
  await assert.rejects(exportSkill('demo-skill', 'notepad', s.opts), /unknown harness 'notepad'/);
  await assert.rejects(exportSkill('demo-skill', 'kiro', { ...s.opts, format: 'rar' }), /unknown format 'rar'/);
  await assert.rejects(exportSkill('nope', 'kiro', s.opts), /no skill 'nope'/);
});

test('every installable harness can be exported for, plus generic, and each INSTALL.md names its folder', () => {
  const ids = EXPORT_HARNESSES.map((h) => h.id);
  for (const id of ['claude-code', 'kiro', 'cursor', 'copilot', 'codex', 'generic']) assert.ok(ids.includes(id), id);
  const md = installInstructions('demo-skill', harnessFor('copilot'), 'tar.gz', 'demo-skill-copilot.tar.gz');
  assert.match(md, /~\/\.copilot\/skills\/demo-skill\//);
  assert.match(md, /<repo>\/\.github\/skills\/demo-skill\//);
  assert.match(md, /tar -xzf demo-skill-copilot\.tar\.gz -C ~\/\.copilot\/skills demo-skill/);
});
