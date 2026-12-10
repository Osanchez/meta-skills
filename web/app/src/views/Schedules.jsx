import { useState } from 'react';
import { CronBuilder, getCronText } from '@vpfaiz/cron-builder-ui';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote, Modal } from '../components/ui.jsx';
import { formatTimestamp } from '../time.js';

/**
 * The schedule in words.
 *
 * Two expression languages reach this field and only one is cron: `lib/cron.mjs` also accepts an
 * interval shorthand ("15m", "1h", "30s") for jobs that care about elapsed time rather than
 * wall-clock alignment. `getCronText` cannot read those, so they are described here rather than
 * pushed through a parser that would call them invalid.
 *
 * An expression that parses as NEITHER returns null and the caller shows the raw string — a
 * description that guesses is worse than one that admits it cannot read the value, because the
 * reader would trust it and the scheduler would do something else.
 */
const UNITS = { s: ['second', 1], m: ['minute', 1], h: ['hour', 1] };
export function describeSchedule(expr) {
  const v = String(expr || '').trim();
  if (!v) return null;
  const interval = v.match(/^(\d+)\s*([smh])$/i);
  if (interval) {
    const [word] = UNITS[interval[2].toLowerCase()];
    const n = Number(interval[1]);
    return `Every ${n === 1 ? word : `${n} ${word}s`}`;
  }
  if (v.split(/\s+/).length !== 5) return null;
  try {
    // Returns { status, value } — it reports an unreadable expression in the RETURN VALUE rather
    // than by throwing, so a truthiness check on the object alone would call every bad
    // expression readable.
    const r = getCronText(v);
    return r && r.status && r.value ? r.value : null;
  } catch { return null; }
}

function rel(iso) {
  return formatTimestamp(iso, { fallback: 'never' });
}


/**
 * The pipeline, in the order it actually runs.
 *
 * The job cards below are an unordered grid, which hides the one fact a newcomer most needs: these
 * are stages of a chain. Enabling `cluster` does nothing until `capture-ingest` has labelled
 * sessions, and `author` does nothing until `cluster` has proposed something — a job enabled out of
 * order looks configured and silently achieves nothing.
 *
 * Human review is shown as a stage with no job precisely because it has none: there is no schedule
 * that can approve a skill, and that is the design, not a gap.
 */
function PipelineFlow({ stages, schedules, pipeline }) {
  if (!stages?.length) return null;
  return (
    <Card>
      <SectionTitle info="Each stage works on what the stage before it produced. If you turn on a stage before the earlier ones, it has nothing to do.">
        The pipeline, in order
      </SectionTitle>
      <ol className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {stages.map((st) => {
          const j = st.job ? schedules?.[st.job] : null;
          const spends = st.job ? pipeline?.[st.job]?.spends : false;
          return (
            <li key={st.n} className="rounded-lg border border-hair p-2.5">
              <div className="flex items-center gap-2">
                <span className="flex h-4 w-4 items-center justify-center rounded-full border border-hair text-[9px] text-muted">{st.n}</span>
                <span className="text-sm text-ink">{st.title}</span>
                {spends ? <span className="rounded-pill bg-warn-soft px-1.5 text-[10px] text-warn">costs money</span> : null}
                {st.job
                  ? <span className={`ml-auto text-[10px] ${j?.enabled ? 'text-ok' : 'text-muted'}`}>{j?.enabled ? 'enabled' : 'off'}</span>
                  : <span className="ml-auto text-[10px] text-muted">manual</span>}
              </div>
              <p className="mt-1 text-xs text-muted">{st.blurb}</p>
              {st.job ? <p className="mt-0.5 font-mono text-[10px] text-muted">{st.job}</p> : null}
            </li>
          );
        })}
      </ol>
      <p className="mt-3 text-[11px] text-muted">
        None of these stages tests whether a skill actually helps. Those tests are real agent runs
        that cost money and take minutes each. You start them by hand from a skill's page, or let the
        "Refresh stale test results" job below queue them within a monthly cap you set.
      </p>
    </Card>
  );
}

/**
 * The schedule editor, in a modal.
 *
 * The cron BUILDER only speaks cron, and this field also accepts interval shorthand, so the raw
 * text input stays as the primary control and the builder assists it. Opening the modal on an
 * interval shows the builder seeded with its own default rather than silently rewriting "15m"
 * into a cron expression that means something different — the interval is preserved until the
 * reader actually picks something.
 */
function ScheduleModal({ name, value, onClose, onSave, busy }) {
  const [draft, setDraft] = useState(value || '');
  const isCron = draft.trim().split(/\s+/).length === 5;
  const words = describeSchedule(draft);
  return (
    <Modal onClose={onClose}>
      <div>
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-display text-lg font-semibold text-ink">Schedule · {name}</h3>
          <button className="btn" onClick={onClose}>Close</button>
        </div>

        <label className="mt-3 block">
          <span className="text-xs text-muted">When to run: a 5-field cron expression, or an interval like 15m, 1h or 30s</span>
          <input className="field mt-1 font-mono text-xs" value={draft} onChange={(e) => setDraft(e.target.value)}
            placeholder="0 9 * * *" />
        </label>
        <p className="mt-1 text-sm">
          {words
            ? <span className="text-ink">{words}</span>
            : <span className="text-warn">The scheduler can't read this. Use 5 cron fields, or an interval like 15m.</span>}
        </p>

        {isCron ? (
          <div className="mt-3 rounded-lg border border-hair p-2">
            <p className="mb-2 text-[11px] text-muted">Or pick the times here instead of typing them:</p>
            <CronBuilder key={value} defaultValue={draft} onChange={setDraft} />
          </div>
        ) : (
          <p className="mt-3 rounded-lg border border-hair p-2 text-[11px] text-muted">
            This is an interval. The scheduler accepts it, but the visual builder only works with
            cron. Type a 5-field cron expression above if you want to use the builder.
          </p>
        )}

        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !words || draft.trim() === (value || '').trim()}
            onClick={() => onSave(draft.trim())}>
            {busy ? 'Saving…' : 'Save schedule'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

function JobCard({ name, j, desc, reload, meta }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(null); // 'toggle' | 'save' | 'run'
  const [err, setErr] = useState('');
  const [runMsg, setRunMsg] = useState('');

  const toggle = async () => {
    setBusy('toggle'); setErr('');
    try { await api.updateSchedule(name, { enabled: !j.enabled }); reload(); }
    catch (e) { setErr(e.message); } finally { setBusy(null); }
  };
  const saveCron = async (next) => {
    setBusy('save'); setErr('');
    try { await api.updateSchedule(name, { cron: next }); setEditing(false); reload(); }
    catch (e) { setErr(e.message); } finally { setBusy(null); }
  };
  const runNow = async () => {
    setBusy('run'); setErr(''); setRunMsg('starting…');
    try {
      const { runId } = await api.runNow(name);
      setRunMsg('running…');
      // poll the log a couple times so the user sees it finish
      setTimeout(async () => { const log = await api.runLog(runId); setRunMsg(log ? 'started. "last run" above shows the result once it ends' : 'started'); reload(); }, 1500);
    } catch (e) { setErr(e.message); setRunMsg(''); } finally { setBusy(null); }
  };

  return (
    <Card hover>
      <div className="flex items-start justify-between gap-2">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* The LABEL leads and the id follows in mono. `cluster` and `gate` name the mechanism,
              not the outcome, which tells a reader deciding whether to enable a job nothing — but
              the id is the identity used by the logs, the audit trail and the CLI, so it stays
              visible rather than being replaced. */}
          <strong className="text-ink">{desc?.label || name}</strong>
          {desc?.label ? <code className="font-mono text-[10px] text-muted">{name}</code> : null}
          {meta?.stage ? <span className="rounded-pill border border-hair px-1.5 text-[10px] text-muted">stage {meta.stage}</span> : null}
          {meta?.standing ? <span className="rounded-pill border border-hair px-1.5 text-[10px] text-muted" title="Not one of the pipeline stages. It runs on its own schedule.">separate job</span> : null}
          {meta?.spends ? <span className="rounded-pill bg-warn-soft px-1.5 text-[10px] text-warn">costs money</span> : null}
        </span>
        <button onClick={toggle} disabled={busy === 'toggle'}
          className={`pill transition-all duration-300 ease-spring ${j.enabled ? 'bg-ok-soft text-ok' : 'bg-hair text-muted'}`}>
          {j.enabled ? '● enabled' : '○ off'}
        </button>
      </div>
      {/* What the job does, served from beside the handler itself. A job you can enable without
          knowing what it will do is a job nobody enables — or worse, one somebody enables blind. */}
      {desc ? (
        <div className="mt-2">
          <p className="text-sm text-muted">{desc.does}</p>
          {desc.note ? <p className="mt-1 text-[11px] text-muted"><span className="text-ink">Note:</span> {desc.note}</p> : null}
        </div>
      ) : null}
      <div className="mt-3 space-y-2">
        {/* THE SCHEDULE IN WORDS, not the expression. "At 09:00 AM, Monday through Friday" is the
            fact a reader is checking; `0 9 * * 1-5` is how it is stored. The raw expression stays
            visible beside it in mono — it is what the operator would paste into a bug report —
            and an unreadable value shows the raw string rather than a guess. */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-sm text-ink">
              {describeSchedule(j.cron) || <span className="text-warn">{j.cron || 'no schedule set'}</span>}
            </div>
            {j.cron ? <div className="font-mono text-[11px] text-muted">{j.cron}</div> : null}
          </div>
          <button className="btn shrink-0" onClick={() => setEditing(true)}>Edit schedule</button>
        </div>
        {editing && (
          <ScheduleModal name={name} value={j.cron} busy={busy === 'save'}
            onClose={() => setEditing(false)} onSave={saveCron} />
        )}
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted">last run {rel(j.lastRunAt)}{j.lastStatus ? ` · ${j.lastStatus}` : ''}</span>
          <button className="btn btn-primary" disabled={busy === 'run'} onClick={runNow}>Run now</button>
        </div>
        {runMsg ? <div className="text-xs text-muted">{runMsg}</div> : null}
        {err ? <div className="text-xs text-bad">{err}</div> : null}
      </div>
    </Card>
  );
}

export default function Schedules() {
  const { data, loading, error, reload } = useApi(() => api.schedules(), []);
  if (loading) return <Loading label="Loading schedules…" />;
  if (error) return <ErrorNote error={error} />;
  const pipeline = data?.pipeline || {};
  // Pipeline order first, then standing jobs. An alphabetical grid puts `author` (which spends
  // money) above `capture-ingest` (which must run first), which is exactly backwards.
  const jobs = Object.entries(data?.schedules || {}).sort(([a], [b]) => {
    const sa = pipeline[a]?.stage ?? 99;
    const sb = pipeline[b]?.stage ?? 99;
    return sa - sb || a.localeCompare(b);
  });
  return (
    <div className="space-y-5">
      <h2 className="font-display text-2xl font-semibold text-ink">Schedules</h2>
      <p className="text-sm text-muted">These jobs run on their own when they're turned on and have a schedule. You can switch a job on or off, change when it runs, or run it once right now.</p>
      <PipelineFlow stages={data?.stages} schedules={data?.schedules} pipeline={pipeline} />
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {jobs.length === 0 ? <Empty>No jobs are set up.</Empty> : jobs.map(([name, j]) => <JobCard key={name} name={name} j={j} desc={data?.descriptions?.[name]} meta={pipeline[name]} reload={reload} />)}
      </div>
    </div>
  );
}
