/**
 * tier3-watch.mjs — keep live measurements current without a person remembering to.
 *
 * The free library-eval job can say a skill's Tier-3 evidence went stale; it cannot refresh it,
 * because that costs real agent runs. This job does, under rules that keep spend a decision:
 *
 *   - OFF by default (the scheduler job ships disabled) and spends nothing until
 *     `evaluation.schedule.monthlyInvocations` is set above 0. That is the cap: agent runs per
 *     calendar month, counted the same on every harness (runs are known exactly before they start,
 *     a dollar figure is not — and Kiro bills credits).
 *   - It only QUEUES. The runs go through the same queue, the same runners and the same logs as a
 *     run started by hand, and each entry is marked `trigger: 'schedule'`.
 *   - Most-used skills first, so a small budget goes where the evidence is most used.
 *
 * What counts as owed: a contract-lift result that is missing or was measured against an older
 * skill or contract, and a regression result that is missing or measured against an older skill.
 */

import { REPO_ROOT, BENCH_RESULTS_DIR } from './paths.mjs';
import { listSkills, evalDirFor } from './skill-locator.mjs';
import { getConfig } from './config.mjs';
import { BLOCKED_MESSAGES, resolveRunner } from './providers/runner.mjs';

export function scheduleSettings(config = getConfig()) {
  const s = config.evaluation?.schedule ?? {};
  return {
    monthlyInvocations: Math.max(0, Number(s.monthlyInvocations) || 0),
    runsPerCondition: Math.max(1, Math.min(10, Number(s.runsPerCondition) || 3)),
    maxEntriesPerRun: Math.max(1, Number(s.maxEntriesPerRun) || 2),
    kinds: Array.isArray(s.kinds) && s.kinds.length ? s.kinds : ['contract', 'regression'],
  };
}

/** Agent runs this month's SCHEDULED queue entries made (or will make). */
export function scheduledInvocationsThisMonth(entries, now = new Date()) {
  const month = now.toISOString().slice(0, 7);
  return entries
    .filter((e) => e.trigger === 'schedule' && String(e.enqueuedAt || '').startsWith(month) && e.status !== 'cancelled')
    .reduce((a, e) => a + (e.invocations || 0), 0);
}

/**
 * Which (skill, kind) pairs are owed a run, most-used first. Pure: every fact comes in as data.
 * @param {Array<{ skill, uses, contract: { measured, stale } | null, regression: { measured, stale } | null, cost: { contract, regression } }>} rows
 */
export function owedRuns(rows, { kinds = ['contract', 'regression'] } = {}) {
  const out = [];
  const ordered = [...rows].sort((a, b) => (b.uses ?? 0) - (a.uses ?? 0) || a.skill.localeCompare(b.skill));
  for (const r of ordered) {
    for (const kind of kinds) {
      const state = r[kind];
      if (!state) continue; // nothing to measure with (e.g. no contract)
      if (state.measured && !state.stale) continue;
      out.push({ skill: r.skill, kind, reason: state.measured ? 'stale' : 'never measured', invocations: r.cost?.[kind] ?? null, uses: r.uses ?? 0 });
    }
  }
  return out;
}

/** Take owed runs in order while they fit the remaining budget, up to `max` entries. */
export function pickWithinBudget(owed, { remaining, max }) {
  const picked = [];
  let left = remaining;
  for (const o of owed) {
    if (picked.length >= max) break;
    if (o.invocations == null || o.invocations > left) continue;
    picked.push(o);
    left -= o.invocations;
  }
  return { picked, remainingAfter: left };
}

/** Gather the facts owedRuns needs, from disk. Separate from the decision so the rule is testable. */
export async function gatherRows({ runs }) {
  const { skillUsageSummary } = await import('./skill-usage-history.mjs');
  const { skillContentHash, readTier3Result } = await import('./skill-eval.mjs');
  const { discoverContract, discoverProbes } = await import('../bench/lib/discover.mjs');
  const { readContractResult } = await import('../bench/lib/contract-result.mjs');
  const { planContractRun } = await import('../bench/run-contract-lift.mjs');
  const { PROBES_DIR } = await import('./paths.mjs');
  const usage = await skillUsageSummary().catch(() => ({ bySkill: {} }));
  const probes = discoverProbes(PROBES_DIR).specs.length;
  const rows = [];
  for (const { name: skill, dir } of listSkills()) {
    const sha = skillContentHash(dir);
    const { contract } = discoverContract(evalDirFor(dir));
    let contractState = null;
    if (contract) {
      const r = readContractResult(skill, { skillSha: sha, resultsRoot: BENCH_RESULTS_DIR });
      contractState = { measured: !!r?.cases?.length, stale: !!r?.summary?.stale };
    }
    const t3 = readTier3Result(skill);
    const regressionState = { measured: !!t3?.regressionMeasured, stale: !!(t3?.regression?.measuredSkillSha && t3.regression.measuredSkillSha !== sha) };
    rows.push({
      skill, uses: usage.bySkill?.[skill]?.sessions ?? 0,
      contract: contractState, regression: regressionState,
      cost: { contract: contract ? planContractRun(contract, { runs }).length : null, regression: probes * 2 * runs },
    });
  }
  return rows;
}

/**
 * The job. Returns what it decided, always — including "nothing, the budget is 0" — so a run that
 * did nothing says why rather than looking like a broken job.
 */
export async function runTier3Watch({ log = () => {}, config = getConfig(), deps = {} } = {}) {
  const settings = scheduleSettings(config);
  const { loadQueue, addEntries, startQueue, queueLoopActive } = deps.queue ?? await import('./eval-queue.mjs');
  const q = loadQueue();
  const used = scheduledInvocationsThisMonth(q.entries);
  const remaining = Math.max(0, settings.monthlyInvocations - used);
  if (!settings.monthlyInvocations) {
    log('evaluation.schedule.monthlyInvocations is 0 — scheduled Tier-3 runs are off; nothing queued');
    return { queued: [], owed: null, budget: 0, used, reason: 'off' };
  }
  const runner = resolveRunner('agent', config);
  if (runner.kind === 'blocked') {
    log(`${BLOCKED_MESSAGES[runner.reason]} Nothing queued`);
    return { queued: [], owed: null, budget: settings.monthlyInvocations, used, reason: runner.reason };
  }
  const rows = deps.rows ?? await gatherRows({ runs: settings.runsPerCondition });
  const owed = owedRuns(rows, { kinds: settings.kinds });
  const inFlight = new Set(q.entries.filter((e) => e.status === 'queued' || e.status === 'running').map((e) => `${e.skill}::${e.kind}`));
  const candidates = owed.filter((o) => !inFlight.has(`${o.skill}::${o.kind}`));
  const { picked, remainingAfter } = pickWithinBudget(candidates, { remaining, max: settings.maxEntriesPerRun });
  for (const p of picked) {
    addEntries({ skills: [p.skill], kind: p.kind, runs: settings.runsPerCondition, invocations: p.invocations, trigger: 'schedule' });
    log(`queued ${p.kind} for ${p.skill} (${p.reason}, ${p.invocations} run(s), used by ${p.uses} session(s))`);
  }
  if (picked.length && !queueLoopActive()) {
    startQueue({ confirmed: true }).catch((e) => log(`queue failed to start: ${e.message}`));
  }
  return { queued: picked, owed: owed.length, budget: settings.monthlyInvocations, used, remaining: remainingAfter };
}
