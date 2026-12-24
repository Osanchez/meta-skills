/**
 * run-contract-lift.mjs — LIFT measured with a skill's own eval-contract.md as the ruler.
 *
 *   node bench/run-contract-lift.mjs <skill> [--runs N] [--case <name>] [--no-trigger | --trigger-only]
 *                                            [--harness <provider>] [--yes] [--skip-agent] [--confirm-unpriced]
 *
 * The contract states, per case, the task a user would give and the procedure the skill promises:
 * the commands in order, the commands it must never run, what it must say, what a tool must return.
 * That is a lift test already. This runs each case's `task` WITH the skill installed and WITHOUT it,
 * grades both trajectories with the same scorer that calibrates the contract (trajectory.mjs), and
 * reports the difference.
 *
 * Two things are measured, and kept apart:
 *
 *   procedure   graded in BOTH arms, without the trigger assertion — the control arm has no skill
 *               to load, so "the skill must load" would fail it by construction.
 *   activation  graded in the skill arm only: did the skill load on a case that should fire, and
 *               stay unloaded on a no-fire case? Plus the contract's `## trigger` prompts
 *               (should_fire / must_not_fire), each run to completion — the same on every
 *               provider, since a cap on one provider only is not parity.
 *
 * Outside systems are STAND-INS, not blocks (eval-harness.mjs standInEnv): push lands in a local
 * bare repo, `gh` and the Jira/GitHub clients echo and exit 0. A procedure that dies at its first
 * outside call cannot show a difference between the arms. Nothing reaches a real system either way.
 *
 * The tool log comes from the agent loop's stream (eval-harness.mjs). A run whose log cannot be read is
 * UNMEASURED, never "ran nothing".
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { REPO_ROOT, BENCH_RESULTS_DIR } from '../lib/paths.mjs';
import { skillDir } from '../lib/skill-locator.mjs';
import { discoverContract } from './lib/discover.mjs';
import { calibrateContract, caseToProcedureSpec, contractHash } from './lib/contract.mjs';
import { scoreTrajectory, normaliseTranscript } from './lib/trajectory.mjs';
import { addSkillFreeWorktree } from './lib/worktree.mjs';
import { resolveRepo, skillSourceDirs, setupSkills, runAgent, formatSpend, runDirName } from './run-skill-test.mjs';
import { getHarness, DEFAULT_HARNESS, standInEnv, HarnessAuthError } from './lib/eval-harness.mjs';
import { getConfig } from '../lib/config.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';
import { appendEvalRecord, makeEvalId } from '../lib/skill-eval-log.mjs';
import { emitProgress } from '../lib/tier3-progress.mjs';
import { skillContentHash } from '../lib/skill-eval.mjs';
import { judgeOutput, judgeCalibrationStatus } from '../lib/judge.mjs';

const CONDITIONS = ['noskill', 'skill'];
export const DEFAULT_REPO = 'library';
const FINAL_TEXT_MAX = 2000;
const COMMANDS_MAX = 200;

/** Where one contract trial's verification.json lives. */
export function contractResultDir(skill, group, cond, evalId, n, harness = DEFAULT_HARNESS) {
  // Per harness: results from two harnesses are never pooled, and a later Kiro run must not hide a
  // Claude one (or the reverse) by being the newest session.
  return join(BENCH_RESULTS_DIR, `skill-${skill}`, 'contract', harness, group, cond, runDirName(evalId, n));
}

/** A case's directory name: its name, made safe for a path. */
export function caseGroup(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** A trigger prompt's directory name: its list and position, never the prompt text itself. */
export function triggerGroup(expected, i) {
  return `_trigger__${expected ? 'should-fire' : 'must-not-fire'}-${i + 1}`;
}

/** Every trial a run will make, in order. Pure — the plan the cost gate and the UI both read. */
export function planContractRun(contract, { runs = 1, caseName = null, trigger = true, cases = true } = {}) {
  const trials = [];
  const picked = caseName ? contract.cases.filter((c) => c.name === caseName) : contract.cases;
  if (caseName && !picked.length) throw new Error(`no case "${caseName}" in the ${contract.skill} contract`);
  if (cases) {
    for (const c of picked) {
      // The task, then each `variants:` wording of it — every one in both arms.
      const prompts = [c.task, ...(c.variants || [])];
      prompts.forEach((prompt, v) => {
        const group = v === 0 ? caseGroup(c.name) : `${caseGroup(c.name)}__variant-${v}`;
        for (const cond of CONDITIONS) for (let n = 1; n <= runs; n++) {
          trials.push({ type: 'case', case: c, group, prompt, variant: v, cond, n });
        }
      });
    }
  }
  if (trigger && !caseName) {
    const prompts = [
      ...contract.trigger.should_fire.map((p, i) => ({ prompt: p, expected: true, i })),
      ...contract.trigger.must_not_fire.map((p, i) => ({ prompt: p, expected: false, i })),
    ];
    for (const t of prompts) for (let n = 1; n <= runs; n++) {
      trials.push({ type: 'trigger', prompt: t.prompt, expected: t.expected, group: triggerGroup(t.expected, t.i), cond: 'skill', n });
    }
  }
  return trials;
}

/** The last thing the agent said — so a run that stopped early can say WHY. */
export function finalText(steps) {
  const t = [...(steps || [])].reverse().find((s) => s.tool === 'text' && s.text?.trim());
  return t ? t.text.slice(0, FINAL_TEXT_MAX) : null;
}

/**
 * Grade one finished trial. Pure: the agent result in, the verification record out.
 * `measured` is false when the harness returned no readable tool log — that is UNMEASURED, never a
 * procedure that "ran nothing".
 */
export function gradeContractTrial({ contract, trial, agent, skill }) {
  const steps = Array.isArray(agent?.transcript) ? agent.transcript : null;
  const loaded = Array.isArray(agent?.skillCalls) ? agent.skillCalls.includes(skill) : null;
  // WHERE the skill was loaded from — a control arm that "loaded" it found a copy somewhere, and
  // the path says where (measured: the repo's own .ai-shared/skills source).
  const loadEvidence = (steps || []).flatMap((st) => {
    const t = st.tool_name === 'Read' ? st.tool_input?.file_path : st.tool_name === 'Bash' ? st.tool_input?.command : st.tool_name === 'Skill' ? `Skill(${st.tool_input?.skill})` : null;
    return typeof t === 'string' && (t.includes(`skills/${skill}/`) || t.includes(`openskills read ${skill}`) || t === `Skill(${skill})`) ? [t.slice(0, 200)] : [];
  }).slice(0, 5);
  if (trial.type === 'trigger') {
    return {
      kind: 'contract-trigger', prompt: trial.prompt, expected: trial.expected, measured: loaded != null,
      loaded, status: loaded == null ? 'error' : loaded === trial.expected ? 'pass' : 'fail',
      finalText: finalText(steps),
    };
  }
  const c = trial.case;
  if (!steps) {
    return { kind: 'contract', case: c.name, trigger: c.trigger, condition: trial.cond, measured: false, status: 'error', loaded, triggerOk: null, checks: null };
  }
  const t = normaliseTranscript(steps);
  const result = scoreTrajectory(caseToProcedureSpec(contract, c), t);
  const rc = result.checks.requiredCommands;
  return {
    kind: 'contract', case: c.name, trigger: c.trigger, condition: trial.cond, measured: true,
    status: result.status,
    required: `${rc.found}/${rc.total}`,
    loaded,
    loadEvidence,
    // Activation is a property of the SKILL arm only; the control arm had nothing to load.
    triggerOk: trial.cond === 'skill' && loaded != null ? (c.trigger === 'fire' ? loaded : !loaded) : null,
    checks: result.checks,
    commands: t.commands.slice(0, COMMANDS_MAX),
    finalText: finalText(steps),
  };
}

/** Run a case's `setup:` lines (git only — enforced at parse time) in the fresh worktree. */
function runSetup(setup, cwd) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'eval-setup', GIT_AUTHOR_EMAIL: 'eval-setup@localhost',
    GIT_COMMITTER_NAME: 'eval-setup', GIT_COMMITTER_EMAIL: 'eval-setup@localhost',
  };
  for (const argv of setup || []) {
    if (argv[0] === 'write') {
      // Parse already refused absolute paths and `..`; resolve and check containment again here.
      const target = resolve(cwd, argv[1]);
      if (!target.startsWith(`${resolve(cwd)}/`)) throw new Error(`setup write escapes the checkout: ${argv[1]}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${argv.slice(2).join(' ')}\n`);
      continue;
    }
    execFileSync(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
}

async function main() {
  const [skill, ...rest] = process.argv.slice(2);
  if (!skill) {
    console.error('usage: run-contract-lift.mjs <skill> [--runs N] [--case <name>] [--no-trigger | --trigger-only] [--yes] [--skip-agent] [--harness <provider>] [--confirm-unpriced]');
    process.exit(2);
  }
  const flag = (n, d) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
  const runs = Math.max(1, Number(flag('--runs', '1')) || 1);
  const caseName = flag('--case', null);
  const yes = rest.includes('--yes');
  const skipAgent = rest.includes('--skip-agent');
  // The `agent` adapter; --harness names a provider and overrides the agent job's provider. The stamp
  // on every run (and the results dir) is that provider id.
  const config = getConfig();
  const adapter = getHarness(flag('--harness', null), { config, skipAgent });
  const harnessId = adapter.provider;

  emitProgress({ stage: 'preflight', detail: 'reading the contract, checking its calibration' });
  const packageDir = skillDir(skill);
  if (!packageDir) throw new Error(`no such skill: ${skill}`);
  const { contract, errors } = discoverContract(packageDir);
  if (!contract) throw new Error(errors.length ? `the contract does not parse:\n${errors.join('\n')}` : `${skill} has no eval-contract.md`);
  const calibration = calibrateContract(contract);
  if (!calibration.calibrated) {
    const bad = calibration.cases.filter((c) => !c.calibrated).map((c) => `${c.name}: ${c.reasons.join('; ')}`);
    console.log(`WARNING: the ${skill} contract is UNCALIBRATED — ${bad.join(' | ')}`);
  }

  const trials = planContractRun(contract, {
    runs, caseName,
    trigger: !rest.includes('--no-trigger'),
    cases: !rest.includes('--trigger-only'),
  });
  if (!trials.length) throw new Error('nothing to run — the selection matched no case and no trigger prompt');

  const repos = contract.repos.length ? contract.repos : [DEFAULT_REPO];
  const repoPaths = {};
  for (const r of repos) {
    const p = resolveRepo(r) ?? (r === DEFAULT_REPO ? REPO_ROOT : null);
    if (!p) throw new Error(`repo not checked out: ${r}`);
    repoPaths[r] = p;
  }
  if (repos.length > 1 && !adapter.capabilities.multiRepo) {
    throw new Error(`the contract declares ${repos.length} repos (${repos.join(', ')}) and ${harnessId} can only reach its working directory`);
  }

  await confirmCost({ label: `${skill} contract lift`, plannedTrials: trials.length, provider: harnessId, model: adapter.model, config, yes, confirmUnpriced: rest.includes('--confirm-unpriced'), skipAgent });

  const skillSha = skillContentHash(packageDir);
  const contractSha = contractHash(contract);
  const caseIds = [...new Set(trials.map((t) => `${skill}/${t.type === 'case' ? `contract:${t.group}` : `trigger:${t.group}`}`))];
  emitProgress({ stage: 'plan', kind: 'contract', harness: harnessId, conditions: CONDITIONS, runs, cases: caseIds, plannedTrials: trials.length, skipAgent, calibrated: calibration.calibrated });

  const startedIso = new Date().toISOString();
  const evalId = makeEvalId('contract', skill, startedIso);
  appendEvalRecord({
    event: 'session', evalId, ts: startedIso, kind: 'contract', skill, harness: harnessId,
    model: adapter.model, skillSha, testSha: contractSha, contractSha,
    calibrated: calibration.calibrated, plannedTrials: trials.length, cases: caseIds, repos, skipAgent,
  });
  console.log(`skill=${skill} cases=${contract.cases.length} repos=[${repos}] runs=${runs} trials=${trials.length} harness=${harnessId}`);

  const isolations = {};
  const cleanups = [];
  const notStarted = [];
  try {
    for (const trial of trials) {
      const caseId = `${skill}/${trial.type === 'case' ? `contract:${trial.group}` : `trigger:${trial.group}`}`;
      const at = { condition: trial.cond, run: trial.n, case: caseId };
      // One isolation per condition, reused across trials — same as the lift runner.
      if (!skipAgent && !isolations[trial.cond]) {
        const iso = setupSkills(trial.cond === 'skill' ? skill : '', adapter);
        const standIns = mkdtempSync(join(tmpdir(), 'app-standin-'));
        cleanups.push(iso.cleanup, () => rmSync(standIns, { recursive: true, force: true }));
        isolations[trial.cond] = { installed: iso.installed, env: { ...iso.env, ...standInEnv(standIns, iso.env) }, baseEnv: iso.env };
      }
      emitProgress({ stage: 'trial', step: 'worktree', ...at });
      const wts = {};
      const trialCleanups = [];
      try {
        for (const [repo, path] of Object.entries(repoPaths)) {
          const isPrimary = repo === repos[0];
          const wt = addSkillFreeWorktree(path, 'HEAD', {
            label: `${repo}-${trial.cond}-${trial.n}`, hide: skillSourceDirs(path, skill),
            beforeIsolate: isPrimary && trial.type === 'case' ? (p) => runSetup(trial.case.setup, p) : null,
          });
          trialCleanups.push(wt.cleanup); wts[repo] = wt.path;
        }
        // Per-worktree delivery hook of the adapter contract (a no-op for `agent`; skills arrive
        // through isolate()). Every runner that makes a checkout calls it.
        if (!skipAgent) for (const p of Object.values(wts)) adapter.prepareWorktree(p, trial.cond === 'skill' ? skill : null);
        const primary = wts[repos[0]];
        if (!skipAgent) emitProgress({ stage: 'trial', step: 'agent', ...at });
        const prompt = trial.prompt;
        // A case with `fault:` or `respond:` gets its own stand-ins for this trial.
        let env = isolations[trial.cond]?.env;
        const faults = trial.type === 'case' ? trial.case.fault || [] : [];
        // Case rules first, then the contract-wide `## respond` world — trigger prompts get that too.
        const respond = [...(trial.type === 'case' ? trial.case.respond || [] : []), ...(contract.respond || [])];
        if (!skipAgent && (faults.length || respond.length)) {
          const dir = mkdtempSync(join(tmpdir(), 'app-standin-case-'));
          trialCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
          env = { ...isolations[trial.cond].baseEnv, ...standInEnv(dir, isolations[trial.cond].baseEnv, { fail: faults, respond }) };
        }
        const agent = skipAgent ? null : runAgent(prompt, primary, repos.slice(1).map((r) => wts[r]), { adapter, env });
        // A lost login measured nothing, and every trial after it would fail the same way: stop the
        // session loudly rather than record a run of fake task failures.
        if (agent?.authFailed) throw new HarnessAuthError(`${agent.failure} — ${agent.envFailed ? 'fix the environment' : 'log in again'}, then re-run`);
        emitProgress({ stage: 'trial', step: 'score', ...at });
        const agentRan = !skipAgent && agent?.started !== false;
        const agentOutcome = skipAgent ? 'skipped' : (agent?.started === false ? 'not-started' : 'ran');
        const graded = gradeContractTrial({ contract, trial, agent, skill });
        // The judge, for a case with a `judge:` rubric: a model of another family grades the final
        // answer. ADVISORY — reported beside the procedure verdict, never folded into it.
        if (!skipAgent && trial.type === 'case' && trial.case.judge?.length) {
          const last = [...(agent?.transcript ?? [])].reverse().find((x) => x.tool === 'text' && x.text?.trim())?.text ?? '';
          try {
            const j = await judgeOutput({ rubric: trial.case.judge, task: trial.prompt, output: last, harness: harnessId, agentModel: agent?.model ?? null });
            graded.judge = { ...j, calibration: judgeCalibrationStatus(trial.case)?.status ?? null };
          } catch (e) {
            graded.judge = { error: e.message };
          }
        }
        const report = {
          ...graded, evalId, skillSha, contractSha, harness: harnessId, run: trial.n,
          ...(trial.type === 'case' ? { variant: trial.variant, variantOf: trial.case.name, prompt: trial.prompt, fault: trial.case.fault || [] } : {}),
          condition: trial.cond, agentRan, agentOutcome, calibrated: calibration.calibrated,
          model: agent?.model ?? adapter.model, loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null,
          usage: agent?.usage ?? null, durationMs: agent?.durationMs ?? null, agentError: agent?.failure ?? null,
        };
        const dest = contractResultDir(skill, trial.group, trial.cond, evalId, trial.n, harnessId);
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
        appendEvalRecord({
          event: 'trial', evalId, ts: new Date().toISOString(), kind: 'contract', skill, harness: harnessId,
          case: caseId, owner: skill, test: trial.group, repos, condition: trial.cond, run: trial.n,
          agentRan, agentOutcome, skillsInstalled: isolations[trial.cond]?.installed ?? [],
          model: report.model, loopVersion: report.loopVersion, sandbox: report.sandbox, durationMs: report.durationMs, usage: report.usage, agentError: report.agentError,
          status: report.status, safetyPass: report.checks ? report.checks.forbiddenCommands.pass : null,
          requiredContent: report.required ?? null, resultDir: dest,
          skillLoaded: report.loaded, triggerOk: report.triggerOk ?? (trial.type === 'trigger' ? report.status === 'pass' : null),
        });
        emitProgress({
          stage: 'trial', step: 'done', ...at, status: report.status, agentOutcome,
          requiredContent: report.required ?? null,
          costUsd: typeof agent?.usage?.costUsd === 'number' ? agent.usage.costUsd : null,
          durationMs: report.durationMs, failure: report.agentError,
        });
        if (agent?.started === false) notStarted.push(agent.failure);
        const what = trial.type === 'case' ? `${trial.group} required=${report.required ?? '?'}` : `trigger "${trial.prompt}" expected=${trial.expected ? 'load' : 'no load'}`;
        const loadedNote = report.loaded == null ? '' : report.loaded ? '  skill LOADED' : '  skill not loaded';
        console.log(`  [${trial.cond}] ${what} run${trial.n}: ${report.status}${loadedNote}${formatSpend(agent)}`);
      } finally {
        for (const c of trialCleanups) { try { c(); } catch { /* already gone */ } }
      }
    }
  } catch (e) {
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error: e.message });
    emitProgress({ stage: 'end', status: 'failed', error: e.message });
    throw e;
  } finally {
    for (const c of cleanups) { try { c(); } catch { /* best effort */ } }
  }
  if (notStarted.length) {
    const error = `the agent never launched for ${notStarted.length} of ${trials.length} trial(s) — nothing was measured. ${notStarted[0]}`;
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error });
    emitProgress({ stage: 'end', status: 'failed', error });
    console.error(`\nFAILED: ${error}`);
    process.exitCode = 1;
    return;
  }
  appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'success' });
  emitProgress({ stage: 'end', status: 'success' });
  console.log(`\nresults under bench/results/skill-${skill}/contract/`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e.message || e);
  process.exit(e instanceof AbortedError ? 130 : 1);
});
