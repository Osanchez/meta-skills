/**
 * runProgressModel.js — the pure half of RunProgress.jsx: turning a Tier-3 run record's `progress`
 * (written by lib/tier3-runner.mjs from the bench script's step markers) into the rows the step
 * tree draws, the one-line "where is it", and the per-arm tally. No React here, so Node can test
 * the shape the panel renders without a DOM — the same split evalTerms.js has with the Evals view.
 *
 * Nothing in this file predicts. "Agent running for 2m 14s" is a fact about the past; how much
 * longer is not known, and no row says otherwise.
 */

export const STEP_LABEL = {
  worktree: 'setting up a clean repo copy with no skills',
  agent: 'agent running',
  score: 'scoring the changes',
};

/** Trial statuses that will not change again. Mirrors TERMINAL_TRIAL_STATUSES in lib/tier3-progress.mjs. */
export const TERMINAL = new Set(['pass', 'fail', 'kept', 'skipped', 'not-started']);

/** `2m 14s`, `45s`, `1h 03m`. */
export function fmtElapsed(ms) {
  if (ms == null || Number.isNaN(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** `$1.23`, or `$0.0040` where rounding to cents would render a real cost as free. */
export function usd(n) {
  if (typeof n !== 'number') return null;
  return n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

/** What one condition's arm means, in words a reader who has not read the runner can use. */
export function conditionLabel(cond, skill) {
  if (cond === 'noskill') return { name: 'Without the skill', how: 'no skills installed' };
  if (cond === 'skill') return { name: 'With the skill', how: `only "${skill}" installed` };
  return { name: cond, how: '' };
}

/** How one finished trial reads on its row. */
export function trialResult(t) {
  if (t.status === 'not-started') return { tone: 'text-bad', text: `agent never launched${t.failure ? ` — ${t.failure}` : ''}` };
  if (t.status === 'skipped') return { tone: 'text-warn', text: `skipped${t.failure ? ` — ${t.failure}` : ''}` };
  if (t.status === 'kept') return { tone: 'text-muted', text: 'kept from an earlier session (--resume)' };
  const bits = [];
  if (t.requiredContent) bits.push(`content ${t.requiredContent}`);
  if (typeof t.costUsd === 'number') bits.push(usd(t.costUsd));
  if (t.durationMs) bits.push(fmtElapsed(t.durationMs));
  if (t.agentOutcome === 'skipped') bits.push('setup check only, no agent ran');
  return {
    tone: t.status === 'pass' ? 'text-ok' : t.status === 'fail' ? 'text-bad' : 'text-muted',
    text: `${t.status}${bits.length ? ` · ${bits.join(' · ')}` : ''}`,
  };
}

/**
 * Per-condition tally of a run's trials. Same arithmetic as summarizeProgress in
 * lib/tier3-progress.mjs, kept tiny here because that module is Node-side.
 */
export function tallyTrials(trials = []) {
  const per = {};
  for (const t of trials) {
    const c = t.condition ?? '?';
    per[c] = per[c] ?? { planned: 0, done: 0, passed: 0, notStarted: 0 };
    per[c].planned += 1;
    if (TERMINAL.has(t.status)) per[c].done += 1;
    if (t.status === 'pass' || t.status === 'kept') per[c].passed += 1;
    if (t.status === 'not-started') per[c].notStarted += 1;
  }
  const priced = trials.filter((t) => typeof t.costUsd === 'number');
  return {
    perCondition: per,
    completed: trials.filter((t) => TERMINAL.has(t.status)).length,
    planned: trials.length,
    // Null, never zero, when nothing was priced: a run on a credit-billing harness is not free.
    costUsd: priced.length ? priced.reduce((a, t) => a + t.costUsd, 0) : null,
  };
}

/**
 * Turn the record's `progress` into the rows the tree draws: preflight → plan → one group per
 * condition (its trials nested) → finish.
 *
 * `entryRunning` is the QUEUE's view: the child can have exited (record `success`) while the
 * queue is still reading its cost back from the eval log, and that gap has to read as a step too,
 * or the tree says "done" while the card above it still says "running".
 */
export function buildSteps(run, { skill, entryRunning = true } = {}) {
  const p = run?.progress ?? { stage: 'starting', trials: [], plan: null, current: null };
  const stage = p.stage ?? 'starting';
  const recordFailed = run?.status === 'failed' || p.status === 'failed';
  const childExited = !!run?.status && run.status !== 'running';
  // A finished record that carries no progress at all predates step recording. It is over, so
  // nothing in it is "active"; the plan row says no plan was announced rather than "not yet".
  const stageRank = childExited && !run?.progress ? 4
    : ({ starting: 0, preflight: 1, plan: 2, isolate: 3, trial: 3, end: 4 }[stage] ?? 3);

  const steps = [];
  steps.push({
    id: 'preflight',
    label: 'Preflight',
    detail: stageRank <= 1 ? (p.detail || 'finding the test, checking it is calibrated, checking the harness')
      : 'test found, calibration checked, harness confirmed',
    state: stageRank <= 1 ? (recordFailed ? 'failed' : 'active') : 'done',
  });

  const plan = p.plan;
  steps.push({
    id: 'plan',
    label: 'Plan',
    detail: plan
      ? `${plan.runs} run(s) per condition × ${Math.max(plan.cases?.length ?? 0, 1)} case(s) × ${plan.conditions?.length ?? 2} conditions = ${p.planned ?? p.trials?.length ?? '?'} trial(s)${plan.harness ? ` on ${plan.harness}` : ''}${plan.calibrated === false ? '. The test is UNCALIBRATED, so its lift will not be a number' : ''}`
      : stageRank < 2 ? 'not announced yet' : 'this run did not record a plan',
    state: plan ? 'done' : stageRank < 2 ? 'todo' : (recordFailed ? 'failed' : 'warn'),
  });

  // Conditions come from the plan when there is one; from the trials seen when there is not; and
  // are the two the runner always uses when nothing has been said yet, so the tree has its shape
  // from the first second rather than growing rows as the run reaches them.
  const seen = [...new Set((p.trials ?? []).map((t) => t.condition))];
  const conditions = plan?.conditions?.length ? plan.conditions : seen.length ? seen : ['noskill', 'skill'];

  for (const cond of conditions) {
    const { name, how } = conditionLabel(cond, skill);
    const trials = (p.trials ?? []).filter((t) => t.condition === cond);
    const isolating = stage === 'isolate' && p.current?.condition === cond;
    const anyActive = trials.some((t) => t.status === 'active');
    const allDone = trials.length > 0 && trials.every((t) => TERMINAL.has(t.status));
    const anyNotStarted = trials.some((t) => t.status === 'not-started');
    let state = 'todo';
    if (isolating || anyActive) state = 'active';
    else if (allDone) state = anyNotStarted ? 'failed' : 'done';
    if (recordFailed && state === 'active') state = 'failed';
    steps.push({
      id: `cond:${cond}`,
      label: name,
      detail: isolating ? `preparing a separate setup with ${how}` : how,
      state,
      children: trials.map((t) => {
        const label = plan?.cases?.length > 1 && t.case ? `${t.case} · run ${t.run}` : `run ${t.run}${plan?.runs ? ` of ${plan.runs}` : ''}`;
        if (t.status === 'active') {
          return { id: t.key, label, state: recordFailed ? 'failed' : 'active', step: t.step, stepStartedAt: t.stepStartedAt, detail: STEP_LABEL[t.step] ?? t.step ?? 'starting' };
        }
        if (TERMINAL.has(t.status)) {
          const r = trialResult(t);
          return { id: t.key, label, state: t.status === 'not-started' ? 'failed' : t.status === 'skipped' ? 'warn' : 'done', detail: r.text, tone: r.tone };
        }
        return { id: t.key, label, state: 'todo', detail: '' };
      }),
    });
  }

  steps.push({
    id: 'finish',
    label: 'Finish',
    detail: childExited && entryRunning ? 'run ended, reading its cost back from the eval log'
      : run?.status === 'success' ? 'end record written, cost read back'
        : run?.status === 'failed' ? (run.error || p.error || 'the run failed')
          : stage === 'end' ? (p.status === 'failed' ? (p.error || 'failed') : 'writing the end record')
            : 'writes an end record, then reads the cost back from the eval log',
    state: run?.status === 'failed' ? 'failed'
      : childExited ? (entryRunning ? 'active' : 'done')
        : stage === 'end' ? (p.status === 'failed' ? 'failed' : 'active') : 'todo',
  });

  return steps;
}

/** The one-line "where is it" a header or a table cell can show. */
export function currentStepLabel(run, now = Date.now()) {
  const p = run?.progress;
  if (!p) return 'starting';
  if (run?.status && run.status !== 'running') return 'reading the cost back';
  const cur = p.current;
  if (p.stage === 'trial' && cur) {
    const of = p.plan?.runs ? ` of ${p.plan.runs}` : '';
    const since = cur.stepStartedAt ? ` for ${fmtElapsed(now - Date.parse(cur.stepStartedAt))}` : '';
    return `[${cur.condition}] run ${cur.run}${of} · ${STEP_LABEL[cur.step] ?? cur.step}${since}`;
  }
  if (p.stage === 'isolate' && cur) return `setting up the ${cur.condition} side`;
  if (p.stage === 'end') return p.status === 'failed' ? 'failed' : 'finishing';
  if (p.stage === 'plan') return 'planned, starting the first side';
  return p.detail || p.stage || 'starting';
}
