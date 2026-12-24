/**
 * staging.mjs — write an LLM-authored (or hand-written) skill package into state/staging/,
 * enforcing a strict path allowlist BEFORE any write, and diff a staged package against the
 * live skill (if one exists) so the review UI can render "new vs revised".
 */

import { existsSync, readdirSync, statSync, lstatSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { stagingSkillDir, SKILLS_DIR, STAGING_DIR, candidatePath } from './paths.mjs';
import { resolveWithin } from './safe-path.mjs';
import { writeTextAtomic, readText, listDir, exists } from './store.mjs';
import { LIBRARY_LAYOUT } from './roots.mjs';
import { skillDir, evalDir } from './skill-locator.mjs';
import { normaliseForDomain } from './library-rules.mjs';

export class InvalidStagedPathError extends Error {
  constructor(path, reason) {
    super(`invalid staged file path "${path}": ${reason}`);
    this.name = 'InvalidStagedPathError';
    this.path = path;
    this.reason = reason;
  }
}

// The skill package layout. `tests/` was missing, which made it impossible for an authored skill
// to ship one — while the rubric scores skills on having tests, so every auto-authored skill failed
// a check it was never permitted to satisfy. `templates/` is new; no skill used it before.
const ALLOWED_TOP_LEVEL_DIRS = ['assets', 'references', 'scripts', 'templates'];

// tests/ is the ONE place nesting is allowed, and only because a fixture mirrors a real repo path:
// `tests/fixtures/<test>/positive/<repo>/<path...>`. That depth is the point — the positive fixture
// is derived from a real shipped artifact, so it has to sit where that artifact sits. Everything
// else stays one segment deep, which has never been a constraint anyone hit.
const NESTED_DIR = 'tests';

/**
 * A path is allowed only if it is exactly "SKILL.md", or exactly one segment deep inside
 * assets/, references/, or scripts/ (e.g. "assets/template.md", not "assets/sub/template.md").
 * No ".." anywhere, no absolute paths, no backslashes (Windows-style traversal).
 */
export function isAllowedStagedPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.includes('\\')) return false;
  if (relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  if (segments.some((s) => s === '..' || s === '.' || s === '')) return false;

  // eval-contract.md is the skill's process eval and lives beside SKILL.md, never under tests/.
  if (relPath === 'SKILL.md' || relPath === 'eval-contract.md') return true;
  if (segments.length === 2 && ALLOWED_TOP_LEVEL_DIRS.includes(segments[0])) return true;
  // Arbitrary depth under tests/ only. The '..'/absolute/backslash checks above still apply, so
  // this widens WHERE a file may go, never whether it can escape the package.
  if (segments[0] === NESTED_DIR && segments.length >= 2) return true;
  return false;
}

function assertAllowedPath(relPath) {
  if (!isAllowedStagedPath(relPath)) {
    throw new InvalidStagedPathError(
      relPath,
      'must be "SKILL.md", "eval-contract.md", one segment inside assets/, references/, scripts/ or templates/, or any '
      + 'path under tests/. No ".." and no absolute paths',
    );
  }
}

function assertNotSymlink(absPath) {
  if (existsSync(absPath) && lstatSync(absPath).isSymbolicLink()) {
    throw new InvalidStagedPathError(absPath, 'refuses to write through an existing symlink');
  }
}

/** Local date as YYYY-MM-DD. */
function localDateStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Set front-matter `lastReviewed` to the staging date, overwriting any model-written value and
 * adding the field if missing. Shared by every staging path (draft, revise, autofix) because they
 * all go through writeStagedSkill. Content without front matter is returned unchanged. A domain
 * library follows the Agent Skills spec, which has no such top-level field, so there it is added only
 * inside a `skillport:` block.
 */
export function stampLastReviewed(content, now = new Date()) {
  if (typeof content !== 'string') return content;
  const m = /^(---\r?\n)([\s\S]*?)(\r?\n---)/.exec(content);
  if (!m) return content;
  const nl = m[1].endsWith('\r\n') ? '\r\n' : '\n';
  const date = localDateStamp(now);
  const lines = m[2].split(/\r?\n/);
  const idx = lines.findIndex((l) => /^\s*lastReviewed\s*:/.test(l));
  if (idx >= 0) {
    const indent = /^(\s*)/.exec(lines[idx])[1];
    lines[idx] = `${indent}lastReviewed: "${date}"`;
  } else {
    const sp = lines.findIndex((l) => /^\s*skillport\s*:\s*$/.test(l));
    if (sp >= 0) {
      const spIndent = /^(\s*)/.exec(lines[sp])[1].length;
      let end = sp;
      for (let i = sp + 1; i < lines.length; i++) {
        if (lines[i].trim() === '' || /^(\s*)/.exec(lines[i])[1].length > spIndent) end = i;
        else break;
      }
      lines.splice(end + 1, 0, `${' '.repeat(spIndent + 2)}lastReviewed: "${date}"`);
    } else if (LIBRARY_LAYOUT !== 'domain') {
      lines.push(`lastReviewed: "${date}"`);
    }
  }
  return m[1] + lines.join(nl) + content.slice(m[0].length - m[3].length);
}

const forLibrary = (content) => (LIBRARY_LAYOUT === 'domain' && typeof content === 'string' ? normaliseForDomain(content) : content);

/**
 * Write a full staged skill package. `files` is [{path, content}] with `path` relative to the
 * skill's own directory (e.g. "SKILL.md", "assets/frontmatter-template.md"). Validates EVERY
 * path against the allowlist before writing ANY of them — a single bad path fails the whole
 * write, so a candidate never ends up partially staged.
 */
export function writeStagedSkill(candidateId, skillName, files) {
  for (const f of files) assertAllowedPath(f.path);

  const dir = stagingSkillDir(candidateId, skillName);
  // tests/ always exists, even empty. Tests gate still fails until a parseable test is in it — an empty
  // folder is not coverage — but the reviewer gets somewhere obvious to put one instead of having
  // to know the convention and type the path.
  mkdirSync(join(dir, 'tests'), { recursive: true });
  for (const f of files) {
    const absPath = join(dir, f.path);
    assertNotSymlink(absPath);
    const content = f.path === 'SKILL.md' ? stampLastReviewed(forLibrary(f.content)) : f.content;
    writeTextAtomic(absPath, content, { mode: 0o600 });
  }
  return { dir, fileCount: files.length };
}

function listPackageFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const skillMd = join(dir, 'SKILL.md');
  if (existsSync(skillMd)) out.push('SKILL.md');
  // The process eval sits beside SKILL.md; a reviewer must see it change like any other file.
  if (existsSync(join(dir, 'eval-contract.md'))) out.push('eval-contract.md');
  for (const sub of ALLOWED_TOP_LEVEL_DIRS) {
    const subDir = join(dir, sub);
    if (!existsSync(subDir)) continue;
    for (const entry of readdirSync(subDir, { withFileTypes: true })) {
      if (entry.isFile()) out.push(`${sub}/${entry.name}`);
    }
  }
  return out;
}

export function isNewSkill(skillName) {
  // In a domain library the folder under SKILLS_DIR holds only a skill's evals, so ask for the skill.
  if (LIBRARY_LAYOUT === 'domain') return !skillDir(skillName);
  return !existsSync(join(SKILLS_DIR, skillName));
}

/** The live copy of one package file. A domain library keeps the evals apart from the package. */
function liveFile(skillName, relPath) {
  const isEval = relPath === 'eval-contract.md' || relPath.startsWith(`${NESTED_DIR}/`);
  return join(isEval ? evalDir(skillName) : skillDir(skillName) ?? join(SKILLS_DIR, skillName), relPath);
}

function listLiveFiles(skillName) {
  const dir = skillDir(skillName) ?? join(SKILLS_DIR, skillName);
  const files = listPackageFiles(dir);
  if (evalDir(skillName) !== dir && existsSync(join(evalDir(skillName), 'eval-contract.md'))) files.push('eval-contract.md');
  return files;
}

/**
 * Diff a staged skill package against the live skill (empty-side diff for
 * a brand-new skill — every file shows as pure addition). Uses the system `diff -u` — no new
 * dependency, and every other diff-producing path in this repo (git) already shells out too.
 */
export function diffStaged(candidateId, skillName) {
  const stagedDir = stagingSkillDir(candidateId, skillName);
  const isNew = isNewSkill(skillName);

  const stagedFiles = new Set(listPackageFiles(stagedDir));
  const liveFiles = new Set(isNew ? [] : listLiveFiles(skillName));
  const allPaths = [...new Set([...stagedFiles, ...liveFiles])].sort();

  const files = allPaths.map((relPath) => {
    const stagedPath = join(stagedDir, relPath);
    const livePath = liveFile(skillName, relPath);
    const inStaged = stagedFiles.has(relPath);
    const inLive = liveFiles.has(relPath);

    let status;
    if (inStaged && !inLive) status = 'added';
    else if (!inStaged && inLive) status = 'removed';
    else {
      const same = readText(stagedPath) === readText(livePath);
      status = same ? 'unchanged' : 'modified';
    }

    let diffText = '';
    if (status !== 'unchanged') {
      try {
        // diff exits 1 when inputs differ — that's the expected, non-error case here. --label
        // overrides the displayed filename so the header shows a clean relative path instead
        // of the real absolute one (which would otherwise leak the local username into the UI).
        execFileSync('diff', [
          '-u',
          '--label', inLive ? `a/${relPath}` : '/dev/null',
          '--label', inStaged ? `b/${relPath}` : '/dev/null',
          inLive ? livePath : '/dev/null',
          inStaged ? stagedPath : '/dev/null',
        ], { encoding: 'utf8' });
      } catch (err) {
        diffText = err.stdout || '';
      }
    }

    return { path: relPath, status, diffText };
  });

  return { kind: isNew ? 'new' : 'revised', skillName, files };
}

/**
 * Remove staging directories whose candidate no longer exists.
 *
 * A staging dir is keyed by candidateId, so once the candidate record is gone the staged package is
 * unreachable by definition — nothing can ever read it again. They accumulated to 1,522 orphaned
 * directories (6 MB) here, mostly from test runs that create a candidate, stage a package, and only
 * clean up the candidate. Housekeeping rather than a fix for that: the capture-ingest job calls this
 * so the floor gets swept whether or not every caller is tidy.
 */
export function pruneOrphanStaging() {
  const removed = [];
  for (const entry of listDir(STAGING_DIR)) {
    if (!entry.isDirectory()) continue;
    // The directory name IS the candidate id (see paths.stagingSkillDir).
    if (exists(candidatePath(entry.name))) continue;
    rmSync(join(STAGING_DIR, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

/**
 * Overwrite ONE file in a staged package — the manual-edit path from the review page.
 *
 * Goes through the same allowlist as writeStagedSkill rather than trusting the path: a review UI
 * that could write an arbitrary path would be a write primitive pointed at the repo, reachable from
 * a browser. Only the STAGED copy is ever touched; `.ai-shared/skills/` stays the canonical source
 * and is written by the merge step, after approval.
 */
export function writeStagedFile(candidateId, skillName, relPath, content) {
  assertAllowedPath(relPath);
  if (typeof content !== 'string') throw new InvalidStagedPathError(relPath, 'content must be a string');
  const dir = stagingSkillDir(candidateId, skillName);
  if (!exists(dir)) throw new InvalidStagedPathError(relPath, 'this candidate has no staged package');
  const abs = join(dir, relPath);
  assertNotSymlink(abs);
  writeTextAtomic(abs, content);
  return { path: relPath, bytes: Buffer.byteLength(content, 'utf8') };
}

/** Every file in a staged package, as relative paths — what the Files tab lists. */
export function listStagedFiles(candidateId, skillName) {
  return listStagedTree(candidateId, skillName).files;
}

/**
 * Files AND directories. Directories are listed separately because an empty one is invisible in a
 * file walk, and an empty `tests/` is exactly the state a reviewer needs to see and put something
 * in — reporting only files would make a folder they just created appear not to exist.
 */
export function listStagedTree(candidateId, skillName) {
  const dir = stagingSkillDir(candidateId, skillName);
  if (!exists(dir)) return { files: [], dirs: [] };
  const files = [];
  const dirs = [];
  const walk = (d, prefix) => {
    for (const entry of listDir(d)) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { dirs.push(rel); walk(join(d, entry.name), rel); }
      else files.push(rel);
    }
  };
  walk(dir, '');
  return { files: files.sort(), dirs: dirs.sort() };
}

/** A directory path is valid if a file could legally live inside it. Derived from the SAME
 *  allowlist as files, so the two can never disagree about what the package may contain. */
export function isAllowedStagedDir(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (relPath.includes('\\') || relPath.startsWith('/')) return false;
  const segments = relPath.split('/');
  if (segments.some((s) => s === '..' || s === '.' || s === '')) return false;
  if (segments.length === 1) return ALLOWED_TOP_LEVEL_DIRS.includes(relPath) || relPath === NESTED_DIR;
  // Deeper directories only where deeper FILES are allowed, i.e. under tests/.
  return segments[0] === NESTED_DIR;
}

/** Create an empty directory in the staged package. */
export function createStagedDir(candidateId, skillName, relPath) {
  if (!isAllowedStagedDir(relPath)) {
    throw new InvalidStagedPathError(relPath,
      `must be one of ${ALLOWED_TOP_LEVEL_DIRS.join(', ')}, ${NESTED_DIR}, or a path under ${NESTED_DIR}/`);
  }
  const base = stagingSkillDir(candidateId, skillName);
  if (!exists(base)) throw new InvalidStagedPathError(relPath, 'this candidate has no staged package');
  const abs = resolveWithin(base, relPath);
  mkdirSync(abs, { recursive: true });
  return { dir: relPath };
}

/**
 * Delete one file, or a directory and everything inside it.
 *
 * `resolveWithin` is the containment check and is not optional: join() NORMALISES, so a path like
 * `../../..` resolves cleanly OUT of the staging directory and would delete whatever it landed on.
 * SKILL.md is refused outright — a package without it is not a skill, and the gates would report a
 * schema failure for a file the reviewer deleted rather than a defect in the draft.
 */
export function deleteStagedPath(candidateId, skillName, relPath) {
  if (relPath === 'SKILL.md') {
    throw new InvalidStagedPathError(relPath, 'SKILL.md cannot be deleted, because a skill cannot exist without it');
  }
  if (!isAllowedStagedPath(relPath) && !isAllowedStagedDir(relPath)) {
    throw new InvalidStagedPathError(relPath, 'not a path inside this skill package');
  }
  const base = stagingSkillDir(candidateId, skillName);
  const abs = resolveWithin(base, relPath);
  if (!existsSync(abs)) throw new InvalidStagedPathError(relPath, 'no such file or directory');
  if (lstatSync(abs).isSymbolicLink()) {
    throw new InvalidStagedPathError(relPath, 'refuses to delete through a symlink');
  }
  const isDir = statSync(abs).isDirectory();
  rmSync(abs, { recursive: true, force: true });
  return { deleted: relPath, kind: isDir ? 'directory' : 'file' };
}

/**
 * A starter VALIDATION example, written into `tests/<skill>.example.md` when a file-making draft
 * has none — a known-good example output the skill's result is validated against (not a test).
 *
 * It is a TEMPLATE with placeholders, not a working test, and it says so at the top. Generating
 * something that parses and passes would be worse than generating nothing: a test that asserts
 * nothing looks like coverage while measuring nothing, which is the exact failure this system
 * exists to catch. The placeholders are deliberately impossible to leave in by accident.
 *
 * The format is the one bench/lib/test-spec.mjs actually parses — metadata comments, an INPUT block
 * handed to the agent verbatim, and an EXPECT block of required/forbidden files and patterns.
 */
export function starterTest(skillName) {
  return `---
name: ${skillName}
repos: [web-app]
kind: lift
---

# <one line — what a correct answer looks like>

REPLACE EVERYTHING IN ANGLE BRACKETS. This file is a template; as written it does not describe a
real task and will not measure anything.

Two things make a test worth running:

1. The task below is a REAL job someone would ask for, not a description of the skill. The agent is
   given this text verbatim, with no hint that a skill exists.
2. \`kind\` is chosen deliberately. \`lift\` (the default) is written so the baseline FAILS — that is
   what leaves room to show the skill helped. \`probe\` is written so the baseline PASSES, and is
   used to check that carrying this skill does not make an agent worse at somebody else's task. A
   lift test makes a useless regression probe, and the reverse.

The Positive section below is the fixture, and the test measures nothing until it is real. The
POSITIVE must be derived from something that already shipped, not written from memory of the
convention — that is what makes "does this convention actually exist?" answerable. Run
\`npm run ms:calibrate -- ${skillName}\` to check the good one passes. A required check the POSITIVE
does not satisfy is a DEAD check: it asserts something no correct answer could satisfy, and it grades
every real run unfairly. A \`## Negative\` section is OPTIONAL — add one (a copy of the positive
with a convention broken) only if you want to prove the checks can also FAIL; leave it out to keep
the test simple.

## Task

<The task, exactly as a person would ask for it. Name the file paths that must be produced, so the
result is deterministic. Do NOT mention this skill, or that a skill exists.>

## Expect

\`\`\`yaml
requiredFiles:
  web-app:
    - <path/the/agent/must/create.py>

requiredContent:
  - name: <what this check is for, in plain words>
    pattern: '<a regex matched against the joined diff of every repo>'

forbiddenContent:
  - name: <the most likely way to get this WRONG>
    pattern: '<a regex that matches that wrong answer>'
\`\`\`

## Positive

### <path/the/agent/must/create.py>
\`\`\`python
<the whole file, as a correct answer would leave it — every requiredContent pattern must match>
\`\`\`
`;
}
