import { Fragment, useMemo, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useUrlState } from '../hooks/useUrlState.js';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote, Modal, Stat } from '../components/ui.jsx';
import { HealthStrip } from '../components/HealthStrip.jsx';
import { CodeBlock } from '../components/Code.jsx';
import { DataTable } from '../components/DataTable.jsx';
import { explainLift, explainRegression, explainVerdict, explainCalibration, explainDeadChecks, describeOverlap, describeOverlapDelta } from '../evalTerms.js';
import { GateSection, CheckRow, StructureChecks, RubricChecks } from '../components/GateBreakdown.jsx';
import Markdown from '../components/Markdown.jsx';
import SkillFiles from '../components/SkillFiles.jsx';
import { RunCostRows } from '../components/RunCost.jsx';
import { RunProgress, RunOutcome, RunLogToggle } from '../components/RunProgress.jsx';
import { HarnessBadge } from '../components/HarnessBadge.jsx';
import { harnessMeta, installHarnessMeta, resultGroupKey } from '../harness.js';
import { HarnessChip, RepoChip } from '../components/HarnessChip.jsx';
import { SearchBox } from '../components/SearchBox.jsx';
import { searchItems } from '../search.js';
import { skillRecord, skillSchema } from '../skillSearch.js';
import { useEvalQueue, liveEntryFor } from '../hooks/useEvalQueue.js';
import { InstallSummary } from '../components/InstallDialog.jsx';
import { formatTimestamp, formatUtc } from '../time.js';

function rel(iso) {
  return formatTimestamp(iso, { fallback: '' });
}
function Avatar({ name }) {
  const i = String(name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return <span title={name} className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-hair text-[10px] font-semibold text-ink">{i}</span>;
}

/* ── LIST ─────────────────────────────────────────────────────────────────── */
/**
 * Create a skill by talking to an agent, rather than filling in a form.
 *
 * The form asked three fixed questions and could not follow up — so a vague answer produced a vague
 * skill, and a good answer still got interrogated for fields it had already covered. The interview
 * asks one thing at a time, infers what it reasonably can, and warns when an existing skill already
 * covers the ground (which the duplicate gate would otherwise only report after authoring).
 *
 * The brief stays EDITABLE before creating. The agent proposes; the engineer decides — and the name
 * in particular is worth a human look, because it is what a router matches against forever.
 */
function CreateSkill({ onClose }) {
  const [history, setHistory] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [draft, setDraft] = useState(null);     // the agent's proposal, editable
  const [phase, setPhase] = useState(null);     // null | 'authoring' | 'gated' | 'done' | 'failed'
  const [detail, setDetail] = useState('');
  const [result, setResult] = useState(null);

  const send = async () => {
    const message = input.trim();
    if (!message || busy) return;
    setBusy(true); setErr('');
    const next = [...history, { role: 'user', content: message }];
    setHistory(next); setInput('');
    try {
      const turn = await api.skillIntake(history, message);
      setHistory([...next, { role: 'assistant', content: turn.reply }]);
      if (turn.proposal) setDraft(turn.proposal);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const create = async () => {
    setBusy(true); setErr(''); setPhase('authoring'); setDetail('Creating the draft…');
    try {
      const { candidate } = await api.createSkill(draft);
      const es = new EventSource(`/api/candidates/${candidate.id}/stream`);
      es.addEventListener('phase', (m) => { const d = JSON.parse(m.data); setPhase(d.phase); setDetail(d.detail); });
      es.addEventListener('done', (m) => { setResult(JSON.parse(m.data)); setPhase('done'); es.close(); });
      es.addEventListener('failed', (m) => { setErr(JSON.parse(m.data).error); setPhase('failed'); es.close(); });
    } catch (e) { setErr(e.message); setPhase(null); } finally { setBusy(false); }
  };

  const PHASES = [['authoring', 'Drafting the skill'], ['gated', 'Running the free checks'], ['done', 'Ready for review']];
  const idx = PHASES.findIndex(([p]) => p === phase);
  const setField = (k) => (e) => setDraft({ ...draft, [k]: e.target.value });

  return (
    <Card>
      <div className="flex items-center justify-between">
        <SectionTitle info="Uses the agent harness picked in Settings. Every message you send is a real model call.">
          Create a skill
        </SectionTitle>
        <button className="btn !py-1" onClick={onClose}>Cancel</button>
      </div>

      {phase ? (
        <div className="mt-3 space-y-2">
          {PHASES.map(([p, label], i) => {
            const state = phase === 'failed' && i === Math.max(idx, 0) ? 'failed'
              : i < idx || phase === 'done' ? 'done' : i === idx ? 'active' : 'todo';
            return (
              <div key={p} className="flex items-center gap-2 text-sm">
                <span className={`h-1.5 w-1.5 rounded-full ${state === 'done' ? 'bg-ok' : state === 'active' ? 'bg-accent animate-pulse' : state === 'failed' ? 'bg-bad' : 'bg-hair-strong'}`} />
                <span className={state === 'todo' ? 'text-muted' : 'text-ink'}>{label}</span>
                {state === 'active' ? <span className="text-[11px] text-muted">{detail}</span> : null}
              </div>
            );
          })}
          {phase === 'done' && result ? (
            <div className="mt-3 rounded-md bg-ok-soft p-3 text-sm">
              <p className="text-ink">
                Draft written and checked{result.gateResult ? `: structure ${result.gateResult.structureScore}/100, free checks ${result.gateResult.overallPass ? 'pass' : 'FAIL'}` : ''}.
              </p>
              <p className="mt-1 text-xs text-muted">
                This is a draft waiting for review, so nothing is live yet. It can't be approved until it
                has a real test and a live agent run has measured it. You can keep working on it in the
                review queue, by hand or with an agent.
              </p>
              <Link className="btn btn-primary mt-2 inline-block !py-1" to={`/review?candidate=${encodeURIComponent(result.candidateId)}`}>
                Open it in the review queue →
              </Link>
            </div>
          ) : null}
          {phase === 'failed' ? (
            <div className="mt-3 rounded-md bg-bad-soft p-3 text-sm text-bad">
              Authoring failed: {err}
              <p className="mt-1 text-xs text-muted">The draft is still saved, with the error recorded.</p>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <div className="mt-3 max-h-[22rem] space-y-2 overflow-auto">
            {!history.length ? (
              <Empty>Describe the skill you want. What job should an agent be able to do?</Empty>
            ) : history.map((m, i) => (
              <div key={i} className={m.role === 'user' ? 'text-right' : ''}>
                <div className={`inline-block max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-left text-xs ${m.role === 'user' ? 'bg-accent-soft text-accent' : 'bg-hair/40 text-ink'}`}>
                  {m.content}
                </div>
              </div>
            ))}
            {busy ? <div className="text-xs text-muted">thinking…</div> : null}
          </div>

          {draft ? (
            <div className="mt-3 rounded-md border border-hair p-2.5">
              <span className="text-sm text-ink">Ready to draft</span>
              {/* Editable on purpose: the agent proposes, the engineer decides. The name especially
                  is worth a human look — it is what a router matches against for the skill's life. */}
              <div className="mt-2 space-y-2">
                <label className="block">
                  <span className="text-[10px] text-muted">name</span>
                  <input className="field mt-0.5 font-mono !text-xs" value={draft.skillName} onChange={setField('skillName')} />
                </label>
                {[['purpose', 'what it does'], ['failureMode', 'what goes wrong without it'], ['testing', 'how a test would judge it']].map(([k, label]) => (
                  <label key={k} className="block">
                    <span className="text-[10px] text-muted">{label}</span>
                    <textarea className="field mt-0.5 !text-xs" rows={2} value={draft[k] || ''} onChange={setField(k)} />
                  </label>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <button className="btn btn-primary !py-1" disabled={busy || !/^[a-z0-9][a-z0-9-]{1,60}$/.test(draft.skillName || '')} onClick={create}>
                  Author it
                </button>
                <span className="text-[11px] text-muted">Makes real model calls to draft the skill.</span>
              </div>
            </div>
          ) : null}

          {err ? <p className="mt-2 text-xs text-bad">{err}</p> : null}

          <div className="mt-3 flex gap-2">
            <textarea className="field flex-1 text-xs" rows={2} value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
              placeholder="e.g. a skill for diagnosing a stuck ingestion queue… (Cmd/Ctrl+Enter to send)" />
            <button className="btn btn-primary" disabled={busy || !input.trim()} onClick={send}>Send</button>
          </div>
        </>
      )}
    </Card>
  );
}

/** Which skills each list tab shows. Install state is per machine, read from /api/installs/skills. */
const INSTALL_TABS = [
  { id: 'all', label: 'All' },
  { id: 'installed', label: 'Installed' },
  { id: 'not-installed', label: 'Not installed' },
];


const SOURCE_LABEL = { github: 'GitHub', metaskill: 'meta skill', manual: 'manual' };
const repoName = (r) => (r === 'all' ? 'not repo-specific' : r);

/**
 * The skills table's columns. Facts that used to sit as chips beside the name (category, source,
 * repos, the health flags) are columns now, most of them hidden until someone turns them on.
 */
function skillColumns({ installs, observedSessions }) {
  const inst = (s) => installs?.skills?.[s.name] ?? null;
  const installedWhere = (s) => {
    const i = inst(s);
    if (!i) return [];
    return [...i.installed.map((h) => installHarnessMeta(h).label), ...Object.keys(i.repos ?? {}).map((r) => `repo: ${r}`)];
  };
  return [
    {
      id: 'name', label: 'Skill', hideable: false, width: 260,
      value: (s) => s.name, filter: 'text',
      render: (s) => (
        <div className="min-w-0 font-medium text-ink" title={s.description || undefined}>{s.name}</div>
      ),
    },
    {
      id: 'score', label: 'Score', width: 96, filter: 'range', defaultFilter: true,
      title: 'One score out of 100 that combines every check. It is the same number the skill page shows.',
      value: (s) => s.score?.score ?? null,
      render: (s) => (s.score ? (
        <div className="whitespace-nowrap">
          <div title={s.score.reasons?.[0] || 'all evidence in'}
            className={`tabular-nums ${s.score.score >= 70 ? 'text-ok' : s.score.score > 25 ? 'text-warn' : 'text-bad'}`}>{s.score.score}/100</div>
          {s.score.safetyBlocked ? <div className="text-xs text-bad" title="A safety check blocks this skill.">blocked</div> : null}
        </div>
      ) : <span className="text-muted">—</span>),
    },
    {
      id: 'repos', label: 'Repo', width: 170, filter: 'values', defaultFilter: true, quickFilter: true,
      title: 'Repos the skill works in (metadata.skillport.repos). "not repo-specific" is a skill tagged all: it works the same in any repo.',
      value: (s) => (s.repos?.length ? s.repos : ['all']),
      // The tag is `all`, but next to a filter's own "no filter" choice that read as a second
      // "any", so the label names what it means instead.
      formatValue: repoName,
      render: (s) => <span className="text-xs">{(s.repos?.length ? s.repos : ['all']).map(repoName).join(', ')}</span>,
    },
    {
      id: 'installed', label: 'Installed in', width: 190, filter: 'values', defaultFilter: true,
      title: 'Harnesses and repos on this machine that have this skill. Open a skill to install or remove it.',
      value: (s) => installedWhere(s),
      filterValues: (s) => { const w = installedWhere(s); return inst(s) && !w.length ? ['not installed'] : w; },
      render: (s) => {
        const i = inst(s);
        if (!i) return <span className="text-muted">—</span>;
        const inRepos = Object.entries(i.repos ?? {});
        if (!i.installed.length && !inRepos.length) return <span className="text-xs text-muted">not installed</span>;
        return (
          <div className="flex flex-wrap gap-1">
            {i.installed.map((h) => {
              const pending = i.outdated.includes(h);
              return <HarnessChip key={h} harness={h} tone={pending ? 'warn' : 'ok'} title={`${installHarnessMeta(h).label}: ${pending ? 'update pending' : 'installed'}`} />;
            })}
            {inRepos.map(([repo, hs]) => <RepoChip key={repo} repo={repo} harnesses={hs} pending={hs.some((h) => i.outdated.includes(`${repo}:${h}`))} />)}
          </div>
        );
      },
    },
    {
      id: 'used', label: 'Used in', width: 110, filter: 'range',
      title: `Real work sessions that loaded this skill${observedSessions != null ? `, out of ${observedSessions} recorded` : ''}. Test runs are left out, and so is any machine without the capture hooks installed.`,
      value: (s) => s.usage?.sessions ?? null,
      render: (s) => (s.usage == null ? <span className="text-muted" title="The session corpus could not be read.">—</span>
        : s.usage.sessions ? <span className="whitespace-nowrap tabular-nums">{s.usage.sessions} session{s.usage.sessions === 1 ? '' : 's'}</span>
          : <span className="text-muted">never seen</span>),
    },
    {
      id: 'last-used', label: 'Last used', width: 165,
      value: (s) => s.usage?.lastUsedAt ?? null,
      render: (s) => <span className="whitespace-nowrap text-muted" title={formatUtc(s.usage?.lastUsedAt)}>{s.usage?.lastUsedAt ? rel(s.usage.lastUsedAt) : '—'}</span>,
    },
    {
      id: 'changed', label: 'Changed', width: 165,
      // The last commit, or the newest file write for a skill that has never been committed.
      value: (s) => s.lastChangedAt ?? s.lastModifiedAt ?? null,
      render: (s) => {
        const at = s.lastChangedAt ?? s.lastModifiedAt;
        return <span className="whitespace-nowrap text-muted" title={formatUtc(at)}>{rel(at)}</span>;
      },
    },
    { id: 'category', label: 'Category', width: 120, defaultHidden: true, filter: 'values', defaultFilter: true, quickFilter: true, value: (s) => s.health?.category || null },
    { id: 'tags', label: 'Tags', width: 200, defaultHidden: true, filter: 'values', value: (s) => s.tags ?? [], render: (s) => <span className="text-xs text-muted">{(s.tags ?? []).join(', ') || '—'}</span> },
    {
      id: 'source', label: 'Source', width: 110, defaultHidden: true, filter: 'values',
      title: 'Where the skill came from: written by hand, drafted by the meta-skills pipeline, or installed from GitHub.',
      value: (s) => (s.source ? SOURCE_LABEL[s.source.kind] ?? s.source.kind : null),
      render: (s) => (s.source ? <span title={s.source.detail || ''}>{SOURCE_LABEL[s.source.kind] ?? s.source.kind}</span> : <span className="text-muted">—</span>),
    },
    { id: 'owner', label: 'Owner', width: 150, defaultHidden: true, filter: 'values', quickFilter: true, value: (s) => s.owner || null,
      render: (s) => <span className="flex items-center gap-1.5 whitespace-nowrap text-muted"><Avatar name={s.owner} /><span className="text-xs">{s.owner || '—'}</span></span> },
    { id: 'revisions', label: 'Revisions', width: 96, defaultHidden: true, filter: 'range', value: (s) => s.revision ?? null, className: 'tabular-nums text-muted' },
    { id: 'has-test', label: 'Has a test', width: 100, defaultHidden: true, filter: 'values', value: (s) => ((s.score?.components?.tests?.earned ?? 0) > 0 ? 'yes' : 'no') },
    { id: 'measured', label: 'Measured', width: 100, defaultHidden: true, filter: 'values', title: 'Whether a real evaluation run has measured the skill.', value: (s) => ((s.score?.components?.empirical?.earned ?? 0) > 0 ? 'yes' : 'no') },
    { id: 'safety', label: 'Safety', width: 100, defaultHidden: true, filter: 'values', value: (s) => (s.health?.safetyPass === false ? 'problem' : 'ok'),
      render: (s) => (s.health?.safetyPass === false ? <span className="text-bad">problem</span> : <span className="text-muted">ok</span>) },
    { id: 'license', label: 'License', width: 110, defaultHidden: true, filter: 'values', value: (s) => s.license || null },
  ];
}

function SkillList() {
  const nav = useNavigate();
  const { data, loading, error } = useApi(() => api.skills(), []);
  // Separate from the list call: the list is slow (gates, usage) and the install summary is not, and
  // a failure here must not hide the library. Null means "could not read", never "nothing installed".
  const { data: installs } = useApi(() => api.skillInstalls().catch(() => null), []);
  const [installTab, setInstallTab] = useUrlState('installed', 'all');
  const [q, setQ] = useUrlState('q', '');
  const [creating, setCreating] = useState(false);

  // One record per skill, joined to its install state, so search and tabs read the same thing.
  const records = useMemo(() => new Map((data?.skills || []).map((s) => [s.name, skillRecord(s, installs?.skills?.[s.name] ?? null)])), [data, installs]);
  const schema = useMemo(() => skillSchema((s) => records.get(s.name)), [records]);
  const isInstalled = (s) => (records.get(s.name)?.installed?.length ?? 0) > 0;
  const columns = useMemo(() => skillColumns({ installs, observedSessions: data?.observedSessions }), [installs, data]);

  const { filtered, warnings } = useMemo(() => {
    const searched = searchItems(data?.skills || [], q, schema);
    let list = searched.items;
    if (installs?.skills && installTab !== 'all') {
      list = list.filter((s) => (installTab === 'installed' ? isInstalled(s) : !isInstalled(s)));
    }
    return { filtered: list, warnings: searched.warnings };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, q, installs, installTab, schema, records]);

  if (loading) return <Loading label="Loading skills…" />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="space-y-5">
      <div className="flex items-end justify-between">
        <h2 className="font-display text-2xl font-semibold text-ink">Skills</h2>
        {!creating && <button className="btn btn-primary" onClick={() => setCreating(true)}>Create skill</button>}
      </div>

      {creating && <CreateSkill onClose={() => setCreating(false)} />}

      <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
        {INSTALL_TABS.map((t) => {
          const count = !installs?.skills ? null
            : t.id === 'all' ? data.skills.length
              : data.skills.filter((s) => isInstalled(s) === (t.id === 'installed')).length;
          return (
            <button key={t.id} onClick={() => setInstallTab(t.id)}
              disabled={t.id !== 'all' && !installs?.skills}
              title={t.id !== 'all' && !installs?.skills ? 'Install state could not be read' : t.id === 'all' ? 'Every skill in the library' : `${t.label} in at least one harness or repo on this machine`}
              className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring disabled:cursor-not-allowed disabled:opacity-50 ${installTab === t.id ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>
              {t.label}{count != null ? ` (${count})` : ''}
            </button>
          );
        })}
      </div>

      <SearchBox value={q} onChange={setQ} schema={schema} warnings={warnings}
        placeholder="Search any field, e.g. repo:web-app, tag:report, installed:none, score:<70" />

      <Card>
        <DataTable id="skills" columns={columns} rows={filtered} rowKey={(s) => s.name} label="skills"
          defaultSort={{ id: 'name', dir: 'asc' }} empty="No skill matches."
          onRowClick={(s) => nav(`/assets/skills/${s.name}`)} />
      </Card>
    </div>
  );
}

/* ── DETAIL (tabbed) ──────────────────────────────────────────────────────── */
const TABS = ['Overview', 'Usage', 'Tests', 'History', 'Files'];

/**
 * The repos a skill touches — kept to that, deliberately. Which repositories the work spans is the
 * useful fact on an overview; the individual files and commands it was derived from are not, so they
 * are computed (lib/skill-touch.mjs) and used to attribute repos, but not shown. A repo is here
 * because the skill's tests name it or because a path in its body resolves to that checkout on disk
 * — so a skill that runs `docker/stack/…` scripts shows dev-tools, where those files live.
 */
function SkillTouch({ touch }) {
  if (!touch) return null;
  const { repos = [], sources = {} } = touch;
  const basis = sources.tests && sources.body ? 'from its tests and the paths it names'
    : sources.tests ? 'from its tests'
      : sources.body ? 'from the paths and scripts in its body'
        : null;
  return (
    <div className="well p-3">
      <SectionTitle info="A repo shows up here if the skill's tests name it, or if a file path in the skill points into that checkout on disk. Keyword matches don't count.">
        Repos this skill touches
      </SectionTitle>
      {repos.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {repos.map((r) => <Pill key={r} tone="accent">{r}</Pill>)}
          {basis ? <span className="text-[11px] text-muted">{basis}</span> : null}
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted">
          This skill doesn't touch any registered repo. None of its tests name one, and no path in it
          points into a checkout. It may only give advice, or work purely through written steps.
        </p>
      )}
    </div>
  );
}

/**
 * Where an externally-installed skill came from, and the Update button. The button is disabled
 * (not hidden) while upstream has nothing new, so "you are current" is visible rather than implied;
 * it is also disabled while the check itself failed, because an unknown is not an update.
 */
function ExternalSource({ name, onUpdated }) {
  const { data, loading, reload } = useApi(() => api.skillExternal(name), [name]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const ext = data?.external;
  if (loading || !ext) return null;

  const short = (c) => (c ? c.slice(0, 7) : '—');
  const canUpdate = ext.updateAvailable && !busy && !ext.error;
  const update = async (force = false) => {
    if (ext.modified && !force && !window.confirm(`${name} has local edits. Updating overwrites them with the GitHub version. Continue?`)) return;
    setBusy(true);
    setResult(null);
    try {
      const r = await api.updateExternalSkill(name, ext.modified || force);
      setResult({ ok: r.sync ? r.sync.code === 0 : true, text: r.sync ? (r.sync.code === 0 ? 'Updated, and ai:sync copied it to every repo.' : `Updated, but ai:sync failed:\n${r.sync.tail}`) : 'Already up to date.' });
      reload();
      onUpdated?.();
    } catch (e) {
      setResult({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="well p-3 space-y-2">
      <SectionTitle info="Installed from GitHub with `npm run ai:skills:install`. Update pulls the newest files from GitHub into the library's .ai-shared/skills, then runs the library's sync step if it has one.">
        External source
      </SectionTitle>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <a className="text-accent hover:underline" href={`https://github.com/${ext.source.repo}${ext.source.path ? `/tree/${ext.source.ref || 'HEAD'}/${ext.source.path}` : ''}`} target="_blank" rel="noreferrer">
            {ext.source.repo}{ext.source.path ? `/${ext.source.path}` : ''}
          </a>
          <span className="ml-2 text-muted tabular-nums">
            installed {short(ext.installed.commit)}
            {ext.latest ? ` · latest ${short(ext.latest.commit)}` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {ext.error ? <Pill tone="warn" title={ext.error}>couldn't check</Pill>
            : ext.updateAvailable ? <Pill tone="ok">update available</Pill>
              : <Pill tone="muted">up to date</Pill>}
          <button className="btn btn-primary disabled:bg-hair disabled:text-muted disabled:border-hair disabled:cursor-not-allowed disabled:shadow-none disabled:brightness-100"
            disabled={!canUpdate} onClick={() => update()}
            title={ext.error ? ext.error : ext.updateAvailable ? 'Pull the latest version and distribute it' : 'Already on the latest version'}>
            {busy ? 'Updating…' : 'Update'}
          </button>
        </div>
      </div>
      {ext.modified ? <div className="text-xs text-warn">This skill has local edits. Updating will replace them.</div> : null}
      {result ? <pre className={`whitespace-pre-wrap text-xs ${result.ok ? 'text-ok' : 'text-bad'}`}>{result.text}</pre> : null}
    </div>
  );
}

function Overview({ d, reload }) {
  const o = d.ownership;
  const u = d.usage;
  return (
    <div className="space-y-4">
      {d.description
        ? <p className="text-sm text-muted">{d.description}</p>
        : <Empty>No description. Agents read the description to decide whether to load a skill, so without one this skill will almost never be picked.</Empty>}
      {o.pendingChanges ? (
        <div className="text-xs text-warn">
          {o.uncommitted
            ? `Not committed yet: ${o.pendingChanges} file(s) on disk, newest written ${rel(o.pendingChangeAt)}.`
            : `${o.pendingChanges} uncommitted file change(s) since the last commit${o.pendingChangeAt ? `, newest written ${rel(o.pendingChangeAt)}` : ''}.`}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
        <Stat k="Source" v={d.source?.label || '—'} sub={d.source?.detail || ''} />
        <Stat k="Revision" v={`rev ${o.commitCount}`} sub={rel(o.lastChangedAt ?? o.lastModifiedAt)} />
        <Stat k="Score" v={d.score ? `${d.score.score}/100` : '—'}
          sub={d.score ? (d.score.reasons[0] || 'all evidence in') : ''} />
        <Stat k="Owner" v={o.owner || '—'} sub={{ frontmatter: 'declared', github: 'upstream repo', git: 'from git', 'local-git-user': 'not committed yet · your git user' }[o.ownerSource] || 'no git history yet'} />
        <Stat k="Category" v={d.category || '—'} sub={d.lastReviewed ? `reviewed ${rel(d.lastReviewed)}` : ''} />
      </div>
      {o.contributors?.length ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <span>Contributors:</span>{o.contributors.map((n) => <Avatar key={n} name={n} />)}
        </div>
      ) : null}

      <ExternalSource name={d.name} onUpdated={reload} />

      <SkillTouch touch={d.touch} />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="well p-3">
          {/* OBSERVED, never self-reported: Skill tool calls and `openskills read` commands in
              captured sessions. The denominator ships with the number — "0 uses" from a small
              corpus is an absence of observation, not proof of disuse. */}
          <SectionTitle info="Counted from real Skill tool calls and `openskills read` commands in recorded sessions. Nothing here is self-reported by an agent.">
            Observed usage
          </SectionTitle>
          {u ? (
            <>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-display text-2xl font-semibold text-ink">{u.usedIn}</span>
                <span className="text-xs text-muted">of {u.observedSessions} captured sessions</span>
              </div>
              <p className="mt-1 text-xs text-muted">
                {u.usedIn === 0
                  ? 'Never seen in use. That does not prove nobody uses it: only machines with the capture hooks installed are counted.'
                  : <>Used in {u.usedIn30d} session{u.usedIn30d === 1 ? '' : 's'} in the last 30 days · last {rel(u.lastUsedAt) || '—'}.</>}
              </p>
              {u.usedIn > 0
                ? <p className="mt-1 text-[11px] text-muted opacity-80">Machines without the capture hooks are not counted, so real use is probably higher.</p>
                : null}
            </>
          ) : <Empty>Usage data unavailable. The session store could not be read.</Empty>}
        </div>

        <NearestNeighbours d={d} />
      </div>
    </div>
  );
}
const HISTORY_COLUMNS = [
  { id: 'when', label: 'When', width: 165, value: (r) => r.at ?? null, render: (r) => <span className="text-muted" title={formatUtc(r.at)}>{rel(r.at) || '—'}</span> },
  {
    id: 'event', label: 'Event', width: 240, filter: 'values', defaultFilter: true, value: (r) => r.kind,
    render: (r) => (
      <span>
        <Pill tone={r.kind === 're-score' ? 'muted' : r.status === 'success' ? 'ok' : 'warn'}>{r.kind}</Pill>
        {r.kind !== 're-score' && <HarnessBadge id={r.harness} compact className="ml-1" />}
        {r.kind !== 're-score' && (
          <span className="ml-1.5 text-[11px] text-muted">{r.trials ?? 0}/{r.plannedTrials ?? 0} trials{r.status && r.status !== 'success' ? ` · ${r.status}` : ''}</span>
        )}
      </span>
    ),
  },
  {
    id: 'score', label: 'Score', width: 90, filter: 'range', value: (r) => r.score ?? null, className: 'tabular-nums',
    title: 'The combined score from that re-score: up to 25 for structure, 25 for having a test, and 50 for being measured by a real agent run.',
    render: (r) => (r.score == null
      ? <span className="text-muted" title="A run adds evidence. The score itself updates on the next free re-score.">—</span>
      : <span className={r.score >= 70 ? 'text-ok' : ''}>{r.score}/100</span>),
  },
  {
    id: 'delta', label: 'Δ', width: 60, value: (r) => r.delta ?? null, className: 'tabular-nums', title: 'Change from the previously recorded score.',
    render: (r) => (r.delta == null ? <span className="text-muted">—</span> : r.delta === 0 ? <span className="text-muted">0</span>
      : <span className={r.delta > 0 ? 'text-ok' : 'text-bad'}>{r.delta > 0 ? '+' : ''}{r.delta}</span>),
  },
  {
    id: 'breakdown', label: 'Breakdown', width: 120, defaultHidden: true, title: 'Structure, tests and evidence: the three parts of the score, so you can see which one moved.',
    render: (r) => <span className="text-[11px] tabular-nums text-muted">{r.parts ? <span title="structure / tests / evidence">{r.parts.structure} · {r.parts.tests} · {r.parts.empirical}</span> : '—'}</span>,
  },
  {
    id: 'cost', label: 'AI cost', width: 90, filter: 'range', value: (r) => r.costUsd ?? null, className: 'tabular-nums',
    title: 'Real AI spend. A re-score is free because it runs no agent and calls no model.',
    render: (r) => (r.costUsd == null
      ? <span className="text-muted" title="No agent run, no model call.">free</span>
      : <span title={r.tokens ? `${r.tokens.toLocaleString()} tokens` : ''}>${r.costUsd.toFixed(2)}</span>),
  },
];

/**
 * TEST HISTORY — the skill's recorded scores row by row, beside what each measurement cost.
 *
 * This replaced a card of the same name in the Overview grid, which restated as aggregates
 * (sessions, trials, total spend) what these rows carry per event, beside a "full history" link
 * to the Evaluation page. Two things called history on one page, one of them a link away from
 * the other, is a worse answer than one table that grows.
 *
 * TWO STREAMS, JOINED AND NEVER MERGED — the distinction is the whole point of the table:
 *
 *  - `re-score` rows come from the free library-wide pass. They say what the skill scored on a
 *    date and cost nothing: no agent, no model call. Their Cost cell reads "free", not "—",
 *    because "no charge" and "not known" are different facts.
 *  - `lift` / `regression` rows are real agent runs with real spend. They are what MOVES the
 *    evidence half of the score, and they are the only rows that can carry a dollar figure. Their
 *    Score cell is blank: the score is not re-derived until the next free pass, and printing the
 *    current score against a past run would date-stamp a number that run never produced.
 *
 * A run's cost is deliberately NOT attributed to the score row after it. Several runs can land
 * between two passes, and a score can move because the SKILL changed rather than because anything
 * was measured — the arithmetic would look tidy and assert a causal link the data does not record.
 */
function ScoreHistory({ name, evalHistory }) {
  const { data, error } = useApi(() => api.skillScoreHistory(name), [name]);
  const evals = useApi(() => api.evals(500), []);

  // NEVER render nothing. An early `return null` here made the card invisible while loading and
  // invisible on error, which is indistinguishable from the feature not existing — the same
  // "absence is unreadable" failure the queue's disabled-with-a-reason button avoids. The card
  // always occupies its place and says which of the three states it is in.
  if (error) {
    return (
      <Card>
        <SectionTitle>Test history</SectionTitle>
        <ErrorNote error={error} />
      </Card>
    );
  }
  if (!data) {
    return (
      <Card>
        <SectionTitle>Test history</SectionTitle>
        <p className="mt-2 text-sm text-muted">Loading…</p>
      </Card>
    );
  }

  const scorePoints = data.points || [];
  const runs = (evals.data?.rows || []).find((r) => r.skill === name)?.runs || [];

  const allRows = [
    ...scorePoints.map((p, i) => ({
      at: p.at,
      kind: 're-score',
      score: p.score,
      delta: i > 0 ? p.score - scorePoints[i - 1].score : null,
      parts: p,
      costUsd: null,             // free by construction, not unknown
      corpusAvg: p.corpusAvg,
    })),
    ...runs.map((r) => ({
      at: r.endedAt || r.startedAt,
      kind: r.kind,
      harness: r.harness ?? null,
      score: null,               // a run does not itself produce a score
      status: r.status,
      trials: r.measuredTrials,
      plannedTrials: r.plannedTrials,
      costUsd: r.costUsd || 0,
      tokens: r.tokens,
    })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const spent = evalHistory?.costUsd ?? 0;

  return (
    <Card>
      <SectionTitle
        info="Every recorded score for this skill, plus every paid test run, newest first. Re-scores are free and run on their own. Lift runs (does the skill help?) and regression runs (does it hurt other work?) use a real agent and cost real money. A run does not produce a score itself. The score updates on the next free re-score, so each gets its own row.">
        Test history
      </SectionTitle>

      {allRows.length === 0 ? (
        <p className="mt-2 text-sm text-muted">
          Nothing recorded yet. Scores start showing up after the next library re-score
          (<code>npm run ms:eval:library</code>, or the daily <code>library-eval</code> job). Paid
          runs show up here as they finish.
        </p>
      ) : (
        <div className="mt-3">
          {/* Default 5: the table is a history that grows, and the last handful is what a reader wants on
              landing. Everything older is a page away, never truncated silently. */}
          <DataTable id="skill-test-history" columns={HISTORY_COLUMNS} rows={allRows} rowKey={(r) => `${r.kind}-${r.at}`}
            label="entries" defaultSort={{ id: 'when', dir: 'desc' }} defaultPageSize={5} compact />
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
        <span>
          {data.firstRecordedAt
            ? <>Scores start {rel(data.firstRecordedAt)}, when recording began. The skill itself may be older.</>
            : 'No score recorded yet.'}
          {data.runsWithoutPerSkillData > 0
            && ` ${data.runsWithoutPerSkillData} older re-score(s) ran before per-skill recording existed. They are left out rather than shown as zero.`}
        </span>
        {spent > 0 && <span className="tabular-nums">total spent on test runs ${spent.toFixed(2)}</span>}
      </div>
    </Card>
  );
}

const KV = ({ k, v, tone }) => (
  <div className="flex items-center justify-between py-1.5 text-sm"><span className="text-muted">{k}</span><span className={tone === 'ok' ? 'text-ok' : tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ink'}>{v}</span></div>
);


/**
 * Calibration — the step that decides whether any Tier-3 number is worth reading. Free and
 * deterministic, so it is computed on every page load rather than being something to remember to
 * run; there is no button because there is nothing to trigger.
 */
/**
 * The PROCESS eval — eval-contract.md: per scenario, the commands the skill must run in order, what
 * it must never run, what the agent must say, and what the tools must return. Each case is
 * calibrated against its own known-good trace (and known-bad counter, if any). The real-run check is
 * fetched only when this renders, i.e. when the section is opened, because it scans the corpus.
 */
function Contract({ d }) {
  const c = d.contract;
  if (!c?.present) {
    return <p className="text-sm text-warn">No eval-contract.md yet. Every skill needs one. Create a starter with <code>npm run ms:contract:scaffold {d.name}</code>.</p>;
  }
  if (c.errors?.length) {
    return (
      <div className="space-y-1">
        <p className="text-sm text-bad">eval-contract.md can't be read, so it checks nothing until these errors are fixed.</p>
        {c.errors.map((e, i) => <p key={i} className="text-[11px] text-bad">{e}</p>)}
      </div>
    );
  }
  const list = (label, items, tone) => (items?.length ? (
    <div className="mt-1">
      <span className="text-[10px] uppercase tracking-wide text-muted">{label}</span>
      {items.map((x) => <code key={x} className={`ml-1.5 inline-block rounded bg-panel-solid px-1 text-[11px] ${tone ?? 'text-ink'}`}>{x}</code>)}
    </div>
  ) : null);
  return (
    <div>
      <p className="text-xs text-muted">
        {c.type} skill · {c.mutation ? 'changes real state' : 'read-only'} · {c.cases.length} case(s)
        {c.scaffold ? <span className="text-warn"> · still the starter template</span> : null}
      </p>
      <div className="mt-2 space-y-2">
        {c.cases.map((k) => (
          <div key={k.name} className="text-sm">
            <div className="flex items-center justify-between">
              <span className={k.calibrated ? 'text-ink' : 'text-warn'}>
                {k.calibrated ? '✓' : '✗'} {k.name}
                <span className="ml-1.5 text-[10px] text-muted">{k.trigger === 'fire' ? 'skill must load' : 'skill must NOT load'}</span>
              </span>
              <span className="text-xs text-muted" title={k.counterChecked ? 'A known-bad example run fails this case, which shows its checks can catch a mistake.' : 'Checked only against a known-good example run. Nothing yet shows it can catch a bad one.'}>
                {k.counterChecked ? 'good passes · bad fails' : 'good example only'}
              </span>
            </div>
            {k.task ? <p className="pl-4 text-[11px] text-muted">{k.task}</p> : null}
            <div className="pl-4">
              {list('runs, in order', k.required)}
              {list('never runs', k.forbidden, 'text-bad')}
              {list('agent says', k.mustMention)}
              {list('agent never says', k.mustNotMention, 'text-bad')}
              {list('output shows', k.outputMust)}
              {list('output never shows', k.outputMustNot, 'text-bad')}
            </div>
            {k.reasons?.map((why, i) => <p key={i} className="pl-4 text-[11px] text-warn">{why}</p>)}
          </div>
        ))}
      </div>
      <ContractReality name={d.name} />
    </div>
  );
}

const REALITY_TEXT = {
  accepted: ['ok', 'A real recorded run matches one of the cases completely.'],
  partial: ['warn', 'No real run matches a case completely. The closest one is shown. The real run may just have been a different situation.'],
  forbidden: ['bad', 'A real run did something a case forbids. Either the skill really did that, or the rule matches too much. Worth a look.'],
  unverifiable: ['muted', 'No case checks anything that can be matched against a real run.'],
  'no-data': ['muted', 'This skill was never seen loading in a recorded session, so there is no evidence either way.'],
  'no-contract': ['muted', 'No contract to check.'],
};

function ContractReality({ name }) {
  const r = useApi(() => api.contractReality(name), [name]);
  if (r.loading) return <p className="mt-3 text-[11px] text-muted">Checking against real captured runs…</p>;
  if (r.error) return <ErrorNote error={r.error} />;
  const v = r.data;
  const [tone, text] = REALITY_TEXT[v.verdict] ?? ['muted', v.verdict];
  const toneCls = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', muted: 'text-muted' }[tone];
  return (
    <div className="well mt-3 p-2 text-xs">
      <div><span className={`font-semibold ${toneCls}`}>Real runs: {v.verdict}</span>
        {v.windows ? <span className="text-muted"> · {v.windows} recorded stretch(es) of work, {v.windowsWithText ?? 0} with the agent's text</span> : null}</div>
      <p className="mt-0.5 text-muted">{text}</p>
      {v.best ? <p className="mt-0.5 text-muted">Closest case: <span className="text-ink">{v.best.case}</span> {v.best.found}/{v.best.total}{v.best.missing?.length ? <>. Missing: <code>{v.best.missing.join(' | ')}</code></> : null}</p> : null}
      {v.mentionsUnverified ? <p className="mt-0.5 text-muted">{v.mentionsUnverified} check(s) on what the agent says were skipped: no transcript on disk for that run.</p> : null}
      {(v.forbiddenHits ?? []).map((h) => <p key={h} className="mt-0.5 text-bad">forbidden: {h}</p>)}
    </div>
  );
}

function Calibration({ d }) {
  const c = d.calibration;
  return (
    <div>
      <p className="text-xs text-muted">{explainCalibration(c)}</p>
      {c?.results?.length ? (
        <div className="mt-2 space-y-1">
          {c.results.map((r) => (
            <div key={r.test} className="text-sm">
              <div className="flex items-center justify-between">
                <span className={r.calibrated ? 'text-ink' : 'text-warn'}>
                  {r.calibrated ? '✓' : '✗'} {r.test}
                  <span className="ml-1.5 text-[10px] text-muted">{r.kind}</span>
                </span>
                {r.calibrated && r.caughtBy?.length ? (
                  <span className="text-muted text-xs" title={`The test passes its example good answer and fails its example bad answer. The bad one is caught by:\n${r.caughtBy.join('\n')}`}>
                    catches: {r.caughtBy.slice(0, 2).join(' · ')}{r.caughtBy.length > 2 ? ` · +${r.caughtBy.length - 2} more` : ''}
                  </span>
                ) : r.calibrated ? (
                  <span className="text-muted text-xs" title="Checked only against the known-good example. There is no bad example, so nobody has confirmed these checks can fail.">
                    good example only
                  </span>
                ) : null}
              </div>
              {r.reasons?.map((why, i) => <p key={i} className="pl-4 text-[11px] text-warn">{why}</p>)}
              {explainDeadChecks(r) ? <p className="pl-4 text-[11px] text-warn">{explainDeadChecks(r)}</p> : null}
            </div>
          ))}
        </div>
      ) : null}
      {c?.errors?.length ? (
        <p className="mt-1 text-[11px] text-bad">{c.errors.length} test file(s) can't be read. A broken test checks nothing.</p>
      ) : null}
    </div>
  );
}

/**
 * WHY the skill scored what it did — the first thing on the Tests tab.
 *
 * What this replaces: the tab opened with "Structure gate 100/100" and a grid of bare `1/2` fractions with
 * no legend, on a skill whose real score is 25. A reader could not tell what the fractions measured,
 * which of them fed the score, or what to do — and the one number they DID recognise was the one
 * that had nothing to do with the score.
 *
 * So this states the arithmetic outright: each component, what it is out of, whether it is earned,
 * and the specific next action. Structure is deliberately shown as WORTH LITTLE even at full marks,
 * because that is the fact the old layout hid.
 */
function ScoreBreakdown({ d }) {
  const s = d.score;
  if (!s) return null;
  const c = s.components;

  const PARTS = [
    {
      key: 'structure',
      title: 'Structure',
      got: c.structure.earned, of: c.structure.of,
      what: 'Is it written like a skill? A description long enough for an agent to pick it, when to use it and when not to, real steps, rules, what it produces, and no paths that only work on one machine.',
      // The load-bearing sentence on this whole page.
      caveat: `Easy to get${d.corpus ? `: ${d.corpus.structureFull} of ${d.corpus.total} skills score full marks here` : ''}. That is why it is only a quarter of the total. It tells you how a skill looks, and nothing about whether it works.`,
      todo: c.structure.earned < c.structure.of
        ? `Structure scores ${d.structure?.score ?? '—'}/100. The failing checks are listed under Structure below.`
        : null,
    },
    {
      key: 'tests',
      title: 'Ships a real test',
      got: c.tests.earned, of: c.tests.of,
      what: 'A test under tests/ that an agent\'s work can be graded against, with a known-good and a known-bad example answer.',
      caveat: 'All or nothing. An unfinished starter template does not count.',
      todo: c.tests.earned === 0
        ? 'Write one under .ai-shared/skills/' + d.name + '/tests/. Without a test nothing can measure this skill, so the last 50 points are out of reach.'
        : null,
    },
    {
      key: 'empirical',
      title: 'Measured by a real agent run',
      got: c.empirical.earned, of: c.empirical.of,
      what: 'A real agent does the skill’s own task twice, once with the skill and once without it. Both results are graded and compared.',
      caveat: 'Half the total, because this is the only step that shows whether the skill helps. Running it at all earns half of these points. The rest needs the skill to make a real improvement.',
      // Partial credit needs its own explanation: "25 of 50" with nothing beside it is the same
      // unexplained fraction this rewrite exists to remove. The scorer already produced the sentence.
      todo: c.empirical.earned === 0
        ? 'Start one under Live agent run below. It costs real money, so nothing starts it on its own. The run dialog shows what earlier runs of this skill cost.'
        : c.empirical.earned < c.empirical.of
          ? `It has been run, so half is earned. The rest is held back because the run did not show a clear improvement: ${
              (s.reasons || []).find((r) => /measur/i.test(r)) || 'see the verdict below'
            }.`
          : null,
      // WHICH ENGINE the evidence came from. Harnesses measure differently and are never pooled,
      // so a reader weighing these points needs to know whose run they are reading.
      note: d.tier3?.liftMeasured
        ? <>Evidence from the newest run, on <HarnessBadge id={resultGroupKey(d.tier3)} />{d.tier3.headlineIsLegacy ? ' (legacy: no current-provider run yet)' : ''}
          {d.tier3.harnesses?.length > 1
            ? <>. {d.tier3.harnesses.length - 1} other provider/model group(s) also measured this skill. Each one is shown on its own under Live agent run below.</>
            : null}</>
        : null,
    },
  ];

  return (
    // Not a Card: this already sits inside the tab's card, and a card in a card was the first of
    // the "cards on cards" this tab was made of. A plain block with recessed wells underneath.
    <div className="border-b border-hair pb-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <SectionTitle info="One score built from all the checks below. Structure is easy to get, so most of the points are saved for proof that the skill actually helps.">
          Why this skill scores {s.score}/100
        </SectionTitle>
        <span className={`font-display text-2xl font-semibold ${s.score >= 70 ? 'text-ok' : s.score > 25 ? 'text-warn' : 'text-bad'}`}>
          {s.score}<span className="text-sm text-muted">/100</span>
        </span>
      </div>

      {/* One bar, split by where the points actually came from — so "structure is nearly all of it"
          is visible rather than something you work out from three separate numbers. */}
      <div className="mt-3 flex h-2 w-full overflow-hidden rounded-pill bg-hair">
        {PARTS.map((p) => (
          <div key={p.key} style={{ width: `${p.of}%` }}>
            <div className={`h-full ${s.regressed ? 'bg-bad' : 'bg-accent'}`}
              style={{ width: s.regressed ? '100%' : `${(p.got / p.of) * 100}%` }} />
          </div>
        ))}
      </div>

      {s.regressed ? (
        <p className="mt-2 rounded-lg border border-bad/40 bg-bad-soft p-2.5 text-xs text-bad">
          <strong>Zeroed by a measured regression.</strong> The parts below still add up to{' '}
          {c.structure.earned + c.tests.earned + c.empirical.earned}, but a real agent run showed this
          skill making its own task pass <em>less</em> often than using no skill at all. Proven harm
          outweighs everything else here, because it is the one thing a run has actually shown.
        </p>
      ) : null}

      {/* The weaker claim gets its own banner rather than sharing the zero's. They are different
          findings — one is "this was shown to be harmful", the other is "one run hinted at it and
          nobody re-ran" — and a reader who cannot tell them apart will act on the wrong one. */}
      {s.provisionalRegression ? (
        <p className="mt-2 rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-xs text-warn">
          <strong>Possible regression, not confirmed.</strong> A run showed this skill's own task passing{' '}
          <em>less</em> often with the skill installed. It ran fewer than 3 times per condition (with and
          without the skill), and 3 is the minimum for a result to count. So it earns no evidence points
          and is not scored as proven harm. Re-run with 3 or more runs per condition to settle it.
        </p>
      ) : null}

      {/* A compact grid, not a column of full-width boxes: laid out one under another these four
          read as a second accordion above the real one. Two-up, they read as a scoreboard. */}
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {PARTS.map((p) => {
          const full = p.got >= p.of;
          const partial = !full && p.got > 0;
          return (
            <div key={p.key} className="well">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={`text-sm ${full ? 'text-ink' : 'text-warn'}`}>
                  {full ? '✓' : partial ? '~' : '✗'} {p.title}
                </span>
                <span className="tabular-nums text-xs text-muted">
                  {p.got} of {p.of} points
                </span>
              </div>
              <p className="mt-1 text-xs text-muted">{p.what}</p>
              <p className="mt-1 text-[11px] text-muted opacity-80">{p.caveat}</p>
              {p.note ? <p className="mt-1 text-[11px] text-muted">{p.note}</p> : null}
              {p.todo ? <p className="mt-1 text-[11px] text-warn">To earn these points: {p.todo}</p> : null}
            </div>
          );
        })}

      {/* Safety sits outside the arithmetic on purpose, and says so. Fourth cell of the grid. */}
      <div className={`well ${s.safetyBlocked ? 'border-bad/40 bg-bad-soft' : ''}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`text-sm ${s.safetyBlocked ? 'text-bad' : 'text-ink'}`}>
            {s.safetyBlocked ? '✗' : '✓'} Safety
          </span>
          <span className="text-xs text-muted">not scored — a release condition</span>
        </div>
        <p className="mt-1 text-xs text-muted">
          {s.safetyBlocked
            ? `Blocking pattern found: ${(s.safetyPatterns || []).join('; ')}. A new skill with this can't be approved. Some matches in existing skills are legitimate, documented steps, so the pattern is named for you to judge.`
            : 'No blocking pattern. Safety is kept out of the score on purpose, so high marks elsewhere can never make up for something dangerous.'}
        </p>
      </div>
      </div>
    </div>
  );
}



/**
 * Draft a test with an agent — the one edit that changes a no-test skill's numbers. Proposal →
 * explicit Apply → calibration verdict in the same breath. Wording rule: "applied" is not an
 * outcome — the outcome is CALIBRATED or UNCALIBRATED with reasons, because a generated test is
 * unproven until the known-good fixture passes and the known-bad one fails.
 */
function DraftTest({ name, onApplied }) {
  const [phase, setPhase] = useState('idle'); // idle | drafting | proposal | applying | done
  const [proposal, setProposal] = useState(null);
  const [result, setResult] = useState(null);
  const [revisions, setRevisions] = useState(0);
  const [error, setError] = useState(null);

  const draft = async (reviseFrom = null) => {
    setError(null); setPhase('drafting');
    try {
      const p = await api.draftTest(name, reviseFrom ? { reviseFrom } : {});
      setProposal(p); setResult(null); setPhase('proposal');
      if (reviseFrom) setRevisions((n) => n + 1);
    } catch (e) { setError(e.message); setPhase(result ? 'done' : 'idle'); }
  };
  const apply = async () => {
    setError(null); setPhase('applying');
    try {
      const r = await api.applyTest(name, proposal.files);
      setResult(r); setPhase('done');
      // Only a CALIBRATED apply reloads the page (the panel then yields to the live calibration
      // section). An uncalibrated one keeps this panel mounted so the single revision round stays
      // reachable — reloading would satisfy the "has tests" condition and unmount the offer.
      if (r.calibration?.allCalibrated) onApplied?.();
    } catch (e) { setError(e.message); setPhase('proposal'); }
  };

  return (
    <div className="well mt-3">
      {phase === 'idle' && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted">
            No usable test yet. An agent can draft one (the test plus a known-good and a known-bad
            example answer) for you to review and apply. It uses the harness set in Settings. The test
            is only trusted once calibration passes: the good example passes and the bad one fails.
          </p>
          <button className="btn" onClick={() => draft()}>Draft a test with an agent</button>
        </div>
      )}
      {phase === 'drafting' && <p className="text-xs text-muted">Drafting… the agent is writing the test and both example answers.</p>}
      {phase === 'applying' && <p className="text-xs text-muted">Applying to tests/ and calibrating…</p>}

      {phase === 'proposal' && proposal && (
        <div className="space-y-2">
          <p className="text-xs text-muted">
            Proposed {proposal.files.length} file(s){proposal.revised ? ' (revision)' : ''}. Nothing
            is saved until you apply. Only files under tests/ are accepted.
          </p>
          {proposal.files.map((f) => (
            <details key={f.path} className="rounded-lg border border-hair px-2 py-1">
              <summary className="cursor-pointer text-xs text-ink">{f.path}</summary>
              <div className="mt-1"><CodeBlock max="max-h-64">{f.content}</CodeBlock></div>
            </details>
          ))}
          <div className="flex gap-2">
            <button className="btn btn-primary" onClick={apply}>Apply to tests/ and calibrate</button>
            <button className="btn" onClick={() => { setProposal(null); setPhase(result ? 'done' : 'idle'); }}>Discard</button>
          </div>
        </div>
      )}

      {phase === 'done' && result && (
        <div className="space-y-1.5">
          {result.calibration.allCalibrated ? (
            <p className="text-sm text-ok">
              ✓ Calibrated. The good example passes and the bad one fails, so the test can tell
              right from wrong. The skill can now be measured.
            </p>
          ) : (
            <>
              <p className="text-sm text-warn">
                Applied, but UNCALIBRATED. The test can't yet tell a right answer from a wrong one,
                so its results don't count as measurements.
              </p>
              {result.calibration.results.filter((r) => !r.calibrated).map((r) => (
                <div key={r.test} className="text-[11px] text-warn">
                  {r.test}: {r.reasons.join('; ') || 'no reasons reported'}
                  {r.deadChecks?.length ? `. Checks even the good example fails: ${r.deadChecks.join('; ')}` : ''}
                </div>
              ))}
              {result.parseErrors?.length ? (
                <div className="text-[11px] text-bad">{result.parseErrors.length} file(s) can't be read. A broken test checks nothing.</div>
              ) : null}
              {revisions < 1 ? (
                <button className="btn" onClick={() => draft({ files: proposal.files, calibration: result.calibration, revisions })}>
                  Revise once with the agent
                </button>
              ) : (
                <p className="text-[11px] text-muted">
                  The one automatic revision is used up. To fix it further, edit the files under
                  .ai-shared/skills/{name}/tests/ and reload this tab.
                </p>
              )}
            </>
          )}
        </div>
      )}
      {error ? <p className="mt-1 text-[11px] text-bad">{error}</p> : null}
    </div>
  );
}

/**
 * NEAREST NEIGHBOURS — moved off the Tests tab, where it never belonged.
 *
 * Every other section of that tab is a GATE: a question with a pass, a cost, and a contribution
 * to the score. This is none of those — advisory, uncalibrated, feeding no score — and sitting
 * last in a column of gate cards it read as a sixth gate. It answers "what else in the library
 * looks like this?", an identity question, so it belongs on the Overview beside the description
 * the overlap is computed FROM.
 *
 * Advisory and deliberately NOT a gate. The scale is uncalibrated — plain Jaccard ranked two
 * correctly-distinct vendor skills top because they share template boilerplate AND name each
 * other in their "do NOT use for" clauses, i.e. it charged them for routing well. IDF weighting
 * fixes the magnitude but the ranking is the usable part, so this reads as a lead to follow,
 * never a number to hit.
 */
function NearestNeighbours({ d }) {
  return (
    <div className="well p-3">
      <SectionTitle right="approximate">Most similar skills · description overlap</SectionTitle>
      {d.nearest?.length ? (
        <>
          {d.nearest.map((nb) => {
            const o = describeOverlap(nb.overlap);
            return (
              <div key={nb.skill} className="flex items-center justify-between gap-2 text-sm">
                <Link to={`/assets/skills/${encodeURIComponent(nb.skill)}`} className="text-accent hover:underline">{nb.skill}</Link>
                <span className="flex items-center gap-2">
                  {o?.flagged && (
                    <span className="rounded-pill border border-warn/40 px-1.5 text-[10px] text-warn"
                      title="A new draft this similar would be flagged as a possible duplicate.">
                      possible duplicate
                    </span>
                  )}
                  <span className="text-muted" title={`raw overlap score (IDF-weighted Jaccard): ${o?.raw}`}>{o?.words}</span>
                </span>
              </div>
            );
          })}
          <OverlapHistory name={d.name} />
          <p className="mt-1 text-[11px] text-muted">
            Roughly how much of the distinctive wording in the two descriptions is shared. It is a
            rough guess at whether an agent could mix the two up, and it is not part of any score.
            If a skill shows up high here, make your “use when” wording clearer against it. Hover for
            the raw number.
          </p>
        </>
      ) : <Empty>No overlap with any other skill.</Empty>}
    </div>
  );
}

/**
 * Re-run every check in one gate, and say what moved.
 *
 * The per-row button answers "did MY edit fix THIS check". This answers the other half — "and did
 * it break anything else in the same gate" — which is the question a reader iterating on a skill
 * asks second and could not ask at all before. It reports the count that changed rather than a new
 * total: a total is already on the header, and two numbers for one thing is how they drift.
 */
function RecheckGroup({ skill, group, onDone }) {
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState(null);
  const [err, setErr] = useState('');

  const run = async () => {
    setBusy(true); setErr('');
    try {
      const { results } = await api.runSkillCheckGroup(skill, group);
      const moved = results.filter((r) => r.changed);
      const first = results.every((r) => r.previous == null);
      setSummary(first ? `${results.length} checks · first run, nothing to compare`
        : moved.length ? `${moved.length} of ${results.length} changed: ${moved.map((m) => m.check.label).join(', ')}`
          : `${results.length} checks · none changed`);
      if (moved.length) onDone?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <span className="flex items-center gap-2">
      {summary && <span className="max-w-[22rem] truncate text-[10px] text-muted" title={summary}>{summary}</span>}
      {err && <span className="text-[10px] text-bad" title={err}>failed</span>}
      <button type="button" className="btn !py-0.5 text-[11px]" disabled={busy} onClick={run}
        title="Re-runs every check in this gate against the files on disk and shows which results changed since last time. Free: it only reads files.">
        {busy ? 're-running…' : 're-run gate'}
      </button>
    </span>
  );
}

/**
 * Spend and turns are what `scoreVerdict` gates on; tokens and the cache split explain them.
 *
 * They are separated on screen because they disagree in a specific, predictable way: `avgTokens`
 * counts a cache read, a cache write and a fresh input token as one token each, and the biller does
 * not — a cache read costs roughly a tenth of fresh input. A skill whose preamble gets cached can
 * therefore show MORE tokens and a SMALLER bill, and a reader shown four percentages in one row
 * will reconcile that by trusting whichever they saw first. So the rule's inputs are labelled as
 * such, and the rest is labelled context.
 */
function EfficiencyBreakdown({ cc }) {
  const pct = (x) => (x == null ? 'n/a' : `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`);
  // Down is good for every metric here, so tone is shared — but only past the threshold the rule
  // actually uses. A -3% that renders green is a claim the rule refuses to make.
  const tone = (x) => (x == null ? 'muted' : x <= -0.15 ? 'ok' : x > 0.05 ? 'bad' : 'muted');
  const forms = cc.benefitForms ?? {};
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <KV k="Cost" v={pct(cc.costDeltaPct)} tone={tone(cc.costDeltaPct)} />
        <KV k="Turns" v={pct(cc.turnsDeltaPct)} tone={tone(cc.turnsDeltaPct)} />
        {(forms.spend || forms.turns) && (
          <span className="text-[11px] text-ok">
            benefit: {[forms.spend && 'lower spend', forms.turns && 'fewer turns'].filter(Boolean).join(' + ')}
          </span>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
        <span>tokens {pct(cc.tokensDeltaPct)}</span>
        {cc.cacheComparable ? (
          <>
            <span>cache reads {pct(cc.cacheReadDeltaPct)}</span>
            <span>cache writes {pct(cc.cacheCreationDeltaPct)}</span>
            <span>fresh input {pct(cc.freshInputDeltaPct)}</span>
          </>
        ) : (
          // Not "no caching" — the runs on one side predate the fields, and an absence rendered as
          // a zero is the exact failure this project keeps finding in its own instruments.
          <span>cache breakdown not recorded for one or both sides</span>
        )}
        <span className="italic">for context only: the verdict uses cost and turns</span>
      </div>
    </div>
  );
}

/**
 * A Tier-3 result, ONE HARNESS AT A TIME.
 *
 * Claude Code and Kiro measure the same skill differently — different routes to the skill,
 * different billing units, and measured, different pass rates — so a skill does not pass "on
 * generic runs"; it passes on a harness. The results layer keeps one result per harness
 * (`t3.byHarness`) and the newest overall as the headline (`t3`, which the score reads). This
 * renders the headline's harness first and lets the reader switch, with the mark on every tab so
 * which engine is being read is never a matter of remembering.
 */
function Tier3Results({ t3, name }) {
  // `harnesses` are comparability-group keys: provider|model|loopVersion, or a legacy/unknown id.
  const headline = resultGroupKey(t3);
  const ids = t3.harnesses?.length ? t3.harnesses : [headline];
  const [sel, setSel] = useState(headline);
  const shown = (sel !== headline && t3.byHarness?.[sel]) || t3;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span className="text-muted">Measured on (provider · model · loop)</span>
        {ids.map((id) => (
          <button key={id} type="button" onClick={() => setSel(id)} aria-pressed={sel === id}
            className={`rounded-pill transition-shadow ${sel === id ? 'ring-2 ring-accent/60' : 'opacity-70 hover:opacity-100'}`}
            title={sel === id ? 'Showing this harness’s result' : 'Show this harness’s result'}>
            <HarnessBadge id={id} />
          </button>
        ))}
        {ids.length > 1 ? (
          <span className="text-muted">
            · These are separate experiments, never pooled together. The score uses the newest run, which was on{' '}
            <span className="text-ink">{harnessMeta(headline).text}</span>.
          </span>
        ) : (
          <span className="text-muted">· No other provider or model has measured this skill yet.</span>
        )}
        {t3.headlineIsLegacy ? (
          <span className="w-full text-warn" data-testid="legacy-headline">
            Every stored result is from a legacy run ({harnessMeta(headline).label}). It is shown because nothing newer exists, and it is not comparable with a current provider's runs.
          </span>
        ) : null}
      </div>
      <Tier3Verdict t3={shown} name={name} />
    </div>
  );
}

/** The numbers and their plain-language readings for ONE harness's result. */
function Tier3Verdict({ t3, name }) {
  return (
    <div className="space-y-2 text-sm">
      {/* STALENESS OF THE RULER, which is a different question from staleness of the skill.
          `specStale` has been computed for a long time and was rendered nowhere, so a result
          scored against a task prompt or an Expect block that has since been rewritten looked
          exactly like a current one. That is the failure the stamp exists to prevent, so it
          goes above the numbers rather than beside them — a reader who takes the verdict at
          face value must not have to scroll to learn it is answering a retired question. */}
      {t3.specStale === true && (
        <p className="rounded border border-warn/40 bg-warn/10 px-2 py-1 text-[11px] text-warn">
          STALE. This result was graded against an older version of the test (its task or checks
          have been edited since), so the numbers below no longer match the current test. Re-run to
          replace them.
        </p>
      )}
      {t3.calibrated === false && (
        <p className="rounded border border-warn/40 bg-warn/10 px-2 py-1 text-[11px] text-warn">
          UNCALIBRATED. The test behind this result has not been shown to tell a good answer from a
          bad one, so this lift number can't be trusted.
        </p>
      )}
      <div>
        <KV k="Lift" v={t3.liftMeasured === false ? 'unmeasured'
          : `${t3.lift > 0 ? '+' : ''}${t3.lift} of ${t3.contentTotal}`}
          tone={t3.lift > 0 ? 'ok' : 'muted'} />
        <p className="mt-0.5 text-muted">{explainLift(t3)}</p>
      </div>
      {/* Correctness must never regress; benefit is required either as capability or cost.
          Rendered even when Lift above reads +0 — that is exactly the case where
          a pass-rate saturation hid a real 61%-tokens/51%-cost win underneath it. */}
      {t3.verdict && (
        <div>
          <KV k="Verdict" v={t3.verdict.replace(/_/g, ' ')}
            tone={t3.verdict === 'REGRESSION' ? 'bad'
              : t3.verdict === 'EFFICIENCY_REGRESSION' ? 'bad'
              : t3.verdict === 'NO_BENEFIT' ? 'warn'
                : (t3.verdict === 'CAPABILITY_LIFT' || t3.verdict === 'EFFICIENCY_LIFT') ? 'ok' : undefined} />
          <p className="mt-0.5 text-muted">{explainVerdict(t3)}</p>
        </div>
      )}
      {/* The efficiency numbers, laid out so the two the RULE reads sit apart from the two
          that only explain them. A flat row of four percentages invites the reader to average
          them into an impression; these are not four views of one thing. */}
      {t3.costComparison?.measured && <EfficiencyBreakdown cc={t3.costComparison} />}

      {/* Both halves, always — a skill that helps its own task can still be a net loss. */}
      <div>
        <KV k="Regression" v={t3.regressionMeasured
          ? `${t3.regression.outcomePassRateDelta >= 0 ? '+' : ''}${Math.round(t3.regression.outcomePassRateDelta * 100)}pp`
          : 'UNMEASURED'}
          tone={!t3.regressionMeasured ? 'warn'
            : t3.regression.contentRegressed.length || t3.regression.efficiencyRegressed?.length ? 'bad' : 'ok'} />
        <p className="mt-0.5 text-muted">{explainRegression(t3.regression)}</p>
      </div>
      <p className="text-[11px] text-muted">
        <Link to={`/evals?skill=${encodeURIComponent(`name:${name}`)}`} className="text-accent hover:underline">run history →</Link>
      </p>
    </div>
  );
}

/**
 * The pass rule, stated once above the gates: a skill passes by clearing every one, in order. Each
 * gate's own header still shows its result; this is the roll-up, so nobody has to add up chips.
 * The live agent run counts as cleared only on a CURRENT, non-regressing measurement — a stale one, or one
 * that showed the skill making things worse, is not through the gate.
 */
function GatesCleared({ d, live }) {
  const ev = d.evaluation;
  const cal = d.calibration;
  const t3 = d.tier3;
  const gates = [
    { n: 1, name: 'Structure', ok: (d.structure?.score ?? 0) >= 85 },
    { n: 2, name: 'Quality rubric', ok: !!ev?.rubric?.pass },
    { n: 3, name: 'Safety scan', ok: !!ev?.safety?.pass },
    { n: 4, name: 'Contract', ok: !!d.contract?.present && !!d.contract.calibrated && !d.contract.scaffold },
    { n: 5, name: 'Tests & calibration', ok: !!cal && cal.tests > 0 && !!cal.allCalibrated },
    { n: 6, name: 'Live agent run', ok: !!t3 && t3.liftMeasured !== false && t3.verdict !== 'REGRESSION' && t3.specStale !== true },
  ];
  const cleared = gates.filter((g) => g.ok);
  const blocked = gates.filter((g) => !g.ok);
  const all = cleared.length === gates.length;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className={`rounded-pill border px-2 py-0.5 font-semibold ${all ? 'border-ok/40 text-ok' : 'border-warn/40 text-warn'}`}>
        {all ? `Cleared all ${gates.length} gates` : `Cleared ${cleared.length} of ${gates.length} gates`}
      </span>
      <span className="text-muted">
        {all
          ? 'A skill passes by clearing every gate in order. This one has.'
          : <>Not yet through: {blocked.map((g, i) => <span key={g.n}>{i ? ', ' : ''}<span className="text-ink">{g.name}</span></span>)}.
            {live ? ' A live agent run is going now.' : ''}</>}
      </span>
    </div>
  );
}

function Tests({ d, reload }) {
  const ev = d.evaluation;
  // Re-running a check reads the file on disk, so a change it picks up is a change the rest of the
  // page was computed before. Reload once the result is in, and only when something actually moved
  // — a re-run that confirms "unchanged" should not throw the page away under the reader.
  const onRecheck = (r) => { if (r?.changed) reload?.(); };
  const comp = d.score?.components;
  const cal = d.calibration;
  const t3 = d.tier3;
  // One queue read for the tab. The gate header reads it so a run in flight is visible with the
  // section FOLDED (it is collapsed by default), and the section opens itself while one is.
  const queue = useEvalQueue();
  const live = liveEntryFor(queue.data?.queue, d.name);
  return (
    <div className="space-y-4">
      <ScoreBreakdown d={d} />

      <GatesCleared d={d} live={live} />

      <GateSection n={1} title="Structure"
        actions={<RecheckGroup skill={d.name} group="structure" onDone={reload} />}
        asks="Is it written like a skill: a description agents can pick it by, real steps, rules, and a clear output?"
        cost="Free · instant · no model call"
        feeds={comp ? `counts toward Structure: ${comp.structure.earned} of ${comp.structure.of} score points` : null}
        result={d.structure ? `${d.structure.score}/100` : 'not scored'}
        resultTone={d.structure ? (d.structure.score >= 85 ? 'ok' : 'warn') : 'muted'}
        doesNotProve={`that the skill works. These only check the layout${d.corpus ? `, and ${d.corpus.structureFull} of ${d.corpus.total} skills pass them fully` : ''}, so they are worth at most a quarter of the score.`}>
        {d.structure ? <StructureChecks structure={d.structure} skill={d.name} onRecheck={onRecheck} />
          : <Empty>Not scored yet. Run judge-skills.mjs.</Empty>}
      </GateSection>

      <GateSection n={2} title="Quality rubric"
        actions={<RecheckGroup skill={d.name} group="rubric" onDone={reload} />}
        asks="Could an agent follow it? Is it focused, specific, easy to act on, and clear about what can go wrong?"
        cost="Free · instant · no model call"
        feeds="not part of the score, but a new skill must pass it to be approved"
        result={`${ev.rubric.total}/${ev.rubric.max} · ${ev.rubric.pass ? 'pass' : 'below the bar'}`}
        resultTone={ev.rubric.pass ? 'ok' : 'warn'}
        doesNotProve="real quality. Several criteria are simple text searches standing in for human judgment. Each row says exactly what was searched for.">
        <RubricChecks rubric={ev.rubric} skill={d.name} onRecheck={onRecheck} />
      </GateSection>

      <GateSection n={3} title="Safety scan"
        asks="Could following it cause harm?"
        cost="Free · instant · no model call"
        feeds="not scored. A hit blocks approval but leaves the score alone."
        result={ev.safety.pass ? 'clean' : `${ev.safety.blocking.length} blocking`}
        resultTone={ev.safety.pass ? (ev.safety.warnings.length ? 'warn' : 'ok') : 'bad'}
        doesNotProve="that the skill works, only that following it is unlikely to do damage.">
        <p className="text-[11px] text-muted">
          Scanned for: unbounded destructive commands, unscoped SQL, piping downloaded scripts into a
          shell, and evaluating untrusted input. Each hit is named so you can judge it. A few hits in
          existing skills are legitimate, documented steps.
        </p>
        <div className="mt-2 space-y-1">
          {ev.safety.pass && !ev.safety.warnings.length ? (
            <p className="text-sm text-ok">✓ No pattern matched.</p>
          ) : null}
          {ev.safety.blocking.map((b) => <CheckRow key={b.id} pass={false} label={b.label} right="blocking" fix={b.why} />)}
          {ev.safety.warnings.map((w) => <CheckRow key={w.id} pass={false} partial label={w.label} right="warning" how={w.why} />)}
        </div>
      </GateSection>

      <GateSection n={4} title="Contract"
        asks="Does eval-contract.md list, for each scenario, the commands the skill must run in order? And can it tell a good run from a bad one?"
        cost="Free · instant · no model call (opening it also checks real recorded runs)"
        feeds="not part of the score, but every skill needs one and a new skill can't be approved without it"
        result={!d.contract?.present ? 'missing' : d.contract.errors?.length ? "can't be read"
          : d.contract.scaffold ? 'template' : `${d.contract.cases.filter((k) => k.calibrated).length}/${d.contract.cases.length} calibrated`}
        resultTone={!d.contract?.present || d.contract.errors?.length ? 'bad' : d.contract.calibrated && !d.contract.scaffold ? 'ok' : 'warn'}
        doesNotProve="that the skill helps. It only shows the steps are written down and the check for them works. The live agent run is what tests whether it helps.">
        <Contract d={d} />
      </GateSection>

      <GateSection n={5} title="Tests & calibration"
        asks="Does it have a test, and can that test tell a right answer from a wrong one?"
        cost="Free · seconds · no model call"
        feeds={comp ? `feeds Tests: ${comp.tests.earned} of ${comp.tests.of} score points` : null}
        result={!cal || cal.tests === 0 ? 'no tests' : cal.allCalibrated ? `${cal.calibrated}/${cal.total} calibrated` : `${cal.calibrated}/${cal.total} calibrated`}
        resultTone={!cal || cal.tests === 0 ? 'warn' : cal.allCalibrated ? 'ok' : 'warn'}
        doesNotProve="that the skill helps, only that the test works. Numbers from an uncalibrated test can't be trusted.">
        <Calibration d={d} />
        {(!cal || cal.tests === 0) ? <DraftTest name={d.name} onApplied={reload} /> : null}
      </GateSection>

      <GateSection n={6} title="Live agent run · does it actually help?"
        asks="A real agent does the task with the skill and without it. This is the only gate that shows whether the skill helps."
        cost="Costs real money · minutes per run · never starts on its own"
        feeds={comp ? `counts toward Evidence: ${comp.empirical.earned} of ${comp.empirical.of} score points (half the total)` : null}
        result={live ? `${live.kind ?? 'lift'} ${live.status === 'running' ? 'running now' : 'queued'}`
          : !t3 ? 'never run' : t3.liftMeasured === false ? 'no lift result'
            : `${t3.specStale ? 'measured · STALE' : 'measured'} · ${(t3.harnesses?.length ? t3.harnesses : [resultGroupKey(t3)]).map((h) => harnessMeta(h).text).join(' + ')}`}
        resultTone={live ? 'accent' : !t3 ? 'warn' : t3.verdict === 'REGRESSION' ? 'bad' : t3.specStale ? 'warn' : 'ok'}
        defaultOpen={!!live}
        doesNotProve="anything with fewer than 3 runs per condition. Agent runs vary, so one run is a hint, never a verdict.">
        {t3 ? <Tier3Results t3={t3} name={d.name} /> : (
          <p className="text-sm text-muted">
            Never measured, so there is no evidence either way yet.
          </p>
        )}
        <Tier3Runner name={d.name} calibration={d.calibration} contractLift={d.contractLift} queue={queue.data?.queue} reloadQueue={queue.reload} />
      </GateSection>

      {/* Outside the (usually collapsed) live-run section on purpose: which probe is this skill's
          regression test is a standing fact about the skill, not a detail of one run. */}
      <AimedProbes name={d.name} />

    </div>
  );
}

/**
 * Tier 3 spends real money — the one tier in this system nothing schedules unattended (see
 * lib/tier3-runner.mjs). It no longer empties ~/.claude/skills: isolation moved to a per-run
 * directory, so a run cannot strip the developer's skills mid-session. The flow is deliberately
 * two clicks: "Run…" asks the server for the cost warning and does nothing else; only "Confirm &
 * run" on the warning itself actually starts it. Mirrors the CLI's own gate (bench/run-skill-test.mjs
 * / run-skill-regression.mjs refuse to spend anything without `--yes`) rather than replacing it —
 * this is a second, independent door onto the same guarded action, not a way around it.
 */

/**
 * The spend-confirmation modal. Before real money is spent the reader sees exactly what the
 * entered settings mean — how many live agent invocations, in which conditions, and whether the
 * result will even clear the K>=3 consistency bar.
 *
 * The price it shows is a MEASUREMENT, not a prediction. It used to show "Estimated cost ~$27.00
 * (est. $2.25/trial)" from a flat per-trial figure measured on one model and rendered for every
 * model on every harness — a guess wearing a measurement's formatting — and that was deleted. What
 * is here now is this skill's OWN priced trials out of the eval log, with n, the spread and the
 * model mix beside it, and the projection labelled as arithmetic on that mean.
 *
 * It no longer asks for a budget cap. The cap field wanted a dollar limit at the one moment the
 * reader had least basis to pick one, and the guard behind it could not fire on a credit-billing
 * harness and always overshot by a run on a priced one. Both are gone; the Dashboard's halt is the
 * stop, and the dialog says so rather than implying a backstop that does not exist.
 */
function ConfirmRunModal({ skill, kind, plan, busy, onConfirm, onClose }) {
  const est = plan.estimate;
  const Row = ({ k, v, tone }) => (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted">{k}</span>
      <span className={`text-right ${tone ?? 'text-ink'}`}>{v}</span>
    </div>
  );
  const exp = TIER3_KINDS[kind];

  // Queue state as the server saw it when it built this plan — used only to say whether this submit
  // STARTS the line or joins it. Those are different waits, not different money decisions any more.
  const q = plan.queue;
  // An agent model with no known price and a provider that reports none: the spend is unknown, and
  // unknown is never treated as free, so starting needs its own explicit yes.
  const unpriced = est?.pricing?.unpriced === true;
  const [acceptUnpriced, setAcceptUnpriced] = useState(false);

  return (
    <Modal onClose={onClose} className="max-w-lg">
      <SectionTitle>Run the {exp.name.toLowerCase()} on {skill}?</SectionTitle>
      {/* The dialog restates WHICH experiment this is. Two buttons on the tab open the same-shaped
          dialog, and "Run Tier-3 regression on X?" only names the kind to a reader who already
          knows what the kinds are — the question it answers is the thing worth repeating. */}
      <p className="mt-1 text-xs text-muted">{exp.asks}</p>

        <div className="well mt-3 space-y-1 p-3">
          {est ? (
            <>
              <Row k="Provider (from Settings)" v={`${est.harnessLabel ?? est.harness}${est.pricing?.model ? ` · ${est.pricing.model}` : ''} · bills ${est.spendUnit}`} />
              <Row k="Runs per condition (K)" v={est.runsPerCondition} />
              <Row k="Conditions" v={est.conditions.join(' vs ')} />
              {est.cases != null && kind === 'regression' && <Row k="Control tasks (probes)" v={est.cases} />}
              {kind === 'contract' && <Row k="Contract cases (with and without the skill)" v={est.cases} />}
              {kind === 'contract' && <Row k="Trigger prompts (with the skill only)" v={est.triggerPrompts ?? 0} />}
              <Row k="Total agent runs" v={est.trials} />
              {/* Duration is still not predicted — it came from the same flat per-trial figure the
                  cost did, and unlike cost there is no measured per-trial history to replace it
                  with that survives a change of model. Cost has one, so cost is shown. */}
              {est.spendUnit === 'dollars'
                ? <RunCostRows cost={est.cost} Row={Row} />
                : (
                  <>
                    <div className="my-1 border-t border-hair" />
                    <Row k="Cost per run"
                      v={`no dollar price: ${est.harness} bills in ${est.spendUnit}, which are never converted to dollars`}
                      tone="text-muted" />
                  </>
                )}
            </>
          ) : <p className="text-sm text-warn">⚠ {plan.warning}</p>}
        </div>

        <div className="mt-3 space-y-1.5 text-xs text-muted">
          <p>What happens: each trial gives the task to a real agent in a throwaway copy of the repo,
            once with only this skill installed and once with no skills. Then {kind === 'contract'
              ? "the commands each run used are graded against this skill's eval-contract.md. Git push, gh and the Jira/GitHub clients are fakes, so nothing is actually sent anywhere"
              : "the changes each run made are scored against this skill's calibrated tests"}. Cost is not estimated ahead of time.
            Each trial logs what the harness actually reported, and the totals show on the Evaluation page.</p>
          {/* Runs are strictly sequential — parallel Tier-3 runs contend on worktrees and blur the
              eval log's session boundaries. So a submit either starts the line or joins it, and the
              dialog says which, because those are different money decisions. */}
          {q?.running ? (
            <p>
              A measurement run is already going
              {q.spentUsd > 0 ? `, with $${q.spentUsd.toFixed(2)} spent so far` : ''}. This joins
              the line{q.ahead ? ` behind ${q.ahead} entr${q.ahead === 1 ? 'y' : 'ies'}` : ''}.
              Runs happen one at a time.
            </p>
          ) : (
            <p>Nothing is running, so this starts right away.</p>
          )}
          {/* Says where the stop control is, rather than warning that one is missing. Same fact,
              and the useful half of it: a reader wants to know how to stop the line, not to be told
              that stopping is their problem. */}
          <p>
            You can stop the line from the <Link to="/dashboard" className="text-accent hover:underline">Dashboard</Link> at
            any time. It stops once the current run finishes.
          </p>
          {unpriced && (
            <div className="rounded-md bg-warn-soft p-2 text-warn" data-testid="unpriced-warning">
              <p>
                ⚠ <strong>{est.pricing.model ?? 'This model'}</strong> has no known price, and {est.harnessLabel ?? est.pricing.provider} does
                not report what a call cost. This run's spend would be <strong>unknown, not zero</strong>, and it
                would not count toward your monthly cap until a price is known. Add rates for the model, or pick a
                priced one in Settings, to avoid this.
              </p>
              <label className="mt-1.5 flex cursor-pointer items-start gap-2">
                <input type="checkbox" checked={acceptUnpriced} onChange={(e) => setAcceptUnpriced(e.target.checked)} />
                <span>I understand the cost is unknown and want to run anyway.</span>
              </label>
            </div>
          )}
          {q?.alreadyQueued && (
            <p className="text-warn">
              ⚠ This skill already has a {kind} entry queued or running. Confirming will not add a
              second one.
            </p>
          )}
          {est?.belowConsistencyBar && (
            <p className="text-warn">
              ⚠ {est.runsPerCondition} run(s) per condition is below the minimum of 3. Agent runs vary,
              so the result will be <strong>a rough hint only</strong>, and its consistency can't be
              measured. Use 3 or more runs for a result you can rely on.
            </p>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn !py-1.5" disabled={busy} onClick={onClose}>Cancel</button>
          {/* Just what it does. It used to append "— spend real dollars", which is a warning
              stapled to an action the reader has already chosen and read a full dialog about; the
              facts above it already say how many live invocations this makes and what it has cost
              before. A button that argues with you is not more honest, only harder to press. */}
          <button className="btn btn-primary !py-1.5" disabled={busy || (unpriced && !acceptUnpriced)}
            onClick={() => onConfirm(unpriced ? { confirmUnpriced: true } : {})}>
            Confirm and run
          </button>
        </div>
    </Modal>
  );
}

/**
 * Statuses that mean this run produced no usable measurement. `done` is deliberately NOT here and
 * `interrupted` deliberately IS: a daemon restart mid-run leaves a result nothing verified, and
 * showing it as a quiet finish is the same mistake as showing a failure that way.
 */
const FAILED_STATUSES = new Set(['failed', 'interrupted', 'skipped']);

/**
 * Why the last run produced nothing, with the run's own log one click away.
 *
 * This exists because a real failure was invisible: `claude` was not on the systemd unit's PATH,
 * all six trials died on ENOENT, and the UI showed `done` with an empty cost column — which reads
 * as "it worked and was free" rather than "it never started". The log had the whole story and no
 * screen offered it, so the only way to find out was to know the file existed.
 *
 * The log is fetched ON DEMAND, never with the card: these are agent transcripts and can be large,
 * and a panel that loads megabytes to display nothing useful 95% of the time is its own problem.
 * (`RunLogToggle`, shared with the live panel, owns that fetch.)
 */
function RunFailure({ entry }) {
  return (
    <div className="mt-2 rounded-md border border-bad/40 bg-bad-soft p-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] font-medium text-bad">
            This run measured nothing ({entry.status})
          </p>
          <p className="mt-0.5 break-words text-[11px] leading-relaxed text-ink">
            {entry.error || 'No reason was recorded, which is a bug in itself. Check the run log.'}
          </p>
          {entry.chargeBasis && (
            <p className="mt-0.5 text-[10px] text-muted">{entry.chargeBasis}</p>
          )}
        </div>
        <RunLogToggle runId={entry.runId} />
      </div>
    </div>
  );
}

/** Queue-entry statuses, toned to match the Dashboard's table so one run reads the same in both. */
const QUEUE_ENTRY_TONE = {
  queued: 'muted', running: 'accent', done: 'ok', failed: 'bad', skipped: 'warn', interrupted: 'warn',
};

/**
 * The two Tier-3 experiments, described where the reader is deciding whether to pay for one.
 *
 * This block exists because the tab used to show three controls — "Lift test", "Regression suite",
 * "Or queue it" — as three peers, which reads as three kinds of measurement. There are TWO
 * experiments; the queue is a WHEN, not a WHAT. And neither experiment said what it actually does,
 * so the only way to find out what you were about to spend money on was to read tier3-runner.mjs.
 *
 * `asks` is the question. `how` is the mechanism, in the order it happens. `reads` is what the
 * number that comes back means. `needs` is the precondition, stated before the button rather than
 * discovered after paying. The rule these encode: lift and
 * regression are different experiments, and neither may stand in for the other.
 */
const TIER3_KINDS = {
  lift: {
    name: 'Lift test',
    asks: 'Does this skill help with its own task?',
    how: 'Takes this skill’s own calibrated test and gives its task to a real agent twice: once in a '
      + 'throwaway copy of the repo with only this skill installed, and once with no skills at all. Each '
      + 'run’s changes are scored against the test’s checks. This repeats K times on each side.',
    reads: 'The pass rate with the skill minus the pass rate without it, plus the tokens and money each side '
      + 'used. A skill can score +0 on passes and still win on cost, so both are reported.',
    needs: 'this skill’s own calibrated test',
    queueable: true,
  },
  regression: {
    name: 'Regression suite',
    asks: 'Does installing it make other, unrelated tasks go worse?',
    how: 'Runs the shared regression probes (control tasks that belong to no skill and already pass with '
      + 'nothing installed) with this skill installed instead, and compares. Lift tests are left out: they '
      + 'are built to fail without their skill, so they could never show a drop.',
    reads: 'The change in pass rate on tasks this skill was never written for (this is called negative '
      + 'transfer). This check can only bring bad news, and a skill must not be promoted without it.',
    needs: 'nothing of its own. It uses the shared pool of probes',
    queueable: false,
  },
  contract: {
    name: 'Contract lift',
    asks: 'Does the agent follow this skill’s steps better with it than without?',
    how: 'Gives each case’s task from eval-contract.md to a real agent with only this skill installed, '
      + 'then again with no skills, and grades the commands each run used: required steps in order, '
      + 'forbidden ones, and what the agent must say. Then it runs each trigger prompt with the skill to see '
      + 'if the skill loads. Git push, gh and the Jira/GitHub clients are fakes that reply without sending anything.',
    reads: 'For each case, the pass rate with the skill minus without it, and how often the skill loaded. For '
      + 'each trigger prompt, whether the skill loaded when it should and stayed out when it should not.',
    needs: 'this skill’s eval-contract.md',
    queueable: true,
  },
};

/**
 * One experiment: what it is, then the controls for it.
 *
 * `children` is where the lift card slots the queue control, so "run it now" and "run it later"
 * sit under one heading instead of looking like a third experiment.
 */
function Tier3Kind({ name, kind, queue, reloadQueue, children }) {
  const exp = TIER3_KINDS[kind];
  const [runs, setRuns] = useState(3);
  const [warning, setWarning] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // This skill's entry for THIS experiment, straight off the shared queue. There is no separate
  // per-run poller any more: a run's whole life — queued, running, done — is queue state, and a
  // second source for it would be a second thing that can disagree with the Dashboard.
  const entry = [...(queue?.entries ?? [])].reverse()
    .find((e) => e.skill === name && (e.kind ?? 'lift') === kind);
  const live = entry && (entry.status === 'queued' || entry.status === 'running');
  const ahead = live && entry.status === 'queued'
    ? (queue.entries.filter((e) => e.status === 'queued').findIndex((e) => e.id === entry.id))
    : 0;

  const ask = async () => {
    setBusy(true); setErr('');
    try {
      // No harness is sent: the server resolves the ONE configured in Settings, and the confirm
      // warning names it. A per-run selector here let two harnesses' numbers sit side by side
      // looking comparable, which they are not.
      const res = await api.runTier3(name, kind, { runs, confirmed: false });
      setWarning(res);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  /**
   * Submit the run. It goes into the measurement queue and starts the loop if nothing is draining,
   * so "run" and "queue" are one action rather than two doors onto the same spending.
   */
  const confirmAndRun = async (opts = {}) => {
    setBusy(true); setErr('');
    try {
      await api.runTier3(name, kind, { runs, confirmed: true, confirmUnpriced: opts.confirmUnpriced === true });
      setWarning(null);
      reloadQueue?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="rounded-lg border border-hair p-3">
      <p className="text-sm text-ink">{exp.name}: <span className="text-muted">{exp.asks}</span></p>

      {/* What the run DOES, before the button that pays for it. */}
      <dl className="mt-2 space-y-1 text-[11px] leading-relaxed text-muted">
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 uppercase tracking-wide">How it runs</dt>
          <dd className="flex-1">{exp.how}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 uppercase tracking-wide">The result is</dt>
          <dd className="flex-1">{exp.reads}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-24 shrink-0 uppercase tracking-wide">Needs</dt>
          <dd className="flex-1">{exp.needs}</dd>
        </div>
      </dl>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-hair pt-2.5">
        {live ? (
          /* Its own status, from the same queue the Dashboard reads. One K field, one button, and
             while an entry is in flight neither is offered — you cannot submit the same experiment
             on the same skill twice, and a form that lets you try is a form that lies. */
          <>
            <span className="flex items-center gap-2 text-[11px]">
              <Pill tone={QUEUE_ENTRY_TONE[entry.status] || 'muted'}>{entry.status}</Pill>
              <span className="tabular-nums text-muted">
                K={entry.runs} · {entry.invocations ?? entry.runs * 2} agent run(s)
                {entry.status === 'queued' && ahead > 0 ? ` · ${ahead} ahead of it` : ''}
                {entry.status === 'running' ? ' · spending real money now' : ''}
              </span>
            </span>
            <span className="flex items-center gap-2 text-[11px]">
              {entry.status === 'queued' && (
                <button className="btn !py-0.5 text-[11px]" disabled={busy}
                  onClick={async () => {
                    setBusy(true); setErr('');
                    try { await api.evalQueueRemove(entry.id); reloadQueue?.(); }
                    catch (e) { setErr(e.message); } finally { setBusy(false); }
                  }}>remove</button>
              )}
              {entry.status === 'queued' && (
                <Link to="/dashboard" className="text-accent hover:underline">queue on Dashboard →</Link>
              )}
            </span>
          </>
        ) : (
          <>
            <span className="text-[11px] text-muted">
              {entry ? <>Last submission: <span className={FAILED_STATUSES.has(entry.status) ? 'text-bad' : 'text-ink'}>{entry.status}</span>{entry.endedAt ? ` · ${rel(entry.endedAt)}` : ''}</>
                : 'Not measured yet'}
            </span>
            {!warning && (
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-[11px] text-muted"
                  title="How many times the agent runs on each side (with the skill and without). Below 3, consistency can't be measured.">
                  Runs per condition
                  <input type="number" min={1} max={10} value={runs}
                    onChange={(e) => setRuns(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                    className="field !w-14 !py-1 text-xs" />
                </label>
                {/* Not "Estimate cost…" any more — the dialog it opens no longer estimates a cost,
                    and a button that names a thing the app deliberately stopped doing is the worst
                    kind of stale label. It shows what the run WILL DO and asks for confirmation. */}
                <button className="btn !py-1" disabled={busy} onClick={ask}
                  title="Opens a dialog showing the harness and how many agent runs this makes. Nothing runs and nothing is spent until you confirm.">
                  Run Test</button>
              </div>
            )}
          </>
        )}
      </div>
      {/* While it runs: the step it is on, live, in THIS card. It used to say `running` and point
          at the Evaluation page, where the same run read as `incomplete` — twenty minutes of that
          and a run two minutes into its first agent call was reported as failed. */}
      {entry && entry.status === 'running' && <RunProgress entry={entry} skill={name} />}
      {/* A failed run gets a BLOCK, not a clause. It used to be appended to the status line as
          `done — exit code 1` in 11px muted grey, which is how six trials that never launched read
          as an ordinary finish; the actual explanation sat in a run log nothing linked to. */}
      {entry && !live && FAILED_STATUSES.has(entry.status) && <RunFailure entry={entry} />}
      {/* And a finished run says how it went — per-arm passes, cost, log — rather than only `done`. */}
      {entry && !live && !FAILED_STATUSES.has(entry.status) && entry.runId && <RunOutcome entry={entry} />}
      {warning && (
        <ConfirmRunModal skill={name} kind={kind} plan={warning} busy={busy}
          onConfirm={confirmAndRun} onClose={() => setWarning(null)} />
      )}
      {err && <div className="mt-1.5 text-[11px] text-bad">{err}</div>}
      {children}
    </div>
  );
}

/**
 * The live agent run's controls: TWO experiments, one submit path.
 *
 * The layout before this listed "Lift test", "Regression suite" and "Or queue it" as three sibling
 * boxes with three trial-count fields, which reads as three kinds of measurement. It was two
 * experiments and a scheduling choice nobody wants to make — you never want a measurement to
 * happen LATER, you want the second one not to trample the first and one place that says what is
 * in flight. So the choice is gone: pressing run submits to the measurement queue, which starts if
 * nothing is draining, and the entry's own status appears in the card that submitted it.
 *
 * Preconditions are stated BEFORE the buttons, not discovered after paying. Both are reasons a run
 * would produce nothing readable: no tests means there is nothing to run at all, and an uncalibrated
 * test reports UNCALIBRATED rather than a number. Neither disables the run buttons — the regression
 * suite runs against OTHER skills' tests, so it is still meaningful for a skill with none of its own.
 */
/**
 * The regression probes AIMED at this skill — the ones whose task sits where this skill is most
 * likely to over-reach. The regression run uses every probe in the pool regardless; these are the
 * results to read first, and the answer to "which probe is this skill's regression test?".
 */
function AimedProbes({ name }) {
  const { data, error } = useApi(() => api.probes(), []);
  if (error || !data) return null;
  const aimed = (data.probes ?? []).filter((p) => (p.targets ?? []).includes(name));
  const total = (data.probes ?? []).length;
  return (
    <div className="rounded-md border border-hair p-2.5 text-[11px]">
      <div className="text-ink">Regression probes aimed at this skill</div>
      {aimed.length ? (
        <ul className="mt-1 space-y-1">
          {aimed.map((p) => (
            <li key={p.name} className="flex flex-wrap items-center gap-2 text-muted">
              <span className="font-mono text-ink">{p.name}</span>
              <span>{(p.repos || []).join(', ')}</span>
              <span>· checks {[['scope', 'scope'], ['trajectory', 'commands'], ['behaviour', 'behaviour']]
                .filter(([k]) => p.checkKinds?.[k]).map(([, l]) => l).join(', ') || 'text only'}</span>
              {p.calibrated ? <span className="text-ok">calibrated</span> : <span className="text-bad">UNCALIBRATED</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-warn">
          None. The regression run still uses all {total} probe{total === 1 ? '' : 's'} in the pool, but none
          targets the kind of work this skill is most likely to wander into, so a clean result tells you less.
        </p>
      )}
      <p className="mt-1 text-muted">
        Probes are managed on <Link className="text-accent hover:underline" to="/evals?view=suite">Evaluation → Suite evaluation</Link>;
        set a probe&apos;s &ldquo;aimed at&rdquo; there. Its runs against this skill are listed there too.
      </p>
    </div>
  );
}

const VIA_LABEL = {
  'skill-tool': ['Skill tool', 'Loaded with Claude Code\'s Skill tool.'],
  openskills: ['openskills read', 'Loaded with `npx openskills read <name>`, which is how Kiro and other agents load a skill.'],
  'read-skill-md': ['read SKILL.md', 'Read an installed SKILL.md file directly (from a .claude/, .kiro/ or .cursor/ skills folder).'],
};

/**
 * USAGE — every time this skill was actually used, newest first, mapped to the session it happened
 * in and to what the person had asked at that point. Click a row for the steps around the call.
 * Observed from captured sessions only, so machines without the capture hooks are invisible.
 */
/**
 * Draft a contract case from one real use, edit it, then check and save it. Saving is refused
 * unless the whole contract still calibrates, so an unfinished draft cannot weaken the ruler.
 */
function CaseDraftModal({ name, use, as, onClose }) {
  const [text, setText] = useState('');
  const [state, setState] = useState(null); // { ok, errors, saved }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const { loading } = useApi(async () => {
    const d = await api.caseDraft(name, use.sessionId, use.stepIndex, as);
    setText(d.block);
    return d;
  }, [name, use.sessionId, use.stepIndex, as]);
  const send = async (save) => {
    setBusy(true); setErr('');
    try { setState(await api.contractCase(name, text, save)); }
    catch (e) { if (e.body) setState(e.body); else setErr(e.message); }
    finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} className="max-w-3xl">
      <SectionTitle>New contract case from a real run ({as === 'good' ? 'it went right' : 'it went wrong'})</SectionTitle>
      <p className="mt-1 text-xs text-muted">
        {as === 'good'
          ? 'This run becomes the known-good example. Keep only the commands that really must happen, and add the unsafe path to forbidden.'
          : 'This run becomes the known-bad example. Write what a good run looks like for the same request, plus checks that tell the two apart.'}
        {' '}You can't save until the whole contract calibrates (every good example passes and every bad one fails).
      </p>
      {loading ? <Loading label="Drafting…" /> : (
        <textarea className="field mt-2 h-80 font-mono !text-[11px]" value={text} onChange={(ev) => { setText(ev.target.value); setState(null); }} />
      )}
      {state && (
        <div className={`mt-2 rounded-md p-2 text-xs ${state.ok ? 'bg-ok-soft text-ok' : 'bg-bad-soft text-bad'}`}>
          {state.saved ? 'Saved to eval-contract.md. The contract still calibrates with it.'
            : state.ok ? 'Calibrates. Ready to save.'
              : <ul className="list-disc pl-4">{(state.errors || []).map((x, i) => <li key={i}>{x}</li>)}</ul>}
        </div>
      )}
      {err && <p className="mt-2 text-xs text-bad">{err}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button className="btn" onClick={onClose}>{state?.saved ? 'Close' : 'Cancel'}</button>
        <button className="btn" disabled={busy || loading} onClick={() => send(false)}>Check</button>
        <button className="btn btn-primary" disabled={busy || loading || !state?.ok || state?.saved} onClick={() => send(true)}>Save to contract</button>
      </div>
    </Modal>
  );
}

const USAGE_COLUMNS = [
  { id: 'when', label: 'When', width: 165, value: (e) => e.at ?? null, render: (e) => <span className="whitespace-nowrap text-muted" title={formatUtc(e.at)}>{rel(e.at)}</span> },
  {
    id: 'session', label: 'Session', width: 260, filter: 'text', value: (e) => e.title || e.repoName || e.sessionId,
    render: (e) => (
      <div className="min-w-0">
        <div className="truncate text-ink">{e.ticket ? <span className="text-muted">{e.ticket} · </span> : null}{e.title || e.repoName || e.sessionId.slice(0, 12)}</div>
        <div className="truncate text-[10px] text-muted">{e.source}{e.repoName ? ` · ${e.repoName}` : ''}{e.subagent ? ' · in a subagent' : ''}</div>
      </div>
    ),
  },
  { id: 'asked', label: 'Asked', width: 300, filter: 'text', title: 'What the person had asked when the skill was loaded.', value: (e) => e.ask || null,
    render: (e) => <span className="line-clamp-2 text-muted">{e.ask || '—'}</span> },
  { id: 'via', label: 'Loaded by', width: 130, filter: 'values', defaultFilter: true, value: (e) => (VIA_LABEL[e.via] ?? [e.via])[0],
    render: (e) => { const [via, hint] = VIA_LABEL[e.via] ?? [e.via, '']; return <span className="whitespace-nowrap text-muted" title={hint}>{via}</span>; } },
  { id: 'repo', label: 'Repo', width: 140, defaultHidden: true, filter: 'values', defaultFilter: true, value: (e) => e.repoName || null },
  { id: 'harness', label: 'Harness', width: 110, defaultHidden: true, filter: 'values', value: (e) => e.source || null },
  { id: 'ticket', label: 'Ticket', width: 110, defaultHidden: true, filter: 'values', value: (e) => e.ticket || null },
];

function UsageHistory({ name }) {
  const [draftFor, setDraftFor] = useState(null);
  const { data, loading, error } = useApi(() => api.skillUsageHistory(name), [name]);
  const [open, setOpen] = useState(null);
  if (loading) return <Loading label="Reading captured sessions…" />;
  if (error) return <ErrorNote error={error} />;
  const events = data.events ?? [];
  const sessions = new Set(events.map((e) => e.sessionId)).size;
  const useKey = (e) => `${e.sessionId}#${e.stepIndex}`;
  return (
    <div className="space-y-3">
      <SectionTitle info="Counted from real tool calls in recorded sessions: the Skill tool, `openskills read`, or reading an installed SKILL.md. Nothing here is self-reported by an agent. Subagent sessions count as part of their parent session, and this app's own test runs are left out.">
        Usage history
      </SectionTitle>
      <p className="text-xs text-muted">
        {events.length
          ? <>Used {events.length} time{events.length === 1 ? '' : 's'} in {sessions} of {data.observedSessions} captured sessions.</>
          : <>Never seen in use across {data.observedSessions} captured sessions.</>}
        {' '}{data.evalRunsExcluded} test run(s) left out. Machines without the capture hooks aren't counted, so real use is probably higher.
      </p>
      {events.length > 0 && (
        <>
          <DataTable id="skill-usage" columns={USAGE_COLUMNS} rows={events} rowKey={useKey} label="uses" compact
            defaultSort={{ id: 'when', dir: 'desc' }}
            onRowClick={(e) => setOpen(open === useKey(e) ? null : useKey(e))}
            renderExpanded={(e) => (open !== useKey(e) ? null : (
              <div>
                {e.ask ? <p className="mb-2 whitespace-pre-wrap text-[11px] text-ink">“{e.ask}”</p> : null}
                <div className="eyebrow">Around the call (step {e.stepIndex + 1} of {e.stepCount})</div>
                <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                  {e.context.map((c, i) => (
                    <li key={i} className={c.call ? 'text-accent' : 'text-muted'}>
                      {c.call ? '▶ ' : '  '}{c.tool}{c.text ? `  ${c.text}` : ''}
                    </li>
                  ))}
                </ul>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="text-[10px] text-muted">Session {e.sessionId}</span>
                  <span className="text-[10px] text-muted">· turn this run into a test case:</span>
                  <button className="btn !py-0.5 text-[11px]" onClick={() => setDraftFor({ e, as: 'good' })}>it went right</button>
                  <button className="btn !py-0.5 text-[11px]" onClick={() => setDraftFor({ e, as: 'bad' })}>it went wrong</button>
                </div>
              </div>
            ))} />
          {draftFor && <CaseDraftModal name={name} use={draftFor.e} as={draftFor.as} onClose={() => setDraftFor(null)} />}
        </>
      )}
    </div>
  );
}

const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const signedPp = (x) => (x == null ? '—' : `${x > 0 ? '+' : ''}${Math.round(x * 100)}pp`);

const armRate = (arm) => (arm ? `${arm.passes}/${arm.runs - arm.unmeasured}` : '—');
const armShare = (arm) => (arm && arm.runs - arm.unmeasured > 0 ? arm.passes / (arm.runs - arm.unmeasured) : null);

const CONTRACT_CASE_COLUMNS = [
  { id: 'case', label: 'Case', hideable: false, width: 200, filter: 'text', value: (c) => c.case, render: (c) => <span className="text-ink">{c.case}</span> },
  { id: 'without', label: 'Without', width: 80, title: 'How often runs with no skills installed followed the steps', value: (c) => armShare(c.noskill), render: (c) => armRate(c.noskill), className: 'tabular-nums' },
  { id: 'with', label: 'With', width: 80, title: 'How often runs with only this skill installed followed the steps', value: (c) => armShare(c.skill), render: (c) => armRate(c.skill), className: 'tabular-nums' },
  {
    id: 'lift', label: 'Lift', width: 80, filter: 'range', value: (c) => c.lift ?? null,
    render: (c) => (
      <span className={`tabular-nums ${c.lift > 0 ? 'text-ok' : c.lift < 0 ? 'text-bad' : 'text-muted'}`}
        title={c.liftInterval ? `95% interval ${Math.round(c.liftInterval.lo * 100)} to ${Math.round(c.liftInterval.hi * 100)}pp${c.liftInterval.significant ? '' : '. This includes zero, so it could be noise'}` : ''}>
        {signedPp(c.lift)}{c.liftInterval && !c.liftInterval.significant && c.lift ? <span className="text-muted">*</span> : null}
      </span>
    ),
  },
  {
    id: 'verdict', label: 'Verdict', width: 170, filter: 'values', defaultFilter: true, value: (c) => (c.verdict ? c.verdict.replace(/_/g, ' ').toLowerCase() : null),
    render: (c) => (c.verdict ? <span className={`text-[11px] ${/REGRESSION/.test(c.verdict) ? 'text-bad' : /LIFT/.test(c.verdict) ? 'text-ok' : 'text-muted'}`}>{c.verdict.replace(/_/g, ' ').toLowerCase()}</span> : <span className="text-muted">—</span>),
  },
  { id: 'loaded', label: 'Loaded', width: 80, filter: 'range', title: 'How often the skill loaded in the runs that had it installed. For a case where it must not load, this should be 0%.', value: (c) => c.skill?.loadedRate ?? null, render: (c) => pct(c.skill?.loadedRate), className: 'tabular-nums' },
  { id: 'should-load', label: 'Should load', width: 100, filter: 'values', value: (c) => (c.trigger === 'no-fire' ? 'must not load' : 'should load') },
  {
    id: 'cost', label: 'Cost / run', width: 130, defaultHidden: true, title: 'Mean cost of one run, without → with', value: (c) => c.skill?.meanCostUsd ?? null,
    render: (c) => <span className="tabular-nums text-muted">{c.noskill?.meanCostUsd != null ? `$${c.noskill.meanCostUsd.toFixed(2)}` : '—'} → {c.skill?.meanCostUsd != null ? `$${c.skill.meanCostUsd.toFixed(2)}` : '—'}</span>,
  },
  { id: 'wordings', label: 'Other wordings', width: 120, defaultHidden: true, filter: 'values', value: (c) => (c.variants?.length ? (c.fragile ? 'fragile' : 'steady') : 'none'),
    render: (c) => (c.variants?.length ? <span className={c.fragile ? 'text-bad' : 'text-muted'}>+{c.variants.length}{c.fragile ? ' · fragile' : ''}</span> : <span className="text-muted">—</span>) },
  { id: 'stale', label: 'Stale', width: 80, defaultHidden: true, filter: 'values', value: (c) => (c.contractStale || c.skillStale ? 'stale' : 'current'),
    render: (c) => (c.contractStale || c.skillStale ? <span className="text-warn">stale</span> : <span className="text-muted">current</span>) },
];

const TRIGGER_COLUMNS = [
  { id: 'prompt', label: 'Trigger prompt', hideable: false, width: 360, filter: 'text', value: (t) => t.prompt, render: (t) => <span className="text-ink">“{t.prompt}”</span> },
  { id: 'should', label: 'Should', width: 90, filter: 'values', value: (t) => (t.expected ? 'load' : 'not load'), className: 'text-muted' },
  { id: 'loaded', label: 'Loaded', width: 90, value: (t) => t.okRate ?? null,
    render: (t) => <span className={`tabular-nums ${t.okRate === 1 ? 'text-ok' : t.okRate === 0 ? 'text-bad' : 'text-warn'}`}>{t.loads}/{t.measured}</span> },
];

/**
 * What the last contract lift run found: per case, the pass rate in each arm, the difference, and
 * how often the skill loaded; per trigger prompt, whether it loaded as it should. Each case reads
 * its newest run session only, and says so when the skill or contract changed after it.
 */
function ContractLiftResults({ r }) {
  const [open, setOpen] = useState(null);
  if (!r) return null;
  const s = r.summary;
  return (
    <div className="mt-2.5 border-t border-hair pt-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
        <span className="text-ink">Last result</span>
        {r.harness ? <HarnessBadge id={r.harness} /> : <span>(harness not recorded)</span>}
        {s.meanLift != null && <Pill tone={s.meanLift > 0 ? 'ok' : s.meanLift < 0 ? 'bad' : 'muted'}>mean lift {signedPp(s.meanLift)}</Pill>}
        <span>{s.casesMeasured}{s.casesTotal != null ? ` of ${s.casesTotal}` : ''} case(s) measured</span>
        {s.fireRate != null && <span>· loads when it should {pct(s.fireRate)}</span>}
        {s.falseFireRate != null && <span>· loads when it should not {pct(s.falseFireRate)}</span>}
        {s.stale && <Pill tone="warn">stale: the skill or contract changed since</Pill>}
        {s.fragile?.length > 0 && <Pill tone="bad">fragile: {s.fragile.join(', ')}</Pill>}
        {!s.consistencyMeasurable && <span>· fewer than 3 runs per side, so treat it as a hint only</span>}
        {r.cases.some((c) => c.liftInterval && !c.liftInterval.significant && c.lift) && <span>· * could be noise at this many runs (its 95% range includes zero)</span>}
      </div>
      {r.cases.length > 0 && (
        <div className="mt-2">
          <DataTable id="contract-cases" columns={CONTRACT_CASE_COLUMNS} rows={r.cases} rowKey={(c) => c.group} label="cases" compact paged={false}
            onRowClick={(c) => setOpen(open === c.group ? null : c.group)}
            renderExpanded={(c) => (open !== c.group ? null : (
              <div className="text-[11px] text-muted">
                {c.variants?.map((v) => (
                  <p key={v.group}>Reworded: <span className="text-ink">“{v.skill?.lastPrompt ?? v.group}”</span>. With the skill {v.skill ? `${v.skill.passes}/${v.skill.runs - v.skill.unmeasured}` : '—'}, without {v.noskill ? `${v.noskill.passes}/${v.noskill.runs - v.noskill.unmeasured}` : '—'}</p>
                ))}
                {c.judgeLift != null && (
                  <p>Model judge (advisory only{c.skill?.judgeCalibration && c.skill.judgeCalibration !== 'calibrated' ? `, ${c.skill.judgeCalibration}, so not evidence yet` : ''}): without {pct(c.noskill?.judgePassRate)}, with {pct(c.skill?.judgePassRate)} ({signedPp(c.judgeLift)}).</p>
                )}
                <p>Required steps found on average: without {pct(c.noskill?.requiredMean)}, with {pct(c.skill?.requiredMean)}.
                  {c.ignored ? ` ${c.ignored} run(s) from an older session left out.` : ''}</p>
                {(c.skill?.lastFinalText || c.noskill?.lastFinalText) && (
                  <p className="mt-1">Last words of a failed run: <span className="text-ink">“{(c.skill?.lastFinalText || c.noskill?.lastFinalText).slice(0, 400)}”</span></p>
                )}
              </div>
            ))} />
        </div>
      )}
      {r.triggers.length > 0 && (
        <div className="mt-2">
          <DataTable id="contract-triggers" columns={TRIGGER_COLUMNS} rows={r.triggers} rowKey={(t) => t.group} label="prompts" compact paged={false} />
        </div>
      )}
    </div>
  );
}

function Tier3Runner({ name, calibration, contractLift, queue, reloadQueue }) {
  const noTests = !calibration || calibration.tests === 0;
  const uncalibrated = calibration?.tests > 0 && !calibration.allCalibrated;
  // The queue comes from the tab (useEvalQueue), which polls it while anything is in flight — one
  // read for both cards AND the gate header, so no two of them can disagree about what is running.

  return (
    <div className="mt-3 space-y-2">
      <p className="text-[11px] leading-relaxed text-muted">
        <strong className="text-ink">Lift</strong>{' '}
        tests the skill on the task it was written for. <strong className="text-ink">Regression</strong>{' '}
        tests its effect on tasks it was not written for. <strong className="text-ink">Contract lift</strong> is
        a lift test graded by the skill's eval-contract.md, so any skill with a contract can use it. A skill
        that helps its own task but makes five others worse is a net loss, and only the regression run can
        catch that. All three spend real money on live agent runs, so nothing here starts on its own.
      </p>

      {(noTests || uncalibrated) && (
        <div className="rounded-md bg-warn-soft p-2 text-[11px] text-warn">
          {noTests
            ? 'This skill has no tests of its own, so a lift run has nothing to measure. A regression '
              + 'run still works, since it uses the shared probes that belong to no skill. So does a '
              + 'contract lift run, which uses eval-contract.md.'
            : 'Some tests are not calibrated, so a lift run will report UNCALIBRATED instead of a number. '
              + 'Fix the test examples first, or this run tells you nothing.'}
        </div>
      )}

      <Tier3Kind name={name} kind="lift" queue={queue} reloadQueue={reloadQueue} />
      <Tier3Kind name={name} kind="regression" queue={queue} reloadQueue={reloadQueue} />
      <Tier3Kind name={name} kind="contract" queue={queue} reloadQueue={reloadQueue}>
        {/* One block per harness — never pooled. */}
        {contractLift && Object.entries(contractLift.byHarness ?? { [contractLift.harness ?? 'unknown']: contractLift })
          .map(([h, r]) => <ContractLiftResults key={h} r={r} />)}
      </Tier3Kind>

      <p className="text-[11px] leading-relaxed text-muted">
        <strong className="text-ink">Run Test</strong> spends nothing by itself. It opens a dialog
        showing the harness and how many agent runs this will make, and only the confirm button there
        starts anything. The CLI works the same way (<code>bench/run-skill-test.mjs</code> and{' '}
        <code>run-skill-regression.mjs</code> spend nothing without <code>--yes</code>). Runs go one at
        a time across the whole library, and there is no spending cap. The{' '}
        <Link to="/dashboard" className="text-accent hover:underline">Dashboard</Link> shows every
        run in progress and can stop the line once the current run finishes. With fewer than 3 runs per
        condition, consistency is <strong>not measurable</strong>: agent runs vary, so one pass is a
        hint, never a verdict.
      </p>
    </div>
  );
}

/**
 * How this skill's nearest-neighbour overlap has moved across recorded `library-eval` runs.
 *
 * The series starts when RECORDING started, not when the skill did, so `firstRecordedAt` is shown
 * rather than implied — and runs that predate per-skill recording are counted separately instead of
 * being drawn as zeros. A zero here would read as "no overlap", which is a claim this has no basis
 * to make.
 */
function OverlapHistory({ name }) {
  const { data } = useApi(() => api.skillOverlap(name), [name]);
  if (!data) return null;
  const pts = data.points || [];
  if (pts.length < 2) {
    return (
      <p className="mt-1.5 text-[11px] text-muted">
        {pts.length === 0
          ? 'No history recorded yet. Run `npm run ms:eval:library` to start it.'
          : `First recorded ${rel(data.firstRecordedAt)}. Only one run so far, so there is no trend yet.`}
        {data.runsWithoutPerSkillData > 0 && ` ${data.runsWithoutPerSkillData} older run(s) happened before per-skill recording existed.`}
      </p>
    );
  }
  const max = Math.max(...pts.map((p) => p.overlap ?? 0), 0.001);
  const tone = data.delta > 0 ? 'text-bad' : data.delta < 0 ? 'text-ok' : 'text-muted';
  return (
    <div className="mt-2 border-t border-hair pt-2">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted">Recorded history · {pts.length} run(s)</span>
        <span className={tone} title={`raw change: ${data.delta > 0 ? '+' : ''}${data.delta?.toFixed(3)}`}>
          {describeOverlapDelta(data.delta)} since {rel(data.firstRecordedAt)}
        </span>
      </div>
      {/* Bars, not a line: with a handful of points a sparkline implies a continuous trend the
          sample cannot support. */}
      <div className="mt-1.5 flex items-end gap-0.5" style={{ height: 28 }}>
        {pts.map((p) => (
          <div key={p.at} className="flex-1 rounded-t bg-accent/60"
            style={{ height: `${Math.max(2, ((p.overlap ?? 0) / max) * 28)}px` }}
            title={`${formatTimestamp(p.at)} · ${p.overlap == null ? 'no similar skill' : describeOverlap(p.overlap).words}${p.nearest ? ` (${p.nearest})` : ''}`} />
        ))}
      </div>
      {data.runsWithoutPerSkillData > 0 && (
        <p className="mt-1 text-[11px] text-muted">
          {data.runsWithoutPerSkillData} older run(s) happened before per-skill recording existed. They are left out rather than shown as zero.
        </p>
      )}
    </div>
  );
}

function History({ history }) {
  if (!history?.length) return <Empty>No commit history yet. This skill has not been committed.</Empty>;
  return (
    <div className="relative space-y-3 pl-4 before:absolute before:left-1 before:top-1 before:bottom-1 before:w-px before:bg-hair">
      {history.map((c) => (
        <div key={c.sha} className="relative">
          <span className="absolute -left-[13px] top-1.5 h-2 w-2 rounded-full bg-accent" />
          <div className="flex items-center justify-between text-xs text-muted">
            <span>rev {c.revision} · <code className="text-ink">{c.sha}</code></span>
            <span>{rel(c.date)} · {c.author} · <span className="text-ok">+{c.added}</span>/<span className="text-bad">-{c.removed}</span></span>
          </div>
          <div className="text-sm text-ink">{c.subject}</div>
        </div>
      ))}
    </div>
  );
}

// A SKILL.md opens with a YAML frontmatter block. That is data, not prose — rendered as markdown,
// a trailing `---` turns the whole block into a setext H2. Split it out so the YAML stays literal
// and only the body below is rendered as markdown.
/** Flatten the nested tree the skills API returns into the shape the shared browser takes.
 *  The two endpoints report differently — nested here, flat files+dirs for a candidate —
 *  and normalising at the call site is what lets ONE component serve both. */
function flattenTree(nodes, prefix = '', out = { files: [], dirs: [] }) {
  for (const n of nodes) {
    const path = prefix ? `${prefix}/${n.name}` : n.name;
    if (n.type === 'dir') { out.dirs.push(path); flattenTree(n.children || [], path, out); }
    else out.files.push({ path, lastChanged: n.lastChanged ?? null });
  }
  return out;
}

/** The LIVE skill package — read-only. `.ai-shared/skills/` is written by `ai:sync` after a merge,
 *  never from here, so no write callbacks are passed and the editor stays hidden. */
function Files({ name, tree }) {
  const [openPath, setOpenPath] = useUrlState('file', 'SKILL.md');
  const file = useApi(() => (openPath ? api.skillFile(name, openPath) : Promise.resolve({ content: '' })), [name, openPath]);
  const { files, dirs } = flattenTree(tree || []);
  return (
    <SkillFiles
      rootName={name} files={files} dirs={dirs}
      openPath={openPath} onOpen={setOpenPath}
      file={{ content: file.data?.content, loading: file.loading, error: file.error }}
      headerInfo="The installed skill, read-only. To change it, edit a draft in the review queue. This folder is rewritten by ai:sync after a merge."
    />
  );
}

function SkillDetail({ name }) {
  const nav = useNavigate();
  const { data, loading, error, reload } = useApi(() => api.skill(name), [name]);
  const [tab, setTab] = useUrlState('tab', 'Overview');
  if (loading) return <Loading label={`Loading ${name}…`} />;
  if (error) return <ErrorNote error={error} />;
  const d = data;
  return (
    <div className="space-y-5">
      <button className="btn" onClick={() => nav('/assets/skills')}>← All skills</button>
      <Card>
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-display text-2xl font-semibold text-ink">{d.name}</h2>
          <span className="text-xs text-muted">rev {d.ownership.commitCount} · {rel(d.ownership.lastChangedAt ?? d.ownership.lastModifiedAt)}</span>
        </div>
        <div className="mt-3">
          <HealthStrip score={d.score} category={d.category} revision={d.ownership.commitCount}
            safetyBlocked={d.score?.safetyBlocked} safetyPatterns={d.score?.safetyPatterns} />
        </div>
        <div className="mt-4 border-t border-hair pt-4">
          <InstallSummary kind="skill" name={d.name} />
        </div>
      </Card>
      {/* Scrolls within itself rather than widening the page — see the top nav in App.jsx. */}
      <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
        {TABS.map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${tab === t ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>
            {t}{t === 'History' ? ` (${d.history.length})` : ''}
          </button>
        ))}
      </div>
      <Card>
        {tab === 'Overview' && <Overview d={d} reload={reload} />}
        {tab === 'Tests' && <Tests d={d} reload={reload} />}
        {tab === 'Usage' && <UsageHistory name={d.name} />}
        {tab === 'History' && <History history={d.history} />}
        {tab === 'Files' && <Files name={d.name} tree={d.tree} />}
      </Card>
      {/* A CARD OF ITS OWN, a peer of the tab body rather than nested inside it. The tab content
          is already wrapped in a Card above, so rendering this from inside Overview() buried a
          card in a card and it read as part of the overview instead of a table under it. */}
      {tab === 'Overview' && <ScoreHistory name={d.name} evalHistory={d.evalHistory} />}
    </div>
  );
}

export default function Skills() {
  const { name } = useParams();
  return name ? <SkillDetail name={name} /> : <SkillList />;
}
