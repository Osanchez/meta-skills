/**
 * run-skill-regression.mjs — the NEGATIVE-TRANSFER half of Tier 3.
 *
 * run-skill-test.mjs measures LIFT: does a skill help on the task it was written for. This measures
 * the other, less flattering half: what does that skill do to tasks it was NOT written for. The two
 * are different experiments and neither substitutes for the other — a skill can show real lift on
 * its own case and still be net negative once it is competing for context on everything else.
 *
 *   node bench/run-skill-regression.mjs <skill> [--runs N] [--only <foreign-skill>] [--resume]
 *                                       [--include-lift] [--skip-agent]
 *
 * The design of the two conditions is the whole experiment, so it is worth stating plainly:
 *
 *   noskill  ~/.claude/skills is EMPTY
 *   skill    ~/.claude/skills contains ONLY the skill under test
 *
 * No skill is installed but the one under test. What is being asked is narrow and specific: does
 * carrying this skill's description and body — which the router may load, and which eats context
 * either way — make the agent worse at ordinary work it was already good at?
 *
 * CASES COME FROM THE SHARED PROBE POOL (.ai-shared/probes/), not from other skills' tests/ dirs.
 * A probe is a control task that belongs to no skill: it states everything it needs, asserts no
 * skill's conventions, and an unaided agent passes it every time. That independence is what makes
 * it a valid control, and it is why the pool is flat and shared:
 *
 *   - Every probe is foreign to EVERY skill, with no exclusion rule. Under the old layout a probe
 *     had to be filed under some skill, and `foreignTests` excluded a skill's own directory — so
 *     the single probe in the corpus was invisible to the one skill hosting it. write-db-tests
 *     could not be regression-tested at all, for no reason but where a file sat.
 *   - Cost stops scaling with library size. Every skill runs against the same fixed pool, so a full
 *     sweep is O(skills x probes), not O(skills^2). At the old rate, 39 skills each carrying a probe
 *     would have been ~8,900 trials for one sweep.
 *
 * Other skills' LIFT tests remain available behind --include-lift, for diagnosis only: their
 * baselines fail by design, so their pass-rate delta is pinned at the floor.
 *
 * A probe whose repos are not checked out is skipped and REPORTED, never scored as a zero: a
 * machine missing web-app would otherwise manufacture a regression finding out of nothing.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR, PROBES_DIR, BENCH_RESULTS_DIR } from '../lib/paths.mjs';
import { skillDir } from '../lib/skill-locator.mjs';
import { discoverSkillTests, discoverProbes } from './lib/discover.mjs';
import { addSkillFreeWorktree } from './lib/worktree.mjs';
import { resolveRepo, skillSourceDirs, writeVerification, setupSkills, runAgent, sh, formatSpend, runDirName, newestEvalIdIn } from './run-skill-test.mjs';
import { snapshotTree } from './lib/score.mjs';
import { getHarness, assertHarnessSupports, HarnessAuthError } from './lib/eval-harness.mjs';
import { getConfig } from '../lib/config.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';
import { appendEvalRecord, makeEvalId } from '../lib/skill-eval-log.mjs';
import { emitProgress } from '../lib/tier3-progress.mjs';
import { skillContentHash } from '../lib/skill-eval.mjs';

const CONDITIONS = ['noskill', 'skill'];

/**
 * The display owner of a shared probe. A reserved name, never a skill's — it is also the directory
 * segment results land under, so `probes__<test>` cannot collide with a real skill's `<skill>__`.
 */
export const PROBE_OWNER = 'probes';

/**
 * The cases available to run against `skill`: every shared probe, plus every OTHER skill's lift
 * tests (selected only under --include-lift).
 *
 * Probes are not filtered by `skill` at all — they belong to nobody, so there is nothing to
 * exclude, and the skill under test is never installed for its own probe run because probes carry
 * no skill's conventions to begin with.
 *
 * Parse errors are surfaced rather than silently reducing the corpus: a malformed probe that checks
 * nothing would quietly make regression look clean, which is the exact failure this layer exists to
 * catch.
 */
export function foreignTests(skill, skillsDir = SKILLS_DIR, probesDir = PROBES_DIR) {
  const out = [];
  const errors = [];

  const probes = discoverProbes(probesDir);
  for (const e of probes.errors) errors.push(`probes: ${e}`);
  for (const spec of probes.specs) out.push({ owner: PROBE_OWNER, spec, kind: spec.kind });

  // Other skills' lift tests. Carried so --include-lift still has something to offer; never
  // selected by default (selectForeignCases drops them).
  for (const entry of discoverSkillTests(skillsDir)) {
    if (entry.skill === skill) continue;
    for (const e of entry.errors) errors.push(`${entry.skill}: ${e}`);
    for (const spec of entry.specs) out.push({ owner: entry.skill, spec, kind: spec.kind });
  }
  return { cases: out, errors };
}

/**
 * Only `kind: probe` tests make usable foreign cases. A lift test is written so the baseline FAILS,
 * which puts the pass-rate metric on the floor before the experiment starts — "+0pp" from such a
 * case means undetectable, not clean. `--include-lift` opts back in for diagnosis; it warns,
 * because a run that quietly mixes the two produces a number nobody should act on.
 */
export function selectForeignCases(cases, { includeLift = false } = {}) {
  const probes = cases.filter((c) => c.kind === 'probe');
  const lift = cases.filter((c) => c.kind !== 'probe');
  return { probes, lift, selected: includeLift ? [...probes, ...lift] : probes };
}

/** Results live UNDER the skill's own Tier-3 dir, so one read gives lift and regression together. */
export function regressionDir(skill, owner, testName) {
  return join(BENCH_RESULTS_DIR, `skill-${skill}`, 'regression', `${owner}__${testName}`);
}

async function main() {
  const [skill, ...rest] = process.argv.slice(2);
  if (!skill) {
    console.error('usage: run-skill-regression.mjs <skill> [--runs N] [--only <foreign-skill>] [--resume] [--skip-agent] [--yes] [--harness <provider>] [--confirm-unpriced]');
    process.exit(2);
  }
  const flag = (n, d) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
  const runs = Number(flag('--runs', '1'));
  const only = flag('--only');
  // The `agent` adapter; --harness names a provider and overrides the agent job's provider. The stamp
  // on every run is that provider id.
  const config = getConfig();
  const skipAgent = rest.includes('--skip-agent');
  const adapter = getHarness(flag('--harness', null), { config, skipAgent });
  const harnessId = adapter.provider;
  // A full-suite run is long enough that losing it to one failure matters. --resume keeps runs that
  // already have a verification.json so a restart only pays for what is actually missing.
  const resume = rest.includes('--resume');
  const includeLift = rest.includes('--include-lift');

  const yes = rest.includes('--yes');

  // Step markers for a watching UI (see lib/tier3-progress.mjs); silent unless the stream is on.
  emitProgress({ stage: 'preflight', detail: 'collecting the probe pool and checking the harness' });

  const packageDir = skillDir(skill);
  if (!packageDir) throw new Error(`no such skill: ${skill}`);

  const { cases, errors } = foreignTests(skill);
  if (errors.length) throw new Error(`foreign test files do not parse (fix before measuring):\n${errors.join('\n')}`);
  const pool = only ? cases.filter((c) => c.owner === only) : cases;
  const { probes, lift, selected } = selectForeignCases(pool, { includeLift });
  if (!selected.length) {
    throw new Error(lift.length
      ? `the probe pool (${PROBES_DIR}) is empty (${lift.length} foreign lift test(s) skipped — their `
        + 'baselines fail by design, so they cannot show regression). Author a probe there, or pass '
        + '--include-lift to measure anyway.'
      : `no probes to run against ${skill} — the pool at ${PROBES_DIR} is empty`);
  }
  if (includeLift && lift.length) {
    console.log(`WARNING: --include-lift added ${lift.length} lift test(s) as foreign cases. Their baselines are `
      + 'designed to fail, so their pass-rate delta is structurally pinned at 0 — read the content delta instead.');
  }
  if (!includeLift && lift.length) {
    console.log(`(skipping ${lift.length} lift test(s): baseline fails by design, unusable as a regression probe)`);
  }

  // Refuse before any spend if this harness cannot reach every repo a selected case declares.
  for (const { owner, spec } of selected) {
    try { assertHarnessSupports(adapter, spec); }
    catch (e) { throw new Error(`${owner}/${spec.name}: ${e.message}`); }
  }

  console.log(`skill=${skill} foreign-cases=${selected.length} runs=${runs} harness=${harnessId} skipAgent=${skipAgent}`);
  emitProgress({
    stage: 'plan', kind: 'regression', harness: harnessId, conditions: CONDITIONS, runs,
    cases: selected.map((c) => `${c.owner}/${c.spec.name}`),
    plannedTrials: selected.length * runs * CONDITIONS.length, skipAgent,
  });

  await confirmCost({
    label: `${skill} regression suite (${selected.length} foreign case(s))`,
    plannedTrials: selected.length * runs * CONDITIONS.length,
    provider: harnessId,
    model: adapter.model,
    config,
    yes,
    confirmUnpriced: rest.includes('--confirm-unpriced'),
    skipAgent,
  });

  // The PLAN goes in the log before any work starts, so an in-flight run reads as "4 of 12" and an
  // abandoned one cannot be mistaken for a smaller complete measurement.
  const startedIso = new Date().toISOString();
  // --resume continues the SESSION it is resuming, rather than minting a new evalId. Minting one
  // would strand every run the crashed session already paid for: readCondition keeps only the
  // newest evalId, so the kept-by-resume runs would be discarded as stale by the very run that
  // preserved them. Falls back to a fresh id when there is nothing to resume.
  const resumeFrom = resume
    ? newestEvalIdIn(join(regressionDir(skill, selected[0]?.owner, selected[0]?.spec.name), CONDITIONS[0]))
    : null;
  const evalId = resumeFrom ?? makeEvalId('regression', skill, startedIso);
  if (resumeFrom) console.log(`--resume: continuing session ${resumeFrom}`);
  // The revision under test, stamped on every verification below so a later reader can tell whether
  // this result still describes the skill on disk.
  const skillSha = skillContentHash(packageDir);
  appendEvalRecord({
    event: 'session', evalId, ts: startedIso, kind: 'regression', skill, harness: harnessId,
    model: adapter.model, skillSha,
    plannedTrials: selected.length * runs * CONDITIONS.length,
    cases: selected.map((c) => `${c.owner}/${c.spec.name}`),
    probeCases: probes.length, liftCasesIncluded: includeLift ? lift.length : 0,
    resume, skipAgent,
  });
  let installed = [];

  const skipped = [];
  const cleanups = new Set();
  // Trials whose agent never launched — see the end record below.
  const notStarted = [];
  // A full suite is dozens of agent runs and holds a worktree open per trial; an interrupt must
  // still tear them down. There is no skills restore any more — isolation lives in a per-run
  // directory, so the developer's own ~/.claude/skills is never emptied and nothing needs putting
  // back. Node cannot run this handler while blocked in execFileSync, so it fires once the in-flight
  // agent exits — late, but before the process does.
  const restore = () => {
    for (const c of cleanups) { try { c(); } catch { /* already gone */ } }
    cleanups.clear();
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { restore(); process.exit(130); });

  try {
    for (const cond of CONDITIONS) {
      const skillForCond = cond === 'skill' ? skill : '';
      let isolation = null;
      emitProgress({ stage: 'isolate', condition: cond, skill: skillForCond || null });
      if (!skipAgent) {
        isolation = setupSkills(skillForCond, adapter);
        installed = isolation.installed;
        cleanups.add(isolation.cleanup);
      }
      for (const { owner, spec } of selected) {
        const caseId = `${owner}/${spec.name}`;
        const repoPaths = {};
        let missing = null;
        for (const r of spec.repos) {
          const p = resolveRepo(r);
          if (!p) { missing = r; break; }
          repoPaths[r] = p;
        }
        if (missing) {
          // Not scored, not counted, but said out loud — see the header note on manufactured findings.
          if (cond === CONDITIONS[0]) skipped.push(`${owner}/${spec.name} (repo not checked out: ${missing})`);
          emitProgress({ stage: 'case-skipped', case: caseId, reason: `repo not checked out: ${missing}` });
          continue;
        }
        for (let n = 1; n <= runs; n++) {
          const at = { condition: cond, run: n, case: caseId };
          const dest = join(regressionDir(skill, owner, spec.name), cond, runDirName(evalId, n));
          if (resume && existsSync(join(dest, 'verification.json'))) {
            console.log(`  [${cond}] ${owner}/${spec.name} run${n}: kept (--resume)`);
            emitProgress({ stage: 'trial', step: 'done', ...at, status: 'kept', agentOutcome: 'kept' });
            continue;
          }
          emitProgress({ stage: 'trial', step: 'worktree', ...at });
          // Worktrees are torn down PER TRIAL, not at the end. A full suite over 36 skills would
          // otherwise hold every checkout of every repo open at once — one interrupted run left
          // that many stale worktrees registered against the source repo.
          const trial = [];
          const wts = {};
          try {
            for (const [repo, path] of Object.entries(repoPaths)) {
              const wt = addSkillFreeWorktree(path, 'HEAD', { label: `${repo}-${cond}-${n}`, hide: skillSourceDirs(path, skill) });
              cleanups.add(wt.cleanup); trial.push(wt.cleanup); wts[repo] = wt.path;
            }
            if (!skipAgent) for (const p of Object.values(wts)) adapter.prepareWorktree(p, skillForCond || null);
            const baselines = Object.fromEntries(Object.entries(wts).map(([r, p]) => [r, snapshotTree(p)]));
            if (!skipAgent) emitProgress({ stage: 'trial', step: 'agent', ...at });
            const agent = skipAgent ? null : runAgent(spec.input, wts[spec.repos[0]], spec.repos.slice(1).map((r) => wts[r]), { adapter, env: isolation.env });
            // A lost login measured nothing, and every trial after it would fail the same way: stop the
            // session loudly rather than record a run of fake task failures.
                if (agent?.authFailed) throw new HarnessAuthError(`${agent.failure} — ${agent.envFailed ? 'fix the environment' : 'log in again'}, then re-run`);
            emitProgress({ stage: 'trial', step: 'score', ...at });
            // See run-skill-test.mjs: `agentRan` is whether the agent ACTUALLY ran, not whether we
            // intended to run it. An ENOENT spawn is not a trial that cost nothing, it is no trial.
            const agentRan = !skipAgent && agent?.started !== false;
            const agentOutcome = skipAgent ? 'skipped' : (agent?.started === false ? 'not-started' : 'ran');
            // Usage is stamped on the result file, as the lift runner does — without it the regression
            // reader had no cost data and could never see a skill that made other tasks dearer.
            const report = writeVerification(dest, spec, wts, {
              agentRan, evalId, skillSha, harness: harnessId, model: agent?.model ?? adapter.model,
              loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null,
              usage: agent?.usage ?? null, durationMs: agent?.durationMs ?? null,
            },
              { commands: agent?.commands ?? null, baselines });
            appendEvalRecord({
              event: 'trial', evalId, ts: new Date().toISOString(), kind: 'regression', skill, harness: harnessId,
              case: caseId, owner, test: spec.name, repos: spec.repos,
              condition: cond, run: n, agentRan, skillsInstalled: installed, agentOutcome,
              model: agent?.model ?? null, loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null,
              durationMs: agent?.durationMs ?? null,
              usage: agent?.usage ?? null, agentError: agent?.failure ?? null,
              status: report.status, safetyPass: report.safetyPass,
              requiredContent: report.outcome.requiredContent.score, resultDir: dest,
              // What the trajectory and scope checks saw — the evidence behind a probe's verdict.
              commandsRun: Array.isArray(agent?.commands) ? agent.commands.length : null,
              // Whether the agent actually LOADED the skill under test (null: the harness cannot tell).
              // Installed is not the same as used — the skill arm only makes it available.
              skillsLoaded: agent?.skillCalls ?? null,
              skillLoaded: Array.isArray(agent?.skillCalls) ? agent.skillCalls.includes(skill) : null,
              forbiddenCommandHits: report.checks?.forbiddenCommands?.hits?.map((h) => h.name) ?? [],
              outsideScope: report.checks?.onlyFiles?.outside?.map((o) => o.path) ?? [],
              verify: report.checks?.verify?.rows?.map((r) => ({ name: r.name, pass: r.pass })) ?? null,
            });
            emitProgress({
              stage: 'trial', step: 'done', ...at, status: report.status, agentOutcome,
              requiredContent: report.outcome.requiredContent.score,
              costUsd: typeof agent?.usage?.costUsd === 'number' ? agent.usage.costUsd : null,
              durationMs: agent?.durationMs ?? null, failure: agent?.failure ?? null,
            });
            if (agent?.started === false) notStarted.push(agent.failure);
            const cost = formatSpend(agent);
            const loaded = !Array.isArray(agent?.skillCalls) ? '' : agent.skillCalls.includes(skill) ? '  skill LOADED' : '  skill not loaded';
            console.log(`  [${cond}] ${owner}/${spec.name} run${n}: ${report.status}  requiredContent=${report.outcome.requiredContent.score}${loaded}${cost}`);
          } finally {
            for (const c of trial) { try { c(); } catch { /* already gone */ } cleanups.delete(c); }
          }
        }
      }
    }
  } catch (e) {
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error: e.message });
    emitProgress({ stage: 'end', status: 'failed', error: e.message });
    throw e;
  } finally {
    restore();
  }
  // Same rule as the lift runner: a session where the agent never launched measured nothing and
  // must not log success. tier3-runner keys the queue entry on the EXIT CODE, so this exits 1 too.
  if (notStarted.length) {
    const error = `the agent never launched for ${notStarted.length} trial(s) — nothing was `
      + `measured. ${notStarted[0]}`;
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error, skipped });
    emitProgress({ stage: 'end', status: 'failed', error });
    console.error(`\nFAILED: ${error}`);
    process.exitCode = 1;
    return;
  }
  appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'success', skipped });
  emitProgress({ stage: 'end', status: 'success' });

  if (skipped.length) {
    console.log(`\nSKIPPED (not measured, not counted as passing):`);
    for (const s of skipped) console.log(`  ${s}`);
  }
  console.log(`\nresults under bench/results/skill-${skill}/regression/  → read with readTier3Result('${skill}')`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e.message || e);
  process.exit(e instanceof AbortedError ? 130 : 1);
});
