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
 * A DOMAIN library (roots.mjs) is a public repo that holds only skills, so its branches are built
 * differently (see "Delivery into a domain library" below): from the last fetched state of origin, with
 * only the skill's folder and its README row, and with nothing in the message or PR that came from the
 * sessions the skill was drafted from.
 *
 * Stops at the "branched" state — it does NOT transition a candidate to "merged" itself. That
 * would claim knowledge this module doesn't have; only a later poll of the real PR/branch state
 * can say that. checkPullRequestState() below is that poll (read-only) — lib/canary.mjs is the
 * caller that acts on it (the CANARY / MONITOR stage).
 */

import { execFileSync } from 'node:child_process';
import { runGit as execGit } from './git-run.mjs';
import { existsSync, rmSync, mkdirSync, readdirSync, statSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { REPO_ROOT, WORKTREES_DIR, SKILLS_DIR, INTEGRATIONS_PYTHON, stagingSkillDir, INTEGRATIONS_DIR, SKILL_CLASSIFICATION_PATH } from './paths.mjs';
import { LIBRARY_LAYOUT, SUPPORT_ROOT, domainSkills } from './roots.mjs';
import { skillDir, evalDir, assertNoClash } from './skill-locator.mjs';
import { ensureSupport, saveEvals } from './library-support.mjs';
import { saveLastDomain } from './library-root.mjs';
import { getConfig } from './config.mjs';
import { transition, getCandidate, updateCandidate } from './candidates.mjs';
import { archiveCopy, archiveMove, finishArchive, listProposals, markDelivered, noteCommit, proposalKey, updateDelivery } from './library-proposals.mjs';
import {
  CHANGED_ARCHIVE, CHANGED_DRAFT, addCatalogRow, catalogRowErrors, catalogRows, checkLibraryRules, crossesSymlink,
  defaultCatalogRow, fileHashes, isMadeFrom, libraryBase, localLinks, notOnOrigin,
  otherLibraryError, packageFiles, packageHash, placementOf, removeCatalogRow, stagedDescription,
} from './library-rules.mjs';
import { DEFAULT_POLICY } from './skill-lifecycle.mjs';
import { isExcludedFromPackage } from '../tooling/skill-package.mjs';
import { recordAudit } from './audit.mjs';

export class DeliveryBlockedError extends Error {
  constructor(reason) {
    super(`delivery blocked: ${reason}`);
    this.name = 'DeliveryBlockedError';
    this.reason = reason;
  }
}

const GITHUB_TOOL = join(INTEGRATIONS_DIR, 'github_tool.py');

function git(args, opts = {}) {
  return (execGit(args, { cwd: REPO_ROOT, ...opts }) ?? '').trim();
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
  const out = git(['ls-remote', '--heads', 'origin', branch]);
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

/** An error's text without the token, which is part of the push URL git repeats when a push fails. */
function errorText(err, token) {
  const text = String(err?.message ?? err);
  return token ? text.replaceAll(token, '[token]') : text;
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
  const rel = join('.ai-shared', 'metaskills', 'skill-classification.json');
  const contractPath = join(worktreePath, '.ai-shared', 'skills', skillName, 'eval-contract.md');
  return classify(contractPath, join(worktreePath, rel), skillName) ? rel : null;
}

/** Add the entry to the catalog at `path`. True when it wrote. */
function classify(contractPath, path, skillName) {
  if (!existsSync(contractPath)) return false;
  const fm = (readFileSync(contractPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const type = fm.match(/^type:\s*([a-z]+)/m)?.[1];
  const mutation = fm.match(/^mutation:\s*(true|false)/m)?.[1];
  if (!type || !mutation) return false;
  const catalog = JSON.parse(readFileSync(path, 'utf8'));
  catalog.skills = catalog.skills || {};
  if (catalog.skills[skillName]) return false;
  catalog.skills[skillName] = { type, mutation: mutation === 'true', testable: true };
  catalog.skills = Object.fromEntries(Object.entries(catalog.skills).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  return true;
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
  if (LIBRARY_LAYOUT === 'domain') return deliverToDomain(candidate, config);

  const worktreePath = join(WORKTREES_DIR, candidate.branchName.replace(/\//g, '_'));
  const stagedDir = stagingSkillDir(candidate.id, candidate.skillName);
  const branchExists = localBranchExists(candidate.branchName);

  try {
    // -b only on the first attempt; afterwards check the existing branch out so commits stack up.
    if (branchExists) git(['worktree', 'add', worktreePath, candidate.branchName]);
    else git(['worktree', 'add', '-b', candidate.branchName, worktreePath]);
    const skillRelPath = copyStagedIntoWorktree(stagedDir, worktreePath, candidate.skillName);
    const classificationRel = ensureClassification(worktreePath, candidate.skillName);

    execGit(['add', skillRelPath, ...(classificationRel ? [classificationRel] : [])], { cwd: worktreePath });
    // A candidate branch holds EVERY authoring attempt, failed ones included — that is its purpose —
    // so the pre-commit eval-contract gate (which a failed draft cannot pass) is told to stand down
    // for this commit. Only that gate: gitleaks still scans it. The gate still applies to the PR
    // that lands the skill, through ai:validate.
    execGit(['commit', '-m', commitMessage(candidate, config)], {
      cwd: worktreePath, env: { METASKILLS_DRAFT_COMMIT: '1' },
    });
    const commitSha = execGit(['rev-parse', 'HEAD'], { cwd: worktreePath }).trim();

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
      execGit(['push', pushUrl, `${candidate.branchName}:${candidate.branchName}`], { cwd: worktreePath, stdio: ['ignore', 'pipe', 'pipe'] });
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
    throw new DeliveryBlockedError(`branch push failed: ${errorText(err, config.delivery.ghToken)}`);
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
  const runGit = (args, cwd = repoRoot) => execGit(args, { cwd }).trim();
  if (!['accepted', 'delivered'].includes(proposal?.status)) {
    throw new DeliveryBlockedError('the proposal has not been accepted');
  }
  if (LIBRARY_LAYOUT === 'domain' && repoRoot === REPO_ROOT) return archiveFromDomain(proposal, config, opts);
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
    execGit(['commit', '-m', `${message}\n\n${proposal.reason || ''}\n\nCo-Authored-By: meta-skills pipeline <noreply@anthropic.com>`], {
      cwd: worktreePath, env: { METASKILLS_DRAFT_COMMIT: '1' },
    });
    const delivery = {
      branchName, rev, commitSha: runGit(['rev-parse', 'HEAD'], worktreePath), pushed: false, prUrl: null,
    };

    if (config.delivery?.ghToken) {
      const pushUrl = buildAuthenticatedPushUrl(runGit(['remote', 'get-url', 'origin']), config.delivery.ghToken);
      execGit(['push', pushUrl, `${branchName}:${branchName}`], { cwd: worktreePath, stdio: ['ignore', 'pipe', 'pipe'] });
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
    throw new DeliveryBlockedError(`proposal branch failed: ${errorText(err, config.delivery?.ghToken)}`);
  } finally {
    if (existsSync(worktreePath)) {
      try { runGit(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
    }
  }
}

// ── Delivery into a domain library ─────────────────────────────────────────────────────────────
//
// Everything here is synchronous on purpose: a second approve request can not start a second delivery
// of the same draft while the first one is running.

const refuse = (reason) => { throw new DeliveryBlockedError(reason); };

const branchTip = (branchName) => { try { return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]); } catch { return null; } };
const isAncestor = (sha, of) => { try { git(['merge-base', '--is-ancestor', sha, of], { stdio: 'ignore' }); return true; } catch { return false; } };

/**
 * Does the tip of a local branch look like the hub's commit for this decision? commitDomain gives it the
 * time of the decision and ends its message with the trailer; amending, rebasing or adding to it gives
 * another time. Enough to rebuild a local branch, which keeps the old commit in the reflog. What may be
 * replaced on origin is decided by `builtCommits`, the exact commits noted before each push.
 */
function isHubCommit(sha, decided) {
  let shown;
  try { shown = git(['show', '-s', '--format=%ct%n%B', sha], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return false; }
  return decided.some((at) => shown.startsWith(`${gitTime(at)}\n`)) && shown.trimEnd().endsWith(DOMAIN_TRAILER);
}

/** Run `build(worktree)` on a fresh branch at the base commit; it returns the commit. The worktree never stays. */
function onDomainBranch(branchName, decided, build) {
  const { sha: base, error } = libraryBase();
  if (error) refuse(error);
  // The branch is rebuilt from the base, which would drop a commit a person added to it here.
  const old = branchTip(branchName);
  if (old && !isAncestor(old, base) && !isHubCommit(old, decided)) refuse(`the branch ${branchName} has a commit the hub did not make. Rename or delete that branch first`);
  const worktreePath = join(WORKTREES_DIR, branchName.replace(/\//g, '_'));
  const remove = () => {
    if (!existsSync(worktreePath)) return;
    try { git(['worktree', 'remove', '--force', worktreePath]); } catch { rmSync(worktreePath, { recursive: true, force: true }); }
  };
  let commitSha = null;
  remove(); // left by a run that was killed
  git(['worktree', 'prune'], { stdio: 'ignore' }); // and the record of one whose folder is gone
  try {
    git(['worktree', 'add', '-B', branchName, worktreePath, base], { stdio: ['ignore', 'pipe', 'pipe'] });
    commitSha = build(worktreePath);
    return commitSha;
  } finally {
    remove();
    if (!commitSha && !old) { try { git(['branch', '-D', branchName], { stdio: 'ignore' }); } catch { /* never created */ } }
  }
}

/**
 * Copy the package over the skill's folder. Files the draft does not have stay, because staging can not
 * hold all of them (LICENSE, agents/openai.yaml). Writing into an existing file keeps its mode, so a
 * revised script stays executable.
 */
function copyPackage(stagedDir, worktreePath, relDir) {
  for (const { rel, abs, symlink } of packageFiles(stagedDir)) {
    const dest = join(worktreePath, relDir, rel);
    if (symlink) refuse(`${rel} is a symlink`);
    if (crossesSymlink(worktreePath, dest)) refuse(`${relDir}/${rel} goes through a symlink in the library`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(abs));
  }
}

const readmeOf = (worktreePath) => {
  const path = join(worktreePath, 'README.md');
  return existsSync(path) && !crossesSymlink(worktreePath, path) ? readFileSync(path, 'utf8') : '';
};

function addReadmeRow(worktreePath, candidate, placement) {
  const readme = readmeOf(worktreePath);
  const skill = { name: candidate.skillName, domain: placement.domain };
  if (catalogRows(readme).some((r) => r.name === skill.name && r.domain === skill.domain)) return;
  const row = (placement.catalogRowEdited ? placement.catalogRow : null)
    ?? defaultCatalogRow(readme, { ...skill, description: stagedDescription(candidate) });
  if (row === null) return;
  const errors = catalogRowErrors(row, readme, skill);
  if (errors.length) refuse(errors.join('; '));
  writeFileSync(join(worktreePath, 'README.md'), addCatalogRow(readme, row, skill.domain));
}

/** A refusal that no retry can fix. deliverToDomain sends the draft back to review. */
class BackToReviewError extends DeliveryBlockedError {}

function assertSameAsBase(name, baseDir, madeFrom, message = CHANGED_DRAFT) {
  if (!isMadeFrom(packageHash(baseDir), name, madeFrom)) throw new BackToReviewError(message);
}

/** `file:line` of every line in the library's .md files that still names one of the removed folders. */
function mentionsOf(worktreePath, removed) {
  const names = removed.map((rel) => new RegExp(`(?<![A-Za-z0-9_-])${rel.replace(/[.\\]/g, '\\$&')}(?![A-Za-z0-9_-])`));
  const inRemoved = (path) => removed.some((rel) => path === rel || path.startsWith(`${rel}/`));
  const out = [];
  const files = git(['ls-files', '-z', '--', '*.md'], { cwd: worktreePath }).split('\0').filter(Boolean);
  for (const file of files) {
    if (inRemoved(file) || !existsSync(join(worktreePath, file))) continue;
    readFileSync(join(worktreePath, file), 'utf8').split('\n').forEach((line, i) => {
      const linked = localLinks(line).some(({ path }) => inRemoved(join(dirname(file), path)));
      if (linked || names.some((re) => re.test(line))) out.push(`${file}:${i + 1}`);
    });
  }
  return out;
}

/**
 * Take skills out of the worktree: drop their README rows, then `git rm`. Returns them as
 * [{ name, domain, dir, rel }], for archiveSkills once the commit is there.
 */
function removeSkills(worktreePath, names, { madeFrom, changedMessage } = {}) {
  const present = domainSkills(worktreePath);
  const gone = names.map((name) => {
    const found = present.filter((s) => s.name === name);
    if (!found.length) refuse(`"${name}" is not on origin yet. Push it first`);
    if (found.length > 1) refuse(`"${name}" is in more than one domain: ${found.map((s) => s.domain).join(' and ')}`);
    assertSameAsBase(name, found[0].dir, madeFrom, changedMessage);
    return { ...found[0], rel: `${found[0].domain}/skills/${name}` };
  });
  if (present.length <= gone.length) refuse('this is the last skill in the library, and a library needs at least one');

  const before = readmeOf(worktreePath);
  const after = gone.reduce((text, skill) => removeCatalogRow(text, skill), before);
  if (after !== before) writeFileSync(join(worktreePath, 'README.md'), after);
  const mentions = mentionsOf(worktreePath, gone.map((s) => s.rel));
  if (mentions.length) refuse(`other pages still name ${gone.map((s) => s.rel).join(', ')}: ${mentions.join(', ')}. Change those lines first`);

  git(['rm', '-r', '-q', '--', ...gone.map((s) => s.rel)], { cwd: worktreePath });
  return gone;
}

/** Keep a full private copy of each skill the commit removed, taken from the commit before it. Returns the folders. */
function archiveSkills(worktreePath, removed, { proposalId, reason, absorbedInto = null, archiveDir }) {
  if (!removed.length) return [];
  git(['checkout', '-q', 'HEAD^', '--', ...removed.map((s) => s.rel)], { cwd: worktreePath });
  return removed.map(({ name, domain, dir }) => archiveCopy({
    proposalId, reason, supportRoot: SUPPORT_ROOT, archiveDir, skill: name, domain, packageDir: dir, evalsDir: evalDir(name), absorbedInto,
  }).to);
}

/**
 * Commit what is in the index, which must be exactly these folders and the README. `at` is when a person
 * decided, not now: the same decision on the same base then always gives the same commit, so delivering
 * again after a push whose answer was lost finds its own commit on origin.
 */
function commitDomain(worktreePath, message, folders, at) {
  if (existsSync(join(worktreePath, 'README.md'))) git(['add', '--', 'README.md'], { cwd: worktreePath });
  const changed = git(['diff', '--cached', '--name-only', '--no-renames', '-z'], { cwd: worktreePath }).split('\0').filter(Boolean);
  if (!changed.length) refuse('the draft is the same as what is already in the library, so there is nothing to commit');
  const extra = changed.filter((f) => f !== 'README.md' && !folders.some((d) => f.startsWith(`${d}/`)));
  if (extra.length) refuse(`the commit would also change ${extra.join(', ')}`);
  const isSet = (key) => { try { return git(['config', key], { cwd: worktreePath }) !== ''; } catch { return false; } };
  // Both or neither: without a name git would use the full name of this machine's account.
  const identity = isSet('user.email') && isSet('user.name') ? [] : ['-c', 'user.name=meta-skills', '-c', 'user.email=meta-skills@localhost'];
  const date = `${gitTime(at)} +0000`;
  git([...identity, 'commit', '-q', '-m', message], {
    cwd: worktreePath, stdio: ['ignore', 'pipe', 'pipe'],
    env: { METASKILLS_DRAFT_COMMIT: '1', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return git(['rev-parse', 'HEAD'], { cwd: worktreePath });
}

/** Every time a candidate or proposal got `status`, oldest first. The last one is the decision in force. */
const decisions = (record, status) => record.history.filter((h) => h.status === status).map((h) => h.at);
const gitTime = (at) => Math.floor(Date.parse(at) / 1000);

const DOMAIN_TRAILER = 'Co-Authored-By: meta-skills pipeline <noreply@anthropic.com>';

/**
 * Push when there is a token and an origin. A push that fails is asked about: origin may have taken the
 * commit and only the answer was lost. Or it has the hub's own earlier commit for this decision, from a
 * run that was killed before it recorded the push, when the base was another one: only a commit in
 * `built` is replaced, and only while it is still the tip. Anyone else's stays. An error never carries
 * the token.
 */
function pushDomain(branchName, commitSha, config, built = []) {
  const token = config.delivery?.ghToken;
  if (!token) return { pushed: false, pushSkippedReason: 'GH_TOKEN is not configured, so the commit stayed local' };
  if (!git(['remote']).split('\n').includes('origin')) return { pushed: false, pushSkippedReason: 'the library has no origin, so the commit stayed local' };
  const quiet = { stdio: ['ignore', 'pipe', 'pipe'] };
  let url = null;
  try {
    url = buildAuthenticatedPushUrl(git(['remote', 'get-url', 'origin']), token);
    git(['push', url, `${branchName}:${branchName}`], quiet);
  } catch (err) {
    const ref = `refs/heads/${branchName}`;
    let onOrigin = null;
    try { onOrigin = url && git(['ls-remote', url, ref], quiet).split('\t')[0]; } catch { /* the push error says more */ }
    if (onOrigin === commitSha) return { pushed: true };
    if (!onOrigin || !built.includes(onOrigin)) throw new Error(errorText(err, token));
    try { git(['push', `--force-with-lease=${ref}:${onOrigin}`, url, `${branchName}:${branchName}`], quiet); } catch (again) { throw new Error(errorText(again, token)); }
  }
  return { pushed: true };
}

const asBlocked = (what, err) => (err instanceof DeliveryBlockedError ? err : new DeliveryBlockedError(`${what}: ${err.message}`));

/**
 * Step 1 for a domain library: one commit with the package in `<domain>/skills/<name>/` and, for a new
 * skill, its README row. The contract, the tests and the classification entry go to the private support
 * folder. A consolidated draft also removes the skills it replaces, in the same commit.
 *
 * Nothing is recorded until the push went through, so a failed delivery can be run again from the
 * start: the branch is rebuilt from the base every time. What is published is what was approved, file
 * by file; if a file is different now, a person has to look at it again.
 */
function deliverToDomain(given, config) {
  const candidate = { ...given, ...(getCandidate(given.id) ?? {}) };
  const name = candidate.skillName;
  if (candidate.status !== 'approved') refuse('this draft has not been approved');
  if (candidate.delivery?.pushed) refuse('this draft has already been pushed');
  const otherLibrary = otherLibraryError(candidate);
  if (otherLibrary) refuse(otherLibrary);
  const placement = placementOf(candidate);
  if (placement.errors.length) refuse(placement.errors.join(' '));

  const { domain, path: relDir } = placement;
  const stagedDir = stagingSkillDir(candidate.id, name);
  const absorbs = candidate.absorbs ?? [];
  const proposal = absorbs.length
    ? listProposals({ kind: 'consolidate', status: 'accepted' }).find((p) => proposalKey(p) === proposalKey({ kind: 'consolidate', target: name, absorbs })) ?? null
    : null;
  const decided = decisions(candidate, 'approved');
  let archives = [];
  try {
    if (JSON.stringify(candidate.approvedFiles ?? null) !== JSON.stringify(fileHashes(stagedDir))) {
      throw new BackToReviewError('The files are not the ones that were approved. Read the draft again before approving it.');
    }
    ensureSupport();
    const commitSha = onDomainBranch(candidate.branchName, decided, (worktreePath) => {
      const onBase = existsSync(join(worktreePath, relDir, 'SKILL.md'));
      if (!placement.isNew && !onBase) refuse(notOnOrigin(name));
      if (placement.isNew && onBase) refuse(`"${name}" is already on origin. Pull the library, then review this draft against it`);
      if (!placement.isNew) assertSameAsBase(name, join(worktreePath, relDir), candidate.livePackages);
      copyPackage(stagedDir, worktreePath, relDir);
      if (placement.isNew) addReadmeRow(worktreePath, candidate, placement);
      git(['add', '--', relDir], { cwd: worktreePath });
      const removed = absorbs.length ? removeSkills(worktreePath, absorbs, { madeFrom: candidate.livePackages }) : [];
      const folders = removed.map((s) => s.rel);

      const { errors } = checkLibraryRules({ dir: join(worktreePath, relDir), name, domain, repoRoot: worktreePath });
      if (errors.length) refuse(`the library's rules refuse this draft: ${errors.join('; ')}`);
      const tracked = new Set(git(['ls-files', '-z', '--', relDir], { cwd: worktreePath }).split('\0'));
      const ignored = packageFiles(stagedDir).filter((f) => !tracked.has(`${relDir}/${f.rel}`)).map((f) => f.rel);
      if (ignored.length) refuse(`the library's .gitignore leaves out ${ignored.join(', ')}`);

      const verb = placement.isNew ? 'add' : candidate.kind === 'bug_fixed' ? 'fix' : 'update';
      const message = `${ticketPrefix(config)}skills: ${verb} ${name}\n\n`
        + `Gates passed (${candidate.kind}, rev ${candidate.rev}).${folders.length ? ` Replaces ${folders.join(', ')}.` : ''}\n\n${DOMAIN_TRAILER}`;
      const sha = commitDomain(worktreePath, message, [relDir, ...folders], decided.at(-1));
      archives = archiveSkills(worktreePath, removed, {
        proposalId: proposal?.id ?? candidate.id, reason: proposal?.reason ?? null, absorbedInto: name, archiveDir: archiveDirOf(config),
      });
      return sha;
    });

    if (evalsOf(stagedDir) !== evalsOf(evalDir(name))) saveEvals(name, stagedDir); // a repeat has nothing new to keep
    classify(join(stagedDir, 'eval-contract.md'), SKILL_CLASSIFICATION_PATH, name);
    if (placement.selectable) saveLastDomain(domain);

    updateCandidate(candidate.id, { builtCommits: [...(candidate.builtCommits ?? []), commitSha] }); // before the push, which may be the last thing this run does
    const delivery = {
      ...(candidate.delivery || {}), branchName: candidate.branchName, commitSha, prUrl: candidate.delivery?.prUrl ?? null,
      ...pushDomain(candidate.branchName, commitSha, config, candidate.builtCommits),
    };
    const updated = updateCandidate(candidate.id, { delivery });
    archives.forEach(finishArchive);
    if (proposal) markDelivered(proposal.id, delivery);
    return updated;
  } catch (err) {
    if (err instanceof BackToReviewError) {
      // The decision goes back to a person, who can approve again or reject the draft.
      transition(candidate.id, 'awaiting_review', { approval: null, approvedFiles: null, returnedToReview: { reason: err.reason, at: new Date().toISOString() } });
      recordAudit('candidate-returned-to-review', { candidateId: candidate.id, skillName: name, reason: err.reason });
    }
    throw asBlocked('delivery failed', err);
  }
}

/** The contract and tests in a folder, as one text to compare. */
const evalsOf = (dir) => JSON.stringify(Object.entries(fileHashes(dir, { all: true })).filter(([rel]) => isExcludedFromPackage(rel)));

const archiveDirOf = (config) => config.lifecycle?.archiveDir ?? DEFAULT_POLICY.archiveDir;

/** An accepted archive proposal for a domain library: a branch that removes the skill's folder and README row. */
function archiveFromDomain(proposal, config, opts) {
  if (proposal.kind !== 'archive') refuse('approve the consolidated draft in Review; delivering it also removes the skills it replaces');
  const name = proposal.skill;
  if (!name) refuse('the proposal names no skill');
  let rev = opts.rev ?? 1;
  const decided = decisions(proposal, 'accepted');
  // A branch of this same decision that was never recorded is taken up again, not left behind.
  const isTaken = (tip) => tip && !(proposal.status === 'accepted' && isHubCommit(tip, decided));
  while (!opts.rev && isTaken(branchTip(`chore/${name}_archive_rev${rev}`))) rev += 1;
  const branchName = `chore/${name}_archive_rev${rev}`;
  try {
    assertNoClash(name);
    if (!skillDir(name)) refuse(`"${name}" is not in the library`);
    ensureSupport();
    let folder = null;
    let archives = [];
    const commitSha = onDomainBranch(branchName, decided, (worktreePath) => {
      const removed = removeSkills(worktreePath, [name], { changedMessage: CHANGED_ARCHIVE });
      folder = removed[0].rel;
      const sha = commitDomain(worktreePath, `${ticketPrefix(config)}skills: archive ${name}\n\n${DOMAIN_TRAILER}`, [folder], decided.at(-1));
      archives = archiveSkills(worktreePath, removed, { proposalId: proposal.id, reason: proposal.reason ?? null, archiveDir: archiveDirOf(config) });
      return sha;
    });
    noteCommit(proposal.id, commitSha);
    const delivery = { branchName, rev, commitSha, prUrl: null, ...pushDomain(branchName, commitSha, config, proposal.builtCommits) };
    archives.forEach(finishArchive);
    // Recorded before the PR: the branch is on origin now, and accepting again would push a second one.
    const delivered = proposal.status === 'accepted' ? markDelivered(proposal.id, delivery) : { ...proposal, delivery };
    if (!delivery.pushed || !config.delivery?.openPrOnApprove) return delivered;
    let pr;
    try {
      pr = { prUrl: createPullRequest({
        branchName, title: `${ticketPrefix(config)}archive ${name} (rev ${rev})`,
        body: `Removes the skill \`${name}\` (\`${folder}/\`). Revert this PR to restore it.`, config, opts,
      }) };
    } catch (err) {
      pr = { prError: errorText(err, config.delivery.ghToken) };
    }
    return updateDelivery(proposal.id, pr);
  } catch (err) {
    throw asBlocked('archive failed', err);
  }
}

function createPullRequest({ branchName, title, body, config, opts }) {
  const { org, repo } = parseGithubOrgRepo(git(['remote', 'get-url', 'origin']));
  const baseBranch = opts.baseBranch ?? parseDefaultBranch(git(['ls-remote', '--symref', 'origin', 'HEAD']));
  if (!baseBranch) refuse('could not read the default branch of origin');
  const out = (opts.execGithub ?? defaultExecGithub)([
    '-R', `${org}/${repo}`, 'create', branchName, `--destination=${baseBranch}`, `--title=${title}`, `--description=${body}`, '--json',
  ], config.delivery.ghToken);
  return JSON.parse(out).html_url;
}

function domainPrBody(candidate) {
  const path = placementOf(candidate)?.path;
  return `Meta-skills: ${candidate.kind} skill \`${candidate.skillName}\`${path ? ` in \`${path}/\`` : ''}.\n\nGates passed.`
    + (candidate.absorbs?.length ? `\n\nReplaces ${candidate.absorbs.map((s) => `\`${s}\``).join(', ')}.` : '')
    + '\n\nAfter merging, pull the library on each machine and install the skill from the meta-skills hub.';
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
  const otherLibrary = otherLibraryError(candidate);
  if (otherLibrary) throw new DeliveryBlockedError(otherLibrary);
  if (LIBRARY_LAYOUT === 'domain') {
    const prUrl = createPullRequest({
      branchName: candidate.branchName, title: `${ticketPrefix(config)}${candidate.skillName} (${candidate.kind}, rev ${candidate.rev})`,
      body: domainPrBody(candidate), config, opts,
    });
    return updateCandidate(candidateId, { delivery: { ...candidate.delivery, prUrl } });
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
