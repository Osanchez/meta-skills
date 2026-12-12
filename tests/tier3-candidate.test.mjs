/**
 * tier3-candidate.test.mjs — measuring a STAGED candidate before approval. Covers the skills-dir
 * override, the child env, the queue pass-through, the candidate route's status gate, and the
 * `repos:` front matter a staged contract gets. No model call is made anywhere in here: the route
 * is only asked for its plan (confirmed: false), and the queue's run function is a stub.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSkillsDir, SKILLS_DIR, EVAL_QUEUE_PATH, STAGING_DIR } from '../lib/paths.mjs';
import { tier3ChildEnv } from '../lib/tier3-runner.mjs';
import { addEntries, loadQueue, startQueue } from '../lib/eval-queue.mjs';
import { withContractRepos } from '../lib/author.mjs';
import { createCandidate, updateCandidate } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { createRouter } from '../web/router.mjs';
import { registerTier3Routes } from '../web/routes/tier3.mjs';
import { randomHex } from './corpus.mjs';

beforeEach(() => { rmSync(EVAL_QUEUE_PATH, { force: true }); });

test('resolveSkillsDir: library default, absolute override, relative refused', () => {
  assert.equal(resolveSkillsDir({}, '/lib'), join('/lib', 'skills'));
  assert.equal(resolveSkillsDir({ METASKILLS_SKILLS_DIR: '' }, '/lib'), join('/lib', 'skills'));
  assert.equal(resolveSkillsDir({ METASKILLS_SKILLS_DIR: '/x/staging/c1' }, '/lib'), '/x/staging/c1');
  assert.throws(() => resolveSkillsDir({ METASKILLS_SKILLS_DIR: 'rel/dir' }, '/lib'), /absolute/);
  assert.ok(SKILLS_DIR.length > 0);
});

test('tier3ChildEnv: sets METASKILLS_SKILLS_DIR only when given, drops an inherited one, refuses relative', () => {
  const withSkills = tier3ChildEnv({}, {}, { skillsDir: '/s/staging/c1' });
  assert.equal(withSkills.METASKILLS_SKILLS_DIR, '/s/staging/c1');
  const inherited = tier3ChildEnv({}, { METASKILLS_SKILLS_DIR: '/evil' });
  assert.equal('METASKILLS_SKILLS_DIR' in inherited, false, 'a library run never inherits an override');
  const overridden = tier3ChildEnv({}, { METASKILLS_SKILLS_DIR: '/evil' }, { skillsDir: '/s/staging/c1' });
  assert.equal(overridden.METASKILLS_SKILLS_DIR, '/s/staging/c1');
  assert.throws(() => tier3ChildEnv({}, {}, { skillsDir: 'relative/dir' }), /absolute/);
});

test('queue: skillsDir and candidateId ride the entry into the run call; library entries are unchanged', async () => {
  addEntries({ skills: ['lib-skill'], kind: 'lift' });
  addEntries({ skills: ['cand-skill'], kind: 'lift', skillsDir: '/s/staging/c1', candidateId: 'c1' });
  // The same skill name from the library and from a candidate are two different measurements.
  const dup = addEntries({ skills: ['cand-skill'], kind: 'lift', skillsDir: '/s/staging/c2', candidateId: 'c2' });
  assert.equal(dup.added.length, 1);
  const refused = addEntries({ skills: ['cand-skill'], kind: 'lift', skillsDir: '/s/staging/c1', candidateId: 'c1' });
  assert.equal(refused.added.length, 0, 'the same candidate is still deduplicated');

  const calls = [];
  const run = async (args) => { calls.push(args); return { runId: 'r', status: 'success' }; };
  const charge = async () => ({ evalIds: [], actualCostUsd: 0, chargeUsd: 0, chargeBasis: 'stub' });
  await startQueue({ confirmed: true, runFn: run, chargeFn: charge });
  const bySkill = (s, d) => calls.find((c) => c.skill === s && (c.skillsDir ?? null) === d);
  assert.ok(bySkill('lib-skill', null));
  assert.equal('skillsDir' in bySkill('lib-skill', null), false);
  assert.ok(bySkill('cand-skill', '/s/staging/c1'));
  assert.ok(bySkill('cand-skill', '/s/staging/c2'));
  const q = loadQueue();
  assert.equal(q.entries.find((e) => e.skill === 'lib-skill').skillsDir, undefined);
  assert.equal(q.entries.find((e) => e.candidateId === 'c1').skillsDir, '/s/staging/c1');
});

test('withContractRepos: adds the single shared repo, never overwrites, skips mixed or unknown repos', () => {
  const contract = '---\nskill: s\ntype: action\nmutation: true\n---\n\n# s\n';
  const one = [{ repoName: 'flowestra' }, { repoName: 'flowestra' }];
  const out = withContractRepos([{ path: 'SKILL.md', content: 'x' }, { path: 'eval-contract.md', content: contract }], one);
  assert.equal(out[0].content, 'x');
  assert.equal(out[1].content, '---\nskill: s\ntype: action\nmutation: true\nrepos: [flowestra]\n---\n\n# s\n');

  const has = '---\nskill: s\nrepos: [other]\n---\nbody';
  assert.equal(withContractRepos([{ path: 'eval-contract.md', content: has }], one)[0].content, has);
  assert.equal(withContractRepos([{ path: 'eval-contract.md', content: contract }], [{ repoName: 'a' }, { repoName: 'b' }])[0].content, contract);
  assert.equal(withContractRepos([{ path: 'eval-contract.md', content: contract }], [{ repoName: 'a' }, { repoName: 'unknown-repo' }])[0].content, contract);
  assert.equal(withContractRepos([{ path: 'eval-contract.md', content: contract }], [])[0].content, contract);
});

async function withServer(t) {
  const router = createRouter();
  registerTier3Routes(router, { sseHub: { publish() {} } });
  const server = createServer(async (req, res) => { await router.handle(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
}

test('candidate tier3 route: refuses a candidate that is not awaiting review, spends nothing', async (t) => {
  const post = await withServer(t);
  const skillName = `ms-test-t3cand-${randomHex(4)}`;
  const c = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  const res = await post(`/api/candidates/${c.id}/tier3/test/run`, { confirmed: true });
  assert.equal(res.status, 409);
  assert.equal(loadQueue().entries.length, 0);
  assert.equal((await post('/api/candidates/nope-nope/tier3/test/run', {})).status, 404);
});

test('candidate tier3 route: an awaiting_review candidate gets a plan, an unknown kind is refused', async (t) => {
  const post = await withServer(t);
  const skillName = `ms-test-t3plan-${randomHex(4)}`;
  const c = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(c.id, skillName, [{ path: 'SKILL.md', content: `---\nname: ${skillName}\ndescription: x\n---\n## Procedure\n1. Do it.\n` }]);
  updateCandidate(c.id, { status: 'awaiting_review' });
  t.after(() => rmSync(join(STAGING_DIR, c.id), { recursive: true, force: true }));

  const plan = await post(`/api/candidates/${c.id}/tier3/test/run`, { runs: 3 });
  assert.equal(plan.status, 200);
  const body = await plan.json();
  assert.equal(body.confirmed, false);
  assert.equal(body.kind, 'lift');
  assert.equal(body.candidateId, c.id);
  assert.equal(loadQueue().entries.length, 0, 'the plan step queues nothing');
  assert.equal((await post(`/api/candidates/${c.id}/tier3/regression/run`, {})).status, 404);
});
