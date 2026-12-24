/**
 * MeasurementQueue — the live view of every Tier-3 run, for the Dashboard.
 *
 * It used to have a per-skill half too (`QueueAddForSkill`, on a skill's Tests tab) offering to
 * measure a skill "later, instead of now", with its own trial-count field beside the two run-now
 * buttons. That half is gone. Nobody wants a measurement to happen later; what the queue is
 * actually for is that runs are strictly SEQUENTIAL — parallel Tier-3 runs contend on worktrees and
 * blur the eval log's session boundaries. So submitting a run from a skill's Tests tab now goes
 * through the queue, and this panel is where you watch it: what is running, what is behind it, what
 * each one cost.
 *
 * It stays GLOBAL for the reason it always was: one queue, one loop, and this is the only place
 * that can stop it. The per-skill cards show only their own entry, read from this same
 * `/api/eval-queue` state, so the two can never disagree.
 */
import { useEffect, useState } from 'react';
import { DataTable } from './DataTable.jsx';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, ErrorNote } from './ui.jsx';
import { RunStepInline } from './RunProgress.jsx';
import { HarnessBadge } from './HarnessBadge.jsx';

/**
 * What this panel is for, in one string, used by both the empty and the populated state.
 *
 * The old text opened with "Runs queued Tier-3 lift measurements sequentially under a hard dollar
 * cap" — an accurate description of the MECHANISM to a reader who already knew what a Tier-3 lift
 * measurement was, and noise to everyone else. The mechanics are still here; they now come after
 * the reason. The cap it named is gone (lib/eval-queue.mjs), and so is the phrase.
 */
const QUEUE_INFO = 'Half of a skill\'s quality score comes from real agent runs: an agent does a task '
  + 'with the skill and again without it, and the difference is the skill\'s lift. These runs cost '
  + 'money and can\'t run side by side, so they all wait in this queue and run one at a time. After '
  + 'each run, the real spend is read from the eval log, and each skill\'s Tests tab uses that history '
  + 'to show its cost per run. Nothing here starts on its own. You add runs from a skill\'s Tests tab, '
  + 'then watch or stop them here.';

const QUEUE_TONE = { queued: 'muted', running: 'accent', done: 'ok', failed: 'bad', skipped: 'warn', interrupted: 'warn' };
const STATUS_TONE = { running: 'accent', paused: 'warn', blocked: 'warn', cancelled: 'muted', done: 'ok' };

/** Shared polling: progress is written to the queue file entry by entry while the loop runs. */
function useQueue() {
  const { data, error, reload } = useApi(() => api.evalQueue(), []);
  const runningNow = data?.queue?.status === 'running';
  useEffect(() => {
    if (!runningNow) return undefined;
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, [runningNow, reload]);
  return { data, error, reload, runningNow };
}

function useAct(reload) {
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState(null);
  const act = (fn) => {
    setBusy(true); setActErr(null);
    Promise.resolve(fn()).then(reload).catch((e) => setActErr(e.message)).finally(() => setBusy(false));
  };
  return { act, busy, actErr };
}

function queueColumns({ busy, act }) {
  return [
    {
      id: 'skill', label: 'Skill', width: 200, filter: 'values', value: (e) => e.skill,
      render: (e) => <Link to={`/assets/skills/${encodeURIComponent(e.skill)}`} onClick={(ev) => ev.stopPropagation()} className="text-accent hover:underline">{e.skill}</Link>,
    },
    {
      // Entries were lift-only when this table was written. Both experiments land here
      // now, and they answer different questions — the row has to say which.
      id: 'experiment', label: 'Experiment', width: 150, filter: 'values', defaultFilter: true, value: (e) => e.kind ?? 'lift',
      title: 'lift: does the skill help its own task? regression: does it hurt unrelated tasks? contract: does it make the agent follow the skill\'s steps? routing: does the right skill load?',
      render: (e) => <span className="text-muted">{e.kind ?? 'lift'} <HarnessBadge id={e.harness} className="ml-1" /></span>,
    },
    { id: 'harness', label: 'Harness', width: 120, defaultHidden: true, filter: 'values', value: (e) => e.harness ?? null },
    { id: 'k', label: 'K', width: 60, filter: 'range', title: 'Runs per side (with the skill, and without it).', value: (e) => e.runs ?? null, className: 'tabular-nums' },
    {
      id: 'status', label: 'Status', width: 200, filter: 'values', defaultFilter: true, value: (e) => e.status,
      render: (e) => (
        <span>
          <Pill tone={QUEUE_TONE[e.status] || 'muted'}>{e.status}</Pill>
          {e.error && <span className="ml-1.5 cursor-help text-[11px] text-warn" title={e.error}>why?</span>}
          {/* The step the running entry is on, from its run record — the same source the
              skill's own card reads, so the two cannot disagree about where the run is. */}
          {e.status === 'running' && e.runId && <RunStepInline runId={e.runId} />}
        </span>
      ),
    },
    {
      // There is no estimate column. What a run costs is not knowable before it runs, and
      // the flat per-trial figure that used to fill this column was measured on one model
      // and shown for every model. Invocations is the fact that replaced it.
      id: 'runs', label: 'Runs', width: 70, filter: 'range', title: 'How many agent runs this entry makes, usually K with the skill plus K without.',
      value: (e) => e.invocations ?? e.runs * 2, className: 'tabular-nums text-muted',
    },
    {
      id: 'cost', label: 'Cost', width: 90, filter: 'range', value: (e) => e.chargeUsd ?? null,
      title: 'What this entry actually cost, from the eval log. A run with no recorded price shows as unpriced, never as a number. Every cost-per-run average is built from these figures.',
      render: (e) => (
        <span className="tabular-nums" title={e.chargeBasis || ''}>
          {e.chargeUsd != null ? `$${e.chargeUsd.toFixed(2)}` : e.status === 'done' || e.status === 'failed' ? <span className="text-muted">unpriced</span> : '—'}
        </span>
      ),
    },
    {
      id: 'actions', label: 'Actions', width: 90, hideable: false,
      render: (e) => (e.status === 'queued'
        ? <button className="btn text-[11px]" disabled={busy} onClick={(ev) => { ev.stopPropagation(); act(() => api.evalQueueRemove(e.id)); }}>remove</button>
        : null),
    },
  ];
}

/**
 * The queue itself — the global half, for the Dashboard.
 *
 * The start flow is the same forced-to-render confirm the single-run button uses: the first click
 * fetches the warning from the server and spends nothing, and only a second click starts the loop.
 *
 * There is no budget cap. It used to ask for one here before it would resume, and the guard behind
 * it could not fire on a credit-billing harness and always overshot by a run on a priced one — see
 * lib/eval-queue.mjs. What the confirm shows instead is a projection built per entry from each
 * skill's OWN measured cost, and the count of entries it could not project because those skills
 * have never been priced. "Stop after current run" is now the only stop, so it says so.
 */
/**
 * `embedded` is set when this is placed as a dashboard WIDGET rather than appended to a fixed page.
 *
 * The empty-queue case used to return null, which was right for a stack of cards — an empty box
 * pointing somewhere else is not worth a slot on the landing page. On a widget board the user has
 * chosen the slot and sized it, so rendering nothing leaves a hole in the grid that reads as a
 * broken widget. Embedded, it says it is empty and where work comes from.
 */
export function QueueControl({ embedded = false, sources = {} }) {
  const { data, error, reload, runningNow } = useQueue();
  const { act, busy, actErr } = useAct(reload);
  const [confirm, setConfirm] = useState(null);   // server warning payload, once fetched

  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const q = data.queue;
  const entries = q?.entries ?? [];
  const spent = data.spentUsd ?? 0;
  const work = data.pendingWork;

  // An empty queue with nothing ever run is not worth a card on the landing page — the way to put
  // work in it is on a skill's Tests tab, and this would be an empty box pointing elsewhere.
  if (entries.length === 0 && (!q?.status || q.status === 'idle')) {
    if (!embedded) return null;
    // An empty queue used to say only that it was empty, and a reader who did not already know
    // what a "measurement" was learned nothing from that. The empty state is the one moment this
    // panel has a reader's attention with nothing to report, so it spends it saying what the queue
    // is FOR — and says it with the library's real numbers rather than in the abstract.
    const skills = sources.skills?.data?.skills || [];
    const measured = skills.filter((k) => (k.combined?.components?.empirical?.earned ?? 0) > 0).length;
    const unmeasured = skills.length - measured;
    return (
      <Card className="flex h-full flex-col">
        <SectionTitle info={QUEUE_INFO}>Measurement queue</SectionTitle>
        <div className="widget-scroll flex min-h-0 flex-1 items-center justify-center">
          <div className="max-w-xl text-center text-sm text-muted">
            <p>
              Half of a skill's quality score comes from <span className="text-ink">real agent
              runs</span>: an agent does a task with the skill and again without it, to see whether the
              skill actually helped.
              {skills.length ? (
                <> Right now <span className="text-ink">{unmeasured} of {skills.length}</span> skills have never had that run.</>
              ) : null}
            </p>
            <p className="mt-2">
              These runs can't happen side by side, so they wait here and run one at a time. A
              run's real cost is only known after it finishes. Before a run, the app guesses its cost
              only from what earlier runs of that same skill cost. A skill with no runs yet gets no
              guess, because skills differ too much to borrow another skill's number. Nothing here
              starts on its own, and this is where you stop a run.
            </p>
            <p className="mt-3 text-xs">
              Start one from a skill's{' '}
              <Link to="/assets/skills" className="text-accent hover:underline">Tests tab</Link>.
            </p>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className={embedded ? 'flex h-full flex-col overflow-y-auto' : 'animate-rise'}>
      <SectionTitle
        info={QUEUE_INFO}
        right={q?.status && q.status !== 'idle' ? <Pill tone={STATUS_TONE[q.status] || 'muted'}>{q.status}</Pill> : null}>
        Measurement queue
      </SectionTitle>

      {q?.status === 'paused' && (
        <p className="mt-1 text-xs text-warn">
          The hub restarted while the queue was running, so the interrupted entry below did NOT
          finish. Check the eval log before adding it again. Start the queue again to run what is
          still waiting.
        </p>
      )}
      {q?.status === 'blocked' && q.blocked?.message && (
        <p className="mt-1 text-xs text-warn">{q.blocked.message}</p>
      )}

      <div className="mt-3">
        <DataTable id="measurement-queue" columns={queueColumns({ busy, act })} rows={entries} rowKey={(e) => e.id} label="entries" compact />
        {entries.some((e) => e.chargeUsd == null && (e.status === 'done' || e.status === 'failed')) && (
          <p className="mt-1 text-[11px] text-muted">
            unpriced: the harness reported no dollar cost for this run (kiro-cli bills in credits,
            or the usage record may not have been read). It is left out of every cost-per-run
            average and never counted as $0. Hover a Cost cell for details.
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {runningNow ? (
          <button className="btn" disabled={busy} onClick={() => act(() => api.evalQueueCancel())}>
            Stop after current run
          </button>
        ) : confirm ? (
          <>
            <div className="max-w-[46rem] space-y-1">
              <p className="text-xs text-warn">{confirm.warning}</p>
              {/* Stated where the decision is made rather than in a doc nobody opens. The first
                  limit is that nothing stops this on spend, which a reader who remembers the cap
                  field will not assume unless it is said. */}
              {(confirm.limits || []).map((l, i) => (
                <p key={i} className="text-[11px] text-muted">· {l}</p>
              ))}
              {/* Projected from each skill's OWN measured trials, and it names how many entries it
                  could not price rather than quietly summing a partial total as if it were whole. */}
              {confirm.projection && (
                <p className="text-[11px] text-muted">
                  · {confirm.projection.projectedUsd != null
                    ? <>Projected <strong className="text-ink">~${confirm.projection.projectedUsd.toFixed(2)}</strong>{' '}
                      from past runs, covering {confirm.projection.fromEntries} of{' '}
                      {confirm.projection.ofEntries} entr{confirm.projection.ofEntries === 1 ? 'y' : 'ies'}
                      {confirm.projection.fromEntries < confirm.projection.ofEntries
                        ? '. The rest have no past runs to go on, so the real total will be higher' : ''}.</>
                    : 'None of these skills has a past run to go on, so there is no cost guess. Cost is recorded as runs happen.'}
                </p>
              )}
            </div>
            <button className="btn btn-primary" disabled={busy}
              onClick={() => act(async () => { await api.evalQueueStart({ confirmed: true }); setConfirm(null); })}>
              Confirm &amp; start
            </button>
            <button className="btn" disabled={busy} onClick={() => setConfirm(null)}>Never mind</button>
          </>
        ) : (
          /* Submitting from a skill's Tests tab starts the loop by itself. This button is for
             the leftovers: entries still queued after a cancel or a daemon restart. */
          <button className="btn" disabled={busy || !entries.some((e) => e.status === 'queued')}
            title="Runs the entries still waiting after a stop, cancel or restart."
            onClick={() => act(async () => { const r = await api.evalQueueStart({}); setConfirm(r); })}>
            Resume queue… ({entries.filter((e) => e.status === 'queued').length} queued · {work?.invocations ?? 0} agent run(s))
          </button>
        )}
        {/* Measured spend for this queue. It is a total of what HAPPENED, with no denominator —
            there is no cap for it to be "of" any more, and inventing one to keep the old shape
            would be the stale-label failure this app keeps finding in itself. */}
        {spent > 0 && (
          <span className="text-xs text-muted tabular-nums">
            ${spent.toFixed(2)} spent so far
          </span>
        )}
        {actErr && <span className="text-xs text-bad">{actErr}</span>}
      </div>
    </Card>
  );
}
