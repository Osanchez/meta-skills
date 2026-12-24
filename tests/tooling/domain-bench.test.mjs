/**
 * domain-bench.test.mjs — the bench runners against a `<domain>/skills/<name>/` library.
 *
 * The runners are started as real child processes with --skip-agent: no agent, no model. A checkout is
 * gone when its trial ends, so a preload lists each one just before the runner deletes it. That listing
 * is the proof that matters: a control arm holding the skill still reports a believable number.
 */

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DOMAIN_LIBRARY, createDomainLibrary, git, skillMd, writeFiles } from '../helpers/domain-library.mjs';

const { APP_ROOT, BENCH_DIR, BENCH_RESULTS_DIR, LIBRARY_LAYOUT, LIVE_SKILLS_DIR, STATE_DIR, supportRootFor } = await import('../../lib/roots.mjs');
const { ensureSupport } = await import('../../lib/library-support.mjs');
const { discoverContract, discoverProbes, discoverSkillTests, discoverSkillTestsFor } = await import('../../bench/lib/discover.mjs');
const { skillContentHash } = await import('../../lib/skill-eval.mjs');
const { evalDir, skillDir } = await import('../../lib/skill-locator.mjs');

const contract = (skill, caseName) => `---
skill: ${skill}
type: action
mutation: false
---

# ${skill} eval contract

## trigger
\`\`\`yaml
should_fire:
  - compare these two options
must_not_fire:
  - write a poem
\`\`\`

## case: ${caseName}
\`\`\`yaml
trigger: fire
task: Compare two options.
required:
  - write .*answer\\.md
\`\`\`
\`\`\`trace
skill: ${skill}
write: answer.md
\`\`\`
\`\`\`counter
skill: ${skill}
write: other.md
\`\`\`
`;

const testFile = (name, kind) => `---
name: ${name}
repos: [library]
kind: ${kind}
---

## Task

Write answer.md.

## Expect

\`\`\`yaml
requiredContent:
  - name: an answer
    pattern: 'answer'
\`\`\`
`;

const evals = (name, tag) => ({
  [`${name}/eval-contract.md`]: contract(name, `${tag}-case`),
  [`${name}/tests/${tag}-test.example.md`]: testFile(`${tag}-test`, 'lift'),
});

const MEASURED = ['compare-options', 'trace-frames'];
const PRELOAD = join(STATE_DIR, 'list-checkouts.mjs');
const STAGED = join(STATE_DIR, 'staging', 'candidate-1');

const listFiles = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => !e.isDirectory()).map((e) => relative(dir, join(e.parentPath, e.name)))
  .filter((p) => !p.split('/').includes('.git')).sort();

before(() => {
  ensureSupport();
  for (const name of MEASURED) writeFiles(LIVE_SKILLS_DIR, evals(name, 'live'));
  writeFiles(join(LIVE_SKILLS_DIR, '..', 'probes'), { 'plain.test.md': testFile('plain', 'probe') });
  writeFiles(STAGED, {
    'compare-options/SKILL.md': `${skillMd('compare-options')}\nSTAGED COPY\n`,
    ...evals('compare-options', 'staged'),
  });
  writeFileSync(PRELOAD, `
import fs from 'node:fs';
import { basename, join, relative } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const rmSync = fs.rmSync;
fs.rmSync = (path, ...rest) => {
  if (basename(String(path)).startsWith('skilltest-') && fs.existsSync(path)) {
    for (const label of fs.readdirSync(path)) {
      const root = join(path, label);
      const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory()).map((e) => relative(root, join(e.parentPath, e.name)))
        .filter((p) => !p.split('/').includes('.git'));
      fs.appendFileSync(process.env.CHECKOUT_LOG, JSON.stringify({ label, files }) + '\\n');
    }
  }
  return rmSync(path, ...rest);
};
syncBuiltinESMExports();
`);
});

let logs = 0;
/** Run a bench script, returning its output and every checkout it made as [{ label, files }]. */
function bench(script, args, env = {}) {
  const log = join(STATE_DIR, `checkouts-${++logs}.jsonl`);
  writeFileSync(log, '');
  const childEnv = { ...process.env, METASKILLS_LIBRARY_ROOT: DOMAIN_LIBRARY, CHECKOUT_LOG: log, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(PRELOAD).href, join(BENCH_DIR, script), ...args], { cwd: APP_ROOT, encoding: 'utf8', env: childEnv });
  const checkouts = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: r.status, out: `${r.stdout}${r.stderr}`, checkouts };
}

/** No checkout of either arm holds `skill`, in either layout, and both arms were made. */
function assertHidden(r, skill, { stillThere = 'README.md' } = {}) {
  assert.equal(r.status, 0, r.out);
  for (const arm of ['noskill', 'skill']) assert.ok(r.checkouts.some((c) => c.label.startsWith(`library-${arm}-`)), `a ${arm} checkout was listed`);
  for (const { label, files } of r.checkouts) {
    assert.deepEqual(files.filter((f) => f.includes(`skills/${skill}/`)), [], `${label} holds the skill under test`);
    assert.ok(files.includes(stillThere), `${label} still holds the rest of the library`);
  }
}

const RUNNERS = [
  'run-skill-test.mjs',
  'run-contract-lift.mjs',
  'run-skill-regression.mjs',
];

function verifications(dir) {
  return listFiles(dir).filter((f) => f.endsWith('verification.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

test('the fixture is a domain library whose evals are private', () => {
  assert.equal(LIBRARY_LAYOUT, 'domain');
  assert.deepEqual(listFiles(DOMAIN_LIBRARY).filter((f) => /eval-contract|live-test/.test(f)), []);
});

for (const script of RUNNERS) {
  test(`${script}: runs a skill of each domain, and no checkout holds it`, () => {
    for (const [skill, other] of [['compare-options', 'game-development/skills/trace-frames/SKILL.md'], ['trace-frames', 'general/skills/compare-options/SKILL.md']]) {
      assertHidden(bench(script, [skill, '--skip-agent']), skill, { stillThere: other });
    }
    assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '', 'the run left the library alone');
  });

  test(`${script}: an ai-shared library is still hidden from`, () => {
    const root = join(STATE_DIR, 'skill-library');
    const probes = join(root, '.ai-shared', 'probes');
    writeFiles(probes, { 'plain.test.md': testFile('plain', 'probe') });
    try {
      const r = bench(script, ['write-regression-probe', '--skip-agent'], { METASKILLS_LIBRARY_ROOT: root });
      assertHidden(r, 'write-regression-probe', { stillThere: '.ai-shared/skills/write-skill-contract/SKILL.md' });
    } finally { rmSync(join(probes, 'plain.test.md')); }
  });

  test(`${script}: a skill in two domains, or moved but not committed, is hidden wherever it is committed`, () => {
    const root = join(STATE_DIR, `moved-${script}`);
    createDomainLibrary(root);
    writeFiles(root, { 'zoo/skills/compare-options/SKILL.md': skillMd('compare-options') });
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'the same name in a second domain');
    cpSync(join(LIVE_SKILLS_DIR, '..'), join(supportRootFor(root, 'domain'), '.ai-shared'), { recursive: true });
    assertHidden(bench(script, ['compare-options', '--skip-agent'], { METASKILLS_LIBRARY_ROOT: root }), 'compare-options');
    mkdirSync(join(root, 'design', 'skills'), { recursive: true });
    renameSync(join(root, 'general/skills/compare-options'), join(root, 'design/skills/compare-options'));
    assertHidden(bench(script, ['compare-options', '--skip-agent'], { METASKILLS_LIBRARY_ROOT: root }), 'compare-options');
  });

  test(`${script}: an unknown skill is refused`, () => {
    const r = bench(script, ['no-such-skill', '--skip-agent']);
    assert.equal(r.status, 1);
    assert.match(r.out, /no such skill: no-such-skill/);
  });
}

test('a staged run reads the staged copy and its evals, not the live ones, and hides the live one', () => {
  const env = { METASKILLS_SKILLS_DIR: STAGED };
  const results = join(BENCH_RESULTS_DIR, 'skill-compare-options');
  rmSync(results, { recursive: true, force: true });

  const lift = bench('run-skill-test.mjs', ['compare-options', '--skip-agent'], env);
  assertHidden(lift, 'compare-options');
  assert.match(lift.out, /test=staged-test/);
  assertHidden(bench('run-contract-lift.mjs', ['compare-options', '--skip-agent'], env), 'compare-options');
  assertHidden(bench('run-skill-regression.mjs', ['compare-options', '--skip-agent'], env), 'compare-options');

  const staged = skillContentHash(join(STAGED, 'compare-options'));
  assert.notEqual(staged, skillContentHash(skillDir('compare-options')));
  const runs = verifications(results);
  assert.ok(runs.some((r) => r.case === 'staged-case'), 'the staged contract was the ruler');
  assert.ok(runs.length >= 6);
  for (const r of runs) {
    assert.equal(r.skillSha, staged);
    assert.equal(r.agentRan, false);
  }
});

test('the skill arm installs the package only: from its domain, or from the staged folder', () => {
  const installed = (env = {}) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    const code = `
      import { readdirSync, readFileSync } from 'node:fs';
      import { createAgentAdapter } from ${JSON.stringify(pathToFileURL(join(BENCH_DIR, 'lib', 'eval-harness.mjs')).href)};
      const adapter = createAgentAdapter({ config: {} });
      const iso = adapter.isolate('compare-options');
      const control = adapter.isolate(null);
      const dir = iso.env.BENCH_AGENT_SKILLS_DIR + '/compare-options';
      console.log(JSON.stringify({ installed: iso.installed, control: control.installed, files: readdirSync(dir).sort(), text: readFileSync(dir + '/SKILL.md', 'utf8') }));
      iso.cleanup(); control.cleanup();`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: childEnv });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const live = installed();
  assert.deepEqual(live.installed, ['compare-options']);
  assert.deepEqual(live.control, []);
  assert.deepEqual(live.files, ['LICENSE', 'SKILL.md', 'agents', 'references']);
  assert.doesNotMatch(live.text, /STAGED COPY/);
  const staged = installed({ METASKILLS_SKILLS_DIR: STAGED });
  assert.deepEqual(staged.files, ['SKILL.md'], 'the staged evals stay out of the agent\'s reach');
  assert.match(staged.text, /STAGED COPY/);
});

test('discovery finds evals from the package folder or the evals folder, and only for skills that exist', () => {
  for (const dir of [skillDir('trace-frames'), evalDir('trace-frames')]) {
    assert.equal(discoverContract(dir).contract?.cases[0].name, 'live-case');
    assert.deepEqual(discoverSkillTestsFor(dir).specs.map((s) => s.name), ['live-test']);
  }
  const orphan = join(LIVE_SKILLS_DIR, 'removed-skill');
  writeFiles(LIVE_SKILLS_DIR, evals('removed-skill', 'old'));
  try {
    assert.deepEqual(discoverSkillTests(LIVE_SKILLS_DIR).map((s) => s.skill), MEASURED);
  } finally { rmSync(orphan, { recursive: true }); }

  const probes = join(LIVE_SKILLS_DIR, '..', 'probes');
  const aimed = (skill) => testFile('aimed', 'probe').replace('kind: probe', `kind: probe\ntargets: [${skill}]`);
  try {
    writeFiles(probes, { 'aimed.test.md': aimed('write-brief') });
    assert.deepEqual(discoverProbes(probes).errors, [], 'a live skill with no evals is a real target');
    writeFiles(probes, { 'aimed.test.md': aimed('no-such-skill') });
    assert.match(discoverProbes(probes).errors.join('\n'), /do not exist: no-such-skill/);
  } finally { rmSync(join(probes, 'aimed.test.md')); }
});

test('routing covers every domain and reads the private contracts', async () => {
  const { librarySkills, routingPrompts } = await import('../../bench/run-routing.mjs');
  assert.deepEqual(librarySkills(), ['compare-options', 'trace-frames', 'write-brief']);
  assert.deepEqual([...new Set(routingPrompts(librarySkills()).map((p) => p.skill))], MEASURED);
  const r = bench('run-routing.mjs', ['--skip-agent']);
  assert.equal(r.status, 0, r.out);
});

test('contract results are compared with the private contract', async () => {
  const { readContractResult } = await import('../../bench/lib/contract-result.mjs');
  const { contractHash } = await import('../../bench/lib/contract.mjs');
  const { contract: live } = discoverContract(evalDir('trace-frames'));
  const root = join(STATE_DIR, 'contract-results');
  const run = { agentRan: true, evalId: 'e1', case: 'live-case', trigger: 'fire', status: 'pass', required: '1/1', measured: true, contractSha: contractHash(live), harness: 'anthropic', model: 'm', loopVersion: '1' };
  for (const arm of ['noskill', 'skill']) {
    writeFiles(join(root, 'skill-trace-frames', 'contract', 'anthropic', 'live-case', arm, 'e1__run1'), { 'verification.json': JSON.stringify({ ...run, condition: arm }) });
  }
  const r = readContractResult('trace-frames', { resultsRoot: root });
  assert.equal(r.current.contractSha, contractHash(live));
  assert.equal(r.cases[0].contractStale, false);
});

test('the calibrate, reality and scaffold scripts use the private evals', () => {
  const cal = bench('calibrate-contract.mjs', ['compare-options']);
  assert.equal(cal.status, 0, cal.out);
  assert.match(bench('calibrate-case.mjs', ['--all', '--json']).out, /"skill": "trace-frames"/);
  assert.match(bench('calibrate-judge.mjs', ['--all']).out, /no contract case carries a judge/);
  const reality = JSON.parse(bench('contracts-reality.mjs', ['--json']).out);
  assert.deepEqual(reality.map((r) => [r.skill, r.verdict]), [['compare-options', 'no-data'], ['trace-frames', 'no-data'], ['write-brief', 'no-contract']]);

  const dest = join(LIVE_SKILLS_DIR, 'write-brief');
  try {
    const s = bench('scaffold-contract.mjs', ['write-brief']);
    assert.equal(s.status, 0, s.out);
    assert.ok(existsSync(join(dest, 'eval-contract.md')));
    assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '', 'nothing was written into the public repo');
  } finally { rmSync(dest, { recursive: true, force: true }); }
});

test('check-contracts: an unmeasured live skill is listed, a bad contract or a rogue skill still fails', () => {
  const catalog = join(LIVE_SKILLS_DIR, '..', 'metaskills', 'skill-classification.json');
  const original = readFileSync(catalog, 'utf8');
  const entry = { type: 'action', mutation: false, testable: true };
  const unclassified = bench('check-contracts.mjs', []);
  assert.equal(unclassified.status, 1, 'a skill with a contract still needs its classification entry');
  assert.doesNotMatch(unclassified.out, /write-brief: /);
  writeFileSync(catalog, JSON.stringify({ ...JSON.parse(original), skills: Object.fromEntries(MEASURED.map((n) => [n, entry])) }));
  try {
    const ok = bench('check-contracts.mjs', []);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /UNMEASURED: write-brief/);

    writeFiles(DOMAIN_LIBRARY, { 'docs/hidden/SKILL.md': skillMd('hidden') });
    git(DOMAIN_LIBRARY, 'add', '-N', 'docs/hidden/SKILL.md');
    const rogue = bench('check-contracts.mjs', []);
    assert.equal(rogue.status, 1);
    assert.match(rogue.out, /docs\/hidden\/SKILL\.md: SKILL\.md outside <domain>\/skills\//);
    git(DOMAIN_LIBRARY, 'reset', '-q');
    rmSync(join(DOMAIN_LIBRARY, 'docs'), { recursive: true });

    // A staged draft is the hub's own work: with no contract it fails, as in an ai-shared library.
    const drafts = join(STATE_DIR, 'staging', 'candidate-2');
    writeFiles(drafts, { 'write-brief/SKILL.md': skillMd('write-brief') });
    const staged = bench('check-contracts.mjs', [], { METASKILLS_SKILLS_DIR: drafts });
    assert.equal(staged.status, 1);
    assert.match(staged.out, /write-brief: no eval-contract\.md/);
  } finally { writeFileSync(catalog, original); }
});
