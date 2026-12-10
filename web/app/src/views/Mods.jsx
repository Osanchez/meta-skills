import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { useUrlState } from '../hooks/useUrlState.js';
import { Card, SectionTitle, Pill, Empty, Loading, ErrorNote, Stat } from '../components/ui.jsx';
import Markdown from '../components/Markdown.jsx';
import SkillFiles from '../components/SkillFiles.jsx';
import { InstallSummary } from '../components/InstallDialog.jsx';
import { SearchBox } from '../components/SearchBox.jsx';
import { searchItems, schemaOf } from '../search.js';
import { DataTable } from '../components/DataTable.jsx';
import { formatTimestamp, formatUtc } from '../time.js';

/** What the mods search reads — every field the list cards show. */
const MOD_SCHEMA = schemaOf([
  ['name', (m) => m.name, 'mod name'],
  ['desc', (m) => m.description, 'description', { aliases: ['description'] }],
  ['hook', (m) => m.events, 'hook events, e.g. tool.call', { aliases: ['event', 'events'] }],
  ['command', (m) => m.commands, 'slash commands', { aliases: ['cmd'] }],
  ['tool', (m) => m.tools, 'tools it registers'],
  ['pane', (m) => m.panes, 'panes it opens'],
  ['skill', (m) => m.companionSkill, 'companion skill'],
  ['tag', (m) => m.tags, 'tags', { aliases: ['tags'] }],
  ['owner', (m) => m.owner, 'owner'],
  ['installed', (m) => (m.install?.state === 'installed' ? ['yes', 'claude', 'claude-code'] : m.install?.state === 'not-installed' ? ['no'] : []), 'installed:yes / installed:no (Claude Code)', { text: false }],
  ['version', (m) => m.version, 'plugin version', { text: false }],
], { examples: ['hook:tool.call', 'installed:no', 'command:review', 'skill:review-jira-ticket'] });

/**
 * Mods — Claude Code plugins of function hooks, from `.ai-shared/mods/`.
 *
 * What a card says a mod hooks and registers comes from a static scan of its source (the literals
 * `claude plugin validate` reads). Install state is the local CLI's answer; when the hub cannot ask
 * it, the badge says "unknown" with the reason rather than claiming the mod is not installed.
 */

function rel(iso) {
  return formatTimestamp(iso, { fallback: '' });
}

export function CopyLine({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  const copy = async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1400); } catch { /* clipboard refused: the text stays selectable */ }
  };
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-lg border border-hair bg-well px-3 py-2" onClick={(e) => e.stopPropagation()}>
      <span className="text-muted select-none font-mono text-[11px]">❯</span>
      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink" title={text}>{text}</code>
      <button className="btn !rounded-pill !px-2.5 !py-0.5 text-[10px]" onClick={copy} aria-label={`${label}: ${text}`}>{done ? 'Copied' : label}</button>
    </div>
  );
}

function InstallBadge({ install }) {
  if (!install) return null;
  if (install.state === 'installed') {
    const bits = [install.scope && `${install.scope} scope`, install.enabled === false && 'disabled'].filter(Boolean).join(' · ');
    return <Pill tone={install.enabled === false ? 'warn' : 'ok'} title={bits || 'Installed'}>{install.enabled === false ? 'installed · off' : 'installed'}</Pill>;
  }
  if (install.state === 'not-installed') return <Pill tone="outline" title="The local claude CLI does not list this mod.">not installed</Pill>;
  return <Pill tone="muted" title={install.reason || "Couldn't ask the claude CLI."}>install unknown</Pill>;
}

function Chips({ label, items, tone = 'muted', prefix = '' }) {
  if (!items?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="eyebrow mr-1 w-24 shrink-0 whitespace-nowrap">{label}</span>
      {items.map((x) => <Pill key={x} tone={tone}>{prefix}{x}</Pill>)}
    </div>
  );
}

const listText = (items, prefix = '') => (items?.length ? <span className="text-xs">{items.map((x) => `${prefix}${x}`).join(', ')}</span> : <span className="text-muted">—</span>);
const installState = (m) => (m.install?.state === 'installed' ? (m.install.enabled === false ? 'installed, off' : 'installed') : m.install?.state === 'not-installed' ? 'not installed' : 'unknown');

const MOD_COLUMNS = [
  {
    id: 'name', label: 'Mod', hideable: false, width: 320, filter: 'text', value: (m) => m.name,
    render: (m) => (
      <div className="min-w-0">
        <div className="truncate font-medium text-ink">{m.name}</div>
        <div className="truncate text-xs text-muted" title={m.description || ''}>{m.description || 'No description'}</div>
      </div>
    ),
  },
  { id: 'installed', label: 'Installed', width: 130, filter: 'values', defaultFilter: true, title: 'Whether the local claude CLI lists this mod.', value: installState, render: (m) => <InstallBadge install={m.install} /> },
  { id: 'hooks', label: 'Hooks', width: 200, filter: 'values', defaultFilter: true, value: (m) => m.events ?? [], render: (m) => listText(m.events) },
  { id: 'commands', label: 'Commands', width: 160, filter: 'values', value: (m) => m.commands ?? [], render: (m) => listText(m.commands, '/') },
  { id: 'version', label: 'Version', width: 90, value: (m) => m.version || null, className: 'font-mono text-xs text-muted' },
  { id: 'tools', label: 'Tools', width: 180, defaultHidden: true, filter: 'values', value: (m) => m.tools ?? [], render: (m) => listText(m.tools) },
  { id: 'panes', label: 'Panes', width: 140, defaultHidden: true, filter: 'values', value: (m) => m.panes ?? [], render: (m) => listText(m.panes) },
  {
    id: 'skill', label: 'Companion skill', width: 170, defaultHidden: true, filter: 'values', value: (m) => m.companionSkill || null,
    render: (m) => (!m.companionSkill ? <span className="text-muted">—</span> : m.companionSkillExists
      ? <Link to={`/assets/skills/${encodeURIComponent(m.companionSkill)}`} onClick={(e) => e.stopPropagation()} className="text-accent hover:underline">{m.companionSkill}</Link>
      : <span className="text-warn" title="Named in mod.meta.json but no such skill exists">{m.companionSkill} (missing)</span>),
  },
  { id: 'tests', label: 'Tests', width: 80, defaultHidden: true, filter: 'range', value: (m) => m.testCases ?? 0, className: 'tabular-nums' },
  { id: 'tags', label: 'Tags', width: 160, defaultHidden: true, filter: 'values', value: (m) => m.tags ?? [] },
  { id: 'owner', label: 'Owner', width: 140, defaultHidden: true, filter: 'values', value: (m) => m.owner || null },
  { id: 'problems', label: 'Problems', width: 90, defaultHidden: true, filter: 'range', value: (m) => m.problems?.length ?? 0, render: (m) => (m.problems?.length ? <span className="text-warn">{m.problems.length}</span> : <span className="text-muted">0</span>) },
  { id: 'changed', label: 'Changed', width: 165, defaultHidden: true, value: (m) => m.lastModifiedAt || null, render: (m) => <span className="text-muted">{rel(m.lastModifiedAt)}</span> },
];

function ModList() {
  const nav = useNavigate();
  const { data, loading, error } = useApi(() => api.mods(), []);
  const [q, setQ] = useUrlState('q', '');
  const { items: list, warnings } = useMemo(() => searchItems(data?.mods || [], q, MOD_SCHEMA), [data, q]);
  if (loading) return <Loading label="Loading mods…" />;
  if (error) return <ErrorNote error={error} />;
  const mp = data.marketplace;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl font-semibold text-ink">Mods</h2>
          <p className="mt-1 text-sm text-muted">Claude Code plugins kept in <code className="font-mono text-[12px]">.ai-shared/mods/</code> and shared through the <code className="font-mono text-[12px]">{mp.expectedName}</code> marketplace.</p>
        </div>
      </div>

      {!mp.present ? (
        <div className="rounded-xl2 border border-hair-strong bg-warn-soft p-3 text-sm text-warn">
          No <code className="font-mono">.claude-plugin/marketplace.json</code> at the repo root yet, so no mod can be installed. Generate it in the skill library (a library with a build step: <code className="font-mono">npm run ai:sync</code>).
        </div>
      ) : null}
      {!data.cli.available ? (
        <div className="text-[11px] text-muted" title={data.cli.reason || ''}>Can't tell which mods are installed: {data.cli.reason}</div>
      ) : null}

      {data.mods.length > 0 && (
        <SearchBox value={q} onChange={setQ} schema={MOD_SCHEMA} warnings={warnings}
          placeholder="Search, or filter with hook:, command:, skill:, installed:no" />
      )}

      {data.mods.length === 0 ? (
        <Card>
          <Empty>
            No mods yet. To add one, make a folder <code className="font-mono">.ai-shared/mods/&lt;name&gt;/</code> with
            {' '}<code className="font-mono">.claude-plugin/plugin.json</code> and <code className="font-mono">hooks/hooks.json</code> inside it.
          </Empty>
        </Card>
      ) : list.length === 0 ? <Card><Empty>No mods match your search.</Empty></Card> : (
        <Card>
          <DataTable id="mods" columns={MOD_COLUMNS} rows={list} rowKey={(m) => m.name} label="mods"
            defaultSort={{ id: 'name', dir: 'asc' }} onRowClick={(m) => nav(`/assets/mods/${encodeURIComponent(m.name)}`)} />
        </Card>
      )}
    </div>
  );
}

function ModFiles({ name, files, readme }) {
  const [openPath, setOpenPath] = useUrlState('file', readme != null ? 'README.md' : (files[0] || ''));
  const file = useApi(() => (openPath ? api.modFile(name, openPath) : Promise.resolve({ content: '' })), [name, openPath]);
  return (
    <SkillFiles
      rootName={name} files={files} dirs={[]}
      openPath={openPath} onOpen={setOpenPath}
      file={{ content: file.data?.content, loading: file.loading, error: file.error }}
      headerInfo="The mod's source files. Generated type files under .claude-plugin/types/ are hidden. To change the mod, edit it in .ai-shared/mods/ and run ai:sync."
    />
  );
}

const TABS = ['Overview', 'Files'];

function ModDetail({ name }) {
  const nav = useNavigate();
  const { data: d, loading, error, reload } = useApi(() => api.mod(name), [name]);
  const [tab, setTab] = useUrlState('tab', 'Overview');
  if (loading) return <Loading label={`Loading ${name}…`} />;
  if (error) return <ErrorNote error={error} />;
  return (
    <div className="space-y-5">
      <button className="btn" onClick={() => nav('/assets/mods')}>← All mods</button>
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-display text-2xl font-semibold text-ink">{d.name}</h2>
              <InstallBadge install={d.install} />
            </div>
            {d.description ? <p className="mt-1 text-sm text-muted">{d.description}</p> : null}
          </div>
          <span className="text-xs text-muted">{d.uncommitted ? 'uncommitted' : rel(d.lastModifiedAt)}</span>
        </div>
        <div className="mt-4 border-t border-hair pt-4">
          <InstallSummary kind="mod" name={d.name} onChanged={reload} />
        </div>
        <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-5">
          <Stat k="Version" v={d.version || '—'} />
          <Stat k="Hooks" v={d.events.length} />
          <Stat k="Commands" v={d.commands.length} />
          <Stat k="Tests" v={d.testCases} sub={`${d.testFiles} file${d.testFiles === 1 ? '' : 's'}`} />
          <Stat k="Owner" v={d.owner || '—'} sub={d.ownerSource} />
        </div>
        <div className="mt-5 space-y-2">
          <SectionTitle info="Manage installs above does the same thing. To do it yourself, paste this into Claude Code, answer y to add the marketplace, then pick a scope.">Install by hand</SectionTitle>
          <CopyLine text={d.installCommand} />
          {!d.inMarketplace ? <div className="text-[11px] text-warn">Not in the marketplace file yet. Run npm run ai:sync to add it.</div> : null}
        </div>
      </Card>

      {d.problems?.length ? (
        <div className="rounded-xl2 border border-hair-strong bg-warn-soft p-4 text-sm text-warn">
          <div className="eyebrow !text-warn mb-1">Package problems</div>
          <ul className="list-disc space-y-0.5 pl-5">{d.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      ) : null}

      <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
        {TABS.map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${tab === t ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>
            {t}{t === 'Files' ? ` (${d.files.length})` : ''}
          </button>
        ))}
      </div>

      {tab === 'Overview' && (
        <div className="grid gap-5 lg:grid-cols-[1fr_20rem]">
          <Card>{d.readme ? <Markdown size="doc">{d.readme}</Markdown> : <Empty>This mod has no README.md.</Empty>}</Card>
          <Card className="space-y-4 self-start">
            <SectionTitle info="Found by scanning the source for names written out in full, the same way claude plugin validate does. A name the mod builds while it runs won't show up here.">What it hooks</SectionTitle>
            <div className="space-y-2">
              <Chips label="Events" items={d.events} tone="accent" />
              <Chips label="Commands" items={d.commands} prefix="/" />
              <Chips label="Tools" items={d.tools} />
              <Chips label="Agents" items={d.agents} />
              <Chips label="Panes" items={d.panes} />
            </div>
            {d.companionSkill ? (
              <div className="text-sm">
                <div className="eyebrow mb-1">Companion skill</div>
                {d.companionSkillExists
                  ? <Link className="text-accent hover:underline" to={`/assets/skills/${encodeURIComponent(d.companionSkill)}`}>{d.companionSkill} →</Link>
                  : <span className="text-warn">{d.companionSkill} (no such skill)</span>}
              </div>
            ) : null}
            {d.tags?.length ? <Chips label="Tags" items={d.tags} tone="outline" /> : null}
          </Card>
        </div>
      )}
      {tab === 'Files' && <Card><ModFiles name={d.name} files={d.files} readme={d.readme} /></Card>}
    </div>
  );
}

export default function Mods() {
  const { name } = useParams();
  return name ? <ModDetail name={name} /> : <ModList />;
}
