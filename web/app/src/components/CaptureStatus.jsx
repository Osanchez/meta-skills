/**
 * CaptureStatus — what the hub records: the switch per folder, what turning it on means, and the
 * status panel under the repositories table.
 *
 * Everything shown is a count or a code from GET /api/capture. Sessions outside the folders that
 * record are a number here and nothing more, because the server never names them.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { agentStateText, CAPTURE_ERROR_TERMS, NOT_RECORDED_TERMS } from '../reviewTerms.js';
import { formatTimestamp } from '../time.js';
import { HarnessChip, HarnessLogoBadge } from './HarnessChip.jsx';
import { Modal } from './ui.jsx';

/** The install list calls Claude `claude-code`; the scanner calls it `claude`. */
const markId = (id) => (id === 'claude' ? 'claude-code' : id);
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function ago(iso) {
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / (24 * 60))} days ago`;
}

const Ago = ({ iso }) => <span title={formatTimestamp(iso)}>{ago(iso)}</span>;

/** Exactly what is kept. Shown before recording is turned on, and wherever adding a folder turns it on. */
export function WhatIsKept({ storage }) {
  return (
    <>
      For a folder that records, the hub keeps the commands and edits your agents make, their output, your prompts and the agent's replies.
      Secrets it recognises are removed first; one it doesn't recognise can stay in.{' '}
      {storage && storage !== 'dynamodb' ? 'The recordings stay on this Mac only.' : null}
      {storage === 'dynamodb' ? 'The recordings are stored in the DynamoDB table set up for this hub.' : null}
      {' '}Drafting a skill sends parts of them to the model you chose.
    </>
  );
}

/** Asks before recording starts. Escape cancels, Tab stays inside, and focus goes back to the switch. */
export function RecordModal({ folder, storage, onCancel, onConfirm }) {
  const box = useRef(null);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    const before = document.activeElement;
    box.current?.querySelector('button')?.focus();
    const key = (e) => {
      if (e.key === 'Escape') { cancel.current(); return; }
      if (e.key !== 'Tab') return;
      const buttons = [...box.current.querySelectorAll('button')];
      const next = buttons.indexOf(document.activeElement) + (e.shiftKey ? -1 : 1);
      e.preventDefault();
      buttons[(next + buttons.length) % buttons.length].focus();
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); before?.focus?.(); };
  }, []);
  return (
    <Modal onClose={onCancel} className="max-w-lg">
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby="record-title" aria-describedby="record-text">
        <h3 id="record-title" className="break-words font-display text-lg font-semibold text-ink">Record sessions in {folder.key}?</h3>
        <p id="record-text" className="mt-2 text-sm text-muted">
          <WhatIsKept storage={storage} /> Recent past sessions in this folder are included. You can turn this off at any time;
          what is already recorded stays.
        </p>
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn btn-primary" onClick={onConfirm}>Turn on recording</button>
        </div>
      </div>
    </Modal>
  );
}

function AgentChip({ h }) {
  const failed = Object.values(h.errors).reduce((a, b) => a + b, 0);
  const parts = [
    h.recorded || (!h.waiting && !failed) ? h.recorded.toLocaleString() : null,
    h.waiting ? `${h.waiting} waiting` : null,
    failed ? `${failed} failed` : null,
  ].filter(Boolean);
  const title = [
    `${h.label}: ${plural(h.recorded, 'session')} recorded.`,
    h.waiting ? `${h.waiting} ${NOT_RECORDED_TERMS.waiting}.` : null,
    ...Object.entries(h.errors).map(([code, n]) => `${n}: ${CAPTURE_ERROR_TERMS[code] ?? code}`),
  ].filter(Boolean).join('\n');
  return <HarnessChip harness={markId(h.id)} label={`${h.label} ${parts.join(', ')}`} tone={failed ? 'warn' : 'muted'} title={title} />;
}

/** The Recording cell of one repo. `onToggle(record)` is called with what the person asked for. */
export function RecordingCell({ folder, failed, busy, onToggle }) {
  if (!folder) return <span className="text-xs text-muted">{failed ? "Couldn't load" : '…'}</span>;
  const { record, temporary, defaultOn, error, harnesses } = folder;
  const last = harnesses.map((h) => h.lastSessionAt).filter(Boolean).sort().at(-1);
  const note = error ? "Off: settings can't be read"
    : temporary ? 'Off: temporary folder'
      : record ? null
        : defaultOn ? 'Off' : 'Off: found automatically';
  return (
    <div className="space-y-1.5">
      <button type="button" role="switch" aria-checked={record} aria-label={`Record sessions in ${folder.key}`} aria-busy={busy}
        disabled={Boolean(error) || temporary} onClick={() => { if (!busy) onToggle(!record); }}
        title={temporary ? 'Sessions in a temporary folder are never recorded.' : undefined}
        className="inline-flex items-center gap-2 rounded-pill py-1 pr-1 text-left text-xs text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:text-muted">
        <span aria-hidden="true" className={`inline-flex h-5 w-9 shrink-0 items-center rounded-pill border p-0.5 transition-colors ${record ? 'justify-end border-accent bg-accent' : 'justify-start border-hair-strong bg-hair'}`}>
          <span className={`h-3.5 w-3.5 rounded-full ${record ? 'bg-panel-solid' : 'bg-muted'}`} />
        </span>
        <span>{note ?? 'On'}</span>
      </button>
      {harnesses.length ? <div className="flex flex-wrap gap-1">{harnesses.map((h) => <AgentChip key={h.id} h={h} />)}</div> : null}
      {last ? <div className="text-[11px] text-muted">Last session <Ago iso={last} /></div> : null}
    </div>
  );
}

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Start a scan and follow its run. `problem` is why the last one did not finish. */
function useScan(onDone) {
  const [state, setState] = useState({ running: false, problem: '' });
  const alive = useRef(true);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const scan = async () => {
    setState({ running: true, problem: '' });
    let problem = '';
    try {
      const { runId } = await api.captureScan();
      let run = null;
      // api.run gives null for a failed request, so a few in a row mean the hub is gone.
      for (let misses = 0; alive.current && misses < 5;) {
        await pause(1000);
        const next = (await api.run(runId))?.run;
        misses = next ? 0 : misses + 1;
        if (next && next.status !== 'running') { run = next; break; }
      }
      if (!run) problem = 'Lost contact with the hub during the scan. Reload the page to see where it got to.';
      else if (run.status !== 'success') problem = 'The scan failed. The run log on the Schedules page says why.';
    } catch (e) { problem = e.message; }
    if (!alive.current) return;
    setState({ running: false, problem });
    done.current();
  };
  return { ...state, scan };
}

function lastScanText(last) {
  if (!last) return 'No scan yet.';
  return <>Last scan <Ago iso={last.at} />: {plural(last.recorded, 'new or updated session')} recorded.{last.partial ? ' It stopped at its time limit, and the next scan continues.' : ''}</>;
}

const HOOKS_TEXT = {
  true: 'installed.',
  false: 'not installed. Recording works without them.',
  null: "unknown, because the hub runs in a container and can't see them. Recording works without them.",
};

/** The panel under the repositories table. `reload` refreshes the data after a scan. */
export function CaptureStatus({ data, error, reload }) {
  const { running, problem, scan } = useScan(reload);
  if (!data) {
    return error ? (
      <div className="well mt-4 text-xs text-bad" role="alert">
        Couldn't load what is being recorded. <button className="underline" onClick={reload}>Try again</button>
      </div>
    ) : null;
  }
  const { folders, harnesses, totals, lastScan, hooks, storage } = data;
  const unreadable = folders.some((f) => f.error);
  const recording = folders.some((f) => f.record);
  const container = hooks.installed === null;
  const skipped = Object.entries(NOT_RECORDED_TERMS).filter(([code]) => totals[code]);
  const errors = Object.entries(CAPTURE_ERROR_TERMS).filter(([code]) => totals[code]);

  return (
    <section className="well mt-4 !p-4" aria-label="Recording" data-testid="capture-status">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="eyebrow">Recording</h3>
        <button className="btn !px-3 !py-1" disabled={running || !recording} onClick={scan}>{running ? 'Scanning…' : 'Scan now'}</button>
      </div>

      {unreadable ? (
        <div role="alert" className="mt-3 rounded-lg bg-bad-soft p-3 text-xs text-bad">
          <p className="font-semibold">Nothing is being recorded, because the recording settings can't be read.</p>
          <p className="mt-1">
            They are in <code className="break-all">capture/folders.json</code>, in the hub's state folder (<code>state/</code> unless you moved it).
            Check that the hub may read that file, and repair it if it is damaged. If you can't, delete it: recording then goes back
            to on for folders you added or located yourself, so turn off the ones you don't want.
          </p>
        </div>
      ) : null}

      <p className="mt-2 text-xs text-ink" aria-live="polite">
        {running ? 'Reading your agents\' sessions. This can take a few minutes the first time.' : lastScanText(lastScan)}
        {!running && !recording && !unreadable ? ' Turn recording on for a folder to scan.' : ''}
      </p>
      {problem ? <p role="alert" className="mt-1 text-xs text-bad">{problem}</p> : null}

      <ul className="mt-3 space-y-1.5 text-xs">
        {harnesses.map((h) => (
          <li key={h.id} className="flex items-start gap-2">
            <span className="mt-px shrink-0"><HarnessLogoBadge harness={markId(h.id)} /></span>
            <span className={`min-w-0 ${h.state === 'unreadable' ? 'text-warn' : 'text-muted'}`}><span className="text-ink">{h.label}:</span> {agentStateText(h, { container })}</span>
          </li>
        ))}
      </ul>

      {errors.length ? (
        <ul className="mt-3 space-y-1 text-xs text-warn">
          {errors.map(([code, text]) => <li key={code}>{plural(totals[code], 'session file')}: {text}</li>)}
        </ul>
      ) : null}
      {skipped.length ? (
        <p className="mt-3 text-xs text-muted">
          Session files not recorded: {skipped.map(([code, text]) => `${totals[code].toLocaleString()} ${text}`).join('; ')}.
        </p>
      ) : null}

      <div className="mt-3 space-y-1 border-t border-hair pt-3 text-[11px] text-muted">
        <p><WhatIsKept storage={storage} /></p>
        <p>Claude Code hooks (optional): {HOOKS_TEXT[String(hooks.installed)]}</p>
      </div>
    </section>
  );
}
