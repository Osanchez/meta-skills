import { useState } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote } from '../components/ui.jsx';
import { HarnessBadge, HarnessLogo } from '../components/HarnessBadge.jsx';
import { DataTable } from '../components/DataTable.jsx';
import { RepositoriesCard } from '../components/RepoSettings.jsx';
import { RootFolderCard, VersionsCard, LibraryRootCard } from '../components/MachineSettings.jsx';
import { formatDate, formatTimestamp, formatUtc, browserTimeZone, timeZoneOptions, setDisplayTimeZone } from '../time.js';

const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString());
const usd = (n) => (n == null ? null : `$${Number(n).toFixed(4)}`);
function rel(iso) {
  return formatDate(iso);
}

// A small inline "saving…/saved/error" status for a mutation.
function useSaver(reload) {
  const [state, setState] = useState({ status: 'idle', msg: '' });
  const save = async (fn) => {
    setState({ status: 'saving', msg: '' });
    try { await fn(); setState({ status: 'saved', msg: '' }); reload?.(); setTimeout(() => setState({ status: 'idle', msg: '' }), 1500); }
    catch (e) { setState({ status: 'error', msg: e.message }); }
  };
  return [state, save];
}
const Status = ({ s }) => s.status === 'saving' ? <span className="text-xs text-muted">saving…</span>
  : s.status === 'saved' ? <span className="text-xs text-ok">✓ saved</span>
  : s.status === 'error' ? <span className="text-xs text-bad">{s.msg}</span> : null;

const PROVIDER_HELP = {
  api: 'Anthropic API, read from ANTHROPIC_API_KEY. Drafting, Auto-fix, chat and summaries use it, each job on the model set in the config. Cost is computed from the configured rates. It cannot read your repos while drafting; choose Claude Code for that. Agent evaluation runs still use a CLI.',
  'claude-code': 'Local Claude Code CLI. No token needed, no output cap, and it reports REAL measured dollar cost per call rather than an estimate. Used for both authoring and evaluation.',
  'kiro-cli': 'Local Kiro CLI — a different model family from Claude. Used for both authoring and evaluation. Bills in credits with no published dollar conversion, so its spend is reported in credits and never converted (and never shown as free).',
};

/**
 * The model list for one harness, grouped by family, with full model names. A value that is not in
 * the list (an alias saved earlier, or an id typed by hand) still shows, labelled for what it is,
 * and "Other model…" takes any id the harness accepts.
 */
function ModelPicker({ h, options, onChange }) {
  const value = h.selected.model;
  const known = options.some((m) => m.id === value);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState(value);
  const groups = [];
  for (const m of options) {
    const g = m.group || 'Models';
    let bucket = groups.find((x) => x.name === g);
    if (!bucket) groups.push(bucket = { name: g, models: [] });
    bucket.models.push(m);
  }
  const isAlias = value && !known && /^[a-z]+$/.test(value);
  return (
    <label className="block">
      <span className="text-xs text-muted">Model</span>
      {typing || options.length === 0 ? (
        <div className="mt-1 flex items-center gap-2">
          <input className="field flex-1" value={draft} placeholder="Full model id, or blank for the harness default"
            onChange={(e) => setDraft(e.target.value)} />
          <button className="btn btn-primary !px-3" onClick={() => { onChange(draft.trim()); setTyping(false); }}>Save</button>
          {options.length ? <button className="btn !px-3" onClick={() => setTyping(false)}>List</button> : null}
        </div>
      ) : (
        <select className="field mt-1" value={known || !value ? value : '__current'}
          onChange={(e) => { if (e.target.value === '__other') { setDraft(value); setTyping(true); } else if (e.target.value !== '__current') onChange(e.target.value); }}>
          <option value="">Harness default</option>
          {value && !known ? (
            <option value="__current">{value}{isAlias ? ' (alias: always the newest version)' : ' (typed by hand)'}</option>
          ) : null}
          {groups.map((g) => (
            <optgroup key={g.name} label={g.name}>
              {g.models.map((m) => <option key={m.id} value={m.id}>{m.label}{m.hint && m.hint !== m.label ? ` · ${m.hint}` : ''}</option>)}
            </optgroup>
          ))}
          <option value="__other">Other model…</option>
        </select>
      )}
      {isAlias ? <span className="mt-1 block text-[11px] text-warn">An alias changes when a new version ships. Pick a version to keep runs comparable.</span> : null}
      {h.modelOrigin && options.length ? <span className="mt-1 block text-[11px] text-muted">{options.length} models, from {h.modelOrigin}.</span> : null}
      {h.modelError && (
        <span className="mt-1 block text-[11px] text-warn">Couldn't load this harness's model list: {h.modelError}</span>
      )}
    </label>
  );
}

function HarnessCard({ settings, reload }) {
  const harnesses = settings.harnesses || [];
  const current = settings.provider?.current ?? 'api';
  const [state, save] = useSaver(reload);
  const h = harnesses.find((x) => x.id === current);
  if (!h) return null;

  // Each CLI harness carries its own model list, reported per harness because the names differ.
  const modelOptions = h.models;

  const set = (key, value) => save(() => api.updateSettings({ [key]: value }));

  return (
    <Card>
      <div className="flex items-center justify-between">
        <SectionTitle>Harness</SectionTitle>
        <div className="flex items-center gap-2">
          <Status s={state} />
          <button className="btn !px-3 !py-1" title="Ask each CLI again for its models and effort levels"
            onClick={() => save(async () => { await api.settings(true); })}>Refresh models</button>
        </div>
      </div>
      <p className="mt-2 text-sm text-muted">
        Pick the engine, model and effort used for <strong className="text-ink">both authoring and
        evaluation</strong>. Each harness remembers its own model and effort, because their names differ.
      </p>

      <div className="mt-3 space-y-3">
        <label className="block">
          <span className="flex items-center gap-2 text-xs text-muted">Harness <HarnessBadge id={current} /></span>
          <select className="field mt-1" value={current}
            onChange={(e) => set('authoring.provider', e.target.value)}>
            {harnesses.map((x) => (
              <option key={x.id} value={x.id} disabled={!x.available}>
                {x.label}{x.available ? '' : ' (not installed)'}
              </option>
            ))}
          </select>
        </label>
        <p className="text-[11px] leading-relaxed text-muted">{h.help}</p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <ModelPicker h={h} options={modelOptions} onChange={(v) => set(`authoring.byHarness.${h.id}.model`, v)} />

          <label className="block">
            <span className="text-xs text-muted">Effort</span>
            <select className="field mt-1" value={h.selected.effort}
              onChange={(e) => set(`authoring.byHarness.${h.id}.effort`, e.target.value)}>
              <option value="">Harness default</option>
              {h.efforts.map((e) => <option key={e} value={e}>{e}</option>)}
            </select>
          </label>
        </div>

        <BudgetsBlock settings={settings} current={current} reload={reload} />
      </div>
    </Card>
  );
}

const BUDGET_UNIT = {
  usd: { prefix: '$', suffix: '', step: '1', fmt: (n) => `$${Number(n).toFixed(2)}` },
  credits: { prefix: '', suffix: 'credits', step: '1', fmt: (n) => `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })} credits` },
};
const BUDGET_BASIS = {
  measured: 'measured from what Claude Code reports',
  credits: 'Kiro credits, its unit for requests',
  estimated: 'estimated from configured rates',
};

/** This month's spend against a budget, as one bar. Amber from 80%, red over. */
export function BudgetBar({ b }) {
  const u = BUDGET_UNIT[b.unit];
  const pct = b.percent ?? 0;
  const tone = b.over ? 'bg-bad' : pct >= 80 ? 'bg-warn' : 'bg-ok';
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted">{b.limit > 0 ? `${u.fmt(b.spent)} of ${u.fmt(b.limit)} this month` : `${u.fmt(b.spent)} spent this month · no budget set`}</span>
        {b.limit > 0 ? <span className={b.over ? 'text-bad' : pct >= 80 ? 'text-warn' : 'text-muted'}>{b.over ? `over by ${u.fmt(b.spent - b.limit)}` : `${pct}%`}</span> : null}
      </div>
      {b.limit > 0 ? (
        <div className="mt-1 h-1.5 overflow-hidden rounded-pill bg-hair">
          <div className={`h-full rounded-pill ${tone}`} style={{ width: `${Math.min(100, pct)}%` }} />
        </div>
      ) : null}
    </div>
  );
}

function BudgetRow({ b, reload }) {
  const u = BUDGET_UNIT[b.unit];
  const [val, setVal] = useState(String(b.limit || 0));
  const [st, save] = useSaver(reload);
  const num = Number(val);
  const valid = val.trim() !== '' && Number.isFinite(num) && num >= 0;
  const changed = valid && num !== b.limit;
  return (
    <div className="mt-1.5 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {/* The unit sits inside the field, so the row reads as one value. */}
        <span className="relative block w-44">
          {u.prefix ? <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted">{u.prefix}</span> : null}
          <input className={`field !py-1.5 ${u.prefix ? '!pl-7' : ''} ${u.suffix ? '!pr-16' : ''}`} type="text" inputMode="decimal"
            aria-label={`Monthly budget in ${u.suffix || 'dollars'}`} value={val} onChange={(e) => setVal(e.target.value)} />
          {u.suffix ? <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted">{u.suffix}</span> : null}
        </span>
        <button className="btn btn-primary !px-3 !py-1.5" disabled={!changed} onClick={() => save(() => api.updateSettings({ [b.key]: num }))}>Save</button>
        <Status s={st} />
        {!valid ? <span className="text-[11px] text-bad">Enter a number, 0 or more.</span> : null}
      </div>
      <BudgetBar b={b} />
      <div className="text-[10px] text-muted">{BUDGET_BASIS[b.basis]}{b.unknownCalls ? ` · ${b.unknownCalls} call(s) with no cost reported` : ''}</div>
    </div>
  );
}

/** The selected harness's monthly budget, in the unit that harness bills in. */
function BudgetsBlock({ settings, current, reload }) {
  const b = (settings.budgets || []).find((x) => x.harness === current);
  if (!b) return null;
  return (
    <div className="border-t border-hair pt-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted">Monthly budget</span>
        <span className="text-[11px] text-muted">resets each calendar month · 0 means no budget</span>
      </div>
      <BudgetRow key={b.harness} b={b} reload={reload} />
      {settings.budgetTotalMonthlyUsd > 0 ? (
        <div className="mt-2 text-[11px] text-muted">
          Combined cap across the API and Claude Code: ${settings.budgetTotalMonthlyUsd} per month (budgets.totalMonthlyUsd, set in the config file).
        </div>
      ) : null}
    </div>
  );
}

function SecretsCard({ secrets, settings, reload }) {
  const gh = secrets.GH_TOKEN;
  const entries = Object.entries(secrets);
  const prSpec = settings?.['delivery.openPrOnApprove'];
  const [st, save] = useSaver(reload);
  const opens = prSpec?.value === true;
  return (
    <Card>
      <SectionTitle>Credentials</SectionTitle>
      <div className="mt-3 space-y-4">
        {entries.length ? entries.map(([name, s]) => <SecretRow key={name} name={name} s={s} reload={reload} />) : <Empty>No managed credentials on this hub.</Empty>}
      </div>
      <p className="mt-3 text-[11px] text-muted">Saved in this hub's <code>.env</code> file. Write-only: the page never shows a value again, only whether one is set and its last four characters.</p>
      {prSpec ? (
        <div className="mt-4 border-t border-hair pt-3">
          <label className="flex cursor-pointer items-start gap-3">
            <span className="mt-1"><input type="checkbox" checked={opens} onChange={(e) => save(() => api.updateSettings({ 'delivery.openPrOnApprove': e.target.checked }))} /></span>
            <span className="min-w-0">
              <span className="flex items-center gap-2 text-sm text-ink">{prSpec.label} <Status s={st} /></span>
              <span className="mt-0.5 block text-[11px] text-muted">{prSpec.help}</span>
              {opens && !gh?.configured ? <span className="mt-1 block text-[11px] text-warn">No GitHub token is set, so approving will push nothing and open no PR.</span> : null}
            </span>
          </label>
        </div>
      ) : null}
      {settings?.['delivery.ticketPrefix'] ? <TicketPrefixRow spec={settings['delivery.ticketPrefix']} reload={reload} /> : null}
    </Card>
  );
}
function TicketPrefixRow({ spec, reload }) {
  const [val, setVal] = useState(null);
  const [st, save] = useSaver(reload);
  const value = val ?? (spec.value || '');
  return (
    <div className="mt-4 border-t border-hair pt-3">
      <div className="flex items-center gap-2 text-sm text-ink">{spec.label} <Status s={st} /></div>
      <div className="mt-0.5 text-[11px] text-muted">{spec.help}</div>
      <div className="mt-2 flex gap-2">
        <input className="field flex-1 font-mono text-xs" value={value} placeholder="PROJ-00000" onChange={(e) => setVal(e.target.value)} />
        <button className="btn" disabled={val === null || value === (spec.value || '')}
          onClick={() => save(async () => { await api.updateSettings({ 'delivery.ticketPrefix': value.trim() }); setVal(null); })}>Save</button>
      </div>
    </div>
  );
}
function SecretRow({ name, s, reload }) {
  // The typed value lives only in this input's state, and is wiped after a save.
  const [val, setVal] = useState('');
  const [st, save] = useSaver(reload);
  return (
    <div>
      <div className="flex items-center justify-between">
        <div><div className="text-sm text-ink">{s.label}</div>
          <div className="text-xs text-muted">{s.configured ? `set, ends in ••••${s.last4}` : 'not set'}</div></div>
        <div className="flex items-center gap-2">
          <Pill tone={!s.configured ? 'muted' : 'ok'}>{!s.configured ? 'missing' : 'ok'}</Pill>
          <Status s={st} />
        </div>
      </div>
      {s.help ? <p className="mt-1 text-[11px] text-muted">{s.help}</p> : null}
      <div className="mt-2 flex items-center gap-2">
        <input className="field font-mono text-xs" type="password" autoComplete="off" aria-label={s.label} placeholder={s.configured ? 'Paste a new value to replace it' : 'Paste the value'} value={val} onChange={(e) => setVal(e.target.value)} />
        <button className="btn" disabled={!val.trim()} onClick={() => save(async () => { try { await api.updateSecrets({ [name]: val.trim() }); } finally { setVal(''); } })}>{s.configured ? 'Replace' : 'Save'}</button>
        {s.configured ? <button className="btn" onClick={() => save(async () => { await api.updateSecrets({ [name]: null }); setVal(''); })}>Clear</button> : null}
      </div>
    </div>
  );
}

const USAGE_PERIODS = [
  ['day', 'Today'],
  ['week', '7 days'],
  ['month', 'This month'],
  ['year', 'This year'],
  ['all', 'All time'],
];

const USAGE_PROVIDERS = [
  ['all', 'All harnesses'],
  ['claude-code', 'Claude Code'],
  ['kiro-cli', 'Kiro'],
];

/** How a dollar figure was arrived at, never blended: claude-code MEASURES cost (a row without a
 *  reported cost is ESTIMATED from rates), Kiro bills credits with no published $ conversion. */
const BASIS_LABEL = {
  measured: ['measured', 'ok', 'The CLI reported this cost, so it is the real charge.'],
  estimated: ['estimated', 'muted', 'Tokens times the configured rate, because this call reported no cost.'],
  credits: ['credits', 'warn', 'Kiro bills in credits and publishes no dollar rate, so this stays in credits.'],
};

const compact = (n) => (n == null ? '—' : Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n));
const money = (n) => (n == null ? null : n >= 100 ? `$${Math.round(n).toLocaleString()}` : `$${Number(n).toFixed(2)}`);

/** A segmented control: one row of choices, the selected one raised. */
function Segmented({ options, value, onChange, render }) {
  return (
    <div className="inline-flex flex-wrap items-center gap-0.5 rounded-pill border border-hair bg-panel p-0.5">
      {options.map(([id, label]) => (
        <button key={id} onClick={() => onChange(id)} aria-pressed={value === id}
          className={`inline-flex items-center gap-1.5 rounded-pill px-3 py-1 text-xs transition-all duration-300 ease-spring ${value === id ? 'bg-accent-soft text-accent font-medium' : 'text-muted hover:text-ink'}`}>
          {render ? render(id, label) : label}
        </button>
      ))}
    </div>
  );
}

function Tile({ label, value, sub, tone = 'ink' }) {
  return (
    <div className="rounded-xl2 border border-hair bg-panel p-3">
      <div className="eyebrow">{label}</div>
      <div className={`mt-1 font-display text-2xl font-semibold tracking-tight tabular-nums text-${tone}`}>{value}</div>
      {sub ? <div className="mt-0.5 text-[11px] text-muted">{sub}</div> : null}
    </div>
  );
}

/** Calls per day, as a row of bars — the shape of the activity, with the number in the title. */
function DailyBars({ days }) {
  if (!days?.length) return null;
  const max = Math.max(...days.map((d) => d.calls), 1);
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <span className="eyebrow">Calls per day</span>
        <span className="text-[11px] text-muted">{days[0].date} – {days[days.length - 1].date}</span>
      </div>
      <div className="mt-2 flex h-16 items-end gap-[3px]">
        {days.map((d) => (
          <div key={d.date} title={`${d.date}: ${d.calls} call${d.calls === 1 ? '' : 's'} · ${compact(d.total)} tokens`}
            className="min-w-[3px] flex-1 rounded-t-sm transition-opacity"
            style={{ height: `${Math.max(6, (d.calls / max) * 100)}%`, backgroundColor: 'var(--accent)', opacity: 0.35 + 0.65 * (d.calls / max) }} />
        ))}
      </div>
    </div>
  );
}

function usageModelColumns(maxModelCalls) {
  const basis = (mm) => BASIS_LABEL[mm.basis] || ['no rate', 'warn', 'No rate is configured and the harness reported no cost. The spend is unknown, not zero.'];
  return [
    {
      id: 'model', label: 'Model', hideable: false, width: 240, filter: 'values', value: (mm) => mm.model,
      render: (mm) => (
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <HarnessLogo id={mm.provider} size={14} />
            <span className="truncate text-ink" title={mm.resolvedModel || mm.model}>{mm.model}</span>
          </div>
          <div className="mt-1 h-1 w-full overflow-hidden rounded-pill bg-hair">
            <div className="h-full rounded-pill" style={{ width: `${(mm.calls / maxModelCalls) * 100}%`, backgroundColor: 'var(--accent)' }} />
          </div>
        </div>
      ),
    },
    { id: 'harness', label: 'Harness', width: 120, defaultHidden: true, filter: 'values', value: (mm) => mm.provider },
    { id: 'calls', label: 'Calls', width: 80, filter: 'range', value: (mm) => mm.calls ?? 0, className: 'tabular-nums text-muted' },
    { id: 'tokens', label: 'Tokens', width: 90, filter: 'range', value: (mm) => mm.total || null,
      render: (mm) => <span title={mm.inputCost != null ? `${usd(mm.inputCost)} in / ${usd(mm.outputCost)} out` : ''}>{mm.total ? compact(mm.total) : '—'}</span>, className: 'tabular-nums text-muted' },
    {
      id: 'cost', label: 'Cost', width: 120, value: (mm) => mm.cost ?? mm.credits ?? null,
      render: (mm) => (
        <span className="whitespace-nowrap">
          <strong className="tabular-nums text-ink">{mm.cost != null ? money(mm.cost) : mm.credits != null ? `${mm.credits} cr` : '—'}</strong>
          {mm.inputPer1M != null ? <div className="text-[10px] text-muted">${mm.inputPer1M}/${mm.outputPer1M} per 1M</div> : null}
        </span>
      ),
    },
    { id: 'basis', label: 'Basis', width: 110, filter: 'values', defaultFilter: true, title: 'Where the cost comes from: reported by the harness, Kiro credits, or estimated from configured rates.',
      value: (mm) => basis(mm)[0], render: (mm) => { const [l, t, h] = basis(mm); return <Pill tone={t} title={h}>{l}</Pill>; } },
  ];
}

function UsageCard({ usage, period, onPeriod, provider, onProvider }) {
  if (!usage) return null;
  const models = usage.byModel || [];
  const harnessRows = usage.byProvider || [];
  const maxCalls = Math.max(...harnessRows.map((p) => p.calls), 1);
  const maxModelCalls = Math.max(...models.map((m) => m.calls), 1);
  const nothing = usage.calls === 0;

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <SectionTitle>Harness usage</SectionTitle>
          <p className="mt-1 text-sm text-muted">Every model call this hub made, on every harness. Spend outside the hub isn't counted.</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <Segmented options={USAGE_PROVIDERS} value={provider} onChange={onProvider}
            render={(id, label) => (<>{id !== 'all' ? <HarnessLogo id={id} size={13} /> : null}{label}</>)} />
          <Segmented options={USAGE_PERIODS} value={period} onChange={onPeriod} />
        </div>
      </div>

      {/* Harness AND period scope every number below. The card once mixed a calendar-month
          headline with a rolling-30-day breakdown, so its parts could exceed its whole. */}
      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label={`Calls · ${usage.periodLabel}`} value={fmt(usage.calls)} sub={usage.unknownCostCalls ? `${usage.unknownCostCalls} with unknown cost` : null} />
        <Tile label="Tokens" value={compact(usage.totalTokens || (usage.inputTokens + usage.outputTokens))}
          sub={`${compact(usage.inputTokens)} in · ${compact(usage.outputTokens)} out`} />
        {/* Separate tiles, never one sum: a prediction must not carry a receipt's authority. */}
        <Tile label="Measured cost" value={usage.measuredCostUsd != null ? money(usage.measuredCostUsd) : '—'}
          sub={usage.estimatedOnlyCostUsd != null ? `+ ~${money(usage.estimatedOnlyCostUsd)} estimated (${usage.estimatedCalls} calls)` : usage.measuredCalls ? `${usage.measuredCalls} calls` : 'none this period'} />
        <Tile label="Kiro credits" value={usage.creditsUsed != null ? usage.creditsUsed.toLocaleString() : '—'}
          sub={usage.creditCalls ? `${usage.creditCalls} calls · no dollar rate` : 'none this period'} />
      </div>

      {/* Budgets are monthly and per harness, so they ignore the period buttons above; the harness
          filter only narrows which bars show. */}
      {(usage.budgets || []).some((b) => b.limit > 0) ? (
        <div className="mt-4">
          <div className="flex items-baseline justify-between">
            <span className="eyebrow">Monthly budgets</span>
            <span className="text-[11px] text-muted">this calendar month, whatever period is picked above</span>
          </div>
          <div className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-3">
            {usage.budgets.filter((b) => b.limit > 0 && (provider === 'all' || provider === b.harness)).map((b) => (
              <div key={b.harness} className="rounded-xl2 border border-hair bg-panel p-3">
                <div className="mb-1.5"><HarnessBadge id={b.harness} /></div>
                <BudgetBar b={b} />
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {nothing ? <div className="mt-4"><Empty>No calls recorded for this harness and period.</Empty></div> : (
        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.4fr]">
          <div className="space-y-5">
            <DailyBars days={usage.byDay} />
            {provider === 'all' && harnessRows.length > 0 && (
              <div>
                <span className="eyebrow">By harness</span>
                <div className="mt-2 space-y-3">
                  {harnessRows.map((p) => (
                    <div key={p.provider}>
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <HarnessBadge id={p.provider} />
                        <span className="text-xs tabular-nums text-muted">
                          <strong className="text-ink">{p.usd != null ? money(p.usd) : p.credits != null ? `${p.credits} cr` : '—'}</strong>
                          {p.usd != null && p.credits != null ? ` · ${p.credits} cr` : ''} · {p.calls} calls
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-pill bg-hair">
                        <div className="h-full rounded-pill bg-accent" style={{ width: `${(p.calls / maxCalls) * 100}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div>
            <div className="flex items-baseline justify-between">
              <span className="eyebrow">By model</span>
              <span className="text-[11px] text-muted">{usage.periodLabel.toLowerCase()}</span>
            </div>
            <div className="mt-2">
              <DataTable id="usage-models" columns={usageModelColumns(maxModelCalls)} rows={models} rowKey={(mm) => `${mm.provider}:${mm.model}`}
                label="models" paged={false} defaultSort={{ id: 'calls', dir: 'desc' }} />
            </div>
          </div>
        </div>
      )}

      {usage.periodCalendarAligned === false && (
        <p className="mt-3 text-[11px] text-muted">
          "{usage.periodLabel}" counts back from right now, so it doesn't line up with calendar weeks.
        </p>
      )}
    </Card>
  );
}

/**
 * Which time zone the hub shows times in. Blank = this browser's own zone. Stored times are UTC and
 * never change; this only picks how they are shown.
 */
function TimeZoneCard({ settings, reload }) {
  const spec = settings?.['web.displayTimeZone'];
  const saved = spec?.value || '';
  const [state, save] = useSaver(reload);
  const local = browserTimeZone();
  const zones = timeZoneOptions();
  const sample = new Date().toISOString();
  const pick = (value) => save(async () => {
    await api.updateSettings({ 'web.displayTimeZone': value });
    setDisplayTimeZone(value);
  });
  return (
    <Card>
      <div className="flex items-center justify-between">
        <SectionTitle info={spec?.help}>Time zone</SectionTitle>
        <Status s={state} />
      </div>
      <div className="mt-3 space-y-2">
        <select className="field" value={saved} disabled={spec?.envPinned} onChange={(e) => pick(e.target.value)} aria-label="Time zone">
          <option value="">This browser&apos;s time zone ({local})</option>
          {zones.map((z) => <option key={z} value={z}>{z}</option>)}
        </select>
        <div className="text-xs text-muted">
          Now: {formatTimestamp(sample, { zone: saved || local })} · stored as {formatUtc(sample)}
        </div>
      </div>
    </Card>
  );
}

export default function Settings() {
  const settings = useApi(() => api.settings(), []);
  const [usagePeriod, setUsagePeriod] = useState('month');
  const [usageProvider, setUsageProvider] = useState('all');
  // Refetches on change: the server owns the period arithmetic, so the client never re-derives a
  // total from a differently-scoped payload.
  const usage = useApi(() => api.usage('30d', usagePeriod, usageProvider), [usagePeriod, usageProvider]);
  // Bumped when the root folder changes, so the repo list re-reads where repos are.
  const [rootRev, setRootRev] = useState(0);
  if (settings.loading && !settings.data) return <Loading label="Loading settings…" />;
  if (settings.error && !settings.data) return <ErrorNote error={settings.error} />;
  const reloadAll = () => { settings.reload(); usage.reload(); };
  return (
    <div className="space-y-5">
      <h2 className="font-display text-2xl font-semibold text-ink">Settings</h2>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.6fr_1fr]">
        <HarnessCard settings={settings.data} reload={reloadAll} />
        <SecretsCard secrets={settings.data?.secrets || {}} settings={settings.data?.settings} reload={settings.reload} />
      </div>
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
        <LibraryRootCard />
        <RootFolderCard onChanged={() => { setRootRev((n) => n + 1); settings.reload(); }} />
      </div>
      <VersionsCard />
      <TimeZoneCard settings={settings.data?.settings} reload={settings.reload} />
      <RepositoriesCard key={rootRev} settings={settings.data} reloadSettings={settings.reload} />
      <UsageCard usage={usage.data} period={usagePeriod} onPeriod={setUsagePeriod}
        provider={usageProvider} onProvider={setUsageProvider} />
    </div>
  );
}
