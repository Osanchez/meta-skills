/**
 * merge.mjs — the only phase that can touch git or GitHub. worktree → commit → (push → PR),
 * Two separate steps, deliberately:
 *
 *   1. pushCandidateBranch() — commit the staged package to the candidate's own branch and push it.
 *      Called on EVERY authoring attempt, so a skill that keeps failing its gates leaves a visible
 *      history of iterations on that branch instead of vanishing.
 *   2. openPullRequest() — open the PR from that existing branch. A separate, human-triggered step
 *      at review time, once the gate results and canary have been looked at.
 *
 * There is no delivery MODE. The retired config.delivery.prMode had four values, and three of them
 * were wrong: "off" just meant don't approve, and "push" produced a branch on origin that no PR
 * ever pointed at. Every skill now takes the same route — branch, then PR.
 *
 * Never operates on the user's own checkout — always a throwaway `git worktree`, always
 * cleaned up (even on failure). Never writes a token into .git/config: a push uses a one-shot
 * authenticated URL argument, and github_tool.py (.ai-shared/integrations/) gets the token via a
 * scoped env var, not argv (so it never appears in a process listing).
 *
 * Stops at the "branched" state — it does NOT transition a candidate to "merged" itself. That
 * would claim knowledge this module doesn't have; only a later poll of the real PR/branch state
 * can say that. checkPullRequestState() below is that poll (read-only) — lib/canary.mjs is the
 * caller that acts on it (the CANARY / MONITOR stage).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, readdirSync, statSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { REPO_ROOT, WORKTREES_DIR, SKILLS_DIR, INTEGRATIONS_PYTHON, stagingSkillDir, INTEGRATIONS_DIR } from './paths.mjs';
import { getConfig } from './config.mjs';
import { transition, getCandidate, updateCandidate } from './candidates.mjs';
import { archiveMove, markDelivered } from './library-proposals.mjs';
import { DEFAULT_POLICY } from './skill-lifecycle.mjs';

export class DeliveryBlockedError extends Error {
  constructor(reason) {
    super(`delivery blocked: ${reason}`);
    this.name = 'DeliveryBlockedError';
    this.reason = reason;
  }
}

const GITHUB_TOOL = join(INTEGRATIONS_DIR, 'github_tool.py');

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: REPO_ROOT, ...opts }).trim();
}

function localBranchExists(branch) {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function remoteBranchExists(branch) {
  const out = execFileSync('git', ['ls-remote', '--heads', 'origin', branch], { encoding: 'utf8', cwd: REPO_ROOT }).trim();
  return out.length > 0;
}

/** SSH (git@github.com:org/repo.git) or HTTPS (https://github.com/org/repo.git) → {org, repo}. */
export function parseGithubOrgRepo(originUrl) {
  const sshMatch = originUrl.match(/git@github\.com:([^/]+)\/(.+?)(\.git)?$/);
  if (sshMatch) return { org: sshMatch[1], repo: sshMatch[2] };
  const httpsMatch = originUrl.match(/github\.com\/([^/]+)\/(.+?)(\.git)?$/);
  if (httpsMatch) return { org: httpsMatch[1], repo: httpsMatch[2] };
  throw new Error(`could not parse a GitHub org/repo from origin URL: ${originUrl}`);
}

/** The branch `origin/HEAD` points at, from `git ls-remote --symref origin HEAD` output; null if absent. */
export function parseDefaultBranch(lsRemoteOutput) {
  const m = String(lsRemoteOutput || '').match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m);
  return m ? m[1] : null;
}

/** `org/repo` and PR number from a PR URL (https://<host>/org/repo/pull/N); null if not one. */
export function parsePullRequestUrl(prUrl) {
  const m = String(prUrl || '').match(/\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  return m ? { repoSlug: `${m[1]}/${m[2]}`, number: m[3] } : null;
}

/** One-shot authenticated HTTPS push URL — never written to .git/config, used only as a single
 *  argv entry for this one `git push` invocation. */
export function buildAuthenticatedPushUrl(originUrl, token) {
  const { org, repo } = parseGithubOrgRepo(originUrl);
  return `https://x-access-token:${token}@github.com/${org}/${repo}.git`;
}

function staticFileList(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (d, prefix) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full, join(prefix, entry.name));
      else out.push(join(prefix, entry.name));
    }
  };
  walk(dir, '');
  return out;
}

function copyStagedIntoWorktree(stagedDir, worktreePath, skillName) {
  const destDir = join(worktreePath, '.ai-shared', 'skills', skillName);
  mkdirSync(destDir, { recursive: true });
  for (const relPath of staticFileList(stagedDir)) {
    const dest = join(destDir, relPath);
    mkdirSync(join(dest, '..'), { recursive: true });
    copyFileSync(join(stagedDir, relPath), dest);
  }
  // Relative to worktreePath, NOT REPO_ROOT — every `git` call after this runs with
  // { cwd: worktreePath }, so the pathspec it's given must resolve from there.
  return relative(worktreePath, destDir);
}

/**
 * Give a delivered skill its classification entry, taken from its own contract.
 *
 * Every skill must have one (bench/check-contracts.mjs), and the pipeline never wrote it, so every
 * approved draft would have reached its PR one hand-edit short of passing the eval-contract gate.
 * The contract's frontmatter already states `type` and `mutation`, so nothing is guessed. A draft
 * with no parseable contract gets NO entry — the gap stays visible rather than being filled with a
 * default. An existing entry is never overwritten. Returns the repo-relative path when it wrote.
 */
function ensureClassification(worktreePath, skillName) {
  const contractPath = join(worktreePath, '.ai-shared', 'skills', skillName, 'eval-contract.md');
  if (!existsSync(contractPath)) return null;
  const fm = (readFileSync(contractPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const type = fm.match(/^type:\s*([a-z]+)/m)?.[1];
  const mutation = fm.match(/^mutation:\s*(true|false)/m)?.[1];
  if (!type || !mutation) return null;
  const rel = join('.ai-shared', 'metaskills', 'skill-classification.json');
  const path = join(worktreePath, rel);
  const catalog = JSON.parse(readFileSync(path, 'utf8'));
  catalog.skills = catalog.skills || {};
  if (catalog.skills[skillName]) return null;
  catalog.skills[skillName] = { type, mutation: mutation === 'true', testable: true };
  catalog.skills = Object.fromEntries(Object.entries(catalog.skills).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  return rel;
}

/**
 * Preflight rails, in order. Throws DeliveryBlockedError naming the first failing rail —
 * callers should present that reason, not guess.
 */
/**
 * Checks that apply to pushing a branch. Note what is NOT here any more: an existing branch is fine
 * (that is the iteration history accumulating), and a passing gate is NOT required — the whole point
 * of pushing every attempt is to keep the failures too.
 */
export function preflight(candidate, config) {
  const stagedFiles = staticFileList(stagingSkillDir(candidate.id, candidate.skillName));
  if (stagedFiles.some((f) => f.split('/').pop() === '.env')) {
    throw new DeliveryBlockedError('the draft contains a file named .env, so it will not be committed');
  }
  return true;
}

/** `delivery.ticketPrefix` (e.g. "PROJ-00000") leads every commit and PR title, for repos whose
 *  hooks require a ticket key. Empty by default. */
function ticketPrefix(config) {
  const p = String(config?.delivery?.ticketPrefix ?? '').trim();
  return p ? `${p}: ` : '';
}

function commitMessage(candidate, config) {
  const verb = candidate.kind === 'new' ? 'add' : candidate.kind === 'bug_fixed' ? 'fix' : 'update';
  return `${ticketPrefix(config)}skills: ${verb} ${candidate.skillName} (meta-skills, rev ${candidate.rev})\n\n` +
    `${candidate.rationale || ''}\n\nCo-Authored-By: meta-skills pipeline <noreply@anthropic.com>`;
}

/**
 * Step 1: commit the current staged package onto the candidate's branch and push it.
 *
 * Idempotent across attempts: the first call creates the branch, later calls check it out and add
 * another commit, so `git log <branch>` reads as the authoring history. A push needs a GH_TOKEN; if
 * one is absent the commit still lands locally and `pushed: false` says why, rather than failing the
 * whole authoring attempt over a missing credential.
 */
export async function pushCandidateBranch(candidateId, opts = {}) {
  const config = opts.config ?? getConfig();
  const candidate = opts.candidate ?? getCandidate(candidateId);
  preflight(candidate, config);

  const worktreePath = join(WORKTREES_DIR, candidate.branchName.replace(/\//g, '_'));
  const stagedDir = stagingSkillDir(candidate.id, candidate.skillName);
  const branchExists = localBranchExists(candidate.branchName);

  try {
    // -b only on the first attempt; afterwards check the existing branch out so commits stack up.
    if (branchExists) git(['worktree', 'add', worktreePath, candidate.branchName]);
    else git(['worktree', 'add', '-b', candidate.branchName, worktreePath]);
    const skillRelPath = copyStagedIntoWorktree(stagedDir, worktreePath, candidate.skillName);
    const classificationRel = ensureClassification(worktreePath, candidate.skillName);

    execFileSync('git', ['add', skillRelPath, ...(classificationRel ? [classificationRel] : [])], { cwd: worktreePath });
    // A candidate branch holds EVERY authoring attempt, failed ones included — that is its purpose —
    // so the pre-commit eval-contract gate (which a failed draft cannot pass) is told to stand down
    // for this commit. Only that gate: gitleaks still scans it. The gate still applies to the PR
    // that lands the skill, through ai:validate.
    execFileSync('git', ['commit', '-m', commitMessage(candidate, config)], {
      cwd: worktreePath, env: { ...process.env, METASKILLS_DRAFT_COMMIT: '1' },
    });
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf8' }).trim();

    const delivery = {
      ...(candidate.delivery || {}),
      branchName: candidate.branchName,
      commitSha,
      pushed: false,
      prUrl: candidate.delivery?.prUrl ?? null,
    };

    if (config.delivery.ghToken) {
      const originUrl = git(['remote', 'get-url', 'origin']);
      const pushUrl = buildAuthenticatedPushUrl(originUrl, config.delivery.ghToken);
      execFileSync('git', ['push', pushUrl, `${candidate.branchName}:${candidate.branchName}`], { cwd: worktreePath });
      delivery.pushed = true;
    } else {
      delivery.pushSkippedReason = 'GH_TOKEN is not configured, so the commit stayed local';
    }

    // updateCandidate, NOT transition: pushing happens mid-authoring, so the candidate is still
    // 'authoring'/'gated' and the review lifecycle must not be perturbed by a delivery detail.
    // 'branched' as a status is gone with the old approve-then-deliver flow.
    return updateCandidate(candidateId, { delivery });
  } catch (err) {
    // Throw rather than fail the candidate: a push problem (no remote, rejected ref) must not
    // abort authoring. author.mjs catches this and records it as delivery.pushError.
    throw new DeliveryBlockedError(`branch push failed: ${err.message}`);
  } finally {
    if (existsSync(worktreePath)) {
      try { git(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
    }
  }
}

/**
 * Deliver an ACCEPTED archive or consolidate proposal like an approved skill: a branch in the
 * library with the moves committed, pushed when a GH_TOKEN exists, and a PR opened only when
 * `delivery.openPrOnApprove` is set (otherwise the PR waits for a person, same as a skill).
 *
 *   archive      chore/<skill>_archive_rev<N>       skill dir -> archive dir + ARCHIVED.json
 *   consolidate  chore/<target>_consolidate_rev<N>  the target revision (opts.candidate's staged
 *                package, when given) AND one archive move per absorbed skill
 *                (ARCHIVED.json.absorbed_into = target), so the library never holds both or neither.
 *
 * Nothing is deleted: the moves are restorable by reverting the PR. Works in a throwaway worktree.
 * `opts.repoRoot` points at another library checkout (tests use a temp git repo).
 * Marks the proposal delivered only when it was `accepted`.
 */
export async function pushProposalBranch(proposal, opts = {}) {
  const config = opts.config ?? getConfig();
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const runGit = (args, cwd = repoRoot) => execFileSync('git', args, { encoding: 'utf8', cwd }).trim();
  if (!['accepted', 'delivered'].includes(proposal?.status)) {
    throw new DeliveryBlockedError('the proposal has not been accepted');
  }
  const isConsolidate = proposal.kind === 'consolidate';
  const subject = isConsolidate ? proposal.target : proposal.skill;
  const moves = isConsolidate ? proposal.absorbs : [proposal.skill];
  if (!subject || !moves?.length) throw new DeliveryBlockedError('the proposal names no skill');
  const archiveDir = config.lifecycle?.archiveDir ?? DEFAULT_POLICY.archiveDir;

  const exists = (b) => { try { runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]); return true; } catch { return false; } };
  const word = isConsolidate ? 'consolidate' : 'archive';
  let rev = opts.rev ?? 1;
  while (!opts.rev && exists(`chore/${subject}_${word}_rev${rev}`)) rev += 1;
  const branchName = `chore/${subject}_${word}_rev${rev}`;
  const worktreePath = join(WORKTREES_DIR, branchName.replace(/\//g, '_'));

  try {
    try {
      runGit(['worktree', 'add', '-b', branchName, worktreePath]);
    } catch (err) {
      throw new DeliveryBlockedError(`could not create the branch ${branchName}: ${err.message}`);
    }
    if (isConsolidate && opts.candidate) {
      copyStagedIntoWorktree(stagingSkillDir(opts.candidate.id, opts.candidate.skillName), worktreePath, opts.candidate.skillName);
    }
    for (const skill of moves) {
      archiveMove(proposal, {
        libraryRoot: worktreePath, archiveDir, skill, absorbedInto: isConsolidate ? subject : null,
      });
    }
    runGit(['add', '-A'], worktreePath);
    const prefix = ticketPrefix(config);
    const message = isConsolidate
      ? `${prefix}skills: consolidate ${moves.join(', ')} into ${subject} (meta-skills proposal ${proposal.id})`
      : `${prefix}skills: archive ${subject} (meta-skills proposal ${proposal.id})`;
    execFileSync('git', ['commit', '-m', `${message}\n\n${proposal.reason || ''}\n\nCo-Authored-By: meta-skills pipeline <noreply@anthropic.com>`], {
      cwd: worktreePath, env: { ...process.env, METASKILLS_DRAFT_COMMIT: '1' },
    });
    const delivery = {
      branchName, rev, commitSha: runGit(['rev-parse', 'HEAD'], worktreePath), pushed: false, prUrl: null,
    };

    if (config.delivery?.ghToken) {
      const pushUrl = buildAuthenticatedPushUrl(runGit(['remote', 'get-url', 'origin']), config.delivery.ghToken);
      execFileSync('git', ['push', pushUrl, `${branchName}:${branchName}`], { cwd: worktreePath });
      delivery.pushed = true;
    } else {
      delivery.pushSkippedReason = 'GH_TOKEN is not configured, so the commit stayed local';
    }

    if (delivery.pushed && config.delivery?.openPrOnApprove) {
      const githubExec = opts.execGithub ?? defaultExecGithub;
      const { org, repo } = parseGithubOrgRepo(runGit(['remote', 'get-url', 'origin']));
      const baseBranch = opts.baseBranch ?? parseDefaultBranch(runGit(['ls-remote', '--symref', 'origin', 'HEAD']));
      if (!baseBranch) throw new DeliveryBlockedError('could not read the default branch of origin');
      const body = `Meta-skills proposal \`${proposal.id}\`: ${isConsolidate
        ? `fold ${moves.map((m) => `\`${m}\``).join(', ')} into \`${subject}\``
        : `archive \`${subject}\``}.`
        + `\n\n${proposal.reason || ''}\n\nThe skills move to \`${archiveDir}/\` and nothing is deleted. Revert this PR to restore them.`;
      const out = githubExec([
        '-R', `${org}/${repo}`, 'create', branchName, `--destination=${baseBranch}`,
        `--title=${prefix}${isConsolidate ? `consolidate into ${subject}` : `archive ${subject}`} (rev ${rev})`,
        `--description=${body}`, '--json',
      ], config.delivery.ghToken);
      delivery.prUrl = JSON.parse(out).html_url;
    }

    return proposal.status === 'accepted' ? markDelivered(proposal.id, delivery) : { ...proposal, delivery };
  } catch (err) {
    if (err instanceof DeliveryBlockedError) throw err;
    throw new DeliveryBlockedError(`proposal branch failed: ${err.message}`);
  } finally {
    if (existsSync(worktreePath)) {
      try { runGit(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
    }
  }
}

/** github_tool.py via the pinned venv. The token rides in the child's environment, never argv. */
function defaultExecGithub(args, ghToken) {
  return execFileSync(INTEGRATIONS_PYTHON, [GITHUB_TOOL, ...args], {
    encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, METASKILLS_GITHUB_TOKEN: ghToken },
  });
}

/**
 * Step 2: open the PR for a candidate whose branch is already pushed. Human-triggered at review
 * time, after the gate results and canary have actually been looked at — which is the point of
 * splitting it from the push.
 *
 * Refuses rather than guesses when the preconditions aren't met: an unpushed branch would produce a
 * PR with no commits, and a second call would open a duplicate.
 */
export async function openPullRequest(candidateId, opts = {}) {
  const config = opts.config ?? getConfig();
  const candidate = opts.candidate ?? getCandidate(candidateId);

  if (!candidate.delivery?.branchName) {
    throw new DeliveryBlockedError('no branch has been pushed for this candidate yet');
  }
  if (!candidate.delivery.pushed) {
    throw new DeliveryBlockedError(
      candidate.delivery.pushSkippedReason
      || 'the branch was never pushed to origin, so a PR would have no commits',
    );
  }
  if (candidate.delivery.prUrl) {
    throw new DeliveryBlockedError(`a PR already exists: ${candidate.delivery.prUrl}`);
  }
  if (!config.delivery.ghToken) {
    throw new DeliveryBlockedError('GH_TOKEN is not configured. Add it on the Settings tab.');
  }

  const githubExec = opts.execGithub ?? defaultExecGithub;
  const { org, repo } = parseGithubOrgRepo(git(['remote', 'get-url', 'origin']));
  // The repo's default branch, as the retired `gh pr create` chose it — github_tool.py would
  // otherwise default to `integration`.
  const baseBranch = opts.baseBranch ?? parseDefaultBranch(git(['ls-remote', '--symref', 'origin', 'HEAD']));
  if (!baseBranch) throw new DeliveryBlockedError('could not read the default branch of origin');
  // The PR body carries the post-merge step deliberately. The pipeline writes the skill to
  // .ai-shared/skills/ — the canonical source — and CANNOT install it: skills only reach
  // ~/.claude/skills via `npm run ai:sync && npm run ai:setup`, which has to happen after the merge,
  // on each machine. Without this reminder a merged skill silently never reaches any agent.
  const prBody = (opts.prBody ?? '')
    || `Meta-skills pipeline: ${candidate.kind} skill \`${candidate.skillName}\` (rev ${candidate.rev}).`
    + `\n\nGate result: ${candidate.gateResult?.overallPass ? 'pass' : 'FAIL'}`
    + `\nAuthoring attempts: ${candidate.attempts ?? 'unknown'}`
    + `\n\n${candidate.rationale || ''}`
    + '\n\n---\n\n**Canonical source only.** This adds '
    + `\`.ai-shared/skills/${candidate.skillName}/\` — nothing under \`.claude/\` is touched.`
    + (existsSync(join(REPO_ROOT, 'scripts', 'ai', 'cli.mjs'))
      ? '\n\nAfter merging, run `npm run ai:sync && npm run ai:setup` to project it into the provider'
        + ' directories and install it. Until then the skill exists in the repo but no agent can load it.'
      : '\n\nAfter merging, install it from the meta-skills hub (Skills, then Install) on each machine.'
        + ' Until then the skill exists in the repo but no agent can load it.');

  // `--flag=value` so a body or title that starts with `-` is never read as an option.
  const out = githubExec([
    '-R', `${org}/${repo}`, 'create', candidate.branchName, `--destination=${baseBranch}`,
    `--title=${ticketPrefix(config)}${candidate.skillName} (${candidate.kind}, rev ${candidate.rev})`,
    `--description=${prBody}`, '--json',
  ], config.delivery.ghToken);

  return updateCandidate(candidateId, {
    delivery: { ...candidate.delivery, prUrl: JSON.parse(out).html_url },
  });
}

/**
 * Read-only: ask GitHub what state a candidate's own PR is actually in. Returns null — not
 * evidence of anything — when there's nothing to ask (no PR opened yet) or no way to ask
 * (GH_TOKEN missing, github_tool.py unavailable, the call itself fails). Never throws; a caller
 * polling many candidates in a loop must not have one bad lookup abort the rest.
 *
 * Returns `{ state: 'OPEN'|'CLOSED'|'MERGED', mergedAt, mergeCommit: { oid } | null }`.
 */
export function checkPullRequestState(candidate, opts = {}) {
  const config = opts.config ?? getConfig();
  if (!candidate.delivery?.prUrl) return null;
  if (!config.delivery?.ghToken) return null;

  const pr = parsePullRequestUrl(candidate.delivery.prUrl);
  if (!pr) return null;

  const githubExec = opts.execGithub ?? defaultExecGithub;
  try {
    const raw = JSON.parse(githubExec(['-R', pr.repoSlug, 'get', pr.number, '--json'], config.delivery.ghToken));
    return {
      state: raw.merged ? 'MERGED' : String(raw.state || '').toUpperCase(),
      mergedAt: raw.merged_at ?? null,
      mergeCommit: raw.merged && raw.merge_commit_sha ? { oid: raw.merge_commit_sha } : null,
    };
  } catch {
    return null;
  }
}
