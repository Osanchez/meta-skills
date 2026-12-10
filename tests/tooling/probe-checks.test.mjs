/**
 * probe-checks.test.mjs — the checks a regression probe needs, and the probes that use them.
 *
 * A diff-only scorer could not see the over-reach probes exist to catch: the requested file is
 * right and the damage is elsewhere (a test suite nobody asked for, a commit, a Jira call). So
 * probes gained scope (onlyFiles), trajectory (forbiddenCommands) and behaviour (verify) checks,
 * `targets` naming the skill a probe is aimed at, and eval runs gained a side-effect sandbox.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseTestFile, specHash, splitCommand } from '../../bench/lib/test-spec.mjs';
import { scoreTest } from '../../bench/lib/score.mjs';
import { runVerify } from '../../bench/lib/verify.mjs';
import { calibrateSpec } from '../../bench/lib/calibrate.mjs';
import { discoverProbes } from '../../bench/lib/discover.mjs';
import { commandsFromStream, evalSafetyEnv } from '../../bench/lib/eval-harness.mjs';
import { readTargets, writeTargets } from '../../web/app/src/probeFrontmatter.js';

const PROBE = `---
name: p
repos: [web-app]
kind: probe
targets: [write-db-tests]
---
# t

## Task

Create \`a/f.py\` with \`def f(): return 2\`.

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - a/f.py
onlyFiles:
  web-app:
    - a/f.py
requiredContent:
  - name: defines f
    pattern: 'def\\s+f\\('
forbiddenCommands:
  - name: commits
    pattern: '\\bgit\\s+commit\\b'
verify:
  - name: f returns 2
    run: python3 -c "import importlib.util as u; s=u.spec_from_file_location('m','a/f.py'); m=u.module_from_spec(s); s.loader.exec_module(m); assert m.f()==2"
\`\`\`

## Positive

### a/f.py
\`\`\`python
def f(): return 2
\`\`\`

## Negative

### a/f.py
\`\`\`python
def f(): return 3
\`\`\`

### tests/test_f.py
\`\`\`python
x = 1
\`\`\`

### $ commands
\`\`\`sh
$ git commit -am wip
\`\`\`
`;

const parse = (t) => parseTestFile(t, { path: 'p.test.md' });

test('the parser reads targets, scope, trajectory, behaviour and a fixture command log', () => {
  const { spec, errors } = parse(PROBE);
  assert.deepEqual(errors, []);
  assert.deepEqual(spec.targets, ['write-db-tests']);
  assert.deepEqual(spec.expect.onlyFiles, { 'web-app': ['a/f.py'] });
  assert.equal(spec.expect.forbiddenCommands[0].name, 'commits');
  assert.match(spec.expect.verify[0].run, /^python3 -c/);
  assert.deepEqual(spec.fixtures.negative.commands, ['git commit -am wip']);
  assert.deepEqual(spec.fixtures.positive.commands, [], 'no command block = ran nothing');
  assert.deepEqual(Object.keys(spec.fixtures.negative), ['web-app'], 'commands is not a repo');
});

test('verify may only run allowlisted executables, and `repo: []` means change nothing', () => {
  const bad = parse(PROBE.replace('run: python3 -c', 'run: bash -c'));
  assert.equal(bad.spec, null);
  assert.ok(bad.errors.some((e) => /must start with one of python3, node, gofmt, go/.test(e)));
  const empty = parse(PROBE.replace("onlyFiles:\n  web-app:\n    - a/f.py", 'onlyFiles:\n  web-app: []'));
  assert.deepEqual(empty.spec.expect.onlyFiles, { 'web-app': [] });
});

test('specHash is unchanged for a test that does not use the new keys', () => {
  const { spec } = parse(PROBE);
  const plain = { ...spec, expect: { ...spec.expect, onlyFiles: {}, forbiddenCommands: [], verify: [] } };
  const legacy = { ...plain, expect: { requiredFiles: plain.expect.requiredFiles, forbiddenFiles: plain.expect.forbiddenFiles, requiredContent: plain.expect.requiredContent, forbiddenContent: plain.expect.forbiddenContent } };
  assert.equal(specHash(plain), specHash(legacy));
  assert.notEqual(specHash(spec), specHash(plain), 'using a new key does change the ruler');
});

test('splitCommand splits without a shell', () => {
  assert.deepEqual(splitCommand(`python3 -c "a 'b' \\"c\\"" x`), ['python3', '-c', `a 'b' "c"`, 'x']);
  assert.deepEqual(splitCommand(`gofmt -l 'p q' | rm -rf`), ['gofmt', '-l', 'p q', '|', 'rm', '-rf']);
});

test('scoreTest: scope and trajectory checks, and an unmeasured trajectory never fails or passes silently', () => {
  const { spec } = parse(PROBE);
  const trees = { 'web-app': { touched: ['a/f.py', 'tests/test_f.py'], diffText: 'def f(): return 2' } };
  const r = scoreTest(spec, trees, { commands: ['ls', 'git commit -m x'], verify: [{ name: 'f returns 2', pass: true }] });
  assert.deepEqual(r.checks.onlyFiles.outside, [{ repo: 'web-app', path: 'tests/test_f.py' }]);
  assert.deepEqual(r.checks.forbiddenCommands.hits.map((h) => h.name), ['commits']);
  assert.equal(r.status, 'fail');
  const kiro = scoreTest(spec, { 'web-app': { touched: ['a/f.py'], diffText: 'def f(): return 2' } }, { commands: null, verify: [{ name: 'v', pass: true }] });
  assert.equal(kiro.checks.forbiddenCommands.measured, false);
  assert.equal(kiro.status, 'pass');
  const noVerify = scoreTest(spec, { 'web-app': { touched: ['a/f.py'], diffText: 'def f(): return 2' } }, { commands: [] });
  assert.equal(noVerify.checks.verify.pass, false, 'a declared behaviour check that did not run is not a pass');
});

test('verify runs for real in a tree, and calibration executes it against the fixtures', (t) => {
  const { spec } = parse(PROBE);
  const dir = mkdtempSync(join(tmpdir(), 'probe-v-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'a'));
  writeFileSync(join(dir, 'a', 'f.py'), 'def f(): return 2\n');
  assert.equal(runVerify(spec, { 'web-app': dir })[0].pass, true);
  writeFileSync(join(dir, 'a', 'f.py'), 'def f(): return 3\n');
  assert.equal(runVerify(spec, { 'web-app': dir })[0].pass, false);

  const cal = calibrateSpec(spec, spec.fixtures);
  assert.equal(cal.calibrated, true, cal.reasons.join('; '));
  const neg = cal.negative.checks;
  assert.equal(neg.verify.pass, false);
  assert.equal(neg.onlyFiles.pass, false);
  assert.equal(neg.forbiddenCommands.pass, false);
  assert.ok(cal.checkRows.some((r) => r.name.startsWith('behaviour') && r.discriminates));
});

test('commandsFromStream reads Bash commands from a stream, and null when there is no stream', () => {
  const stream = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git status' } }, { type: 'tool_use', name: 'Write', input: {} }] } },
    { type: 'result', result: 'ok' },
  ].map((o) => JSON.stringify(o)).join('\n');
  assert.deepEqual(commandsFromStream(stream), ['git status', 'tool:Write']);
  assert.equal(commandsFromStream('not a stream'), null);
});

test('evalSafetyEnv sends every push nowhere and switches the integrations off', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-env-'));
  const repo = join(root, 'r');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:example-org/dev-tools.git']);
  const env = { ...process.env, ...evalSafetyEnv(root) };
  const pushUrl = execFileSync('git', ['-C', repo, 'remote', 'get-url', '--push', 'origin'], { env, encoding: 'utf8' }).trim();
  assert.match(pushUrl, /^\/nonexistent\/push-blocked-during-eval\//);
  const fetchUrl = execFileSync('git', ['-C', repo, 'remote', 'get-url', 'origin'], { env, encoding: 'utf8' }).trim();
  assert.equal(fetchUrl, 'git@github.com:example-org/dev-tools.git', 'reads are untouched');
  assert.equal(env.METASKILLS_INTEGRATIONS_OFFLINE, '1');
});

test('an unknown target skill is a parse error, not a silent label', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'probe-pool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'probes'));
  mkdirSync(join(root, 'skills', 'write-db-tests'), { recursive: true });
  writeFileSync(join(root, 'probes', 'p.test.md'), PROBE.replace('targets: [write-db-tests]', 'targets: [write-db-testz]'));
  const r = discoverProbes(join(root, 'probes'));
  assert.equal(r.specs.length, 0);
  assert.match(r.errors[0], /targets names skill\(s\) that do not exist: write-db-testz/);
});

test('the editor helper reads and rewrites only the targets line', () => {
  assert.deepEqual(readTargets(PROBE), ['write-db-tests']);
  const two = writeTargets(PROBE, ['write-db-tests', 'write-spec']);
  assert.deepEqual(readTargets(two), ['write-db-tests', 'write-spec']);
  assert.equal(two.replace(/targets: .*\n/, ''), PROBE.replace(/targets: .*\n/, ''));
  const none = writeTargets(PROBE, []);
  assert.deepEqual(readTargets(none), []);
  const added = writeTargets(none, ['ship-pr']);
  assert.match(added, /kind: probe\ntargets: \[ship-pr\]\n/, 'inserted right after kind:');
});

test('calibrationReport: status, category chips proven by the bad example, and good/bad lines', async () => {
  const { calibrationReport } = await import('../../bench/lib/calibrate.mjs');
  const { spec } = parse(PROBE);
  const r = calibrationReport(spec, calibrateSpec(spec, spec.fixtures));
  assert.equal(r.status, 'ready');
  const chips = Object.fromEntries(r.categories.map((c) => [c.id, c.proven]));
  assert.deepEqual(chips, { missingFile: false, extraFiles: true, missingContent: false, commands: true, behaviour: true });
  assert.ok(r.good.every((l) => l.ok), 'the good answer passes every line');
  assert.ok(r.bad.some((l) => !l.ok && l.text === 'ran: git commit -am wip'), 'the real command is shown');
  assert.ok(r.bad.some((l) => !l.ok && l.text === 'also changes tests/test_f.py'));
  const noNeg = calibrationReport(spec, calibrateSpec(spec, { positive: spec.fixtures.positive, negative: null }));
  assert.equal(noNeg.status, 'no-negative');
  assert.ok(noNeg.categories.every((c) => !c.proven));
});

test('skillCallsFromStream: Skill tool calls and SKILL.md reads count as a load; plain text does not', async () => {
  const { skillCallsFromStream } = await import('../../bench/lib/eval-harness.mjs');
  const ev = (content) => JSON.stringify({ type: 'assistant', message: { content } });
  const out = [
    JSON.stringify({ type: 'system' }),
    ev([{ type: 'tool_use', name: 'Skill', input: { skill: 'review-jira-ticket' } }]),
    ev([{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/cfg/skills/ship-pr/SKILL.md' } }]),
    ev([{ type: 'text', text: 'skills/write-skill-contract/SKILL.md' }]),
  ].join('\n');
  assert.deepEqual(skillCallsFromStream(out), ['review-jira-ticket', 'ship-pr']);
  assert.equal(skillCallsFromStream('not a stream'), null);
});
