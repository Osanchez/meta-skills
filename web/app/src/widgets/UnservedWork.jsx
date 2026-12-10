import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Empty, Loading, ErrorNote, Pill, Modal } from '../components/ui.jsx';

/**
 * Unserved work — "what recurring work has no skill?", answered with a verdict per row.
 *
 * This replaces the "Skill gaps" card and its modal. That widget printed one number per (feature
 * area x repo) bucket and then spent a 90-word tooltip and a four-sentence caveat list explaining
 * what the number did not mean. Measured on the live corpus it produced four rows and not one was
 * a skill gap: two were metaskills building itself, one was the keyword `partition` matching
 * `partitionRealSessions`, and the last two were the SAME two sessions (one task captured twice)
 * counted into two rows.
 *
 * The verbosity and the wrongness were the same defect. Every caveat in that list was a question
 * the detector could answer and did not, so it was recited on every row instead of decided on any.
 * They are decisions now, and a row shows only the ones that actually fired.
 */
export const VERDICTS = {
  unserved: {
    tone: 'warn',
    label: 'Unserved',
    blurb: 'Work that keeps coming up and no current skill covers. Rows like this are worth turning into a skill.',
  },
  'not-routed': {
    tone: 'accent',
    label: 'Not routed',
    blurb: 'A skill already covers this area, but the agent did not load it. Fix that skill\'s description '
      + 'and trigger phrases. A second skill for the same thing makes it harder for the agent to pick the right one.',
  },
  excluded: {
    tone: 'muted',
    label: 'Excluded',
    blurb: 'It came up often enough, but the sessions behind it are weak evidence. It stays listed so you '
      + 'can see it, and it is never treated as a lead.',
  },
};

function VerdictPill({ verdict }) {
  const v = VERDICTS[verdict] || VERDICTS.excluded;
  return <Pill tone={v.tone}>{v.label}</Pill>;
}

/** Support as the rest of the pipeline reports it: sessions and days as SEPARATE numbers. */
function Support({ row }) {
  return (
    <span className="shrink-0 text-xs text-muted tabular-nums">
      {row.sessions} session{row.sessions === 1 ? '' : 's'} · {row.days} day{row.days === 1 ? '' : 's'}
      {row.incidental ? (
        <span title={`${row.incidental} more session(s) only touched this area in passing. They are not counted, but they are kept.`}>
          {' '}· +{row.incidental} in passing
        </span>
      ) : null}
    </span>
  );
}

export function UnservedModal({ id, onClose }) {
  const { data, loading, error } = useApi(() => api.metricsUnserved(id), [id]);
  if (loading || error) {
    return <Modal onClose={onClose} className="max-w-3xl">{loading ? <Loading /> : <ErrorNote error={error} />}</Modal>;
  }
  const { row, evidence, related, successes } = data;
  const v = VERDICTS[row.verdict] || VERDICTS.excluded;
  return (
    <Modal onClose={onClose} className="max-w-3xl">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2"><VerdictPill verdict={row.verdict} /></div>
          <p className="mt-1 text-lg text-ink">{row.area} · {row.anchorRepo}</p>
          <p className="text-xs text-muted">{v.blurb}</p>
        </div>
        <button className="btn !py-1" onClick={onClose}>Close</button>
      </div>

      {/* Only the reasons that FIRED. A reason that did not is absent, not recited as a disclaimer. */}
      {row.reasons.length ? (
        <div className="mt-4">
          <SectionTitle>Why</SectionTitle>
          <ul className="mt-1 space-y-1.5">
            {row.reasons.map((r) => (
              <li key={r.code} className="text-xs text-muted">
                <span className={r.advisory ? 'text-muted' : 'text-warn'}>{r.code}</span>
                {r.advisory ? <span className="ml-1 text-[10px] uppercase tracking-wide text-muted">info only</span> : null}
                <span className="block">{r.detail}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {row.coveringSkills.length ? (
        <div className="mt-4">
          <SectionTitle info="Found by matching this area's keywords against each skill's text. It means a skill talks about this subject. It does not prove the skill would have helped.">
            Skills that already cover this area <span className="ml-1 text-[10px] uppercase tracking-wide text-warn">keyword match</span>
          </SectionTitle>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {row.coveringSkills.map((sk) => (
              <Link key={sk.name} to={`/assets/skills/${sk.name}`}
                title={`matched: ${sk.matched.join(', ')}`}
                className="pill bg-hair text-ink hover:bg-hair/60">{sk.name}</Link>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-4">
        <SectionTitle right={`${evidence.length}`}>
          The sessions behind it
          <span className="ml-2 text-[11px] font-normal text-muted">
            {successes}/{evidence.length} ended successfully · {row.attributableSessions}/{row.sessions} changed files outside the agent's scratch space
          </span>
        </SectionTitle>
        <div className="mt-1 space-y-1">
          {evidence.map((e) => (
            <div key={e.sessionId} className="flex items-start justify-between gap-3 text-xs">
              <span className="min-w-0 flex-1" title={e.sessionId}>
                <span className="block truncate text-ink">{e.prompt || e.title || e.sessionId}</span>
                <span className="block truncate text-[10px] text-muted">
                  {e.ticket ? `${e.ticket} · ` : ''}{e.repoName || 'unknown repo'}
                  {e.source ? ` · ${e.source}` : ''}
                  {e.stepCount ? ` · ${e.stepCount} steps` : ''}
                </span>
              </span>
              <span className={e.outcome === 'success' ? 'text-ok' : e.outcome === 'failure' ? 'text-bad' : 'text-muted'}>
                {e.outcome}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Two rows built on one set of sessions is one finding printed twice, and nothing used to say so. */}
      {row.sharedEvidence?.length ? (
        <p className="mt-3 text-xs text-warn">
          {row.sharedEvidence.length} of these session(s) also count toward{' '}
          {[...new Set(row.sharedEvidence.flatMap((x) => x.alsoIn))].join(', ')}. That is the same evidence counted twice.
        </p>
      ) : null}

      <div className="mt-4">
        <SectionTitle>What to do</SectionTitle>
        {related.length ? (
          <p className="mt-1 text-xs text-muted">
            Already acted on: {related.map((r) => `${r.skillName} (${r.status})`).join(', ')}.
          </p>
        ) : row.verdict === 'not-routed' ? (
          <p className="mt-1 text-xs text-muted">
            No new skill needed. Open the skill(s) above and broaden the description and trigger
            phrases so the agent picks them for this kind of task.
          </p>
        ) : row.verdict === 'excluded' ? (
          <p className="mt-1 text-xs text-muted">Nothing. The reasons above explain why this row is not worth acting on.</p>
        ) : (
          <p className="mt-1 text-xs text-muted">
            Read the sessions, then draft the skill from the{' '}
            <Link to="/review?qtab=clusters" className="text-accent hover:underline">Clusters tab</Link>.
            That tab groups the steps people took (short stretches cut out of sessions), and this row
            groups by topic, so the two will not match exactly. Use this row to know where to look.
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * The card. One line per row, grouped by verdict, excluded rows collapsed behind a disclosure —
 * present because a widget that silently shrank is indistinguishable from a detector that stopped
 * working, but never competing with the leads for attention.
 */
export function UnservedWorkWidget({ sources, openRow, setOpenRow }) {
  const [showExcluded, setShowExcluded] = useState(false);
  const src = sources.dead;
  const data = src?.data?.unservedWork || null;
  const rows = data?.rows || [];
  const corpus = data?.corpus;
  const leads = rows.filter((r) => r.verdict !== 'excluded');
  const excluded = rows.filter((r) => r.verdict === 'excluded');
  const counts = { unserved: 0, 'not-routed': 0, excluded: excluded.length };
  for (const r of leads) counts[r.verdict] += 1;

  const Row = ({ r }) => (
    <button onClick={() => setOpenRow(r.id)}
      className="flex w-full items-center justify-between gap-3 rounded px-1 py-1 text-left hover:bg-hair/40">
      <span className="flex min-w-0 items-center gap-2">
        <VerdictPill verdict={r.verdict} />
        <span className="truncate text-sm text-ink">{r.area} · {r.anchorRepo}</span>
      </span>
      <Support row={r} />
    </button>
  );

  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle
        right={`${counts.unserved} unserved · ${counts['not-routed']} not routed · ${counts.excluded} excluded`}
        info={'Parts of the product worked on by hand in 3 or more sessions in the last 30 days, with no skill '
          + 'used. Rows are grouped by area and repo, and each gets a verdict. Unserved: no skill covers it. '
          + 'Not routed: a skill covers it but was not loaded. Excluded: the evidence is weak, for example work '
          + 'on this app itself, sessions that changed no real files, or an agent tool that rarely reports '
          + 'skill use. A task recorded twice counts once, and this app\'s own test runs are left out. A row '
          + 'shows where to look; skills are drafted from the Clusters tab.'}>
        Unserved work
      </SectionTitle></div>

      <div className="widget-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mt-3 space-y-1">
          {src?.error ? <ErrorNote error={src.error} />
            : src?.loading ? <Loading />
              : leads.length === 0
                ? <Empty>Nothing to act on. Every area that kept coming up either has a skill covering it or was excluded below.</Empty>
                : leads.map((r) => <Row key={r.id} r={r} />)}
        </div>

        {excluded.length ? (
          <div className="mt-3 border-t border-hair pt-2">
            <button className="flex w-full items-center gap-2 text-left text-xs text-muted hover:text-ink"
              onClick={() => setShowExcluded((v) => !v)}>
              <span className={`transition-transform duration-300 ease-spring ${showExcluded ? 'rotate-90' : ''}`}>›</span>
              {excluded.length} row{excluded.length === 1 ? '' : 's'} came up often enough but {excluded.length === 1 ? 'was' : 'were'} excluded
            </button>
            {showExcluded ? (
              <div className="mt-1 space-y-1">
                {excluded.map((r) => (
                  <div key={r.id}>
                    <Row r={r} />
                    <p className="ml-1 truncate text-[10px] text-muted" title={r.reasons.map((x) => x.detail).join(' ')}>
                      {r.reasons.filter((x) => !x.advisory).map((x) => x.code).join(' · ') || 'no blocking reason'}
                    </p>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* What the rows were derived FROM. Stated once, at the bottom, instead of per row. */}
      {corpus ? (
        <p className="mt-3 shrink-0 border-t border-hair pt-2 text-[11px] text-muted">
          {corpus.consideredSessions} session(s) considered: {corpus.realSessions} real out of{' '}
          {corpus.capturedSessions} recorded ({corpus.evalRunsExcluded} test runs left out),{' '}
          {corpus.inWindow} in the last {corpus.windowDays} days
          {corpus.duplicatesCollapsed?.length
            ? `, ${corpus.duplicatesCollapsed.length} duplicate recording(s) merged` : ''}
          {'. '}
          Sessions that used a skill, per agent tool:{' '}
          {corpus.harnessObservation.bySource.map((h) => `${h.source} ${h.withSkill}/${h.sessions}`).join(', ')}.
        </p>
      ) : null}
    </Card>
  );
}
