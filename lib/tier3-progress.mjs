/**
 * tier3-progress.mjs — the live, step-level state of ONE Tier-3 run.
 *
 * Why this exists: a Tier-3 run is six or more live agent invocations of several minutes each,
 * and the bench scripts print ONE line per trial, after it finishes. For the whole of a trial —
 * which is nearly the whole of the run — nothing on any screen changed. A lift run of a skill
 * that was two minutes into its first agent call was reported by a human as "just failed, and I
 * don't know why", because the queue entry said `running`, the Evaluation tab said `incomplete`
 * (it had a plan and no trials), and neither said what was actually happening. Silence read as
 * failure, which is the same failure the eval log's up-front plan was written to prevent, one
 * layer up.
 *
 * The mechanism is a side channel on the child's STDOUT: the bench scripts emit one line per
 * step, prefixed `::progress ` and carrying a JSON event, and tier3-runner parses those lines out
 * of the stream it already captures. Everything else about the run — the eval log, the
 * verification files, the exit code — is untouched. Three properties are deliberate:
 *
 *   - It is OFF unless asked for (`BENCH_PROGRESS_STREAM=1`), so `node bench/run-skill-test.mjs`
 *     at a terminal prints what it always printed. tier3-runner sets the variable.
 *   - The events are FACTS about where the script is, never predictions. No step carries an ETA:
 *     what the UI can say is "agent running, 2m 14s so far", which is true, rather than "about
 *     1m left", which is the flat per-trial guess this project keeps deleting.
 *   - `applyProgress` is a pure reducer over those events, so the state written to the run record
 *     and the state a test builds from the same events cannot disagree.
 */

export const PROGRESS_PREFIX = '::progress ';

/** Trial statuses that mean the trial will not change again. */
export const TERMINAL_TRIAL_STATUSES = new Set(['pass', 'fail', 'kept', 'skipped', 'not-started']);

/**
 * Emit one event from a bench script. Silent unless the stream was asked for, so the CLI's own
 * output is unchanged for a human at a terminal.
 */
export function emitProgress(event, { stream = process.stdout, enabled = process.env.BENCH_PROGRESS_STREAM === '1' } = {}) {
  if (!enabled) return false;
  stream.write(`${PROGRESS_PREFIX}${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
  return true;
}

/** The event on a captured stdout line, or null for an ordinary line. Malformed markers are
 *  ordinary lines: a half-written JSON must not take the whole log capture down with it. */
export function parseProgressLine(line) {
  if (typeof line !== 'string' || !line.startsWith(PROGRESS_PREFIX)) return null;
  try {
    const ev = JSON.parse(line.slice(PROGRESS_PREFIX.length));
    return ev && typeof ev === 'object' && typeof ev.stage === 'string' ? ev : null;
  } catch {
    return null;
  }
}

export function emptyProgress() {
  return {
    // starting | preflight | plan | isolate | trial | end
    stage: 'starting',
    detail: null,
    plan: null,
    // The step the script is on RIGHT NOW: { condition, case, run, step, stepStartedAt } for a
    // trial, { condition, skill } while isolating, null once the run has ended.
    current: null,
    trials: [],
    planned: null,
    completed: 0,
    // The most recent ordinary output line — the script's own words about what just happened.
    lastLine: null,
    status: null,
    error: null,
    updatedAt: null,
  };
}

export function trialKey({ condition, case: caseId, run }) {
  return `${condition}::${caseId ?? ''}::${run}`;
}

/**
 * The full list of trials a plan implies, in the order the scripts run them: condition-major,
 * then case, then run number. Rendered as `todo` rows up front so the reader sees the whole shape
 * of the run — "6 trials, this is the first" — rather than rows appearing one at a time.
 */
function expandPlan(plan) {
  const out = [];
  for (const condition of plan.conditions ?? []) {
    for (const caseId of plan.cases?.length ? plan.cases : [null]) {
      for (let run = 1; run <= (plan.runs ?? 1); run++) {
        out.push({
          key: trialKey({ condition, case: caseId, run }),
          condition, case: caseId, run,
          status: 'todo', step: null, agentOutcome: null,
          startedAt: null, stepStartedAt: null, endedAt: null,
          requiredContent: null, costUsd: null, durationMs: null, failure: null,
        });
      }
    }
  }
  return out;
}

/** Reduce one event into the state. Returns a NEW object; the previous one is not mutated. */
export function applyProgress(prev, ev) {
  const base = prev ?? emptyProgress();
  const ts = ev.ts ?? new Date().toISOString();
  const s = { ...base, trials: base.trials.map((t) => ({ ...t })), updatedAt: ts };

  switch (ev.stage) {
    case 'preflight':
      s.stage = 'preflight';
      s.detail = ev.detail ?? null;
      break;

    case 'plan':
      s.stage = 'plan';
      s.plan = {
        kind: ev.kind ?? null,
        harness: ev.harness ?? null,
        conditions: Array.isArray(ev.conditions) ? ev.conditions : [],
        cases: Array.isArray(ev.cases) ? ev.cases : [],
        runs: Number(ev.runs) || 1,
        skipAgent: !!ev.skipAgent,
        calibrated: ev.calibrated ?? null,
      };
      s.trials = expandPlan(s.plan);
      s.planned = s.trials.length;
      s.completed = 0;
      s.detail = null;
      break;

    case 'isolate':
      s.stage = 'isolate';
      s.current = { condition: ev.condition ?? null, skill: ev.skill ?? null, stepStartedAt: ts };
      break;

    case 'case-skipped': {
      // A probe whose repo is not checked out. Its trials will never run; they are closed out as
      // `skipped` so the run can still reach completed === planned, and the reason is kept.
      for (const t of s.trials) {
        if (t.case === ev.case && !TERMINAL_TRIAL_STATUSES.has(t.status)) {
          t.status = 'skipped'; t.step = 'done'; t.endedAt = ts; t.failure = ev.reason ?? null;
        }
      }
      break;
    }

    case 'trial': {
      s.stage = 'trial';
      const key = trialKey(ev);
      let t = s.trials.find((x) => x.key === key);
      if (!t) {
        // A trial the plan did not announce (an older script, or no plan event at all). Recorded
        // rather than dropped — the state must never say less than the log does.
        t = {
          key, condition: ev.condition ?? null, case: ev.case ?? null, run: ev.run ?? null,
          status: 'todo', step: null, agentOutcome: null, startedAt: null, stepStartedAt: null,
          endedAt: null, requiredContent: null, costUsd: null, durationMs: null, failure: null,
        };
        s.trials.push(t);
        s.planned = s.trials.length;
      }
      if (ev.step === 'done') {
        t.step = 'done';
        t.endedAt = ts;
        t.agentOutcome = ev.agentOutcome ?? null;
        // A trial whose agent never launched is `not-started`, whatever the scorer said about the
        // untouched tree: a non-start is no measurement, and must not look like a failed one.
        t.status = ev.agentOutcome === 'not-started' ? 'not-started' : (ev.status ?? 'unknown');
        t.requiredContent = ev.requiredContent ?? null;
        t.costUsd = typeof ev.costUsd === 'number' ? ev.costUsd : null;
        t.durationMs = typeof ev.durationMs === 'number' ? ev.durationMs : null;
        t.failure = ev.failure ?? null;
        s.current = null;
      } else {
        t.status = 'active';
        t.step = ev.step ?? null;
        t.startedAt = t.startedAt ?? ts;
        t.stepStartedAt = ts;
        s.current = { condition: t.condition, case: t.case, run: t.run, step: t.step, key, stepStartedAt: ts };
      }
      s.completed = s.trials.filter((x) => TERMINAL_TRIAL_STATUSES.has(x.status)).length;
      break;
    }

    case 'end':
      s.stage = 'end';
      s.status = ev.status ?? null;
      s.error = ev.error ?? null;
      s.current = null;
      break;

    default:
      s.stage = ev.stage;
      if (ev.detail != null) s.detail = ev.detail;
  }
  return s;
}

/** Record an ordinary (non-marker) output line as the run's latest word about itself. */
export function noteOutputLine(prev, line) {
  const text = String(line ?? '').trim();
  if (!text) return prev ?? emptyProgress();
  return { ...(prev ?? emptyProgress()), lastLine: text, updatedAt: new Date().toISOString() };
}

/**
 * The human-readable line tier3-runner writes into the run log in place of the raw marker, so the
 * log reads as a narrative rather than a JSON dump. Returns null for events the script already
 * narrates itself (a finished trial), so nothing is said twice.
 */
export function describeProgress(ev) {
  const at = (e) => `[${e.condition}] ${e.case ? `${e.case} ` : ''}run${e.run}`;
  switch (ev.stage) {
    case 'preflight': return `→ preflight: ${ev.detail ?? 'checking the test and the harness'}`;
    case 'plan': {
      const cases = Array.isArray(ev.cases) ? ev.cases.length : 1;
      const conds = Array.isArray(ev.conditions) ? ev.conditions.length : 2;
      return `→ plan: ${ev.plannedTrials ?? (ev.runs ?? 1) * cases * conds} trial(s) — `
        + `${ev.runs ?? 1} per condition × ${cases} case(s) × ${conds} condition(s)`
        + (ev.harness ? ` on ${ev.harness}` : '');
    }
    case 'isolate':
      return `→ [${ev.condition}] isolating: ${ev.skill ? `only "${ev.skill}" installed` : 'no skills installed'}`;
    case 'case-skipped': return `→ skipping ${ev.case}: ${ev.reason ?? 'not runnable here'}`;
    case 'trial':
      if (ev.step === 'worktree') return `→ ${at(ev)}: cutting a skill-free worktree`;
      if (ev.step === 'agent') return `→ ${at(ev)}: agent running`;
      if (ev.step === 'score') return `→ ${at(ev)}: scoring the diff`;
      return null;
    case 'end': return `→ ${ev.status ?? 'ended'}${ev.error ? `: ${ev.error}` : ''}`;
    default: return ev.detail ? `→ ${ev.stage}: ${ev.detail}` : null;
  }
}

/**
 * What a finished (or in-flight) run adds up to, per condition. This is the "last status" a card
 * shows once the run is over: not the lift verdict — that is readTier3Result's job and needs the
 * verification files — just how many trials passed on each side and what they measurably cost.
 */
export function summarizeProgress(state) {
  const trials = state?.trials ?? [];
  const per = {};
  for (const t of trials) {
    const c = t.condition ?? '?';
    per[c] = per[c] ?? { planned: 0, done: 0, passed: 0, failed: 0, notStarted: 0, skipped: 0 };
    per[c].planned += 1;
    if (TERMINAL_TRIAL_STATUSES.has(t.status)) per[c].done += 1;
    if (t.status === 'pass' || t.status === 'kept') per[c].passed += 1;
    if (t.status === 'fail') per[c].failed += 1;
    if (t.status === 'not-started') per[c].notStarted += 1;
    if (t.status === 'skipped') per[c].skipped += 1;
  }
  const priced = trials.filter((t) => typeof t.costUsd === 'number');
  return {
    planned: trials.length,
    completed: trials.filter((t) => TERMINAL_TRIAL_STATUSES.has(t.status)).length,
    passed: trials.filter((t) => t.status === 'pass' || t.status === 'kept').length,
    failed: trials.filter((t) => t.status === 'fail').length,
    notStarted: trials.filter((t) => t.status === 'not-started').length,
    skipped: trials.filter((t) => t.status === 'skipped').length,
    perCondition: per,
    // Null, not zero, when nothing was priced: a run on a credit-billing harness is not free.
    costUsd: priced.length ? priced.reduce((a, t) => a + t.costUsd, 0) : null,
    durationMs: trials.reduce((a, t) => a + (t.durationMs || 0), 0),
  };
}
