import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, StatCard, Bar, Empty, Loading, ErrorNote } from '../components/ui.jsx';
import { Pager } from '../components/Pager.jsx';
import { SearchBox } from '../components/SearchBox.jsx';
import { searchItems } from '../search.js';
import { skillRecord, skillSchema, useSkillCatalog } from '../skillSearch.js';
import { formatDate } from '../time.js';

/**
 * The dashboard's non-trivial panels, each self-contained enough to be placed anywhere on the
 * board. Every one renders `<Card className="flex h-full flex-col">` and scrolls its own body:
 * a widget owns a grid cell of a size the USER chose, so it must degrade gracefully at any height
 * rather than dictate one.
 */

/** A stat tile that fills its cell. Reads one number out of a source and states what it means. */
export function Stat({ label, value, hint, loading, error }) {
  if (error) return <Card className="flex h-full flex-col justify-center"><ErrorNote error={error} /></Card>;
  return (
    <div className="h-full">
      <StatCard label={label} value={loading ? '…' : value} hint={hint} />
    </div>
  );
}

function ScoreBar({ score }) {
  if (score == null) return <span className="pill bg-hair text-muted">unscored</span>;
  // Banded against the COMBINED score, not Structure gate. The old 85/60 bands were tuned to a structural
  // score that 34 of 36 skills maxed out; against a score where half the points require a real
  // agent run they would paint the whole library red and say nothing. 70 is the approval bar,
  // 25 is "structure only, no evidence" — which is where most of the corpus honestly sits.
  const tone = score >= 70 ? 'bg-ok' : score > 25 ? 'bg-warn' : 'bg-bad';
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 rounded-pill bg-hair overflow-hidden">
        <div className={`h-full rounded-pill ${tone}`} style={{ width: `${score}%` }} />
      </div>
      <span className="text-xs text-muted tabular-nums">{score}/100</span>
    </div>
  );
}

function SkillQualityRow({ s }) {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const passed = (s.breakdown || []).filter((b) => b.includes('✓')).length;
  const total = (s.breakdown || []).length;
  return (
    <div className="py-2.5">
      <div className="flex cursor-pointer items-center justify-between gap-3" onClick={() => setOpen((v) => !v)}>
        <span className="flex items-center gap-2 min-w-0">
          <span className={`text-muted transition-transform duration-300 ease-spring ${open ? 'rotate-90' : ''}`}>›</span>
          <span className="font-medium text-ink truncate">{s.name}</span>
        </span>
        <ScoreBar score={s.score} />
      </div>
      {open && (
        <div className="mt-2 ml-5 space-y-2 border-l border-hair pl-3">
          {/* What the score is MADE of, so a low number is actionable rather than just low. */}
          {s.combined ? (
            <div className="text-xs text-muted">
              structure {s.combined.components.structure.earned}/{s.combined.components.structure.of}
              {' · '}tests {s.combined.components.tests.earned}/{s.combined.components.tests.of}
              {' · '}evidence {s.combined.components.empirical.earned}/{s.combined.components.empirical.of}
              {s.combined.reasons?.[0] ? <span className="text-warn"> · {s.combined.reasons[0]}</span> : null}
              {s.combined.safetyBlocked ? (
                <span className="text-bad"> · Blocked from shipping: {(s.combined.safetyPatterns || []).join('; ')}</span>
              ) : null}
            </div>
          ) : null}
          <div className="text-xs text-muted">
            Structure (shape only): {s.structureScore ?? '—'}/100{s.scoredAt ? ` · scored ${formatDate(s.scoredAt)}` : ''} · {passed}/{total} checks pass
          </div>
          <div className="grid grid-cols-1 gap-0.5 sm:grid-cols-2">
            {(s.breakdown || []).map((b, i) => {
              const ok = b.includes('✓');
              return <div key={i} className={`text-xs ${ok ? 'text-muted' : 'text-warn'}`}>{b.trim()}</div>;
            })}
          </div>
          {s.notes?.length ? (
            <div className="text-xs text-warn">{s.notes.map((n, i) => <div key={i}>▸ {n}</div>)}</div>
          ) : null}
          <button className="btn !py-1 !px-3 mt-1" onClick={(e) => { e.stopPropagation(); nav(`/assets/skills/${s.name}`); }}>View details →</button>
        </div>
      )}
    </div>
  );
}

export function SkillQuality({ sources }) {
  const src = sources.skills;
  const skills = src?.data?.skills;
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  // The rows carry name, description and score; the catalog adds tags, repos, owner and installs, so
  // this box searches the same fields as the skills page.
  const catalog = useSkillCatalog();
  const schema = useMemo(() => skillSchema((s) => ({
    ...(catalog.byName.get(s.name) ?? skillRecord(s)),
    score: typeof s.score === 'number' ? s.score : s.score?.score ?? null,
  })), [catalog.byName]);
  const { filtered, warnings } = useMemo(() => {
    const r = searchItems(skills || [], q, schema);
    return { filtered: [...r.items].sort((a, b) => (a.score ?? -1) - (b.score ?? -1)), warnings: r.warnings };
  }, [skills, q, schema]);
  const slice = filtered.slice((page - 1) * perPage, page * perPage);
  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle right={`${filtered.length} skills`} info="Each skill gets a score out of 100: up to 25 for structure, 25 for shipping a real test, and 50 for being measured in a real agent run. Nearly every skill gets full marks for structure, so most of the score has to come from evidence that the skill works. A new skill needs 70 to pass. Click a row to see the breakdown.">Skill quality</SectionTitle></div>
      {src?.error ? <ErrorNote error={src.error} /> : src?.loading ? <Loading /> : (
        <>
          {/* `widget-head` on the controls too, not just the title: they sit between the heading and
              the scrolling list and would otherwise run 20px past every row under them. */}
          <div className="widget-head shrink-0">
            <div className="mt-3">
              <SearchBox value={q} onChange={(v) => { setQ(v); setPage(1); }} schema={schema} warnings={warnings}
                placeholder="Search skills (try repo:, tag: or score:<70)" />
            </div>
            <Pager total={filtered.length} page={page} perPage={perPage} label="skills"
              onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} />
          </div>
          <div className="widget-scroll min-h-0 flex-1 divide-y divide-hair overflow-y-auto">
            {slice.length === 0 ? <Empty>No skills match.</Empty> : slice.map((s) => <SkillQualityRow key={s.name} s={s} />)}
          </div>
        </>
      )}
    </Card>
  );
}

export function ScoreTrend({ sources }) {
  const src = sources.libraryEvals;
  const runs = (src?.data?.runs || []).filter((r) => r.scores && r.scores.avg != null && !r.dryRun)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const day = (iso) => String(iso).slice(0, 10);

  let body;
  if (src?.error) body = <ErrorNote error={src.error} />;
  else if (src?.loading) body = <Loading />;
  else if (runs.length < 2) {
    body = (
      <Empty>
        Not enough data yet: {runs.length} snapshot{runs.length === 1 ? '' : 's'} so far. The
        library-eval job saves one each time it runs, and a trend needs at least two.
      </Empty>
    );
  } else {
    const w = 560; const h = 96; const pad = 6;
    const vals = runs.map((r) => r.scores.avg);
    // Fixed 0-100 domain: the score IS 0-100, and auto-scaling a 26→28 wiggle to full height
    // would draw drama the data does not contain.
    const x = (i) => pad + (i * (w - 2 * pad)) / (runs.length - 1);
    const y = (v) => h - pad - (v / 100) * (h - 2 * pad);
    const points = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    const first = runs[0]; const last = runs[runs.length - 1];
    body = (
      <>
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="mt-2 min-h-0 w-full flex-1" role="img"
          aria-label={`Average combined score, ${vals[0]} on ${day(first.at)} to ${vals[vals.length - 1]} on ${day(last.at)}`}>
          <line x1={pad} y1={y(70)} x2={w - pad} y2={y(70)} stroke="var(--border-strong)" strokeDasharray="4 4" />
          <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          {vals.map((v, i) => (
            <circle key={i} cx={x(i)} cy={y(v)} r="2.5" fill="var(--accent)" vectorEffect="non-scaling-stroke">
              <title>{`${day(runs[i].at)}: average ${v}, ${runs[i].scores.passing} of ${runs[i].scores.of} skills at 70 or above`}</title>
            </circle>
          ))}
        </svg>
        <div className="mt-1 flex shrink-0 justify-between text-[11px] text-muted tabular-nums">
          <span>{day(first.at)} · {vals[0]}</span>
          <span className="opacity-70">dashed line: 70, the passing score</span>
          <span>{day(last.at)} · {vals[vals.length - 1]}</span>
        </div>
      </>
    );
  }
  return (
    <Card className="flex h-full flex-col">
      <SectionTitle right={runs.length ? `${runs.length} snapshots` : ''}
        info="The average skill score across the whole library (structure 25, tests 25, measured evidence 50), one point per library-eval run. Those runs are free. The line goes up as skills get tests and real measurements.">
        Library score trend
      </SectionTitle>
      {body}
    </Card>
  );
}

export function WorkTypes({ sources }) {
  const src = sources.classification;
  const wt = src?.data?.workTypes || [];
  const max = wt[0]?.count || 0;
  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle right="30d" info="What kind of work each recorded session was: feature, bug fix, test, docs, ops, refactor, or investigation (a session that only read code to answer a question). It is worked out from what the session did, such as reads versus writes and files created versus edited, not from keywords.">Work types</SectionTitle></div>
      <div className="widget-scroll mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto">
        {src?.error ? <ErrorNote error={src.error} /> : src?.loading ? <Loading />
          : wt.length === 0 ? <Empty>No sessions have been sorted yet.</Empty>
            : wt.map((w) => <Bar key={w.workType} label={w.workType} count={w.count} max={max} />)}
      </div>
    </Card>
  );
}

export function FeatureAreas({ sources }) {
  const src = sources.classification;
  const fa = src?.data?.featureAreas || [];
  const max = fa[0]?.count || 0;
  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle right="30d" info="Which part of the product each session touched, with a sub-area when one is known (for example database/schema, database/performance, messaging). Taken from the session transcript. A session that touched several areas counts once in each.">Feature areas</SectionTitle></div>
      <div className="widget-scroll mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto">
        {src?.error ? <ErrorNote error={src.error} /> : src?.loading ? <Loading />
          : fa.length === 0 ? <Empty>No sessions matched a known area.</Empty>
            : fa.map((f) => <Bar key={f.area} label={f.area} count={f.count} max={max} />)}
      </div>
    </Card>
  );
}

export function CandidatesByStatus({ sources }) {
  const src = sources.summary;
  const byStatus = src?.data?.candidatesByStatus || {};
  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle info="Possible new skills and fixes to existing skills, counted by stage. They move in this order: clustered (spotted as repeated work), authoring (being drafted), gated (checked automatically), awaiting_review, approved or rejected, and merged.">Candidates by status</SectionTitle></div>
      <div className="widget-scroll mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto">
        {src?.error ? <ErrorNote error={src.error} /> : src?.loading ? <Loading />
          : Object.entries(byStatus).length === 0 ? <Empty>No candidates yet.</Empty>
            : Object.entries(byStatus).map(([st, n]) => (
              <div key={st} className="flex items-center justify-between text-sm">
                <span className="text-ink">{st}</span><span className="text-muted tabular-nums">{n}</span>
              </div>
            ))}
      </div>
    </Card>
  );
}

/**
 * Capture health — the two step-drop counters, off the board by default.
 *
 * They used to be two of the five headline tiles, and they are not headline numbers: they report
 * that the scrubber failed closed on some steps and that the path deny-list did its job on others.
 * Both are worth COLLECTING and neither is worth a permanent slot, so they are one addable widget
 * rather than two always-on tiles. Nothing about the capture changed — only whether it is on screen.
 */
export function CaptureHealth({ sources }) {
  const src = sources.summary;
  const s = src?.data?.sessions;
  return (
    <Card className="flex h-full flex-col">
      <div className="widget-head"><SectionTitle info="A health check on the session recorder. It says nothing about skill quality. The two counts mean different things: the first is secret removal throwing steps away to be safe, the second is a path filter doing its normal job.">Capture health</SectionTitle></div>
      <div className="widget-scroll mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto">
        {src?.error ? <ErrorNote error={src.error} /> : src?.loading ? <Loading /> : !s ? <Empty>No recording data yet.</Empty> : (
          <>
            <div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-ink">Steps dropped (possible secret)</span>
                <span className="tabular-nums text-warn">{s.droppedByReason?.['verify-failed'] ?? 0}</span>
              </div>
              <p className="text-[11px] text-muted">
                Something that looked like a password or token was still there after cleanup, so the
                step was not saved. This counts steps, spread across {s.droppedSessions ?? 0} session(s).
              </p>
            </div>
            <div>
              <div className="flex items-center justify-between text-sm">
                <span className="text-ink">Steps skipped (blocked path)</span>
                <span className="tabular-nums text-muted">{s.droppedByReason?.['denied-path'] ?? 0}</span>
              </div>
              <p className="text-[11px] text-muted">
                The step touched a path listed in sensitive-paths.yaml. That list covers secret files,
                and also build output and logs. This is expected and is not a cleanup failure.
              </p>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
