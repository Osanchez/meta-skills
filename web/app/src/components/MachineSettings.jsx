import { useState } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Loading, ErrorNote } from './ui.jsx';
import { FolderPicker } from './RepoSettings.jsx';
import { formatTimestamp } from '../time.js';

/**
 * Per-machine cards for Settings: the library folder, and the versions of everything the hub runs on or talks to.
 */

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "Skills by domain: general 3, game-development 1", or where an .ai-shared library keeps them. */
function layoutText(lib) {
  if (!lib.exists) return 'This folder is missing.';
  if (lib.layout === 'domain') return `Skills by domain: ${lib.domains.map((d) => `${d.name} ${d.skills}`).join(', ')} (${lib.skills} in total)`;
  if (lib.layout === 'ai-shared') return `${plural(lib.skills, 'skill')} in .ai-shared/skills`;
  return 'No skills found in this folder.';
}

/** Branch, uncommitted changes and distance from upstream. The hub never fetches, so "as last fetched". */
function gitText({ branch, dirty, ahead, behind }) {
  if (dirty === null) return 'Git status could not be read';
  const upstream = ahead === null || behind === null ? 'no upstream branch'
    : ahead || behind ? `${[ahead && `${ahead} ahead`, behind && `${behind} behind`].filter(Boolean).join(', ')} (as last fetched)`
      : 'level with upstream (as last fetched)';
  return [branch ? `Branch ${branch}` : 'No branch checked out', dirty ? 'uncommitted changes' : 'no uncommitted changes', upstream].join(' · ');
}

function LibraryFacts({ lib }) {
  return (
    <ul className="mt-1 space-y-0.5 text-[11px] text-muted">
      <li><code className="break-all text-ink">{lib.path}</code></li>
      <li>{layoutText(lib)}</li>
      {lib.clashes.length ? (
        <li className="text-warn">
          Same skill name in more than one domain: {lib.clashes.map((c) => `${c.name} (${c.domains.join(', ')})`).join('; ')}. Rename all but one.
        </li>
      ) : null}
      {lib.exists ? <li>{lib.git ? gitText(lib.gitState) : 'Not a git repo (approving a skill needs one)'}</li> : null}
      {lib.origin ? <li>Origin <code className="break-all">{lib.origin}</code></li>
        : lib.git ? <li>No origin (approve commits locally only)</li> : null}
      {lib.supportDir ? <li>Contracts, tests and hub settings are kept privately in <code className="break-all">{lib.supportDir}</code></li> : null}
    </ul>
  );
}

/**
 * The skill library: the git repo that holds the skills the hub reads, evaluates and commits approved
 * drafts to, either by domain (<domain>/skills/) or in .ai-shared/. Saved in state/library.json and
 * applied on the next start.
 */
export function LibraryRootCard() {
  const { data, loading, error, reload } = useApi(() => api.libraryRoot(), []);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // The path the server refused as `no-library` and said a library may be created in: all "Create" is for.
  const [emptyPath, setEmptyPath] = useState(null);
  if (!data && loading) return <Card><Loading label="Reading the skill library…" /></Card>;
  if (!data && error) return <Card><ErrorNote error={error} /></Card>;
  const locked = data.envOverride;
  const current = locked ? data.active.path : data.stored || data.active.path;
  const value = locked ? current : draft ?? current;
  const save = async (root, opts) => {
    setBusy(true); setErr(''); setEmptyPath(null);
    try { await api.setLibraryRoot(root, opts); setDraft(null); reload(); }
    catch (e) { setErr(e.message); if (e.body?.code === 'no-library' && e.body.canCreate) setEmptyPath(root); }
    finally { setBusy(false); }
  };
  const changed = draft !== null && draft.trim() !== '' && draft.trim() !== current;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTitle info="Any git repo with skills in <domain>/skills/<name>/ or in .ai-shared/skills/ works, including one this hub did not create. Saved in state/library.json.">Skill library: where your skills live</SectionTitle>
        {locked ? <Pill tone="accent">from the environment</Pill>
          : data.missingRoot ? <Pill tone="bad">folder missing</Pill>
            : data.source === 'default' ? <Pill tone="muted">default</Pill> : <Pill tone="accent">custom</Pill>}
      </div>
      <p className="mt-2 text-sm text-muted">The hub reads your skills from this folder and adds the ones you approve to it.</p>
      {data.missingRoot ? (
        <div className="mt-2 rounded-lg border border-hair-strong bg-bad-soft p-2 text-[11px] text-bad">
          Your saved folder is missing: <code className="break-all">{data.missingRoot}</code>. Put it back and restart the hub, or choose
          another folder. Until then the hub uses the folder below.
        </div>
      ) : null}
      <LibraryFacts lib={data.active} />
      {data.restartRequired && data.next && !data.missingRoot ? (
        <div className="mt-2 rounded-lg border border-hair-strong bg-warn-soft p-2 text-[11px] text-warn">
          Saved. Restart the hub to switch to:
          <LibraryFacts lib={data.next} />
        </div>
      ) : null}
      {locked ? <p className="mt-2 text-[11px] text-warn">You can't change the folder here because METASKILLS_LIBRARY_ROOT is set in the hub's environment. Remove it and restart the hub to choose a folder on this page.</p> : null}

      <div className="mt-3"><FolderPicker value={value} disabled={locked || busy} onChange={(v) => { setDraft(v); setErr(''); setEmptyPath(null); }} /></div>
      {err ? <div className="mt-2 break-words text-xs text-bad">{err}</div> : null}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {data.stored ? <button className="btn" disabled={locked || busy} onClick={() => save(null)}>Use default</button> : null}
        {emptyPath !== null && emptyPath === value ? <button className="btn" disabled={locked || busy} onClick={() => save(emptyPath, { init: true })}>Create empty library here</button> : null}
        <button className="btn btn-primary" disabled={locked || busy || !changed} onClick={() => save(value)}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Card>
  );
}

const GROUPS = [
  ['app', 'This app'],
  ['runtime', 'Runtime'],
];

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
