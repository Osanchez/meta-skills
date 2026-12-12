import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, Pill, SectionTitle, Loading, ErrorNote } from './ui.jsx';
import { formatDate } from '../time.js';

/**
 * "Library proposals" on the Review page: skills the pipeline suggests archiving or consolidating.
 * A proposal is a question, not an action. Accepting an archive proposal opens a branch that moves
 * the skill to the archive folder; the skill stays live until that is merged, and it can be restored
 * by reverting the change. Accepting a consolidate proposal creates a draft that goes through the
 * usual review. Dismiss and Snooze both hide the proposal until the snooze ends.
 */

const STATUS_TONE = { open: 'accent', accepted: 'warn', delivered: 'ok', merged: 'ok', closed: 'muted', dismissed: 'muted', withdrawn: 'muted' };
const SNOOZE_CHOICES = [7, 30, 90];

function ArchiveEvidence({ p }) {
  const ev = p.evidence ?? {};
  return (
    <ul className="mt-2 space-y-0.5 text-xs text-muted">
      <li>Fired in total: <span className="text-ink">{ev.fires ?? 0}</span>{ev.lastTriggeredAt ? <> · last fire <span className="text-ink">{formatDate(ev.lastTriggeredAt)}</span></> : ' · never seen firing'}</li>
      {ev.since ? <li>Counted as stale since <span className="text-ink">{formatDate(ev.since)}</span></li> : null}
      {ev.caveat ? <li>{ev.caveat}</li> : null}
    </ul>
  );
}

function ConsolidateEvidence({ p }) {
  const pairs = Array.isArray(p.evidence) ? p.evidence : [];
  return (
    <div className="mt-2 text-xs text-muted">
      {pairs.length ? (
        <ul className="space-y-0.5">
          {pairs.map((x) => (
            <li key={`${x.a}|${x.b}`}>
              <span className="text-ink">{x.a}</span> and <span className="text-ink">{x.b}</span>: overlap {Number(x.overlap).toFixed(2)}
              {x.relationship ? ` · ${String(x.relationship).replace(/_/g, ' ')}` : ''}
            </li>
          ))}
        </ul>
      ) : <span>No pair scores were recorded.</span>}
    </div>
  );
}

function ProposalCard({ p, snoozeDays, onChanged }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [result, setResult] = useState(null);
  const [days, setDays] = useState(SNOOZE_CHOICES[1]);
  const archive = p.kind === 'archive';
  const act = async (name, fn) => {
    setBusy(name); setErr('');
    try { const r = await fn(); if (name === 'accept') setResult(r); onChanged(); }
    catch (e) { setErr(e.message); }
    finally { setBusy(''); }
  };
  const open = p.status === 'open';
  const retry = p.status === 'accepted';
  const prUrl = result?.prUrl ?? p.delivery?.prUrl ?? null;
  const failure = result?.branchError ?? result?.candidateError ?? null;

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Pill tone={archive ? 'warn' : 'accent'}>{archive ? 'archive' : 'consolidate'}</Pill>
          <strong className="truncate text-ink">
            {archive ? p.skill : <>{(p.absorbs ?? []).join(', ')} into {p.target}</>}
          </strong>
        </div>
        <Pill tone={STATUS_TONE[p.status] || 'muted'}>{p.status}</Pill>
      </div>
      {p.reason ? <p className="mt-2 text-sm text-muted">{p.reason}</p> : null}
      {archive ? <ArchiveEvidence p={p} /> : <ConsolidateEvidence p={p} />}
      <p className="mt-2 text-xs text-muted">
        {archive
          ? 'Accept moves the skill to the archive folder in a pull request. It stays live until that is merged, and it can be restored by reverting the change.'
          : 'Accept drafts one skill that covers these. You review the draft like any other. The others move to the archive folder (restorable) only when that draft is merged.'}
      </p>
      {prUrl ? <p className="mt-2 text-xs"><a className="text-accent" href={prUrl} target="_blank" rel="noreferrer">Open the pull request</a></p> : null}
      {result?.candidate?.id ? (
        <p className="mt-2 text-xs"><Link className="text-accent" to={`/review?candidate=${encodeURIComponent(result.candidate.id)}`}>Open the draft</Link></p>
      ) : null}
      {failure ? <p className="mt-2 text-xs text-bad">Accepted, but delivery failed: {failure}. Accepting again retries.</p> : null}
      {err ? <p className="mt-2 text-xs text-bad">{err}</p> : null}
      {(open || retry) ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn btn-primary" disabled={!!busy} onClick={() => act('accept', () => api.acceptProposal(p.id))}>
            {busy === 'accept' ? 'working…' : retry ? 'Accept again (retry)' : 'Accept'}
          </button>
          {open ? (
            <>
              <button className="btn" disabled={!!busy} onClick={() => act('dismiss', () => api.dismissProposal(p.id))}
                title="Hide this proposal for the default snooze period. Nothing changes.">
                Dismiss{snoozeDays ? ` for ${snoozeDays} days` : ''}
              </button>
              <span className="inline-flex items-center gap-1">
                <select className="field !w-auto !py-1 !text-xs"
                  value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Snooze length">
                  {SNOOZE_CHOICES.map((d) => <option key={d} value={d}>{d} days</option>)}
                </select>
                <button className="btn" disabled={!!busy} onClick={() => act('snooze', () => api.dismissProposal(p.id, days))}
                  title="Hide this proposal for the chosen number of days. Nothing changes.">
                  Snooze
                </button>
              </span>
            </>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

export function LibraryProposals() {
  const { data, loading, error, reload } = useApi(() => api.proposals(), []);
  if (loading && !data) return <Loading label="Loading library proposals…" />;
  if (error) return <ErrorNote error={error} />;
  const proposals = data?.proposals ?? [];
  return (
    <div className="space-y-3">
      <SectionTitle info="Skills the pipeline suggests archiving (unused for a long time) or merging (overlapping). These are proposals: nothing is removed until a pull request is merged, and archived skills can be restored.">
        Library proposals{proposals.length ? ` (${proposals.length})` : ''}
      </SectionTitle>
      {proposals.length === 0 ? (
        <p className="text-sm text-muted">
          No proposals right now.{data?.snoozed ? ` ${data.snoozed} snoozed.` : ''}
        </p>
      ) : (
        <div className="space-y-3">
          {proposals.map((p) => <ProposalCard key={p.id} p={p} snoozeDays={data?.snoozeDays} onChanged={reload} />)}
          {data?.snoozed ? <p className="text-xs text-muted">{data.snoozed} more snoozed.</p> : null}
        </div>
      )}
    </div>
  );
}
