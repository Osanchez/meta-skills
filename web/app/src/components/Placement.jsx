import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Card, Modal, SectionTitle } from './ui.jsx';
import { checkWarnings } from './SkillFacts.jsx';

/**
 * The two review decisions a domain library adds: which folder a new skill goes in, with its line in
 * the README, and approving without an agent test. The server decides what is allowed in both cases
 * (lib/library-rules.mjs, lib/approval.mjs); this only shows its answers and sends the choice.
 */

const NEW = '+new'; // not a possible domain name
export const WAIVER_REASON_MAX = 500;
/** The same rule the server applies to a waiver's reason. */
export const waiverReasonOk = (reason) => { const n = reason.trim().length; return n >= 1 && n <= WAIVER_REASON_MAX; };

export function PlacementCard({ id, placement, check, row, editable, onSaved, onUnsaved }) {
  const [saved, setSaved] = useState(placement);
  const [pick, setPick] = useState(placement.domain ?? '');
  const [newName, setNewName] = useState('');
  const [line, setLine] = useState(placement.catalogRow ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const show = (p) => { setSaved(p); setPick(p.domain ?? ''); setNewName(''); setLine(p.catalogRow ?? ''); };
  // Another change to the draft (its description, say) can change the default row.
  useEffect(() => { show(placement); }, [placement.domain, placement.catalogRow]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = editable && placement.selectable;
  const domain = pick === NEW ? newName.trim() : pick;
  const domainChanged = pick === NEW || domain !== (saved.domain ?? '');
  const lineChanged = line !== (saved.catalogRow ?? '');
  const unsaved = choose && (domainChanged || lineChanged);
  useEffect(() => { onUnsaved?.(unsaved); }, [unsaved]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (patch) => {
    setBusy(true); setErr('');
    try {
      const r = await api.setPlacement(id, patch);
      show(r.placement);
      onSaved?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const domains = [...new Set([...placement.domains, saved.domain].filter(Boolean))];
  const warnings = checkWarnings(row);
  return (
    <Card>
      <SectionTitle info="The folder in the skill library this draft goes in when it is approved, and the line it gets in the README's table of skills.">Where it goes</SectionTitle>
      <div className="mt-3 space-y-4" data-testid="placement">
        {choose ? (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (domain && domainChanged && !busy) save({ domain }); }}>
            <label className="block min-w-0 flex-1 basis-40">
              <span className="eyebrow">Domain</span>
              <select className="field mt-1" value={pick} disabled={busy} onChange={(e) => setPick(e.target.value)}>
                <option value="" disabled>Choose a domain…</option>
                {domains.map((d) => <option key={d} value={d}>{d}</option>)}
                <option value={NEW}>New domain…</option>
              </select>
            </label>
            {pick === NEW ? (
              <label className="block min-w-0 flex-1 basis-40">
                <span className="eyebrow">Name of the new domain</span>
                <input className="field mt-1 font-mono" value={newName} disabled={busy} autoFocus onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. data-science" title="Lower-case letters, digits and hyphens" />
              </label>
            ) : null}
            <button className="btn" disabled={busy || !domain || !domainChanged}>{busy ? 'Saving…' : 'Set domain'}</button>
          </form>
        ) : null}

        {saved.path ? <p className="break-all text-xs text-muted">{choose ? 'Goes in' : saved.isNew ? 'New folder:' : 'Stays in'} <code className="font-mono text-ink">{saved.path}/</code></p> : null}

        {saved.catalogRow !== null && choose ? (
          <form onSubmit={(e) => { e.preventDefault(); if (lineChanged && !domainChanged && !busy) save({ catalogRow: line }); }}>
            <label className="block">
              <span className="eyebrow">README row</span>
              <input className="field mt-1 font-mono !text-xs" value={line} disabled={busy || domainChanged} onChange={(e) => setLine(e.target.value)} spellCheck={false} />
            </label>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button className="btn" disabled={busy || !lineChanged || domainChanged}>Save row</button>
              {lineChanged ? <button type="button" className="btn" disabled={busy} onClick={() => { setLine(saved.catalogRow); setErr(''); }}>Undo</button> : null}
              {saved.catalogRowEdited && !lineChanged ? <button type="button" className="btn" disabled={busy || domainChanged} onClick={() => save({ catalogRow: null })}>Use the default row</button> : null}
              <span className="text-[11px] text-muted">{domainChanged ? 'Set the domain first. The row links to its folder, so it is written again.' : 'Added to the table of skills when the draft is approved.'}</span>
            </div>
          </form>
        ) : null}
        {saved.catalogRow !== null && !choose ? <p className="break-words font-mono text-xs text-muted">{saved.catalogRow}</p> : null}
        {saved.catalogNote ? <p className="text-xs text-muted">{saved.catalogNote}</p> : null}

        {saved.errors.map((e) => <p key={e} className="text-xs text-warn">{e}</p>)}
        {err ? <p role="alert" className="text-xs text-bad">Not saved: {err}</p> : null}

        {check || warnings.length ? (
          <div className="border-t border-hair pt-3" data-testid="library-rules">
            <div className="eyebrow">Library rules</div>
            {check ? <p className={`mt-1 break-words text-xs ${check.pass ? 'text-muted' : 'text-bad'}`}>{check.detail}</p> : null}
            {warnings.length ? (
              <>
                <p className="mt-2 text-xs text-warn">Look at these before it goes public. They do not block approval:</p>
                <ul className="mt-1 list-disc space-y-0.5 break-words pl-4 text-xs text-warn">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

/** The confirmation behind "Approve without an agent test". `onApprove(reason)` may throw. */
export function WaiverModal({ skillName, opensPr, onClose, onApprove }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const close = busy ? () => {} : onClose;
  const submit = async () => {
    setBusy(true); setErr('');
    try { await onApprove(reason.trim()); } catch (e) { setErr(e.message); setBusy(false); }
  };
  return (
    <Modal onClose={close} className="max-w-lg">
      {/* Keys stop here: the page behind uses the arrow keys to move to another draft. */}
      <div role="dialog" aria-modal="true" aria-labelledby="waiver-title" className="space-y-3 text-left"
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') close(); }}>
        <h3 id="waiver-title" className="break-words font-display text-lg font-semibold text-ink">Approve {skillName} without an agent test?</h3>
        <p className="rounded-md bg-warn-soft p-2 text-sm text-warn">No agent has tried this skill. The free checks only look at how it is written, so nothing shows whether it helps or makes things worse.</p>
        <p className="text-xs text-muted">
          {opensPr ? 'Approving makes its branch and opens the pull request.' : 'Approving makes its branch. You open the pull request yourself.'}
          {' '}The skill is marked &ldquo;Not agent-tested&rdquo; until an agent run has measured it.
        </p>
        <label className="block">
          <span className="eyebrow">Why approve it anyway? (required)</span>
          <textarea className="field mt-1 text-xs" rows={3} maxLength={WAIVER_REASON_MAX} value={reason} disabled={busy} autoFocus onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. agent tests can't run here, and I tried the steps by hand" />
          <span className="text-[10px] text-muted">{reason.length}/{WAIVER_REASON_MAX}. Kept with the draft and in the audit log, not in the commit or the pull request.</span>
        </label>
        {err ? <p role="alert" className="text-xs text-bad">{err}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn btn-danger" disabled={busy || !waiverReasonOk(reason)} onClick={submit}>{busy ? 'approving…' : 'Approve without an agent test'}</button>
        </div>
      </div>
    </Modal>
  );
}
