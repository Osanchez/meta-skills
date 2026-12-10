import { useState } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Loading, ErrorNote } from './ui.jsx';
import { FolderPicker } from './RepoSettings.jsx';
import { HarnessLogo } from './HarnessBadge.jsx';
import { HarnessLogoBadge } from './HarnessChip.jsx';
import { formatTimestamp } from '../time.js';

/**
 * Two per-machine cards for Settings: the root folder (where repos live and where "every project"
 * skills install), and the versions of everything the hub runs on or talks to.
 */

export function RootFolderCard({ onChanged }) {
  const { data, loading, error, reload } = useApi(() => api.workspaceRoot(), []);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!data && loading) return <Card><Loading label="Reading the root folder…" /></Card>;
  if (!data && error) return <Card><ErrorNote error={error} /></Card>;
  const value = draft ?? data.stored;
  const save = async (root) => {
    setBusy(true); setErr('');
    try { await api.setWorkspaceRoot(root); setDraft(null); reload(); onChanged?.(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const changed = draft !== null && draft.trim() !== data.stored;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTitle info="A personal setting, saved in the library's .ai-shared/personal/workspace.json. The default is ~, your home folder, on any machine.">Root folder</SectionTitle>
        {data.isHome ? <Pill tone="muted">home folder</Pill> : <Pill tone="accent">custom</Pill>}
      </div>
      <p className="mt-2 text-sm text-muted">The folder your repos live in. It is used in two places:</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-muted">
        <li>A repo without a saved location is looked for at <code className="text-ink">{data.path}/&lt;repo name&gt;</code>.</li>
        <li>Skills installed for "every project" go in <code className="text-ink">{data.path}/.claude/skills</code> and the matching folder for each harness.</li>
      </ul>
      {!data.isHome ? (
        <p className="mt-2 rounded-lg border border-hair-strong bg-warn-soft p-2 text-[11px] text-warn">
          Harnesses read skills from your home folder or from the folder you start them in. Skills installed
          here are used when you start an agent in <code>{data.path}</code>. MCP servers and mods are always
          registered in your home folder, because that is the only place harnesses read them from.
        </p>
      ) : null}
      {data.missing ? <p className="mt-2 text-[11px] text-warn">The saved folder ({data.stored}) no longer exists, so your home folder is used.</p> : null}
      {data.overridden ? <p className="mt-2 text-[11px] text-warn">METASKILLS_WORKSPACE_ROOT is set in the environment, so it wins over what is saved here.</p> : null}

      <div className="mt-3"><FolderPicker value={value} onChange={setDraft} /></div>
      {err ? <div className="mt-2 text-xs text-bad">{err}</div> : null}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-muted">Skills already installed under the old folder stay where they are.</span>
        <div className="flex gap-2">
          {!data.isHome || data.stored !== '~' ? <button className="btn" disabled={busy} onClick={() => save('~')}>Use home folder</button> : null}
          <button className="btn btn-primary" disabled={busy || !changed} onClick={() => save(value)}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </Card>
  );
}

function LibraryFacts({ lib }) {
  return (
    <ul className="mt-1 space-y-0.5 text-[11px] text-muted">
      <li><code className="text-ink">{lib.path}</code></li>
      <li>
        {lib.exists ? (lib.hasLibrary ? `${lib.skills} skill${lib.skills === 1 ? '' : 's'}` : 'no .ai-shared folder') : 'folder missing'}
        {' · '}{lib.git ? 'git repo' : 'not a git repo (approving a skill needs one)'}
        {lib.origin ? <> · origin <code>{lib.origin}</code></> : lib.git ? ' · no origin (approve commits locally only)' : null}
      </li>
    </ul>
  );
}

/**
 * The skill library: the git repo whose .ai-shared/ folder holds the skills the hub reads, evaluates
 * and commits approved drafts to. Saved in state/library.json and applied on the next start.
 */
export function LibraryRootCard() {
  const { data, loading, error, reload } = useApi(() => api.libraryRoot(), []);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [needsInit, setNeedsInit] = useState(false);
  if (!data && loading) return <Card><Loading label="Reading the skill library…" /></Card>;
  if (!data && error) return <Card><ErrorNote error={error} /></Card>;
  const value = draft ?? (data.stored || data.active.path);
  const save = async (root, opts) => {
    setBusy(true); setErr(''); setNeedsInit(false);
    try { await api.setLibraryRoot(root, opts); setDraft(null); reload(); }
    catch (e) { setErr(e.message); if (/no \.ai-shared folder/.test(e.message)) setNeedsInit(true); }
    finally { setBusy(false); }
  };
  const changed = draft !== null && draft.trim() !== (data.stored || data.active.path);
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTitle info="Saved in state/library.json. METASKILLS_LIBRARY_ROOT in .env wins over it. Any repo with a .ai-shared/ folder works, including one this hub did not create.">Skill library</SectionTitle>
        {data.source === 'default' ? <Pill tone="muted">default</Pill> : <Pill tone="accent">{data.envOverride ? 'from .env' : 'custom'}</Pill>}
      </div>
      <p className="mt-2 text-sm text-muted">The repo the hub reads skills, probes and repo settings from, and commits approved skills to.</p>
      <LibraryFacts lib={data.active} />
      {data.restartRequired && data.next ? (
        <div className="mt-2 rounded-lg border border-hair-strong bg-warn-soft p-2 text-[11px] text-warn">
          Saved. Restart the hub to switch to:
          <LibraryFacts lib={data.next} />
        </div>
      ) : null}
      {data.envOverride ? <p className="mt-2 text-[11px] text-warn">METASKILLS_LIBRARY_ROOT is set in the environment, so it wins over what is saved here.</p> : null}

      <div className="mt-3"><FolderPicker value={value} onChange={(v) => { setDraft(v); setNeedsInit(false); }} /></div>
      {err ? <div className="mt-2 text-xs text-bad">{err}</div> : null}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {data.stored ? <button className="btn" disabled={busy} onClick={() => save('')}>Use default</button> : null}
        {needsInit ? <button className="btn" disabled={busy} onClick={() => save(value, { init: true })}>Create empty library here</button> : null}
        <button className="btn btn-primary" disabled={busy || !changed} onClick={() => save(value)}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Card>
  );
}

const GROUPS = [
  ['app', 'This app'],
  ['runtime', 'Runtime'],
  ['harness', 'AI harnesses'],
];

/** The harness marks this card can draw; anything else gets no mark. */
const MARK = { 'claude-code': 'claude-code', 'kiro-cli': 'kiro-cli', cursor: 'cursor', copilot: 'copilot', codex: 'codex' };

export function VersionsCard() {
  const { data, loading, error, reload } = useApi(() => api.versions(), []);
  const [busy, setBusy] = useState(false);
  const refresh = async () => { setBusy(true); try { await api.versions(true); reload(); } finally { setBusy(false); } };
  return (
    <Card>
      <div className="flex items-center justify-between gap-2">
        <SectionTitle info="Each tool is asked for its own --version. Checked every five minutes; Refresh checks now.">Versions</SectionTitle>
        <button className="btn !px-3 !py-1" disabled={busy} onClick={refresh}>{busy ? 'Checking…' : 'Refresh'}</button>
      </div>
      {!data && loading ? <Loading label="Checking versions…" /> : !data && error ? <ErrorNote error={error} /> : (
        <div className="mt-3 space-y-4">
          {GROUPS.map(([g, title]) => {
            const items = data.items.filter((i) => i.group === g);
            if (!items.length) return null;
            return (
              <div key={g}>
                <div className="eyebrow mb-1.5">{title}</div>
                <ul className="divide-y divide-hair rounded-lg border border-hair">
                  {items.map((i) => (
                    <li key={i.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                      <span className="flex min-w-0 items-center gap-2">
                        {MARK[i.id] ? (i.id === 'kiro-cli' || i.id === 'claude-code' ? <HarnessLogo id={i.id} size={14} /> : <HarnessLogoBadge harness={i.id} size={14} />) : null}
                        <span className="text-ink">{i.label}</span>
                        {i.detail ? <span className="truncate text-[11px] text-muted" title={i.detail}>{i.detail}</span> : null}
                      </span>
                      {!i.installed ? <Pill tone="outline">not installed</Pill>
                        : i.version ? <code className="shrink-0 text-xs text-ink">{i.version}</code>
                          : <Pill tone="muted" title="The tool is installed but did not print a version.">version unknown</Pill>}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          <div className="text-[11px] text-muted">Checked {formatTimestamp(data.checkedAt)}</div>
        </div>
      )}
    </Card>
  );
}
