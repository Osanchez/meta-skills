/**
 * worktree.mjs — create a throwaway git worktree that is guaranteed skill-free.
 *
 * Why this exists: skills are projected into every repo's .claude/skills (and .cursor/.kiro), and
 * on web-app/go-services those copies are COMMITTED. A plain `git worktree add` therefore
 * checks them out, and the agent auto-loads them FROM THE PROJECT — which silently defeats the
 * "without skill" condition, because the harness only clears the GLOBAL ~/.claude/skills. Measured,
 * not assumed: a skill present only in a worktree's .claude/skills is reported as available even
 * with every file-reading tool disabled (a control asking about a skill that exists nowhere
 * correctly answers NO), and the same holds for --add-dir repos.
 *
 * The skill dirs are excluded via sparse-checkout rather than deleted after checkout, learned the
 * hard way:
 *   - deleting leaves the paths staged as deletions, polluting every trial's captured diff;
 *   - committing the deletion instead is rejected outright by web-app's commit hook (it requires
 *     a ticket key in the branch name and so fails on a detached worktree) — a SILENT failure that
 *     let `git reset --hard` between trials restore all the skills.
 * Sparse-checkout never materializes the paths at all, leaves a clean tree, and survives a reset.
 *
 * This is the canonical, reusable form of the worktree guard, so the
 * Node test runner and any other caller strip skills the same way and cannot drift apart.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, realpathSync, mkdirSync, symlinkSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { SKILL_IDE_DIRS } from '../../tooling/generate-skills.mjs';
import { PROJECT_SKILL_DIRS as INSTALL_PROJECT_DIRS } from '../../tooling/installs-lib.mjs';

import { INTEGRATIONS_DIR } from '../../lib/roots.mjs';

// The project-level skill directories that must never be present in a test worktree. Derived from
// the same constant that PROJECTS them, so adding an IDE target automatically excludes it here too.
// Per-repo installs (installs-lib.mjs) add folders the projection never wrote — .github/skills for
// Copilot, .agents/skills for Codex — and a skill committed there would reach the control arm too.
export const PROJECT_SKILL_DIRS = [...new Set([...SKILL_IDE_DIRS, ...INSTALL_PROJECT_DIRS])];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

/**
 * A detached, isolated checkout of `ref` from `repoPath` — a shared clone, despite the name, so
 * nothing a run does reaches the source repo's refs — with every project-level skill dir (and
 * `hide`) removed, hard-asserting none survived. Returns { path, base, cleanup } — `base` is the
 * ref's sha, `cleanup()` removes the checkout and its temp parent.
 *
 * Throws if the exclusion fails: a contaminated "without skill" baseline still produces a
 * plausible-looking number, which is the worst outcome this harness can have, so it must be loud.
 */
export function addSkillFreeWorktree(repoPath, ref = 'HEAD', { label = 'wt', hide = [], beforeIsolate = null } = {}) {
  if (!existsSync(join(repoPath, '.git'))) throw new Error(`not a git repo: ${repoPath}`);
  const base = git(repoPath, ['rev-parse', ref]);
  const parent = mkdtempSync(join(tmpdir(), 'skilltest-'));
  const path = join(parent, label);

  // A SHARED CLONE, not a linked worktree. A worktree shares the source repo's refs, so every
  // branch an agent (or a case's `setup:`) creates lands in the developer's real repository — found
  // when a ship-pr smoke run left `PROJ-123-fix` behind and the next trial collided with it. A
  // `--shared` clone borrows the objects read-only and keeps its own refs; deleting the directory
  // removes everything the run did.
  git(repoPath, ['clone', '--quiet', '--shared', '--no-checkout', repoPath, path]);
  // `origin` reads as the real remote, as it would in real use. Pushes to it are redirected to the
  // stand-in sink or blocked (eval-harness.mjs evalSafetyEnv / standInEnv).
  // Check first: asking for a missing remote makes git print "No such remote" into the run output.
  let hasOrigin = false;
  try { hasOrigin = git(repoPath, ['remote']).split(/\s+/).includes('origin'); } catch { /* no remotes */ }
  if (hasOrigin) {
    try { git(path, ['remote', 'set-url', 'origin', git(repoPath, ['remote', 'get-url', 'origin'])]); } catch { /* unreadable origin */ }
  }
  // The source repo's hooks still run (a linked worktree ran them too) — e.g. a commit-msg check.
  try {
    const hooks = git(repoPath, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
    git(path, ['config', 'core.hooksPath', hooks]);
  } catch { /* no hooks */ }
  git(path, ['checkout', '-q', '--detach', base]);
  // A product repo gets `.ai-shared/integrations` — and ONLY that — linked to the current clients, as
  // the documented setup's `.ai-shared` link would give it. Skills must stay out (the control arm
  // would read them) and so must `.ai-shared/personal` (credentials). Excluded in this clone's own
  // info/exclude, so it is never scored and never shows in `git status`. In stand-in mode those
  // clients answer without sending anything.
  if (!existsSync(join(path, '.ai-shared')) && existsSync(INTEGRATIONS_DIR)) {
    mkdirSync(join(path, '.ai-shared'), { recursive: true });
    symlinkSync(INTEGRATIONS_DIR, join(path, '.ai-shared', 'integrations'));
    const exclude = join(path, '.git', 'info', 'exclude');
    mkdirSync(join(path, '.git', 'info'), { recursive: true });
    writeFileSync(exclude, `${existsSync(exclude) ? readFileSync(exclude, 'utf8') : ''}\n/.ai-shared/\n`);
  }
  // A case's own git setup (branches, commits) runs on the CLEAN tree, before the isolation edits
  // below: run after them, a `git checkout` of another branch refuses over the stripped files.
  if (beforeIsolate) beforeIsolate(path);
  // The project skill dirs — and `hide`, the skill under test's own SOURCE folder in dev-tools
  // (`.ai-shared/skills/<name>`, which a ship-pr control run was measured loading straight from the
  // repo) — are deleted from the checkout, and their files marked skip-worktree so the deletion is
  // not an uncommitted change in the agent's `git status`. This used to be a sparse checkout, which
  // removed them just as well; but sparse mode clears skip-worktree on any file present on disk, so
  // the harness's other edits (the stripped skill lists) then showed as "uncommitted changes in
  // generated files" and ship-pr refused to ship a dirty tree.
  for (const dir of [...PROJECT_SKILL_DIRS, ...hide.map((h) => String(h).replace(/^\/+|\/+$/g, ''))]) {
    const files = git(path, ['ls-files', '-z', '--', dir]).split('\0').filter(Boolean);
    for (let i = 0; i < files.length; i += 200) git(path, ['update-index', '--skip-worktree', '--', ...files.slice(i, i + 200)]);
    rmSync(join(path, dir), { recursive: true, force: true });
  }
  stripSkillsBlock(path);
  assertSkillFree(path);

  // Nothing is registered in the source repo, so removing the directory is the whole cleanup.
  const cleanup = () => {
    try { rmSync(parent, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  return { path, base, cleanup };
}

/**
 * The bootstrap files that carry a rendered `<available_skills>` block. Stripping the skill DIRS is
 * not enough on its own: each `<skill>` entry embeds the skill's full DESCRIPTION, and a description
 * is not a label — one skill's names its target directories, the `report_owner` role and the
 * `view_<name>_v<N>` convention, i.e. exactly the "unavailable facts" a skill exists to supply.
 * Left in place, the noskill arm is handed them in prose and measurable lift is compressed toward
 * zero, which reads as "the skill does not help".
 *
 * Only tracked files reach a worktree. Measured across the target repos: `CLAUDE.md` used to be
 * tracked WITH the block everywhere (it no longer carries one — see SURFACES in
 * scripts/ai/generate-bootstrap.mjs), while `AGENTS.md` is tracked in dev-tools and still does.
 * So this is a live hazard for any test targeting dev-tools itself.
 */
const BOOTSTRAP_DOCS = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md'];
/**
 * Steering DIRECTORIES each harness loads on its own, scanned whole. The root docs above were the
 * only ones stripped, and Kiro does not read them for skills — it reads `.kiro/steering/*.md`, and
 * `.kiro/steering/global.md` carries the full block. So Kiro's control arm saw every skill's
 * description while Claude's did not: a contamination of one harness only.
 */
const STEERING_DIRS = ['.kiro/steering', '.cursor/rules', '.claude/rules', '.github/instructions'];

/** Every bootstrap or steering file in a worktree that could carry a skills block, as repo-relative paths. */
export function bootstrapDocs(worktreePath) {
  const out = [...BOOTSTRAP_DOCS];
  for (const d of STEERING_DIRS) {
    const dir = join(worktreePath, d);
    if (!existsSync(dir)) continue;
    for (const n of readdirSync(dir)) if (/\.(md|mdc)$/.test(n)) out.push(`${d}/${n}`);
  }
  return out;
}
const SKILLS_BLOCK_RE = /<skills_system[^>]*>[\s\S]*?<\/skills_system>|<available_skills>[\s\S]*?<\/available_skills>/g;

/**
 * Remove the `<available_skills>` block from a worktree's bootstrap files, leaving the rest of each
 * file intact. Surgical rather than deleting the file: CLAUDE.md/AGENTS.md also carry legitimate
 * repo guidance (build commands, SaaS URL rules, DB safety) that an agent WOULD have in production,
 * so dropping it wholesale would bias the task in a different direction instead of removing a bias.
 * Throwaway worktrees only — never the committed file.
 */
export function stripSkillsBlock(worktreePath) {
  const stripped = [];
  for (const rel of bootstrapDocs(worktreePath)) {
    const file = join(worktreePath, rel);
    if (!existsSync(file)) continue;
    const before = readFileSync(file, 'utf8');
    const after = before.replace(SKILLS_BLOCK_RE, '');
    if (after === before) continue;
    writeFileSync(file, after);
    // Hidden from `git status`, so the agent does not see the harness's edit as uncommitted work —
    // ship-pr checks for a clean tree and reacted to it. The scorer still compares these files by
    // CONTENT against the pre-agent snapshot (score.mjs collectTree), so an agent's own edit to one
    // is still seen.
    // Mark the file the write actually LANDED on: in dev-tools CLAUDE.md is a symlink to
    // AGENTS.md, so stripping "CLAUDE.md" changes AGENTS.md — and marking the symlink left the real
    // edit visible.
    const landed = relative(worktreePath, realpathSync(file));
    try { git(worktreePath, ['update-index', '--skip-worktree', landed]); } catch { /* untracked */ }
    // These are TRACKED files, so the edit shows up in `git diff HEAD` — the very text the scorer
    // matches its patterns against. The runners snapshot the tree after this (snapshotTree) and
    // score only what changed since. This used to mark the path assume-unchanged, which also hid
    // an AGENT's edit to the same file and did not hold: a live run still scored AGENTS.md as
    // touched in every trial of a dev-tools probe.
    stripped.push(rel);
  }
  return stripped;
}

/** Throw if any project-level skill dir, or any skill DESCRIPTION, is present in `worktreePath`.
 *  Cheap; call it after every checkout or reset, because a reset can resurrect tracked files an
 *  exclusion missed — and can restore a stripped block along with them. */
export function assertSkillFree(worktreePath) {
  for (const d of PROJECT_SKILL_DIRS) {
    if (existsSync(join(worktreePath, d))) {
      throw new Error(
        `${join(worktreePath, d)} exists after sparse-checkout — the noskill baseline would be `
        + `contaminated. Refusing to measure against it.`);
    }
  }
  for (const rel of bootstrapDocs(worktreePath)) {
    const file = join(worktreePath, rel);
    if (!existsSync(file)) continue;
    SKILLS_BLOCK_RE.lastIndex = 0; // /g keeps state between calls — reset or every other test lies
    if (SKILLS_BLOCK_RE.test(readFileSync(file, 'utf8'))) {
      throw new Error(
        `${join(worktreePath, rel)} still carries an <available_skills> block — every skill's full `
        + 'description would be handed to the control arm. Refusing to measure against it.');
    }
  }
}
