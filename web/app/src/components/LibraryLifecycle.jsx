import { Pill } from './ui.jsx';
import { formatDate } from '../time.js';

/**
 * Small shared pieces for the library-lifecycle features: how a candidate revises a skill, whether
 * a skill looks stale, which revision is live and whether it was used again, how often people
 * redirected the agent right after it fired, and what a post-merge canary result means.
 *
 * Everything here is display only. Lifecycle and proposals are advisory: nothing is removed or
 * changed by looking at them.
 */

/** Same derivation as lib/author.mjs reviseModeFor, for a candidate that carries no `mode`. */
export function candidateMode(c) {
  if (c?.mode) return c.mode;
  if (c?.brief) return null;
  if (c?.clusterKind === 'extend' || c?.clusterKind === 'consolidate') return c.clusterKind;
  if (c?.clusterKind === 'heal') return String(c.clusterId || '').startsWith('correction::') ? 'correction' : 'heal';
  return null;
}

const MODE_TITLE = {
  heal: 'Fixes a skill whose recent runs failed.',
  correction: 'Fixes a skill after people redirected the agent right after it fired ("no, not that", "stop", "undo").',
  extend: 'Adds to an existing skill instead of creating a near-duplicate.',
  consolidate: 'Merges several overlapping skills into one. The originals move to the archive folder when this is merged.',
};

/** Chips for how a candidate relates to existing skills: mode, `revises X`, `absorbs A, B`. */
export function CandidateChips({ c }) {
  const mode = candidateMode(c);
  const absorbs = Array.isArray(c?.absorbs) ? c.absorbs : [];
  if (!mode && !c?.reviseTarget && !absorbs.length) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {mode ? <Pill tone={mode === 'correction' ? 'warn' : 'accent'} title={MODE_TITLE[mode]}>{mode}</Pill> : null}
      {c.reviseTarget ? <Pill tone="outline" title="This draft revises a skill that already exists, rather than adding a new one.">revises {c.reviseTarget}</Pill> : null}
      {absorbs.length ? <Pill tone="outline" title="These skills move to the archive folder when this draft is merged (restorable).">absorbs {absorbs.join(', ')}</Pill> : null}
    </span>
  );
}

const STATE = {
  stale: { tone: 'warn', label: 'stale' },
  'no-evidence': { tone: 'muted', label: 'no evidence yet' },
  active: { tone: 'ok', label: 'active' },
  exempt: { tone: 'outline', label: 'exempt' },
};

/** Text used for the filterable "Lifecycle" column. */
export function lifecycleLabel(lc) {
  if (!lc) return null;
  return lc.state === 'exempt' ? `exempt: ${lc.reason}` : (STATE[lc.state]?.label ?? lc.state);
}

export function LifecycleBadge({ lifecycle: lc }) {
  if (!lc) return <span className="text-muted" title="Session history could not be read, so this is not known.">—</span>;
  const s = STATE[lc.state] ?? { tone: 'muted', label: lc.state };
  const since = lc.state === 'stale' && lc.since ? ` since ${formatDate(lc.since)}` : '';
  const title = [lc.reason, lc.caveat].filter(Boolean).join('\n\n');
  return (
    <span title={title}>
      <Pill tone={s.tone}>{lc.state === 'exempt' ? `exempt: ${lc.reason}` : `${s.label}${since}`}</Pill>
    </span>
  );
}

/** "rev 3 of 3" plus whether anything used the skill since it was revised. */
export function RevisionBadge({ revisionInfo: r }) {
  if (!r) return <span className="text-muted">—</span>;
  const used = r.invocations > 0;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 whitespace-nowrap text-xs"
      title={`Revision ${r.generation} of ${r.of} went live ${formatDate(r.mergedAt)}. Only revisions made through this pipeline are counted.`}>
      <span className="text-ink">revision {r.generation}</span>
      {used
        ? <Pill tone="ok" title={`Used in ${r.invocations} session${r.invocations === 1 ? '' : 's'} since, last ${formatDate(r.lastReuseAt)}.`}>used again after revision</Pill>
        : <Pill tone="muted" title="No recorded session has used the skill since this revision went live.">not used since</Pill>}
    </span>
  );
}

/** "Corrected after firing: 3 of 11 sessions (30 days)" and the report-only pill. */
export function CorrectionsNote({ corrections: c }) {
  if (!c) return <span className="text-muted">—</span>;
  const none = c.fired === 0;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 whitespace-nowrap text-xs">
      <span className={c.sessions > 0 ? 'text-warn' : 'text-muted'}
        title={`Sessions where the user redirected the agent in the turn after this skill fired, out of the sessions that used it in the last ${c.windowDays} days.${c.noTurnData ? ` ${c.noTurnData} older session(s) have no stored turns and could not be checked.` : ''}`}>
        {none ? `not fired in ${c.windowDays} days` : `${c.sessions} of ${c.fired} sessions (${c.windowDays} days)`}
      </span>
      {c.reportOnly === true ? <Pill tone="outline" title="Corrections are counted and shown here, but no fix is drafted from them yet (corrections.createCandidates is off).">report only</Pill> : null}
    </span>
  );
}

const CANARY = {
  ok: { tone: 'ok', label: 'ok', text: 'Sessions that used this revision after it merged mostly succeeded.' },
  regressed: { tone: 'bad', label: 'regressed', text: 'Sessions that used this revision after it merged mostly failed. A heal draft was opened for review.' },
  insufficient_data: { tone: 'muted', label: 'too few uses', text: 'Used a few times since merging, which is too few to say whether it works.' },
  untouched: { tone: 'muted', label: 'not used yet', text: 'No recorded session has used this revision since it merged. That is no data, not a pass.' },
  superseded: { tone: 'outline', label: 'superseded', text: 'A later revision replaced this one. Its numbers are history and never trigger a heal.' },
};

/** Post-merge monitoring result on a merged candidate. */
export function CanaryNote({ canary }) {
  if (!canary?.status) return null;
  const s = CANARY[canary.status] ?? { tone: 'muted', label: canary.status, text: '' };
  const was = canary.status === 'superseded' && canary.scoredStatus ? ` Before it was replaced it scored: ${canary.scoredStatus.replace(/_/g, ' ')}.` : '';
  return (
    <span className="inline-flex flex-wrap items-center gap-1 text-xs text-muted">
      <Pill tone={s.tone} title={s.text + was}>after merge: {s.label}</Pill>
      {canary.revision ? <span>revision {canary.revision.generation} of {canary.revision.of}</span> : null}
      <span>{canary.invocations ?? 0} use{canary.invocations === 1 ? '' : 's'}</span>
    </span>
  );
}
