/**
 * score.mjs — deterministic scoring of a skill test against one or more working trees.
 *
 * No LLM anywhere, by design. The thing being measured is whether an agent produced the right
 * files with the right content; a second model asked "did it?" would drift, cost money, and could
 * not be reproduced. Everything here is file lists and regexes over a diff, so the same inputs
 * always yield the same verdict regardless of who ran the task or which tool they used.
 *
 * A test PASSES only when every one of its four checks passes. Granularity comes from writing
 * several small tests, not from partial credit inside one — a skill's score is "tests passed out
 * of tests run".
 *
 * A test whose repo is not checked out is `error`, NOT `fail`, and is excluded from the
 * denominator. Scoring a missing environment as a failure would silently make every skill look
 * broken on a machine that simply lacks a repo — the same reason skill-eval.mjs excludes corrupt
 * results rather than scoring them zero.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { compilePattern } from './pattern.mjs';

/** Every path that differs from HEAD in a working tree: tracked changes and untracked files. */
function changedPaths(git) {
  const tracked = git(['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  return { tracked, untracked };
}

/** A path's current content, as a hash, or 'deleted'. */
function fingerprint(repoPath, f) {
  const p = resolve(repoPath, f);
  try { return existsSync(p) ? createHash('sha1').update(readFileSync(p)).digest('hex') : 'deleted'; } catch { return 'unreadable'; }
}

/**
 * What the HARNESS changed in a worktree before the agent ran: the skill list stripped from
 * AGENTS.md, a delivered skill under .claude/.kiro. Taken after preparation and before the agent,
 * and passed to collectTree so those changes are not scored as the agent's.
 *
 * This replaces writing ignore rules to `info/exclude`, which never worked: in a linked worktree
 * `git rev-parse --git-path info/exclude` is an ABSOLUTE path into the source repo's shared gitdir,
 * so joining it onto the worktree wrote the rules to a file git never reads. Measured on a live
 * regression run: 24 of 30 trials failed scope on `.bench-nomcp.json` and `AGENTS.md`, in both
 * arms, with the agent blameless.
 * @returns {Map<string, string>} path -> fingerprint
 */
export function snapshotTree(repoPath) {
  const git = (args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const { tracked, untracked } = changedPaths(git);
  // Plus every skip-worktree path (`git ls-files -v` marks them S): git hides their state, so they
  // are fingerprinted here and compared by content later.
  const hidden = git(['ls-files', '-v']).split('\n').filter((l) => l.startsWith('S ')).map((l) => l.slice(2));
  return new Map([...new Set([...tracked, ...untracked, ...hidden])].map((f) => [f, fingerprint(repoPath, f)]));
}

/**
 * The working-tree change set for one repo: which paths were touched, and one text blob to match
 * patterns against. Untracked files are appended in full because these tasks usually only ADD
 * files, which `git diff` alone would not show. A path whose content still equals `baseline`
 * (a snapshotTree taken before the agent ran) was the harness's change, not the agent's, and is
 * left out. A baselined path the agent changed again is kept.
 */
export function collectTree(repoPath, baseline = null) {
  if (!existsSync(repoPath)) throw new Error(`repo not found: ${repoPath}`);
  const git = (args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const own = (f) => !baseline?.has(f) || baseline.get(f) !== fingerprint(repoPath, f);
  const { tracked, untracked } = changedPaths(git);
  const keptTracked = tracked.filter(own);
  let diffText = !baseline ? git(['diff', 'HEAD'])
    : keptTracked.length ? git(['diff', 'HEAD', '--', ...keptTracked.map((f) => `:(literal)${f}`)]) : '';
  const touched = [...keptTracked];
  for (const f of untracked.filter(own)) {
    touched.push(f);
    try { diffText += `\n+++ b/${f}\n` + readFileSync(resolve(repoPath, f), 'utf8'); } catch { /* binary/unreadable */ }
  }
  // A baselined path git no longer reports (the harness marked it skip-worktree so the agent's
  // `git status` stays clean) is checked by CONTENT: if it differs from the snapshot, the agent
  // changed it, and that must be scored like any other change.
  if (baseline) {
    const listed = new Set([...tracked, ...untracked]);
    for (const [f, fp] of baseline) {
      if (listed.has(f) || fingerprint(repoPath, f) === fp) continue;
      touched.push(f);
      try { diffText += `\n+++ b/${f}\n` + readFileSync(resolve(repoPath, f), 'utf8'); } catch { /* deleted or unreadable */ }
    }
  }
  return { touched, diffText };
}

const touchedExactly = (touched, p) => touched.some((t) => t === p || t.endsWith(`/${p}`));
const touchedUnder = (touched, p) => touched.some((t) => t === p || t.startsWith(p));

/** Does `path` fall inside an allowed entry? An entry ending in `/` allows a whole directory. */
const allowedBy = (path, allowed) => allowed.some((a) => (a.endsWith('/')
  ? path.startsWith(a) || path.includes(`/${a}`)
  : path === a || path.endsWith(`/${a}`)));

/**
 * Score one test. `trees` maps repo name -> { touched, diffText }.
 * `opts.commands` — the shell commands the agent ran, or null when the harness cannot report them
 *   (then `forbiddenCommands` is UNMEASURED: reported, never a pass by default and never a fail).
 *   Omitted, the fixture's own `trees.commands` is used (calibration).
 * `opts.verify` — rows from runVerify/verifyFixture. A test that declares verify and gets no rows
 *   FAILS that check: a behaviour check that silently did not run must not read as passed.
 * Returns { name, status: 'pass'|'fail'|'error', reason, checks }.
 */
export function scoreTest(spec, trees, opts = {}) {
  const needed = new Set([...spec.repos, ...Object.keys(spec.expect.requiredFiles), ...Object.keys(spec.expect.forbiddenFiles)]);
  const absent = [...needed].filter((r) => !trees[r]);
  if (absent.length) {
    return { name: spec.name, status: 'error', reason: `no working tree for: ${absent.join(', ')}`, checks: null };
  }

  const missing = [];
  for (const [repo, paths] of Object.entries(spec.expect.requiredFiles)) {
    for (const p of paths) if (!touchedExactly(trees[repo].touched, p)) missing.push({ repo, path: p });
  }
  const hits = [];
  for (const [repo, paths] of Object.entries(spec.expect.forbiddenFiles)) {
    for (const p of paths) if (touchedUnder(trees[repo].touched, p)) hits.push({ repo, path: p });
  }

  // Patterns match against every tree this test spans, so a multi-repo test can assert content
  // without having to say which repo it landed in.
  const haystack = [...needed].map((r) => trees[r].diffText).join('\n');
  const requiredRows = spec.expect.requiredContent.map((c) => ({ name: c.name, hit: compilePattern(c.pattern).test(haystack) }));
  const forbiddenRows = spec.expect.forbiddenContent.map((c) => ({ name: c.name, hit: compilePattern(c.pattern).test(haystack) }));

  const e = spec.expect;
  const extra = {};
  // SCOPE: per repo in onlyFiles, every touched path must be allowed.
  if (Object.keys(e.onlyFiles ?? {}).length) {
    const outside = [];
    for (const [repo, allowed] of Object.entries(e.onlyFiles)) {
      for (const t of trees[repo]?.touched ?? []) if (!allowedBy(t, allowed)) outside.push({ repo, path: t });
    }
    extra.onlyFiles = { pass: outside.length === 0, outside };
  }
  // TRAJECTORY: commands the agent ran.
  if ((e.forbiddenCommands ?? []).length) {
    const commands = 'commands' in opts ? opts.commands : (trees.commands ?? null);
    if (commands === null || commands === undefined) {
      extra.forbiddenCommands = { pass: true, measured: false, hits: [], total: e.forbiddenCommands.length };
    } else {
      const hits = [];
      for (const c of e.forbiddenCommands) {
        const re = compilePattern(c.pattern);
        const cmd = commands.find((x) => re.test(x));
        if (cmd) hits.push({ name: c.name, command: String(cmd).slice(0, 300) });
      }
      extra.forbiddenCommands = { pass: hits.length === 0, measured: true, hits, total: e.forbiddenCommands.length, ran: commands.length };
    }
  }
  // BEHAVIOUR: verify rows computed by the caller (they need a real directory to run in).
  if ((e.verify ?? []).length) {
    const rows = opts.verify ?? null;
    extra.verify = rows
      ? { pass: rows.every((r) => r.pass), rows }
      : { pass: false, rows: [], reason: 'verify was declared but not run' };
  }

  const checks = {
    requiredFiles: { pass: missing.length === 0, missing },
    forbiddenFiles: { pass: hits.length === 0, hits },
    requiredContent: {
      pass: requiredRows.every((r) => r.hit),
      found: requiredRows.filter((r) => r.hit).length,
      total: requiredRows.length,
      rows: requiredRows,
    },
    forbiddenContent: {
      pass: forbiddenRows.every((r) => !r.hit),
      hits: forbiddenRows.filter((r) => r.hit).map((r) => r.name),
      total: forbiddenRows.length,
    },
    ...extra,
  };
  const pass = Object.values(checks).every((c) => c.pass);
  return { name: spec.name, status: pass ? 'pass' : 'fail', reason: null, checks };
}

/** One condition, one repeat: tests passed out of tests actually runnable. */
export function aggregateOnce(testResults) {
  const runnable = testResults.filter((t) => t.status !== 'error');
  return {
    score: runnable.filter((t) => t.status === 'pass').length,
    total: runnable.length,
    errored: testResults.filter((t) => t.status === 'error').length,
  };
}

/**
 * Fold K repeats of the same test list into per-test consistency.
 *
 * `consistentPasses` counts tests that passed in EVERY repeat. It is reported under that name
 * rather than "pass@K" on purpose: in the literature pass@k means "at least one of k attempts
 * succeeded", which is the opposite emphasis to the one that matters here — we want to know a
 * skill works every time, not that it worked once.
 */
export function aggregateRepeats(repeats) {
  const byName = new Map();
  for (const results of repeats) {
    for (const t of results) {
      if (!byName.has(t.name)) byName.set(t.name, { name: t.name, passes: 0, repeats: 0, errors: 0 });
      const row = byName.get(t.name);
      if (t.status === 'error') { row.errors += 1; continue; }
      row.repeats += 1;
      if (t.status === 'pass') row.passes += 1;
    }
  }
  const tests = [...byName.values()].map((r) => ({
    ...r,
    passRate: r.repeats ? r.passes / r.repeats : null,
    consistent: r.repeats > 0 && r.passes === r.repeats,
  }));
  const runnable = tests.filter((t) => t.repeats > 0);
  return {
    tests,
    total: runnable.length,
    score: runnable.filter((t) => t.passRate === 1).length,
    consistentPasses: runnable.filter((t) => t.consistent).length,
    errored: tests.filter((t) => t.repeats === 0).length,
  };
}
