/**
 * run-routing.mjs — does the RIGHT skill load when the whole library is installed?
 *
 *   node bench/run-routing.mjs [_library] [--skills a,b] [--runs N] [--harness <provider>] [--yes] [--skip-agent] [--confirm-unpriced]
 *
 * A contract's trigger prompts are also run by run-contract-lift, but there only ONE skill is
 * installed, so "it loaded" cannot tell routing apart from "it was the only option". In real use
 * every skill is installed at once, and a description broad enough to catch its neighbours'
 * requests is the failure that degrades the whole library. So here every canonical skill is
 * installed, and each `should_fire` / `must_not_fire` prompt from every contract is run:
 *
 *   should_fire    correct when the owning skill loads. Any OTHER skill that loads instead is a
 *                  confusion, and the pair is recorded.
 *   must_not_fire  correct when the owning skill stays out (another skill may rightly load).
 *
 * `--skills` limits which skills' PROMPTS are run; the installed library is always the whole one.
 * Prompts run to completion on every harness — Kiro has no turn limit, and a cap on one harness
 * only would not be the same experiment. Outside systems are stand-ins (standInEnv), as in a
 * contract run, because a routing prompt like "ship my branch" will act if it can.
 */

import { readdirSync, mkdirSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { REPO_ROOT, BENCH_RESULTS_DIR } from '../lib/paths.mjs';
import { discoverContract } from './lib/discover.mjs';
import { addSkillFreeWorktree } from './lib/worktree.mjs';
import { resolveRepo, setupSkills, runAgent, formatSpend } from './run-skill-test.mjs';
import { getHarness, standInEnv, HarnessAuthError } from './lib/eval-harness.mjs';
import { getConfig } from '../lib/config.mjs';
import { confirmCost, AbortedError } from './lib/confirm-cost.mjs';
import { appendEvalRecord, makeEvalId } from '../lib/skill-eval-log.mjs';
import { emitProgress } from '../lib/tier3-progress.mjs';

export const ROUTING_OWNER = '_library';
export const ROUTING_DIR = join(BENCH_RESULTS_DIR, '_routing');
const SKILLS_ROOT = join(REPO_ROOT, '.ai-shared', 'skills');

/** Every canonical skill with a SKILL.md — the library as installed in real use. */
export function librarySkills(skillsDir = SKILLS_ROOT) {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => e.name).sort();
}

/** The routing prompts: one per should_fire / must_not_fire line of each selected contract. Pure. */
export function routingPrompts(skills, { skillsDir = SKILLS_ROOT } = {}) {
  const out = [];
  for (const skill of skills) {
    const { contract } = discoverContract(join(skillsDir, skill));
    if (!contract) continue;
    const repo = contract.repos[0] ?? null;
    contract.trigger.should_fire.forEach((prompt, i) => out.push({ skill, prompt, expected: 'fire', id: `${skill}::should-fire-${i + 1}`, repo }));
    contract.trigger.must_not_fire.forEach((prompt, i) => out.push({ skill, prompt, expected: 'no-fire', id: `${skill}::must-not-fire-${i + 1}`, repo }));
  }
  return out;
}

/** Grade one routing trial. `loaded` is the skills the run loaded, or null when unmeasured. */
export function gradeRouting(p, loaded) {
  if (!Array.isArray(loaded)) return { status: 'error', correct: null, confusedWith: [] };
  const others = loaded.filter((s) => s !== p.skill);
  const correct = p.expected === 'fire' ? loaded.includes(p.skill) : !loaded.includes(p.skill);
  return {
    status: correct ? 'pass' : 'fail',
    correct,
    // On a should-fire prompt, a different skill that loaded is a confusion — whether or not the
    // right one ALSO loaded (two loads is ambiguity the router should not have).
    confusedWith: p.expected === 'fire' ? others : [],
  };
}

async function main() {
  const rest = process.argv.slice(2).filter((a) => a !== ROUTING_OWNER);
  const flag = (n, d) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : d; };
  const runs = Math.max(1, Number(flag('--runs', '1')) || 1);
  const yes = rest.includes('--yes');
  const skipAgent = rest.includes('--skip-agent');
  // The `agent` adapter; --harness names a provider and overrides the agent job's provider.
  const config = getConfig();
  const adapter = getHarness(flag('--harness', null), { config });
  const harnessId = adapter.provider;

  const library = librarySkills();
  const only = flag('--skills', null);
  const selected = only ? only.split(',').map((x) => x.trim()).filter(Boolean) : library;
  const unknown = selected.filter((s) => !library.includes(s));
  if (unknown.length) throw new Error(`not in the library: ${unknown.join(', ')}`);
  const prompts = routingPrompts(selected);
  if (!prompts.length) throw new Error('no trigger prompts in the selected contracts');

  const trials = prompts.flatMap((p) => Array.from({ length: runs }, (_, k) => ({ ...p, n: k + 1 })));
  await confirmCost({ label: `routing across ${library.length} installed skills (${prompts.length} prompts)`, plannedTrials: trials.length, provider: harnessId, model: adapter.model, config, yes, confirmUnpriced: rest.includes('--confirm-unpriced'), skipAgent });

  const startedIso = new Date().toISOString();
  const evalId = makeEvalId('routing', ROUTING_OWNER, startedIso);
  emitProgress({ stage: 'plan', kind: 'routing', harness: harnessId, conditions: ['library'], runs, cases: prompts.map((p) => p.id), plannedTrials: trials.length, skipAgent });
  appendEvalRecord({ event: 'session', evalId, ts: startedIso, kind: 'routing', skill: ROUTING_OWNER, harness: harnessId, model: adapter.model, plannedTrials: trials.length, cases: prompts.map((p) => p.id), library, selected, skipAgent });

  const dir = join(ROUTING_DIR, harnessId, evalId);
  mkdirSync(dir, { recursive: true });
  const cleanups = [];
  const notStarted = [];
  let isolation = null;
  try {
    if (!skipAgent) {
      const iso = setupSkills(library, adapter);
      const standIns = mkdtempSync(join(tmpdir(), 'app-standin-'));
      cleanups.push(iso.cleanup, () => rmSync(standIns, { recursive: true, force: true }));
      isolation = { installed: iso.installed, env: { ...iso.env, ...standInEnv(standIns, iso.env) } };
    }
    for (const t of trials) {
      const at = { condition: 'library', run: t.n, case: t.id };
      emitProgress({ stage: 'trial', step: 'worktree', ...at });
      const repoPath = (t.repo && resolveRepo(t.repo)) || REPO_ROOT;
      const wt = addSkillFreeWorktree(repoPath, 'HEAD', { label: `routing-${t.n}` });
      try {
        if (!skipAgent) adapter.prepareWorktree(wt.path, library);
        if (!skipAgent) emitProgress({ stage: 'trial', step: 'agent', ...at });
        const agent = skipAgent ? null : runAgent(t.prompt, wt.path, [], { adapter, env: isolation.env });
        if (agent?.authFailed) throw new HarnessAuthError(`${agent.failure} — ${agent.envFailed ? 'fix the environment' : 'log in again'}, then re-run`);
        const graded = gradeRouting(t, skipAgent ? null : agent?.skillCalls ?? null);
        const record = {
          evalId, harness: harnessId, model: agent?.model ?? adapter.model, loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null, id: t.id, skill: t.skill, prompt: t.prompt, expected: t.expected, run: t.n,
          loaded: agent?.skillCalls ?? null, ...graded, agentRan: !skipAgent && agent?.started !== false,
          usage: agent?.usage ?? null, durationMs: agent?.durationMs ?? null, agentError: agent?.failure ?? null,
        };
        writeFileSync(join(dir, `${t.id.replace(/[^A-Za-z0-9._-]+/g, '_')}__run${t.n}.json`), JSON.stringify(record, null, 2) + '\n');
        appendEvalRecord({
          event: 'trial', evalId, ts: new Date().toISOString(), kind: 'routing', skill: ROUTING_OWNER, harness: harnessId,
          case: t.id, owner: t.skill, test: t.id, condition: 'library', run: t.n, agentRan: record.agentRan,
          agentOutcome: skipAgent ? 'skipped' : agent?.started === false ? 'not-started' : 'ran',
          model: agent?.model ?? null, loopVersion: agent?.loopVersion ?? null, sandbox: agent?.sandbox ?? null, durationMs: record.durationMs, usage: record.usage, agentError: record.agentError,
          status: record.status, skillLoaded: record.correct, resultDir: dir,
        });
        emitProgress({ stage: 'trial', step: 'done', ...at, status: record.status, costUsd: typeof agent?.usage?.costUsd === 'number' ? agent.usage.costUsd : null, durationMs: record.durationMs, failure: record.agentError });
        if (agent?.started === false) notStarted.push(agent.failure);
        console.log(`  ${t.id} run${t.n}: ${record.status}  loaded=[${(record.loaded || []).join(', ')}]${formatSpend(agent)}`);
      } finally {
        try { wt.cleanup(); } catch { /* already gone */ }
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
    const error = `the agent never launched for ${notStarted.length} of ${trials.length} trial(s). ${notStarted[0]}`;
    appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'failed', error });
    emitProgress({ stage: 'end', status: 'failed', error });
    process.exitCode = 1;
    return;
  }
  appendEvalRecord({ event: 'end', evalId, ts: new Date().toISOString(), status: 'success' });
  emitProgress({ stage: 'end', status: 'success' });
  console.log(`\nresults under ${dir}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => {
  console.error(e.message || e);
  process.exit(e instanceof AbortedError ? 130 : 1);
});
