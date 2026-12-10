/**
 * skill-ownership.mjs — who owns a skill, and who has contributed to it.
 *
 * The steering rule requires skills to be owned products with someone responsible when the
 * underlying APIs or docs change. Ownership is DERIVED from git rather than stored, because stored
 * metadata drifts the moment someone edits a file and forgets to update the header:
 *
 *   owner        = author of the FIRST commit that touched the skill directory
 *   contributors = every other author since, most recent first
 *
 * `--follow` keeps history across renames. Frontmatter (`owner:` / `contributors:`) overrides the
 * derived values when present, which is the only way to express a handover to someone who has not
 * yet edited the file.
 *
 * Known limits, reported rather than hidden: a squash-merge collapses history to the merger, and a
 * skill authored by the meta-skills pipeline attributes to whoever committed its branch.
 */

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './paths.mjs';

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }).trim();
  } catch {
    return '';
  }
}

function parseListField(frontmatter, key) {
  const m = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
  if (!m) return null;
  const raw = m[1].trim();
  if (raw.startsWith('[')) {
    return raw.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return [raw.replace(/^["']|["']$/g, '')].filter(Boolean);
}

/**
 * The change history of a skill — its git commits, newest first. This is the "revision list": the
 * Nth commit (from the end) is revision N, and the count is the current revision. Each entry
 * carries the short sha, ISO date, author, subject, and the lines added/removed to that skill's
 * files in that commit (so a UI can show the size of each change).
 */
export function skillHistory(relDir, { limit = 50 } = {}) {
  const raw = git(['log', '--follow', `--max-count=${limit}`, '--format=%h%x1f%aI%x1f%an%x1f%s', '--numstat', '--', relDir]);
  if (!raw) return [];
  const commits = [];
  let current = null;
  for (const line of raw.split('\n')) {
    if (line.includes('\x1f')) {
      const [sha, date, author, subject] = line.split('\x1f');
      current = { sha, date, author, subject, added: 0, removed: 0 };
      commits.push(current);
    } else if (current && /^\d+\t\d+\t/.test(line)) {
      const [add, del] = line.split('\t');
      current.added += Number(add) || 0;
      current.removed += Number(del) || 0;
    }
  }
  // Oldest commit is revision 1; number from the end.
  const total = commits.length;
  return commits.map((c, i) => ({ ...c, revision: total - i }));
}

/**
 * @param relDir repo-relative skill directory, e.g. `.ai-shared/skills/report-view`
 * @param content optional SKILL.md text, for the frontmatter override
 */
export function skillOwnership(relDir, content = '') {
  const fm = (content.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const declaredOwner = parseListField(fm, 'owner')?.[0] ?? null;
  const declaredContributors = parseListField(fm, 'contributors');

  // "<author>\x1f<iso date>" per commit, oldest last.
  const log = git(['log', '--follow', '--format=%an%x1f%aI', '--', relDir]);
  const commits = log ? log.split('\n').map((l) => {
    const [name, date] = l.split('\x1f');
    return { name, date };
  }).filter((c) => c.name) : [];

  const derivedOwner = commits.length ? commits[commits.length - 1].name : null;
  // A skill with no commits yet (only on disk) belongs to whoever has it on disk: the git user on
  // this machine. Same fallback the last-changed date uses (the file write time). It is reported as
  // 'local-git-user', not 'git', so a view never presents it as history.
  const localOwner = !derivedOwner && pendingChange(relDir).paths.length ? localGitUser() : null;
  const seen = new Set();
  const derivedContributors = [];
  for (const c of commits) {
    if (c.name === derivedOwner || seen.has(c.name)) continue;
    seen.add(c.name);
    derivedContributors.push(c.name);
  }

  const pending = pendingChange(relDir);
  const lastModifiedAt = commits.length ? commits[0].date : null;
  return {
    owner: declaredOwner ?? derivedOwner ?? localOwner,
    contributors: declaredContributors ?? derivedContributors,
    // Say where each value came from so a reader can tell a declared handover from a git guess.
    ownerSource: declaredOwner ? 'frontmatter' : (derivedOwner ? 'git' : (localOwner ? 'local-git-user' : 'unknown')),
    contributorsSource: declaredContributors ? 'frontmatter' : 'git',
    commitCount: commits.length,
    createdAt: commits.length ? commits[commits.length - 1].date : null,
    // The last COMMIT. Kept as its own field: revision counts and history are about commits.
    lastModifiedAt,
    // An uncommitted skill has no history at all; that is a real state, not an error.
    uncommitted: commits.length === 0,
    // Files on disk that git does not agree with (edited, staged or untracked), and when the newest
    // of them was written. The write time is the fallback date for a skill with no commit yet.
    pendingChanges: pending.paths.length,
    pendingChangeAt: pending.at,
    // When the skill last changed: the last commit, or for a skill git has never seen, when its
    // newest file was written on disk. Its source rides along for the tooltip.
    lastChangedAt: lastModifiedAt ?? pending.at,
    lastChangedSource: lastModifiedAt ? 'commit' : (pending.at ? 'working-tree' : null),
  };
}

/** `git config user.name` for this repo, or null. Read once per process: it does not change under us. */
let cachedUser;
function localGitUser() {
  if (cachedUser === undefined) cachedUser = git(['config', 'user.name']) || null;
  return cachedUser;
}

/**
 * The working-tree side of "last changed": which paths under `relDir` differ from git, and the
 * newest file write among them. A deleted file has no write time, so it counts as pending but adds
 * no date; a package whose only change is a deletion reports `at: null` rather than a guess.
 */
function pendingChange(relDir) {
  const paths = dirtyPaths(relDir);
  let newest = 0;
  for (const p of paths) {
    try { newest = Math.max(newest, statSync(join(REPO_ROOT, p)).mtimeMs); } catch { /* deleted */ }
  }
  return { paths, at: newest ? new Date(newest).toISOString() : null };
}

/**
 * Working-tree paths under `relDir` that git does NOT agree with — modified, staged, or untracked.
 *
 * The last COMMIT is not always the last CHANGE. A file edited on disk since its last commit has a
 * git answer that is stale by exactly the edit you are looking at, and reporting the old author as
 * "who last changed this" would be confidently wrong in the one case a reader most needs the truth.
 * Cheaper to ask than to be wrong: one status call for the whole package.
 *
 * `core.quotepath=false` because the default mangles any non-ASCII filename into octal escapes,
 * which then match nothing in the tree and silently drop the flag.
 */
function dirtyPaths(relDir) {
  const raw = git(['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all', '--', relDir]);
  if (!raw) return [];
  return raw.split('\n').map((line) => {
    const path = line.slice(3).trim();
    // A rename reports `old -> new`; the new path is the one that exists in the tree.
    const arrow = path.lastIndexOf(' -> ');
    return arrow === -1 ? path : path.slice(arrow + 4);
  }).filter(Boolean);
}

/**
 * Who last changed each file in a skill package — the whole tree from ONE `git log`.
 *
 * Keyed by the path RELATIVE TO THE SKILL DIRECTORY, so it lines up with what the package explorer
 * renders. Values are `{ sha, date, author, subject, uncommitted }`, and a file git has never seen
 * is simply ABSENT rather than present-with-nulls: "no history" and "history I could not read" must
 * not look the same to a caller.
 *
 * One call rather than one per file, because a package is a few dozen files and a `git log` each is
 * a few dozen process spawns on every page load. `--name-only` newest-first means the first time a
 * path appears IS its last change, so the walk is a single pass with a first-wins map.
 *
 * Two limits, stated rather than papered over:
 *   - NO `--follow`. It only accepts one pathspec, so a whole-tree walk cannot have it; a file
 *     renamed inside the package reports history since the rename, not before it.
 *   - A squash-merge attributes to the merger, the same limit `skillOwnership` already carries.
 */
export function fileLastChanged(relDir) {
  const prefix = `${relDir.replace(/\/+$/, '')}/`;
  const out = {};

  const raw = git(['log', '--format=%x1e%h%x1f%aI%x1f%an%x1f%s', '--name-only', '--', relDir]);
  for (const record of (raw ? raw.split('\x1e') : [])) {
    if (!record.trim()) continue;
    const [head, ...paths] = record.split('\n');
    const [sha, date, author, subject] = head.split('\x1f');
    if (!sha) continue;
    for (const p of paths) {
      const path = p.trim();
      if (!path.startsWith(prefix)) continue;
      const key = path.slice(prefix.length);
      // Newest-first, so the first sighting wins and later (older) commits are skipped.
      if (key in out) continue;
      out[key] = { sha, date, author, subject, uncommitted: false };
    }
  }

  for (const path of dirtyPaths(relDir)) {
    if (!path.startsWith(prefix)) continue;
    const key = path.slice(prefix.length);
    // An untracked file has no commit to report; it gets the flag and nothing else, which is the
    // honest shape — the client renders "uncommitted" instead of an author it does not have.
    out[key] = { sha: null, date: null, author: null, subject: null, ...(out[key] ?? {}), uncommitted: true };
  }

  return out;
}
