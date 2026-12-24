import { useState } from 'react';
import { api, CAPTURE_CHANGED } from '../api.js';
import { useApi } from '../useApi.js';
import { CaptureStatus, RecordingCell, RecordModal, WhatIsKept } from './CaptureStatus.jsx';
import { DataTable } from './DataTable.jsx';
import { Card, SectionTitle, Pill, Loading, ErrorNote, Modal } from './ui.jsx';

/**
 * Repositories — where each repo lives on this machine, and repos a person adds for themselves.
 *
 * A repo is found by the same chain the CLI and the context MCP use (repo-path.mjs), ending at
 * ~/<name>. One that is not found is a WARNING here, not a silent gap: skills and workflows cannot
 * be installed into a repo the hub cannot see. Setting a location writes the personal env file all
 * three read; a repo added here is a personal install target only.
 */

/**
 * A folder chooser: type a path, or walk the home folder. The browser cannot hand a web page a real
 * filesystem path, so the listing comes from the server and stays inside the folders it allows: the
 * home folder and, in a container, the mounted projects folder. Each of those has its own button.
 */
export function FolderPicker({ value, onChange, suggestions = [], disabled = false }) {
  const [browsing, setBrowsing] = useState(null);
  const [err, setErr] = useState('');
  const open = async (path) => {
    setErr('');
    try { setBrowsing(await api.browseRepoDirs(path)); } catch (e) {
      setErr(e.message);
      // A typed or saved path that can't be listed must not leave the browser shut: start at the top.
      if (path && !browsing) await api.browseRepoDirs('').then(setBrowsing, () => {});
    }
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <input className="field flex-1 font-mono text-xs disabled:opacity-60" value={value} disabled={disabled} placeholder="/home/you/my-repo or ~/my-repo"
          onChange={(e) => onChange(e.target.value)} />
        <button className="btn" disabled={disabled} onClick={() => (browsing ? setBrowsing(null) : open(value || ''))}>{browsing ? 'Close' : 'Browse…'}</button>
      </div>
      {suggestions.length ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted">Found in your home folder:</span>
          {suggestions.map((s) => (
            <button key={s} className="pill bg-accent-soft font-mono text-accent hover:brightness-110" onClick={() => onChange(s)}>{s}</button>
          ))}
        </div>
      ) : null}
      {err ? <div className="text-xs text-bad">{err}</div> : null}
      {browsing && (
        <div className="rounded-lg border border-hair">
          {browsing.roots?.length ? (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-hair px-3 py-2 text-xs">
              <span className="text-muted">Go to:</span>
              {browsing.roots.map((r) => (
                <button key={r} title={r} className={`pill max-w-full hover:brightness-110 ${r === browsing.path ? 'bg-accent-soft text-accent' : 'bg-hair text-ink'}`} onClick={() => open(r)}>
                  {r === browsing.home ? 'Home folder' : <code className="truncate">{r}</code>}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2 border-b border-hair px-3 py-2 text-xs">
            <code className="truncate text-ink" title={browsing.path}>{browsing.path}</code>
            <div className="flex shrink-0 gap-1.5">
              {browsing.parent ? <button className="btn !px-2 !py-1" onClick={() => open(browsing.parent)}>↑ Up</button> : null}
              <button className="btn btn-primary !px-2 !py-1" onClick={() => { onChange(browsing.path); setBrowsing(null); }}>Use this folder</button>
            </div>
          </div>
          <ul className="max-h-60 overflow-y-auto py-1 text-sm">
            {browsing.entries.length === 0 ? <li className="px-3 py-2 text-xs text-muted">No folders here.</li> : browsing.entries.map((e) => (
              <li key={e.path}>
                <button className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-hair/40" onClick={() => open(e.path)}>
                  <span className="truncate text-ink">📁 {e.name}</span>
                  {e.git ? <Pill tone="ok">git repo</Pill> : null}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function LocationModal({ repo, storage, onClose, onSaved }) {
  const [path, setPath] = useState(repo.path && repo.status === 'found' ? repo.path : repo.suggestions?.[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr('');
    try { await api.setRepoPath(repo.key, path); onSaved(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} className="max-w-xl">
      <h3 className="font-display text-lg font-semibold text-ink">Where is {repo.key}?</h3>
      <p className="mt-1 text-xs text-muted">
        {repo.origin === 'registry'
          ? <>Saved as <code>{repo.envVar}</code> in <code>.ai-shared/personal/repo-roots.env</code>. The CLI and the context MCP read that file too. Restart the MCP (<code>systemctl --user restart context-mcp</code>) so it picks up the new path.</>
          : 'Saved to your personal repo list.'}
      </p>
      <div className="mt-4"><FolderPicker value={path} onChange={setPath} suggestions={repo.suggestions} /></div>
      {repo.origin === 'registry' && !repo.override ? (
        <p className="mt-3 text-xs text-muted">
          Saving a location also turns on session recording for this folder, unless you switched it off. <WhatIsKept storage={storage} />
        </p>
      ) : null}
      {err ? <div className="mt-2 text-xs text-bad">{err}</div> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !path.trim()} onClick={save}>{busy ? 'Saving…' : 'Save location'}</button>
      </div>
    </Modal>
  );
}

function AddRepoModal({ storage, onClose, onSaved }) {
  const [key, setKey] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr('');
    try { await api.addRepo(key.trim(), path); onSaved(); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  // Default the name from the folder, the way most people name a checkout.
  const pick = (p) => { setPath(p); if (!key) setKey(String(p).replace(/\/+$/, '').split('/').pop().toLowerCase().replace(/[^a-z0-9._-]/g, '-')); };
  return (
    <Modal onClose={onClose} className="max-w-xl">
      <h3 className="font-display text-lg font-semibold text-ink">Add a repo</h3>
      <p className="mt-1 text-xs text-muted">
        Only for you, on this machine. You can install skills and workflows into it, but it isn't
        added to the shared <code>repos.yaml</code>, so ai:sync and the context MCP won't see it.
      </p>
      <label className="mt-4 block text-xs text-muted">Folder</label>
      <div className="mt-1"><FolderPicker value={path} onChange={pick} /></div>
      <label className="mt-3 block text-xs text-muted">Name</label>
      <input className="field mt-1 w-full font-mono text-xs" value={key} placeholder="my-repo" onChange={(e) => setKey(e.target.value)} />
      <p className="mt-3 text-xs text-muted">
        Agent sessions in this folder will be recorded. <WhatIsKept storage={storage} /> You can turn it off in the Recording column.
      </p>
      {err ? <div className="mt-2 text-xs text-bad">{err}</div> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !key.trim() || !path.trim()} onClick={save}>{busy ? 'Adding…' : 'Add repo'}</button>
      </div>
    </Modal>
  );
}

const STATUS = {
  found: { tone: 'ok', label: 'found' },
  missing: { tone: 'warn', label: 'not found' },
  moved: { tone: 'bad', label: 'folder gone' },
};

function repoColumns({ setEditing, act, capture, toggle, saving }) {
  const folderOf = (r) => capture.data?.folders.find((f) => f.key === r.key);
  return [
    {
      id: 'repo', label: 'Repo', hideable: false, width: 130, filter: 'text', value: (r) => r.key,
      render: (r) => (
        <div>
          <div className="font-mono text-ink">{r.key}</div>
          {r.origin === 'added' ? <span className="text-[11px] text-muted">added by you</span> : null}
        </div>
      ),
    },
    // Second, and narrow, so the switch is on screen on a phone without scrolling the table.
    {
      id: 'recording', label: 'Recording', width: 162, filter: 'values', value: (r) => (folderOf(r)?.record ? 'on' : 'off'),
      render: (r) => <RecordingCell folder={folderOf(r)} failed={Boolean(capture.error)} busy={saving === r.key} onToggle={(on) => toggle(r.key, on)} />,
    },
    {
      id: 'status', label: 'Status', width: 130, filter: 'values', defaultFilter: true, value: (r) => (STATUS[r.status] || STATUS.missing).label,
      render: (r) => {
        const st = STATUS[r.status] || STATUS.missing;
        return (
          <div className="whitespace-nowrap">
            <Pill tone={st.tone}>{st.label}</Pill>
            {r.status === 'found' && !r.git ? <div className="mt-1 text-[11px] text-warn" title="Installs still work here. It's just unusual for a repo folder not to use git.">not a git repo</div> : null}
          </div>
        );
      },
    },
    {
      id: 'location', label: 'Location', width: 340, filter: 'text', value: (r) => r.path || null,
      render: (r) => (
        <div className="min-w-0">
          {r.path ? <code className="block break-all text-[11px] text-ink">{r.path}</code> : <span className="text-xs text-muted">—</span>}
          {r.source ? <div className="text-[11px] text-muted">from {r.source}</div> : null}
          {r.status === 'missing' && r.suggestions?.length ? <div className="mt-1 text-[11px] text-accent">Found a likely match: <code>{r.suggestions[0]}</code></div> : null}
        </div>
      ),
    },
    { id: 'origin', label: 'Added by', width: 110, defaultHidden: true, filter: 'values', value: (r) => (r.origin === 'added' ? 'you' : 'shared registry') },
    {
      id: 'actions', label: 'Actions', width: 230, hideable: false,
      render: (r) => (
        <div className="inline-flex gap-1.5 whitespace-nowrap">
          <button className={`btn !px-3 !py-1 ${r.status !== 'found' ? 'btn-primary' : ''}`} onClick={() => setEditing(r)}>{r.status === 'found' ? 'Change' : 'Choose location'}</button>
          {r.origin === 'registry' && r.override ? (
            <button className="btn !px-3 !py-1" title={`Remove ${r.envVar} and use the shared default`} onClick={() => act(() => api.resetRepoPath(r.key))}>Reset</button>
          ) : null}
          {r.origin === 'added' ? (
            <button className="btn btn-danger !px-3 !py-1" onClick={() => { if (window.confirm(`Remove ${r.key} from your repos? Its files stay where they are.`)) act(() => api.removeRepo(r.key)); }}>Remove</button>
          ) : null}
        </div>
      ),
    },
  ];
}

export function RepositoriesCard({ reloadSettings }) {
  const { data, loading, error, reload } = useApi(() => api.repos(), []);
  const [editing, setEditing] = useState(null);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState('');
  const capture = useApi(() => api.capture(), []);
  const [asking, setAsking] = useState(null);
  const [saving, setSaving] = useState(null);
  if (!data && loading) return <Card><Loading label="Finding repos…" /></Card>;
  if (!data && error) return <Card><ErrorNote error={error} /></Card>;
  const repos = data.repos;
  const problems = repos.filter((r) => r.status !== 'found');
  // Where a repo is decides what is recorded, so a change to one always refreshes the other.
  const captureChanged = () => { capture.reload(); window.dispatchEvent(new Event(CAPTURE_CHANGED)); };
  const saved = () => { reload(); reloadSettings?.(); captureChanged(); };
  const act = async (fn) => { setErr(''); try { await fn(); saved(); } catch (e) { setErr(e.message); } };
  const setRecording = async (key, record) => {
    setErr(''); setAsking(null); setSaving(key);
    try { await api.setRecording(key, record); } catch (e) { setErr(`Recording for ${key} was not changed. ${e.message}`); }
    setSaving(null);
    captureChanged();
  };
  const toggle = (key, record) => (record ? setAsking({ key }) : setRecording(key, false));
  const storage = capture.data?.storage;

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SectionTitle info="The hub looks for each repo in this order: your personal env file, repos.local.conf, repos.conf, repos.yaml, then ~/<name>. If it can't find a repo, nothing can be installed into it.">Repositories</SectionTitle>
        <button className="btn btn-primary" onClick={() => setAdding(true)}>Add repo</button>
      </div>
      <p className="mt-1 text-sm text-muted">Where your repos are on this machine. Skills and workflows install into these, and
        the hub can record the agent sessions you run in them.</p>

      {problems.length ? (
        <div className="mt-3 rounded-lg border border-hair-strong bg-warn-soft p-3 text-xs text-warn">
          {problems.length === 1 ? '1 repo was' : `${problems.length} repos were`} not found on this machine:{' '}
          {problems.map((r) => r.key).join(', ')}. Choose where {problems.length === 1 ? 'it is' : 'they are'}, or ignore
          {problems.length === 1 ? ' it' : ' them'} if you haven't cloned {problems.length === 1 ? 'it' : 'them'}.
        </div>
      ) : null}
      {err ? <div role="alert" className="mt-2 text-xs text-bad">{err}</div> : null}

      <div className="mt-3">
        <DataTable id="repositories" columns={repoColumns({ setEditing, act, capture, toggle, saving })} rows={repos} rowKey={(r) => r.key} label="repos" paged={false}
          defaultSort={{ id: 'repo', dir: 'asc' }} />
      </div>
      <CaptureStatus data={capture.data} error={capture.error} reload={captureChanged} />

      {editing && <LocationModal repo={editing} storage={storage} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); saved(); }} />}
      {adding && <AddRepoModal storage={storage} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); saved(); }} />}
      {asking && <RecordModal folder={asking} storage={storage} onCancel={() => setAsking(null)} onConfirm={() => setRecording(asking.key, true)} />}
    </Card>
  );
}
