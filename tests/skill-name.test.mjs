import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, rmSync, existsSync } from 'node:fs';
import { readRegistry } from '../tooling/external-skills.mjs';
import { checkSkillName } from '../tooling/skill-name.mjs';
import { createCandidate, renameCandidate, getCandidate } from '../lib/candidates.mjs';
import { authorCandidate } from '../lib/author.mjs';
import { candidatePath, stagingSkillDir, SKILLS_DIR } from '../lib/paths.mjs';
import { randomWord } from './corpus.mjs';

const CLEARED = { pass: true, blocking: [], warnings: [], checks: [], support: 3, daySupport: 2 };

test('every shipped skill name follows the rule — it codifies the library, it does not rewrite it', () => {
  // Third-party skills keep their author's name; the rule is for skills this library authors.
  const external = readRegistry();
  const bad = readdirSync(SKILLS_DIR).filter((n) => !Object.hasOwn(external, n) && !checkSkillName(n).ok);
  assert.deepEqual(bad, []);
});

test('pipeline placeholders, ids and run-on names are refused, each with a reason', () => {
  for (const [name, why] of [
    ['auto-motif-2683e59d-2687-430a-9e55-7072d8c49bc7-2', /id-shaped|placeholder|limit/],
    ['auto-authoring-unknown-repo-bash-code-grep-read-task-write', /placeholder|limit/],
    ['deploy', /1 word/],
    ['Ship_PR', /kebab-case/],
    ['ship-pr-ship', /repeats/],
    ['sync-logs-20260924', /id-shaped/],
    ['a-really-long-name-that-goes-on-and-on-forever', /limit/],
  ]) {
    const r = checkSkillName(name);
    assert.equal(r.ok, false, name);
    assert.match(r.problems.join(' '), why, name);
  }
  for (const good of ['ship-pr', 'report-bug', 'spin-worker-services', 'setup-context-mcp', 'test-frontend-in-vite-container']) {
    assert.equal(checkSkillName(good).ok, true, good);
  }
});

test('a pending name can be replaced once, by a valid name nobody else holds; the id never changes', (t) => {
  const slug = `auto-x-${randomWord()}`;
  const c = createCandidate({ skillName: slug, clusterId: `c-${randomWord()}`, clusterKind: 'authoring', namePending: true, preAuthor: CLEARED });
  t.after(() => rmSync(candidatePath(c.id), { force: true }));
  assert.equal(c.autoName, slug);

  assert.equal(renameCandidate(c.id, 'auto-thing').renamed, false, 'the rule applies to the rename too');
  assert.equal(renameCandidate(c.id, 'ship-pr', { skillExists: (n) => n === 'ship-pr' }).renamed, false, 'a live skill name is taken');

  const name = `verify-${randomWord()}`;
  const r = renameCandidate(c.id, name);
  assert.equal(r.renamed, true);
  const after = getCandidate(c.id);
  assert.equal(after.id, c.id);
  assert.equal(after.skillName, name);
  assert.equal(after.autoName, slug, 'the scheduler still recognises the cluster as drafted');
  assert.match(after.branchName, new RegExp(name));
  assert.equal(renameCandidate(c.id, `other-${randomWord()}`).renamed, false, 'only once');
});

test('authoring takes the model\'s name for an auto candidate and stages under it', async (t) => {
  const slug = `auto-y-${randomWord()}`;
  const c = createCandidate({ skillName: slug, clusterId: `c-${randomWord()}`, clusterKind: 'authoring', namePending: true, preAuthor: CLEARED });
  const name = `check-${randomWord()}`;
  t.after(() => {
    rmSync(candidatePath(c.id), { force: true });
    rmSync(stagingSkillDir(c.id, name), { recursive: true, force: true });
    rmSync(stagingSkillDir(c.id, slug), { recursive: true, force: true });
  });
  const content = JSON.stringify({ kind: 'new', name, rationale: 'r', files: [{ path: 'SKILL.md', content: `---\nname: ${name}\ndescription: d\n---\nbody` }] });
  let gatedAs = null;
  const result = await authorCandidate(c.id, {
    config: { authoring: { enabled: true, maxAttempts: 1, maxCallsPerCandidate: 2 } },
    chatCompletion: async () => ({ choices: [{ message: { content } }] }),
    runGates: async (dir, n) => { gatedAs = n; return { overallPass: true, structureScore: 100, rows: [] }; },
    sessions: [],
  });
  assert.equal(result.skillName, name);
  assert.equal(gatedAs, name, 'the gates judge the chosen name');
  assert.ok(existsSync(stagingSkillDir(c.id, name)));
  assert.equal(existsSync(stagingSkillDir(c.id, slug)), false);
});
