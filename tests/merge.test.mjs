import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  preflight, DeliveryBlockedError, parseGithubOrgRepo, buildAuthenticatedPushUrl,
  pushCandidateBranch, openPullRequest, parseDefaultBranch, parsePullRequestUrl,
} from '../lib/merge.mjs';
import { createCandidate, transition, getCandidate } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir, REPO_ROOT, WORKTREES_DIR } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

/** No prMode any more. A GH_TOKEN is what decides whether the commit also reaches origin. */
function testConfig(overrides = {}) {
  return { delivery: { ...overrides } };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: REPO_ROOT }).trim();
}

/** Force-cleanup a branch + worktree this test may have created — safe even if delivery
 *  itself already cleaned up, and safe even if the branch was never created at all. */
function cleanupGitArtifacts(candidate) {
  const worktreePath = `${WORKTREES_DIR}/${candidate.branchName.replace(/\//g, '_')}`;
  if (existsSync(worktreePath)) {
    try { git(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
  }
  try { git(['branch', '-D', candidate.branchName]); } catch { /* never created, or already removed */ }
  rmSync(candidatePath(candidate.id), { force: true });
  rmSync(stagingSkillDir(candidate.id, candidate.skillName), { recursive: true, force: true });
}

function approvedCandidate(skillName) {
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(candidate.id, skillName, [{ path: 'SKILL.md', content: `---\nname: ${skillName}\n---\nbody` }]);
  transition(candidate.id, 'authoring');
  transition(candidate.id, 'gated', { gateResult: { overallPass: true, structureScore: 90 } });
  transition(candidate.id, 'awaiting_review');
  return transition(candidate.id, 'approved');
}

test('parseGithubOrgRepo handles both SSH and HTTPS origin URL forms', () => {
  assert.deepEqual(parseGithubOrgRepo('git@github.com:example-org/dev-tools.git'), { org: 'example-org', repo: 'dev-tools' });
  assert.deepEqual(parseGithubOrgRepo('https://github.com/example-org/dev-tools.git'), { org: 'example-org', repo: 'dev-tools' });
  assert.deepEqual(parseGithubOrgRepo('https://github.com/example-org/dev-tools'), { org: 'example-org', repo: 'dev-tools' });
});

test('buildAuthenticatedPushUrl embeds the token as a one-shot URL credential, never written anywhere', () => {
  const url = buildAuthenticatedPushUrl('git@github.com:example-org/dev-tools.git', 'sekret-token-value');
  assert.equal(url, 'https://x-access-token:sekret-token-value@github.com/example-org/dev-tools.git');
});

test('preflight no longer blocks on status, gate result, or an existing branch', (t) => {
  const skillName = `ms-test-preflight-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(candidate.id, skillName, [{ path: 'SKILL.md', content: 'body' }]);
  t.after(() => cleanupGitArtifacts(candidate));

  // Every attempt is pushed, including failing ones — that IS the iteration history. So a clustered
  // candidate with no gate result and an already-existing branch must pass preflight.
  git(['branch', candidate.branchName]);
  assert.equal(preflight(candidate, testConfig()), true);
});

test('preflight still refuses to commit a staged .env', (t) => {
  const skillName = `ms-test-env-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(candidate.id, skillName, [{ path: 'SKILL.md', content: 'body' }]);
  // writeStagedSkill rejects a ".env" path outright (InvalidStagedPathError), so plant one directly
  // to reach preflight — this guard is the second layer, for a file that arrived another way.
  writeFileSync(join(stagingSkillDir(candidate.id, skillName), '.env'), 'GH_TOKEN=leak');
  t.after(() => cleanupGitArtifacts(candidate));

  assert.throws(() => preflight(candidate, testConfig()), (err) => {
    assert.ok(err instanceof DeliveryBlockedError);
    assert.match(err.reason ?? err.message, /\.env/);
    return true;
  });
});

test('pushCandidateBranch commits the staged skill to its own branch; a second attempt adds another commit', async (t) => {
  const skillName = `ms-test-push-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));

  const first = await pushCandidateBranch(candidate.id, { config: testConfig(), candidate });

  // The push records delivery metadata and deliberately does NOT move the review lifecycle.
  assert.equal(first.status, candidate.status);
  assert.equal(first.delivery.branchName, candidate.branchName);
  assert.match(first.delivery.commitSha, /^[0-9a-f]{40}$/);
  // No GH_TOKEN in testConfig, so the commit stays local and says so rather than claiming success.
  assert.equal(first.delivery.pushed, false);
  assert.match(first.delivery.pushSkippedReason, /GH_TOKEN/);
  assert.equal(first.delivery.prUrl, null);

  const committed = git(['show', `${candidate.branchName}:.ai-shared/skills/${skillName}/SKILL.md`]);
  assert.match(committed, new RegExp(`name: ${skillName}`));

  // Re-author: a new staged body, pushed again onto the SAME branch.
  writeStagedSkill(candidate.id, skillName, [{ path: 'SKILL.md', content: `---
name: ${skillName}
---
revised body` }]);
  const second = await pushCandidateBranch(candidate.id, { config: testConfig(), candidate: first });

  assert.notEqual(second.delivery.commitSha, first.delivery.commitSha, 'a new commit, not an amend');
  const count = Number(git(['rev-list', '--count', `HEAD..${candidate.branchName}`]));
  assert.equal(count, 2, 'both authoring attempts are on the branch as history');

  const worktreeList = git(['worktree', 'list']);
  assert.doesNotMatch(worktreeList, new RegExp(candidate.branchName.replace(/\//g, '_')));
});

test('pushCandidateBranch cleans up the worktree even when the commit step fails (nothing staged)', async (t) => {
  const skillName = `ms-test-failcase-${randomHex(4)}`;
  const candidate = createCandidate({ skillName, clusterId: 'c1', clusterKind: 'authoring' });
  transition(candidate.id, 'authoring');
  transition(candidate.id, 'gated', { gateResult: { overallPass: true } });
  const approved = transition(candidate.id, 'awaiting_review');
  const approvedRecord = transition(candidate.id, 'approved');
  t.after(() => cleanupGitArtifacts(candidate));

  // Deliberately never wrote a staged skill package — nothing to commit, so `git commit` fails
  // and deliverCandidate's catch/finally must still leave no worktree behind.
  await assert.rejects(
    () => pushCandidateBranch(candidate.id, { config: testConfig(), candidate: approvedRecord }),
    (err) => /branch push failed/.test(err.message),
    'a push failure throws so authoring can record it, instead of failing the candidate',
  );
  const worktreeList = git(['worktree', 'list']);
  assert.doesNotMatch(worktreeList, new RegExp(candidate.branchName.replace(/\//g, '_')));
});

test('openPullRequest refuses every state that would produce a bad PR', async (t) => {
  const skillName = `ms-test-pr-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));

  // No branch pushed yet.
  await assert.rejects(() => openPullRequest(candidate.id, { config: testConfig(), candidate }),
    (e) => e instanceof DeliveryBlockedError && /no branch/.test(e.message));

  // Branch exists but was never pushed — a PR would have no commits on origin.
  const local = { ...candidate, delivery: { branchName: candidate.branchName, pushed: false, pushSkippedReason: 'GH_TOKEN missing' } };
  await assert.rejects(() => openPullRequest(candidate.id, { config: testConfig(), candidate: local }),
    (e) => e instanceof DeliveryBlockedError && /GH_TOKEN missing/.test(e.message));

  // Already has a PR — do not open a duplicate.
  const withPr = { ...candidate, delivery: { branchName: candidate.branchName, pushed: true, prUrl: 'https://example.test/pr/1' } };
  await assert.rejects(() => openPullRequest(candidate.id, { config: testConfig({ ghToken: 't' }), candidate: withPr }),
    (e) => e instanceof DeliveryBlockedError && /already exists/.test(e.message));

  // Pushed, no PR yet, but no token to create one with.
  const pushed = { ...candidate, delivery: { branchName: candidate.branchName, pushed: true, prUrl: null } };
  await assert.rejects(() => openPullRequest(candidate.id, { config: testConfig(), candidate: pushed }),
    (e) => e instanceof DeliveryBlockedError && /GH_TOKEN is not configured/.test(e.message));
});

test('openPullRequest creates the PR from the pushed branch and records its URL', async (t) => {
  const skillName = `ms-test-prok-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));

  const pushed = { ...candidate, delivery: { branchName: candidate.branchName, pushed: true, prUrl: null } };
  let ghArgs = null;
  const execGithub = (args) => { ghArgs = args; return JSON.stringify({ html_url: 'https://github.test/example-org/dev-tools/pull/42' }); };

  const result = await openPullRequest(candidate.id, {
    config: testConfig({ ghToken: 'tok' }), candidate: pushed, execGithub, baseBranch: 'main-test',
  });

  assert.equal(result.delivery.prUrl, 'https://github.test/example-org/dev-tools/pull/42');
  // github_tool.py against this repo's own origin, never the gh CLI.
  assert.deepEqual(ghArgs.slice(0, 4), ['-R', 'example-org/skill-library', 'create', candidate.branchName], 'the PR is opened from the candidate branch');
  assert.ok(ghArgs.includes('--destination=main-test'), 'targets the base branch it was given');
  assert.equal(ghArgs.at(-1), '--json');
});

test('the PR body states the canonical destination and the post-merge sync step', async (t) => {
  // The pipeline writes .ai-shared/skills/ and CANNOT install: a skill only reaches ~/.claude/skills
  // via `ai:sync && ai:setup`, which happens after the merge on each machine. Without this in the PR,
  // a merged skill silently never reaches any agent.
  const skillName = `ms-test-prbody-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));

  const pushed = { ...candidate, delivery: { branchName: candidate.branchName, pushed: true, prUrl: null } };
  let ghArgs = null;
  await openPullRequest(candidate.id, {
    config: testConfig({ ghToken: 'tok' }), candidate: pushed,
    baseBranch: 'main-test',
    execGithub: (args) => { ghArgs = args; return JSON.stringify({ html_url: 'https://github.test/pull/7' }); },
  });

  const body = ghArgs.find((a) => a.startsWith('--description=')).slice('--description='.length);
  assert.ok(body.includes(`.ai-shared/skills/${skillName}/`), 'names the canonical destination');
  assert.match(body, /install it from the meta-skills hub|npm run ai:sync && npm run ai:setup/, 'names the post-merge install step');
  assert.match(body, /nothing under `\.claude\/` is touched/, 'states that .claude/ is never written directly');
});

test('the staged package is committed under .ai-shared/skills, never .claude', async (t) => {
  const skillName = `ms-test-dest-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));

  await pushCandidateBranch(candidate.id, { config: testConfig(), candidate });

  const files = git(['ls-tree', '-r', '--name-only', candidate.branchName]);
  const added = files.split('\n').filter((f) => f.includes(skillName));
  assert.ok(added.length > 0, 'the skill was committed');
  for (const f of added) {
    assert.ok(f.startsWith('.ai-shared/skills/'), `${f} must live under .ai-shared/skills/`);
  }
  assert.equal(files.split('\n').some((f) => f.startsWith('.claude/') && f.includes(skillName)), false,
    'nothing is written under .claude/');
});

test('a delivered skill with a contract gets its classification entry from that contract; one without gets none', async (t) => {
  const skillName = `ms-test-class-${randomHex(4)}`;
  const candidate = approvedCandidate(skillName);
  t.after(() => cleanupGitArtifacts(candidate));
  writeStagedSkill(candidate.id, skillName, [
    { path: 'SKILL.md', content: `---\nname: ${skillName}\n---\nbody` },
    { path: 'eval-contract.md', content: `---\nskill: ${skillName}\ntype: plan\nmutation: false\n---\n## case: happy\n\`\`\`yaml\nrequired:\n  - echo ok\n\`\`\`\n\`\`\`trace\nskill: ${skillName}\n$ echo ok\n\`\`\`\n` },
  ]);
  const pushed = await pushCandidateBranch(candidate.id, { config: testConfig(), candidate });
  const catalog = JSON.parse(git(['show', `${pushed.delivery.branchName}:.ai-shared/metaskills/skill-classification.json`]));
  assert.deepEqual(catalog.skills[skillName], { type: 'plan', mutation: false, testable: true });

  const bare = `ms-test-noclass-${randomHex(4)}`;
  const c2 = approvedCandidate(bare);
  t.after(() => cleanupGitArtifacts(c2));
  const p2 = await pushCandidateBranch(c2.id, { config: testConfig(), candidate: c2 });
  const cat2 = JSON.parse(git(['show', `${p2.delivery.branchName}:.ai-shared/metaskills/skill-classification.json`]));
  assert.equal(cat2.skills[bare], undefined, 'no contract, no invented entry — and the draft commit still lands');
});

test('parseDefaultBranch reads origin/HEAD from ls-remote --symref output', () => {
  assert.equal(parseDefaultBranch('ref: refs/heads/PROJ-10006\tHEAD\nabc123\tHEAD\n'), 'PROJ-10006');
  assert.equal(parseDefaultBranch(''), null);
});

test('parsePullRequestUrl takes the repo from the PR URL, not the cwd', () => {
  assert.deepEqual(parsePullRequestUrl('https://github.com/example-org/web-app/pull/1234'), { repoSlug: 'example-org/web-app', number: '1234' });
  assert.equal(parsePullRequestUrl('https://github.com/example-org/web-app'), null);
});
