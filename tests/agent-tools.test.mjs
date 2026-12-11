/**
 * agent-tools.test.mjs — bench/agent/tools.mjs: schemas, confinement, caps, Edit semantics, Skill.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { TOOL_DEFINITIONS, createTools, CAPS, globToRegExp, validateInput } from '../bench/agent/tools.mjs';

let root; let wt; let extra; let skills; let outside; let tools;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'ms-tools-'));
  wt = join(root, 'wt');
  extra = join(root, 'extra');
  skills = join(root, 'skills');
  outside = join(root, 'outside');
  for (const d of [wt, extra, skills, outside]) mkdirSync(d, { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', wt, ...a], { stdio: 'ignore' });
  g('init', '-q');
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo\nthree\n');
  mkdirSync(join(wt, 'src'));
  writeFileSync(join(wt, 'src', 'x.js'), 'const a = 1;\nconst b = 2;\n');
  g('add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  writeFileSync(join(extra, 'e.txt'), 'extra repo file\n');
  writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET\n');
  symlinkSync(outside, join(wt, 'link-out'));
  mkdirSync(join(skills, 'demo-skill', 'refs'), { recursive: true });
  writeFileSync(join(skills, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: demo\n---\nBody of demo.\n');
  writeFileSync(join(skills, 'demo-skill', 'refs', 'r.md'), 'ref\n');
  tools = createTools({ worktree: wt, addDirs: [extra], skillsDir: skills, parentEnv: { PATH: process.env.PATH, HOME: root }, home: root });
});
after(() => rmSync(root, { recursive: true, force: true }));

const run = (name, input) => tools.execute({ id: 't', name, input });

test('there are exactly seven tools with strict schemas', () => {
  assert.deepEqual(TOOL_DEFINITIONS.map((t) => t.name), ['Bash', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'Skill']);
  for (const t of TOOL_DEFINITIONS) {
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
    assert.ok(Array.isArray(t.inputSchema.required) && t.inputSchema.required.length, t.name);
    assert.ok(t.description.length > 10);
  }
});

test('invalid input is rejected before anything runs', async () => {
  const bad = [
    ['Bash', {}], ['Bash', { command: 5 }], ['Bash', { command: 'echo hi', extra: 1 }], ['Bash', { command: 'x', timeout_ms: 9_999_999 }],
    ['Read', { file_path: 'a.txt', limit: 99999 }], ['Edit', { file_path: 'a.txt', old_string: '', new_string: 'x' }], ['Nope', {}],
  ];
  for (const [n, i] of bad) {
    const r = await run(n, i);
    assert.equal(r.isError, true, `${n} ${JSON.stringify(i)}`);
  }
  // The invalid Bash with an extra property must not have run.
  const r = await run('Bash', { command: 'touch SHOULD_NOT_EXIST', bogus: true });
  assert.equal(r.isError, true);
  assert.ok(!existsSync(join(wt, 'SHOULD_NOT_EXIST')));
});

test('validateInput matches the schema contract', () => {
  assert.match(validateInput({ a: 1 }, { type: 'object', properties: {}, additionalProperties: false }), /not an allowed/);
  assert.equal(validateInput({}, { type: 'object', properties: {} }), null);
});

test('Bash runs in the worktree, reports the exit code, flags failures', async () => {
  const ok = await run('Bash', { command: 'pwd; echo hi' });
  assert.equal(ok.isError, false);
  assert.match(ok.content, new RegExp(wt));
  assert.match(ok.content, /\[exit code: 0\]/);
  const bad = await run('Bash', { command: 'echo oops >&2; exit 3' });
  assert.equal(bad.isError, true);
  assert.match(bad.content, /oops/);
  assert.match(bad.content, /\[exit code: 3\]/);
  const slow = await run('Bash', { command: 'sleep 30', timeout_ms: 300 });
  assert.equal(slow.isError, true);
  assert.match(slow.content, /timed out/);
});

test('Bash output is capped at 30 KB (head and tail)', async () => {
  const r = await run('Bash', { command: 'echo HEAD; head -c 300000 /dev/zero | tr "\\0" y; echo; echo TAIL' });
  assert.ok(r.content.length < CAPS.bashBytes + 200, `got ${r.content.length}`);
  assert.match(r.content, /HEAD/);
  assert.match(r.content, /TAIL/);
});

test('Read: relative and absolute paths, offset/limit, 2000-line cap', async () => {
  let r = await run('Read', { file_path: 'a.txt' });
  assert.match(r.content, /1\tone/);
  assert.match(r.content, /3\tthree/);
  r = await run('Read', { file_path: join(wt, 'a.txt'), offset: 2, limit: 1 });
  assert.match(r.content, /2\ttwo/);
  assert.doesNotMatch(r.content, /three\n/);
  writeFileSync(join(wt, 'big.txt'), Array.from({ length: 2500 }, (_, i) => `line${i + 1}`).join('\n'));
  r = await run('Read', { file_path: 'big.txt' });
  assert.match(r.content, /line2000/);
  assert.doesNotMatch(r.content, /line2001/);
  assert.match(r.content, /truncated/);
  r = await run('Read', { file_path: join(extra, 'e.txt') });
  assert.match(r.content, /extra repo file/);
  r = await run('Read', { file_path: join(skills, 'demo-skill', 'SKILL.md') });
  assert.match(r.content, /Body of demo/);
});

test('confinement: ../ escapes, absolute outside paths and symlink exits are refused', async () => {
  for (const p of ['../outside/secret.txt', '../../etc/passwd', join(outside, 'secret.txt'), '/etc/passwd', 'link-out/secret.txt']) {
    const r = await run('Read', { file_path: p });
    assert.equal(r.isError, true, p);
    assert.doesNotMatch(r.content, /TOPSECRET/);
  }
  const w = await run('Write', { file_path: '../outside/pwn.txt', content: 'x' });
  assert.equal(w.isError, true);
  assert.ok(!existsSync(join(outside, 'pwn.txt')));
  const w2 = await run('Write', { file_path: 'link-out/pwn.txt', content: 'x' });
  assert.equal(w2.isError, true);
  assert.ok(!existsSync(join(outside, 'pwn.txt')));
  assert.equal((await run('Glob', { pattern: '*', path: '../outside' })).isError, true);
  assert.equal((await run('Grep', { pattern: 'TOP', path: outside })).isError, true);
});

test('the skills dir is read-only', async () => {
  const w = await run('Write', { file_path: join(skills, 'demo-skill', 'new.md'), content: 'x' });
  assert.equal(w.isError, true);
  const e = await run('Edit', { file_path: join(skills, 'demo-skill', 'SKILL.md'), old_string: 'demo', new_string: 'x' });
  assert.equal(e.isError, true);
  assert.match(readFileSync(join(skills, 'demo-skill', 'SKILL.md'), 'utf8'), /Body of demo/);
});

test('Write creates parents in the worktree and extra repos', async () => {
  assert.equal((await run('Write', { file_path: 'deep/er/f.txt', content: 'hello' })).isError, false);
  assert.equal(readFileSync(join(wt, 'deep/er/f.txt'), 'utf8'), 'hello');
  assert.equal((await run('Write', { file_path: join(extra, 'w.txt'), content: 'in extra' })).isError, false);
  assert.equal(readFileSync(join(extra, 'w.txt'), 'utf8'), 'in extra');
});

test('Edit: exact match, unique unless replace_all, no-op and missing text are errors', async () => {
  writeFileSync(join(wt, 'ed.txt'), 'foo bar foo\n$& stays\n');
  let r = await run('Edit', { file_path: 'ed.txt', old_string: 'foo', new_string: 'baz' });
  assert.equal(r.isError, true, 'two matches need replace_all');
  assert.match(r.content, /2 places/);
  r = await run('Edit', { file_path: 'ed.txt', old_string: 'nope', new_string: 'x' });
  assert.equal(r.isError, true);
  r = await run('Edit', { file_path: 'ed.txt', old_string: 'foo', new_string: 'foo' });
  assert.equal(r.isError, true);
  r = await run('Edit', { file_path: 'ed.txt', old_string: 'bar', new_string: '$&-$1' });
  assert.equal(r.isError, false);
  assert.match(readFileSync(join(wt, 'ed.txt'), 'utf8'), /foo \$&-\$1 foo/, 'replacement text is literal');
  r = await run('Edit', { file_path: 'ed.txt', old_string: 'foo', new_string: 'qux', replace_all: true });
  assert.equal(r.isError, false);
  assert.equal(readFileSync(join(wt, 'ed.txt'), 'utf8').match(/qux/g).length, 2);
});

test('Glob: patterns, 500-entry cap', async () => {
  let r = await run('Glob', { pattern: '**/*.js' });
  assert.match(r.content, /src\/x\.js/);
  r = await run('Glob', { pattern: 'src/*.{js,ts}' });
  assert.match(r.content, /x\.js/);
  mkdirSync(join(wt, 'many'));
  for (let i = 0; i < 520; i++) writeFileSync(join(wt, 'many', `f${i}.dat`), '');
  r = await run('Glob', { pattern: 'many/*.dat' });
  assert.equal(r.content.split('\n').filter((l) => l.endsWith('.dat')).length, 500);
  assert.match(r.content, /truncated at 500/);
  assert.ok(globToRegExp('**/*.md').test('a/b/c.md') && globToRegExp('**/*.md').test('c.md'));
});

test('Grep: matches, glob filter, 200-match cap, bad regex', async () => {
  let r = await run('Grep', { pattern: 'const b' });
  assert.match(r.content, /x\.js:2:const b = 2;/);
  r = await run('Grep', { pattern: 'one', glob: '*.js' });
  assert.equal(r.content, 'No matches.');
  writeFileSync(join(wt, 'rep.txt'), 'hit\n'.repeat(300));
  r = await run('Grep', { pattern: '^hit$', path: 'rep.txt' });
  assert.equal(r.content.split('\n').filter((l) => /rep\.txt:\d+:hit/.test(l)).length, 200);
  assert.match(r.content, /truncated at 200/);
  r = await run('Grep', { pattern: '(' });
  assert.equal(r.isError, true);
});

test('Skill returns SKILL.md and its files; unknown or none installed is an error', async () => {
  const r = await run('Skill', { skill: 'demo-skill' });
  assert.equal(r.isError, false);
  assert.match(r.content, /Body of demo/);
  assert.match(r.content, /refs\/r\.md/);
  assert.equal((await run('Skill', { skill: 'plugin:demo-skill' })).isError, false);
  const u = await run('Skill', { skill: 'nope' });
  assert.equal(u.isError, true);
  assert.match(u.content, /Unknown skill/);
  assert.equal((await run('Skill', { skill: '../x' })).isError, true);
  const none = createTools({ worktree: wt, skillsDir: join(root, 'empty-skills'), parentEnv: { PATH: process.env.PATH } });
  const n = await none.execute({ id: 'n', name: 'Skill', input: { skill: 'demo-skill' } });
  assert.equal(n.isError, true);
  assert.match(n.content, /No skills are installed/);
});
