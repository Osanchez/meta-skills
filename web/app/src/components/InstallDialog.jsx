import { useState, useRef } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Modal, Pill, Loading, ErrorNote } from './ui.jsx';
import { HarnessChip, HarnessLogoBadge, RepoChip } from './HarnessChip.jsx';
import { installHarnessMeta } from '../harness.js';
import { Popover } from './DataTable.jsx';
import { Needs } from './SkillFacts.jsx';

/**
 * InstallSummary + its dialog — where a skill, mod or workflow is installed on this machine, and the
 * place to change that.
 *
 * One component for all three kinds because the server answers all three in one shape: a list of
 * targets, each with a state. For a skill a target is a harness; for a mod it is Claude Code; for a
 * workflow it is a repo's .kiro/workflows/. The dialog never edits the source — it only copies the
 * source into a target or removes a copy this repo put there.
 *
 * Installed copies follow the source on their own (the install-update job), so the dialog has no
 * "update" button per target: an outdated target says it will update, and the footer can run the
 * update now.
 */

const STATE = {
  installed: { tone: 'ok', label: 'installed', hint: 'Installed and up to date.' },
  outdated: { tone: 'warn', label: 'update pending', hint: 'Installed, but the source has changed since. It updates on its own within a few minutes, or you can click Update now.' },
  absent: { tone: 'outline', label: 'not installed', hint: 'Not installed here.' },
  foreign: { tone: 'bad', label: 'other source', hint: "A copy with this name is already here, and it didn't come from this repo. The hub won't touch it." },
  unknown: { tone: 'muted', label: 'unknown', hint: "Couldn't tell whether it is installed here." },
  own: { tone: 'muted', label: "repo's own copy", hint: "This repo already has its own committed skill with this name. The hub won't touch it." },
  different: { tone: 'warn', label: 'other address', hint: 'Something is registered under this name, but it points at a different address. Installing replaces it with this server.' },
  unavailable: { tone: 'muted', label: 'not available', hint: 'The hub cannot install here.' },
  otherLibrary: { tone: 'warn', label: 'from another library', hint: "Installed from another skill library, so updates skip it. Install it here to make it follow this library." },
  legacy: { tone: 'muted', label: 'old sync copy', hint: 'An old copy that ai:sync used to put in every repo. The next ai:sync deletes it. To keep it, install it here.' },
};

/** Grid-cell colours per state, for the repo × harness grid where a pill per cell would not fit. */
const CELL = {
  installed: 'bg-ok-soft border-ok text-ok',
  outdated: 'bg-warn-soft border-warn text-warn',
  legacy: 'bg-hair border-hair-strong text-muted',
  foreign: 'bg-hair border-hair-strong text-muted',
  absent: 'border-hair text-muted',
};

const isIn = (t) => t.state === 'installed' || t.state === 'outdated';
const installable = (t) => (!isIn(t) || Boolean(t.otherLibrary)) && !t.unavailable && t.supported !== false && t.state !== 'foreign' && t.state !== 'unknown';
/** A copy that is there keeps its own state; only an empty place reads as "not available". */
const shownState = (t) => (isIn(t) && t.otherLibrary ? STATE.otherLibrary : t.unavailable && t.state === 'absent' ? STATE.unavailable : STATE[t.state] || STATE.unknown);

/** Why some targets can't be used, once per reason: a container gives every harness the same one. */
export function unavailableReasons(targets) {
  const byReason = new Map();
  for (const t of targets.filter((x) => x.unavailable)) byReason.set(t.reason, [...(byReason.get(t.reason) ?? []), t.label]);
  return [...byReason].map(([reason, labels]) => ({ reason, labels }));
}

/** What an update did to one item's copies, a line each: the ones it left alone say why. */
export function updateLines(r, kind, name) {
  const mine = (list) => (list ?? []).filter((c) => c.kind === kind && c.name === name);
  const lines = [
    ...mine(r.changes).map((c) => (c.action === 'skipped' ? `– ${c.target}: not updated (${c.why})` : `✓ ${c.target}: ${c.action}${c.why ? ` (${c.why})` : ''}`)),
    ...mine(r.errors).map((e) => `✗ ${e.target}: ${e.error}`),
  ];
  return { ok: mine(r.errors).length === 0, lines: lines.length ? lines : ['Nothing to update.'] };
}
const removable = (t) => isIn(t) || t.state === 'legacy';

function TargetLogo({ harness }) {
  return <HarnessLogoBadge harness={harness} size={18} />;
}

const NOUN = { skill: 'harness', mod: 'harness', workflow: 'repo', mcp: 'harness' };

export function InstallModal({ kind, name, status, onClose, onChanged }) {
  const [picked, setPicked] = useState(new Set());
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const [current, setCurrent] = useState(status);
  const targets = current.targets;
  const installedCount = targets.filter(isIn).length;
  const noun = NOUN[kind];

  const toggle = (id) => { const n = new Set(picked); n.has(id) ? n.delete(id) : n.add(id); setPicked(n); };

  const run = async (action, which) => {
    setBusy(`${action}:${which === 'all' ? 'all' : 'some'}`);
    setResult(null);
    try {
      const r = await api.applyInstall(kind, name, action, which);
      setCurrent(r.status);
      setPicked(new Set());
      const label = (id) => targets.find((t) => t.id === id)?.label || id;
      setResult({ ok: r.results.every((x) => x.ok), lines: r.results.map((x) => `${x.ok ? '✓' : '✗'} ${label(x.id)}: ${x.action}${x.reason ? ` (${x.reason})` : ''}`) });
      onChanged?.(r.status);
    } catch (e) {
      setResult({ ok: false, lines: [e.message] });
    } finally {
      setBusy(null);
    }
  };

  const updateNow = async () => {
    setBusy('update');
    setResult(null);
    try {
      const r = await api.updateInstalls();
      const s = await api.installStatus(kind, name);
      setCurrent(s);
      onChanged?.(s);
      setResult(updateLines(r, kind, name));
    } catch (e) {
      setResult({ ok: false, lines: [e.message] });
    } finally {
      setBusy(null);
    }
  };

  const pickedList = [...picked];
  const byId = (id) => targets.find((t) => t.id === id);
  const canInstallPicked = pickedList.some((id) => byId(id) && installable(byId(id)));
  const canRemovePicked = pickedList.some((id) => byId(id) && removable(byId(id)));
  // Skills have two kinds of target: a harness's home folder (every project, just you) and a
  // harness's folder inside a repo (that repo only, committed for its team). Mods and workflows have
  // one list, so they render as before.
  const homeTargets = targets.filter((t) => t.scope !== 'repo');
  const repoTargets = targets.filter((t) => t.scope === 'repo');
  const repoRows = [...new Set(repoTargets.map((t) => t.repo))];
  const harnessCols = [...new Set(repoTargets.map((t) => t.harness))];
  const repoIn = repoTargets.filter(isIn);
  const homeIn = homeTargets.filter(isIn);
  const isSkill = kind === 'skill';
  const reasons = unavailableReasons(targets);

  return (
    <Modal onClose={onClose} className={isSkill ? 'max-w-3xl' : 'max-w-xl'}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-display text-lg font-semibold text-ink">Install {name}</h3>
          <p className="mt-0.5 text-xs text-muted">
            {isSkill
              ? `Installed in ${homeIn.length} of ${homeTargets.length} harnesses${repoTargets.length ? ` and ${repoIn.length} repo folder${repoIn.length === 1 ? '' : 's'}` : ''} on this machine.`
              : installedCount
                ? `Installed in ${installedCount} of ${targets.length} ${noun === 'repo' ? 'repos' : 'harnesses'} on this machine.`
                : `Not installed in any ${noun} on this machine yet.`}
          </p>
        </div>
        <button className="btn" onClick={onClose} aria-label="Close">✕</button>
      </div>

      {current.cliAvailable === false && (
        <div className="mt-3 text-xs text-warn">Couldn't reach the claude CLI ({current.reason}), so mods can't be installed or removed from here.</div>
      )}

      {isSkill && (
        <div className="mt-4 flex items-baseline justify-between gap-3">
          <div className="eyebrow">Root folder{current.root ? <span className="ml-1.5 normal-case tracking-normal font-mono text-[10px] text-muted">{current.root}</span> : null}</div>
          <div className="text-[11px] text-muted">Every project under it, just for you. Change it in Settings.</div>
        </div>
      )}
      <ul className={`${isSkill ? 'mt-2' : 'mt-4'} divide-y divide-hair rounded-lg border border-hair`}>
        {homeTargets.map((t) => {
          const st = shownState(t);
          const disabled = t.unavailable || t.state === 'foreign' || t.state === 'unknown' || !!busy;
          return (
            <li key={t.id}>
              <label className={`flex items-center gap-3 px-3 py-2.5 ${disabled ? 'opacity-70' : 'cursor-pointer hover:bg-hair/40'}`}>
                <input type="checkbox" checked={picked.has(t.id)} disabled={disabled} onChange={() => toggle(t.id)} />
                <TargetLogo harness={t.harness} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-ink">{t.label}</span>
                  <span className="block truncate font-mono text-[11px] text-muted" title={t.path}>{t.path}</span>
                </span>
                <span title={t.reason || st.hint}><Pill tone={st.tone}>{st.label}</Pill></span>
              </label>
            </li>
          );
        })}
      </ul>

      {isSkill && (
        <>
          <div className="mt-5 flex items-baseline justify-between gap-3">
            <div className="eyebrow">Repos</div>
            <div className="text-[11px] text-muted">Goes in that repo's folder, for that repo only. Commit it to share it with your team.</div>
          </div>
          <div className="mt-1 text-xs text-muted">
            {current.repos?.length && !current.repos.includes('all')
              ? <>Made for {current.repos.map((r) => <code key={r} className="mx-0.5 rounded bg-hair px-1 text-ink">{r}</code>)} (from metadata.skillport.repos).</>
              : "This skill doesn't name any repos, so you can install it in any registered repo."}
            {current.unavailableRepos?.length ? <span className="text-warn"> Not found on this machine: {current.unavailableRepos.join(', ')}.</span> : null}
          </div>
          {repoRows.length === 0 ? (
            <div className="mt-2 rounded-lg border border-hair p-3 text-xs text-muted">None of the repos this skill supports were found on this machine.</div>
          ) : (
            <div className="mt-2 overflow-x-auto rounded-lg border border-hair">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-[11px] text-muted">
                    <th className="px-3 py-2 text-left font-normal">Repo</th>
                    {harnessCols.map((h) => (
                      <th key={h} className="px-2 py-2 font-normal" title={installHarnessMeta(h).label}>
                        <span className="inline-flex flex-col items-center gap-1"><HarnessLogoBadge harness={h} size={16} />{installHarnessMeta(h).short}</span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {repoRows.map((repo) => {
                    const row = repoTargets.filter((t) => t.repo === repo);
                    const supported = row.every((t) => t.supported !== false);
                    return (
                      <tr key={repo} className="border-t border-hair">
                        <td className="px-3 py-2">
                          <span className="font-mono text-ink">{repo}</span>
                          {!supported ? <span className="ml-2 text-[11px] text-warn" title="This skill doesn't list this repo. A copy is already there, so you can remove it.">not supported</span> : null}
                        </td>
                        {harnessCols.map((h) => {
                          const t = row.find((x) => x.harness === h);
                          if (!t) return <td key={h} className="px-2 py-2 text-center text-muted">—</td>;
                          // In a repo, a copy we did not install is that repo's own committed skill.
                          const st = t.state === 'foreign' ? STATE.own : shownState(t);
                          const disabled = t.unavailable || t.state === 'foreign' || !!busy || (t.supported === false && !removable(t));
                          return (
                            <td key={h} className="px-2 py-2 text-center">
                              <label title={`${t.label}: ${st.label}\n${t.path}\n${t.reason || st.hint}`}
                                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[10px] ${CELL[t.state] || CELL.absent} ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}>
                                <input type="checkbox" aria-label={`${t.label}: ${st.label}`} checked={picked.has(t.id)} disabled={disabled} onChange={() => toggle(t.id)} />
                                {t.state === 'absent' ? '' : st.label}
                              </label>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {reasons.length ? (
        <div className="mt-3 space-y-1 text-xs text-warn" data-testid="unavailable">
          {reasons.map(({ reason, labels }) => <p key={reason} className="break-words">Not available for {labels.join(', ')}: {reason}.</p>)}
        </div>
      ) : null}

      {isSkill ? <Needs requires={current.requires} className="mt-4" /> : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button className="btn btn-install" disabled={!!busy || !canInstallPicked} onClick={() => run('install', pickedList)}>
          {busy === 'install:some' ? 'Installing…' : 'Install selected'}
        </button>
        <button className="btn btn-uninstall" disabled={!!busy || !canRemovePicked} onClick={() => run('uninstall', pickedList)}>
          {busy === 'uninstall:some' ? 'Removing…' : 'Uninstall selected'}
        </button>
        <span className="mx-1 h-5 w-px bg-hair" aria-hidden="true" />
        <button className="btn btn-install" disabled={!!busy || !homeTargets.some(installable)} onClick={() => run('install', 'all')}
          title={isSkill ? 'Installs to every harness in your root folder. Repo folders change only when you tick them.' : undefined}>
          {busy === 'install:all' ? 'Installing…' : isSkill ? 'Install to all harnesses' : 'Install to all'}
        </button>
        <button className="btn btn-uninstall" disabled={!!busy || !targets.some((t) => removable(t) && !t.unavailable)} onClick={() => run('uninstall', 'all')}
          title={isSkill ? 'Removes every copy this repo installed, in your root folder and in repo folders.' : undefined}>
          {busy === 'uninstall:all' ? 'Removing…' : isSkill ? 'Uninstall everywhere' : 'Uninstall from all'}
        </button>
      </div>

      {result && (
        <pre className={`mt-3 whitespace-pre-wrap text-xs ${result.ok ? 'text-ok' : 'text-bad'}`}>{result.lines.join('\n')}</pre>
      )}

      <div className="mt-4 flex items-center justify-between gap-3 border-t border-hair pt-3 text-xs text-muted">
        <span>
          Installed copies update on their own when the source changes.
          {kind === 'mod' ? ' A mod update takes effect after /reload-plugins or in a new session.' : ''}
          {kind === 'mcp' ? ' A harness connects on its next start.' : ''}
          {kind === 'mcp' && current.bearerTokenEnv ? <> It reads the token from <code>{current.bearerTokenEnv}</code>, so set that in your shell profile.</> : null}
        </span>
        <button className="btn shrink-0 disabled:cursor-not-allowed disabled:opacity-50" disabled={!!busy || !targets.some((t) => t.state === 'outdated')} onClick={updateNow}>
          {busy === 'update' ? 'Updating…' : 'Update now'}
        </button>
      </div>
    </Modal>
  );
}

/**
 * The install row on a detail page: a chip for every target this is installed in, and a "Manage
 * installs" button that opens the dialog. The chips answer "where is it?" without opening anything;
 * the button is only needed to change the answer.
 *
 * `onChanged` runs once, when the dialog closes after a change — the page behind may reload then.
 */
export function InstallSummary({ kind, name, onChanged }) {
  const { data, loading, error, reload } = useApi(() => api.installStatus(kind, name), [kind, name]);
  const [open, setOpen] = useState(false);
  const [changed, setChanged] = useState(false);
  // Keep the last answer on screen while a reload is in flight, so the row does not flicker.
  if (!data && loading) return <Loading label="Checking installs…" />;
  if (!data && error) return <ErrorNote error={error} />;
  if (!data) return null;
  const installed = data.targets.filter((t) => isIn(t) && t.scope !== 'repo');
  const inRepos = {};
  for (const t of data.targets.filter((x) => x.scope === 'repo' && isIn(x))) (inRepos[t.repo] ??= []).push(t);
  const repoCount = Object.keys(inRepos).length;
  const homeTotal = data.targets.filter((t) => t.scope !== 'repo').length;
  const noun = kind === 'workflow' ? 'repos' : 'harnesses';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="eyebrow">Installed in</span>
      <span className="text-xs tabular-nums text-muted">
        {installed.length} of {homeTotal} {noun}{kind === 'skill' ? ` · ${repoCount} repo${repoCount === 1 ? '' : 's'}` : ''}
      </span>
      <div className="flex min-w-0 flex-1 basis-40 flex-wrap items-center gap-1.5">
        {installed.length === 0 && repoCount === 0
          ? <span className="text-sm text-muted">Not installed on this machine.</span>
          : installed.map((t) => (
            <HarnessChip key={t.id} harness={t.harness} label={kind === 'workflow' ? t.id : undefined}
              tone={t.state === 'outdated' ? 'warn' : 'ok'}
              title={`${t.label}: ${t.state === 'outdated' ? 'update pending' : 'installed'}\n${t.path}`} />
          ))}
        {Object.entries(inRepos).map(([repo, ts]) => (
          <RepoChip key={repo} repo={repo} harnesses={ts.map((t) => t.harness)} pending={ts.some((t) => t.state === 'outdated')} />
        ))}
      </div>
      <InstallMenu kind={kind} name={name} onManage={() => setOpen(true)} />
      {open && (
        <InstallModal kind={kind} name={name} status={data}
          onClose={() => { setOpen(false); reload(); if (changed) { setChanged(false); onChanged?.(); } }}
          onChanged={() => setChanged(true)} />
      )}
    </div>
  );
}

/** Opens the dialog from a list row. Where the item is installed is only read when it is clicked. */
export function InstallButton({ kind, name }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const open = async () => {
    setBusy(true); setErr('');
    try { setStatus(await api.installStatus(kind, name)); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="shrink-0">
      <button className="btn" disabled={busy} onClick={open} aria-label={`Manage installs of ${name}`}>{busy ? 'Checking…' : 'Manage installs'}</button>
      {err ? <p className="mt-1 text-xs text-bad">{err}</p> : null}
      {status ? <InstallModal kind={kind} name={name} status={status} onClose={() => setStatus(null)} /> : null}
    </div>
  );
}

/**
 * The "Install" button on a detail page. For a skill it opens a small menu: install on this machine
 * through the install manager, or download a package for one harness to hand to someone else.
 * Mods and workflows have no download, so for them it stays a single button that opens the manager.
 */
function InstallMenu({ kind, name, onManage }) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState('tar.gz');
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState(null);
  const anchor = useRef(null);
  const { data: exportsInfo } = useApi(() => (kind === 'skill' ? api.exportHarnesses() : Promise.resolve(null)), [kind]);

  if (kind !== 'skill') return <button className="btn btn-primary" onClick={onManage}>Manage installs</button>;

  const download = async (harness) => {
    setBusy(harness);
    setNote(null);
    try {
      const r = await api.downloadSkillExport(name, harness, format);
      setOpen(false);
      setNote({ ok: true, text: `Downloaded ${r.file}.`, items: r.warnings });
    } catch (err) {
      setOpen(false);
      setNote({ ok: false, text: err.message, items: err.problems ?? [] });
    } finally {
      setBusy(null);
    }
  };

  // Both the menu and the result note are drawn at the top level of the page (Popover), so the
  // cards below the button cannot paint over them.
  return (
    <>
      <button ref={anchor} className="btn btn-primary" aria-haspopup="menu" aria-expanded={open}
        onClick={() => { setNote(null); setOpen((v) => !v); }}>
        Install <span aria-hidden="true">▾</span>
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={288} label="Install options">
        <div role="menu">
          <button role="menuitem" className="w-full rounded px-3 py-2 text-left text-sm hover:bg-panel-hover"
            onClick={() => { setOpen(false); onManage(); }}>
            <div className="font-medium text-ink">Install on this machine…</div>
            <div className="text-xs text-muted">Pick harnesses and repos in the install manager.</div>
          </button>
          <div className="my-1 border-t border-hair" />
          <div className="flex items-center justify-between px-3 pt-1 pb-1">
            <span className="eyebrow">Download for</span>
            <select className="field !w-24 !py-1 text-[11px]" value={format} onChange={(e) => setFormat(e.target.value)} aria-label="Archive format">
              {(exportsInfo?.formats ?? ['tar.gz', 'zip']).map((f) => <option key={f} value={f}>.{f}</option>)}
            </select>
          </div>
          {(exportsInfo?.harnesses ?? []).map((h) => (
            <button key={h.id} role="menuitem" disabled={!!busy}
              className="flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-sm hover:bg-panel-hover disabled:opacity-50"
              title={h.dir ? `Unpacks into ${h.dir}` : 'A plain Agent Skills folder for any other tool'}
              onClick={() => download(h.id)}>
              <HarnessLogoBadge harness={h.id} />
              <span className="flex-1 text-ink">{h.label}</span>
              {busy === h.id ? <span className="text-xs text-muted">Packing…</span> : null}
            </button>
          ))}
        </div>
      </Popover>
      <Popover anchor={anchor} open={!!note} onClose={() => setNote(null)} width={320} label="Download result">
        {note ? (
          <div className={`text-xs ${note.ok ? 'text-ok' : 'text-bad'}`}>
            <div className="flex items-start justify-between gap-2">
              <span>{note.text}</span>
              <button className="text-muted" aria-label="Dismiss" onClick={() => setNote(null)}>×</button>
            </div>
            {note.items.length ? (
              <ul className={`mt-1 list-disc pl-4 ${note.ok ? 'text-warn' : ''}`}>
                {note.items.map((w) => <li key={w}>{w}</li>)}
              </ul>
            ) : null}
          </div>
        ) : null}
      </Popover>
    </>
  );
}
