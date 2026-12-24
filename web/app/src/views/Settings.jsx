import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote } from '../components/ui.jsx';
import { HarnessBadge, HarnessLogo } from '../components/HarnessBadge.jsx';
import { useProviders, loadProviders } from '../hooks/useProviders.js';
import {
  EFFORTS, effectiveJob, modelOptions, modelProblem, missingKeysText, SANDBOX_MEANING,
  jobPatch, localRunnerOn, localStatusView, selectedRunner,
} from '../providerJobs.js';
import { DataTable } from '../components/DataTable.jsx';
import { RepositoriesCard } from '../components/RepoSettings.jsx';
import { VersionsCard, LibraryRootCard } from '../components/MachineSettings.jsx';
import { listPriceText, planOnly, planSentence, spendView, withoutLegacyRows } from '../usageView.js';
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

const JOB_HELP = {
  author: 'Drafts new skills.',
  autofix: 'Repairs a draft that failed its checks.',
  chat: 'The chat box on a draft.',
  tests: 'Writes tests for a skill.',
  probes: 'Writes regression probes.',
  atlas: 'Builds the atlas summaries.',
  summaries: 'Summarizes sessions and skills.',
  judge: 'Grades agent runs. A different model family from the agent keeps the grade honest.',
  agent: 'Runs the live Tier-3 agent trials. Needs a model that can use tools.',
};

/**
 * One row of the per-job table: provider, model and effort for one job. A provider with no key can
 * still be chosen (it shows "no key"; the job then fails with a message naming the key to add).
 * OpenRouter has no default models, so choosing it asks for a model id before anything is saved.
 * With a `runner` the job runs in that program on this Mac, and only its own keys are written.
 */
function JobRow({ job, specs, registry, runner = null, reload }) {
  const cur = runner ? { provider: runner.id, ...runner.jobs[job] } : effectiveJob(job, specs, registry);
  const [st, save] = useSaver(reload);
  const [pending, setPending] = useState(null); // { provider } staged until a model id is typed
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState(null); // null = show the saved model
  const [problem, setProblem] = useState('');
  const providerId = pending?.provider ?? cur.provider;
  const prov = runner ?? registry.providers.find((p) => p.id === providerId);
  const options = modelOptions(prov, job);
  const model = pending ? '' : cur.model;
  const known = options.some((m) => m.id === model);
  const text = draft ?? model ?? '';
  const needsText = pending || typing || options.length === 0 || (model && !known);
  const set = (fields) => save(() => api.updateSettings(jobPatch(job, fields, runner)));

  const chooseProvider = (id) => {
    if (id === cur.provider && !pending) return;
    const target = registry.providers.find((p) => p.id === id);
    const fallback = modelOptions(target, job).find((m) => m.id === target?.jobDefaults?.[job]) ?? modelOptions(target, job)[0];
    setProblem(''); setTyping(false); setDraft(null);
    if (fallback) { setPending(null); set({ provider: id, model: fallback.id }); }
    else { setPending({ provider: id }); setDraft(''); }
  };
  const saveText = () => {
    const bad = modelProblem(prov, job, text);
    if (bad) { setProblem(bad); return; }
    setProblem('');
    set({ provider: providerId, model: text.trim() });
    setPending(null); setTyping(false); setDraft(null);
  };

  return (
    <tr className="block border-t border-hair py-2 align-top md:table-row md:py-0">
      <td className="block py-1 md:table-cell md:py-2 md:pr-3">
        <div className="text-sm text-ink">{job}</div>
        <div className="md:max-w-[16rem] text-[11px] text-muted">{JOB_HELP[job]}</div>
      </td>
      <td className="block py-1 md:table-cell md:py-2 md:pr-3">
        {runner ? <div className="whitespace-nowrap py-1.5 text-sm text-ink">{runner.program}</div> : (
          <select className="field !py-1.5" aria-label={`${job} provider`} value={providerId} onChange={(e) => chooseProvider(e.target.value)}>
            {registry.providers.map((p) => <option key={p.id} value={p.id}>{p.label}{p.keySet ? '' : ' (no key)'}</option>)}
          </select>
        )}
        {!runner && prov && !prov.keySet ? <div className="mt-1"><Pill tone="warn" title={`${prov.keyEnv} is not set. Add it under Credentials.`}>no key</Pill></div> : null}
      </td>
      <td className="block py-1 md:table-cell md:py-2 md:pr-3">
        {needsText ? (
          <div>
            <div className="flex items-center gap-1.5">
              <input className="field !py-1.5 font-mono text-xs" aria-label={`${job} model id`} value={text}
                placeholder={providerId === 'openrouter' ? 'e.g. openai/gpt-x (required)' : 'model id'}
                onChange={(e) => { setDraft(e.target.value); setProblem(''); }} />
              <button className="btn btn-primary !px-2.5 !py-1" onClick={saveText} disabled={!text.trim()}>Save</button>
              {options.length && !pending ? <button className="btn !px-2.5 !py-1" onClick={() => { setTyping(false); setDraft(null); setProblem(''); }}>List</button> : null}
            </div>
            {pending ? <div className="mt-1 text-[11px] text-warn">{prov?.label} has no default model. Enter one to switch this job to it.</div> : null}
            {problem ? <div className="mt-1 text-[11px] text-bad">{problem}</div> : null}
            {!pending && model && !known && options.length ? <div className="mt-1 text-[11px] text-muted">Current: {model} (not in the list)</div> : null}
          </div>
        ) : (
          <select className="field !py-1.5" aria-label={`${job} model`} value={model || ''}
            onChange={(e) => { if (e.target.value === '__other') { setDraft(model || ''); setTyping(true); } else set({ model: e.target.value }); }}>
            {!model ? <option value="">Choose a model</option> : null}
            {options.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            <option value="__other">Other…</option>
          </select>
        )}
        {job === 'agent' && prov?.models?.some((m) => m.tools === false) ? (
          <div className="mt-1 text-[11px] text-muted">Models flagged as unable to use tools are not listed.</div>
        ) : null}
      </td>
      <td className="block py-1 md:table-cell md:py-2 md:pr-3">
        <select className="field !py-1.5" aria-label={`${job} effort`} value={cur.effort} onChange={(e) => set({ effort: e.target.value })}>
          {EFFORTS.map((e) => <option key={e} value={e}>{e}</option>)}
        </select>
      </td>
      <td className="block md:table-cell md:py-2 md:text-right"><Status s={st} /></td>
    </tr>
  );
}

/** A job the program on this Mac cannot run. */
function BlockedJobRow({ job }) {
  return (
    <tr className="block border-t border-hair py-2 align-top md:table-row md:py-0">
      <td className="block py-1 md:table-cell md:py-2 md:pr-3">
        <div className="text-sm text-ink">{job}</div>
        <div className="md:max-w-[16rem] text-[11px] text-muted">{JOB_HELP[job]}</div>
      </td>
      <td className="block py-1 text-xs text-muted md:table-cell md:py-2 md:pr-3" colSpan={4}>Needs an API key. Skill tests are off while this box is checked.</td>
    </tr>
  );
}

/** Text with `commands` in backticks shown as code. */
const withCode = (text) => text.split('`').map((part, i) => (i % 2 ? <code key={i} className="break-words text-ink">{part}</code> : part));

/** The checkbox, the choice of program and its status line. Plain props in, `set(patch)` out. */
export function LocalRunnerView({ local, pinnedBy = null, status, error, checking, justChecked = false, set, onCheck, saver }) {
  const on = local.enabled === true;
  const runner = selectedRunner({ local });
  const view = on ? localStatusView(status, runner, error) : null;
  return (
    <div className="mt-3 rounded-xl2 border border-hair bg-panel p-3" data-testid="local-runner">
      <div className="flex items-start gap-3">
        <span className="mt-1"><input id="local-runner-on" type="checkbox" checked={on} disabled={Boolean(pinnedBy)}
          aria-describedby="local-runner-help" onChange={(e) => set({ 'localRunner.enabled': e.target.checked })} /></span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="local-runner-on" className="cursor-pointer text-sm text-ink">Use the program on this Mac instead of an API key</label>
            {saver}
          </div>
          <p id="local-runner-help" className="mt-0.5 text-[11px] text-muted">
            Runs on your Claude or ChatGPT plan and counts toward its limits. Uncheck to use the API keys under Credentials.
          </p>
          {pinnedBy ? <p className="mt-1 text-[11px] text-warn">{pinnedBy} is set in the environment, so it decides this.</p> : null}
        </div>
      </div>
      {on ? (
        <div className="mt-3 border-t border-hair pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="local-runner-program" className="text-sm text-ink">Program</label>
            <select id="local-runner-program" className="field !w-auto !py-1.5" value={runner?.harness ?? ''}
              onChange={(e) => set({ 'localRunner.harness': e.target.value })}>
              {runner ? null : <option value="" disabled>Choose a program</option>}
              {local.runners.map((r) => <option key={r.harness} value={r.harness}>{r.program}</option>)}
            </select>
            {/* aria-disabled, not disabled: a disabled button would drop the keyboard focus. */}
            <button type="button" className="btn !px-3 !py-1.5" aria-disabled={checking} onClick={() => { if (!checking) onCheck(); }}>
              {checking ? 'Checking…' : 'Check again'}
            </button>
          </div>
          <p role="status" data-state={view.state} className={`mt-2 text-xs ${view.state === 'ready' ? 'text-ok' : view.state === 'problem' ? 'text-warn' : 'text-muted'}`}>
            {withCode(view.text)}{justChecked && !checking ? ' Checked just now.' : null}
          </p>
          {runner?.harness === 'codex' ? (
            <p className="mt-1 text-[11px] text-muted" data-testid="codex-terms">OpenAI&apos;s terms do not clearly cover this use of Codex on a ChatGPT plan.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Loads the helper's status while the box is checked, and saves `localRunner.*` keys only. */
function LocalRunnerBox({ local, spec, reload }) {
  const on = local.enabled === true;
  const helper = useApi(() => (on ? api.localRunner() : Promise.resolve(null)), [on]);
  const [st, save] = useSaver(reload);
  // The helper may answer from a short cache, so an unchanged result still says the check was made.
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked || helper.loading) return undefined;
    const timer = setTimeout(() => setAsked(false), 10_000);
    return () => clearTimeout(timer);
  }, [asked, helper.loading]);
  return (
    <LocalRunnerView local={local} pinnedBy={spec?.envPinned ? spec.envVar : null}
      status={helper.data} error={helper.error} checking={helper.loading} justChecked={asked}
      onCheck={() => { setAsked(true); helper.reload(); }}
      set={(patch) => save(() => api.updateSettings(patch))} saver={<Status s={st} />} />
  );
}

/**
 * Per-job provider, model and effort. Each write is one PATCH /api/settings of models.<job>.* keys, or
 * of localRunner.* keys while the program on this Mac is selected.
 */
export function JobModelsCard({ settings, reload }) {
  const { data: registry } = useProviders();
  const specs = settings?.settings;
  if (!registry || !specs) return <Card><SectionTitle>Models</SectionTitle><Loading label="Loading providers…" /></Card>;
  const banner = missingKeysText(specs, registry);
  const local = localRunnerOn(registry);
  const runner = local ? selectedRunner(registry) : null;
  // The registry carries what each program would run with, so it is read again after every write.
  const refresh = () => { reload(); loadProviders({ fresh: true }); };
  return (
    <Card>
      <SectionTitle>Models</SectionTitle>
      <p className="mt-2 text-sm text-muted">
        {local ? 'Pick the model and effort for each job. They are kept apart from the ones used with an API key.' : (
          <>Pick the provider, model and effort for each job. The agent job runs the live evaluation trials; results are
          kept separate for each provider, model and loop version and are never pooled.</>
        )}
      </p>
      {registry.local ? <LocalRunnerBox local={registry.local} spec={specs['localRunner.enabled']} reload={refresh} /> : null}
      {banner ? (
        <div className="mt-3 rounded-lg border border-hair-strong bg-warn-soft p-2 text-xs text-warn" data-testid="missing-keys">{banner}</div>
      ) : null}
      <div className="mt-3 overflow-x-auto">
        {/* Below md each job is a stack of its fields: four columns leave no room to read a model name. */}
        <table className="block w-full text-left text-xs md:table">
          <thead className="hidden md:table-header-group"><tr className="text-[11px] uppercase tracking-wide text-muted">
            <th className="pb-1 pr-3 font-normal">Job</th><th className="pb-1 pr-3 font-normal">Provider</th>
            <th className="pb-1 pr-3 font-normal">Model</th><th className="pb-1 pr-3 font-normal">Effort</th><th />
          </tr></thead>
          <tbody className="block md:table-row-group">
            {registry.jobs.map((job) => {
              if (!local) return <JobRow key={job} job={job} specs={specs} registry={registry} reload={refresh} />;
              if (!runner?.jobs[job]) return <BlockedJobRow key={job} job={job} />;
              return <JobRow key={`${runner.id}:${job}`} job={job} specs={specs} registry={registry} runner={runner} reload={refresh} />;
            })}
          </tbody>
        </table>
      </div>
      <SandboxLine value={specs['evaluation.sandbox']?.value} />
    </Card>
  );
}

/** Read-only for now: which sandbox the Tier-3 agent runs in, and what that does and does not protect. */
function SandboxLine({ value }) {
  const mode = value || 'basic';
  return (
    <p className="mt-3 border-t border-hair pt-3 text-[11px] text-muted" data-testid="sandbox-line">
      <span className="text-ink">Sandbox: {mode}.</span>{' '}
      {SANDBOX_MEANING[mode] ?? 'unrecognized mode.'} Each run records the mode it used. This is shown, not switchable, here.
    </p>
  );
}

const BUDGET_UNIT = {
  usd: { prefix: '$', suffix: '', step: '1', fmt: (n) => `$${Number(n).toFixed(2)}` },
  credits: { prefix: '', suffix: 'credits', step: '1', fmt: (n) => `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })} credits` },
};
const BUDGET_BASIS = {
  computed: 'computed from the configured rates',
  reported: 'reported by the provider for each call',
  measured: 'measured from what the legacy Claude Code CLI reported',
  credits: 'legacy Kiro credits, its unit for requests',
  estimated: 'estimated from configured rates',
};

/** This month's spend against a budget, as one bar. Amber from 80%, red over. */
export function BudgetBar({ b }) {
  const u = BUDGET_UNIT[b.unit] ?? BUDGET_UNIT.usd;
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
  const u = BUDGET_UNIT[b.unit] ?? BUDGET_UNIT.usd;
  const [val, setVal] = useState(String(b.limit || 0));
  const [st, save] = useSaver(reload);
  const num = Number(val);
  const valid = val.trim() !== '' && Number.isFinite(num) && num >= 0;
  const changed = valid && num !== b.limit;
  return (
    <div className="rounded-xl2 border border-hair bg-panel p-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <HarnessBadge id={b.harness} />
        <span className="text-[10px] text-muted">{BUDGET_BASIS[b.basis]}{b.unknownCalls ? ` · ${b.unknownCalls} call(s) with no cost reported` : ''}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="relative block w-40">
          {u.prefix ? <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted">{u.prefix}</span> : null}
          <input className={`field !py-1.5 ${u.prefix ? '!pl-7' : ''}`} type="text" inputMode="decimal"
            aria-label={`${b.label} monthly budget in dollars`} value={val} onChange={(e) => setVal(e.target.value)} />
        </span>
        <button className="btn btn-primary !px-3 !py-1.5" disabled={!changed} onClick={() => save(() => api.updateSettings({ [b.key]: num }))}>Save</button>
        <Status s={st} />
        {!valid ? <span className="text-[11px] text-bad">Enter a number, 0 or more.</span> : null}
      </div>
      <div className="mt-2"><BudgetBar b={b} /></div>
    </div>
  );
}

/** The combined monthly cap (budgets.totalMonthlyUsd): dollars, 0 = no cap. */
function CapInput({ cap, reload }) {
  const [val, setVal] = useState(String(cap || 0));
  const [st, save] = useSaver(reload);
  const num = Number(val);
  const valid = val.trim() !== '' && Number.isFinite(num) && num >= 0;
  const changed = valid && num !== cap;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2">
      <span className="relative block w-40">
        <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted">$</span>
        <input className="field !py-1.5 !pl-7" type="text" inputMode="decimal"
          aria-label="Combined monthly cap in dollars" value={val} onChange={(e) => setVal(e.target.value)} />
      </span>
      <button className="btn btn-primary !px-3 !py-1.5" disabled={!changed} onClick={() => save(() => api.updateSettings({ 'budgets.totalMonthlyUsd': num }))}>Save</button>
      <Status s={st} />
      {!valid ? <span className="text-[11px] text-bad">Enter a number, 0 or more.</span> : null}
    </div>
  );
}

/**
 * Monthly budgets from the usage payload: one settable row per registry provider (dollars) and the
 * settable combined cap. Legacy rows are not listed (their spend still counts toward the cap).
 */
function BudgetsCard({ usage, settings, reload }) {
  const rows = usage?.budgets ?? [];
  const current = rows.filter((b) => !b.legacy);
  const cap = Number(usage?.budgetTotalMonthlyUsd ?? settings?.budgetTotalMonthlyUsd) || 0;
  // The server's combined month-to-date (providers, legacy Claude Code and Tier-3 trials). Fall back to
  // the per-provider rows only for a payload that predates it.
  const mtd = usage?.monthToDate ?? null;
  const spentUsd = mtd ? Number(mtd.usd) || 0 : rows.filter((b) => b.unit === 'usd').reduce((s, b) => s + (Number(b.spent) || 0), 0);
  const unpriced = Number(mtd?.unpricedTrials) || 0;
  if (!rows.length) return null;
  return (
    <Card>
      <div className="flex items-baseline justify-between gap-2">
        <SectionTitle>Monthly budgets</SectionTitle>
        <span className="text-[11px] text-muted">resets each calendar month · 0 means no budget</span>
      </div>
      <div className="mt-3 space-y-3">
        {current.map((b) => <BudgetRow key={b.harness} b={b} reload={reload} />)}
      </div>
      <div className="mt-3 rounded-xl2 border border-hair p-3" data-testid="combined-cap">
        <div className="eyebrow">Combined cap</div>
        <CapInput cap={cap} reload={reload} />
        <div className="mt-1.5">
          <BudgetBar b={{ unit: 'usd', limit: cap, spent: spentUsd, percent: cap > 0 ? Math.round((spentUsd / cap) * 100) : null, over: cap > 0 ? spentUsd > cap : null }} />
        </div>
        <p className="mt-1.5 text-[11px] text-muted">
          {cap > 0 ? `Capped at $${cap} a month.` : 'No combined cap is set.'}{' '}
          It counts every provider's dollars, any legacy Claude Code spend, and Tier-3 trials. A call with no known price adds nothing, but is never treated as free.
          {unpriced > 0 ? <span className="text-warn" data-testid="unpriced-trials"> {unpriced} Tier-3 trial{unpriced === 1 ? '' : 's'} this month had no known price, so the real spend is higher than shown.</span> : null}
        </p>
      </div>
    </Card>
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
/** A number box that saves on the button; the server refuses an out-of-range value and the message shows. */
function ExploreNumberRow({ k, spec, reload, prefix }) {
  const [val, setVal] = useState(null);
  const [st, save] = useSaver(reload);
  const value = val ?? String(spec.value ?? '');
  const num = Number(value);
  const valid = value.trim() !== '' && Number.isFinite(num);
  return (
    <div className="border-t border-hair pt-3">
      <div className="flex items-center gap-2 text-sm text-ink">{spec.label} <Status s={st} /></div>
      <div className="mt-0.5 text-[11px] text-muted">{spec.help}</div>
      <div className="mt-2 flex items-center gap-2">
        <span className="relative block w-40">
          {prefix ? <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted">{prefix}</span> : null}
          <input className={`field !py-1.5 ${prefix ? '!pl-7' : ''}`} type="text" inputMode="decimal" aria-label={spec.label}
            value={value} disabled={spec.envPinned} onChange={(e) => setVal(e.target.value)} />
        </span>
        <button className="btn btn-primary !px-3 !py-1.5" disabled={!valid || val === null || num === spec.value}
          onClick={() => save(async () => { await api.updateSettings({ [k]: num }); setVal(null); })}>Save</button>
      </div>
    </div>
  );
}

function ExploreToggleRow({ k, spec, reload }) {
  const [st, save] = useSaver(reload);
  return (
    <label className="flex items-start gap-3 border-t border-hair pt-3 first:border-t-0 first:pt-0">
      <span className="mt-1"><input type="checkbox" checked={spec.value === true} disabled={spec.envPinned}
        onChange={(e) => save(() => api.updateSettings({ [k]: e.target.checked }))} /></span>
      <span>
        <span className="flex items-center gap-2 text-sm text-ink">{spec.label} <Status s={st} /></span>
        <span className="block text-[11px] text-muted">{spec.help}</span>
      </span>
    </label>
  );
}

/** One section for authoring.explore: the five switches the server lets the UI write. */
export function ExploreCard({ settings, reload }) {
  const local = localRunnerOn(useProviders().data);
  const S = (k) => settings?.[`authoring.explore.${k}`];
  const [st, save] = useSaver(reload);
  if (!S('enabled')) return null;
  const repos = S('repos');
  const custom = Array.isArray(repos.value);
  return (
    <Card>
      <SectionTitle info="Before a skill is drafted, a read-only agent looks through your registered repos so the draft is checked against real code. Listing a repo in Settings is consent to send excerpts of its code to the configured provider. Each exploration is an extra paid model call, counted against the monthly cap. Review shows what it found on every draft.">
        Explore repos before drafting
      </SectionTitle>
      {local ? <p className="mt-2 text-xs text-warn" data-testid="explore-skipped">Skipped while the program on this Mac is used.</p> : null}
      <div className="mt-3 space-y-3">
        <ExploreToggleRow k="authoring.explore.enabled" spec={S('enabled')} reload={reload} />
        <div className="border-t border-hair pt-3">
          <div className="flex items-center gap-2 text-sm text-ink">{repos.label} <Status s={st} /></div>
          <div className="mt-0.5 text-[11px] text-muted">{repos.help}</div>
          <select className="field mt-2 !w-auto" aria-label={repos.label} disabled={repos.envPinned || custom}
            value={custom ? 'custom' : repos.value}
            onChange={(e) => save(() => api.updateSettings({ 'authoring.explore.repos': e.target.value }))}>
            <option value="sessions">Only repos the sessions ran in</option>
            <option value="all">All registered repos</option>
            {custom ? <option value="custom">A custom list ({repos.value.join(', ')}), set in the config file</option> : null}
          </select>
        </div>
        <ExploreNumberRow k="authoring.explore.maxUsd" spec={S('maxUsd')} reload={reload} prefix="$" />
        <ExploreNumberRow k="authoring.explore.maxTurns" spec={S('maxTurns')} reload={reload} />
        <ExploreToggleRow k="authoring.explore.gitLog" spec={S('gitLog')} reload={reload} />
      </div>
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
      {s.warning ? <p className="mt-1 text-[11px] text-warn" data-testid="secret-warning">{s.warning}</p> : null}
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

/** The provider filter, from the usage payload's own `providerOptions` (registry providers only). */
const usageProviderChoices = (usage) => [['all', 'All providers'], ...(usage?.providerOptions ?? []).map((o) => [o.id, o.label])];

/** How a dollar figure was arrived at, never blended: computed from rates, reported by the provider,
 *  measured (legacy Claude Code), or credits (legacy Kiro, no published $ conversion). */
const BASIS_LABEL = {
  computed: ['computed', 'muted', 'Tokens times the configured rate for this model.'],
  reported: ['reported', 'ok', 'The provider reported what this call cost.'],
  measured: ['measured', 'ok', 'The legacy Claude Code CLI reported this cost, so it is the real charge.'],
  estimated: ['estimated', 'muted', 'Tokens times the configured rate, because this call reported no cost.'],
  plan: ['plan', 'ok', 'Ran in a program on this Mac, on your plan. Nothing was billed.'],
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
  const basis = (mm) => BASIS_LABEL[mm.basis] || ['no rate', 'warn', 'No rate is configured and the provider reported no cost. The spend is unknown, not zero.'];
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
    { id: 'harness', label: 'Provider', width: 120, defaultHidden: true, filter: 'values', value: (mm) => mm.provider },
    { id: 'calls', label: 'Calls', width: 80, filter: 'range', value: (mm) => mm.calls ?? 0, className: 'tabular-nums text-muted' },
    { id: 'tokens', label: 'Tokens', width: 90, filter: 'range', value: (mm) => mm.total || null,
      render: (mm) => <span title={mm.inputCost != null ? `${usd(mm.inputCost)} in / ${usd(mm.outputCost)} out` : ''}>{mm.total ? compact(mm.total) : '—'}</span>, className: 'tabular-nums text-muted' },
    {
      id: 'cost', label: 'Cost', width: 120, value: (mm) => mm.cost ?? mm.credits ?? (planOnly(mm) ? 0 : null),
      render: (mm) => (
        <span className="whitespace-nowrap">
          <strong className="tabular-nums text-ink">{mm.cost != null ? money(mm.cost) : mm.credits != null ? `${mm.credits} cr` : planOnly(mm) ? '$0' : '—'}</strong>
          {planOnly(mm) ? <div className="text-[10px] text-muted">{mm.planListUsd != null ? `${listPriceText(mm.planListUsd)} at API prices` : 'no list price'}</div> : null}
          {mm.inputPer1M != null ? <div className="text-[10px] text-muted">${mm.inputPer1M}/${mm.outputPer1M} per 1M</div> : null}
        </span>
      ),
    },
    { id: 'basis', label: 'Basis', width: 110, filter: 'values', defaultFilter: true, title: 'Where the cost comes from: reported by the provider, your plan, legacy Kiro credits, or estimated from configured rates.',
      value: (mm) => basis(mm)[0], render: (mm) => { const [l, t, h] = basis(mm); return <Pill tone={t} title={h}>{l}</Pill>; } },
  ];
}

export function UsageCard({ usage: rawUsage, period, onPeriod, provider, onProvider }) {
  // Legacy (Claude Code, Kiro) and unknown rows are not listed; the server still counts them.
  const usage = withoutLegacyRows(rawUsage);
  if (!usage) return null;
  const models = usage.byModel || [];
  const harnessRows = usage.byProvider || [];
  const maxCalls = Math.max(...harnessRows.map((p) => p.calls), 1);
  const maxModelCalls = Math.max(...models.map((m) => m.calls), 1);
  const nothing = usage.calls === 0;
  const plan = planSentence(usage);
  const spend = spendView(usage);

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <SectionTitle>Provider usage</SectionTitle>
          <p className="mt-1 text-sm text-muted">Every model call this hub made, on every provider. Spend outside the hub isn't counted.</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <Segmented options={usageProviderChoices(usage)} value={provider} onChange={onProvider}
            render={(id, label) => (<>{id !== 'all' ? <HarnessLogo id={id} size={13} /> : null}{label}</>)} />
          <Segmented options={USAGE_PERIODS} value={period} onChange={onPeriod} />
        </div>
      </div>

      {/* Harness AND period scope every number below. The card once mixed a calendar-month
          headline with a rolling-30-day breakdown, so its parts could exceed its whole. */}
      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Tile label={`Calls · ${usage.periodLabel}`} value={fmt(usage.calls)} sub={usage.unknownCostCalls ? `${usage.unknownCostCalls} with unknown cost` : null} />
        <Tile label="Tokens" value={compact(usage.totalTokens || (usage.inputTokens + usage.outputTokens))}
          sub={`${compact(usage.inputTokens)} in · ${compact(usage.outputTokens)} out`} />
        <Tile label="Spent" value={spend.usd === null ? '—' : spend.usd === 0 ? '$0' : spend.usd < 0.01 ? '<$0.01' : money(spend.usd)} sub={spend.note} />
      </div>
      {plan ? <p className="mt-3 text-sm text-muted" data-testid="plan-usage">{plan}</p> : null}

      {/* Budgets are monthly and per provider, so they ignore the period buttons above. They have
          their own card (Monthly budgets), where they can be set. */}

      {nothing ? <div className="mt-4"><Empty>No calls recorded for this provider and period.</Empty></div> : (
        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[1fr_1.4fr]">
          <div className="space-y-5">
            <DailyBars days={usage.byDay} />
            {provider === 'all' && harnessRows.length > 0 && (
              <div>
                <span className="eyebrow">By provider</span>
                <div className="mt-2 space-y-3">
                  {harnessRows.map((p) => (
                    <div key={p.provider}>
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <HarnessBadge id={p.provider} />
                        <span className="text-xs tabular-nums text-muted">
                          <strong className="text-ink">{p.usd != null ? money(p.usd) : p.credits != null ? `${p.credits} cr` : planOnly(p) ? '$0' : '—'}</strong>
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
  if (settings.loading && !settings.data) return <Loading label="Loading settings…" />;
  if (settings.error && !settings.data) return <ErrorNote error={settings.error} />;
  const reloadAll = () => { settings.reload(); usage.reload(); };
  return (
    <div className="space-y-5">
      <h2 className="font-display text-2xl font-semibold text-ink">Settings</h2>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.6fr_1fr]">
        <JobModelsCard settings={settings.data} reload={reloadAll} />
        <SecretsCard secrets={settings.data?.secrets || {}} settings={settings.data?.settings} reload={() => { settings.reload(); loadProviders({ fresh: true }); }} />
      </div>
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
        <LibraryRootCard />
      </div>
      <VersionsCard />
      <ExploreCard settings={settings.data?.settings} reload={settings.reload} />
      <TimeZoneCard settings={settings.data?.settings} reload={settings.reload} />
      <RepositoriesCard reloadSettings={settings.reload} />
      <BudgetsCard usage={usage.data} settings={settings.data} reload={reloadAll} />
      <UsageCard usage={usage.data} period={usagePeriod} onPeriod={setUsagePeriod}
        provider={usageProvider} onProvider={setUsageProvider} />
    </div>
  );
}
