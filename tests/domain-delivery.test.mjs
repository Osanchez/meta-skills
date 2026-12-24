/**
 * domain-delivery.test.mjs — what reaches the repo of a domain library, and what never does.
 *
 * Every branch is made in the throwaway fixture library; its origin is a bare repo beside it. Each
 * delivered branch is checked out and put through the repo's own tests (tests/test_assets.py).
 */

import { DOMAIN_LIBRARY, DOMAIN_ORIGIN, git, skillMd, writeFiles } from './helpers/domain-library.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, chmodSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const { SUPPORT_ROOT, LIVE_SKILLS_DIR, AI_SHARED_DIR, LIBRARY_SETTINGS_PATH } = await import('../lib/roots.mjs');
const { ensureSupport } = await import('../lib/library-support.mjs');
const { createCandidate, transition, getCandidate, updateCandidate, renameCandidate } = await import('../lib/candidates.mjs');
const { writeStagedSkill, writeStagedFile, diffStaged, isNewSkill } = await import('../lib/staging.mjs');
const { stagingSkillDir, WORKTREES_DIR, SKILL_CLASSIFICATION_PATH, FORBIDDEN_STRINGS_PATH } = await import('../lib/paths.mjs');
const { pushCandidateBranch, pushProposalBranch, openPullRequest } = await import('../lib/merge.mjs');
const { openProposal, accept, readProposal } = await import('../lib/library-proposals.mjs');
const { approvalState, WAIVER_REASON_MAX } = await import('../lib/approval.mjs');
const { CREDENTIAL_RULES } = await import('../lib/redact-rules.mjs');
const { KEY_SHAPES, checkLibraryRules, placementOf, defaultCatalogRow, addCatalogRow, removeCatalogRow, catalogRowErrors } = await import('../lib/library-rules.mjs');
const { benchResultsDir } = await import('../lib/skill-eval.mjs');
const { runGates } = await import('../lib/gates.mjs');
const { readAudit } = await import('../lib/audit.mjs');
const { createApp } = await import('../web/server.mjs');
const { GIT_LIMIT } = await import('../lib/git-run.mjs');
const { autofixCandidate } = await import('../lib/autofix.mjs');
const { skillChatTurn } = await import('../lib/skill-chat.mjs');

ensureSupport();
const BASE = git(DOMAIN_LIBRARY, 'rev-parse', 'origin/main');
const LOCAL = { delivery: { ghToken: '' }, lifecycle: {} };
const RATIONALE = 'Seen in three sessions in secret-client-repo';
const PASSED = { overallPass: true, structureScore: 95, rows: [{ id: 'advisory.x', advisory: true, pass: true, label: 'x' }] };
const CONTRACT = (name) => `---\nskill: ${name}\ntype: plan\nmutation: false\nrepos: [secret-client-repo]\n---\n## case: happy\n`;

/** Put the library and its origin back to the fixture commit, so no test sees another's branches. */
beforeEach(() => {
  git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', BASE);
  git(DOMAIN_LIBRARY, 'clean', '-fdq');
  for (const repo of [DOMAIN_LIBRARY, DOMAIN_ORIGIN]) {
    for (const b of git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n')) if (b !== 'main') git(repo, 'branch', '-D', b);
  }
  git(DOMAIN_ORIGIN, 'update-ref', 'refs/heads/main', BASE);
  git(DOMAIN_LIBRARY, 'update-ref', 'refs/remotes/origin/main', BASE);
  rmSync(LIBRARY_SETTINGS_PATH, { force: true });
});

let serial = 0;
const freshName = (word) => `${word}-case${(serial += 1)}`;

function draft(name, { kind = 'authoring', files = [], content = skillMd(name), status = 'approved', patch = {}, ...rest } = {}) {
  const c = createCandidate({ skillName: name, clusterId: `test-${name}`, clusterKind: kind, ...rest });
  writeStagedSkill(c.id, name, [
    { path: 'SKILL.md', content }, { path: 'eval-contract.md', content: CONTRACT(name) }, { path: 'tests/one.example.md', content: 'private test\n' }, ...files,
  ]);
  updateCandidate(c.id, { rationale: RATIONALE, ...patch });
  for (const s of ['authoring', 'gated', 'awaiting_review', 'approved']) {
    transition(c.id, s, s === 'gated' ? { gateResult: PASSED } : {});
    if (s === status) break;
  }
  return getCandidate(c.id);
}

const deliver = (c, config = LOCAL) => pushCandidateBranch(c.id, { config });
const changed = (sha) => git(DOMAIN_LIBRARY, 'diff', '--name-status', '--no-renames', `${sha}^`, sha).split('\n').map((l) => l.replace('\t', ' '));
const show = (sha, path) => git(DOMAIN_LIBRARY, 'show', `${sha}:${path}`);
const blocked = (re) => (err) => { assert.equal(err.name, 'DeliveryBlockedError', err.stack); assert.match(err.message, re); return true; };

/** The repo's own tests, on a clean checkout of the branch. */
function runRepoTests(t, branch) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-domain-checkout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['clone', '-q', '-b', branch, DOMAIN_LIBRARY, dir], { stdio: 'pipe' });
  execFileSync('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], { cwd: dir, stdio: 'pipe' });
}

/** A failed delivery leaves no worktree, no branch and a clean library. */
function assertUntouched(c) {
  assert.equal(git(DOMAIN_LIBRARY, 'branch', '--list', c.branchName), '');
  assert.equal(existsSync(join(WORKTREES_DIR, c.branchName.replace(/\//g, '_'))), false);
  assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '');
  assert.equal(getCandidate(c.id).delivery?.commitSha, undefined);
}

// ── New and revised skills ─────────────────────────────────────────────────────────────────────

test('a new skill: one commit with its folder and README row; evals and classification stay private', async (t) => {
  const name = freshName('tune-audio');
  const c = draft(name, { patch: { domain: 'game-development' }, files: [{ path: 'references/notes.md', content: '# Notes\n' }] });
  const { delivery } = await deliver(c);

  assert.deepEqual(changed(delivery.commitSha), [
    'M README.md', `A game-development/skills/${name}/SKILL.md`, `A game-development/skills/${name}/references/notes.md`,
  ]);
  assert.equal(git(DOMAIN_LIBRARY, 'rev-parse', `${delivery.commitSha}^`), BASE);
  const readme = show(delivery.commitSha, 'README.md').split('\n');
  const at = readme.findIndex((l) => l.includes(`game-development/skills/${name}/SKILL.md`));
  assert.match(readme[at - 1], /trace-frames/, 'after the last row of its domain');
  assert.match(readme[at], /^\| Game development \| \[Tune Audio Case\d+\]/);
  runRepoTests(t, c.branchName);

  assert.equal(readFileSync(join(LIVE_SKILLS_DIR, name, 'eval-contract.md'), 'utf8'), CONTRACT(name));
  assert.ok(existsSync(join(LIVE_SKILLS_DIR, name, 'tests', 'one.example.md')));
  assert.deepEqual(JSON.parse(readFileSync(SKILL_CLASSIFICATION_PATH, 'utf8')).skills[name], { type: 'plan', mutation: false, testable: true });
  assert.equal(JSON.parse(readFileSync(LIBRARY_SETTINGS_PATH, 'utf8')).lastDomain, 'game-development');
  assert.equal(git(DOMAIN_LIBRARY, 'status', '--porcelain'), '', 'the owner\'s checkout is untouched');
  assert.equal(delivery.pushed, false);
  assert.equal(placementOf(draft(freshName('mix-sound'), { status: 'awaiting_review' })).domain, 'game-development', 'the next one is prefilled');
});

test('the commit says nothing about where the draft came from', async () => {
  const c = draft(freshName('plan-route'), { patch: { domain: 'general', approval: { withoutAgentTest: true, reason: 'no sandbox on this machine' } } });
  const { delivery } = await deliver(c);
  const whole = git(DOMAIN_LIBRARY, 'show', '--format=%B', delivery.commitSha);
  assert.match(whole, /^skills: add plan-route-case\d+\n\nGates passed \(new, rev 1\)\./);
  for (const secret of ['secret-client-repo', 'three sessions', 'sandbox', c.id, 'private test', 'eval-contract', DOMAIN_LIBRARY]) assert.ok(!whole.includes(secret), secret);
});

test('a revised skill keeps files staging can not hold, its script modes and the README', async (t) => {
  git(DOMAIN_LIBRARY, 'checkout', '-q', '-B', 'main', BASE);
  const dir = join(DOMAIN_LIBRARY, 'general/skills/compare-options');
  writeFiles(dir, { 'scripts/run.sh': 'echo one\n' });
  chmodSync(join(dir, 'scripts/run.sh'), 0o755);
  git(DOMAIN_LIBRARY, 'add', '-A');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'add a script');
  git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');

  const c = draft('compare-options', { files: [{ path: 'scripts/run.sh', content: 'echo two\n' }], content: `${skillMd('compare-options')}\nOne more line.\n` });
  assert.equal(c.kind, 'revised');
  const { delivery } = await deliver(c);
  assert.deepEqual(changed(delivery.commitSha), ['M general/skills/compare-options/SKILL.md', 'M general/skills/compare-options/scripts/run.sh']);
  assert.match(git(DOMAIN_LIBRARY, 'ls-tree', delivery.commitSha, 'general/skills/compare-options/scripts/run.sh'), /^100755/);
  assert.match(show(delivery.commitSha, 'general/skills/compare-options/LICENSE'), /Example licence/);
  assert.match(git(DOMAIN_LIBRARY, 'log', '-1', '--format=%s', delivery.commitSha), /^skills: update compare-options$/);
  runRepoTests(t, c.branchName);
});

test('commits the owner has not pushed are not in the branch', async () => {
  writeFiles(DOMAIN_LIBRARY, { 'notes/unpushed.md': 'not public yet\n' });
  git(DOMAIN_LIBRARY, 'add', '-A');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'local only');
  const { delivery } = await deliver(draft(freshName('sort-notes'), { patch: { domain: 'general' } }));
  assert.equal(git(DOMAIN_LIBRARY, 'rev-parse', `${delivery.commitSha}^`), BASE);
  assert.ok(!git(DOMAIN_LIBRARY, 'log', '--format=%s', delivery.commitSha).includes('local only'));
});

test('a git with no identity commits as meta-skills, not as a machine account', async () => {
  git(DOMAIN_LIBRARY, 'config', '--unset', 'user.name'); // an e-mail alone would add this machine's account name
  const { HOME } = process.env;
  process.env.HOME = mkdtempSync(join(tmpdir(), 'ms-no-identity-'));
  try {
    const { delivery } = await deliver(draft(freshName('name-things'), { patch: { domain: 'general' } }));
    assert.equal(git(DOMAIN_LIBRARY, 'log', '-1', '--format=%an <%ae>', delivery.commitSha), 'meta-skills <meta-skills@localhost>');
  } finally {
    rmSync(process.env.HOME, { recursive: true, force: true });
    process.env.HOME = HOME;
    git(DOMAIN_LIBRARY, 'config', 'user.name', 'Fixture Author');
  }
});

test('delivery refuses, and leaves nothing behind', async (t) => {
  const cases = {
    'no domain chosen': [() => draft(freshName('pick-one')), /Choose the domain/],
    'not approved': [() => draft(freshName('pick-one'), { status: 'awaiting_review', patch: { domain: 'general' } }), /not been approved/],
    'already pushed': [() => draft(freshName('pick-one'), { patch: { domain: 'general', delivery: { pushed: true } } }), /already been pushed/],
    'made for another library': [() => draft(freshName('pick-one'), { patch: { domain: 'general', libraryRoot: '/somewhere/else' } }), /made for the library at \/somewhere\/else.*domain-library/],
    'a home folder path': [() => draft(freshName('pick-one'), { patch: { domain: 'general' }, files: [{ path: 'references/a.md', content: 'see /Users/someone/work/x\n' }] }), /references\/a\.md contains a path into someone's home/],
    'nothing changed': [() => draft('write-brief'), /nothing to commit/],
  };
  for (const [label, [make, re]] of Object.entries(cases)) {
    await t.test(label, async () => {
      const c = make();
      await assert.rejects(() => deliver(c), blocked(re));
      assertUntouched(c);
    });
  }

  await t.test('a file the library ignores', async () => {
    writeFiles(DOMAIN_LIBRARY, { '.gitignore': '*.log\n' });
    git(DOMAIN_LIBRARY, 'commit', '-qam', 'ignore logs');
    git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
    const c = draft(freshName('pick-one'), { patch: { domain: 'general' }, files: [{ path: 'assets/sample.log', content: 'x\n' }] });
    await assert.rejects(() => deliver(c), blocked(/\.gitignore leaves out assets\/sample\.log/));
    assertUntouched(c);
  });

  await t.test('a skill that is only in the local copy', async () => {
    writeFiles(DOMAIN_LIBRARY, { 'general/skills/local-only/SKILL.md': skillMd('local-only') });
    git(DOMAIN_LIBRARY, 'add', '-A');
    git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'local skill');
    await assert.rejects(() => deliver(draft('local-only', { content: `${skillMd('local-only')}\nMore.\n` })), blocked(/Push it first/));
    git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', BASE);
  });

  await t.test('a new skill origin already has', async () => {
    const name = freshName('pick-one');
    writeFiles(DOMAIN_LIBRARY, { [`general/skills/${name}/SKILL.md`]: skillMd(name) });
    git(DOMAIN_LIBRARY, 'add', '-A');
    git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'from elsewhere');
    git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
    git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', BASE);
    await assert.rejects(() => deliver(draft(name, { patch: { domain: 'general' } })), blocked(/already on origin/));
    await assert.rejects(() => deliver(draft(name, { patch: { domain: 'game-development' } })), blocked(/more than one domain/));
  });

  await t.test('origin was never fetched', async () => {
    const head = git(DOMAIN_LIBRARY, 'symbolic-ref', 'refs/remotes/origin/HEAD');
    git(DOMAIN_LIBRARY, 'update-ref', '-d', 'refs/remotes/origin/main');
    git(DOMAIN_LIBRARY, 'symbolic-ref', '-d', 'refs/remotes/origin/HEAD');
    try {
      await assert.rejects(() => deliver(draft(freshName('pick-one'), { patch: { domain: 'general' } })), blocked(/git fetch/));
    } finally {
      git(DOMAIN_LIBRARY, 'update-ref', 'refs/remotes/origin/main', BASE);
      git(DOMAIN_LIBRARY, 'symbolic-ref', 'refs/remotes/origin/HEAD', head);
    }
  });

  await t.test('a folder that is a symlink in the library', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ms-outside-'));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    symlinkSync(outside, join(DOMAIN_LIBRARY, 'linked'));
    git(DOMAIN_LIBRARY, 'add', '-A');
    git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'a linked folder');
    git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
    await assert.rejects(() => deliver(draft(freshName('pick-one'), { patch: { domain: 'linked' } })), blocked(/symlink/));
    assert.deepEqual(readdirSync(outside), []);
  });
});

// ── Archive and consolidate ────────────────────────────────────────────────────────────────────

const archiveProposal = (skill) => {
  const { proposal } = openProposal({ kind: 'archive', skill, reason: `unused in secret-client-repo ${serial += 1}` });
  return accept(proposal.id);
};
const archived = (skill) => join(SUPPORT_ROOT, '.ai-shared/archive/skills', skill);

test('archive: the folder and its row leave the repo; a full copy with evals stays private', async (t) => {
  writeFiles(join(LIVE_SKILLS_DIR, 'trace-frames'), { 'eval-contract.md': 'the contract\n' });
  const p = archiveProposal('trace-frames');
  const { delivery, status } = await pushProposalBranch(p, { config: LOCAL });
  assert.equal(status, 'delivered');
  assert.deepEqual(changed(delivery.commitSha), ['M README.md', 'D game-development/skills/trace-frames/SKILL.md']);
  assert.ok(!show(delivery.commitSha, 'README.md').includes('trace-frames'));
  const message = git(DOMAIN_LIBRARY, 'log', '-1', '--format=%B', delivery.commitSha);
  assert.ok(!message.includes('secret-client-repo') && !message.includes(p.id), message);
  runRepoTests(t, delivery.branchName);

  assert.equal(readFileSync(join(archived('trace-frames'), 'SKILL.md'), 'utf8'), skillMd('trace-frames'));
  assert.equal(readFileSync(join(archived('trace-frames'), 'eval-contract.md'), 'utf8'), 'the contract\n');
  const meta = JSON.parse(readFileSync(join(archived('trace-frames'), 'ARCHIVED.json'), 'utf8'));
  assert.equal(meta.proposalId, p.id);
  assert.equal(meta.domain, 'game-development');

  // The same proposal may write its copy again; another one may not.
  await pushProposalBranch(readProposal(p.id), { config: LOCAL });
  await assert.rejects(() => pushProposalBranch({ ...p, id: 'archive-other' }, { config: LOCAL }), blocked(/archive target exists/));
  rmSync(archived('trace-frames'), { recursive: true });
});

test('archive refuses a skill other pages name, and the last skill', async () => {
  writeFiles(DOMAIN_LIBRARY, {
    'docs/guide.md': '# Guide\n\nSee general/skills/write-brief first.\n',
    'general/links.md': '[brief](skills/write-brief/SKILL.md)\n',
  });
  git(DOMAIN_LIBRARY, 'add', '-A');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'pages');
  git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
  const p = archiveProposal('write-brief');
  await assert.rejects(() => pushProposalBranch(p, { config: LOCAL }), blocked(/docs\/guide\.md:3, general\/links\.md:1/));
  assert.equal(existsSync(archived('write-brief')), false, 'refused before anything was copied');
  assert.equal(git(DOMAIN_LIBRARY, 'branch', '--list', 'chore/*'), '');

  git(DOMAIN_LIBRARY, 'rm', '-rq', 'game-development', 'general/skills/compare-options', 'general/links.md', 'docs');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'only one left');
  git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
  await assert.rejects(() => pushProposalBranch(p, { config: LOCAL }), blocked(/last skill/));
});

test('consolidate: the new text and the removals are one commit, and the proposal is delivered', async (t) => {
  const { proposal } = openProposal({ kind: 'consolidate', target: 'write-brief', absorbs: ['compare-options', 'trace-frames'], reason: 'overlap' });
  accept(proposal.id);
  const c = draft('write-brief', { kind: 'consolidate', absorbs: ['compare-options', 'trace-frames'], content: `${skillMd('write-brief')}\nCovers all three.\n` });
  const { delivery } = await deliver(c);
  const files = changed(delivery.commitSha);
  assert.ok(files.includes('M general/skills/write-brief/SKILL.md') && files.includes('M README.md'));
  assert.ok(files.includes('D general/skills/compare-options/LICENSE') && files.includes('D game-development/skills/trace-frames/SKILL.md'));
  assert.equal(readProposal(proposal.id).status, 'delivered');
  assert.equal(JSON.parse(readFileSync(join(archived('compare-options'), 'ARCHIVED.json'), 'utf8')).absorbed_into, 'write-brief');
  runRepoTests(t, c.branchName);
});

const CHANGED = /This skill has changed on GitHub since the draft was made\. Pull the library and draft again\./;
const EDITED = (name) => `${skillMd(name)}\nEdited elsewhere.\n`;

/** Origin gets a newer version of a skill; the owner's checkout stays where it was. */
function changeOnOrigin(name, path) {
  git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', 'origin/main');
  writeFiles(DOMAIN_LIBRARY, { [path]: EDITED(name) });
  git(DOMAIN_LIBRARY, 'commit', '-qam', 'newer');
  git(DOMAIN_LIBRARY, 'push', '-q', 'origin', 'main');
  git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', BASE);
}

test('a change is refused when origin has another version than the one it was made from', async (t) => {
  const refusedAndReturned = async (c) => {
    await assert.rejects(() => deliver(c), blocked(CHANGED));
    assert.equal(git(DOMAIN_LIBRARY, 'branch', '--list', c.branchName), '');
    assert.equal(getCandidate(c.id).delivery?.commitSha, undefined);
    const { status, returnedToReview } = getCandidate(c.id);
    assert.equal(status, 'awaiting_review');
    assert.match(returnedToReview.reason, CHANGED);
  };
  const revise = (extra = {}) => draft('write-brief', { content: `${skillMd('write-brief')}\nRevised.\n`, ...extra });
  await t.test('revision', async () => {
    const c = revise();
    changeOnOrigin('write-brief', 'general/skills/write-brief/SKILL.md');
    await refusedAndReturned(c);
    // Pulling does not make the old draft right: it was still made from the old text.
    git(DOMAIN_LIBRARY, 'merge', '-q', '--ff-only', 'origin/main');
    assert.match(check(approvalState(getCandidate(c.id)), 'up-to-date').detail, CHANGED);
    assert.ok((await deliver(revise())).delivery.commitSha, 'a new draft is delivered');
  });
  const reset = () => {
    git(DOMAIN_LIBRARY, 'reset', '-q', '--hard', BASE);
    git(DOMAIN_LIBRARY, 'push', '-qf', 'origin', 'main');
  };
  await t.test('a draft made from uncommitted edits, with and without a hash', async () => {
    reset();
    writeFiles(DOMAIN_LIBRARY, { 'general/skills/write-brief/SKILL.md': EDITED('write-brief') });
    const c = revise();
    await refusedAndReturned(c);
    updateCandidate(c.id, { livePackages: undefined });
    transition(c.id, 'approved');
    await refusedAndReturned(c);
    transition(c.id, 'approved');
    git(DOMAIN_LIBRARY, 'checkout', '-q', '--', '.');
    assert.ok((await deliver(c)).delivery.commitSha, 'an older draft is compared with the library folder');
  });
  await t.test('a file git ignores is not a difference', async () => {
    reset();
    writeFiles(DOMAIN_LIBRARY, { 'general/skills/write-brief/scripts/__pycache__/x.pyc': 'cache' });
    assert.ok((await deliver(revise())).delivery.commitSha);
  });
  await t.test('consolidation, when only an absorbed skill changed', async () => {
    reset();
    rmSync(archived('trace-frames'), { recursive: true, force: true });
    const c = revise({ kind: 'consolidate', absorbs: ['trace-frames'] });
    changeOnOrigin('trace-frames', 'game-development/skills/trace-frames/SKILL.md');
    await refusedAndReturned(c);
    assert.equal(existsSync(archived('trace-frames')), false);
  });
  await t.test('archive', async () => {
    reset();
    rmSync(archived('compare-options'), { recursive: true, force: true });
    const p = archiveProposal('compare-options');
    changeOnOrigin('compare-options', 'general/skills/compare-options/SKILL.md');
    await assert.rejects(() => pushProposalBranch(p, { config: LOCAL }), blocked(/has changed on GitHub\. Pull the library and try again\.$/));
    assert.equal(existsSync(archived('compare-options')), false);
    assert.equal(git(DOMAIN_LIBRARY, 'branch', '--list', 'chore/*'), '');
  });
});

test('only the approved files are published: any other goes back to review', async (t) => {
  for (const [label, path, content] of [
    ['edited', 'SKILL.md', null], ['added', 'references/late.md', 'late\n'], ['added, though git would ignore it', 'scripts/late.pyc', 'late'],
  ]) {
    await t.test(label, async () => {
      const c = draft(freshName('as-approved'), { patch: { domain: 'general' } });
      writeStagedFile(c.id, c.skillName, path, content ?? `${skillMd(c.skillName)}\nNobody approved this.\n`);
      await assert.rejects(() => deliver(c), blocked(/not the ones that were approved/));
      assertUntouched(c);
      assert.equal(getCandidate(c.id).status, 'awaiting_review');
      assert.equal(getCandidate(c.id).approvedFiles, null);
    });
  }
  await t.test('no record of what was approved', async () => {
    const c = draft(freshName('as-approved'), { patch: { domain: 'general' } });
    updateCandidate(c.id, { approvedFiles: undefined });
    await assert.rejects(() => deliver(c), blocked(/not the ones that were approved/));
  });
});

test('a killed run, a renamed draft and a git that never answers do not block a delivery', async () => {
  const stale = draft(freshName('stale-tree'), { patch: { domain: 'general' } });
  const worktree = join(WORKTREES_DIR, stale.branchName.replace(/\//g, '_'));
  git(DOMAIN_LIBRARY, 'worktree', 'add', '-q', '-b', stale.branchName, worktree, BASE);
  rmSync(worktree, { recursive: true });
  assert.ok((await deliver(stale)).delivery.commitSha);

  const name = freshName('same-name');
  const renamed = (slug) => renameCandidate(createCandidate({ skillName: slug, clusterId: slug, clusterKind: 'authoring', namePending: true }).id, name).candidate;
  const first = renamed('slug-one');
  updateCandidate(first.id, { status: 'failed' });
  const second = renamed('slug-two');
  assert.deepEqual([first.rev, second.rev], [1, 2]);
  assert.notEqual(first.branchName, second.branchName);

  const hook = join(DOMAIN_LIBRARY, '.git/hooks/pre-commit');
  writeFiles(DOMAIN_LIBRARY, { '.git/hooks/pre-commit': '#!/bin/sh\nexec sleep 20\n' });
  chmodSync(hook, 0o755);
  const { ms } = GIT_LIMIT;
  GIT_LIMIT.ms = 1000;
  const c = draft(freshName('slow-git'), { patch: { domain: 'general' } });
  const started = Date.now();
  try {
    await assert.rejects(() => deliver(c), blocked(/git commit gave no answer within 1 seconds/));
  } finally { GIT_LIMIT.ms = ms; rmSync(hook); }
  assert.ok(Date.now() - started < 15_000);
  assert.ok((await deliver(c)).delivery.commitSha, 'and it can be delivered again');
});

test('a library with a remote that is not called origin is refused', async () => {
  git(DOMAIN_LIBRARY, 'remote', 'rename', 'origin', 'upstream');
  try {
    const c = draft(freshName('other-remote'), { patch: { domain: 'general' } });
    await assert.rejects(() => deliver(c), blocked(/remote is called upstream/));
  } finally { git(DOMAIN_LIBRARY, 'remote', 'rename', 'upstream', 'origin'); }
});

/** origin looks like GitHub, and the authenticated URL is sent to `target`, so a push stays on this machine. */
function githubOrigin(t) {
  const key = (target) => `url.${target}.insteadOf`;
  const url = 'https://x-access-token:tok-value@github.com/example-org/lib.git';
  let now = null;
  const off = () => { if (now) git(DOMAIN_LIBRARY, 'config', '--unset-all', key(now)); now = null; };
  git(DOMAIN_LIBRARY, 'remote', 'set-url', 'origin', 'https://github.com/example-org/lib.git');
  t.after(() => { off(); git(DOMAIN_LIBRARY, 'remote', 'set-url', 'origin', DOMAIN_ORIGIN); });
  return (target) => { off(); git(DOMAIN_LIBRARY, 'config', key(target), url); now = target; };
}
const WITH_TOKEN = { delivery: { ghToken: 'tok-value' }, lifecycle: {} };

test('a push that arrived but was never answered counts, now or on the next try', async (t) => {
  const send = githubOrigin(t);
  const hook = join(DOMAIN_ORIGIN, 'hooks/post-receive');
  writeFiles(DOMAIN_ORIGIN, { 'hooks/post-receive': '#!/bin/sh\nkill -9 $PPID\n' });
  chmodSync(hook, 0o755);
  t.after(() => rmSync(hook, { force: true }));
  send(DOMAIN_ORIGIN);
  const c = draft(freshName('lost-answer'), { patch: { domain: 'general' } });
  const { delivery } = await deliver(c, WITH_TOKEN);
  assert.equal(delivery.pushed, true);
  assert.equal(git(DOMAIN_ORIGIN, 'rev-parse', c.branchName), delivery.commitSha);
  rmSync(hook);

  // The hub stopped before it recorded anything: the same decision gives the same commit again.
  updateCandidate(c.id, { delivery: undefined });
  await new Promise((resolve) => { setTimeout(resolve, 1100); });
  assert.equal((await deliver(c, WITH_TOKEN)).delivery.commitSha, delivery.commitSha);
  assert.equal(existsSync(join(LIVE_SKILLS_DIR, '.history', c.skillName)) && readdirSync(join(LIVE_SKILLS_DIR, '.history', c.skillName)).length > 0, false, 'the evals were not saved twice');
});

/** origin/main gets a commit, and the owner fetches it. */
function moveMain() {
  writeFiles(DOMAIN_LIBRARY, { [`notes/${serial += 1}.md`]: 'x\n' });
  git(DOMAIN_LIBRARY, 'add', '-A');
  git(DOMAIN_LIBRARY, 'commit', '-q', '-m', 'newer main');
  git(DOMAIN_LIBRARY, 'push', '-q', DOMAIN_ORIGIN, 'main');
  git(DOMAIN_LIBRARY, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
}

test('killed between the push and its record, with a newer main: the hub replaces its own commit and no other', async (t) => {
  const send = githubOrigin(t);
  send(DOMAIN_ORIGIN);
  /** Delivered, but the record is lost and origin/main has moved on. */
  const interrupted = async () => {
    const c = draft(freshName('crash-it'), { patch: { domain: 'general' } });
    const { delivery } = await deliver(c, WITH_TOKEN);
    updateCandidate(c.id, { delivery: undefined });
    moveMain();
    return { c, first: delivery.commitSha };
  };
  const tip = (c) => git(DOMAIN_ORIGIN, 'rev-parse', c.branchName);

  await t.test('its own commit', async () => {
    const { c, first } = await interrupted();
    // A try without a network rebuilds the local branch, so only origin still has the first commit.
    send(`${DOMAIN_ORIGIN}-missing`);
    await assert.rejects(() => deliver(c, WITH_TOKEN));
    send(DOMAIN_ORIGIN);
    const { delivery } = await deliver(c, WITH_TOKEN);
    assert.notEqual(delivery.commitSha, first);
    assert.equal(tip(c), delivery.commitSha);
    assert.equal(git(DOMAIN_LIBRARY, 'rev-parse', `${delivery.commitSha}^`), git(DOMAIN_ORIGIN, 'rev-parse', 'main'));
  });

  for (const [label, known, change] of [
    ['a commit someone pushed on top', false, ['commit', '-q', '--allow-empty', '-m', 'by hand']],
    ['one this clone has fetched', true, ['commit', '-q', '--allow-empty', '-m', 'by hand']],
    ['the hub\'s commit, amended', true, ['commit', '-q', '--amend', '--allow-empty', '--no-edit']],
  ]) {
    await t.test(label, async () => {
      const { c } = await interrupted();
      const other = mkdtempSync(join(tmpdir(), 'ms-someone-'));
      t.after(() => rmSync(other, { recursive: true, force: true }));
      execFileSync('git', ['clone', '-q', '-b', c.branchName, DOMAIN_ORIGIN, other], { stdio: 'pipe' });
      git(other, '-c', 'user.name=Someone', '-c', 'user.email=s@example.test', ...change);
      git(other, 'push', '-qf', 'origin', c.branchName);
      const theirs = git(other, 'rev-parse', 'HEAD');
      if (known) git(DOMAIN_LIBRARY, 'fetch', '-q', DOMAIN_ORIGIN, c.branchName);
      await assert.rejects(() => deliver(c, WITH_TOKEN), blocked(/rejected/));
      assert.equal(tip(c), theirs);
      assert.equal(getCandidate(c.id).delivery, undefined);
    });
  }

  await t.test('a commit the owner added to the local branch', async () => {
    const { c } = await interrupted();
    git(DOMAIN_LIBRARY, 'checkout', '-q', c.branchName);
    git(DOMAIN_LIBRARY, 'commit', '-q', '--allow-empty', '-m', 'by the owner');
    const theirs = git(DOMAIN_LIBRARY, 'rev-parse', 'HEAD');
    git(DOMAIN_LIBRARY, 'checkout', '-q', 'main');
    await assert.rejects(() => deliver(c, WITH_TOKEN), blocked(/a commit the hub did not make/));
    assert.equal(git(DOMAIN_LIBRARY, 'rev-parse', c.branchName), theirs);
  });

  await t.test('an archive takes up its own branch again', async () => {
    rmSync(archived('write-brief'), { recursive: true, force: true });
    const { proposal } = openProposal({ kind: 'archive', skill: 'write-brief', reason: 'again' });
    const p = proposal.status === 'open' ? accept(proposal.id) : proposal;
    send(`${DOMAIN_ORIGIN}-missing`);
    await assert.rejects(() => pushProposalBranch(p, { config: WITH_TOKEN }));
    send(DOMAIN_ORIGIN);
    assert.equal((await pushProposalBranch(readProposal(p.id), { config: WITH_TOKEN })).delivery.rev, 1);
    rmSync(archived('write-brief'), { recursive: true });
  });
});

test('an archive is delivered once its branch is on origin, even when the PR fails', async (t) => {
  githubOrigin(t)(DOMAIN_ORIGIN);
  rmSync(archived('compare-options'), { recursive: true, force: true });
  const { proposal } = openProposal({ kind: 'archive', skill: 'compare-options', reason: 'x' });
  const p = proposal.status === 'open' ? accept(proposal.id) : proposal; // an earlier test may have left it accepted
  const config = { ...WITH_TOKEN, delivery: { ...WITH_TOKEN.delivery, openPrOnApprove: true } };
  const out = await pushProposalBranch(p, { config, baseBranch: 'main', execGithub: () => { throw new Error('api down for tok-value'); } });
  assert.equal(out.status, 'delivered');
  const { delivery } = readProposal(p.id);
  assert.equal(delivery.pushed, true);
  assert.equal(delivery.prUrl, null);
  assert.equal(delivery.prError, 'api down for [token]');
  assert.equal(JSON.parse(readFileSync(join(archived('compare-options'), 'ARCHIVED.json'), 'utf8')).delivered, true);
  rmSync(archived('compare-options'), { recursive: true });
});

test('the private copy of an unfinished delivery is replaced by the next one', async (t) => {
  const send = githubOrigin(t);
  rmSync(archived('trace-frames'), { recursive: true, force: true });
  const make = () => draft('write-brief', { kind: 'consolidate', absorbs: ['trace-frames'], content: `${skillMd('write-brief')}\nMore.\n` });
  send(`${DOMAIN_ORIGIN}-missing`);
  const first = make();
  await assert.rejects(() => deliver(first, WITH_TOKEN));
  assert.equal(JSON.parse(readFileSync(join(archived('trace-frames'), 'ARCHIVED.json'), 'utf8')).delivered, false);
  transition(first.id, 'failed');
  send(DOMAIN_ORIGIN);
  const second = make();
  assert.equal((await deliver(second, WITH_TOKEN)).delivery.pushed, true);
  const meta = JSON.parse(readFileSync(join(archived('trace-frames'), 'ARCHIVED.json'), 'utf8'));
  assert.deepEqual([meta.proposalId, meta.delivered], [second.id, true]);
  await assert.rejects(() => deliver(make(), WITH_TOKEN), blocked(/archive target exists/), 'a finished one is kept');
  rmSync(archived('trace-frames'), { recursive: true });
});

// ── Push and pull request ──────────────────────────────────────────────────────────────────────

test('push and PR: the PR names the skill, its kind and the gates, nothing else; a push error hides the token', async (t) => {
  const url = 'https://github.com/example-org/lib.git';
  const rewrite = `url.${DOMAIN_ORIGIN}.insteadOf`;
  git(DOMAIN_LIBRARY, 'remote', 'set-url', 'origin', url);
  t.after(() => {
    git(DOMAIN_LIBRARY, 'remote', 'set-url', 'origin', DOMAIN_ORIGIN);
    try { git(DOMAIN_LIBRARY, 'config', '--unset-all', rewrite); } catch { /* not set */ }
  });
  const config = { delivery: { ghToken: 'tok-value' }, lifecycle: {} };
  const c = draft(freshName('send-it'), { patch: { domain: 'general', approval: { withoutAgentTest: true, reason: 'no sandbox here' } } });

  // The push is sent to a folder that does not exist, so it fails without a network.
  const missing = `url.${DOMAIN_ORIGIN}-missing.insteadOf`;
  git(DOMAIN_LIBRARY, 'config', missing, 'https://x-access-token:tok-value@github.com/example-org/lib.git');
  await assert.rejects(() => deliver(c, config), (err) => { assert.ok(!err.message.includes('tok-value'), err.message); return true; });
  assert.equal(getCandidate(c.id).delivery, undefined, 'nothing recorded, so it can be delivered again');
  git(DOMAIN_LIBRARY, 'config', '--unset-all', missing);

  git(DOMAIN_LIBRARY, 'config', rewrite, 'https://x-access-token:tok-value@github.com/example-org/lib.git');
  const { delivery } = await deliver(c, config);
  assert.equal(delivery.pushed, true);
  assert.equal(git(DOMAIN_ORIGIN, 'rev-parse', c.branchName), delivery.commitSha);

  let args;
  const done = await openPullRequest(c.id, { config, baseBranch: 'main', execGithub: (a) => { args = a; return JSON.stringify({ html_url: 'https://github.com/example-org/lib/pull/3' }); } });
  assert.equal(done.delivery.prUrl, 'https://github.com/example-org/lib/pull/3');
  const text = args.join('\n');
  assert.match(text, /Gates passed\./);
  assert.ok(text.includes(`general/skills/${c.skillName}/`));
  for (const secret of ['secret-client-repo', 'three sessions', 'sandbox', c.id, '.ai-shared', 'agent test']) assert.ok(!text.includes(secret), secret);
});

// ── Library rules ──────────────────────────────────────────────────────────────────────────────

test('every credential rule either blocks a delivery or is known to only warn', () => {
  // These also match documentation. A new rule fails here until someone puts it on one side: a rule for a
  // vendor's own key shape belongs in KEY_SHAPES.
  const warnOnly = [
    'user-password-argument', 'password-argument', 'authorization-value', 'cookie-header', 'auth-field', 'auth-pair', 'env-key-value',
    'space-separated-value', 'pgpass-line', 'url-user-token', 'signed-url', 'encoded-assignment', 'secret-in-code', 'shell-default',
    'yaml-block-value', 'env-line-value', 'keyword-value-assignment', 'secret-name-value-pair', 'secret-flag-value', 'secret-xml-element',
  ];
  assert.deepEqual(CREDENTIAL_RULES.map((r) => r.id).sort(), [...KEY_SHAPES, ...warnOnly].sort());
});

test('library rules: every rule refuses, and a clean package passes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ms-rules-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const good = skillMd('good-name');
  const check = (skill, files = {}, name = 'good-name') => {
    const dir = join(root, String(serial += 1));
    writeFiles(dir, { 'SKILL.md': skill, ...files });
    return checkLibraryRules({ dir, name });
  };
  assert.deepEqual(check(good, { 'references/a.md': '[up](../SKILL.md#top) [web](https://example.test/x)\n' }), { errors: [], warnings: [] });

  const forbidden = readFileSync(FORBIDDEN_STRINGS_PATH, 'utf8');
  writeFileSync(FORBIDDEN_STRINGS_PATH, 'strings:\n  - Old Codename\n');
  mkdirSync(join(AI_SHARED_DIR, 'personal'), { recursive: true });
  writeFileSync(join(AI_SHARED_DIR, 'personal/repos.added.json'), JSON.stringify({ repos: [{ key: 'client-shop', path: '/x' }] }));
  t.after(() => { writeFileSync(FORBIDDEN_STRINGS_PATH, forbidden); rmSync(join(AI_SHARED_DIR, 'personal/repos.added.json')); });

  const meta = (line) => good.replace('\n---\n', `\nmetadata:\n  skillport:\n    ${line}\n---\n`);
  const refused = [
    [good.replace('name: good-name', 'name: "good-name"'), {}, /exact line/],
    [good.replace(/description: .*/, 'description: |\n  Use when x.'), {}, /one line/],
    [good.replace(/description: .*/, `description: "${'x'.repeat(1100)}"`), {}, /one line/],
    [good.replace('Returns one', 'Returns --- one'), {}, /---/],
    [good.replaceAll(/example/gi, 'sample'), {}, /no example/],
    [meta('repos: [client-shop]'), {}, /can only be `all`/],
    [meta('repos:\n      - all\n      - client-shop'), {}, /can only be `all`/],
    [meta('createdFrom: abc'), {}, /createdFrom/],
    [`${good}\n[x](references/none.md)\n`, {}, /links to references\/none\.md/],
    [`${good}\n[x](../other/SKILL.md)\n`, {}, /links to \.\.\/other/],
    [good, { 'agents/openai.yaml': 'default_prompt: "Use it."\n' }, /openai\.yaml does not mention/],
    [good, { 'scripts/a.sh': `export T=ghp_${'a'.repeat(36)}\n` }, /github-token/],
    [good, { 'scripts/a.sh': `export T=glpat-${'a1'.repeat(10)}\n` }, /vendor-token-other/],
    [good, { 'assets/k.txt': '-----BEGIN RSA PRIVATE KEY-----\n' }, /private key/],
    [good, { 'references/a.md': 'From the Old Codename days\n' }, /forbidden string/],
    [good, { 'references/a.md': 'cd /home/someone/work\n' }, /home folder/],
    [good, { 'references/a.md': 'in .ai-shared/skills/\n' }, /\.ai-shared/],
    [good, { 'assets/.env.local': 'A=1\n' }, /file name "assets\/\.env\.local"/],
    [good, { 'references/.gitattributes': '* -diff\n' }, /file name/],
    [good, { 'references/a\nb.md': 'x' }, /file name "references\/a\\nb\.md"/],
    [good, { '.hidden/a.md': 'x' }, /file name/],
    [good, { 'assets/big.txt': 'x'.repeat(1024 * 1024 + 1) }, /larger than 1 MB/],
    // A NUL byte does not hide the text around it, and neither does UTF-16.
    [good, { 'references/a.md': `\u0000 ghp_${'a'.repeat(36)} /Users/alice/work .ai-shared/x` }, /(?=[\s\S]*home folder)(?=[\s\S]*\.ai-shared)[\s\S]*github-token/],
    [good, { 'assets/a.bin': [...'/Users/alice/x'].join('\u0000') }, /home folder/],
    [good, { 'references/a.md': 'cd /Users/alice\nthen run it' }, /home folder/],
    [good, { 'references/a.md': '~/.claude/projects/-Users-alice-Documents-x/y' }, /home folder/],
    [good, { 'references/a.md': 'postgres://admin:Sup3rS3cretPw@db.example.test/x' }, /url-embedded-credentials/],
    [good, { 'references/a.md': 'curl -H "Authorization: Bearer abcdef0123456789abcdef0123456789"' }, /bearer-token/],
    ...['/System/Volumes/Data/Users/alice/x', '/mnt/c/Users/alice/x', '/host/home/alice/x', 'C:\\Users\\alice\\x', '"C:\\\\Users\\\\alice"', 'projects/-Users-alice/', 'file:///Users/alice/x']
      .map((path) => [good, { 'references/a.md': `see ${path}` }, /home folder/]),
    // createdFrom, createdBy and repos in other YAML forms.
    ...[
      ' {skillport: {createdFrom: [x], repos: [y]}}', '\n  skillport:\n    "createdFrom": x', "\n  skillport:\n    'repos': [y]",
      '\n  skillport:\n    repos: [all,\n      y]', '\n  skillport:\n    repos:\n      - all\n      # more\n      - y', '\n  skillport:\n    ? createdBy\n    : x',
      '\n  skillport: &a\n    category: x', '\n  skillport:\n    repos: all # was x', '\n  # was x\n  skillport:\n    repos: all', '\n  skillport:\n    tags:\n      - a # x', '\n  list:\n    - createdFrom: x', '\n  skillport:\n    note: plain\n      more', '\n\tskillport: x',
    ].map((m) => [good.replace('\n---\n', `\nmetadata:${m}\n---\n`), {}, /can not be checked/]),
    [good.replace('\n---\n', '\n"metadata":\n  a: b\n---\n'), {}, /can not be checked/],
    [meta('repos:\n      key: client-shop'), {}, /can only be `all`/],
    [meta('repos: |\n      client-shop'), {}, /can only be `all`/],
    [meta('Repos: [client-shop]'), {}, /can only be `all`/],
    [meta('CREATEDFROM: x'), {}, /createdFrom/],
  ];
  for (const [skill, files, re] of refused) assert.match(check(skill, files).errors.join('\n'), re);
  assert.match(check(skillMd('Bad_Name'), {}, 'Bad_Name').errors.join('\n'), /lower-case words/);

  assert.deepEqual(check(good, {
    'references/a.md': 'Uses Bearer authentication: `Bearer YOUR_API_KEY`. See https://a.test/home/start and /home/<user>/x.\n', 'assets/.env.example': 'A=\n', 'assets/a.png': 'PNG\u0000\u0001',
  }).errors, [], 'documentation about paths and tokens');
  assert.deepEqual(check(meta('repos: [all]\n    tags:\n      - a\n      - "b: c"\n    category: "{x} # y"')), { errors: [], warnings: [] });
  assert.deepEqual(check(meta('sourceSessions: [abc-123]\n    notes: |\n      createdFrom: x')).warnings, [
    'the frontmatter key `metadata.skillport.sourceSessions` is not one the guide describes', 'the frontmatter key `metadata.skillport.notes` is not one the guide describes',
  ]);
  for (const [mail, warns] of [['jane.doe@client.co.uk', true], ['a@Alices-MacBook-Pro.local', true], ['git@github.com:x/y', false], ['icon@2x.png', false], ['vite@5.0.1', false], ['you@example.com', false], ['me@site.test', false]]) {
    assert.deepEqual(check(good, { 'references/a.md': `ask ${mail}` }), { errors: [], warnings: warns ? [`references/a.md has an e-mail address (${mail})`] : [] }, mail);
  }

  for (const [yaml, ok] of [
    ['strings:\n  - "Old Codename" # why\n', true], ["strings:\n- 'Old Codename'\n", true], ['strings: [x, "Old Codename"]\n', true], ['strings:\n  - Old Codename # why\n', true],
    ['strings: [Old Codename,\n  x]\n', false], ['strings:\n  - |\n    Old Codename\n', false], ['strings: Old Codename\n', false],
  ]) {
    writeFileSync(FORBIDDEN_STRINGS_PATH, yaml);
    assert.match(check(good, { 'references/a.md': 'the Old Codename' }).errors.join('\n'), ok ? /forbidden string "Old Codename"/ : /list of forbidden strings can not be read/, yaml);
  }
  for (const yaml of ['strings: []\n', 'strings:\n', '# strings:\n#   - x\nstrings: [] # none\n']) {
    writeFileSync(FORBIDDEN_STRINGS_PATH, yaml);
    assert.deepEqual(check(good).errors, [], yaml);
  }

  const named = check(good, { 'references/a.md': 'As in client-shop.\n' });
  assert.deepEqual(named, { errors: [], warnings: ['references/a.md names your repo "client-shop"'] }, 'a repo name warns and does not block');
  assert.deepEqual(check(good, { 'references/a.md': 'As in client-shopping.\n' }).warnings, [], 'whole words only');
});

test('README row: default cells, position, edits and removal', () => {
  const readme = readFileSync(join(DOMAIN_LIBRARY, 'README.md'), 'utf8');
  const skill = { name: 'tune-audio', domain: 'game-development' };
  const row = defaultCatalogRow(readme, { ...skill, description: 'Level a sound a|b. Use when audio is too quiet.' });
  assert.equal(row, '| Game development | [Tune Audio](game-development/skills/tune-audio/SKILL.md) | Audio is too quiet | Level a sound a\\|b |');
  assert.deepEqual(catalogRowErrors(row, readme, skill), []);
  assert.match(defaultCatalogRow(readme, { name: 'a-b', domain: 'web-design', description: 'x' }), /^\| Web Design \|/);
  assert.equal(defaultCatalogRow('# No table\n', { ...skill, description: 'x' }), null);

  const added = addCatalogRow(readme, row, skill.domain);
  assert.equal(removeCatalogRow(added, skill), readme);
  assert.equal(addCatalogRow(readme, row, 'web-design').split('\n').indexOf(row), readme.split('\n').findLastIndex((l) => l.includes('SKILL.md')) + 1);

  // Another table that links a few skills too is not the list.
  const two = readme.replace('## Notes', '## Pick one\n\n| Skill | Why |\n| --- | --- |\n| [Write Brief](general/skills/write-brief/SKILL.md) | short |\n\n## Notes');
  const general = { name: 'tune-audio', domain: 'general' };
  const inList = defaultCatalogRow(two, { ...general, description: 'Use when x. Does y.' });
  assert.deepEqual(catalogRowErrors(inList, two, general), []);
  assert.ok(addCatalogRow(two, inList, 'general').indexOf(inList) < two.indexOf('## Pick one'));

  for (const [bad, re] of [
    [`${row}\n| x |`, /one line/], [row.replace('Audio is too quiet', ' '), /empty cell/], [row.replace('Audio is too quiet', 'a | b'), /columns/],
    [row.replace('tune-audio/SKILL', 'other/SKILL'), /must link/], [row.replace('Audio is', 'See /Users/me/x/'), /home folder/], [42, /one line/],
  ]) assert.match(catalogRowErrors(bad, readme, skill).join('\n'), re);
});

// ── Staging and gates ──────────────────────────────────────────────────────────────────────────

test('staging folds the description to one quoted line and drops the hub\'s own notes', () => {
  const name = freshName('fold-text');
  const c = createCandidate({ skillName: name, clusterId: 'x', clusterKind: 'authoring' });
  const staged = (content) => { writeStagedSkill(c.id, name, [{ path: 'SKILL.md', content }]); return readFileSync(join(stagingSkillDir(c.id, name), 'SKILL.md'), 'utf8'); };
  assert.equal(
    staged(`---\nname: ${name}\ndescription: |\n  Says "hi".\n\n  Use when: always.\nmetadata:\n  requires-env: "A_KEY"\n  skillport:\n    createdBy: meta-generator\n    createdFrom:\n      - motif-secret\n    category: x\n---\nbody createdBy: kept\n`)
      .replace(/lastReviewed: ".*"/, 'lastReviewed: D'),
    `---\nname: ${name}\ndescription: "Says 'hi'. Use when: always."\nmetadata:\n  requires-env: "A_KEY"\n  skillport:\n    category: x\n    lastReviewed: D\n---\nbody createdBy: kept\n`,
  );
  assert.equal(staged(`---\nname: ${name}\ndescription: Plain text\n---\nbody\n`), `---\nname: ${name}\ndescription: "Plain text"\n---\nbody\n`, 'no top-level lastReviewed');
});

test('a diff compares the package with its folder and the evals with the private ones', () => {
  writeFiles(join(LIVE_SKILLS_DIR, 'write-brief'), { 'eval-contract.md': CONTRACT('write-brief') });
  const c = draft('write-brief', { content: skillMd('write-brief') });
  const { kind, files } = diffStaged(c.id, 'write-brief');
  assert.equal(kind, 'revised');
  assert.deepEqual(files.map((f) => `${f.path} ${f.status}`), ['SKILL.md unchanged', 'eval-contract.md unchanged']);
  writeFiles(join(LIVE_SKILLS_DIR, 'evals-only'), { 'eval-contract.md': 'x' });
  assert.equal(isNewSkill('evals-only'), true, 'a private evals folder is not a skill');
});

test('gate rows: requires and library-rules block a draft, and requires only advises on a live skill', async () => {
  const name = freshName('gate-rows');
  const bad = skillMd(name).replace('\n---\n', '\nmetadata:\n  requires-env: "KEY=value"\n---\n').concat('\nNeeds OTHER_API_KEY. [x](missing.md)\n');
  const c = draft(name, { content: bad, status: 'awaiting_review' });
  const dir = stagingSkillDir(c.id, name);
  const result = await runGates(dir, name, { candidateId: c.id, requireTests: true });
  const row = (r, id) => r.rows.find((x) => x.id === id);
  assert.equal(row(result, 'requires').pass, false);
  assert.equal(row(result, 'requires').advisory, false);
  assert.deepEqual(row(result, 'requires').warnings.map((w) => w.label), ['OTHER_API_KEY']);
  assert.equal(row(result, 'library-rules').pass, false);
  assert.match(row(result, 'library-rules').errors.join(), /missing\.md/);
  assert.equal(result.overallPass, false);

  const live = await runGates(join(DOMAIN_LIBRARY, 'general/skills/write-brief'), 'write-brief');
  assert.equal(row(live, 'requires').advisory, true);
  assert.equal(row(live, 'library-rules'), undefined);
});

// ── Placement and approval over HTTP ───────────────────────────────────────────────────────────

async function startApp(t) {
  const { server, sseHub } = createApp({ authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const api = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  /** What the page does: read the draft, then approve what was read. */
  const approve = async (id, body = {}) => api('POST', `/candidates/${id}/approve`, { ...body, reviewHash: (await api('GET', `/candidates/${id}`)).body.reviewHash });
  return Object.assign(api, { approve, sseHub, port: server.address().port });
}

/** Store agent runs for a skill: measured ones, or ones where the agent failed. */
function storeRuns(t, name, failed) {
  t.after(() => rmSync(benchResultsDir(name), { recursive: true, force: true }));
  for (const condition of ['noskill', 'skill']) {
    const evalId = `lift-${name}-2026-01-01T00-00-00-000Z`;
    writeFiles(benchResultsDir(name), {
      [`${condition}/${evalId}__run1/verification.json`]: JSON.stringify({
        evalId, harness: 'anthropic', condition, run: 1, agentRan: true, agentOutcome: 'ran', outcomePass: condition === 'skill',
        outcome: { requiredContent: { score: condition === 'skill' ? '3/3' : '1/3' } },
        usage: failed ? { turns: 0, isError: true } : { turns: 3, isError: false, costUsd: 0, total: 1 }, ...(failed ? { agentError: 'bad request' } : {}),
      }),
    });
  }
}

const check = (state, id) => state.checks.find((x) => x.id === id);

test('placement: chosen in Review, blocks approval until set, fixed for a skill that is already there', async (t) => {
  const api = await startApp(t);
  const c = draft(freshName('place-me'), { status: 'awaiting_review' });
  const first = (await api('GET', `/candidates/${c.id}`)).body;
  assert.equal(first.placement.domain, null, 'two domains and no last one: nothing is guessed');
  assert.deepEqual(first.placement.domains, ['game-development', 'general']);
  assert.equal(check(first.approval, 'placement').pass, false);
  assert.equal(check(first.approval, 'tier3').waivable, undefined, 'not the only thing missing');
  assert.equal((await api.approve(c.id, { withoutAgentTest: true, reason: 'x' })).status, 409);

  const path = `/candidates/${c.id}/placement`;
  for (const body of [{ domain: '../x' }, { domain: 'node_modules' }, { catalogRow: '| a |' }, {}]) assert.equal((await api('PATCH', path, body)).status, 400, JSON.stringify(body));
  const set = (await api('PATCH', path, { domain: 'general' })).body;
  assert.equal(check(set.approval, 'placement').pass, true);
  assert.equal(check(set.approval, 'tier3').waivable, true);
  assert.equal((await api('PATCH', path, { catalogRow: '| a |' })).status, 400);
  const row = set.placement.catalogRow.replace('One short answer', 'My own words').replace('Returns one short answer', 'My own words');
  assert.equal((await api('PATCH', path, { catalogRow: row })).body.placement.catalogRow, row);
  const moved = (await api('PATCH', path, { domain: 'web-design' })).body.placement;
  assert.match(moved.catalogRow, /web-design\/skills/, 'a new domain, and the edited row that linked elsewhere is dropped');

  const live = draft('trace-frames', { status: 'awaiting_review' });
  assert.equal(placementOf(live).domain, 'game-development');
  assert.equal((await api('PATCH', `/candidates/${live.id}/placement`, { domain: 'general' })).status, 409);
  updateCandidate(c.id, { status: 'approved' });
  assert.equal((await api('PATCH', path, { domain: 'general' })).status, 409);
});

test('approval refuses a clash, another library, and a draft edited into breaking a rule', () => {
  const c = draft('write-brief', { status: 'awaiting_review' });
  assert.equal(check(approvalState(c), 'placement').pass, true);
  writeStagedFile(c.id, 'write-brief', 'references/a.md', '/Users/someone/x\n');
  assert.equal(check(approvalState(c), 'library-rules').pass, false, 'read from the files as they are now');
  assert.match(check(approvalState({ ...c, libraryRoot: '/other' }), 'library').detail, /\/other.*domain-library/);
  assert.equal(check(approvalState({ ...c, libraryRoot: undefined }), 'library'), undefined, 'older records are allowed');
  writeFiles(DOMAIN_LIBRARY, { 'game-development/skills/write-brief/SKILL.md': skillMd('write-brief') });
  assert.match(check(approvalState(c), 'placement').detail, /more than one domain/);
});

test('free checks count only for the files they ran on, contract and tests included', async (t) => {
  const api = await startApp(t);
  const c = draft(freshName('stale-gate'), { status: 'awaiting_review', patch: { domain: 'general' } });
  const ran = () => check(approvalState(getCandidate(c.id)), 'gates-ran');
  for (const [path, before] of [['SKILL.md', skillMd(c.skillName)], ['tests/one.example.md', 'private test\n']]) {
    assert.equal(ran().pass, true);
    assert.equal((await api('PUT', `/candidates/${c.id}/file?path=${path}`, { content: `${before}edited\n` })).status, 200);
    assert.match(ran().detail, /changed since the free checks ran/);
    assert.equal((await api.approve(c.id, { withoutAgentTest: true, reason: 'x' })).status, 409);
    writeStagedFile(c.id, c.skillName, path, before);
  }
  updateCandidate(c.id, { gateResult: { ...PASSED, stagedHash: 'other' } });
  await api('POST', `/candidates/${c.id}/gates`);
  assert.equal(ran().pass, true, 'running them again is enough');
  writeStagedFile(c.id, c.skillName, 'references/a.md', 'api_key = "abcd1234efgh"\n');
  const rules = check(approvalState(getCandidate(c.id)), 'library-rules');
  assert.equal(rules.pass, true);
  assert.match(rules.detail, /Check before it becomes public: references\/a\.md may contain a credential value/);
});

test('an approval is for the draft the person opened', async (t) => {
  const api = await startApp(t);
  const waiver = { withoutAgentTest: true, reason: 'x' };
  const c = draft(freshName('stale-page'), { status: 'awaiting_review', patch: { domain: 'general' } });
  const open = async () => (await api('GET', `/candidates/${c.id}`)).body.reviewHash;
  const post = (body) => api('POST', `/candidates/${c.id}/approve`, body);
  const isRefused = (res) => {
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'The draft changed since you opened it. Read it again.');
    assert.equal(getCandidate(c.id).status, 'awaiting_review');
  };
  const hash = await open();
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(await open(), hash, 'the same draft gives the same hash');
  for (const body of [undefined, waiver, { ...waiver, reviewHash: 'x' }, { ...waiver, reviewHash: null }]) isRefused(await post(body));

  // Each part of what was shown, changed after the page was opened, with the free checks run again.
  const row = placementOf(getCandidate(c.id)).catalogRow;
  for (const change of [
    () => writeStagedFile(c.id, c.skillName, 'SKILL.md', `${skillMd(c.skillName)}\nWritten after the page was read.\n`),
    () => writeStagedFile(c.id, c.skillName, 'tests/one.example.md', 'another test\n'),
    () => updateCandidate(c.id, { catalogRow: row.replace('Returns one', 'Gives one') }),
    () => updateCandidate(c.id, { domain: 'game-development', catalogRow: null }),
  ]) {
    const before = await open();
    change();
    updateCandidate(c.id, { gateResult: PASSED });
    isRefused(await post({ ...waiver, reviewHash: before }));
  }

  // The same for an approval with an agent test.
  storeRuns(t, c.skillName, false);
  isRefused(await post({ reviewHash: hash }));
  assert.equal((await post({ reviewHash: await open() })).status, 200);
});

test('nothing changes a draft that was approved while an agent or an edit was under way', async (t) => {
  const api = await startApp(t);
  const waiver = { withoutAgentTest: true, reason: 'x' };
  const make = () => draft(freshName('under-way'), { status: 'awaiting_review', patch: { domain: 'general' } });
  const text = (c) => readFileSync(join(stagingSkillDir(c.id, c.skillName), 'SKILL.md'), 'utf8');

  const busy = make();
  for (const topic of [`chat:${busy.id}`, `authoring:${busy.id}`]) {
    api.sseHub.begin(topic);
    assert.equal((await api.approve(busy.id, waiver)).status, 409);
    api.sseHub.end(topic);
  }
  assert.equal(getCandidate(busy.id).status, 'awaiting_review');
  assert.equal((await api.approve(busy.id, waiver)).status, 200);

  const answer = (c) => ({ choices: [{ message: { content: JSON.stringify({ rationale: 'x', reply: 'x', files: [{ path: 'SKILL.md', content: `${skillMd(c.skillName)}\nNobody approved this.\n` }] }) } }] });
  const late = (c) => async () => { transition(c.id, 'approved'); return answer(c); };
  const fixed = make();
  updateCandidate(fixed.id, { gateResult: { ...PASSED, rows: [{ id: 'z', advisory: true, pass: false, label: 'z' }] } });
  await assert.rejects(() => autofixCandidate(fixed.id, { config: { authoring: {} }, runGates: async () => PASSED, chatCompletion: late(fixed) }), /"approved" now/);
  assert.equal(text(fixed), skillMd(fixed.skillName));
  const chatted = make();
  await assert.rejects(() => skillChatTurn(chatted.id, { history: [], message: 'x' }, { config: { authoring: {} }, chatCompletion: late(chatted) }), /"approved" now/);

  // An edit whose body is still arriving when the draft is approved.
  const edited = make();
  const status = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ content: 'Nobody approved this.' });
    const req = request({
      port: api.port, host: '127.0.0.1', method: 'PUT', path: `/api/candidates/${edited.id}/file?path=SKILL.md`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(body.slice(0, 5));
    setTimeout(() => { transition(edited.id, 'approved'); req.end(body.slice(5)); }, 100);
  });
  assert.equal(status, 409);
  assert.equal(text(edited), skillMd(edited.skillName));
});

test('an out-of-date draft stays in review, and one that goes out of date after approval returns there', async (t) => {
  const api = await startApp(t);
  const waiver = { withoutAgentTest: true, reason: 'x' };
  const revise = () => draft('write-brief', { content: `${skillMd('write-brief')}\nRevised.\n`, status: 'awaiting_review' });
  const upToDate = (c) => check(approvalState(getCandidate(c.id)), 'up-to-date');

  const isNew = draft(freshName('brand-new'), { status: 'awaiting_review' });
  assert.equal(upToDate(isNew).pass, true);
  const absorbing = draft('write-brief', { kind: 'consolidate', absorbs: ['trace-frames'], status: 'awaiting_review' });
  const c = revise();
  assert.equal(upToDate(c).pass, true);
  assert.equal(upToDate(absorbing).pass, true);
  changeOnOrigin('trace-frames', 'game-development/skills/trace-frames/SKILL.md');
  assert.equal(upToDate(c).pass, true, 'another skill changed');
  assert.match(upToDate(absorbing).detail, CHANGED, 'a skill it replaces changed');

  // Approved while it was current; the branch is in use, so nothing is delivered yet.
  git(DOMAIN_LIBRARY, 'checkout', '-q', '-b', c.branchName);
  assert.match((await api.approve(c.id, waiver)).body.branchError, /delivery failed/);
  git(DOMAIN_LIBRARY, 'checkout', '-q', 'main');
  const late = revise();
  changeOnOrigin('write-brief', 'general/skills/write-brief/SKILL.md');

  const res = await api.approve(late.id, waiver);
  assert.equal(res.status, 409);
  assert.match(check(res.body.approval, 'up-to-date').detail, CHANGED);
  assert.equal(getCandidate(late.id).status, 'awaiting_review');

  const again = await api('POST', `/candidates/${c.id}/approve`);
  assert.match(again.body.branchError, CHANGED);
  assert.equal(again.body.candidate.status, 'awaiting_review');
  assert.match(again.body.candidate.returnedToReview.reason, CHANGED);
  assert.equal(again.body.candidate.approval, null, 'the waiver went with the approval');
  assert.equal(readAudit({ action: 'candidate-returned-to-review' }).filter((r) => r.candidateId === c.id).length, 1);
  assert.equal((await api('POST', `/candidates/${c.id}/reject`, { reason: 'old text' })).status, 200);
});

test('approving without an agent test: every refusal, then the record', async (t) => {
  const api = await startApp(t);
  const make = (patch = {}, name = freshName('waive-it')) => draft(name, { status: 'awaiting_review', patch: { domain: 'general', ...patch } });
  const approve = (c, body) => api.approve(c.id, body);
  const stillWaiting = (c) => { assert.equal(getCandidate(c.id).status, 'awaiting_review'); assert.equal(getCandidate(c.id).approval, undefined); };

  const c = make();
  for (const body of [undefined, {}, { reason: 'x' }, { withoutAgentTest: 'true', reason: 'x' }, { withoutAgentTest: false, reason: 'x' }]) {
    const res = await approve(c, body);
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.equal(check(res.body.approval, 'tier3').waivable, true, 'the screen can offer it');
    stillWaiting(c);
  }
  for (const reason of [undefined, '', '   ', 7, 'x'.repeat(WAIVER_REASON_MAX + 1)]) {
    assert.equal((await approve(c, { withoutAgentTest: true, reason })).status, 400, String(reason).slice(0, 20));
    stillWaiting(c);
  }

  const waiver = { withoutAgentTest: true, reason: 'x' };
  const failing = [
    { gateResult: { ...PASSED, overallPass: false } }, { gateResult: null }, { gateResult: { ...PASSED, structureScore: 50 } },
    { gateResult: { ...PASSED, rows: [{ id: 'advisory.x', advisory: true, pass: false, label: 'x' }] } }, { domain: null }, { libraryRoot: '/other' },
  ];
  for (const patch of failing) {
    const other = make();
    updateCandidate(other.id, patch);
    const res = await approve(other, waiver);
    assert.equal(res.status, 409, JSON.stringify(patch));
    assert.equal(check(res.body.approval, 'tier3').waivable, undefined);
    stillWaiting(other);
  }
  const failedRun = make();
  storeRuns(t, failedRun.skillName, true);
  assert.equal((await approve(failedRun, waiver)).status, 409, 'a failed agent run is a cause to fix');
  stillWaiting(failedRun);
  const measured = make();
  storeRuns(t, measured.skillName, false);
  assert.equal((await approve(measured, waiver)).status, 409, 'nothing to waive');
  stillWaiting(measured);
  assert.equal((await approve(measured)).status, 200, 'and it is approved the normal way');
  assert.equal(getCandidate(measured.id).approval, undefined);

  const reason = 'y'.repeat(WAIVER_REASON_MAX);
  const ok = await approve(c, { withoutAgentTest: true, reason: ` ${reason} ` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.branchError, null);
  const { approval, delivery } = getCandidate(c.id);
  assert.deepEqual({ ...approval, at: null }, { withoutAgentTest: true, reason, at: null });
  assert.ok(!Number.isNaN(Date.parse(approval.at)));
  assert.equal(readAudit({ action: 'candidate-approved-without-agent-test' }).filter((r) => r.candidateId === c.id && r.reason === reason).length, 1);
  assert.ok(!git(DOMAIN_LIBRARY, 'show', '--format=%B', delivery.commitSha).includes('yyy'));
  assert.equal((await approve(c, waiver)).status, 409, 'already approved and delivered');
});

test('a delivery that failed after approval is repeated by a second approve, and only then', async (t) => {
  const api = await startApp(t);
  const c = draft(freshName('try-again'), { status: 'awaiting_review', patch: { domain: 'general' } });
  git(DOMAIN_LIBRARY, 'checkout', '-q', '-b', c.branchName); // the branch is in use, so git refuses it
  const first = await api.approve(c.id, { withoutAgentTest: true, reason: 'x' });
  git(DOMAIN_LIBRARY, 'checkout', '-q', 'main');
  assert.equal(first.status, 200);
  assert.match(first.body.branchError, /delivery failed/);
  assert.equal(getCandidate(c.id).status, 'approved');

  const both = await Promise.all([api('POST', `/candidates/${c.id}/approve`), api('POST', `/candidates/${c.id}/approve`)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'two at once deliver once');
  assert.equal(both.find((r) => r.status === 200).body.branchError, null);
  assert.match(getCandidate(c.id).delivery.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(getCandidate(c.id).approval.reason, 'x', 'the first decision is kept');
});

test('the live side of the file route reads the package and the private evals; a hub skill name is refused', async (t) => {
  const api = await startApp(t);
  writeFiles(join(LIVE_SKILLS_DIR, 'trace-frames'), { 'eval-contract.md': 'private contract\n' });
  const c = draft('trace-frames', { status: 'awaiting_review' });
  const file = (path) => api('GET', `/candidates/${c.id}/file?which=live&path=${encodeURIComponent(path)}`);
  assert.equal((await file('SKILL.md')).body.content, skillMd('trace-frames'));
  assert.equal((await file('eval-contract.md')).body.content, 'private contract\n');
  assert.equal((await file('../write-brief/SKILL.md')).status, 400);
  const starter = readdirSync(join(import.meta.dirname, '../templates/library/.ai-shared/skills'))[0];
  assert.equal((await api('POST', '/skills/create', { skillName: starter, purpose: 'x'.repeat(30) })).status, 409);
});
