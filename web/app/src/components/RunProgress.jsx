/**
 * RunProgress — what a Tier-3 run is doing RIGHT NOW, and what the last one did.
 *
 * Why this exists: a lift run is six live agent calls of several minutes each, and until this the
 * only thing on screen for the whole of it was the word `running` and a link to another page,
 * where the same run read as `incomplete`. Silence for twenty minutes reads as failure — a
 * lift run two minutes into its FIRST trial was reported as "just failed, and I don't know why".
 *
 * What it shows is what the bench script has actually SAID (lib/tier3-progress.mjs): which trial,
 * which step inside it, since when, and its own latest output line. Nothing here predicts. There is
 * no ETA and no "about 3 minutes left" — the flat per-trial figure that would need is the guess
 * this app keeps deleting. "Agent running for 2m 14s" is a fact; how much longer is not known.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { Pill } from './ui.jsx';
import { HarnessBadge } from './HarnessBadge.jsx';
import { useNow, useRunProgress } from '../hooks/useRunProgress.js';
import { fmtElapsed, usd, tallyTrials, buildSteps, currentStepLabel, conditionLabel } from '../runProgressModel.js';
import { formatTimestamp } from '../time.js';

export function Spinner({ className = '' }) {
  return (
    <span aria-label="in progress" role="status"
      className={`inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-accent border-t-transparent ${className}`} />
  );
}

/** The mark before a step: spinner while it runs, tick / cross once it has, a hollow dot before. */
function Mark({ state }) {
  if (state === 'active') return <Spinner />;
  if (state === 'done') return <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center text-[11px] leading-none text-ok">✓</span>;
  if (state === 'failed') return <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center text-[11px] leading-none text-bad">✗</span>;
  if (state === 'warn') return <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center text-[11px] leading-none text-warn">!</span>;
  return <span className="inline-block h-3 w-3 shrink-0 rounded-full border border-hair-strong" />;
}

/**
 * The run's own log, fetched only when asked for. These are agent transcripts and can be large;
 * a panel that loads megabytes to display nothing 95% of the time is its own problem. While the
 * run is live, an open log refreshes itself so it does not freeze at the moment it was opened.
 */
export function RunLogToggle({ runId, live = false }) {
  const [log, setLog] = useState(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);

  const fetchLog = async () => {
    if (!runId) return;
    setLoading(true);
    try { setLog((await api.runLog(runId)) ?? '(no log was recorded for this run)'); }
    finally { setLoading(false); }
  };
  useEffect(() => {
    if (!open || !live) return undefined;
    const t = setInterval(fetchLog, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, live, runId]);

  if (!runId) return null;
  return (
    <>
      <button className="btn shrink-0 !py-0.5 text-[11px]" disabled={loading}
        onClick={() => { if (open) setOpen(false); else { setOpen(true); if (log == null) fetchLog(); } }}>
        {loading && !open ? 'loading…' : open ? 'hide log' : 'run log'}
      </button>
      {open && (
        <pre className="mt-2 max-h-72 w-full overflow-auto rounded bg-panel-solid p-2 text-[10px] leading-relaxed text-muted">
          {log ?? 'loading…'}
        </pre>
      )}
    </>
  );
}

function StepRow({ step, now, depth = 0 }) {
  const dim = step.state === 'todo';
  return (
    <div>
      <div className={`flex items-start gap-2 text-[11px] leading-relaxed ${depth ? 'pl-5' : ''}`}>
        <span className="mt-[3px]"><Mark state={step.state} /></span>
        <span className={dim ? 'text-muted' : 'text-ink'}>{step.label}</span>
        {step.detail ? (
          <span className={`min-w-0 break-words ${step.tone ?? 'text-muted'}`}>
            — {step.detail}
            {step.state === 'active' && step.stepStartedAt
              ? <span className="tabular-nums"> · {fmtElapsed(now - Date.parse(step.stepStartedAt))}</span>
              : null}
          </span>
        ) : null}
      </div>
      {step.children?.length ? (
        <div className="mt-0.5 space-y-0.5">
          {step.children.map((c) => <StepRow key={c.id} step={c} now={now} depth={depth + 1} />)}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The live panel for a queue entry that is `running`. `entry` is the queue's row (for runId,
 * startedAt, K); the record and its progress are polled here.
 */
export function RunProgress({ entry, skill }) {
  const run = useRunProgress(entry?.runId, { live: true });
  const now = useNow(1000);
  const startedAt = entry?.startedAt ?? run?.startedAt;
  const steps = buildSteps(run, { skill, entryRunning: true });
  const p = run?.progress;
  const tally = tallyTrials(p?.trials);

  return (
    <div className="well mt-2 border-accent/30 bg-accent-soft/40 p-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-[11px]">
          <Spinner />
          <span className="text-ink">Running</span>
          <HarnessBadge id={p?.plan?.harness ?? entry?.harness} compact />
          <span className="min-w-0 truncate text-muted">· {run ? currentStepLabel(run, now) : (entry?.runId ? 'fetching the run record' : 'waiting for the runner to pick it up')}</span>
        </span>
        <span className="tabular-nums text-[11px] text-muted">
          {tally.planned ? `${tally.completed} of ${tally.planned} trials · ` : ''}
          {startedAt ? `${fmtElapsed(now - Date.parse(startedAt))} elapsed` : ''}
          {tally.costUsd != null ? ` · ${usd(tally.costUsd)} so far` : ''}
        </span>
      </div>

      {tally.planned ? (
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-hair">
          <div className="h-full rounded-full bg-accent transition-all duration-500 ease-spring"
            style={{ width: `${Math.min(100, Math.round((tally.completed / tally.planned) * 100))}%` }} />
        </div>
      ) : null}

      <div className="mt-2 space-y-1">
        {steps.map((s) => <StepRow key={s.id} step={s} now={now} />)}
      </div>

      {p?.lastLine ? (
        <p className="mt-2 truncate font-mono text-[10px] text-muted" title={p.lastLine}>
          <span className="text-ink">latest output</span> · {p.lastLine}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
        <RunLogToggle runId={entry?.runId} live />
        <Link to="/evals" className="text-accent hover:underline">full history on Evaluation →</Link>
      </div>
    </div>
  );
}

/**
 * How the last run of this experiment went, once it is over: per-arm pass counts and cost from
 * the record, with the log a click away. Older records (before progress was recorded) fall back
 * to the queue entry's own fields, and say so rather than showing empty tallies as zeros.
 */
export function RunOutcome({ entry }) {
  const run = useRunProgress(entry?.runId, { live: false });
  const p = run?.progress;
  const tally = tallyTrials(p?.trials);
  const conds = Object.keys(tally.perCondition);
  const took = entry?.startedAt && entry?.endedAt ? fmtElapsed(Date.parse(entry.endedAt) - Date.parse(entry.startedAt)) : null;
  const ended = entry?.endedAt ? formatTimestamp(entry.endedAt) : null;

  return (
    <div className="well mt-2 p-2 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <span className="text-muted">Last run</span>
          <Pill tone={entry.status === 'done' ? 'ok' : entry.status === 'failed' ? 'bad' : 'warn'}>{entry.status}</Pill>
          <HarnessBadge id={p?.plan?.harness ?? entry.harness} />
          <span className="text-muted">
            {ended ? `ended ${ended}` : ''}{took ? ` · took ${took}` : ''}
            {entry.chargeUsd != null ? ` · ${usd(entry.chargeUsd)}` : entry.chargeBasis ? ' · unpriced' : ''}
          </span>
        </span>
        <RunLogToggle runId={entry.runId} />
      </div>
      {conds.length ? (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
          {conds.map((c) => {
            const t = tally.perCondition[c];
            const { name } = conditionLabel(c, entry.skill);
            return (
              <span key={c} className="tabular-nums">
                <span className="text-ink">{name}</span>{' '}
                <span className={t.notStarted ? 'text-bad' : t.passed === t.planned ? 'text-ok' : 'text-muted'}>
                  {t.passed}/{t.planned} passed{t.notStarted ? ` · ${t.notStarted} never launched` : ''}
                </span>
              </span>
            );
          })}
        </div>
      ) : run && !p?.trials?.length ? (
        <p className="mt-1 text-muted">This run is older than step-by-step recording, so there is no count per side here. Its trials are on the Evaluation page.</p>
      ) : null}
      {entry.status === 'done' && entry.chargeBasis && entry.chargeUsd == null ? (
        <p className="mt-1 text-muted">{entry.chargeBasis}</p>
      ) : null}
    </div>
  );
}

/** One line for a table cell: spinner + where the run is. Used by the Dashboard's queue. */
export function RunStepInline({ runId }) {
  const run = useRunProgress(runId, { live: true });
  const now = useNow(1000);
  if (!runId) return null;
  return (
    <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
      <Spinner />
      <span className="truncate">{run ? currentStepLabel(run, now) : 'starting'}</span>
    </span>
  );
}
