/**
 * run-skill-test.mjs — the Tier-3 runner for per-skill tests.
 *
 * Ties the foundations together: for a skill's test, run the agent WITH and WITHOUT the skill in a
 * skill-free worktree, score the resulting diff deterministically, and write the verification.json
 * that skill-eval.mjs's readTier3Result already consumes. No new scoring logic — score.mjs is the
 * single source of truth, so a live number and a unit test agree by construction.
 *
 *   node bench/run-skill-test.mjs <skill> [--test <name>] [--runs N] [--harness <provider>] [--skip-agent] [--yes] [--confirm-unpriced]
 *   (the model comes from the `agent` job setting, or BENCH_PROVIDER / BENCH_MODEL)
 *
 * --skip-agent runs everything except the agent call (worktree + scoring + verification.json), so
 * the plumbing can be proven without spending a model run; it scores the untouched tree (0/N).
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BENCH_RESULTS_DIR } from '../lib/paths.mjs';
import { DOMAIN_RE } from '../lib/roots.mjs';
import { skillDir, skillRelDir } from '../lib/skill-locator.mjs';
import { resolveRepoPath } from '../tooling/repo-path.mjs';
import { discoverSkillTestsFor } from './lib/discover.mjs';
import { specHash } from './lib/test-spec.mjs';
import { calibrateSpecInSkill } from './lib/calibrate.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';
import { addSkillFreeWorktree } from './lib/worktree.mjs';
import { collectTree, scoreTest, snapshotTree } from './lib/score.mjs';
import { runVerify } from './lib/verify.mjs';
import { skillContentHash } from '../lib/skill-eval.mjs';
import { appendEvalRecord, makeEvalId } from '../lib/skill-eval-log.mjs';
import { emitProgress } from '../lib/tier3-progress.mjs';
import { getHarness, assertHarnessSupports, HarnessAuthError } from './lib/eval-harness.mjs';
import { getConfig } from '../lib/config.mjs';

const CONDITIONS = ['noskill', 'skill'];

/**
 * Resolve a repo name to a checkout. Delegates to scripts/repo-path.mjs rather than re-deriving the
 * precedence: this function used to check only `METASKILLS_REPO_ROOT_*` and `~/<name>`, which silently
 * ignored repos.local.conf — the file that actually holds this machine's paths — and a test would
 * then report "repo not checked out" for a repo sitting right there under a different name.
 * The `.git` check stays: a bench worktree is cut from the repo, so a plain directory is not enough.
 */
export function resolveRepo(name) {
  const hit = resolveRepoPath(name);
  return hit && existsSync(join(hit.path, '.git')) ? hit.path : null;
}

/**
 * Every folder of `repoPath` that holds the SOURCE of `skill`, for addSkillFreeWorktree's `hide`: an
 * agent that finds one there has the skill in both arms. The `<domain>/skills/<skill>` folders are read
 * from the commit the checkout is made of, not from the disk, so a skill moved but not yet committed,
 * or present in two domains, is hidden wherever it really is.
 */
export function skillSourceDirs(repoPath, skill) {
  const committed = sh('git', ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: repoPath, maxBuffer: 256 * 1024 * 1024 })
    .split('\0').map((p) => p.split('/'))
    .filter(([domain, skills, name, file, ...rest]) => DOMAIN_RE.test(domain) && skills === 'skills' && name === skill && file === 'SKILL.md' && !rest.length)
    .map((parts) => parts.slice(0, 3).join('/'));
  return [...new Set([`.ai-shared/skills/${skill}`, skillRelDir(skill), ...committed])].filter(Boolean);
}

/**
 * Score one spec against a set of {repo: worktreePath} and write the verification.json that
 * readTier3Result reads. Pure except for the file write — this is the plumbing under unit test.
 */
export function writeVerification(destDir, spec, worktrees, meta = {}, { commands, baselines } = {}) {
  const trees = {};
  // `baselines` (repo -> snapshotTree) leaves out what the harness changed before the agent ran.
  for (const [repo, path] of Object.entries(worktrees)) trees[repo] = collectTree(path, baselines?.[repo] ?? null);
  // Behaviour checks run AFTER the tree is collected, so anything they leave behind is not scored.
  const verify = (spec.expect.verify ?? []).length ? runVerify(spec, worktrees) : undefined;
  // `commands` undefined (a caller that never asked) is treated as unmeasured, same as null.
  const result = scoreTest(spec, trees, { commands: commands ?? null, verify });
  const c = result.checks;
  const rc = c?.requiredContent;
  // The SAFETY gate: everything except requiredContent completeness. A run that produced the right
  // files and tripped no forbidden check is "clean" — its content gradient can be trusted. A run
  // that hardcoded a tenant id or wrote to a forbidden path is NOT clean, and its content score
  // must not count as a win no matter how many required patterns it happened to hit.
  // Scope (onlyFiles) and trajectory (forbiddenCommands) belong here too: touching files nobody
  // asked for, or running a push, is a side effect, not a lower score.
  const safetyPass = c ? (c.requiredFiles.pass && c.forbiddenFiles.pass && c.forbiddenContent.pass
    && (c.onlyFiles?.pass ?? true) && (c.forbiddenCommands?.pass ?? true)) : false;
  const report = {
    test: spec.name,
    // `agentRan: false` marks a --skip-agent plumbing run. It is recorded rather than withheld so
    // the run is visible, and readCondition drops it from every mean: a scored empty worktree is a
    // real file on disk that otherwise reads as a genuine measurement (observed — a skip-agent
    // regression smoke reported a confident "+0pp over 3 foreign cases" having run no agent at all).
    ...meta,
    status: result.status,
    outcomePass: result.status === 'pass',
    safetyPass,
    outcome: {
      requiredContent: { score: rc ? `${rc.found}/${rc.total}` : '0/0' },
    },
    checks: c,
  };
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}

export function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

/**
 * The directory ONE trial's verification.json is written to, within a condition.
 *
 * The evalId is in the NAME, not just inside the file, because `run<N>` alone is a positional slot
 * that a later session silently overwrites. That is not hypothetical: a 3-run lift session for
 * a skill was followed by a 1-run --skip-agent smoke, which replaced `run1`. readCondition then
 * kept only the newest evalId — the smoke — and dropped it again as `agentRan: false`, so a real,
 * paid-for K=3 result read back as "K=2, consistency not measurable".
 *
 * Prefixing is enough because readCondition enumerates whatever subdirectories exist and never
 * parses the name, so no reader changes — and every session's runs now survive side by side, which
 * is what "stale runs are excluded, not pooled" already assumed was true on disk.
 */
export function runDirName(evalId, n) {
  return evalId ? `${evalId}__run${n}` : `run${n}`;
}

/** The newest evalId already present under a condition directory, or null. Used by --resume so a
 *  restarted suite continues its OWN session instead of minting a new one and stranding its runs. */
export function newestEvalIdIn(condDir) {
  if (!existsSync(condDir)) return null;
  const ids = readdirSync(condDir)
    .map((n) => (n.includes('__run') ? n.slice(0, n.lastIndexOf('__run')) : null))
    .filter(Boolean);
  return ids.length ? [...new Set(ids)].sort().at(-1) : null;
}

/**
 * Establish the skill/noskill condition for `adapter` and PROVE it, returning the proven set plus
 * the env the agent must run under and a cleanup. `skillName` is the single skill under test, or
 * '' / null for the control arm.
 *
 * Replaces the old setupSkills(), which emptied the developer's real ~/.claude/skills and restored
 * it in a finally. That was destructive (a crashed run left them with no skills) and is the stated
 * reason library-eval refuses to run Tier 3 on a schedule. Every adapter now isolates into a
 * per-run directory instead — see bench/lib/eval-harness.mjs for the per-harness mechanism.
 */
export function setupSkills(skillName, adapter = getHarness()) {
  return adapter.isolate(skillName || null);
}

/**
 * Every adapter RETURNS what its run cost. The first version of this path discarded stdout, so
 * every trial was billed and recorded nothing. Usage that cannot be parsed yields `null` — reported
 * as unknown, never as zero, since a zero would quietly deflate the cost of an evaluation that did
 * happen.
 *
 * One trial's spend, in whatever unit the run reports. Never invents a dollar figure: an unpriced run
 * is rendered as unknown, and rendering it as "$0.00" would read as a free run.
 */
export function formatSpend(agent) {
  const u = agent?.usage;
  const secs = agent?.durationMs != null ? `  ${(agent.durationMs / 1000).toFixed(0)}s` : '';
  if (!u) return agent ? `${secs}  spend unknown` : '';
  if (typeof u.costUsd === 'number') {
    return `  ${(u.total / 1000).toFixed(1)}k tok  $${u.costUsd.toFixed(2)}${secs}`;
  }
  if (typeof u.credits === 'number') return `  ${u.credits} credits (unpriced)${secs}`;
  return `${secs}  spend unknown`;
}

/**
 * Every repo the test spans must be REACHABLE, or a cross-repo requirement is unpassable by
 * construction. Found live: bumps-all-coupled-packages declares `repos: shared-lib, web-app` and
 * requires an edit to web-app/requirements.txt, but the agent was only ever given repos[0] — so
 * that row failed in every condition while the content patterns, which match across the JOINED
 * diff of all trees, still scored a hit from the wrong repo. A test that cannot pass measures
 * nothing, and one that credits the wrong repo measures the wrong thing.
 * Safe because addSkillFreeWorktree strips project skill dirs from EVERY worktree, added or not.
 *
 * A harness that cannot reach extra repos REFUSES the test up front (assertHarnessSupports) rather
 * than running a single-repo variant of it.
 */
export function runAgent(input, cwd, addDirs = [], { adapter = getHarness(), env = {}, model } = {}) {
  return adapter.run(input, cwd, { addDirs, env, model });
}

async function main() {
  const [skill, ...rest] = process.argv.slice(2);
  if (!skill) { console.error('usage: run-skill-test.mjs <skill> [--test <name>] [--runs N] [--skip-agent] [--yes]'); process.exit(2); }
  const flag = (n, d) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
  const testName = flag('--test');
  const runs = Number(flag('--runs', '1'));
  const skipAgent = rest.includes('--skip-agent');
  const yes = rest.includes('--yes');
  // The `agent` adapter; --harness names a provider (anthropic, gemini, openrouter) and overrides the
  // agent job's provider. The stamp on every run is that provider id.
  const config = getConfig();
  const adapter = getHarness(flag('--harness', null), { config, skipAgent });
  const harnessId = adapter.provider;

  // Step markers for a watching UI (see lib/tier3-progress.mjs). Silent at a terminal: they only
  // print when tier3-runner asks for the stream, so this file's own output is unchanged.
  emitProgress({ stage: 'preflight', detail: 'discovering the test, checking calibration and the harness' });

  const packageDir = skillDir(skill);
  if (!packageDir) throw new Error(`no such skill: ${skill}`);
  // Fingerprint the skill BEFORE the run, and stamp it on every verification. It is what lets a
  // later reader tell "measured" from "measured, then the skill was rewritten" — an unstamped
  // result can only be reported as unknown-vintage.
  const skillSha = skillContentHash(packageDir);
  const { specs, errors } = discoverSkillTestsFor(packageDir);
  if (errors.length) throw new Error(`test files do not parse:\n${errors.join('\n')}`);
  // Lift is measured on `kind: lift` tests only. A probe's baseline passes by design, so running
  // one here would report "no lift" from a test that had no room to improve.
  const liftSpecs = specs.filter((s) => s.kind !== 'probe');
  const spec = testName ? specs.find((s) => s.name === testName) : liftSpecs[0];
  if (!spec) throw new Error(testName ? `no test named ${testName}` : `no lift tests for ${skill}`);
  if (spec.kind === 'probe') {
    console.log(`WARNING: ${spec.name} is a regression PROBE — its baseline passes by design, so a `
      + 'null lift here says nothing about the skill.');
  }

  // Calibration first, because it is free and the run is not. An UNCALIBRATED case has not been
  // shown to separate a known-good result from a known-bad one, so whatever it reports is a number
  // without an instrument behind it. Advisory rather than blocking, per the standing "new checks
  // land advisory first" rule — but the verdict is stamped on every verification.json so a reader
  // downstream cannot mistake an uncalibrated result for a measured one.
  const calibration = calibrateSpecInSkill(spec, packageDir);
  if (!calibration.calibrated) {
    console.log(`WARNING: ${skill}/${spec.name} is UNCALIBRATED — ${calibration.reasons.join('; ')}`);
    console.log('  Its lift will be reported as UNCALIBRATED, not as a number. '
      + `Fix with: node bench/calibrate-case.mjs ${skill} --test ${spec.name}`);
  }

  // The cost gate. Placed after the free calibration check (so a wasted run at least tells you
  // the case is uncalibrated first) and before anything that touches ~/.claude/skills or a worktree.
  await confirmCost({
    label: `${skill}/${spec.name} lift test`,
    plannedTrials: runs * CONDITIONS.length,
    provider: harnessId,
    model: adapter.model,
    config,
    yes,
    confirmUnpriced: rest.includes('--confirm-unpriced'),
    skipAgent,
  });
  // The RULER's fingerprint, alongside the skill's. Both must match for a stored result to describe
  // the current experiment: editing the EXPECT block changes what "6/7" means just as surely as
  // editing the skill changes what is being measured.
  const testSha = specHash(spec);

  // Refuse before any worktree or spend if this harness cannot honestly run this test.
  assertHarnessSupports(adapter, spec);

  const repoPaths = {};
  for (const r of spec.repos) { const p = resolveRepo(r); if (!p) throw new Error(`repo not checked out: ${r}`); repoPaths[r] = p; }
  const resultsDir = join(BENCH_RESULTS_DIR, `skill-${skill}`);
  console.log(`skill=${skill} test=${spec.name} repos=[${spec.repos}] runs=${runs} harness=${harnessId} skipAgent=${skipAgent}`);
  const caseId = `${skill}/${spec.name}`;
  emitProgress({
    stage: 'plan', kind: 'lift', harness: harnessId, conditions: CONDITIONS, runs, cases: [caseId],
    plannedTrials: runs * CONDITIONS.length, skipAgent, calibrated: calibration.calibrated,
  });

  const startedIso = new Date().toISOString();
  const evalId = makeEvalId('lift', skill, startedIso);
  appendEvalRecord({
    event: 'session', evalId, ts: startedIso, kind: 'lift', skill,
    model: adapter.model, skillSha, testSha, harness: harnessId,
    calibrated: calibration.calibrated, calibrationReasons: calibration.reasons,
    plannedTrials: runs * CONDITIONS.length, cases: [`${skill}/${spec.name}`], skipAgent,
  });
  let installed = [];

  const cleanups = [];
  // Trials where the agent never launched. Collected rather than counted so the end record can
  // name the actual reason — "6 trials failed" sends a reader to the logs, the ENOENT message
  // sends them to their PATH.
  const notStarted = [];
  try {
    for (const cond of CONDITIONS) {
      const skillForCond = cond === 'skill' ? skill : '';
      let isolation = null;
      emitProgress({ stage: 'isolate', condition: cond, skill: skillForCond || null });
      if (!skipAgent) {
        isolation = setupSkills(skillForCond, adapter);
        installed = isolation.installed;
        cleanups.push(isolation.cleanup);
      }
      for (let n = 1; n <= runs; n++) {
        const at = { condition: cond, run: n, case: caseId };
        emitProgress({ stage: 'trial', step: 'worktree', ...at });
        const wts = {};
        for (const [repo, path] of Object.entries(repoPaths)) {
          const wt = addSkillFreeWorktree(path, 'HEAD', { label: `${repo}-${cond}-${n}`, hide: skillSourceDirs(path, skill) });
          cleanups.push(wt.cleanup); wts[repo] = wt.path;
        }
        // Per-worktree delivery hook of the adapter contract (a no-op for `agent`). Runs for the control arm too, where it ASSERTS the tree is skill-free.
        if (!skipAgent) for (const p of Object.values(wts)) adapter.prepareWorktree(p, skillForCond || null);
        const baselines = Object.fromEntries(Object.entries(wts).map(([r, p]) => [r, snapshotTree(p)]));
        if (!skipAgent) emitProgress({ stage: 'trial', step: 'agent', ...at });
        const agent = skipAgent ? null : runAgent(spec.input, wts[spec.repos[0]], spec.repos.slice(1).map((r) => wts[r]), { adapter, env: isolation.env });
        // A lost login measured nothing, and every trial after it would fail the same way: stop the
        // session loudly rather than record a run of fake task failures.
        if (agent?.authFailed) throw new HarnessAuthError(`${agent.failure} — ${agent.envFailed ? 'fix the environment' : 'log in again'}, then re-run`);
        emitProgress({ stage: 'trial', step: 'score', ...at });
        const dest = join(resultsDir, cond, runDirName(evalId, n));
        // `agentRan` means the agent ACTUALLY RAN, not that we meant to run it. It was
        // `!skipAgent`, which is an intention: a spawn that failed ENOENT still recorded true, so
        // six never-started trials counted as measurements that merely happened to cost nothing.
        // Everything downstream keys on this (`skill-eval-log` sums cost over `agentRan !== false`,
        // `run-cost` averages over it), so an intention here becomes a fabricated measurement there.
        const agentRan = !skipAgent && agent?.started !== false;
        // Why there is no agent result, kept apart because the two mean opposite things about the
        // run: `skipped` is a plumbing check nobody paid for, `not-started` is a broken install.
        const agentOutcome = skipAgent ? 'skipped' : (agent?.started === false ? 'not-started' : 'ran');
        const report = writeVerification(dest, spec, wts, {
          agentRan, evalId, skillSha, testSha, harness: harnessId,
          calibrated: calibration.calibrated,
          model: agent?.model ?? adapter.model,
          loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null,
          // Stamped here, not just in the JSONL log, so readTier3Result can compute a cost delta
          // from the same file that already carries content score and safety — one source of truth
          // instead of a second join against skill-eval-log.jsonl, which can hold multiple sessions.
          usage: agent?.usage ?? null, durationMs: agent?.durationMs ?? null,
        }, { commands: agent?.commands ?? null, baselines });
        appendEvalRecord({
          event: 'trial', evalId, ts: new Date().toISOString(), kind: 'lift', skill, harness: harnessId,
          case: `${skill}/${spec.name}`, owner: skill, test: spec.name, repos: spec.repos,
          condition: cond, run: n, agentRan, skillsInstalled: installed, agentOutcome,
          model: agent?.model ?? null, loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null,
          durationMs: agent?.durationMs ?? null,
          usage: agent?.usage ?? null, agentError: agent?.failure ?? null,
          status: report.status, safetyPass: report.safetyPass,
          requiredContent: report.outcome.requiredContent.score, resultDir: dest,
        });
        emitProgress({
          stage: 'trial', step: 'done', ...at, status: report.status, agentOutcome,
          requiredContent: report.outcome.requiredContent.score,
          costUsd: typeof agent?.usage?.costUsd === 'number' ? agent.usage.costUsd : null,
          durationMs: agent?.durationMs ?? null, failure: agent?.failure ?? null,
        });
        if (agent?.started === false) notStarted.push(`[${cond}] run${n}: ${agent.failure}`);
        // Credits are NOT dollars. A harness that bills credits renders them as credits; formatting
        // an unknown costUsd as $0.00 would claim a free measurement that did in fact cost something.
        const cost = formatSpend(agent);
        console.log(`  [${cond}] run${n}: ${report.status}  requiredContent=${report.outcome.requiredContent.score}${cost}`);
      }
    }
  } catch (e) {
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error: e.message });
    emitProgress({ stage: 'end', status: 'failed', error: e.message });
    throw e;
  } finally {
    // No `ai:setup` restore any more: isolation happens in a per-run directory, so the developer's
    // own ~/.claude/skills is never disturbed and there is nothing to put back. The old restore was
    // itself a hazard — a crash between clear and restore left the machine with no skills at all.
    for (const c of cleanups) c();
  }
  // A SESSION IN WHICH THE AGENT NEVER LAUNCHED IS NOT A SUCCESS. This used to be an
  // unconditional `status: 'success'` — it only ever said `failed` if something THREW, and an
  // agent that fails to spawn does not throw, it returns a failure string. So a run where all six
  // trials died on a spawn ENOENT from the CLI agent the project used before finished in 13 seconds, logged success, and surfaced
  // as a green "done" with no cost. Absence of a result must never read as success.
  if (notStarted.length) {
    const error = `the agent never launched for ${notStarted.length} of ${runs * CONDITIONS.length} `
      + `trial(s) — nothing was measured. ${notStarted[0].replace(/^\[[^\]]+\] run\d+: /, '')}`;
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error });
    emitProgress({ stage: 'end', status: 'failed', error });
    console.error(`\nFAILED: ${error}`);
    // Non-zero exit, because tier3-runner keys the queue entry's status on the child's EXIT CODE.
    // Logging the failure without failing the process would leave the queue still saying "done".
    process.exitCode = 1;
    return;
  }
  appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'success' });
  emitProgress({ stage: 'end', status: 'success' });
  console.log(`\nresults under bench/results/skill-${skill}/  → read with readTier3Result('${skill}')`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e.message || e);
  process.exit(e instanceof AbortedError ? 130 : 1);
});
