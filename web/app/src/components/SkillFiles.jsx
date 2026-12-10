/**
 * SkillFiles — the ONE file browser/editor, used by both the Skills tab and the review queue.
 *
 * They had drifted apart: the Skills viewer rendered markdown and showed file sizes but was
 * read-only and knew nothing about the package layout; the review viewer could create, edit and
 * delete but showed every file as raw text. Each had something the other needed, and every future
 * fix would have had to be made twice — so this is one component with the differences expressed as
 * props rather than two implementations of the same idea.
 *
 * What is genuinely different between the two callers, and therefore a prop:
 *   - the SOURCE. Skills reads the live `.ai-shared/skills/<name>/`; review reads the STAGED draft.
 *   - whether it is writable. The live library is written by `ai:sync` after a merge, never here.
 *
 * Everything else — the tree, the ordering, what each directory is for, markdown rendering — is
 * shared, because there is no reason for them to differ and every reason for them not to.
 */

import { createContext, useContext, useEffect, useState } from 'react';
import Markdown from './Markdown.jsx';
import { Card, SectionTitle, Empty, Loading } from './ui.jsx';
import { CodeBlock, CodeEditor } from './Code.jsx';
import { lastChangedLabel, lastChangedTitle, lastChangedHint } from '../gitLabels.js';
import { revealAncestors, toggleCollapsed } from '../treeState.js';

export const DIR_PURPOSE = {
  tests: 'tests and their example answers. Required, because they are what let the skill be measured',
  references: 'additional documentation the procedure links to',
  scripts: 'executable code the procedure runs',
  templates: 'file templates the procedure fills in',
  assets: 'static files, like skeletons and boilerplate',
};

/** Required things first, then the optional directories in the order the guide introduces them. */
export const DIR_ORDER = ['tests', 'references', 'scripts', 'templates', 'assets'];

export function splitFrontmatter(text = '') {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m ? { frontmatter: m[1], body: text.slice(m[0].length) } : { frontmatter: null, body: text };
}

/**
 * Nest flat paths into a tree. Directories are taken from the caller as well as implied by file
 * paths, so a folder that exists but is EMPTY still appears — an empty `tests/` is exactly the
 * state a reviewer needs to see and act on, and it is invisible in a file walk.
 */
export function buildTree(files = [], dirs = []) {
  const root = { children: new Map(), files: [] };
  const dirNode = (path) => {
    let node = root;
    for (const seg of path.split('/')) {
      if (!node.children.has(seg)) node.children.set(seg, { children: new Map(), files: [] });
      node = node.children.get(seg);
    }
    return node;
  };
  for (const d of dirs) dirNode(d);
  for (const f of files) {
    const path = typeof f === 'string' ? f : f.path;
    // Absent for the staged draft, which is not in git at all — see lastChangedLabel.
    const lastChanged = typeof f === 'string' ? null : (f.lastChanged ?? null);
    const i = path.lastIndexOf('/');
    if (i === -1) root.files.push({ name: path, path, lastChanged });
    else dirNode(path.slice(0, i)).files.push({ name: path.slice(i + 1), path, lastChanged });
  }
  return root;
}

export function sortedChildren(node) {
  return [...node.children.entries()].sort(([a], [b]) => {
    const ia = DIR_ORDER.indexOf(a); const ib = DIR_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
}

/** Paths the workspace agent wrote in its last turn — a context rather than a prop so the recursive
 *  tree does not have to thread it through every level. Empty (null) outside the review workspace. */
const ChangedPaths = createContext(null);

function TreeFile({ f, depth, openPath, onOpen, onDelete }) {
  const active = openPath === f.path;
  const changed = useContext(ChangedPaths)?.has(f.path);
  return (
    <div className={`group flex items-center gap-1 rounded px-1 py-0.5 ${active ? 'bg-accent-soft' : 'hover:bg-hair/40'}`}
      style={{ paddingLeft: `${depth * 10 + 4}px` }}>
      {/* Clicking the open file again closes it — without this the viewer stays pinned to whatever
          was opened first and the selection can never be cleared. */}
      <button onClick={() => onOpen(active ? null : f.path)} title={lastChangedTitle(f.path, f.lastChanged)}
        className={`flex-1 truncate text-left font-mono text-[11px] ${active ? 'text-accent' : 'text-muted'}`}>
        {f.name}
      </button>
      {changed ? <span className="shrink-0 text-[9px] text-accent" title="Written by the agent in its last turn">●</span> : null}
      {onDelete && f.path !== 'SKILL.md' ? (
        <button onClick={() => onDelete(f.path, 'file')} title={`Delete ${f.path}`}
          className="text-[11px] text-muted opacity-0 transition-opacity hover:text-bad group-hover:opacity-100">×</button>
      ) : null}
    </div>
  );
}

function TreeDir({ name, path, node, depth, selectedDir, onSelectDir, openPath, onOpen, onDelete, collapsed, onToggle }) {
  const selected = selectedDir === path;
  const isCollapsed = collapsed.has(path);
  // Collapsing is separate from SELECTING: a folder you have chosen as the target for a new file
  // should still be closeable, and closing one must not silently move where the next file lands.
  // But the two only need separate controls where selection exists at all. A read-only tree (the
  // live library) passes no `onSelectDir`, so the name was a button that did nothing — clicking a
  // folder, the obvious way to close one, was a no-op, and only the 10px chevron worked.
  const selectable = typeof onSelectDir === 'function';
  const childCount = node.children.size + node.files.length;
  return (
    <div>
      <div className={`group flex items-center gap-1 rounded px-1 py-0.5 ${selected ? 'bg-accent-soft' : 'hover:bg-hair/40'}`}
        style={{ paddingLeft: `${depth * 10 + 4}px` }}>
        {/* A glyph this small needs padding to be a hit target; the negative margin keeps the row
            the same height it was. */}
        <button onClick={() => onToggle(path)} aria-label={isCollapsed ? `Expand ${path}` : `Collapse ${path}`}
          className="-my-0.5 shrink-0 px-1 py-1 text-[10px] text-muted transition-transform duration-200 hover:text-ink"
          style={{ transform: isCollapsed ? 'rotate(0deg)' : 'rotate(90deg)' }}>›</button>
        <button onClick={() => (selectable ? onSelectDir(selected ? '' : path) : onToggle(path))}
          title={selectable
            ? `${DIR_PURPOSE[path] || path}\nClick to target new files here; the arrow collapses.`
            : `${DIR_PURPOSE[path] || path}\nClick to ${isCollapsed ? 'expand' : 'collapse'}.`}
          className={`flex-1 truncate text-left font-mono text-[11px] ${selected ? 'text-accent' : 'text-ink'}`}>
          {name}/
        </button>
        {isCollapsed && childCount ? (
          <span className="shrink-0 text-[10px] text-muted opacity-60">{childCount}</span>
        ) : null}
        {onDelete ? (
          <button onClick={() => onDelete(path, 'directory')} title={`Delete ${path}/ and everything in it`}
            className="text-[11px] text-muted opacity-0 transition-opacity hover:text-bad group-hover:opacity-100">×</button>
        ) : null}
      </div>
      {!isCollapsed && sortedChildren(node).map(([child, childNode]) => (
        <TreeDir key={child} name={child} path={`${path}/${child}`} node={childNode} depth={depth + 1}
          selectedDir={selectedDir} onSelectDir={onSelectDir} openPath={openPath} onOpen={onOpen}
          onDelete={onDelete} collapsed={collapsed} onToggle={onToggle} />
      ))}
      {!isCollapsed && node.files.sort((a, b) => a.name.localeCompare(b.name)).map((f) => (
        <TreeFile key={f.path} f={f} depth={depth + 1} openPath={openPath} onOpen={onOpen} onDelete={onDelete} />
      ))}
    </div>
  );
}

/**
 * The viewer pane.
 *
 * TWO MODES FOR MARKDOWN, and the split is what makes line numbers honest.
 *
 *  - RAW (the default) shows the file exactly as it is on disk — frontmatter and body in ONE
 *    block, numbered 1..n. This is the mode you are in when you want to say "line 42", and it is
 *    the default because the Files tab is a file browser: the file is the subject.
 *  - PREVIEW renders the markdown and carries NO line numbers at all. Rendered prose has no rows
 *    to count — a wrapped paragraph is one source line over three rendered ones — so any gutter
 *    here would be invented. Not numbering it is the honest answer, not a missing feature.
 *
 * The frontmatter used to be split into its own bordered block above the rendered body, which put
 * a second numbered box inside the viewer and made the pane read as two nested editors. Raw mode
 * removes the need for it: the fences and the YAML are simply lines 1..n of the file, where they
 * actually are.
 *
 * Editing is always raw for the same reason it always was — you cannot edit rendered output.
 */
function Viewer({ path, content, loading, error, editing, onChange, preview }) {
  if (!path) return <Empty>Pick a file to view it.</Empty>;
  if (loading) return <Loading label="Loading…" />;
  if (error) return <CodeBlock max="max-h-40" tone="text-bad">{String(error.message || error)}</CodeBlock>;

  if (editing) return <CodeEditor value={content} onChange={onChange} rows={26} />;
  // Non-markdown (scripts, YAML, fixtures) is always raw — there is nothing to preview, and
  // rendering a shell script as prose would mangle it.
  if (!path.endsWith('.md') || !preview) return <CodeBlock>{content}</CodeBlock>;

  const { frontmatter, body } = splitFrontmatter(content || '');
  return (
    <div className="max-h-[34rem] overflow-auto rounded-lg border border-hair bg-bg p-4">
      {/* Frontmatter is YAML, not prose: rendering it as markdown would lose the structure that
          matters, so preview keeps it literal — but plainly, with no gutter and no second box. */}
      {frontmatter ? (
        <pre className="mb-3 overflow-auto rounded-lg border border-hair bg-panel p-2.5 font-mono text-[11px] leading-relaxed text-muted whitespace-pre">{frontmatter}</pre>
      ) : null}
      <Markdown size="doc">{body}</Markdown>
    </div>
  );
}

/**
 * @param {object}   p
 * @param {string}   p.rootName      the skill's folder — the tree's root, so the package shape is visible
 * @param {Array}    p.files         string paths, or { path, lastChanged }
 * @param {string[]} p.dirs          directories, including empty ones
 * @param {string}   p.openPath      currently open file
 * @param {object}   p.file          { content, loading, error } for openPath
 * @param {function} p.onOpen        (path|null) — null closes
 * Editing is enabled only when the write callbacks are supplied. The live library has none: it is
 * written by `ai:sync` after a merge, never from here.
 */
export default function SkillFiles({
  rootName, files = [], dirs = [], openPath, file = {}, onOpen,
  onSave, onCreateDir, onDelete, selectedDir = '', onSelectDir, footer, headerInfo,
  // Review workspace only (all optional, so the Skills page is unchanged):
  //   live          { path, content } — a file the agent is writing right now, shown as it streams
  //   locked        the agent is working: editing is paused so the two cannot overwrite each other
  //   changedPaths  Set of paths the agent wrote in its last turn, marked in the tree
  //   aside         a third column (the agent chat)
  //   onEditingChange  told when the editor opens/closes, so the chat can wait for a save
  live = null, locked = false, changedPaths = null, aside = null, onEditingChange,
}) {
  const [editing, setEditing] = useState(false);
  // RAW by default: this is a file browser, so the file as it is on disk is the subject.
  const [preview, setPreview] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const [creating, setCreating] = useState(null);
  const [newName, setNewName] = useState('');
  // Collapsed rather than expanded state — see treeState.js for why, and for why revealing the
  // open file's ancestors is an EFFECT rather than something derived on every render.
  const [collapsed, setCollapsed] = useState(() => new Set());
  const toggle = (path) => setCollapsed((prev) => toggleCollapsed(prev, path));
  useEffect(() => { setCollapsed((prev) => revealAncestors(prev, openPath)); }, [openPath]);

  const writable = typeof onSave === 'function';
  const tree = buildTree(files, dirs);
  // The open file's git answer, looked up from the same list the tree is built from rather than
  // fetched again — one source, so the header and the tooltip cannot disagree.
  const openLastChanged = openPath
    ? (files.find((f) => (typeof f === 'string' ? f : f.path) === openPath)?.lastChanged ?? null)
    : null;
  const liveHere = live && openPath && live.path === openPath;
  const content = editing ? draft : liveHere ? live.content : (file.content ?? '');
  useEffect(() => { onEditingChange?.(editing); }, [editing, onEditingChange]);

  const startEdit = () => { setDraft(file.content ?? ''); setEditing(true); setSaved(false); setErr(''); };

  const cancel = () => { setEditing(false); setDraft(''); };

  const save = async () => {
    setBusy(true); setErr('');
    try { await onSave(openPath, draft); setEditing(false); setSaved(true); }
    catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const submitNew = async () => {
    const name = newName.trim();
    if (!name) return;
    const full = selectedDir ? `${selectedDir}/${name}` : name;
    setErr('');
    try {
      if (creating === 'dir') { await onCreateDir(full); onSelectDir?.(full); }
      else { onOpen(full); setDraft(''); setEditing(true); setSaved(false); }
      // Only on success. A rejected name leaves the form open with the text still in it, so the
      // user can correct it rather than retyping from scratch.
      setCreating(null); setNewName('');
    } catch (e) { setErr(e.message); }
  };

  return (
    <ChangedPaths.Provider value={changedPaths}>
    <div className={`grid grid-cols-1 gap-4 ${aside ? 'lg:grid-cols-[220px_minmax(0,1fr)_minmax(320px,400px)]' : 'md:grid-cols-[260px_1fr]'}`}>
      <Card className="min-w-0">
        <SectionTitle info={headerInfo}>Package</SectionTitle>
        <div className="mt-2">
          <button onClick={() => onSelectDir?.('')}
            className={`w-full truncate rounded px-1 py-0.5 text-left font-mono text-[11px] ${selectedDir === '' ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-hair/40'}`}>
            {rootName}/
          </button>
          {sortedChildren(tree).map(([name, node]) => (
            <TreeDir key={name} name={name} path={name} node={node} depth={1}
              selectedDir={selectedDir} onSelectDir={onSelectDir}
              openPath={openPath} onOpen={onOpen} onDelete={onDelete}
              collapsed={collapsed} onToggle={toggle} />
          ))}
          {tree.files.sort((a, b) => a.name.localeCompare(b.name)).map((f) => (
            <TreeFile key={f.path} f={f} depth={1} openPath={openPath} onOpen={onOpen} onDelete={onDelete} />
          ))}
          {!files.length && !dirs.length ? <Empty>empty</Empty> : null}
        </div>

        {writable ? (
          <div className="mt-3 border-t border-hair pt-2">
            {creating ? (
              <div className="space-y-1">
                <span className="text-[10px] text-muted">
                  New {creating} in <span className="font-mono">{selectedDir || rootName}/</span>
                </span>
                <input className="field font-mono !text-[11px]" autoFocus value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submitNew(); if (e.key === 'Escape') setCreating(null); }}
                  placeholder={creating === 'dir' ? (selectedDir ? 'fixtures' : 'tests') : 'my-test.md'} />
                {/* Said BEFORE they type, not after the server rejects it. At the root only the
                    package's own directories are legal; nesting is allowed under tests/. */}
                {creating === 'dir' && !selectedDir ? (
                  <p className="text-[10px] text-muted">
                    At the root, only: {DIR_ORDER.join(', ')}. Select a folder first to nest inside it.
                  </p>
                ) : null}
                <div className="flex gap-1">
                  <button className="btn !py-0.5 !text-[11px]" onClick={submitNew}>Create</button>
                  <button className="btn !py-0.5 !text-[11px]" onClick={() => setCreating(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div className="flex gap-1">
                <button className="btn flex-1 !py-1 !text-[11px]" onClick={() => { setCreating('file'); setNewName(''); setErr(''); }}>+ File</button>
                <button className="btn flex-1 !py-1 !text-[11px]" onClick={() => { setCreating('dir'); setNewName(''); setErr(''); }}>+ Folder</button>
              </div>
            )}
            {/* Errors render HERE, next to the form that caused them. They used to appear in the
                viewer pane on the right, so a rejected folder name looked like nothing happening:
                the form stayed open, no feedback arrived where the user was looking. */}
            {err ? <p className="mt-2 text-[11px] text-bad">{err}</p> : null}
            {footer}
          </div>
        ) : footer ? <div className="mt-3 border-t border-hair pt-2">{footer}</div> : null}
      </Card>

      {/* min-w-0 is load-bearing. A grid item defaults to min-width:auto, so this pane refuses to
          shrink below its widest unwrapped line — a long frontmatter description made it 3900px
          wide at every viewport and pushed the page into horizontal scroll. With min-w-0 the track
          honours 1fr and the overflow-auto containers inside do the scrolling, which is what they
          are there for. */}
      <Card className="min-w-0">
        {openPath ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <span className="block truncate font-mono text-xs text-ink" title={openPath}>{openPath}</span>
              {/* Rendered only when git actually has an answer. The staged draft in the review
                  queue is not in a repo, so this row is simply absent there rather than reading
                  "unknown" — an empty field and an unanswerable one look identical, and only one
                  of them is a gap somebody should act on. */}
              {lastChangedLabel(openLastChanged) ? (
                <span className={`block truncate text-[10px] ${openLastChanged.uncommitted ? 'text-warn' : 'text-muted'}`}
                  title={lastChangedHint(openLastChanged)}>
                  Last changed {lastChangedLabel(openLastChanged)}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {/* Only for markdown, and only when not editing: there is nothing to preview for a
                  shell script, and an editor is raw by necessity. */}
              {openPath.endsWith('.md') && !editing ? (
                <div className="flex overflow-hidden rounded-pill border border-hair text-[11px]">
                  {[['Raw', false], ['Preview', true]].map(([label, v]) => (
                    <button key={label} onClick={() => setPreview(v)}
                      className={`px-2.5 py-1 transition-colors ${preview === v ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink'}`}>
                      {label}
                    </button>
                  ))}
                </div>
              ) : null}
            {liveHere ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-accent">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                {live.done ? 'written, saves when the agent finishes its turn' : 'the agent is writing this file…'}
              </span>
            ) : writable && locked && !editing ? (
              <span className="text-[11px] text-muted">editing paused while the agent works</span>
            ) : writable ? (
              <div className="flex items-center gap-2">
                {!editing ? <button className="btn !py-1" onClick={startEdit}>Edit</button> : (
                  <>
                    <button className="btn btn-primary !py-1" disabled={busy || draft === (file.content ?? '')} onClick={save}>
                      {busy ? 'saving…' : 'Save'}
                    </button>
                    <button className="btn !py-1" disabled={busy} onClick={cancel}>Cancel</button>
                  </>
                )}
              </div>
            ) : null}
            </div>
          </div>
        ) : null}
        <div className={openPath ? 'mt-2' : ''}>
          <Viewer path={openPath} content={content} loading={liveHere ? false : file.loading} error={liveHere ? null : file.error}
            editing={editing} onChange={setDraft} preview={liveHere ? false : preview} />
        </div>
        {saved ? (
          <p className="mt-2 text-[11px] text-warn">
            Saved to the draft. The gate results still show the old version, so re-run them to see
            the effect.
          </p>
        ) : null}
        {err ? <p className="mt-2 text-xs text-bad">{err}</p> : null}
      </Card>
      {aside}
    </div>
    </ChangedPaths.Provider>
  );
}
