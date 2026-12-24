/** Library reads and routes over a domain library: right data per domain, evals kept out of its repo. */
import { DOMAIN_LIBRARY, DOMAIN_SKILLS, git, skillMd, writeFiles } from './helpers/domain-library.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { LIVE_SKILLS_DIR, STAGING_DIR, EVAL_QUEUE_PATH, candidatePath } = await import('../lib/paths.mjs');
const { ensureSupport, saveEvals } = await import('../lib/library-support.mjs');
const { createRouter } = await import('../web/router.mjs');
const { registerSkillRoutes, notAgentTested, skillSource } = await import('../web/routes/skills.mjs');
const { registerMetricsRoutes } = await import('../web/routes/metrics.mjs');
const { registerEvalQueueRoutes } = await import('../web/routes/eval-queue.mjs');
const { registerTier3Routes } = await import('../web/routes/tier3.mjs');
const { registerModRoutes } = await import('../web/routes/mods.mjs');
const { skillContentHash, evaluateSkillDir, evaluationPlan } = await import('../lib/skill-eval.mjs');
const { createCandidate, updateCandidate } = await import('../lib/candidates.mjs');

const inLibrary = (...p) => join(DOMAIN_LIBRARY, ...p);
const names = DOMAIN_SKILLS.map((s) => s.name);
const clean = () => assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain', '--untracked-files=all'), '');

const block = (name, task) => `## case: ${name}
\`\`\`yaml
trigger: fire
task: ${task}
required:
  - trace-tool run
\`\`\`
\`\`\`trace
skill: trace-frames
$ trace-tool run
\`\`\`
\`\`\`counter
skill: trace-frames
$ other-tool run
\`\`\`
`;
const CONTRACT = `---
skill: trace-frames
type: action
mutation: false
---

## trigger
\`\`\`yaml
should_fire:
  - trace these frames
must_not_fire:
  - write a brief
\`\`\`

${block('happy', 'Trace the frames.')}`;

const TEST_MD = `---
name: marker-case
repos: [web-app]
---

## Task

Write MARKER_42 to scratch/out.txt.

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - scratch/out.txt
requiredContent:
  - name: carries the marker
    pattern: 'MARKER_42'
\`\`\`

## Positive

### scratch/out.txt
\`\`\`
MARKER_42
\`\`\`

## Negative

### scratch/out.txt
\`\`\`
nothing here
\`\`\`
`;

let server;
let base;

async function call(path, body) {
  const res = await fetch(`${base}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  return { status: res.status, body: await res.json() };
}
async function ok(path, body) {
  const r = await call(path, body);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
  return r.body;
}

before(async () => {
  ensureSupport();
  writeFiles(join(LIVE_SKILLS_DIR, 'trace-frames'), { 'eval-contract.md': CONTRACT });
  const router = createRouter();
  registerSkillRoutes(router);
  registerMetricsRoutes(router);
  registerEvalQueueRoutes(router, {});
  registerTier3Routes(router, {});
  registerModRoutes(router);
  server = createServer((req, res) => router.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

/** Replace a skill's SKILL.md on disk for one test. */
function rewrite(t, domain, name, content) {
  const path = inLibrary(domain, 'skills', name, 'SKILL.md');
  const old = readFileSync(path, 'utf8');
  writeFiles(DOMAIN_LIBRARY, { [`${domain}/skills/${name}/SKILL.md`]: content });
  t.after(() => writeFiles(DOMAIN_LIBRARY, { [`${domain}/skills/${name}/SKILL.md`]: old }));
}

const withMetadata = (name, lines) => skillMd(name).replace('\n---\n', `\nmetadata:\n${lines.map((l) => `  ${l}`).join('\n')}\n---\n`);

test('the list, meta and stats routes cover both domains, with the starters apart', async () => {
  const list = await ok('/api/skills');
  const meta = await ok('/api/skills/meta');
  for (const { skills } of [list, meta]) {
    assert.deepEqual(skills.map(({ name, domain, clash }) => ({ name, domain, clash })), DOMAIN_SKILLS.map((s) => ({ ...s, clash: null })));
    for (const s of skills) {
      assert.match(s.description, /^Use when a test needs.*answer\.$/);
      assert.equal(s.owner, 'Fixture Author', 'git history is read from the domain folder');
      assert.equal(s.source.label, 'Manually authored');
      assert.equal(s.notAgentTested, false);
      assert.equal(s.requires.declared, false);
      assert.deepEqual(s.requires.text, ['None declared']);
      assert.deepEqual(s.credits, []);
    }
  }
  for (const s of list.skills) {
    assert.equal(s.revision, 1);
    assert.equal(typeof s.score.score, 'number');
  }
  assert.deepEqual(list.hubSkills.map((s) => s.name), ['setup-metaskills-hub', 'skill-upgrade-assistant', 'write-regression-probe', 'write-skill-contract']);
  assert.ok(list.hubSkills.every((s) => s.description && s.requires));
  assert.equal((await ok('/api/skills/stats')).total, DOMAIN_SKILLS.length);
});

test('every per-skill GET route answers for a skill in each domain, and 404s otherwise', async () => {
  for (const { name, domain } of DOMAIN_SKILLS) {
    const d = await ok(`/api/skills/${name}`);
    assert.deepEqual([d.name, d.domain, d.clash], [name, domain, null]);
    assert.equal(d.history.length, 1);
    assert.equal(d.ownership.owner, 'Fixture Author');
    assert.equal(d.tree.find((n) => n.name === 'SKILL.md').lastChanged.author, 'Fixture Author');
    assert.equal(d.contract.present, name === 'trace-frames');
    assert.ok(d.structure.live);
    assert.ok((await ok(`/api/skills/${name}/checks`)).checks.length > 10);
    await ok(`/api/skills/${name}/contract/reality`);
    await ok(`/api/skills/${name}/usage-history`);
    assert.deepEqual(await ok(`/api/skills/${name}/external`), { external: null });
    assert.equal((await ok(`/api/skills/${name}/file?path=SKILL.md`)).content, skillMd(name));
  }
  for (const path of ['', '/checks', '/contract/reality', '/usage-history', '/external', '/file?path=SKILL.md']) {
    for (const name of ['no-such-skill', 'write-skill-contract', '..%2Fgeneral']) {
      assert.equal((await call(`/api/skills/${name}${path}`)).status, 404, `${name}${path}`);
    }
  }
});

test('the detail page shows evals from the support folder in its tree, and the file route serves them', async () => {
  const d = await ok('/api/skills/trace-frames');
  assert.deepEqual(d.tree.map((n) => n.path), ['eval-contract.md', 'SKILL.md']);
  assert.deepEqual([d.contract.type, d.contract.calibrated, d.contract.cases.length], ['action', true, 1]);
  assert.equal((await ok('/api/skills/trace-frames/file?path=eval-contract.md')).content, readFileSync(join(LIVE_SKILLS_DIR, 'trace-frames', 'eval-contract.md'), 'utf8'));
  assert.equal(existsSync(inLibrary('game-development', 'skills', 'trace-frames', 'eval-contract.md')), false);

  const compare = await ok('/api/skills/compare-options');
  assert.deepEqual(compare.tree.map((n) => n.path), ['agents', 'references', 'LICENSE', 'SKILL.md']);
  assert.match((await ok('/api/skills/compare-options/file?path=references/notes.md')).content, /One reference/);
});

test('the file route refuses every way out of the two folders', async () => {
  const file = (p) => call(`/api/skills/trace-frames/file?path=${encodeURIComponent(p)}`);
  for (const p of ['../write-brief/SKILL.md', '../../../README.md', 'tests/../../compare-options/eval-contract.md', 'tests/../..', '/etc/hosts']) {
    assert.equal((await file(p)).status, 400, p);
  }
  // Normalised, this is the package's own SKILL.md, not a file of the evals folder.
  assert.equal((await file('tests/../SKILL.md')).body.content, skillMd('trace-frames'));
  assert.equal((await file('eval-contract.md/../../library.json')).status, 400);
});

test('saving a contract case writes to the support folder and leaves the library clean', async () => {
  const r = await ok('/api/skills/trace-frames/contract/case', { block: block('second', 'Trace them again.'), save: true });
  assert.equal(r.saved, true);
  assert.match(readFileSync(join(LIVE_SKILLS_DIR, 'trace-frames', 'eval-contract.md'), 'utf8'), /## case: second/);
  assert.equal((await ok('/api/skills/trace-frames')).contract.cases.length, 2);
  clean();
});

test('a first saved case creates the contract from the starter template, in the support folder only', async (t) => {
  const dir = join(LIVE_SKILLS_DIR, 'compare-options');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = block('first', 'Compare two options.').replaceAll('trace-frames', 'compare-options');
  const checked = await ok('/api/skills/compare-options/contract/case', { block: first });
  assert.deepEqual([checked.ok, checked.saved, existsSync(dir)], [true, false, false], 'a check writes nothing');
  assert.equal((await ok('/api/skills/compare-options/contract/case', { block: first, save: true })).saved, true);
  const text = readFileSync(join(dir, 'eval-contract.md'), 'utf8');
  assert.match(text, /^---\nskill: compare-options\n/);
  assert.doesNotMatch(text, /<skill-name>/);
  const { contract } = await ok('/api/skills/compare-options');
  assert.deepEqual(contract.cases.map((c) => c.name), ['happy', 'no-trigger', 'first']);
  assert.deepEqual([contract.calibrated, contract.scaffold], [true, true], 'the template cases still need filling in');
  assert.equal(existsSync(inLibrary('general', 'skills', 'compare-options', 'eval-contract.md')), false);
  clean();
});

test('a quoted description loses only the quotes around it', async (t) => {
  const { frontmatterField } = await import('../web/routes/skills.mjs');
  const field = (v) => frontmatterField(`---\nname: x\ndescription: ${v}\n---\n`, 'description');
  assert.equal(field('"Say \\"hi\\" once."'), 'Say "hi" once.');
  assert.equal(field("'It''s one.'"), "It's one.");
  assert.equal(field('"A" or "B"'), '"A" or "B"');
  assert.equal(field('Plain "word"'), 'Plain "word"');
  assert.equal(field('|\n  "Quoted text."'), '"Quoted text."', 'in a block the quotes are text');
  rewrite(t, 'general', 'write-brief', skillMd('write-brief').replace('description:', 'license: "MIT"\ndescription:'));
  const d = await ok('/api/skills/write-brief');
  assert.deepEqual([d.license, d.description], ['MIT', 'Use when a test needs the Write Brief skill. Returns one short answer.']);
});

test('the calibration check measures the tests, and says when one could not be read', async (t) => {
  const { runCheck } = await import('../lib/skill-checks.mjs');
  const dir = join(LIVE_SKILLS_DIR, 'write-brief');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = () => { const { value, pass, detail } = runCheck('write-brief', 'tests.calibrated').check; return { value, pass, detail }; };
  assert.deepEqual(check(), { value: 0, pass: null, detail: 'no tests to calibrate' });
  writeFiles(dir, { 'tests/marker-case.md': TEST_MD });
  assert.deepEqual(check(), { value: 1, pass: true, detail: '1 of 1 calibrated' });
  writeFiles(dir, { 'tests/marker-case.md': TEST_MD.replace('\nMARKER_42\n', '\nmissing\n') });
  assert.deepEqual(check(), { value: 0, pass: false, detail: '0 of 1 calibrated' });
  // An example answer outside its own folder makes the measurement itself fail.
  writeFiles(dir, { 'tests/marker-case.md': TEST_MD.replaceAll('### scratch/out.txt', '### ../out.txt')
    .replace("'MARKER_42'\n", "'MARKER_42'\nverify:\n  - name: runs\n    run: node --version\n") });
  assert.deepEqual(check(), { value: null, pass: null, detail: 'could not be read: fixture path escapes the tree: ../out.txt' });
  writeFiles(dir, { 'tests/marker-case.md': TEST_MD, 'tests/broken.md': 'not a test' });
  const broken = check();
  assert.equal(broken.pass, false);
  assert.match(broken.detail, /^could not be read: .*broken\.md/);
});

test('applying a test writes to the support folder, is measured there, and leaves the library clean', async (t) => {
  t.after(() => rmSync(join(LIVE_SKILLS_DIR, 'write-brief'), { recursive: true, force: true }));
  const files = [{ path: 'tests/marker-case.md', content: TEST_MD }];
  const r = await ok('/api/skills/write-brief/apply-test', { files });
  assert.equal(r.calibration.allCalibrated, true);
  assert.ok(existsSync(join(LIVE_SKILLS_DIR, 'write-brief', 'tests', 'marker-case.md')));
  clean();

  const d = await ok('/api/skills/write-brief');
  assert.deepEqual([d.calibration.tests, d.calibration.allCalibrated], [1, true]);
  assert.deepEqual(d.tree.map((n) => n.path), ['tests', 'SKILL.md']);
  assert.equal((await ok('/api/skills/write-brief/file?path=tests/marker-case.md')).content, TEST_MD);
  assert.equal((await call('/api/skills/write-brief/draft-test', {})).status, 409, 'the new test is seen');
  assert.equal((await call('/api/skills/write-brief/apply-test', { files: [{ path: 'SKILL.md', content: 'x' }] })).status, 400);
  assert.equal((await call('/api/skills/no-such-skill/apply-test', { files })).status, 404);
  assert.equal(evaluateSkillDir(inLibrary('general', 'skills', 'write-brief'), 'write-brief').tests.specs.length, 1);
  clean();
});

test('a staged draft and the same skill after merge have one content hash', (t) => {
  const staged = mkdtempSync(join(tmpdir(), 'ms-staged-'));
  const live = inLibrary('general', 'skills', 'merged-later');
  t.after(() => {
    for (const d of [staged, live, join(LIVE_SKILLS_DIR, 'merged-later'), join(LIVE_SKILLS_DIR, '.history', 'merged-later')]) rmSync(d, { recursive: true, force: true });
  });
  const files = {
    'SKILL.md': skillMd('merged-later'), 'eval-contract.md': CONTRACT, 'tests/marker-case.md': TEST_MD,
    'references/a.md': 'a', 'references/a/b.md': 'b', 'references/a-c.md': 'c', 'scripts/run.sh': 'echo',
  };
  writeFiles(staged, files);
  for (const d of ['SKILL.md', 'references', 'scripts']) cpSync(join(staged, d), join(live, d), { recursive: true });
  assert.notEqual(skillContentHash(live), skillContentHash(staged), 'no evals yet: not the skill that was measured');
  saveEvals('merged-later', staged);
  assert.equal(skillContentHash(live), skillContentHash(staged));

  // Stored results carry this hash, so the order files are read in must not change.
  const h = createHash('sha256');
  for (const p of ['eval-contract.md', 'references/a/b.md', 'references/a-c.md', 'references/a.md', 'scripts/run.sh', 'SKILL.md', 'tests/marker-case.md']) {
    h.update(p); h.update('\0'); h.update(files[p]); h.update('\0');
  }
  assert.equal(skillContentHash(staged), `sha256:${h.digest('hex')}`);
  writeFiles(join(LIVE_SKILLS_DIR, 'merged-later'), { 'eval-contract.md': `${CONTRACT}\n` });
  assert.notEqual(skillContentHash(live), skillContentHash(staged), 'an edited contract is a change');
});

test('requires and credits reach every response, and a credit replaces "Manually authored"', async (t) => {
  rewrite(t, 'game-development', 'trace-frames', withMetadata('trace-frames', [
    'requires-env: "EXAMPLE_API_KEY; OTHER_API_KEY (optional)"',
    'requires-services: "Example Service (paid)"',
    'credits: "A. Writer, trace-kit (MIT), https://example.test/trace-kit"',
  ]));
  const credit = { author: 'A. Writer', project: 'trace-kit', licence: 'MIT', url: 'https://example.test/trace-kit' };
  const find = (r) => r.skills.find((s) => s.name === 'trace-frames');
  for (const s of [find(await ok('/api/skills')), find(await ok('/api/skills/meta')), await ok('/api/skills/trace-frames')]) {
    assert.deepEqual(s.credits, [credit]);
    assert.deepEqual(s.requires.env, [{ name: 'EXAMPLE_API_KEY', optional: false }, { name: 'OTHER_API_KEY', optional: true }]);
    assert.ok(s.requires.text.includes('Service: Example Service (paid)'));
    assert.deepEqual(s.source, { kind: 'credited', label: 'A. Writer, trace-kit', detail: 'MIT, https://example.test/trace-kit' });
  }
  const imported = { 'trace-frames': { commit: 'abcdef0123', source: { repo: 'example-org/skills', path: '' } } };
  assert.equal(skillSource('trace-frames', readFileSync(inLibrary('game-development', 'skills', 'trace-frames', 'SKILL.md'), 'utf8'), imported, []).kind, 'github');
});

test('notAgentTested follows the newest approval, until an agent run exists', async (t) => {
  const c = createCandidate({ skillName: 'write-brief', clusterId: 'domain-routes', clusterKind: 'heal' });
  t.after(() => rmSync(candidatePath(c.id), { force: true }));
  const approval = { withoutAgentTest: true, reason: 'no sandbox here', at: '2026-01-02T00:00:00.000Z' };
  updateCandidate(c.id, { status: 'awaiting_review', approval });
  const flags = async () => {
    const pick = (r) => r.skills.find((s) => s.name === 'write-brief').notAgentTested;
    return [pick(await ok('/api/skills')), pick(await ok('/api/skills/meta')), (await ok('/api/skills/write-brief')).notAgentTested];
  };
  assert.deepEqual(await flags(), [false, false, false], 'not approved yet');
  updateCandidate(c.id, { status: 'merged', history: [{ status: 'approved', at: approval.at }] });
  assert.deepEqual(await flags(), [true, true, true]);
  assert.equal((await ok('/api/skills/trace-frames')).notAgentTested, false);

  const at = (day, extra = {}) => ({ skillName: 'x', status: 'approved', history: [{ status: 'approved', at: `2026-01-${day}T00:00:00.000Z` }], ...extra });
  const waived = (day) => at(day, { approval });
  assert.equal(notAgentTested('x', [waived('01'), at('02')], null), false, 'a later approval was tested');
  assert.equal(notAgentTested('x', [at('01'), waived('02')], null), true);
  assert.equal(notAgentTested('x', [waived('01')], { liftMeasured: true }), false);
  assert.equal(notAgentTested('x', [waived('01')], { liftMeasured: false, agentFailure: { error: 'e' } }), true, 'a failed run measured nothing');
});

test('one name in two domains is reported with both, and read from the first', async (t) => {
  const dir = inLibrary('game-development', 'skills', 'compare-options');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, { 'SKILL.md': skillMd('compare-options') });
  const { skills } = await ok('/api/skills');
  assert.deepEqual(skills.map((s) => s.name), names);
  const d = await ok('/api/skills/compare-options');
  assert.deepEqual([d.domain, d.clash], ['game-development', ['game-development', 'general']]);
});

test('a library skill beats a starter of the same name', async (t) => {
  const dir = inLibrary('general', 'skills', 'write-skill-contract');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, { 'SKILL.md': skillMd('write-skill-contract') });
  const list = await ok('/api/skills');
  assert.ok(list.skills.some((s) => s.name === 'write-skill-contract'));
  assert.equal(list.hubSkills.some((s) => s.name === 'write-skill-contract'), false);
});

test('the metrics, queue, tier-3 and mod routes find skills in both domains', async (t) => {
  t.after(() => rmSync(EVAL_QUEUE_PATH, { force: true }));
  const { skills } = await ok('/api/metrics/skills');
  assert.deepEqual(skills.map((s) => s.name).sort(), names);
  assert.ok(skills.every((s) => s.description && typeof s.score === 'number'));
  assert.deepEqual((await ok('/api/metrics/dead?kind=skills')).deadSkills.map((s) => s.name), names);

  assert.equal((await ok('/api/eval-queue/add', { skills: ['write-brief', 'trace-frames'] })).added, 2);
  assert.equal((await call('/api/eval-queue/add', { skills: ['write-skill-contract'] })).status, 404);

  const plan = await ok('/api/skills/trace-frames/tier3/contract/run', {});
  assert.deepEqual([plan.confirmed, plan.estimate.cases], [false, 2], 'the contract is read from the support folder');
  assert.equal((await call('/api/skills/write-brief/tier3/contract/run', {})).status, 400);
  assert.equal((await call('/api/skills/no-such-skill/tier3/lift/run', {})).status, 404);

  const { registerModRoutes: register } = await import('../web/routes/mods.mjs');
  const mods = mkdtempSync(join(tmpdir(), 'ms-mods-'));
  t.after(() => rmSync(mods, { recursive: true, force: true }));
  for (const [mod, companionSkill] of [['with-skill', 'trace-frames'], ['without-skill', 'no-such-skill']]) {
    writeFiles(join(mods, mod), {
      '.claude-plugin/plugin.json': JSON.stringify({ name: mod, version: '1.0.0', description: 'A mod.' }),
      'mod.meta.json': JSON.stringify({ companionSkill }),
    });
  }
  let handler;
  register({ get: (path, h) => { if (path === '/api/mods') handler = h; } }, { modsDir: mods });
  const out = await new Promise((resolve, reject) => {
    handler({}, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }).catch(reject);
  });
  assert.deepEqual(out.mods.map((m) => [m.name, m.companionSkillExists]), [['with-skill', true], ['without-skill', false]]);
});

test('the library reads behind the jobs see both domains', async () => {
  const { listSkillNames, snapshotLibrary, scoreDistribution } = await import('../lib/library-eval.mjs');
  assert.deepEqual(listSkillNames(), names);
  const snapshot = snapshotLibrary();
  assert.deepEqual(snapshot.skills.map((s) => s.name), names);
  assert.ok(snapshot.skills.every((s) => s.contentHash && s.description));
  assert.equal((await scoreDistribution()).scored, names.length);

  const { canonicalSkills } = await import('../lib/skill-usage.mjs');
  assert.deepEqual(canonicalSkills(), names);
  const { contractCoverage } = await import('../lib/contract-coverage.mjs');
  const coverage = await contractCoverage();
  assert.deepEqual(coverage.covered.map((r) => r.name), ['trace-frames']);
  assert.deepEqual(coverage.needContract.map((r) => r.name).sort(), ['compare-options', 'write-brief']);

  const { gatherRows } = await import('../lib/tier3-watch.mjs');
  const rows = await gatherRows({ runs: 1 });
  assert.deepEqual(rows.map((r) => [r.skill, !!r.contract]), [['compare-options', false], ['trace-frames', true], ['write-brief', false]]);

  const { findOverlaps } = await import('../lib/skill-overlap.mjs');
  assert.equal(findOverlaps('another-brief', 'Use when a test needs the Write Brief skill. Returns one short answer.').nearest.skill, 'write-brief');
  const { runCheck } = await import('../lib/skill-checks.mjs');
  assert.equal(runCheck('trace-frames', 'safety.scan').check.pass, true);
});

test('claimed areas, rejections and lifecycle dates read the domain folders', async (t) => {
  const { skillsClaimingAreas } = await import('../lib/unserved-work.mjs');
  const { loadSessionTaxonomy } = await import('../classification/classify.mjs');
  const [area, { keywords }] = Object.entries(loadSessionTaxonomy().featureAreas).find(([, d]) => d.keywords.length >= 3);
  rewrite(t, 'general', 'write-brief', `${skillMd('write-brief')}\n${keywords.join(' and ')}\n`);
  assert.ok(skillsClaimingAreas().get(area).some((c) => c.name === 'write-brief'));

  // With no library behind it, every shared word weighs nothing and the overlap is 0.
  const { matchRejections } = await import('../lib/rejections.mjs');
  const draft = { skillName: 'rotate-keys', description: 'Rotate signing keys for a gateway' };
  const [match] = matchRejections(draft, {
    rejections: [{ ...draft, reasonCode: 'duplicate', blocksNearCopies: true }],
    policy: { threshold: 0.5, feedbackThreshold: 0.5, reopenMultiplier: 2 },
  }).blocking;
  assert.equal(match?.overlap, 1);

  const { jobLibraryLifecycle } = await import('../lib/scheduler.mjs');
  const { listProposals } = await import('../lib/library-proposals.mjs');
  // The fixture was committed today, so a run far in the future finds every skill stale 30 days later.
  await jobLibraryLifecycle({
    log: () => {}, config: { lifecycle: { staleDays: 30 }, consolidate: { minOverlap: 2 } }, now: new Date(Date.now() + 400 * 86400000),
    records: DOMAIN_SKILLS.map(({ name }) => ({ name, present: true, status: 'draft', trigger_count: 0, last_triggered_at: null })),
    mergedCandidates: [],
  });
  const stale = new Date(git(DOMAIN_LIBRARY, 'log', '-1', '--format=%cI')).getTime() + 30 * 86400000;
  const since = Object.fromEntries(listProposals().filter((p) => p.kind === 'archive').map((p) => [p.skill, p.evidence.since]));
  assert.deepEqual(Object.keys(since).sort(), names);
  for (const at of Object.values(since)) assert.equal(new Date(at).getTime(), stale);
});

test('drafting prompts still find the hub\'s own starters, and texts name the real tests folder', async () => {
  let seen;
  const chatCompletion = async ({ messages }) => { seen = messages; return { choices: [{ message: { content: JSON.stringify({ files: [{ path: 'tests/marker-case.md', content: TEST_MD }] }) } }] }; };
  const { draftTestProposal } = await import('../lib/test-draft.mjs');
  await draftTestProposal('compare-options', { chatCompletion, config: {} });
  assert.match(seen.at(-1).content, /name: authors-probe/, 'the example test comes from the starter');
  assert.match(seen.at(-1).content, /Compare Options/);
  await assert.rejects(draftTestProposal('write-skill-contract', { chatCompletion, config: {} }), /no such skill/);
  assert.equal(evaluationPlan('trace-frames').tier3.caseFile, `${join(LIVE_SKILLS_DIR, 'trace-frames')}/tests/`);
});
