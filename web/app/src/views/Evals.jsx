import { useState, useEffect } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, StatCard, Pill, Empty, Loading, ErrorNote, Modal } from '../components/ui.jsx';
import { DataTable } from '../components/DataTable.jsx';
import { TERMS, explainLift, explainRegression, explainVerdict, describeOverlap } from '../evalTerms.js';
import { HarnessBadge, HarnessList } from '../components/HarnessBadge.jsx';
import { harnessMeta, parseGroupKey, resultGroupKey } from '../harness.js';
import { readTargets, writeTargets } from '../probeFrontmatter.js';
import { SearchBox } from '../components/SearchBox.jsx';
import { searchItems } from '../search.js';
import { skillRecord, skillSchema, useSkillCatalog } from '../skillSearch.js';
import { formatTimestamp, formatUtc } from '../time.js';

/** Evaluation rows name a skill; the catalog supplies the rest, so every skill field is searchable. */
function evalSchema(catalog, extra = {}) {
  return skillSchema((r) => catalog.byName.get(r.skill) ?? skillRecord({ name: r.skill }), extra);
}

/**
 * Evaluation — the audit trail for Tier-3 skill evaluations: what ran, which skills were involved,
 * how long it took, what it cost, and how far it got.
 *
 * The four-card totals row (Runs / Trials / Tokens / Spend) was removed as redundant: every
 * figure it summed is stated per row in the table below, per skill on that skill's own Test
 * history card, and library-wide in the process header above it. Three places saying the same
 * number is not three confirmations — it is three things to keep in agreement.
 *
 * HISTORY ONLY. The measurement QUEUE used to sit here and did not belong: this page is about runs
 * that already happened, and the queue is about spending money on runs that have not. It split
 * along its own seam — per-skill "queue this one" onto that skill's Tests tab, the global
 * sequential loop and its dollar cap onto the Dashboard. See components/MeasurementQueue.jsx.
 *
 * Written for someone who has never used this tool. Every number is paired with a plain sentence
 * saying what it means, because the raw figures are not merely opaque — they mislead. "regression
 * +0pp" reads as good news to a newcomer when it frequently means "this experiment could not have
 * detected a problem".
 *
 * Definitions live AT THE POINT OF USE — on the header, stat, or value they describe — never
 * collected into a glossary. A glossary asks the reader to leave what they are looking at, hold a
 * definition in their head, and come back; the term they needed is the one already under their
 * cursor. `evalTerms.js` remains the single source for the wording so it cannot drift between
 * views, but nothing renders the whole set as a block.
 *
 * The display rules mirror what the readers enforce:
 *   - an unfinished session reads `incomplete`, never as a smaller successful run;
 *   - `--skip-agent` trials are shown but marked, and contribute no tokens or cost;
 *   - unknown cost renders as `—`, never as `$0.00`.
 */

const fmt = {
  rel(iso) {
    return formatTimestamp(iso, { fallback: '—' });
  },
  dur(ms) {
    if (!ms) return '—';
    const s = Math.round(ms / 1000);
    return s < 90 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  },
  tok(n) {
    // "73584.1k" is a number nobody can read; over a million, say millions.
    if (!n) return '—';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  },
  usd(n) {
    // A run whose usage never parsed has unknown cost. Zero would be a claim, and a false one.
    if (n == null || n === 0) return '—';
    return `$${n.toFixed(2)}`;
  },
};

const STATUS_TONE = { success: 'ok', failed: 'bad', incomplete: 'warn', unknown: 'muted' };
const STATUS_PLAIN = {
  success: 'Ran to completion.',
  failed: 'The runner hit an error.',
  incomplete: TERMS.incomplete.short,
  unknown: 'Ended without a recognised status.',
};

/** A term with its definition on hover — the same text everywhere the term appears. */
function Term({ id, children }) {
  const t = TERMS[id];
  return (
    <span title={t ? `${t.short}\n\n${t.long}` : undefined}
      className="cursor-help border-b border-dotted border-hair-strong">
      {children || t?.label}
    </span>
  );
}

function SkillLink({ name }) {
  if (!name) return <span className="text-muted">—</span>;
  return <Link to={`/assets/skills/${encodeURIComponent(name)}`} className="text-accent hover:underline">{name}</Link>;
}

/** The case id is `<owner-skill>__<test>` — the owner is a real skill and worth linking. */
function CaseLink({ value }) {
  if (!value) return <span className="text-muted">—</span>;
  const [owner, ...rest] = String(value).split(value.includes('__') ? '__' : '/');
  return (
    <span>
      <SkillLink name={owner} />
      <span className="text-muted"> / {rest.join('/')}</span>
    </span>
  );
}

const termTitle = (id) => (TERMS[id] ? `${TERMS[id].short}\n\n${TERMS[id].long}` : undefined);
const trialOutcome = (t) => (t.status === 'pass' ? 'passed' : t.status === 'fail' ? 'failed' : t.status);

const TRIAL_COLUMNS = [
  {
    id: 'condition', label: 'Condition', width: 120, filter: 'values', defaultFilter: true, title: termTitle('conditions'),
    value: (t) => (t.condition === 'skill' ? 'with skill' : 'no skills'),
    render: (t) => <Pill tone={t.condition === 'skill' ? 'accent' : 'muted'}>{t.condition === 'skill' ? 'with skill' : 'no skills'}</Pill>,
  },
  {
    id: 'task', label: 'Task', width: 260, filter: 'values', value: (t) => t.case ?? null,
    title: 'The task the agent was given, and which skill owns it. Both sides get the exact same prompt, and the agent is never told a skill exists.',
    render: (t) => <span><CaseLink value={t.case} /><span className="text-xs text-muted"> · run {t.run}</span></span>,
  },
  {
    id: 'outcome', label: 'Outcome', width: 130, filter: 'values', defaultFilter: true, title: TERMS.passRate.long, value: trialOutcome,
    render: (t) => (
      <span>
        <Pill tone={t.status === 'pass' ? 'ok' : t.status === 'fail' ? 'bad' : 'muted'}>{trialOutcome(t)}</Pill>
        {t.agentRan === false && <span className="ml-1 text-xs text-muted" title={TERMS.measuredTrials.long}>plumbing</span>}
      </span>
    ),
  },
  { id: 'time', label: 'Time', width: 90, filter: 'range', title: 'Wall-clock time for this single agent run.', value: (t) => t.durationMs ?? null, render: (t) => fmt.dur(t.durationMs), className: 'tabular-nums' },
  { id: 'tokens', label: 'Tokens', width: 100, filter: 'range', title: termTitle('tokens'), value: (t) => t.usage?.total ?? null, render: (t) => fmt.tok(t.usage?.total), className: 'tabular-nums' },
  { id: 'cost', label: 'Cost', width: 90, filter: 'range', title: 'Model spend for this single trial.', value: (t) => t.usage?.costUsd ?? null, render: (t) => fmt.usd(t.usage?.costUsd), className: 'tabular-nums' },
  {
    id: 'installed', label: 'Skills installed', width: 200, defaultHidden: true, filter: 'values', value: (t) => t.skillsInstalled ?? [],
    title: 'What was actually installed for this trial, as checked by the runner afterwards. A baseline that quietly had a skill in it would give a believable but wrong number.',
    // The PROVEN installed set, asserted by the runner — not the set it intended to install.
    render: (t) => (t.skillsInstalled?.length ? t.skillsInstalled.map((x, i) => <span key={x}>{i ? ', ' : ''}<SkillLink name={x} /></span>) : <span className="text-muted">none</span>),
  },
  { id: 'content', label: 'Content', width: 100, defaultHidden: true, filter: 'range', title: termTitle('content'), value: (t) => t.requiredContent ?? null, className: 'tabular-nums' },
  { id: 'turns', label: 'Turns', width: 80, defaultHidden: true, filter: 'range', value: (t) => t.usage?.turns ?? null, className: 'tabular-nums',
    title: 'How many turns the agent took. A shorter, cheaper run that scores worse is worth a look: the skill may have pushed the agent to a quick wrong answer.' },
];

function Detail({ evalId, onClose }) {
  const { data, error } = useApi(() => api.evalSession(evalId), [evalId]);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading label="Loading trials…" />;
  const { session: s, outcome } = data;
  const plumbing = s.trials.filter((t) => t.agentRan === false).length;
  const kindTerm = s.kind === 'regression' ? TERMS.regression : TERMS.lift;

  return (
    <Card>
      <SectionTitle right={<button className="btn" onClick={onClose}>close</button>}>
        {s.kind} · {s.skill} <HarnessBadge id={s.harness} className="ml-1" />
      </SectionTitle>

      <p className="mt-2 text-sm text-muted">
        <strong className="text-ink">{kindTerm.short}</strong> {kindTerm.long}
      </p>

      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard label="Status" value={s.status} hint={STATUS_PLAIN[s.status] || ''} />
        <StatCard label="Wall time" value={fmt.dur(s.durationMs)} hint={`${s.measuredTrials} ${TERMS.measuredTrials.label.toLowerCase()}. ${TERMS.measuredTrials.long}`} />
        <StatCard label="Tokens" value={fmt.tok(s.tokens)} hint={TERMS.tokens.long} />
        <StatCard label="Cost" value={fmt.usd(s.costUsd)} hint={`Model: ${s.model || 'default'}. A dash means the run reported no usable cost figure. Don't read it as zero.`} />
      </div>

      {s.plannedTrials ? (
        <div className="mt-3">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-hair">
            <div className="h-full rounded-full bg-accent transition-all duration-500 ease-spring"
              style={{ width: `${Math.min(100, Math.round((s.completedTrials / s.plannedTrials) * 100))}%` }} />
          </div>
          <div className="mt-1 text-xs text-muted">{s.completedTrials} of {s.plannedTrials} planned trials</div>
        </div>
      ) : null}

      {s.status === 'incomplete' && (
        <p className="mt-3 text-sm text-warn">
          This run was interrupted before it finished. The trials below are real, but they are only
          part of a measurement, so don&apos;t read them as a finished result.
        </p>
      )}
      {plumbing > 0 && (
        <p className="mt-3 text-sm text-muted">
          {plumbing} trial(s) ran with <code>--skip-agent</code>. These only test the setup, against an
          untouched copy of the repo. They are listed below but add no tokens, cost, or result.
        </p>
      )}
      {s.error && <p className="mt-3 text-sm text-bad">{s.error}</p>}

      <div className="mt-4">
        <DataTable id="eval-trials" columns={TRIAL_COLUMNS} rows={s.trials} label="trials" compact />
      </div>

      {/* The scored verdict lives in bench/results, separate from what the run cost. Joined, not
          merged: a session can exist with no result, and a result with no session. */}
      <div className="mt-5 border-t border-hair pt-4">
        <SectionTitle info={`${TERMS.gated.label}: ${TERMS.gated.long}\n\n${TERMS.smoke.label}: ${TERMS.smoke.long}\n\n${TERMS.harness.label}: ${TERMS.harness.long}`}
          right={<Link to={`/assets/skills/${encodeURIComponent(s.skill)}`} className="text-accent hover:underline">open skill →</Link>}>
          What this says about {s.skill}
        </SectionTitle>
        {/* ONE BLOCK PER HARNESS, this session's own first. The stored result is split by the engine
            that produced it (lib/skill-eval.mjs `byHarness`), because Claude Code and Kiro measure
            the same skill differently and a verdict from one must not be read as the other's. */}
        {(() => {
          const own = s.harness ?? outcome?.harness ?? null;
          // `harnesses` are comparability-group keys (provider|model|loopVersion, or a legacy id).
          // A session stamped only with a provider id matches the first group of that provider.
          const headKey = outcome ? resultGroupKey(outcome) : null;
          const ids = outcome?.harnesses?.length ? [...outcome.harnesses] : (outcome ? [headKey] : []);
          const isOwn = (h) => Boolean(own) && (h === own || parseGroupKey(h).provider === own);
          if (own && !ids.some(isOwn)) ids.unshift(own);
          ids.sort((a, b) => (isOwn(a) ? -1 : isOwn(b) ? 1 : 0));
          return ids.map((h) => {
            const o = outcome?.byHarness?.[h] ?? (headKey === h ? outcome : null);
            return (
              <div key={h} className={`well mt-2 ${isOwn(h) ? 'border-accent/40' : ''}`}>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <HarnessBadge id={h} />
                  <span className="text-muted">
                    {isOwn(h) ? 'this session’s provider' : 'a different provider, model or loop version, so a separate experiment on the same skill'}
                    {headKey === h ? ' · the newest result, which the skill’s score uses' : ''}
                    {harnessMeta(h).legacy ? ' · legacy run, never the headline' : ''}
                    {headKey === h && outcome?.headlineIsLegacy ? ' · no current-provider result exists yet' : ''}
                  </span>
                </div>
                {o ? <OutcomeReading o={o} /> : (
                  <p className="mt-1 text-xs text-muted">No finished measurement is stored for this provider and model. The session may have stopped before it wrote a result.</p>
                )}
              </div>
            );
          });
        })()}
        {!outcome && (
        <div className="mt-2 space-y-2 text-sm">
          <p><strong className="text-ink"><Term id="lift" />:</strong> <span className="text-muted">{explainLift(outcome)}</span></p>
          {explainVerdict(outcome) && (
            <p className={outcome.verdict === 'REGRESSION' ? 'text-bad' : outcome.verdict === 'EFFICIENCY_REGRESSION' ? 'text-bad' : outcome.verdict === 'NO_BENEFIT' ? 'text-warn' : ''}>
              <strong className="text-ink"><Term id="verdict" />:</strong>{' '}
              <span className={outcome.verdict === 'REGRESSION' || outcome.verdict === 'NO_BENEFIT' ? '' : 'text-muted'}>
                {explainVerdict(outcome)}
              </span>
            </p>
          )}
          <p><strong className="text-ink"><Term id="regression" />:</strong> <span className="text-muted">{explainRegression(outcome?.regression)}</span></p>
          {/* Printed beside the verdict, never folded into it: a flaky condition can produce a
              headline gain that the next run would erase. */}
          {[['with skill', outcome?.skill], ['no skills', outcome?.noskill]].map(([label, c]) => c && (
            <p key={label}>
              <strong className="text-ink"><Term id="consistency">{label}</Term>:</strong>{' '}
              <span className={c.flaky ? 'text-warn' : 'text-muted'}>
                {!c.consistencyMeasurable
                  ? `only ${c.k} run(s), so consistency can’t be measured (needs 3)`
                  : c.flaky
                    ? `FLAKY: passed ${Math.round(c.passAt1 * c.k)} of ${c.k} runs. Treat this as unmeasured, not as a partial pass.`
                    : `passed ${c.passAllK ? 'every' : 'none'} of ${c.k} runs`}
                {c.staleRunsIgnored ? ` · ${c.staleRunsIgnored} older run(s) from an earlier session left out` : ''}
              </span>
            </p>
          ))}
          {outcome?.regression?.weakProbes?.length > 0 && (
            <p className="text-warn"><Term id="weakProbe">Weak probe</Term> (already fails without any skill, so a drop can&apos;t show up):{' '}
              {outcome.regression.weakProbes.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
            </p>
          )}
          {outcome?.regression?.contentRegressed?.length > 0 && (
            <p className="text-bad">Content got worse on{' '}
              {outcome.regression.contentRegressed.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
            </p>
          )}
          {outcome?.regression?.efficiencyRegressed?.length > 0 && (
            <p className="text-bad">Just as good, but clearly more expensive on{' '}
              {outcome.regression.efficiencyRegressed.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
            </p>
          )}
        </div>
        )}
      </div>
    </Card>
  );
}

/** The plain-language reading of ONE harness's stored result — lift, verdict, transfer, consistency. */
function OutcomeReading({ o }) {
  return (
    <div className="mt-2 space-y-2 text-sm">
      <p><strong className="text-ink"><Term id="lift" />:</strong> <span className="text-muted">{explainLift(o)}</span></p>
      {explainVerdict(o) && (
        <p className={o.verdict === 'REGRESSION' ? 'text-bad' : o.verdict === 'EFFICIENCY_REGRESSION' ? 'text-bad' : o.verdict === 'NO_BENEFIT' ? 'text-warn' : ''}>
          <strong className="text-ink"><Term id="verdict" />:</strong>{' '}
          <span className={o.verdict === 'REGRESSION' || o.verdict === 'NO_BENEFIT' ? '' : 'text-muted'}>
            {explainVerdict(o)}
          </span>
        </p>
      )}
      <p><strong className="text-ink"><Term id="regression" />:</strong> <span className="text-muted">{explainRegression(o?.regression)}</span></p>
      {[['with skill', o?.skill], ['no skills', o?.noskill]].map(([label, c]) => c && (
        <p key={label}>
          <strong className="text-ink"><Term id="consistency">{label}</Term>:</strong>{' '}
          <span className={c.flaky ? 'text-warn' : 'text-muted'}>
            {!c.consistencyMeasurable
              ? `only ${c.k} run(s), so consistency can’t be measured (needs 3)`
              : c.flaky
                ? `FLAKY: passed ${Math.round(c.passAt1 * c.k)} of ${c.k} runs. Treat this as unmeasured, not as a partial pass.`
                : `passed ${c.passAllK ? 'every' : 'none'} of ${c.k} runs`}
            {c.staleRunsIgnored ? ` · ${c.staleRunsIgnored} older run(s) from an earlier session left out` : ''}
          </span>
        </p>
      ))}
      {o?.regression?.weakProbes?.length > 0 && (
        <p className="text-warn"><Term id="weakProbe">Weak probe</Term> (already fails without any skill, so a drop can&apos;t show up):{' '}
          {o.regression.weakProbes.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
        </p>
      )}
      {o?.regression?.contentRegressed?.length > 0 && (
        <p className="text-bad">Content got worse on{' '}
          {o.regression.contentRegressed.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
        </p>
      )}
      {o?.regression?.efficiencyRegressed?.length > 0 && (
        <p className="text-bad">Just as good, but clearly more expensive on{' '}
          {o.regression.efficiencyRegressed.map((c, i) => <span key={c}>{i ? ', ' : ''}<CaseLink value={c} /></span>)}.
        </p>
      )}
    </div>
  );
}

/**
 * The page header: what evaluation IS, and the states a skill moves through.
 *
 * It is here because the numbers below are meaningless without it. A reader who does not know that
 * "screened" means no agent has ever run the skill will read a page of green rows as a healthy
 * library, when it is the opposite — and that misreading is the single failure this whole layer
 * exists to prevent.
 */
function ProcessHeader({ states, counts, total, selected, onSelect }) {
  return (
    <Card>
      <SectionTitle
        right={selected ? <button className="btn !py-1" onClick={() => onSelect('')}>Show all</button> : null}
        info="The free checks run on every skill automatically. The steps that run a real agent cost money, so you start them yourself, one skill at a time.">
        How a skill gets evaluated
      </SectionTitle>
      <p className="mt-2 max-w-3xl text-sm text-muted">
        Every skill gets free checks for structure, size and safety. Those can&apos;t tell you
        whether it <em>works</em>. For that, a real agent has to run tasks, in two tests. Lift checks
        whether the skill helps with its own task. Regression checks whether carrying it makes the
        agent worse at unrelated work. A skill can pass the first and still do more harm than good,
        so it needs both, and one run of either proves nothing.
      </p>
      {/* The cards ARE the filter. A legend that shows a live count and then makes you retype the
          state name somewhere else is two controls for one idea; clicking the number you just read
          is the obvious gesture. A state with no skills in it stays inert — a filter that can only
          ever return nothing reads as a broken filter, not an empty one. */}
      <div className="mt-4 flex flex-wrap gap-2">
        {states.map((st) => {
          const n = counts[st.id] || 0;
          const active = selected === st.id;
          return (
            <button key={st.id} type="button" title={st.long} disabled={!n}
              aria-pressed={active}
              onClick={() => n && onSelect(active ? '' : st.id)}
              className={`min-w-[150px] flex-1 rounded-xl2 border px-3 py-2 text-left transition-all duration-300 ease-spring ${
                !n ? 'border-hair opacity-50 cursor-default'
                  : active ? 'border-accent bg-accent-soft shadow-sm'
                    : 'border-hair bg-panel hover:border-hair-strong'}`}>
              <div className="flex items-baseline justify-between gap-2">
                <Pill tone={st.tone}>{st.label}</Pill>
                <span className="font-display text-lg font-semibold text-ink tabular-nums">{n}</span>
              </div>
              <div className="mt-1 text-[11px] leading-tight text-muted">{st.short}</div>
            </button>
          );
        })}
      </div>
      <p className="mt-3 text-xs text-muted">
        {total} skill(s){selected ? '. Click the highlighted card again to clear the filter' : ' · click a card to filter the list below'}.
        Each skill is in exactly one state. If you edit a skill after it was measured, it moves to{' '}
        <strong className="text-ink">Stale</strong>: the old numbers describe text that no longer
        exists, so they stop counting.
      </p>
    </Card>
  );
}

/**
 * A skill's current state, with what it is waiting on.
 *
 * The "waiting on" half is what makes this a process rather than a label: every state except
 * Confirmed has a named next step and the command that performs it.
 */
function StateCell({ row, states, steps }) {
  const def = states.find((s) => s.id === row.state);
  const stepLabel = (id) => steps.find((s) => s.id === id)?.label ?? id;
  const detail = row.stale?.length
    ? `${row.stale.map(stepLabel).join(' + ')} measured on an older version`
    : row.missing?.length === steps.length
      ? 'no agent has run it'
      : row.missing?.length
        ? `${row.missing.map(stepLabel).join(' + ')} never run`
        : row.underpowered?.length
          ? `${row.underpowered.map(stepLabel).join(' + ')} has ${Math.min(...row.underpowered.map((id) => row.k[id]))} run(s) per side, needs ${row.minK}`
          : `runs per side: ${row.k.lift} lift, ${row.k.regression} regression`;
  return (
    <div>
      <Pill tone={def?.tone || 'muted'}>{def?.label || row.state}</Pill>
      <div className="mt-0.5 text-[11px] text-muted">{detail}</div>
    </div>
  );
}

/**
 * The library-wide regression job's history — a DIFFERENT experiment from the Tier-3 runs below,
 * and rendered as its own card so the two can never be read as one series. These runs are free and
 * static: they say what changed across the corpus, never whether a skill helps. A green row here is
 * not a clean bill of health, which is why the Tier-3 debt columns sit right next to the result.
 */
/**
 * The shared regression probe pool — a LIBRARY-level asset, shown at library level.
 *
 * It is here and not on a skill's Tests tab because a probe belongs to no skill. It asserts no
 * skill's conventions, an unaided agent passes it every time, and it is run as a foreign case
 * against every skill in the library. Nesting one under whichever skill happened to store the file
 * is what made that skill the only one that could never be measured against it.
 *
 * Calibration is surfaced rather than tucked into a CLI, because an uncalibrated probe does not
 * fail loudly — it reports "no regression" for the entire corpus, which is the most expensive kind
 * of quiet wrong answer this system can produce.
 */
/**
 * Create, edit or agent-draft a probe. Calibration is shown on save, never deferred.
 *
 * The agent path is grounded in the `write-regression-probe` skill: the server renders that SKILL
 * into the prompt rather than describing a probe inline. Asked for "a probe" with no skill in
 * context, a model writes a LIFT test — that is what the corpus is full of, so that is what it
 * reaches for. Nothing the model returns is written until a human presses Save.
 */
/**
 * Which skill(s) a probe is AIMED at — the ones whose over-reach its task sits next to. Every probe
 * still runs against every skill; this is what tells a reader which regression result to read the
 * probe for, and what shows up on that skill's own page. Edits the `targets:` line of the file.
 */
function TargetPicker({ content, onChange }) {
  const { data } = useApi(() => api.skills(), []);
  const [pick, setPick] = useState('');
  const targets = readTargets(content);
  const names = (data?.skills ?? []).map((sk) => sk.name).filter((n) => !targets.includes(n)).sort();
  const set = (next) => onChange(writeTargets(content ?? '', next));
  return (
    <div className="mt-3 rounded-lg border border-hair p-3">
      <div className="text-xs text-muted">
        Aimed at: the skill(s) most likely to interfere with this task. It still runs against every skill.
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {targets.length ? targets.map((t) => (
          <span key={t} className="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] text-accent">
            {t}
            <button className="opacity-70 hover:opacity-100" title={`Remove ${t}`} onClick={() => set(targets.filter((x) => x !== t))}>×</button>
          </span>
        )) : <span className="text-[11px] text-warn">none set, so nobody will know which skill this probe is really testing</span>}
        <select className="field !w-56 !py-1 text-[11px]" value={pick} disabled={!content}
          onChange={(e) => { const v = e.target.value; setPick(''); if (v) set([...targets, v]); }}>
          <option value="">add a skill…</option>
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
    </div>
  );
}

/** Before a draft exists: which skill(s) the agent should aim the probe at. */
function DraftTargets({ value, onChange }) {
  const { data } = useApi(() => api.skills(), []);
  const names = (data?.skills ?? []).map((sk) => sk.name).filter((n) => !value.includes(n)).sort();
  return (
    <div className="text-xs text-muted">
      Aim it at (optional): the skill(s) most likely to interfere with this task
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        {value.map((t) => (
          <span key={t} className="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] text-accent">
            {t}<button className="opacity-70 hover:opacity-100" onClick={() => onChange(value.filter((x) => x !== t))}>×</button>
          </span>
        ))}
        <select className="field !w-56 !py-1 text-[11px]" value="" onChange={(e) => e.target.value && onChange([...value, e.target.value])}>
          <option value="">add a skill…</option>
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
    </div>
  );
}

function ProbeEditor({ name, onClose, onSaved }) {
  const creating = !name;
  const [content, setContent] = useState(creating ? '' : null);
  const [probeName, setProbeName] = useState(name || '');
  const [brief, setBrief] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [result, setResult] = useState(null);
  const [rationale, setRationale] = useState(null);

  useEffect(() => {
    if (creating) return;
    api.probe(name).then((d) => setContent(d.content)).catch((e) => setErr(e.message));
  }, [name, creating]);

  const [draftTargets, setDraftTargets] = useState([]);
  const draft = async () => {
    setBusy('draft'); setErr(''); setRationale(null);
    try {
      const d = await api.probeDraft({ brief, targets: draftTargets });
      setContent(d.files[0].content);
      if (!probeName) setProbeName(d.name);
      setRationale({ rationale: d.rationale, coverageAdded: d.coverageAdded });
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };

  const save = async () => {
    setBusy('save'); setErr(''); setResult(null);
    try {
      const r = await api.probeSave(probeName, content, creating ? 'create' : 'update');
      setResult(r);
      onSaved?.();
    } catch (e) { setErr(e.message); } finally { setBusy(''); }
  };

  return (
    <Modal onClose={onClose} className="max-w-3xl">
      <SectionTitle>{creating ? 'New regression probe' : `Edit probe · ${name}`}</SectionTitle>
      <p className="mt-1 text-xs text-muted">
        An ordinary task that belongs to no skill. It must PASS with nothing installed. Then, if it
        fails once a skill is installed, you know the skill caused it. Every skill is tested against it.
      </p>

      {creating && (
        <div className="mt-3 space-y-2 rounded-lg border border-hair p-3">
          <label className="block text-xs text-muted">
            Name
            <input className="field mt-1 block w-64" value={probeName} placeholder="go-json-round-trip"
              onChange={(e) => setProbeName(e.target.value)} />
          </label>
          <DraftTargets value={draftTargets} onChange={setDraftTargets} />
          <label className="block text-xs text-muted">
            Ask an agent to draft it (optional). What should it cover?
            <textarea className="field mt-1 block h-16 w-full font-mono text-[11px]" value={brief}
              placeholder="ordinary Go work in go-services; the pool only covers web-app Python"
              onChange={(e) => setBrief(e.target.value)} />
          </label>
          <button className="btn !py-1" disabled={!!busy} onClick={draft}
            title="Drafts it with the model, using the write-regression-probe skill as its guide. Nothing is saved until you review it and press Save.">
            {busy === 'draft' ? 'drafting…' : 'Draft with agent'}
          </button>
        </div>
      )}

      {rationale && (
        <div className="mt-2 rounded-md border border-hair p-2 text-[11px] text-muted">
          {rationale.rationale && <p><span className="text-ink">Catches:</span> {rationale.rationale}</p>}
          {rationale.coverageAdded && <p className="mt-1"><span className="text-ink">Coverage added:</span> {rationale.coverageAdded}</p>}
          <p className="mt-1 italic">This is the model&apos;s own claim, not a measurement. Calibration, which runs when you save, is the real check.</p>
        </div>
      )}

      {content ? <TargetPicker content={content} onChange={setContent} /> : null}

      <textarea className="field mt-3 block h-80 w-full font-mono text-[11px]"
        value={content ?? ''} placeholder="loading…" onChange={(e) => setContent(e.target.value)} />

      {result && (
        <div className="mt-2 space-y-2 rounded-md border border-hair p-2 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="text-muted">Saved.</span>
            <ProbeStatus status={result.report?.status ?? (result.calibrated ? 'ready' : 'broken')} reasons={result.reasons} />
            {!result.calibrated && <span className="text-bad">Until it&apos;s fixed, it would report &ldquo;no regression&rdquo; for every skill.</span>}
          </div>
          {result.report ? <ProbeAnswers report={result.report} /> : null}
          {(result.deadChecks || []).length > 0 && (
            <p className="text-bad">Checks the good answer can't pass (fix the check, not the task): {result.deadChecks.join('; ')}</p>
          )}
          {(result.parseErrors || []).map((r, i) => <p key={`p${i}`} className="text-bad">· {r}</p>)}
        </div>
      )}
      {err && <p className="mt-2 text-[11px] text-bad">{err}</p>}

      <div className="mt-3 flex items-center justify-end gap-2">
        <button className="btn !py-1.5" onClick={onClose}>Close</button>
        <button className="btn btn-primary !py-1.5" disabled={!!busy || !content || !probeName} onClick={save}>
          {busy === 'save' ? 'saving…' : 'Save and calibrate'}
        </button>
      </div>
    </Modal>
  );
}

/** Ready / Broken / No bad example — one word and a dot, the reason on hover. */
function ProbeStatus({ status, reasons = [] }) {
  const map = {
    ready: ['bg-ok', 'text-ok', 'Ready', 'Passes its example good answer and catches its example bad one.'],
    'no-negative': ['bg-warn', 'text-warn', 'No bad example', 'Passes its good example, but it has no bad example, so nobody has shown what it catches.'],
    broken: ['bg-bad', 'text-bad', 'Broken', `Can't tell a good answer from a bad one, so it would report "no regression" for every skill.${reasons.length ? `\n\n${reasons.join('\n')}` : ''}`],
  };
  const [dot, text, label, hint] = map[status] || map.broken;
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap ${text}`} title={hint}>
      <span className={`h-2 w-2 rounded-full ${dot}`} />{label}
    </span>
  );
}

/** The expanded row: the example good answer and the example bad answer, check by check. */
function ProbeAnswers({ report }) {
  const Panel = ({ title, lines, tone }) => (
    <div className="min-w-0 flex-1 rounded-md border border-hair p-2.5">
      <div className={`eyebrow ${tone}`}>{title}</div>
      {lines.length ? (
        <ul className="mt-1.5 space-y-0.5 text-[11px]">
          {lines.map((l, i) => (
            <li key={i} className={`flex gap-1.5 ${l.ok ? 'text-muted' : 'text-bad'}`}>
              <span className={l.ok ? 'text-ok' : 'text-bad'}>{l.ok ? '✓' : '✗'}</span>
              <span className="break-all">{l.text}</span>
            </li>
          ))}
        </ul>
      ) : <p className="mt-1.5 text-[11px] text-muted">none</p>}
    </div>
  );
  // The bad answer's FAILURES first — they are the point of the panel.
  const bad = [...report.bad].sort((a, b) => Number(a.ok) - Number(b.ok));
  return (
    <div>
      <div className="flex flex-col gap-2 md:flex-row">
        <Panel title="Example good answer (must pass every check)" lines={report.good} tone="text-ok" />
        <Panel title="Example bad answer (must be caught)" lines={bad} tone="text-bad" />
      </div>
      {report.status === 'broken' && report.reasons?.length ? (
        <p className="mt-2 text-[11px] text-bad">Why it's broken: {report.reasons.join('; ')}</p>
      ) : null}
    </div>
  );
}

const probeReport = (p) => p.report || { status: p.calibrated ? 'ready' : 'broken', categories: [], good: [], bad: [] };

function probeColumns({ open, busy, setEditing, remove, count }) {
  return [
    {
      id: 'name', label: 'Probe', hideable: false, width: 240, filter: 'text', value: (p) => p.name,
      render: (p) => (
        <span className="text-ink">
          <span className={`mr-1 inline-block text-muted transition-transform duration-300 ${open === p.name ? 'rotate-90' : ''}`}>›</span>{p.name}
        </span>
      ),
    },
    {
      id: 'targets', label: 'Aimed at', width: 200, filter: 'values', value: (p) => p.targets ?? [],
      title: 'The skill(s) this probe is aimed at: the ones most likely to interfere with its task. It still runs against every skill.',
      render: (p) => ((p.targets || []).length
        ? <span className="flex flex-wrap gap-x-2" onClick={(e) => e.stopPropagation()}>{p.targets.map((t) => <Link key={t} to={`/assets/skills/${t}?tab=Tests`} className="text-accent hover:underline">{t}</Link>)}</span>
        : <span className="text-[11px] text-warn" title="Set targets in the editor so a reader knows which skill this probe exercises.">not set</span>),
    },
    { id: 'repos', label: 'Repo', width: 140, filter: 'values', defaultFilter: true, value: (p) => p.repos ?? [], className: 'text-muted' },
    {
      id: 'status', label: 'Status', width: 110, filter: 'values', defaultFilter: true, value: (p) => probeReport(p).status,
      title: "Ready: passes its example good answer and catches its example bad one. Broken: it can't tell them apart, so it would report 'no regression' for every skill.",
      render: (p) => <ProbeStatus status={probeReport(p).status} reasons={probeReport(p).reasons || p.reasons} />,
    },
    {
      id: 'catches', label: 'Catches', width: 260, filter: 'values', value: (p) => probeReport(p).categories.map((c) => c.label),
      title: "The kinds of mistake this probe checks for. Filled: the example bad answer makes this mistake and gets caught. Outlined: checked, but the bad example doesn't make this mistake.",
      render: (p) => (
        <span className="flex flex-wrap gap-1">
          {probeReport(p).categories.map((c) => (
            <span key={c.id}
              title={c.proven ? 'Proven: the example bad answer makes this mistake and gets caught.' : "Checked, but the example bad answer doesn't make this mistake."}
              className={`rounded-pill px-1.5 py-0.5 text-[10px] ${c.proven ? 'bg-accent-soft text-accent' : 'border border-hair text-muted'}`}>{c.label}</span>
          ))}
        </span>
      ),
    },
    {
      id: 'actions', label: 'Actions', width: 130, hideable: false,
      render: (p) => (
        <span className="whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
          <button className="btn !py-0.5 text-[11px]" onClick={() => setEditing(p.name)}>edit</button>
          {/* Deleting the LAST probe leaves every regression run in the library with
              nothing to measure, so the confirm says that rather than "are you sure". */}
          <button className="btn ml-1.5 !py-0.5 text-[11px]" disabled={busy === p.name}
            onClick={() => {
              const msg = count === 1
                ? `Delete "${p.name}"? It is the LAST probe. With no probes left, no skill in the library can be regression-tested.`
                : `Delete "${p.name}"? Every skill's regression test loses this task.`;
              // eslint-disable-next-line no-alert
              if (window.confirm(msg)) remove(p.name);
            }}>remove</button>
        </span>
      ),
    },
  ];
}

function ProbePool() {
  const { data, error, reload } = useApi(() => api.probes(), []);
  // `null` = closed, '' = creating, '<name>' = editing that probe.
  const [editing, setEditing] = useState(null);
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState('');
  if (error) return <ErrorNote error={error} />;
  const probes = data?.probes || [];
  const errors = data?.errors || [];

  const remove = async (name) => {
    setBusy(name);
    try { await api.probeDelete(name); reload(); } finally { setBusy(''); }
  };

  return (
    <Card>
      <SectionTitle
        right={<button className="btn !py-0.5 text-[11px]" onClick={() => setEditing('')}>new probe…</button>}
        info={'A probe is an ordinary task that any capable agent can do without help, and it '
          + 'belongs to no skill. The regression test runs it twice: with nothing installed, then '
          + 'with only the skill being tested. If it passes without the skill but fails with it, the '
          + 'skill is getting in the way (negative transfer). A skill\'s own lift tests can\'t do this '
          + 'job, because they are built to fail without the skill.'}
      >
        Regression probes · the control tasks every skill is measured against
      </SectionTitle>

      {errors.length > 0 && (
        <div className="mt-2 rounded-md bg-bad-soft p-2 text-[11px] text-bad">
          {errors.map((e, i) => <p key={i}>{e}</p>)}
        </div>
      )}

      {!probes.length ? (
        <div className="mt-2">
          <Empty>
            There are no probes yet, so no skill can be regression-tested. Add one under{' '}
            <code>.ai-shared/probes/</code>. The README there explains how.
          </Empty>
        </div>
      ) : (
        <>
          <div className="mt-3">
            <DataTable id="eval-probes" columns={probeColumns({ open, busy, setEditing, remove, count: probes.length })} rows={probes}
              rowKey={(p) => p.name} label="probes" compact paged={false}
              onRowClick={(p) => setOpen(open === p.name ? null : p.name)}
              renderExpanded={(p) => (open === p.name ? <ProbeAnswers report={probeReport(p)} /> : null)} />
            <p className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-muted">
              <span className="rounded-pill bg-accent-soft px-1.5 py-0.5 text-accent">Filled</span> the bad example makes this mistake and gets caught
              <span className="rounded-pill border border-hair px-1.5 py-0.5">Outlined</span> checked, but the bad example doesn&apos;t make this mistake
              <span>· click a probe to see both example answers</span>
            </p>
          </div>
          {/* The cost property, stated where someone might otherwise assume probes are per-skill and
              wonder why the pool is small. Small is the design. */}
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            Every skill is tested against this same set, so testing the whole library takes
            {' '}<span className="text-ink">skills × probes × K × 2</span> agent runs (K is the runs
            per side). Each new probe adds cost to every skill&apos;s regression run, so covering more
            repos and languages is worth more than adding more probes. Probes cover{' '}
            {data?.repos?.join(', ') || 'nothing'} today. Negative transfer anywhere else is not
            measured.
          </p>
        </>
      )}
      {editing !== null && (
        <ProbeEditor name={editing || null} onClose={() => setEditing(null)} onSaved={reload} />
      )}
    </Card>
  );
}

const owedOf = (d) => (d ? d.stale + d.unknownVintage + d.unmeasured : null);

const LIBRARY_RUN_COLUMNS = [
  { id: 'when', label: 'When', width: 165, value: (r) => r.at, render: (r) => <span className="text-muted" title={formatUtc(r.at)}>{fmt.rel(r.at)}</span> },
  { id: 'skills', label: 'Skills', width: 80, filter: 'range', title: 'Skills in the corpus at that run.', value: (r) => r.skillCount ?? null, className: 'tabular-nums' },
  {
    id: 'regressions', label: 'Regressions', width: 120, filter: 'range',
    title: 'What the free checks found got worse since the last baseline: safety, rubric score, anti-patterns, lost tests, machine-specific paths, lost agent-run results.',
    value: (r) => (r.firstRun ? null : r.regressions?.length ?? 0),
    render: (r) => (r.firstRun ? <Pill tone="muted">baseline</Pill> : r.regressions?.length ? <Pill tone="bad">{r.regressions.length}</Pill> : <Pill tone="ok">none</Pill>),
  },
  {
    id: 'overlap', label: 'Max overlap', width: 140,
    title: 'The two skills whose descriptions share the most distinctive wording. A rough sign that an agent picking a skill might mix them up. Approximate, not a score. Hover a cell for the raw value.',
    value: (r) => r.maxOverlap ?? null,
    render: (r) => <span title={`${r.topOverlaps?.[0]?.pair?.join(' ↔ ') || ''}${r.maxOverlap != null ? ` · raw ${r.maxOverlap.toFixed(3)}` : ''}`}>{r.maxOverlap != null ? describeOverlap(r.maxOverlap).words : '—'}</span>,
  },
  { id: 'tokens', label: 'Library tokens', width: 120, filter: 'range', title: "Total tokens across every skill's description and body: roughly how much context the whole library takes up.", value: (r) => r.totalTokens ?? null, render: (r) => fmt.tok(r.totalTokens), className: 'tabular-nums' },
  {
    id: 'owed', label: 'Agent runs owed', width: 160,
    title: "How many skills have a lift or regression result that is missing or out of date (lift / regression). This job can't run agents, so it counts what is owed instead of filling it in.",
    value: (r) => owedOf(r.tier3Debt?.lift),
    render: (r) => {
      const lift = owedOf(r.tier3Debt?.lift);
      const regr = owedOf(r.tier3Debt?.regression);
      return lift == null ? <span className="text-muted">—</span> : <Pill tone={lift || regr ? 'warn' : 'ok'}>{lift} / {regr} owed</Pill>;
    },
  },
];

function LibraryRuns() {
  const { data, error } = useApi(() => api.libraryEvals(50), []);
  if (error) return <ErrorNote error={error} />;
  const runs = data?.runs || [];

  return (
    <Card>
      <SectionTitle
        right={runs.length ? `${runs.length} run(s)` : ''}
        info="Re-runs the free checks on every skill and compares the results to the last saved baseline. It does NOT run real agents (that costs money and temporarily empties ~/.claude/skills). Instead it counts the skills whose agent-run results are missing or out of date."
      >
        Library re-check · what changed across all skills (free)
      </SectionTitle>
      {!runs.length ? (
        <div className="mt-2">
          <Empty>
            Never run. Run <code>npm run ms:eval:library</code>, or turn on the{' '}
            <Link to="/schedules" className="text-accent hover:underline">library-eval</Link> job.
          </Empty>
        </div>
      ) : (
        <div className="mt-3">
          <DataTable id="eval-library-runs" columns={LIBRARY_RUN_COLUMNS} rows={runs} rowKey={(r) => r.at} label="runs" defaultSort={{ id: 'when', dir: 'desc' }} />
          {runs.some((r) => r.regressions?.length) && (
            <div className="mt-3 space-y-1 border-t border-hair pt-3 text-xs">
              <div className="text-muted">Most recent regressions:</div>
              {(runs.find((r) => r.regressions?.length)?.regressions || []).slice(0, 8).map((g, i) => (
                <div key={i} className="text-muted">
                  <span className="text-ink">{g.skill || 'library'}</span> · {g.metric}{' '}
                  <span className="tabular-nums">{String(g.from)} → {String(g.to)}</span>
                  {g.detail ? ` (${g.detail})` : ''}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}


const LIFT_RUN_COLUMNS = [
  { id: 'when', label: 'When', width: 165, value: (r) => r.startedAt ?? null, render: (r) => <span className="text-muted">{fmt.rel(r.startedAt)}</span> },
  {
    id: 'trials', label: 'Trials', width: 130, filter: 'values', value: (r) => r.completedTrials ?? null, filterValues: (r) => (r.measuredTrials === 0 ? ['no agent run'] : [r.status || 'unknown']),
    render: (r) => (r.measuredTrials === 0 ? <Pill tone="muted">no agent run</Pill>
      : <Pill tone={STATUS_TONE[r.status] || 'muted'}>{r.plannedTrials ? `${r.completedTrials}/${r.plannedTrials}` : r.completedTrials} trials</Pill>),
  },
  { id: 'cases', label: 'Cases', width: 220, filter: 'values', value: (r) => r.cases ?? [], className: 'text-muted' },
  { id: 'harness', label: 'Harness', width: 120, filter: 'values', value: (r) => r.harness ?? null, render: (r) => <HarnessBadge id={r.harness} /> },
  { id: 'tokens', label: 'Tokens', width: 90, filter: 'range', value: (r) => r.tokens ?? null, render: (r) => fmt.tok(r.tokens), className: 'tabular-nums text-muted' },
  { id: 'cost', label: 'Cost', width: 80, filter: 'range', value: (r) => r.costUsd ?? null, render: (r) => fmt.usd(r.costUsd), className: 'tabular-nums text-muted' },
];

const ROUTING_COLUMNS = [
  { id: 'skill', label: 'Skill', hideable: false, width: 220, filter: 'text', value: (x) => x.skill, className: 'text-ink' },
  { id: 'fire', label: 'Loads when it should', width: 150, filter: 'range', value: (x) => x.fireRate ?? null,
    render: (x) => <span className={`tabular-nums ${x.fireRate === 1 ? 'text-ok' : x.fireRate === 0 ? 'text-bad' : 'text-warn'}`}>{x.fire.k}/{x.fire.n}</span> },
  { id: 'false-fire', label: 'Loads when it must not', width: 160, filter: 'range', value: (x) => x.falseFireRate ?? null,
    render: (x) => <span className={`tabular-nums ${x.falseFireRate ? 'text-bad' : 'text-muted'}`}>{x.noFire.wrong}/{x.noFire.n}</span> },
  { id: 'confused', label: 'Loaded instead', width: 240, filter: 'values', value: (x) => Object.keys(x.confusedWith || {}),
    render: (x) => <span className="text-muted">{Object.entries(x.confusedWith || {}).map(([o, c]) => `${o} (${c})`).join(', ') || '—'}</span> },
];

const CLAIM_COLUMNS = [
  { id: 'claim', label: 'Claim', hideable: false, width: 360, filter: 'text', value: (k) => k.claim, className: 'text-ink' },
  { id: 'yes', label: 'Yes', width: 70, filter: 'range', value: (k) => k.yes ?? 0, className: 'tabular-nums' },
  { id: 'no', label: 'No', width: 70, filter: 'range', value: (k) => k.no ?? 0, className: 'tabular-nums' },
  { id: 'unsure', label: "Can't tell", width: 90, filter: 'range', value: (k) => k.unsure ?? 0, className: 'tabular-nums' },
  { id: 'confirmed', label: 'Confirmed', width: 100, filter: 'range', title: 'Share of answers that agreed with the claim.', value: (k) => (k.precision == null ? null : Math.round(k.precision * 100)),
    render: (k) => (k.precision == null ? '—' : `${Math.round(k.precision * 100)}%`), className: 'tabular-nums' },
];

/**
 * One skill's evaluation, opened from the Skill evaluation list: where it stands, what moves it
 * forward, and its runs. The list stays one short row per skill; everything else lives here.
 * Clicking a run shows that run's detail in the same dialog, with a way back.
 */
function SkillEvalDialog({ row, states, steps, onClose, onSuite }) {
  const [run, setRun] = useState(null);
  if (!row) return null;
  const lift = row.runs.filter((r) => r.kind !== 'regression');
  const suite = row.runs.filter((r) => r.kind === 'regression');
  return (
    <Modal onClose={onClose} className="max-w-4xl">
      {run ? (
        <div className="space-y-2">
          <button className="btn !py-1 text-[11px]" onClick={() => setRun(null)}>← {row.skill}</button>
          <Detail evalId={run} onClose={() => setRun(null)} />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-lg font-semibold text-ink">{row.skill}</h3>
              <div className="mt-1"><StateCell row={row} states={states} steps={steps} /></div>
            </div>
            <div className="flex gap-2">
              <Link className="btn !py-1 text-[11px]" to={`/assets/skills/${encodeURIComponent(row.skill)}?tab=Tests`}>Open skill →</Link>
              <button className="btn !py-1 text-[11px]" onClick={onClose}>Close</button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
            <div><div className="eyebrow">Next step</div>
              <div className="mt-0.5">{row.nextCommand ? <code className="text-[11px]">{row.nextCommand}</code>
                : <span className="text-muted">{row.nextBlockedReason ?? 'nothing outstanding'}</span>}</div></div>
            <div><div className="eyebrow">Harness</div><div className="mt-0.5"><HarnessList ids={row.harnesses} /></div></div>
            <div><div className="eyebrow">Tokens</div><div className="mt-0.5 tabular-nums">{fmt.tok(row.tokens)}</div></div>
            <div><div className="eyebrow">Cost</div><div className="mt-0.5 tabular-nums">{fmt.usd(row.costUsd)}</div></div>
          </div>

          <div>
            <div className="eyebrow">Lift runs (the skill on its own task)</div>
            {lift.length ? (
              <div className="mt-1">
                <DataTable id="skill-lift-runs" columns={LIFT_RUN_COLUMNS} rows={lift} rowKey={(r) => r.evalId} label="runs" compact
                  defaultSort={{ id: 'when', dir: 'desc' }} onRowClick={(r) => setRun(r.evalId)} />
              </div>
            ) : (
              <p className="mt-1 text-xs text-muted">
                <span className="text-warn">Never run.</span> No agent has run this skill&apos;s tests, so there is
                no evidence yet that it helps. That is an absence of evidence, not a clean result. Runs cost real
                money, so none start on their own. Start one from the <Link className="text-accent hover:underline" to={`/assets/skills/${encodeURIComponent(row.skill)}?tab=Tests`}>skill&apos;s page</Link>.
              </p>
            )}
          </div>

          <div className="text-xs text-muted">
            {suite.length
              ? <>{suite.length} suite run(s), where the regression probes were run against this skill.{' '}
                <button className="text-accent hover:underline" onClick={onSuite}>see Suite evaluation</button></>
              : 'No suite run yet for this skill.'}
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * Every REGRESSION run, across all skills — the probe suite run against one skill at a time.
 *
 * Its own table, on its own tab, because it is a different experiment from lift: lift asks whether
 * a skill helps its own task, a regression run asks whether carrying it breaks the shared probes.
 * Rows open the same run detail as the skill tab. `skillFilter` is the page's shared search.
 */
const pctOf = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);

/**
 * Library routing: every skill installed, every contract's trigger prompts run — does the RIGHT
 * skill load? One block per harness, never pooled. The run button opens the same confirm-first
 * plan as every other Tier-3 run and joins the same queue.
 */
function RoutingPanel() {
  const { data, error, reload } = useApi(() => api.routing(), []);
  const [plan, setPlan] = useState(null);
  const [runs, setRuns] = useState(1);
  const [subset, setSubset] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [openSkill, setOpenSkill] = useState(null);
  const skills = subset.split(',').map((x) => x.trim()).filter(Boolean);
  const ask = async (confirmed) => {
    setBusy(true); setErr('');
    try {
      const r = await api.runRouting({ runs, skills: skills.length ? skills : null, confirmed });
      if (confirmed) { setPlan(null); reload(); } else setPlan(r);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const results = data?.result ? Object.entries(data.result) : [];
  return (
    <Card>
      <SectionTitle
        right={data ? `${data.library} skills · ${data.prompts} prompts` : ''}
        info="Installs every skill at once, as in real use, then runs the test prompts from each skill's eval-contract.md. Some prompts should make a certain skill load, and others must not. A should-load prompt passes when its own skill loads; any other skill that loads is counted as a mix-up. A must-not-load prompt passes when its skill stays out. Each harness is reported on its own, never pooled."
      >
        Routing · does the right skill load?
      </SectionTitle>
      {error && <ErrorNote error={error} />}
      {!results.length ? (
        <div className="mt-2"><Empty>Never run. This is the one test that installs every skill at once. Start it below.</Empty></div>
      ) : results.map(([harness, r]) => (
        <div key={harness} className="mt-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <HarnessBadge id={harness} />
            <span className="text-ink">accuracy {pctOf(r.library.accuracy)}</span>
            {r.library.accuracyInterval && <span>(likely range {pctOf(r.library.accuracyInterval[0])} to {pctOf(r.library.accuracyInterval[1])})</span>}
            <span>· loads when it should {pctOf(r.library.fireRate)}</span>
            <span>· loads when it must not {pctOf(r.library.falseFireRate)}</span>
            <span>· {r.library.skillsCovered} skill(s), {r.library.promptsMeasured} prompt(s)</span>
          </div>
          {r.library.topConfusions.length > 0 && (
            <p className="mt-1 text-xs text-bad">Most common mix-ups: {r.library.topConfusions.slice(0, 5).map((c) => `${c.from} → ${c.to} (${c.count})`).join(' · ')}</p>
          )}
          <div className="mt-2">
            <DataTable id="routing-skills" columns={ROUTING_COLUMNS} rows={r.skills} rowKey={(x) => x.skill} label="skills" compact
              onRowClick={(x) => setOpenSkill(openSkill === `${harness}:${x.skill}` ? null : `${harness}:${x.skill}`)}
              renderExpanded={(x) => (openSkill !== `${harness}:${x.skill}` ? null : (
                <ul className="space-y-1 text-[11px] text-muted">
                  {r.prompts.filter((p) => p.skill === x.skill).map((p) => (
                    <li key={p.id}>“{p.prompt}” ({p.expected === 'fire' ? 'should load' : 'must not load'}) · {p.correct}/{p.measured} right · loaded: {p.loaded.join(', ') || 'nothing'}</li>
                  ))}
                </ul>
              ))} />
          </div>
        </div>
      ))}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-hair pt-3 text-[11px] text-muted">
        <label className="flex items-center gap-1.5">Runs per prompt
          <input type="number" min={1} max={10} value={runs} onChange={(e) => setRuns(Math.max(1, Math.min(10, Number(e.target.value) || 1)))} className="field !w-14 !py-1 text-xs" />
        </label>
        <input className="field flex-1 min-w-[200px] !py-1 text-xs" placeholder="Only these skills' prompts (comma-separated). Leave empty to run all." value={subset} onChange={(e) => setSubset(e.target.value)} />
        <button className="btn !py-1" disabled={busy} onClick={() => ask(false)}>Run routing</button>
      </div>
      {err && <p className="mt-1 text-[11px] text-bad">{err}</p>}
      {plan && (
        <Modal onClose={() => setPlan(null)} className="max-w-lg">
          <SectionTitle>Run the routing test?</SectionTitle>
          <p className="mt-2 text-sm text-ink">{plan.warning}</p>
          <p className="mt-2 text-xs text-muted">{plan.trials} live agent run(s) on {plan.harness}. These cost money, and spend is logged per trial.</p>
          <div className="mt-3 flex justify-end gap-2">
            <button className="btn" onClick={() => setPlan(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => ask(true)}>Confirm and queue</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

const SUITE_RUN_COLUMNS = [
  { id: 'when', label: 'When', width: 165, value: (r) => r.startedAt ?? null, render: (r) => <span className="text-muted" title={formatUtc(r.startedAt)}>{fmt.rel(r.startedAt)}</span> },
  { id: 'skill', label: 'Skill under test', width: 200, filter: 'values', defaultFilter: true, title: "The skill installed for the 'with skill' side.", value: (r) => r.skill ?? null,
    render: (r) => <span onClick={(e) => e.stopPropagation()}><SkillLink name={r.skill} /></span> },
  { id: 'probes', label: 'Probes', width: 220, filter: 'values', title: 'The probes this run used.', value: (r) => (r.cases ?? []).map((c) => c.replace(/^probes\//, '')),
    render: (r) => <span className="text-xs text-muted">{(r.cases ?? []).map((c) => c.replace(/^probes\//, '')).join(', ') || '—'}</span> },
  {
    id: 'trials', label: 'Trials', width: 110, filter: 'values', title: 'Agent trials finished, out of those planned (probes × runs × 2 sides).',
    value: (r) => r.completedTrials ?? null, filterValues: (r) => (r.measuredTrials === 0 ? ['no agent run'] : [r.status || 'unknown']),
    render: (r) => (r.measuredTrials === 0 ? <Pill tone="muted">no agent run</Pill>
      : <Pill tone={STATUS_TONE[r.status] || 'muted'}>{r.plannedTrials ? `${r.completedTrials}/${r.plannedTrials}` : r.completedTrials}</Pill>),
  },
  { id: 'harness', label: 'Harness', width: 130, filter: 'values', defaultFilter: true, title: TERMS.harness.long, value: (r) => r.harness ?? null, render: (r) => <span className="text-muted"><HarnessBadge id={r.harness} /></span> },
  { id: 'tokens', label: 'Tokens', width: 100, filter: 'range', title: TERMS.tokens.long, value: (r) => r.tokens ?? null, render: (r) => fmt.tok(r.tokens), className: 'tabular-nums' },
  { id: 'cost', label: 'Cost', width: 90, filter: 'range', value: (r) => r.costUsd ?? null, render: (r) => fmt.usd(r.costUsd), className: 'tabular-nums' },
];

function SuiteRuns({ sessions, skillFilter, catalog, onOpen, open }) {
  const runs = searchItems(sessions.filter((r) => r.kind === 'regression'), skillFilter, evalSchema(catalog)).items;
  return (
    <Card>
      <SectionTitle
        info="Each row is the probes run against ONE skill, twice: with nothing installed, then with only that skill. If a probe passes without the skill but fails with it, the skill is getting in the way (negative transfer). Click a row for the per-probe results.">
        Suite runs · the probes run against each skill
      </SectionTitle>
      {!runs.length ? (
        <div className="mt-2">
          <Empty>
            {skillFilter.trim() ? 'No suite run for a skill matching this search.' : 'No suite run has been recorded yet.'}{' '}
            Start one from a skill&apos;s page (Live agent run → Regression suite). It costs real money,
            so none start on their own.
          </Empty>
        </div>
      ) : (
        <div className="mt-3">
          <DataTable id="eval-suite-runs" columns={SUITE_RUN_COLUMNS} rows={runs} rowKey={(r) => r.evalId} label="runs"
            defaultSort={{ id: 'when', dir: 'desc' }} rowClassName={(r) => (open === r.evalId ? 'bg-hair/40' : '')}
            onRowClick={(r) => onOpen(r.evalId === open ? null : r.evalId)} />
        </div>
      )}
    </Card>
  );
}

/** The page's two tabs. Separate experiments with separate questions, so separate pages. */
const EVAL_TABS = [
  ['skills', 'Skill evaluation', 'Where each skill’s evaluation stands, and the lift runs behind it.'],
  ['suite', 'Suite evaluation', 'The shared probes, every regression run against a skill, the routing test, and the free library re-check.'],
  ['claims', 'Cluster check', 'Check the clustering by hand: does each excerpt from a past session really do what its cluster claims? Some cards are decoys from a different cluster, to test how carefully the answers are made. Your answers are used to tune the clustering and to decide when automatic drafting can be trusted.'],
];

/**
 * Claim check (lib/claim-verify.mjs): one card at a time — the cluster's procedure claim and one
 * window — answered yes / no / can't tell. Some cards are intruders from another cluster and are
 * never marked as such; letting them through is what the reliability figure catches.
 */
function ClaimCheck() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const load = async () => { setErr(''); try { setData(await api.claimNext()); } catch (e) { setErr(e.message); } };
  useEffect(() => { load(); }, []);
  const answer = async (a) => {
    if (!data?.item || busy) return;
    setBusy(true);
    try { await api.claimAnswer(data.item.itemId, a, note || null); setNote(''); await load(); }
    catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  useEffect(() => {
    const onKey = (e) => {
      if (e.target?.tagName === 'TEXTAREA' || e.target?.tagName === 'INPUT') return;
      const k = { y: 'yes', n: 'no', u: 'unsure' }[e.key?.toLowerCase()];
      if (k) answer(k);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  if (err) return <ErrorNote error={err} />;
  if (!data) return <Loading label="Building the cards from the current clusters…" />;
  const m = data.metrics;
  const c = data.item?.card;
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
          <span className="text-ink">{data.total - data.remaining} of {data.total} answered</span>
          <span>· claims confirmed {m.precision == null ? '—' : `${Math.round(m.precision * 100)}%`}
            {m.precisionInterval ? ` (likely range ${Math.round(m.precisionInterval[0] * 100)} to ${Math.round(m.precisionInterval[1] * 100)}%)` : ''}</span>
          <span>· decoys caught {m.intruderCatchRate == null ? '—' : `${Math.round(m.intruderCatchRate * 100)}% of ${m.intrudersSeen}`}</span>
          {m.reliable === false && <Pill tone="bad">under 80% of decoys caught, so the other answers don&apos;t count as evidence yet</Pill>}
          {m.stale > 0 && <span>· {m.stale} answer(s) for claims that have since changed (not counted)</span>}
        </div>
      </Card>
      {!data.item ? <Empty>You&apos;ve answered every card in the current set.</Empty> : (
        <Card>
          <div className="eyebrow">The claim</div>
          <p className="mt-1 text-base text-ink">{data.item.claim}</p>
          <div className="mt-4 eyebrow">One session excerpt ({c.repo}{c.day ? ` · ${c.day}` : ''})</div>
          {c.ask && <p className="mt-1 whitespace-pre-wrap text-sm text-ink">“{c.ask}”</p>}
          {c.summary
            ? <p className="mt-2 text-sm text-muted"><span className="text-ink">What it did:</span> {c.summary.moves}</p>
            : <p className="mt-2 text-xs text-muted">No summary for this excerpt. Judge it from the steps and commands below.</p>}
          <p className="mt-2 font-mono text-xs text-ink">{c.spine}</p>
          <p className="mt-1 text-xs text-muted">
            {c.runners ? `Checked with: ${c.runners.join(', ')}` : c.checkedWithoutRunner ? `Checked with: ${c.checkedWithoutRunner.join(', ')}` : 'Ran no check.'}
            {c.redThenGreen ? ' · a check failed, then passed' : ''}
            {c.writes.length ? ` · wrote ${c.writes.join(', ')}` : ' · changed no files'}
          </p>
          {c.commands.length > 0 && (
            <details className="mt-2"><summary className="cursor-pointer text-xs text-muted">Commands ({c.commands.length})</summary>
              <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-muted">{c.commands.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </details>
          )}
          <p className="mt-4 text-sm text-ink">Does this excerpt do what the claim describes?</p>
          <input className="field mt-2 !text-xs" placeholder="Optional note (why)" value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="mt-3 flex gap-2">
            <button className="btn btn-primary" disabled={busy} onClick={() => answer('yes')}>Yes <span className="text-[10px] opacity-70">(y)</span></button>
            <button className="btn" disabled={busy} onClick={() => answer('no')}>No <span className="text-[10px] opacity-70">(n)</span></button>
            <button className="btn" disabled={busy} onClick={() => answer('unsure')}>Can't tell <span className="text-[10px] opacity-70">(u)</span></button>
          </div>
        </Card>
      )}
      {m.clusters.length > 0 && (
        <Card>
          <SectionTitle>Answers by cluster</SectionTitle>
          <div className="mt-2">
            <DataTable id="claim-clusters" columns={CLAIM_COLUMNS} rows={m.clusters} rowKey={(k) => k.clusterId} label="clusters" compact />
          </div>
        </Card>
      )}
    </div>
  );
}

function evalSkillColumns({ states, steps, rank, catalog, openSkill }) {
  const label = new Map(states.map((st) => [st.id, st.label]));
  const rec = (g) => catalog?.byName?.get(g.skill) ?? null;
  return [
    {
      id: 'skill', label: 'Skill', hideable: false, width: 240, filter: 'text', value: (g) => g.skill,
      title: 'One row per skill. Click for its runs and details.',
      render: (g) => <button className="text-left text-ink hover:text-accent" onClick={(e) => { e.stopPropagation(); openSkill(g.skill); }}>{g.skill}</button>,
    },
    {
      id: 'stage', label: 'Stage', width: 320, filter: 'values', defaultFilter: true, title: "How far this skill's evaluation has actually got, and what it is waiting on.",
      value: (g) => label.get(g.state) ?? g.state, sortValue: (g) => rank.get(g.state) ?? 9,
      render: (g) => <StateCell row={g} states={states} steps={steps} />,
    },
    {
      id: 'runs', label: 'Runs', width: 80, filter: 'range', title: 'Runs recorded for this skill (lift and suite).', value: (g) => g.runCount || 0, className: 'tabular-nums',
      render: (g) => <span>{g.runCount || <span className="text-muted">—</span>}{g.incomplete > 0 && <span className="ml-1 text-warn" title={`${g.incomplete} run(s) interrupted`}>!</span>}</span>,
    },
    { id: 'last-run', label: 'Last run', width: 165, value: (g) => g.lastRunAt || null, render: (g) => <span className="text-muted">{g.lastRunAt ? fmt.rel(g.lastRunAt) : '—'}</span> },
    { id: 'cost', label: 'Cost', width: 90, filter: 'range', title: 'Total model spend across every recorded run for this skill.', value: (g) => g.costUsd || null,
      render: (g) => (g.costUsd ? fmt.usd(g.costUsd) : <span className="text-muted">—</span>), className: 'tabular-nums' },
    { id: 'repos', label: 'Repos', width: 170, defaultHidden: true, filter: 'values', defaultFilter: true, value: (g) => { const r = rec(g)?.repos; return r?.length ? r : null; } },
    { id: 'incomplete', label: 'Interrupted runs', width: 120, defaultHidden: true, filter: 'range', value: (g) => g.incomplete || 0, className: 'tabular-nums' },
  ];
}

export default function Evals() {
  // The skill filter lives in the URL so a run history is linkable and the ?skill= cross-link from a
  // skill's detail page is honoured rather than silently ignored.
  const [params, setParams] = useSearchParams();
  const skillFilter = params.get('skill') || '';
  const view = ['suite', 'claims'].includes(params.get('view')) ? params.get('view') : 'skills';
  const setView = (v) => { const n = new URLSearchParams(params); n.set('view', v); setParams(n, { replace: true }); };
  // Deliberately fetched UNFILTERED, then filtered here. Asking the server for one skill would
  // populate the skill dropdown from the filtered response, so selecting a skill would delete every
  // other option and strand the reader on one value. Filters are cheap set operations; paging
  // server-side would also make the totals disagree with what the pager claims to be counting.
  const { data, error } = useApi(() => api.evals(500), []);
  const catalog = useSkillCatalog();
  const [open, setOpen] = useState(null);
  const [openSkill, setOpenSkill] = useState(null);
  const [stateFilter, setStateFilter] = useState('');

  // Only the `skill` key changes: the rest of the query (the open tab) is kept.
  const setSkill = (v) => {
    const n = new URLSearchParams(params);
    if (v) n.set('skill', v); else n.delete('skill');
    setParams(n, { replace: true });
  };

  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading label="Loading evaluation history…" />;

  // No early return on an empty Tier-3 history: the library-regression card below is a separate
  // experiment with its own history, and bailing out here used to hide it whenever no agent run had
  // ever been recorded — the exact state a new install is in.
  // ONE REPORT PER SKILL. Grouped, never merged: repeated runs on the same skill cover different
  // case sets at different sample sizes, so each half shows its latest MEASURED run and the rest
  // stay listed underneath — averaging them would state a number describing no run that happened.
  const states = data.states || [];
  const steps = data.steps || [];
  const allRows = data.rows || [];
  // Counts describe the WHOLE library, not the filtered view — the header is a statement about the
  // library's evaluation coverage, and a filter must not be able to make it look better.
  const counts = allRows.reduce((a, r) => ({ ...a, [r.state]: (a[r.state] || 0) + 1 }), {});
  // Least-evaluated last: the rows that need work sort to the top by rank, then by recency.
  const rank = new Map(states.map((s) => [s.id, s.rank]));
  const rowSchema = evalSchema(catalog, { state: { get: (g) => g.state, help: 'evaluation state, e.g. unmeasured' } });
  const searched = searchItems(allRows, skillFilter, rowSchema);
  const groups = searched.items
    .filter((g) => !stateFilter || g.state === stateFilter)
    .sort((a, b) => (rank.get(a.state) ?? 9) - (rank.get(b.state) ?? 9)
      || String(b.lastRunAt).localeCompare(String(a.lastRunAt))
      || a.skill.localeCompare(b.skill));
  const tabBar = (
    <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
      {EVAL_TABS.map(([id, label, hint]) => (
        <button key={id} onClick={() => setView(id)} title={hint}
          className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${view === id ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>
          {label}
        </button>
      ))}
    </div>
  );

  if (view === 'claims') {
    return (
      <div className="space-y-4">
        {tabBar}
        <p className="text-xs text-muted">{EVAL_TABS[2][2]}</p>
        <ClaimCheck />
      </div>
    );
  }

  if (view === 'suite') {
    return (
      <div className="space-y-4">
        {tabBar}
        <p className="text-xs text-muted">{EVAL_TABS[1][2]}</p>
        {open && <Detail evalId={open} onClose={() => setOpen(null)} />}
        <ProbePool />
        <RoutingPanel />
        <SuiteRuns sessions={data.sessions || []} skillFilter={skillFilter} catalog={catalog} onOpen={setOpen} open={open} />
        <LibraryRuns />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {tabBar}
      <ProcessHeader states={states} counts={counts} total={allRows.length}
        selected={stateFilter} onSelect={(id) => setStateFilter(id)} />

      {open && <Detail evalId={open} onClose={() => setOpen(null)} />}
      {openSkill && (
        <SkillEvalDialog row={allRows.find((r) => r.skill === openSkill)} states={states} steps={steps}
          onClose={() => setOpenSkill(null)}
          onSuite={() => { const n = new URLSearchParams(params); n.set('view', 'suite'); n.set('skill', openSkill); setOpenSkill(null); setParams(n, { replace: true }); }} />
      )}

      <Card>
        {/* No count in the header: the filter row directly below already reports "N of M skills",
            and two counts that can disagree during a filter is worse than one. */}
        <SectionTitle
          info="One row per skill: how far its evaluation has got and what it is waiting on. Click a row for its runs and its next step.">
          Evaluation state · every skill
        </SectionTitle>

        <div className="mt-3 border-b border-hair pb-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Substring search, not a dropdown. With one row per skill the list is as long as the
                library, and a select forces the reader to already know the name they are looking for.
                It stays in the URL so a filtered view is linkable and the `?skill=` cross-link from a
                skill's detail page still lands on that skill. */}
            <SearchBox value={skillFilter} onChange={setSkill} schema={rowSchema} warnings={searched.warnings}
              placeholder="Search skills (name:, repo:, tag:, state:, installed: …)" />
            {/* The state filter is set from the cards above, which are off-screen once you scroll to
                the table. Naming it here is what stops a short list reading as "there are only two
                skills" when it actually means "two are Piloted". */}
            {stateFilter && (
              <button className="pill bg-accent-soft text-accent" onClick={() => setStateFilter('')}
                title="Filtering by evaluation state. Click to clear.">
                {states.find((st) => st.id === stateFilter)?.label ?? stateFilter} ✕
              </button>
            )}
          </div>
        </div>

        {!groups.length && (
          <div className="mt-2">
            <Empty>
              No skills match this filter.
            </Empty>
          </div>
        )}
        {groups.length > 0 && (
          <div className="mt-3">
            {/* Rows arrive least-evaluated first; with no sort chosen the table keeps that order. */}
            <DataTable id="eval-skills" columns={evalSkillColumns({ states, steps, rank, catalog, openSkill: setOpenSkill })} rows={groups}
              rowKey={(g) => g.skill} label="skills" onRowClick={(g) => setOpenSkill(g.skill)} />
          </div>
        )}
      </Card>
    </div>
  );
}
