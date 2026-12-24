import { useEffect, useRef, useState } from 'react';
import { describeOverlap } from '../evalTerms.js';
import { useSearchParams } from 'react-router-dom';
import { useUrlState, useUrlStates } from '../hooks/useUrlState.js';
import { explainScore } from '../scoreTerms.js';
import { api } from '../api.js';
import { Pager } from '../components/Pager.jsx';
import { useApi } from '../useApi.js';
import { Card, Pill, Empty, Loading, ErrorNote, SectionTitle, Stat, Modal } from '../components/ui.jsx';
import { HealthStrip } from '../components/HealthStrip.jsx';
import Markdown from '../components/Markdown.jsx';
import SkillFiles from '../components/SkillFiles.jsx';
import { CANDIDATE_TERMS, WORK_TYPE_TERMS, sourceLabel, DROP_TERMS } from '../reviewTerms.js';
import { GateSection, CheckRow } from '../components/GateBreakdown.jsx';
import { ConfirmRunModal } from '../components/Tier3Run.jsx';
import { prettyReply, parseStreamingReply } from '../replyText.js';
import { SearchBox } from '../components/SearchBox.jsx';
import { searchItems, schemaOf } from '../search.js';
import { skillRecord, skillSchema, useSkillCatalog } from '../skillSearch.js';
import { formatTimestamp } from '../time.js';
import { CandidateChips, CanaryNote, candidateMode } from '../components/LibraryLifecycle.jsx';
import { LibraryProposals } from '../components/LibraryProposals.jsx';
import { ExploredRepos } from '../components/ExploredRepos.jsx';
import { PlacementCard, WaiverModal } from '../components/Placement.jsx';
import { DraftNeeds, NotAgentTestedBadge } from '../components/SkillFacts.jsx';

const TONE = { awaiting_review: 'accent', approved: 'ok', rejected: 'bad', failed: 'bad', gated: 'warn', superseded: 'muted' };

/**
 * The list row. Deliberately has NO action buttons.
 *
 * Approving a skill is the moment it becomes real, and it was previously one click from a list that
 * showed a score and nothing else — no gate breakdown, no sight of what failed, no indication that
 * "Structure gate 96/100" is a structural score saying nothing about whether the skill works. A decision
 * that consequential should require having looked. The row opens the detail view; every action
 * lives there, next to the evidence for it.
 */
function CandidateCard({ c, onOpen }) {
  const g = c.gateResult;
  return (
    <Card hover>
      <button className="w-full text-left" onClick={() => onOpen(c.id)}>
        <div className="flex items-center justify-between">
          <strong className="text-ink">{c.skillName}</strong>
          <span title={CANDIDATE_TERMS[c.status] ? `${CANDIDATE_TERMS[c.status].short}\n\n${CANDIDATE_TERMS[c.status].long}` : 'Where this draft is in the review process.'}>
            <Pill tone={CANDIDATE_TERMS[c.status]?.tone || TONE[c.status] || 'muted'}>{c.status}</Pill>
          </span>
        </div>
        <CandidateChips c={c} />
        {c.approval?.withoutAgentTest ? <div className="mt-1"><Pill tone="warn" title={c.approval.reason}>approved without an agent test</Pill></div> : null}
        <div className="mt-2 text-sm text-muted">
          {g ? `Structure ${g.structureScore}/100 · free checks ${g.overallPass ? 'pass' : 'FAIL'}` : 'not checked yet'}
          <DuplicateNote gateResult={g} />
        </div>
        <div className="mt-2 text-xs text-accent">Open review →</div>
      </button>
    </Card>
  );
}

/**
 * One gate family through the SHARED breakdown (components/GateBreakdown.jsx) — the same cards,
 * rows, and "What was checked / To pass" wording the Skills Tests tab renders. The two pages had
 * drifted: this one had findings and re-run actions, that one had per-check explanations, and each
 * needed what the other had.
 *
 * `pass === null` is NOT a pass — it is a check that has not run (Tier 3 before anyone spends).
 * CheckRow renders those open with their guidance, because bucketing them with the passes once
 * rendered "all pass" on a skill no agent had ever measured.
 */
function GateFamily({ n, g, onRecheck, rechecking, children }) {
  const failed = g.rows.filter((r) => r.pass === false);
  const notRun = g.rows.filter((r) => r.pass === null);
  const passed = g.rows.filter((r) => r.pass === true);
  const tone = failed.length ? 'bad' : notRun.length ? 'warn' : passed.length ? 'ok' : 'muted';
  const summary = g.rows.length === 0 ? 'no checks'
    : failed.length ? `${failed.length} failing`
      : notRun.length ? `${notRun.length} not run`
        : 'all pass';
  const row = (r) => (
    <CheckRow key={r.id} pass={r.pass} label={r.label.replace(/^(Gate \d+|Gate [A-Z]|Advisory) — /, '')}
      badge={r.advisory ? 'advisory' : null} findings={r.findings}
      how={r.how} expected={r.pass === false || r.pass === null ? r.expected : null}
      fix={r.pass === false || r.pass === null ? r.fix : null}
      sub={r.criteria?.length && r.pass === false
        ? r.criteria.filter((c) => c.score < 2).map((c) => `${c.label.split('—')[0].trim()} ${c.score}/2`).join(' · ')
        : null} />
  );
  return (
    <GateSection n={n} title={g.title} asks={g.tests} doesNotProve={g.proves}
      result={summary} resultTone={tone}
      actions={onRecheck ? (
        <button className="btn !py-0.5 !text-[11px]" disabled={rechecking} onClick={onRecheck}
          title="Runs the free checks again. They all run together, so this refreshes every card. It is instant and costs nothing.">
          {rechecking ? '…' : 'Re-check'}
        </button>
      ) : null}>
      <div className="space-y-1">
        {failed.map(row)}
        {/* Not-run checks stay expanded beside the failures. Folding them away would hide the one
            thing standing between this skill and approval. */}
        {notRun.map(row)}
        {passed.map(row)}
      </div>
      {children}
    </GateSection>
  );
}
/**
 * The STAGED draft, editable. Same browser as the Skills tab — the difference is the source and
 * that write callbacks are supplied here, because a draft is the thing under review.
 *
 * Writes reach the staged copy only. The library is the canonical source and is written by
 * the merge step after approval, so nothing typed here reaches the library without a human
 * approving it. The server re-checks every path against the same allowlist authoring uses; this UI
 * is a convenience, the allowlist is the boundary.
 */
/**
 * FILES & AGENT — the staged draft and an agent that edits it, in one place.
 *
 * Replaced two tabs (Files, "Author with an agent"), 2026-09-25. The chat used to PROPOSE files
 * behind an explicit Apply; here the agent's files are written when its turn ends and the editor
 * fills in live while it writes (the reply is decoded as it streams — replyText.js). The Apply
 * step's job is done by UNDO instead: the server snapshots every path before writing, and the most
 * recent turn can be reverted. Nothing here is live until the skill is approved and merged.
 *
 * The agent and the editor never write at once: the chat waits while a file is open for editing,
 * and editing is paused while the agent works.
 */
function WorkspaceTab({ candidate, version, onChanged, onReading }) {
  // `version` is the review hash an approval is sent with. The files are read again whenever it changes,
  // so what is shown here is never older than what would be approved.
  const { data, loading, error, reload: reloadFiles } = useApi(() => api.candidateFiles(candidate.id), [candidate.id, version]);
  // Survives the reload a delete or save triggers, and makes "this file, in this draft" linkable.
  const [{ file: openPath, dir: selectedDir }, patchUrl] = useUrlStates({ file: '', dir: '' });
  const setOpenPath = (v) => patchUrl({ file: v || '' });
  const setSelectedDir = (v) => patchUrl({ dir: v || '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const file = useApi(
    () => (openPath ? api.candidateFile(candidate.id, openPath).catch(() => ({ content: '' })) : Promise.resolve({ content: '' })),
    [candidate.id, openPath, version],
  );
  const reading = loading || file.loading;
  useEffect(() => { onReading?.(reading); return () => onReading?.(false); }, [reading]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── agent state ──
  const [history, setHistory] = useState([]); // {role, content, files?, undoId?, gates?, undone?}
  const [input, setInput] = useState('');
  const [run, setRun] = useState(null); // { startedAt, timeoutMs, provider } while the agent works
  const [stream, setStream] = useState('');
  const [steps, setSteps] = useState([]); // tool calls / status lines of the current turn
  const [changed, setChanged] = useState(null);
  const [editing, setEditing] = useState(false);
  const [chatErr, setChatErr] = useState('');
  const [now, setNow] = useState(Date.now());
  const refresh = useRef(null);
  refresh.current = () => { reloadFiles(); file.reload?.(); };
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    const es = new EventSource(`/api/candidates/${candidate.id}/chat/stream`);
    const on = (name, fn) => es.addEventListener(name, (m) => fn(JSON.parse(m.data)));
    on('started', (d) => {
      setRun({ startedAt: Date.parse(d.startedAt), timeoutMs: d.timeoutMs, provider: d.provider });
      setStream(''); setSteps([]); setChatErr('');
      // A page that joined mid-turn (reload) has no record of the question; the replay supplies it.
      if (d.replayed && d.message) setHistory((h) => (h.length ? h : [{ role: 'user', content: d.message }]));
    });
    on('progress', (d) => {
      if (d.kind === 'text') setStream((t) => t + d.text);
      else if (d.kind === 'line') setStream((t) => `${t}${d.text}\n`);
      else if (d.kind === 'tool' || d.kind === 'status') setSteps((x) => [...x, d]);
    });
    on('turn', (d) => {
      setRun(null); setStream(''); setSteps([]);
      setHistory((h) => [...h, { role: 'assistant', content: d.reply, files: d.files || [], undoId: d.undoId, gates: d.gates }]);
      setChanged(d.files?.length ? new Set(d.files.map((f) => f.path)) : null);
      refresh.current?.();
      if (!d.replayed && d.files?.length) onChangedRef.current?.();
    });
    on('failed', (d) => { setRun(null); setStream(''); setSteps([]); setChatErr(d.error || 'the turn failed'); });
    return () => es.close();
  }, [candidate.id]);

  useEffect(() => {
    if (!run) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [run]);

  // The file the agent is writing right now: the last one in the stream. Opened automatically, so
  // the editor shows it filling in.
  const parsed = run ? parseStreamingReply(stream) : null;
  const liveFile = parsed?.files?.length ? parsed.files[parsed.files.length - 1] : null;
  useEffect(() => { if (liveFile?.path && liveFile.path !== openPath) setOpenPath(liveFile.path); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveFile?.path]);

  // Only the first time: a later read must not unmount an edit in progress.
  if (loading && !data) return <Loading label="Loading files…" />;
  if (error) return <ErrorNote error={error} />;

  const save = async (path, content) => {
    await api.saveCandidateFile(candidate.id, path, content);
    reloadFiles(); file.reload?.(); onChanged?.();
  };
  const createDir = async (path) => { await api.createCandidateDir(candidate.id, path); reloadFiles(); };
  const remove = async (path, kind) => {
    const msg = kind === 'directory'
      ? `Delete ${path}/ and every file inside it? This cannot be undone.`
      : `Delete ${path}?`;
    if (!window.confirm(msg)) return;
    await api.deleteCandidatePath(candidate.id, path);
    if (openPath === path || openPath?.startsWith(`${path}/`)) setOpenPath(null);
    if (selectedDir === path || selectedDir.startsWith(`${path}/`)) setSelectedDir('');
    reloadFiles(); onChanged?.();
  };

  const send = async () => {
    const message = input.trim();
    if (!message || run || editing) return;
    setChatErr('');
    const prior = history.map(({ role, content }) => ({ role, content }));
    setHistory((h) => [...h, { role: 'user', content: message }]);
    setInput('');
    try { await api.skillChat(candidate.id, prior, message); } catch (e) { setChatErr(e.message); }
  };

  // Only the most recent un-undone turn can be undone: reverting an older one would silently throw
  // away what later turns (or your own edits) wrote on top of it.
  const lastUndoable = [...history].reverse().find((m) => m.role === 'assistant' && m.undoId && !m.undone);
  const undo = async (turn) => {
    setChatErr('');
    try {
      await api.chatUndo(candidate.id, turn.undoId);
      setHistory((h) => h.map((m) => (m === turn ? { ...m, undone: true } : m)));
      setChanged(null);
      refresh.current?.(); onChanged?.();
    } catch (e) { setChatErr(e.message); }
  };

  // Driven by the GATE, not by a file existing under tests/. A scaffolded template IS a file there
  // that Tests gate deliberately does not count, so keying off the file would make this disappear the
  // moment the button was pressed while the gate still failed.
  const testsGate = (candidate.gateResult?.rows ?? []).find((r) => r.id === 'tests');
  const testsSatisfied = testsGate ? testsGate.pass === true
    : (data.files ?? []).some((f) => f.startsWith('tests/') && f.endsWith('.md'));
  const hasTemplate = (testsGate?.templateCount ?? 0) > 0;

  const footer = !testsSatisfied ? (
    <div className="mt-2">
      <p className="text-[11px] text-warn">
        {hasTemplate
          ? 'The starter test is still a template. Replace every <placeholder> before it counts.'
          : 'No test yet. Without one, this draft cannot pass its checks or be measured.'}
      </p>
      {!hasTemplate ? (
        <>
          <button className="btn mt-1 w-full !py-1 !text-[11px]" disabled={busy || !!run}
            onClick={async () => {
              setBusy(true); setErr('');
              try { const { path } = await api.scaffoldTest(candidate.id); reloadFiles(); setOpenPath(path); }
              catch (e) { setErr(e.message); } finally { setBusy(false); }
            }}>
            {busy ? 'creating…' : 'Create a starter test'}
          </button>
          <p className="mt-1 text-[10px] text-muted">
            Creates tests/{candidate.skillName}.md from a template that explains how to fill it in. It
            does not count as a test until you replace every &lt;placeholder&gt;.
          </p>
        </>
      ) : null}
      {err ? <p className="mt-1 text-[11px] text-bad">{err}</p> : null}
    </div>
  ) : null;

  const elapsed = run ? now - run.startedAt : 0;
  const lost = run && run.timeoutMs && elapsed > run.timeoutMs + 60_000;

  const chat = (
    <Card className="flex min-w-0 flex-col lg:h-[40rem]">
      <SectionTitle info="Uses the agent tool picked in Settings, the same one that writes drafts. Every message you send is a paid model call.">
        Agent
      </SectionTitle>
      <p className="mt-1 text-[11px] text-muted">
        It can see the request, the files, and which checks are failing. When it finishes a reply, the
        files it wrote are saved to the draft and the checks run again. Don't like the result? Undo its
        last turn.
      </p>

      <div className="mt-3 min-h-[12rem] flex-1 space-y-2 overflow-y-auto">
        {!history.length && !run ? (
          <Empty>Ask for what you want. For example: &ldquo;write the test&rdquo;, &ldquo;why is the rubric failing&rdquo;, or &ldquo;tighten the triggers&rdquo;.</Empty>
        ) : history.map((m, i) => (
          <div key={i} className={m.role === 'user' ? 'text-right' : ''}>
            <div className={`inline-block max-w-[90%] whitespace-pre-wrap rounded-lg px-3 py-2 text-left text-xs ${m.role === 'user' ? 'bg-accent-soft text-accent' : 'bg-hair/40 text-ink'}`}>
              {m.content}
              {m.files?.length ? (
                <div className="mt-2 border-t border-hair pt-1.5 text-[11px] text-muted">
                  {m.undone ? 'Undone: ' : 'Wrote '}
                  {m.files.map((f, j) => (
                    <button key={f.path} className="font-mono text-accent hover:underline" onClick={() => setOpenPath(f.path)}>
                      {j ? ', ' : ''}{f.path}{f.created ? ' (new)' : ''}
                    </button>
                  ))}
                  {m.gates && !m.undone ? <span> · {m.gates.failing} check(s) failing now</span> : null}
                  {m === lastUndoable && !run ? (
                    <button className="btn ml-2 !px-2 !py-0.5 !text-[10px]" onClick={() => undo(m)}>Undo this turn</button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ))}
        {run ? (
          <div>
            <div className="inline-block max-w-[90%] whitespace-pre-wrap rounded-lg bg-hair/40 px-3 py-2 text-left text-xs text-ink">
              {parsed?.reply || <span className="text-muted">thinking…</span>}
              {liveFile ? (
                <div className="mt-2 border-t border-hair pt-1.5 text-[11px] text-accent">
                  writing {liveFile.path}… {parsed.files.length > 1 ? `(${parsed.files.length} files)` : ''}
                </div>
              ) : null}
            </div>
            {steps.length ? (
              <div className="mt-1 space-y-0.5 font-mono text-[10px] text-muted">
                {steps.slice(-4).map((e, i) => <div key={i}>{e.kind === 'tool' ? `→ ${e.name} ${e.detail}` : `• ${e.text}`}</div>)}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {run ? (
        <p className="mt-2 tabular-nums text-[11px] text-muted">
          {lost
            ? <span className="text-warn">No reply after the {fmtClock(run.timeoutMs)} time limit. The turn was probably lost (restarting the hub stops it). Send it again.</span>
            : <>Working · {fmtClock(elapsed)}{run.timeoutMs ? ` / ${fmtClock(run.timeoutMs)}` : ''} · {run.provider}</>}
        </p>
      ) : null}
      {chatErr ? <p className="mt-2 rounded-md bg-bad-soft p-2 text-xs text-bad">{chatErr}</p> : null}
      {editing ? <p className="mt-2 text-[11px] text-warn">Save or cancel your edit first. The agent writes to the same files.</p> : null}

      <div className="mt-2 flex gap-2">
        <textarea className="field flex-1 text-xs" rows={2} value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
          placeholder="Ask for a change… (Cmd/Ctrl+Enter to send)" />
        <button className="btn btn-primary" disabled={(!!run && !lost) || editing || !input.trim()} onClick={send}>Send</button>
      </div>
    </Card>
  );

  return (
    <SkillFiles
      rootName={data.skillName || candidate.skillName}
      files={data.files ?? []} dirs={data.dirs ?? []}
      openPath={openPath} onOpen={setOpenPath}
      file={{ content: file.data?.content, loading: file.loading, error: file.error }}
      selectedDir={selectedDir} onSelectDir={setSelectedDir}
      onSave={save} onCreateDir={createDir} onDelete={remove}
      footer={footer}
      headerInfo="The draft under review, kept apart from the installed skills. Nothing here goes live until the skill is approved and merged."
      live={liveFile && !lost ? { path: liveFile.path, content: liveFile.content, done: liveFile.done } : null}
      locked={!!run && !lost}
      changedPaths={changed}
      onEditingChange={setEditing}
      aside={chat}
    />
  );
}

/** Magic wand (lucide "wand-sparkles", ISC). Inline: the app ships no icon library. */
function WandIcon({ className = 'h-4 w-4' }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" />
      <path d="m14 7 3 3" /><path d="M5 6v4" /><path d="M19 14v4" /><path d="M10 2v2" /><path d="M7 8H3" /><path d="M21 16h-4" /><path d="M11 3H9" />
    </svg>
  );
}

const fmtClock = (ms) => {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

/** Append one progress event, merging streamed text into the entry before it. */
function appendLog(log, p) {
  const last = log[log.length - 1];
  if ((p.kind === 'text' || p.kind === 'thinking') && last?.kind === p.kind) {
    return [...log.slice(0, -1), { ...last, text: last.text + p.text }];
  }
  return [...log, p];
}

/** The live log of one run: stage lines, tool calls, and the agent's text as it is written. */
function RunLog({ log }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [log]);
  if (!log.length) return null;
  return (
    <div ref={ref} className="mt-2 max-h-72 space-y-1 overflow-y-auto rounded-md bg-hair/40 p-2 font-mono text-[11px] leading-relaxed">
      {log.map((e, i) => {
        if (e.kind === 'tool') return <div key={i} className="text-accent">→ {e.name} <span className="text-muted">{e.detail}</span></div>;
        if (e.kind === 'status') return <div key={i} className="text-ink">• {e.text}</div>;
        if (e.kind === 'thinking') return <div key={i} className="whitespace-pre-wrap italic text-muted">{e.text.length > 600 ? `…${e.text.slice(-600)}` : e.text}</div>;
        // text (Claude) and line (Kiro): what the agent is writing, decoded for reading.
        return <div key={i} className="whitespace-pre-wrap break-words text-muted">{prettyReply(e.text)}</div>;
      })}
    </div>
  );
}

/**
 * Hand the failing checks to the authoring model and let it revise the staged draft.
 *
 * It re-runs the gates afterwards and reports failures before AND after, because a revision that
 * made things worse must read as worse — "the model said it fixed it" is not evidence. The staged
 * copy is overwritten either way; the candidate's branch holds the prior revision.
 *
 * One action for failing checks: Auto-fix. The "details" toggle shows the EXACT messages the run
 * will send (fetched from the same builder the run uses), not a paraphrase — the copy-paste fix
 * brief it replaced was a different prompt, for a different agent.
 *
 * LIVE: the panel listens to the candidate's run stream from mount (the server replays a run in
 * progress, so a reload rejoins it) and shows elapsed time against the server's own limit, the
 * agent's tool calls and text, and the error when one comes. A spinner alone said nothing — and
 * on a real failed run it spun forever, because the failure had been published before the page
 * connected.
 */
function AutoFixPanel({ candidate, failCount, onDone }) {
  const [run, setRun] = useState(null); // { startedAt, timeoutMs, provider } while running
  const [log, setLog] = useState([]);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [now, setNow] = useState(Date.now());
  const [showPrompt, setShowPrompt] = useState(false);
  const [prompt, setPrompt] = useState(null); // null | { messages } | { error }
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const es = new EventSource(`/api/candidates/${candidate.id}/stream`);
    const on = (name, fn) => es.addEventListener(name, (m) => fn(JSON.parse(m.data)));
    on('started', (d) => { setRun({ startedAt: Date.parse(d.startedAt), timeoutMs: d.timeoutMs, provider: d.provider }); setLog([]); setResult(null); setErr(''); });
    on('phase', (d) => setLog((l) => appendLog(l, { kind: 'status', text: d.detail })));
    on('progress', (d) => { const { replayed, ...p } = d; setLog((l) => appendLog(l, p)); });
    on('autofixed', (d) => { setRun(null); setResult(d); setPrompt(null); if (!d.replayed) onDoneRef.current?.(); });
    on('done', (d) => { setRun(null); if (!d.replayed) onDoneRef.current?.(); });
    on('failed', (d) => { setRun(null); setErr(d.error || 'the run failed'); });
    return () => es.close();
  }, [candidate.id]);

  useEffect(() => {
    if (!run) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [run]);

  const start = async () => {
    setErr(''); setResult(null);
    try { await api.autofix(candidate.id); } catch (e) { setErr(e.message); }
  };

  const togglePrompt = async () => {
    const next = !showPrompt;
    setShowPrompt(next);
    if (next && !prompt) {
      try { setPrompt(await api.autofixPrompt(candidate.id)); } catch (e) { setPrompt({ error: e.message }); }
    }
  };

  const elapsed = run ? now - run.startedAt : 0;
  // Past the server's own limit (plus grace for the gate re-run), with no outcome: the run was lost
  // — most often a hub restart, which kills the child and forgets the stream.
  const lost = run && run.timeoutMs && elapsed > run.timeoutMs + 60_000;
  const running = Boolean(run) && !lost;
  const r = result;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm text-ink">{failCount} check{failCount === 1 ? '' : 's'} failing</div>
          <p className="mt-0.5 text-[11px] text-muted">
            Has a model edit the <strong>draft only</strong>, then runs the checks again and shows what
            really changed. This is a paid model call.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {running ? (
            <span className="tabular-nums text-xs text-muted" title="Time so far / the time limit for this model call">
              {fmtClock(elapsed)}{run.timeoutMs ? ` / ${fmtClock(run.timeoutMs)}` : ''} · {run.provider}
            </span>
          ) : null}
          <button className="btn btn-lg btn-magic" disabled={running} onClick={start}>
            <WandIcon className={`h-4 w-4 ${running ? 'animate-pulse' : ''}`} />
            {running ? 'Fixing…' : 'Auto-fix'}
          </button>
        </div>
      </div>

      {running && !log.length ? <p className="mt-2 text-xs text-muted">Starting the agent…</p> : null}
      {(running || err || r) ? <RunLog log={log} /> : null}
      {lost ? (
        <p className="mt-2 text-xs text-warn">
          Still no result after {fmtClock(elapsed)}, which is past the {fmtClock(run.timeoutMs)} time
          limit. The run was probably lost (restarting the hub stops it). You can start it again.
        </p>
      ) : null}

      <button className="mt-2 text-xs text-accent" onClick={togglePrompt}>
        {showPrompt ? '▾ Hide' : '▸ Show'} what the agent will be sent
      </button>
      {showPrompt ? (
        prompt == null ? <p className="mt-2 text-xs text-muted">Loading…</p>
          : prompt.error ? <p className="mt-2 text-xs text-bad">{prompt.error}</p>
            : (
              <div className="mt-2 space-y-2">
                {(prompt.messages || []).map((m, i) => (
                  <div key={i}>
                    <div className="eyebrow mb-1">{m.role}</div>
                    <pre className="max-h-80 overflow-auto rounded bg-hair/40 p-2 text-[11px] leading-relaxed whitespace-pre-wrap">{m.content}</pre>
                  </div>
                ))}
              </div>
            )
      ) : null}
      {r ? (
        <div className={`mt-2 rounded-md p-2 text-xs ${r.improved ? 'bg-ok-soft text-ok' : 'bg-warn-soft text-warn'}`}>
          {r.changed === false ? r.reason : (
            <>
              {r.failedBefore} failing → {r.failedAfter} failing.{' '}
              {r.improved ? 'Confirmed by running the checks again.' : 'This did not make it better. The previous version is saved on the candidate\'s branch.'}
              {r.after?.length ? <div className="mt-1 opacity-90">Still failing: {r.after.join('; ')}</div> : null}
            </>
          )}
        </div>
      ) : null}
      {err ? <p className="mt-2 rounded-md bg-bad-soft p-2 text-xs text-bad">Auto-fix failed: {err}</p> : null}
    </div>
  );
}

/**
 * Every rejection and what it is doing to later drafts right now. A rejection is a judgement call,
 * so its effect is visible and reversible here: a block shows what it has refused (or, report-only,
 * would have refused), and Lift ends it. Lifting undoes the effect, never the record.
 */
function RejectionsPanel() {
  const { data, loading, error, reload } = useApi(() => api.rejections(), []);
  const [busy, setBusy] = useState('');
  if (loading) return null;
  if (error) return <ErrorNote error={error} />;
  const rows = data?.rejections ?? [];
  if (!rows.length) return null;
  const reportOnly = data?.policy && !data.policy.blocking;

  const lift = async (id) => {
    setBusy(id);
    try { await api.liftRejection(id); reload(); } finally { setBusy(''); }
  };

  const effect = (r) => {
    if (r.reasonCode === 'unspecified') return 'No effect. It was rejected before reasons were recorded.';
    if (r.lifted) return `Lifted on ${String(r.lifted.at).slice(0, 10)}. Near copies can be drafted again.`;
    if (r.blocksNearCopies) return `Blocks near copies until ${String(r.expiresAt).slice(0, 10)}${reportOnly ? ' (logged only, not enforced yet)' : ''}`;
    if (r.givesFeedback) return 'Can be drafted again. The next similar draft is told why this one was rejected.';
    return `Expired ${String(r.expiresAt).slice(0, 10)}`;
  };

  return (
    <Card>
      <SectionTitle info="What each rejection does to later drafts. Only three reasons block anything (duplicate, not worth a skill, unsafe), and they only block near copies, for a limited time. The other reasons are passed to the next similar draft as advice.">
        Rejected drafts
      </SectionTitle>
      {reportOnly ? (
        <p className="mt-1 text-[11px] text-muted">
          Blocking is not enforced yet. The scheduler logs what it would have refused, but refuses
          nothing. Turn it on with the setting clustering.preAuthor.rejectionMemory.blocking once the
          counts below only ever point at real near copies.
        </p>
      ) : null}
      <div className="mt-2 divide-y divide-hair">
        {rows.map((r) => (
          <div key={r.candidateId} className="flex flex-wrap items-start justify-between gap-2 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <div className="text-ink"><span className="font-mono">{r.skillName}</span> · {r.reasonLabel}</div>
              {r.note ? <div className="mt-0.5 text-muted">“{r.note}”</div> : null}
              <div className="mt-0.5 text-[11px] text-muted">
                {String(r.at).slice(0, 10)} · {effect(r)}
                {r.matches ? ` · ${r.matches.refused} refused, ${r.matches.wouldHaveRefused} would have been refused` : ''}
              </div>
            </div>
            {r.blocksNearCopies ? (
              <button className="btn !py-1 !text-[11px]" disabled={busy === r.candidateId} onClick={() => lift(r.candidateId)}>
                {busy === r.candidateId ? 'lifting…' : 'Lift'}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </Card>
  );
}

/**
 * Reject with a REASON. The reason decides what happens to later drafts of similar work, and the
 * modal says so beside each option — a reviewer is choosing a consequence, not filling in a label.
 * The reasons and their effects come from the server (lib/rejections.mjs), so the words here cannot
 * drift from what the pipeline actually does with them.
 */
function RejectModal({ skillName, onClose, onReject }) {
  const { data, error } = useApi(() => api.rejections(), []);
  const [code, setCode] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const reasons = data?.reasons ?? [];
  const chosen = reasons.find((r) => r.id === code);
  const needsNote = !!chosen?.requiresNote;
  const canSubmit = !!chosen && (!needsNote || note.trim()) && !busy;

  const submit = async () => {
    setBusy(true); setErr('');
    try { await onReject(code, note.trim() || null); } catch (e) { setErr(e.message); setBusy(false); }
  };

  return (
    <Modal onClose={busy ? () => {} : onClose} className="max-w-lg">
      <div className="space-y-3 text-left">
        <div>
          <h3 className="font-display text-lg font-semibold text-ink">Reject {skillName}</h3>
          <p className="mt-0.5 text-xs text-muted">Why? Your answer decides whether similar work can be drafted again.</p>
        </div>
        {error ? <ErrorNote error={error} /> : null}
        <label className="block">
          <span className="eyebrow">Reason</span>
          <select className="field mt-1" value={code} onChange={(e) => setCode(e.target.value)} autoFocus>
            <option value="" disabled>Choose a reason…</option>
            <optgroup label="Can be drafted again (the next draft is told why)">
              {reasons.filter((r) => !r.blocks).map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </optgroup>
            <optgroup label="Stops near-copies from being drafted">
              {reasons.filter((r) => r.blocks).map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
            </optgroup>
          </select>
        </label>
        {chosen ? (
          <p className={`rounded-md p-2 text-xs ${chosen.blocks ? 'bg-warn-soft text-warn' : 'bg-accent-soft text-accent'}`}>
            {chosen.effect}
            {chosen.blocks && data?.policy ? (
              <span className="block mt-1 opacity-90">
                Lasts {data.policy.days} days, or until this kind of work shows up in {data.policy.reopenMultiplier} times as many sessions.
                {data.policy.blocking ? '' : ' Not enforced yet: for now the scheduler only logs what it would have refused.'}
              </span>
            ) : null}
          </p>
        ) : null}
        <label className="block">
          <span className="eyebrow">Note {needsNote ? '(required)' : '(optional)'}</span>
          <textarea className="field mt-1 text-xs" rows={3} value={note} onChange={(e) => setNote(e.target.value)}
            placeholder={chosen?.blocks ? 'e.g. which skill this duplicates' : 'e.g. what the next draft should do differently'} />
          {chosen && !chosen.blocks ? <span className="text-[10px] text-muted">Passed to the next draft of similar work.</span> : null}
        </label>
        {err ? <p className="text-xs text-bad">{err}</p> : null}
        <div className="flex justify-end gap-2">
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn btn-danger" disabled={!canSubmit} onClick={submit}>{busy ? 'rejecting…' : 'Reject'}</button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Prev / next through the review queue without going back to the list. The order is the queue's
 * own order (the list the reviewer came from), so "next" is the card below this one. A candidate
 * opened by deep link that is not in the current queue says so rather than guessing a position.
 */
function QueuePager({ id, queue, onNavigate }) {
  const i = queue.indexOf(id);
  const prev = i > 0 ? queue[i - 1] : null;
  const next = i >= 0 && i < queue.length - 1 ? queue[i + 1] : null;
  return (
    <div className="flex items-center gap-2 text-xs text-muted">
      <button className="btn !py-1" disabled={!prev} onClick={() => onNavigate(prev)} title="Previous in queue (←)">‹ Prev</button>
      <span className="tabular-nums">{i >= 0 ? `${i + 1} of ${queue.length}` : 'not in the current queue'}</span>
      <button className="btn !py-1" disabled={!next} onClick={() => onNavigate(next)} title="Next in queue (→)">Next ›</button>
    </div>
  );
}

/** What did not happen after an approval that itself went through, or null. */
export function deliveryProblem(r) {
  if (r.branchError) return `Approved, but the branch was not pushed: ${r.branchError}`;
  if (r.prError) return `Approved and pushed, but the PR did not open: ${r.prError}. Use Open PR to try again.`;
  return null;
}

/** Whether an approved draft of a domain library still has no commit. The server then delivers it again. */
export const canRetryDelivery = (candidate, placement) => candidate.status === 'approved' && Boolean(placement) && !candidate.delivery?.commitSha;

function CandidateDetail({ id, onClose, reload, queue = [], onNavigate }) {
  const { data, loading, error, reload: reloadOne } = useApi(() => api.candidate(id), [id]);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [waiving, setWaiving] = useState(false);
  const [unsaved, setUnsaved] = useState(false); // a folder or README row typed but not saved
  const [reading, setReading] = useState(false); // the files on screen are being read again
  const [tier3Plan, setTier3Plan] = useState(null);
  const [tier3Msg, setTier3Msg] = useState('');
  // In the URL, not component state: deleting a file reloads the candidate, this component
  // remounts, and useState would drop the reviewer back to Gates having lost the open file.
  const [tab, setTab] = useUrlState('tab', 'gates');

  // ← / → step through the queue, except while typing (a reject reason, a file edit, the chat).
  useEffect(() => {
    const onKey = (e) => {
      if (waiving || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target;
      if (t?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t?.tagName)) return;
      const i = queue.indexOf(id);
      if (i < 0) return;
      if (e.key === 'ArrowLeft' && i > 0) onNavigate?.(queue[i - 1]);
      if (e.key === 'ArrowRight' && i < queue.length - 1) onNavigate?.(queue[i + 1]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, queue, onNavigate, waiving]);

  // Loading/error screens only on the FIRST load. A reload (after a save, an agent turn, a gate
  // re-run) keeps the page mounted with the previous data until the new data arrives — replacing
  // it with a spinner unmounted everything below, which wiped the agent conversation every turn.
  if (loading && !data) return <Loading label="Loading review…" />;
  if (error && !data) return <ErrorNote error={error} />;
  const c = data.candidate;
  // Bookmarks and links from before the merge (`tab=files`, `tab=chat`) land in the workspace.
  const view = tab === 'files' || tab === 'chat' || tab === 'workspace' ? 'workspace' : 'gates';
  const a = data.approval;
  const g = c.gateResult;

  const act = async (label, fn) => {
    setBusy(label); setErr('');
    try { await fn(); reloadOne(); reload?.(); } catch (e) { refused(e); } finally { setBusy(null); }
  };
  // 409: the draft is not what this page shows. Show what it is now, and keep the reason on screen.
  const refused = (e) => {
    setErr(e.message);
    if (e.status === 409) { reloadOne(); reload?.(); }
  };

  // The approval stands whatever happens to the branch, so the page is read again either way.
  const afterApproval = (r) => {
    const problem = deliveryProblem(r);
    if (!problem) return;
    reloadOne(); reload?.();
    throw new Error(problem);
  };
  const approve = () => act('approve', async () => afterApproval(await api.approve(c.id, data.reviewHash)));
  const waivable = (a?.checks ?? []).some((k) => k.waivable);
  const retry = canRetryDelivery(c, data.placement);
  const approved = c.status === 'approved';
  const waived = c.approval?.withoutAgentTest === true;
  const measured = (a?.checks ?? []).some((k) => k.id === 'tier3' && k.pass);

  const askTier3 = async () => {
    setBusy('tier3'); setErr(''); setTier3Msg('');
    try {
      // Runs against THIS candidate's staged copy (not the library skill of the same name).
      setTier3Plan(await api.runCandidateTier3(c.id, 'test', { runs: 3, confirmed: false }));
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };
  const runTier3 = async (opts = {}) => {
    setBusy('tier3'); setErr('');
    try {
      await api.runCandidateTier3(c.id, 'test', { runs: 3, confirmed: true, confirmUnpriced: opts.confirmUnpriced === true });
      setTier3Plan(null);
      setTier3Msg('Started. This takes a few minutes. When it finishes, the result appears on the Evaluation tab and approval unlocks here.');
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };

  // Enriched server-side with expected/fix/findings — see lib/remediation.mjs.
  const rows = data.rows ?? [];
  const blocking = rows.filter((r) => !r.advisory);
  const advisory = rows.filter((r) => r.advisory);
  const failCount = rows.filter((r) => r.pass === false).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn" onClick={onClose}>← Back to queue</button>
          {onNavigate ? <QueuePager id={id} queue={queue} onNavigate={onNavigate} /> : null}
        </div>
        {/* THE DECISION, top right and large: it is what this page is for. The evidence it rests on
            is everything below; the blocked reason is spelled out beside the button, not hidden. */}
        <div className="flex flex-col items-end gap-1.5">
          <div className="flex flex-wrap justify-end gap-2">
            <button className="btn btn-lg btn-danger" disabled={busy} onClick={() => setRejecting((v) => !v)}>Reject</button>
            {waivable ? (
              <button className="btn btn-lg" disabled={busy || unsaved || reading} onClick={() => setWaiving(true)}
                title="Asks for a reason first. Everything except the agent test has passed.">
                Approve without an agent test…
              </button>
            ) : null}
            {retry ? (
              <button className="btn btn-lg btn-primary" disabled={busy} onClick={approve} title="The approval is recorded, but no branch was made. This tries again with the same files.">
                {busy === 'approve' ? 'trying…' : 'Try the branch again'}
              </button>
            ) : <button className="btn btn-lg btn-primary" disabled={busy || unsaved || reading || !a?.canApprove}
              title={unsaved ? 'Save or undo your change under "Where it goes" first.' : a?.canApprove ? (data.opensPrOnApprove ? 'Approve this skill and open its pull request (Settings > GitHub)' : 'Approve this skill. Its branch is pushed; open the PR when ready.') : (a?.reasons ?? []).join('\n')}
              onClick={approve}>
              {busy === 'approve' ? 'approving…' : data.opensPrOnApprove ? 'Approve & open PR' : 'Approve'}
            </button>}
            {approved && !retry && !c.delivery?.prUrl && (
              <button className="btn btn-lg btn-primary" disabled={busy} onClick={() => act('pr', () => api.openPr(c.id))}>
                {busy === 'pr' ? 'opening…' : 'Open PR'}
              </button>
            )}
          </div>
          {retry ? <p className="max-w-md text-right text-[11px] text-warn">Approved, but its branch was not made yet.</p>
            : !a?.canApprove && !approved ? (
              <p className="max-w-md text-right text-[11px] text-warn">{waivable
                ? 'No agent has tried this skill yet. Run its tests below, or approve without one and say why.'
                : `You can't approve yet: ${(a?.reasons ?? ['unknown'])[0]}`}</p>
            ) : null}
          {unsaved && (a?.canApprove || waivable) ? <p className="max-w-md text-right text-[11px] text-warn">Save or undo your change under &ldquo;Where it goes&rdquo; first.</p> : null}
          {waiving ? (
            <WaiverModal skillName={c.skillName} opensPr={data.opensPrOnApprove} onClose={() => setWaiving(false)}
              onApprove={async (reason) => {
                let r;
                try { r = await api.approveWithoutAgentTest(c.id, reason, data.reviewHash); } catch (e) {
                  if (e.status !== 409) throw e; // the dialog shows it, and the reason can be corrected
                  setWaiving(false); refused(e);
                  return;
                }
                setWaiving(false);
                act('approve', () => afterApproval(r));
              }} />
          ) : null}
          {rejecting ? (
            <RejectModal skillName={c.skillName} onClose={() => setRejecting(false)}
              onReject={async (reasonCode, note) => {
                await api.reject(c.id, reasonCode, note);
                setRejecting(false);
                // On to the next draft in the queue, since this one has left it.
                const i = queue.indexOf(id);
                const next = i >= 0 ? (queue[i + 1] ?? queue[i - 1]) : null;
                reload?.();
                if (next && onNavigate) onNavigate(next); else onClose();
              }} />
          ) : null}
          {err ? <p className="max-w-md text-right text-xs text-bad">{err}</p> : null}
        </div>
      </div>
      {/* The same header the Skills page gives a live skill, read from the STAGED SKILL.md — what
          would ship if approved. */}
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="min-w-0 break-words font-display text-2xl font-semibold text-ink">{c.skillName}</h2>
            <Pill tone={TONE[c.status] || 'muted'}>{c.status.replace(/_/g, ' ')}</Pill>
            <NotAgentTestedBadge show={waived && !measured} />
          </div>
          <span className="flex shrink-0 flex-wrap items-center justify-end gap-2 text-xs text-muted">
            <CandidateChips c={c} />
            <span>{c.kind} · rev {c.rev} · {rel(c.updatedAt)}</span>
          </span>
        </div>
        {c.canary ? <div className="mt-2"><CanaryNote canary={c.canary} /></div> : null}
        <div className="mt-3">
          <HealthStrip score={data.score} category={data.skill?.category} revision={c.rev}
            safetyBlocked={data.score?.safetyBlocked} safetyPatterns={data.score?.safetyPatterns} />
        </div>
        <div className="mt-4 space-y-4">
          {data.skill?.description
            ? <p className="text-sm text-muted">{data.skill.description}</p>
            : <Empty>No description. Agents read the description to decide when to load a skill, so without one this skill will never be picked.</Empty>}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Stat k="Revision" v={`rev ${c.rev}`} sub={c.trigger === 'manual' ? 'written from a request' : 'drafted from recorded sessions'} />
            <Stat k="Score" v={data.score ? `${data.score.score}/100` : '—'}
              sub={data.score ? `needs ${data.score.threshold}` : ''} />
            <Stat k="Owner" v={data.skill?.owner || '—'}
              sub={data.skill?.ownerSource === 'frontmatter' ? 'set in SKILL.md' : data.skill?.ownerSource === 'git' ? 'from git' : data.skill?.ownerSource === 'local-git-user' ? 'not committed yet · your git user' : 'not set'} />
            <Stat k="Category" v={data.skill?.category || '—'} sub={c.createdAt ? `drafted ${rel(c.createdAt)}` : ''} />
          </div>
        </div>
      </Card>

      {data.placement ? (
        <PlacementCard id={c.id} placement={data.placement} editable={c.status === 'awaiting_review'}
          check={(a?.checks ?? []).find((k) => k.id === 'library-rules')} row={rows.find((r) => r.id === 'library-rules')}
          onSaved={reloadOne} onUnsaved={setUnsaved} />
      ) : null}

      <DraftNeeds id={c.id} version={data} check={rows.find((r) => r.id === 'requires')} />

      {candidateMode(c) === 'correction' ? (
        <Card>
          <SectionTitle info="People redirected the agent in the turn right after this skill fired (for example 'no, not that' or 'undo'). The author is shown the step the skill ran in and the correcting turn, with secrets already removed.">
            Why this fix was drafted
          </SectionTitle>
          <p className="mt-2 text-sm text-muted">
            In {(c.sourceSessionIds ?? []).length || 'several'} recorded session{(c.sourceSessionIds ?? []).length === 1 ? '' : 's'}, the user redirected the agent right after
            {' '}<span className="text-ink">{c.reviseTarget || c.skillName}</span> fired. The correcting turn of each session was given to the author as the evidence.
          </p>
          {(c.sourceSessionIds ?? []).length ? (
            <p className="mt-1 break-all text-xs text-muted">Sessions: {c.sourceSessionIds.join(', ')}</p>
          ) : null}
        </Card>
      ) : null}

      <ExploredRepos candidate={c} />

      {c.brief ? (
        <Card>
          <SectionTitle info="A person described this skill. It was not drafted from recorded work, so there is less evidence that it matches what people actually do.">
            What was asked for
          </SectionTitle>
          <p className="mt-2 text-sm text-ink">{c.brief.purpose}</p>
          {c.brief.failureMode ? <p className="mt-2 text-sm text-muted"><span className="text-ink">Prevents:</span> {c.brief.failureMode}</p> : null}
          {c.brief.testing ? <p className="mt-1 text-sm text-muted"><span className="text-ink">Tests:</span> {c.brief.testing}</p> : null}
        </Card>
      ) : null}

      {/* A BANNER, not a card. The old "approval standard" card restated four things the gate cards
          below already say; only "is it awaiting review" and "have gates run" were unique, and both
          are trivial. What a reviewer needs here is the verdict and what is outstanding. */}
      <div className={`rounded-lg border p-3 ${a?.canApprove || approved ? 'border-ok/40 bg-ok-soft' : 'border-warn/40 bg-warn-soft'}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong className={a?.canApprove || approved ? 'text-ok' : 'text-warn'}>
            {approved ? (waived ? 'Approved without an agent test' : 'Approved') : a?.canApprove ? 'Ready to approve' : `Not ready to approve: ${(a?.checks ?? []).filter((k) => !k.pass).length} still open`}
          </strong>
          <span className="text-[11px] text-muted">
            {/* One weighted number across every gate. Structure gate alone said 100/100 for skills with no
                evidence at all, which is what this replaces as the headline. */}
            {data.score ? (
              <span title={explainScore(data.score)} className={data.score.passes ? 'text-ok' : 'text-warn'}>
                score {data.score.score}/100 (needs {data.score.threshold})
              </span>
            ) : null}
            <span className="ml-2">{failCount} check(s) failing</span>
          </span>
        </div>
        {waived ? <p className="mt-1 break-words text-xs text-muted">Reason: {c.approval.reason}</p> : null}
        {!a?.canApprove && !approved && (
          <ul className="mt-1.5 space-y-0.5">
            {(a?.checks ?? []).filter((k) => !k.pass).map((k) => (
              <li key={k.id} className="text-xs text-muted">
                · {k.label}
                {k.id === 'placement' ? <span> — {k.detail}</span> : null}
                {/* A Tier 3 run whose agents errored says why, instead of reading as "never run". */}
                {k.id === 'tier3' && /agent runs failed/.test(k.detail || '') ? <span className="text-bad"> — {k.detail}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Directly under the verdict, not after every gate family: when checks fail, fixing them is
          the next thing to do, and it was a long scroll away. */}
      {/* Only while Auto-fix has something to act on. Once every check it can repair passes, the
          section goes: finishing touches belong to "Author with an agent" and the Files tab. */}
      {data.autofixable > 0 ? (
        <Card>
          <AutoFixPanel candidate={c} failCount={data.autofixable} onDone={() => { reloadOne(); reload?.(); }} />
        </Card>
      ) : null}

      {/* Scrolls within itself rather than widening the page — see the top nav in App.jsx. */}
      <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
        {[['gates', 'Gates'], ['workspace', 'Files & agent']].map(([id, label]) => (
          <button key={id} onClick={() => setTab(id)}
            className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm ${view === id ? 'border-b-2 border-accent text-ink' : 'text-muted hover:text-ink'}`}>
            {label}
          </button>
        ))}
        {view === 'gates' ? (
          <button className="btn ml-auto shrink-0 !py-1" disabled={busy === 'gates'}
            onClick={() => act('gates', () => api.reRunGates(c.id))}
            title="Runs every free check again on the current draft files. Instant and costs nothing.">
            {busy === 'gates' ? 'running…' : 'Re-run all gates'}
          </button>
        ) : null}
      </div>

      {view === 'workspace' ? (
        <WorkspaceTab candidate={c} version={data.reviewHash} onReading={setReading} onChanged={() => { reloadOne(); reload?.(); }} />
      ) : !g ? <Card><Empty>The checks have not run on this draft yet.</Empty></Card> : (
        <>
          {(data.groups ?? []).map((grp, gi) => (
            <GateFamily key={grp.id} n={gi + 1} g={grp}
              onRecheck={grp.id === 'empirical' ? null : () => act('gates', () => api.reRunGates(c.id))}
              rechecking={busy === 'gates'}>
              {grp.id === 'empirical' ? (
                <>
                  <button className="btn mt-2" disabled={busy === 'tier3'} onClick={askTier3}>
                    {busy === 'tier3' ? 'checking…' : 'Run tests…'}
                  </button>
                  {tier3Plan ? (
                    <ConfirmRunModal skill={c.skillName} kind="lift" plan={tier3Plan} busy={busy === 'tier3'}
                      onConfirm={runTier3} onClose={() => setTier3Plan(null)} />
                  ) : null}
                </>
              ) : null}
              {grp.id === 'empirical' && tier3Msg ? <p className="mt-2 text-xs text-muted">{tier3Msg}</p> : null}
              {/* The one caveat kept inline, because this is the one number that misleads on its
                  own: a 100/100 reads as "excellent" when it measures template compliance, which
                  nearly the whole corpus satisfies. */}
              {grp.id === 'structure' && g?.structureScore != null ? (
                <p className="mt-2 text-xs text-muted">
                  Score <strong className="text-ink">{g.structureScore}/100</strong>. Needs {a?.structureThreshold ?? 85} to approve.
                  <span className="text-warn"> This only checks the file's layout. Most skills score close to 100 here whether or not they help.</span>
                </p>
              ) : null}
            </GateFamily>
          ))}
          {(data.ungrouped ?? []).length ? (
            <Card>
              {/* A check that matched no family is shown rather than dropped: one silently missing
                  from this page is the same failure as one that never ran. */}
              <SectionTitle>Other checks</SectionTitle>
              <div className="mt-2 space-y-1">{data.ungrouped.map((r) => (
                <CheckRow key={r.id} pass={r.pass} label={r.label} badge={r.advisory ? 'advisory' : null}
                  findings={r.findings} how={r.how} expected={r.expected} fix={r.fix} />
              ))}</div>
            </Card>
          ) : null}
        </>
      )}

    </div>
  );
}

function rel(iso) {
  return formatTimestamp(iso, { fallback: '' });
}

// The pipeline funnel + diagnosis: the top bar that explains what the last run produced and why
// the queue is (or is not) empty. Every number is from the actual last run of each stage.
function PipelineBar() {
  const { data, loading } = useApi(() => api.pipelineSummary(), []);
  if (loading || !data) return null;
  const { stages, diagnosis } = data;
  // Static class maps — Tailwind's JIT only sees literal class names, not template-built ones.
  const diagBg = { ready: 'bg-ok-soft', warn: 'bg-warn-soft', info: 'bg-accent-soft' }[diagnosis.level] || 'bg-accent-soft';
  const diagText = { ready: 'text-ok', warn: 'text-warn', info: 'text-accent' }[diagnosis.level] || 'text-accent';

  return (
    <Card className="animate-rise">
      <SectionTitle right={stages[1]?.lastRun ? `last run ${rel(stages[1].lastRun.startedAt)}` : ''}>Pipeline · last run</SectionTitle>
      {/* Funnel: stage tiles with a connecting arrow. A stage that dropped to zero is dimmed and
          shows where the flow stopped. */}
      <div className="mt-3 flex flex-wrap items-stretch gap-2">
        {stages.map((st, i) => {
          const zero = st.value === 0;
          const dropped = zero && i > 0 && stages[i - 1].value > 0;
          return (
            <div key={st.key} className="flex items-center gap-2">
              <div className={`min-w-[130px] rounded-xl2 border px-3 py-2 ${dropped ? 'border-warn bg-warn-soft' : zero ? 'border-hair opacity-50' : 'border-hair bg-panel'}`}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="eyebrow">{st.label}</span>
                  <span className={`font-display text-xl font-semibold ${dropped ? 'text-warn' : 'text-ink'}`}>{st.value}</span>
                </div>
                <div className="mt-0.5 text-[10px] leading-tight text-muted">{st.sub}</div>
              </div>
              {i < stages.length - 1 ? <span className="text-muted">→</span> : null}
            </div>
          );
        })}
      </div>
      {/* What the corpus contains that detection is not allowed to learn from. On the funnel because
          a capture count that silently includes the pipeline's own benchmark runs overstates how
          much real work was seen — and that overstatement is what made the eval runs invisible. */}
      {data.excludedEvalRuns > 0 && (
        <div className="mt-2 text-[11px] text-muted"
          title="Tier 3 tests run a real agent in a throwaway copy of the repo, and those runs get recorded like any other session. They stay listed, but they are left out when grouping work and when looking for missing skills.">
          {data.excludedNote}
        </div>
      )}
      {/* The plain-language story. */}
      <div className={`mt-3 rounded-xl2 ${diagBg} p-3`}>
        <div className={`text-sm font-semibold ${diagText}`}>{diagnosis.headline}</div>
        <div className="mt-1 text-xs text-muted leading-relaxed">{diagnosis.detail}</div>
      </div>
    </Card>
  );
}

/**
 * What a session is made of: the prompts a person typed, and any subagent sessions folded into it.
 * Replaced an outcome badge (success / inconclusive / unlabelled) that judged a session by whether
 * a merge or a test verdict happened to be visible in it — a judgement clustering no longer uses.
 */
function SessionShape({ s }) {
  const subs = s.subagentSessionIds?.length || 0;
  return (
    <span className="inline-flex flex-wrap justify-end gap-1">
      <Pill tone="muted">{s.promptCount} prompt{s.promptCount === 1 ? '' : 's'}</Pill>
      {subs ? <span title={s.subagentSessionIds.join('\n')}><Pill tone="accent">+{subs} subagent{subs === 1 ? '' : 's'}</Pill></span> : null}
    </span>
  );
}

function WorkPill({ type }) {
  const tone = { feature: 'accent', bugfix: 'warn', test: 'ok', investigation: 'muted', ops: 'muted', docs: 'muted', refactor: 'muted' }[type] || 'muted';
  return <span title={`Work type: ${WORK_TYPE_TERMS[type] || 'guessed from what the agent did in the session.'}`}><Pill tone={tone}>{type}</Pill></span>;
}

/**
 * Marks a session captured inside a Tier-3 evaluation worktree — the pipeline observing its own
 * benchmark. It stays listed and readable; it is only barred from clustering and gap detection,
 * and the chip says which of those two things is true so an empty queue is never mistaken for a
 * capture that stopped working.
 */
function EvalRunBadge({ evalRun }) {
  if (!evalRun) return null;
  const how = evalRun.inferred
    ? 'Guessed from the record: its repo name matches the name the test bench gives its throwaway copies. Newer sessions are marked when recorded, based on the folder they ran in.'
    : 'Marked when recorded: it ran in a throwaway test copy of the repo.';
  return <span title={`A test run by this app, left out when grouping work and when looking for missing skills. ${how}`}><Pill tone="warn">eval run</Pill></span>;
}

// Provenance chip: the agent the session was made with.
function SourceBadge({ source }) {
  if (!source) return null;
  return <Pill title={`Recorded from ${sourceLabel(source)}.`}>{sourceLabel(source)}</Pill>;
}

/**
 * Author a skill from a detected cluster on demand.
 *
 * These ARE real clusters — the same `shapeKey` groups the detector builds. The only thing
 * separating them from an automatic candidate is the occurrence threshold, which one developer's
 * volume rarely reaches (measured on this install: 4 successes across 4 shapes, none at 3). So the
 * automatic path correctly proposes nothing while nine genuine clusters sit unused. Authoring from
 * one here overrides an occurrence count with judgement; everything downstream — author, gates,
 * review, human approval — is the identical path.
 */
const CANDIDATE_STATUS_TONE = {
  awaiting_review: 'accent', approved: 'ok', merged: 'ok', rejected: 'bad', failed: 'bad', superseded: 'muted',
  clustered: 'muted', authoring: 'accent', gated: 'warn',
};

/**
 * A cluster is evidence, not a single skill. The same session shape can justify more than one
 * named skill (e.g. a PR-review cluster splitting into "fetch a PR's data" and "verify a specific
 * reviewer claim"), and a reviewer who rejects one name should be able to try another from the same
 * evidence without deleting files by hand. So this always offers a new name — it never locks once
 * one attempt exists — and lists every attempt already made so the choice is informed, not blind.
 */
/**
 * "Does this draft already exist?" — the check nothing performed before. Naming is arbitrary, so
 * the same cluster authored twice under two names produced two unrelated-looking skills, both at
 * Structure gate 100/100. This surfaces the nearest existing skill (and any other PENDING draft) so the
 * reviewer decides with that in hand.
 *
 * Reported, not enforced: the threshold is calibrated against verbatim duplicates but a paraphrased
 * one is untested, so `gates.duplicateOverlap.blocking` is off by default.
 */
function DuplicateNote({ gateResult }) {
  const row = (gateResult?.rows || []).find((r) => r.id === 'advisory.duplicate' || r.id === 'duplicate');
  if (!row) return null;
  const top = (row.matches || [])[0];
  if (!top) return null;
  const flagged = !row.pass;
  // Three relationships, three messages. A SPLIT is good news — the child extracted from an
  // overgrown skill — so it renders as guidance (heal the parent), never as a warning.
  if (row.splitOf) {
    return (
      <div className="mt-1 text-xs text-accent"
        title="Most of this draft's text also appears in that skill, yet it covers only a small part of it. That usually means a smaller skill was split out of a bigger one. This is a rough word-overlap estimate, so compare what the two skills actually do.">
        ✂ looks like a piece split out of <span className="text-ink">{row.splitOf}</span>. Consider a heal (an update to that skill) so it sends this work here.
      </div>
    );
  }
  return (
    <div className={`mt-1 text-xs ${flagged ? 'text-bad' : 'text-muted'}`}
      title={`Compared with ${row.comparedAgainst} existing skills and pending drafts, first by description wording and then by body text. Flagged at ${Math.round((row.threshold ?? 0.6) * 100)}% shared wording. This is only a rough guess at "is this the same skill".`}>
      {flagged ? '⚠ likely duplicate of ' : 'closest existing skill: '}
      <span className="text-ink">{top.skill}</span>
      {' '}<span title={`raw overlap: ${top.overlap}`}>({describeOverlap(Number(top.overlap))?.words ?? top.overlap})</span>
      {top.relationship?.kind === 'duplicate' && <span className="ml-1">· confirmed by body text</span>}
      {top.pending && <Pill tone="warn">also pending</Pill>}
    </div>
  );
}

/** A monospace chip for one command verb, counted. */
function CommandChip({ cmd, sessionCount }) {
  const title = sessionCount > 1
    ? `ran ${cmd.count}× across ${cmd.sessions} of ${sessionCount} sessions`
    : `ran ${cmd.count}×`;
  return (
    <code title={title} className="rounded border border-hair px-1.5 py-0.5 font-mono text-[11px] text-ink">
      {cmd.value}<span className="text-muted"> ×{cmd.count}</span>
    </code>
  );
}

/**
 * The evidence behind one cluster: what its sessions actually did.
 *
 * This is the block that makes the name field answerable. The grouping key is `repo::tool+tool`,
 * which describes nothing — a reviewer looking at `dev-tools::Bash+Edit+Write` has no way to
 * know whether it was a report view, a stack rebuild or a PR review, while the authoring model
 * downstream is handed the full transcripts. Commit subjects and recurring commands carry the most
 * naming signal, so they lead.
 */
function ClusterEvidence({ ev, cluster }) {
  const [open, setOpen] = useState(false);
  const rows = ev.sessions || [];
  const n = rows.length;
  const shared = new Set(ev.sharedAreas || []);
  const hiddenCommands = Math.max(0, (ev.distinctCommands || 0) - (ev.topCommands || []).length);

  // For a single-session cluster the headline already IS that session's prompt — repeating it as
  // "What was asked" prints the same sentence twice.
  const asked = rows.filter((s) => s.promptLine && s.promptLine !== ev.headline);

  return (
    <div className="mt-3 space-y-3 border-t border-hair pt-3">
      {/* The task in the person's own words. The strongest naming signal there is, and the one
          thing a tool-set grouping key can never convey. */}
      {asked.length > 0 && (
        <div>
          <div className="text-[11px] text-muted"
            title="The first thing the person typed in each session, word for word. It says what they wanted done. A ticket title only names the bug that led to the work.">
            What was asked
          </div>
          <ul className="mt-1 space-y-1">
            {asked.map((s) => (
              <li key={s.sessionId} className="line-clamp-2 text-xs text-ink" title={s.prompt || s.promptLine}>
                “{s.promptLine}”
              </li>
            ))}
          </ul>
          {ev.promptsMissing > 0 && (
            <div className="mt-1 text-[11px] text-muted"
              title="A prompt is only saved if the secret scrubber can confirm it is clean. If not, that one prompt is dropped, so it is missing rather than blank.">
              {ev.promptsMissing} session{ev.promptsMissing === 1 ? '' : 's'} captured no prompt
            </div>
          )}
        </div>
      )}

      {(ev.areas || []).length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted">areas</span>
          {ev.areas.slice(0, 6).map((a) => (
            <span key={a.value} title={n > 1 ? `${a.sessions} of ${n} sessions${shared.has(a.value) ? ', shared by all' : ''}` : undefined}>
              <Pill tone={shared.has(a.value) ? 'accent' : 'muted'}>{a.value}</Pill>
            </span>
          ))}
        </div>
      )}

      {/* The proxy's failure mode, stated rather than hidden: sessions grouped by tool set can be
          unrelated work, and only the reviewer can tell. */}
      {n > 1 && shared.size === 0 && (
        <div className="text-xs text-warn"
          title="These sessions were grouped by repo and by which tools they used. That is a rough stand-in for “same kind of work” and can put unrelated tasks together.">
          ⚠ these {n} sessions share no feature area. They were grouped only because they used the
          same tools, so read them below before treating them as one skill.
        </div>
      )}

      {(ev.commits || []).length > 0 && (
        <div>
          <div className="text-[11px] text-muted">Commits these sessions produced</div>
          <ul className="mt-1 space-y-0.5">
            {ev.commits.slice(0, 5).map((m) => (
              <li key={m} className="truncate text-xs text-ink" title={m}>· {m}</li>
            ))}
          </ul>
          {ev.commits.length > 5 && <div className="text-[11px] text-muted">+{ev.commits.length - 5} more</div>}
        </div>
      )}

      {(ev.topCommands || []).length > 0 && (
        <div>
          <div className="text-[11px] text-muted">What they ran</div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {ev.topCommands.map((cmd) => <CommandChip key={cmd.value} cmd={cmd} sessionCount={n} />)}
          </div>
          {/* Never a silent truncation: both what was cut for length and what was held back as
              navigation are counted, so this list cannot read as "everything they ran". */}
          {(hiddenCommands > 0 || ev.navigationCommands > 0) && (
            <div className="mt-1 text-[11px] text-muted">
              {hiddenCommands > 0 ? `${hiddenCommands} more distinct command${hiddenCommands === 1 ? '' : 's'}` : ''}
              {hiddenCommands > 0 && ev.navigationCommands > 0 ? ' · ' : ''}
              {ev.navigationCommands > 0
                ? <span title="grep, ls, cat, sed, find and similar. Every session runs these no matter what it is doing, so they are left out of the list above to make room for the commands that show what the work was.">
                    {ev.navigationCommands} navigation command{ev.navigationCommands === 1 ? '' : 's'} not listed
                  </span>
                : null}
            </div>
          )}
        </div>
      )}

      {(ev.topFiles || []).length > 0 && (
        <div>
          <div className="text-[11px] text-muted">Files they changed</div>
          <ul className="mt-1 space-y-0.5">
            {ev.topFiles.slice(0, 5).map((f) => (
              <li key={f.value} className="truncate font-mono text-[11px] text-muted" title={`${f.value}: edited ${f.count}×`}>{f.value}</li>
            ))}
          </ul>
          {ev.distinctFiles > 5 && <div className="text-[11px] text-muted">+{ev.distinctFiles - 5} more files</div>}
        </div>
      )}

      {(ev.skillsUsed || []).length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-muted" title="Skills that were loaded during these sessions. If one of them already covers this work, you probably don't need a new skill.">
            skills already used
          </span>
          {ev.skillsUsed.map((s) => <Pill key={s} tone="warn">{s}</Pill>)}
        </div>
      )}

      <button className="text-xs text-accent" onClick={() => setOpen((v) => !v)}>
        {open ? '▾' : '▸'} {n} source session{n === 1 ? '' : 's'}
      </button>
      {open && (
        <div className="ml-2 space-y-2 border-l border-hair pl-3">
          {rows.map((s) => (
            <div key={s.sessionId} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <WorkPill type={s.workType} />
                <SourceBadge source={s.source} />
                {/* The ticket title is separate context from the prompt — WHICH ticket the work
                    happened under, where the prompt says what the work was. Shown whenever it
                    exists; the derived blurb only when the headline is not already carrying it. */}
                {s.title
                  ? <span className="text-xs text-ink">{s.ticket ? <span className="text-muted">{s.ticket} · </span> : null}{s.title}</span>
                  : n > 1 ? <span className="text-xs text-muted">{s.blurb}</span> : null}
              </div>
              {n > 1 && s.promptLine && s.promptLine !== ev.headline && (
                <div className="line-clamp-2 text-[11px] text-ink" title={s.prompt || s.promptLine}>“{s.promptLine}”</div>
              )}
              <div className="text-[11px] text-muted">
                <code>{s.sessionId}</code> · {s.stepCount} steps · {rel(s.finalizedAt)}
                {s.areas.length ? ` · ${s.areas.join(', ')}` : ''}
                {s.prUrl ? <> · <a href={s.prUrl} target="_blank" rel="noreferrer" className="text-accent">PR #{s.prNumber} ↗</a></> : null}
              </div>
            </div>
          ))}
          <div className="text-[11px] text-muted">
            grouping key <code className="text-muted">{cluster.shapeKey}</code>
            <span title="How these sessions were grouped: the repo plus the set of tools used. It is rough on purpose. It hints at “same kind of work” but does not describe the work."> ⓘ</span>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The pre-author gate verdict, next to the evidence it judges rather than only after a click.
 *
 * Blocking checks are rendered one per line with what each one measured, because a refusal that
 * only says "gates failed" teaches people to send the override reflexively — which is the one
 * failure mode that turns a gate into a formality.
 */
function PreAuthorVerdict({ pre }) {
  if (!pre) return null;
  const warnings = pre.warnings || [];
  return (
    <div className="mt-2 space-y-1">
      {pre.pass
        ? <span title="Every required check passed. These checks only ask whether this group is worth paying a model to write up. They say nothing about whether the finished skill will be any good."><Pill tone="ok">pre-author checks pass</Pill></span>
        : (pre.blocking || []).map((b) => (
          <div key={b.id} className="text-[11px] leading-relaxed text-warn">
            <span className="font-mono text-ink">{b.id}</span>: {b.detail}
          </div>
        ))}
      {warnings.map((w) => (
        <div key={w.id} className="text-[11px] leading-relaxed text-muted">
          <span className="font-mono">{w.id}</span>: {w.detail}
        </div>
      ))}
    </div>
  );
}

/** An override is a written reason or it is nothing — the server refuses a bare flag, so the UI
 *  offers no way to send one. */
const OVERRIDE_MIN = 12;
function OverrideReason({ value, onChange }) {
  return (
    <div className="mt-2">
      <label className="text-[11px] text-muted"
        title="Saved with the draft and in the audit log, so anyone can later see who chose to go ahead past a failed check, and why.">
        Override reason (saved in the audit log)
      </label>
      <textarea className="field mt-1 text-xs" rows={2} value={value}
        placeholder="why this group is worth drafting even though the checks above failed"
        onChange={(e) => onChange(e.target.value)} />
      {value.trim().length > 0 && value.trim().length < OVERRIDE_MIN && (
        <div className="text-[11px] text-warn">at least {OVERRIDE_MIN} characters</div>
      )}
    </div>
  );
}

/**
 * Three numbers, never merged into one.
 *
 * "It happened three times" means three different things here, and only one of them is recurrence:
 * three windows out of a single session is repetition inside one piece of work, and three sessions
 * in one afternoon is a single day of evidence. Collapsing them is how a group that never recurred
 * comes to read as one that did.
 */
function MotifSupport({ c }) {
  return (
    <>
      <span title="How many separate sessions. Of these three numbers, this is the only one that shows the work really repeated across separate jobs.">
        <Pill tone={c.meetsSupport ? 'ok' : 'muted'}>{c.support} session{c.support === 1 ? '' : 's'}</Pill>
      </span>
      <span title="How many different days. Three sessions in one afternoon count as one day.">
        <Pill tone="muted">{c.daySupport} day{c.daySupport === 1 ? '' : 's'}</Pill>
      </span>
      <span title="How many windows were cut from those sessions. A window is one stretch of a session spent on one task. Many windows from a single session only shows repetition inside that session, which is weaker evidence than repeating across sessions.">
        <Pill tone="muted">{c.motifCount} window{c.motifCount === 1 ? '' : 's'}</Pill>
      </span>
    </>
  );
}

/** Where each window was cut, and why. The boundary is the detector's most arguable decision, so
 *  it is shown rather than summarized away. */
function MotifWindows({ members }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button className="text-xs text-accent" onClick={() => setOpen((v) => !v)}>
        {open ? '▾' : '▸'} {members.length} window{members.length === 1 ? '' : 's'}
      </button>
      {open && (
        <div className="ml-2 mt-1.5 space-y-2 border-l border-hair pl-3">
          {members.map((m) => (
            <div key={m.motifId} className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <code className="font-mono text-[11px] text-ink">{m.motifId}</code>
                <span className="text-[11px] text-muted">{m.intentRuns} work step{m.intentRuns === 1 ? '' : 's'} · {m.toolCalls} tool call{m.toolCalls === 1 ? '' : 's'}</span>
              </div>
              <div className="text-[11px] text-muted">{(m.subgoalPath || []).join(' → ')}</div>
              <div className="text-[11px] text-muted"
                title="Why the window ends here. It's shown so you can disagree: a window cut in the wrong place changes what the whole group is about.">
                cut here because: {(m.endReason || []).join(', ') || 'end of session'}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One motif cluster, with the author affordance the procedure detector deliberately lacks.
 *
 * What makes authoring defensible here is not a better threshold — it is UNVALIDATED at this grain,
 * as the banner above says — but that the pre-author gates run before the model call and are shown
 * next to the evidence. A blocked group can still be authored from; it costs a written reason that
 * lands in the audit log.
 */
function MotifClusterCard({ c, reload }) {
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // The gate result from a 422 supersedes the one fetched with the list: the list's was computed
  // against a placeholder name, so a name-dependent check can only be answered by the POST.
  const [refused, setRefused] = useState(null);
  const pre = refused || c.preAuthor;
  const valid = /^[a-z0-9][a-z0-9-]{1,60}$/.test(name);
  const tried = c.candidates || [];
  const taken = new Set(tried.map((x) => x.skillName));
  const needsOverride = !!pre && !pre.pass;
  const overrideOk = reason.trim().length >= OVERRIDE_MIN;
  const ev = c.evidence || {};

  const author = async () => {
    setBusy(true); setErr('');
    try {
      await api.authorMotifCluster(c.clusterId, name, needsOverride ? { reason: reason.trim() } : null);
      setName(''); setReason(''); setRefused(null); reload();
    } catch (e) {
      if (e.body?.preAuthor) { setRefused(e.body.preAuthor); setErr(''); }
      else setErr(e.message);
    } finally { setBusy(false); }
  };

  return (
    <div className="rounded-xl2 border border-hair p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <MotifSupport c={c} />
        <Pill tone="muted">{c.repoName}</Pill>
        {c.verificationSink.length
          ? <span className="text-muted" title="What these windows ran to check that the work worked (tests, linters, and so on).">proved with <code className="text-ink">{c.verificationSink.join(', ')}</code></span>
          : <span className="text-warn" title="Nothing in these windows ran a check that the change worked.">no verification</span>}
        {c.integrationSurface.length
          ? <span className="text-muted" title="Outside systems these windows touched, such as GitHub, Jira, or a container.">touched <code className="text-ink">{c.integrationSurface.join(', ')}</code></span>
          : null}
        {c.links.length ? <span className="text-muted" title="How alike the two least similar items in this group are. Every pair in the group scores at least this much.">weakest link {Math.min(...c.links.map((l) => l.score)).toFixed(2)}</span> : null}
      </div>

      <div className="mt-1.5 text-sm text-ink">{ev.headline || c.bucketKey}</div>
      <div className="mt-1 font-mono text-[11px] text-muted" title="The order of steps most windows followed (for example explore → patch → verify). It's the closest the detector gets to describing the procedure itself.">
        {c.procedure || 'no shared order of steps'}
      </div>
      {c.writeBucket !== 'no-writes' && (
        <div className="mt-1 font-mono text-[11px] text-muted">wrote files under {c.writeBucket}</div>
      )}

      <ul className="mt-2 space-y-0.5">
        {(ev.sessions || []).map((s) => (
          <li key={s.sessionId} className="line-clamp-1 text-[11px] text-muted" title={s.prompt || s.blurb}>
            · {s.promptLine || s.title || s.blurb}
          </li>
        ))}
      </ul>

      <MotifWindows members={c.members || []} />
      <PreAuthorVerdict pre={pre} />

      {tried.length > 0 && (
        <div className="mt-2 space-y-1">
          <div className="text-[11px] text-muted">Already drafted from this group:</div>
          {tried.map((t) => (
            <div key={t.id} className="flex items-center gap-2 text-xs">
              <Pill tone={CANDIDATE_STATUS_TONE[t.status] || 'muted'}>{t.status}</Pill>
              <span className="text-ink">{t.skillName}</span>
            </div>
          ))}
        </div>
      )}

      {needsOverride && <OverrideReason value={reason} onChange={setReason} />}

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input className="field !w-auto min-w-[220px] flex-1" value={name}
          placeholder={tried.length ? 'another-skill-name' : 'name the procedure above, e.g. review-a-pull-request'}
          onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={!valid || busy || taken.has(name) || (needsOverride && !overrideOk)}
          onClick={author}
          title={taken.has(name) ? 'a draft with this exact name already came from this group'
            : needsOverride ? 'The pre-author checks stopped this group. To author it anyway, write down why.' : ''}>
          {busy ? 'authoring…' : needsOverride ? 'Author anyway (override)' : 'Author skill'}
        </button>
        {name && !valid && <span className="text-xs text-warn">use only lower-case letters, digits, and hyphens</span>}
        {name && valid && taken.has(name) && <span className="text-xs text-warn">already tried under this name</span>}
      </div>
      {err && <div className="mt-2 text-xs text-bad">{err}</div>}
    </div>
  );
}

/**
 * MOTIF clusters — procedure WINDOWS cut out of sessions and grouped across them.
 *
 * The unit is a procedure, not a working day, which is the entire reason this detector exists: a
 * long session does several unrelated things, and clustering it whole asks whether two DAYS
 * resemble each other. Measured on the live corpus it finds 16 groups at support >= 2 distinct
 * sessions where session-level clustering finds 2 and the tool-set shape key finds 0.
 *
 * Unlike the procedure detector below, this one can author — behind the pre-author gates, whose
 * verdict is shown per cluster. The threshold is still unvalidated at this grain; the banner says
 * so and must keep saying so.
 */
function MotifClusters({ onAuthored }) {
  const { data, loading, error, reload } = useApi(() => api.motifClusters(), []);
  const [open, setOpen] = useState(false);
  if (loading || error || !data) return null;
  const withSupport = data.clusters.filter((c) => c.meetsSupport);
  const reloadAll = () => { reload(); if (onAuthored) onAuthored(); };

  return (
    <Card className="mt-4">
      <button className="flex w-full items-start justify-between gap-3 text-left" onClick={() => setOpen((v) => !v)}>
        <div>
          <SectionTitle info="Each session is cut into windows, one stretch of work per task, at pauses and at points where the work changes direction. Similar windows from different sessions are then grouped. That way one long session can add several separate examples instead of one blurry average.">
            Motif clusters · repeated pieces of work
          </SectionTitle>
          <p className="mt-1 text-xs text-muted">
            {data.motifCount} window{data.motifCount === 1 ? '' : 's'} from {data.consideredSessions} session
            {data.consideredSessions === 1 ? '' : 's'} · {withSupport.length} group{withSupport.length === 1 ? '' : 's'} seen in{' '}
            {data.minSupport}+ sessions · {data.refusedMotifs.length} window{data.refusedMotifs.length === 1 ? '' : 's'} skipped
            {' · '}{data.excludedEvalRuns} test run{data.excludedEvalRuns === 1 ? '' : 's'} left out
          </p>
        </div>
        <span className={`text-muted transition-transform duration-300 ease-spring ${open ? 'rotate-90' : ''}`}>›</span>
      </button>

      <div className="mt-2 rounded-xl2 bg-warn-soft p-3 text-[11px] leading-relaxed text-warn">{data.calibrationNote}</div>

      {open && (
        <div className="mt-3 space-y-3">
          {data.clusters.map((c) => (
            <MotifClusterCard key={c.clusterId} c={c} reload={reloadAll} />
          ))}
          {data.refusedMotifs.length > 0 && (
            <div className="text-[11px] text-muted">
              <span className="text-ink">Windows skipped before grouping:</span>{' '}
              {data.refusedMotifs.slice(0, 12).map((r) => `${r.motifId} (${r.reasons[0]})`).join(' · ')}
              {data.refusedMotifs.length > 12 ? ` · +${data.refusedMotifs.length - 12} more` : ''}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/**
 * The ADVISORY intent detector's output, shown beside the shape-key clusters it may one day
 * replace.
 *
 * Deliberately read-only — no name field, no author button. The tool-set key it competes with is
 * measurably broken (Bash appears in 99% of sessions, and eleven successful sessions produced
 * eleven groups of one), but "better than a broken thing" is not calibration, and a detector
 * separated on seven hand-labelled pairs from one install has no business creating drafts. It is
 * here to be read and argued with.
 */
function ProcedureClusters() {
  const { data, loading, error } = useApi(() => api.procedureClusters(), []);
  const [open, setOpen] = useState(false);
  if (loading || error || !data) return null;
  const withSupport = data.clusters.filter((c) => c.meetsSupport);

  return (
    <Card className="mt-4">
      <button className="flex w-full items-start justify-between gap-3 text-left" onClick={() => setOpen((v) => !v)}>
        <div>
          <SectionTitle info="A second way of grouping whole sessions, by what they did: the kinds of steps they took, where they wrote files, and what they ran to check the work. The main list above groups by which tools were used. This one is for reading only and cannot draft skills.">
            Procedure clusters · for reference only
          </SectionTitle>
          <p className="mt-1 text-xs text-muted">
            {data.clusters.length} group{data.clusters.length === 1 ? '' : 's'} from {data.consideredSessions} eligible
            session{data.consideredSessions === 1 ? '' : 's'} · {withSupport.length} seen in {data.minSupport}+ sessions
            {data.rejected.length ? ` · ${data.rejected.length} turned away by the checks` : ''}
          </p>
        </div>
        <span className={`text-muted transition-transform duration-300 ease-spring ${open ? 'rotate-90' : ''}`}>›</span>
      </button>

      <div className="mt-2 rounded-xl2 bg-warn-soft p-3 text-[11px] leading-relaxed text-warn">{data.calibrationNote}</div>

      {open && (
        <div className="mt-3 space-y-3">
          {data.clusters.map((c) => (
            <div key={c.clusterId} className="rounded-xl2 border border-hair p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Pill tone={c.meetsSupport ? 'ok' : 'muted'}>{c.support} session{c.support === 1 ? '' : 's'}</Pill>
                <Pill tone="muted">{c.repoName}</Pill>
                <WorkPill type={c.taskType} />
                {c.verificationSink.length
                  ? <span className="text-muted" title="What these sessions ran to check that the work worked (tests, linters, and so on).">proved with <code className="text-ink">{c.verificationSink.join(', ')}</code></span>
                  : <span className="text-warn" title="Nothing in these sessions ran a check that the change worked.">no verification</span>}
                {c.links.length ? <span className="text-muted" title="How alike the two least similar items in this group are. Every pair in the group scores at least this much.">weakest link {Math.min(...c.links.map((l) => l.score)).toFixed(2)}</span> : null}
              </div>
              <div className="mt-1.5 text-sm text-ink">{c.evidence.headline}</div>
              {c.writeBucket !== 'no-writes' && (
                <div className="mt-1 font-mono text-[11px] text-muted">wrote files under {c.writeBucket}</div>
              )}
              <ul className="mt-2 space-y-0.5">
                {c.evidence.sessions.map((s) => (
                  <li key={s.sessionId} className="line-clamp-1 text-[11px] text-muted" title={s.prompt || s.blurb}>
                    · {s.promptLine || s.title || s.blurb}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {data.rejected.length > 0 && (
            <div className="text-[11px] text-muted">
              <span className="text-ink">Skipped before grouping:</span>{' '}
              {data.rejected.map((r) => `${r.sessionId.slice(0, 8)} (${r.reasons[0]})`).join(' · ')}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function ClusterCard({ c, reload }) {
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  // The pre-author gates run server-side before the model call, so the refusal arrives as a 422
  // with the gate result attached. It is shown here rather than flattened into an error string —
  // an override the reviewer cannot read the reasons for is not a decision.
  const [refused, setRefused] = useState(null);
  const valid = /^[a-z0-9][a-z0-9-]{1,60}$/.test(name);
  const tried = c.candidates || [];
  const taken = new Set(tried.map((x) => x.skillName));
  const needsOverride = !!refused;
  const overrideOk = reason.trim().length >= OVERRIDE_MIN;
  const ev = c.evidence || {};

  const author = async () => {
    setBusy(true); setErr('');
    try {
      await api.authorCluster(c.clusterId, name, needsOverride ? { reason: reason.trim() } : null);
      setName(''); setReason(''); setRefused(null); reload();
    } catch (e) {
      if (e.body?.preAuthor) { setRefused(e.body.preAuthor); setErr(''); }
      else setErr(e.message);
    } finally { setBusy(false); }
  };

  return (
    <Card>
      <div className="min-w-0 space-y-2">
        {/* The headline answers "what work is this?" — derived from the sessions' own commit
            subjects, ticket titles and file/area shape. The shape key it replaced answered
            "which tools did they use?", which nobody can name a skill from. */}
        <div className="text-sm leading-snug text-ink">{ev.headline || c.shapeKey}</div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {(ev.workTypes || []).slice(0, 2).map((w) => <WorkPill key={w.value} type={w.value} />)}
          <Pill tone="muted">{c.repoName}</Pill>
          <Pill tone={c.meetsThreshold ? 'ok' : 'warn'}>
            {c.occurrences} session{c.occurrences === 1 ? '' : 's'}
          </Pill>
          {!c.meetsThreshold && (
            <span className="text-muted" title={`The pipeline only drafts a group by itself once it shows up in ${c.minOccurrences} sessions within the capture period. If you author from it here, that is your call, and the draft records that a person chose it.`}>
              below the automatic minimum of {c.minOccurrences}
            </span>
          )}
          {ev.totalSteps ? <span className="text-muted">{ev.totalSteps} steps recorded</span> : null}
        </div>
      </div>

      <ClusterEvidence ev={ev} cluster={c} />

      {tried.length > 0 && (
        <div className="mt-3 space-y-1 border-t border-hair pt-3">
          <div className="text-[11px] text-muted">Already drafted from this group:</div>
          {tried.map((t) => (
            <div key={t.id} className="flex items-center gap-2 text-xs">
              <Pill tone={CANDIDATE_STATUS_TONE[t.status] || 'muted'}>{t.status}</Pill>
              <span className="text-ink">{t.skillName}</span>
            </div>
          ))}
        </div>
      )}

      {needsOverride && (
        <div className="mt-3 border-t border-hair pt-3">
          <PreAuthorVerdict pre={refused} />
          <OverrideReason value={reason} onChange={setReason} />
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input className="field !w-auto min-w-[220px] flex-1" value={name}
          placeholder={tried.length ? 'another-skill-name' : 'name the procedure above, e.g. rebuild-worker'}
          onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={!valid || busy || taken.has(name) || (needsOverride && !overrideOk)}
          onClick={author}
          title={taken.has(name) ? 'a draft with this exact name already came from this group'
            : needsOverride ? 'The pre-author checks stopped this group. To author it anyway, write down why.' : ''}>
          {busy ? 'authoring…' : needsOverride ? 'Author anyway (override)' : 'Author skill'}
        </button>
        {name && !valid && <span className="text-xs text-warn">use only lower-case letters, digits, and hyphens</span>}
        {name && valid && taken.has(name) && <span className="text-xs text-warn">already tried under this name</span>}
      </div>
      {err && <div className="mt-2 text-xs text-bad">{err}</div>}
    </Card>
  );
}

function SessionCard({ s }) {
  const [open, setOpen] = useState(false);
  const c = s.classification;
  const areas = (c.featureAreas || []).map((f) => (f.subArea ? `${f.area}/${f.subArea}` : f.area));
  return (
    <Card hover className={s.advanced ? '' : 'opacity-95'}>
      <div className="flex cursor-pointer items-start justify-between gap-3" onClick={() => setOpen((v) => !v)}>
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`text-muted transition-transform duration-300 ease-spring ${open ? 'rotate-90' : ''}`}>›</span>
            <WorkPill type={c.workType.type} />
            <SourceBadge source={s.source} />
            <EvalRunBadge evalRun={s.evalRun} />
            {areas.slice(0, 4).map((a) => <Pill key={a} tone="muted">{a}</Pill>)}
            <span className="text-xs text-muted">{c.repos.anchor}{c.repos.related?.length ? ` +${c.repos.related.length}` : ''}</span>
          </div>
          {s.title
            ? <div className="text-sm text-ink leading-snug">{s.ticket ? <span className="text-muted">{s.ticket} · </span> : null}{s.title}</div>
            : <div className="text-sm text-muted leading-snug">{s.blurb}{s.pending ? ' · looking up title…' : ''}</div>}
          {s.description ? <div className="relative max-h-16 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]"><Markdown>{s.description}</Markdown></div> : null}
          <div className="text-xs text-muted">{s.reason}</div>
        </div>
        <div className="shrink-0 text-right">
          <SessionShape s={s} />
          <div className="mt-1 text-[11px] text-muted">{s.stepCount} steps · {rel(s.finalizedAt)}</div>
        </div>
      </div>
      {open && (
        <div className="mt-3 ml-5 space-y-2 border-l border-hair pl-3 text-xs text-muted">
          <div><span className="text-ink">Session</span> {s.sessionId}</div>
          <div><span className="text-ink">Work type</span> {c.workType.type} (confidence {c.workType.confidence}). Signals: {c.workType.signals?.join('; ')}</div>
          <div><span className="text-ink">Feature areas</span> {areas.join(', ') || 'none recognized'}</div>
          <div><span className="text-ink">Repos</span> {[c.repos.anchor, ...(c.repos.related || [])].join(', ')}</div>
          {s.prUrl ? <div><span className="text-ink">PR</span> <a href={s.prUrl} target="_blank" rel="noreferrer" className="text-accent">#{s.prNumber} ↗</a></div> : null}
          {s.subagentSessionIds?.length ? <div><span className="text-ink">Subagents</span> {s.subagentSessionIds.join(', ')}</div> : null}
          <div><span className="text-ink">Ended</span> {s.endReason || '—'}</div>
        </div>
      )}
    </Card>
  );
}

function DroppedCard({ d }) {
  return (
    <Card>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span title={DROP_TERMS[d.reason] || 'Dropped during capture.'}><Pill tone="bad">{d.reason}</Pill></span>
          <code className="text-xs text-muted">{d.sessionId?.slice(0, 12)}</code>
        </div>
        <span className="text-[11px] text-muted">{rel(d.ts)}</span>
      </div>
      <div className="mt-2 text-xs text-muted">{DROP_TERMS[d.reason] || 'Dropped during capture.'}{d.ruleIds?.length ? ` (rules: ${d.ruleIds.join(', ')})` : ''}</div>
    </Card>
  );
}

function Metric({ label, value }) {
  return <div><div className="font-display text-lg font-semibold text-ink">{value}</div><div className="eyebrow">{label}</div></div>;
}

// Highlights of a SINGLE (the most recent) captured session — the summary pinned at the very top,
// so you land on "what just happened" and can jump into it.
function FeaturedSession({ s }) {
  // Collapses entirely when there is nothing to show, rather than leaving an empty card's height.
  if (!s?.classification) return null;
  const c = s.classification;
  const areas = (c.featureAreas || []).map((f) => (f.subArea ? `${f.area}/${f.subArea}` : f.area));
  const durationMin = s.finalizedAt && s.startedAt ? Math.max(1, Math.round((new Date(s.finalizedAt) - new Date(s.startedAt)) / 60000)) : null;
  return (
    // No `animate-rise` here: that animation starts at opacity 0 and only becomes visible once the
    // browser advances it. A window that is hidden, occluded or throttled while this card mounts (it
    // mounts first, with the page) never advances it, which left a card-sized EMPTY band above the
    // Pipeline card. The latest session is the first thing on the page; it must not depend on motion.
    <Card>
      <div className="flex items-center justify-between">
        <SectionTitle info="The most recently recorded session. The title comes from its Jira ticket and the description from its GitHub PR.">Latest session</SectionTitle>
        <SessionShape s={s} />
      </div>
      <div className="mt-3">
        {s.title
          ? <h3 className="font-display text-lg font-semibold text-ink">{s.ticket ? <span className="text-muted">{s.ticket} · </span> : null}{s.title}</h3>
          : <h3 className="text-sm text-muted">{s.blurb}{s.pending ? <span> · looking up the ticket and PR…</span> : null}</h3>}
        {s.description ? <div className="mt-1.5 max-h-64 overflow-auto pr-1"><Markdown size="doc">{s.description}</Markdown></div> : null}
        {s.prUrl ? <a href={s.prUrl} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs text-accent">PR #{s.prNumber} ↗</a> : null}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <WorkPill type={c.workType.type} />
        <SourceBadge source={s.source} />
        {areas.slice(0, 6).map((a) => <Pill key={a} tone="muted">{a}</Pill>)}
      </div>
      <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Metric label="Repos" value={[c.repos.anchor, ...(c.repos.related || [])].length} />
        <Metric label="Steps" value={s.stepCount} />
        <Metric label={durationMin ? 'Duration' : 'Ended'} value={durationMin ? `${durationMin}m` : (s.endReason || '—')} />
        <Metric label="When" value={rel(s.finalizedAt)} />
      </div>
      <div className="mt-3 text-xs text-muted">{s.reason}</div>
    </Card>
  );
}

/**
 * Every tab here is an unbounded list that grows with use, so each needs the same two controls.
 * Kept as one component rather than four copies: a filter that behaved differently per tab — or
 * silently matched different fields — would quietly hide rows the reader believes they searched.
 *
 * `schema` names what the query matches (search.js), and the box's "?" lists it. A search box that
 * returns nothing gives no clue whether the term is absent or simply not searched.
 */
function FilteredList({ items, schema, label, placeholder, empty, render }) {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  const searched = searchItems(items, q, schema);
  const needle = searched.active;
  const matches = searched.items;
  const rows = matches.slice((page - 1) * perPage, page * perPage);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <SearchBox className="min-w-[280px]" value={q} placeholder={placeholder} schema={schema} warnings={searched.warnings}
          onChange={(v) => { setQ(v); setPage(1); }} />
        {needle && <span className="text-muted">{matches.length} of {items.length} {label}</span>}
      </div>
      {matches.length === 0
        ? <Card><Empty>{needle ? `No ${label} match “${q}”.` : empty}</Empty></Card>
        : <div className="grid grid-cols-1 gap-3">{rows.map((it, i) => render(it, i))}</div>}
      {matches.length > perPage && (
        <Pager total={matches.length} page={page} perPage={perPage}
          onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} label={label} />
      )}
    </div>
  );
}

/**
 * What a cluster search matches. Deliberately the same facts the card SHOWS — filtering on a
 * grouping key nobody reads returns nothing for every term a reader would actually type.
 */
const CLUSTER_SCHEMA = schemaOf([
  ['repo', (c) => c.repoName, 'repo the work happened in'],
  ['title', (c) => c.evidence?.headline, 'cluster headline', { aliases: ['headline'] }],
  ['ticket', (c) => (c.evidence?.sessions || []).map((s) => s.ticket), 'ticket keys'],
  ['session', (c) => (c.evidence?.sessions || []).map((s) => `${s.title || ''} ${s.blurb || ''} ${s.promptLine || ''}`), 'session titles, summaries and prompts'],
  ['commit', (c) => c.evidence?.commits || [], 'commit messages'],
  ['area', (c) => (c.evidence?.areas || []).map((a) => a.value), 'feature areas'],
  ['command', (c) => (c.evidence?.topCommands || []).map((x) => x.value), 'commands run', { aliases: ['cmd'] }],
  ['file', (c) => (c.evidence?.topFiles || []).map((f) => f.value), 'files touched'],
  ['skill', (c) => (c.candidates || []).map((x) => x.skillName), 'skills drafted from it'],
  ['shape', (c) => c.shapeKey, 'grouping key (repo + tools used)'],
  ['sessions', (c) => (c.evidence?.sessions || []).length, 'number of sessions, e.g. sessions:>=3', { numeric: true }],
], { examples: ['repo:web-app', 'area:messaging sessions:>=3', 'command:pytest -skill:any'] });

/** What a session search matches. Shared by the Sessions and Pending tabs so they stay identical. */
const SESSION_SCHEMA = schemaOf([
  ['title', (s) => s.title, 'ticket or PR title'],
  ['ticket', (s) => s.ticket, 'ticket key'],
  ['summary', (s) => s.blurb, 'session summary', { aliases: ['blurb'] }],
  ['reason', (s) => s.reason, 'why it did or did not qualify'],
  ['source', (s) => s.source, 'where the title came from'],
  ['worktype', (s) => s.classification?.workType?.type, 'work type, e.g. bugfix', { aliases: ['type'] }],
  ['repo', (s) => s.classification?.repos?.anchor, 'main repo'],
  ['area', (s) => (s.classification?.featureAreas || []).map((f) => `${f.area} ${f.subArea || ''}`), 'feature areas'],
  ['skill', (s) => s.skills || [], 'skills the session loaded'],
], { examples: ['repo:web-app worktype:bugfix', 'skill:none', 'ticket:PROJ-'] });

const DROP_SCHEMA = schemaOf([
  ['session', (d) => d.sessionId, 'session id'],
  ['reason', (d) => d.reason, 'why capture dropped it'],
], { examples: ['reason:redaction'] });

function TabBar({ tab, setTab, counts }) {
  const tabs = [['review', `In review (${counts.review})`], ['clusters', `Clusters (${counts.clusters})`], ['sessions', `Sessions (${counts.sessions})`], ['pending', `Pending (${counts.pending})`], ['dropped', `Dropped (${counts.dropped})`]];
  return (
    /* Scrolls within itself rather than widening the page — see the top nav in App.jsx. A row of
       fixed-width tabs is the third instance of this defect in the app, and all three fail the same
       way: a flex item's default `min-width: auto` makes it widen its parent instead of shrinking. */
    <div className="no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-hair">
      {tabs.map(([id, label]) => (
        <button key={id} onClick={() => setTab(id)}
          className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${tab === id ? 'text-ink border-b-2 border-accent -mb-px' : 'text-muted hover:text-ink'}`}>{label}</button>
      ))}
    </div>
  );
}

export default function Review() {
  // The queue asks for `active` only. It used to fetch every candidate ever created — terminal
  // `failed` records included — while calling itself a review queue and rendering "No candidates
  // awaiting review" when empty. History is worth keeping (a failed attempt's `failureReason` is how
  // you diagnose why authoring stopped) but it is not work, so it lives behind the toggle.
  const [showHistory, setShowHistory] = useUrlState('history', '');
  const { data, loading, error, reload } = useApi(
    () => api.candidates(undefined, showHistory ? undefined : 'active'), [showHistory]);
  const sess = useApi(() => api.sessions(), []);
  const clusters = useApi(() => api.clusters(), []);
  const [tab, setTab] = useUrlState('qtab', 'review');
  // A candidate names a skill; the catalog adds the rest when that skill already exists, so the queue
  // searches like the skills page plus the two fields only a candidate has.
  const catalog = useSkillCatalog();
  const candidateSchema = skillSchema((c) => catalog.byName.get(c.skillName) ?? skillRecord({ name: c.skillName }), {
    status: { get: (c) => c.status, help: 'candidate status, e.g. awaiting_review' },
    cluster: { get: (c) => c.clusterId, help: 'id of the group it was drafted from' },
  });
  // A candidate id opens the detail view IN PLACE of the queue. Deep-linkable via ?candidate=<id>
  // so the "your skill is ready for review" prompt after authoring can land the user directly on it.
  const [params, setParams] = useSearchParams();
  const openId = params.get('candidate');
  // A reload keeps the page: the open draft holds typed text, and the message its last action left.
  if (loading && !data) return <Loading label="Loading review queue…" />;
  if (error) return <ErrorNote error={error} />;
  const cands = data?.candidates || [];
  const hiddenHistory = Math.max(0, (data?.totalIncludingHistory ?? cands.length) - cands.length);
  const sessions = sess.data?.sessions || [];
  const dropped = sess.data?.dropped || [];
  const pending = sessions.filter((s) => s.pending);
  const clusterList = clusters.data?.clusters || [];
  const counts = { review: cands.length, clusters: clusterList.length, sessions: sessions.length, pending: pending.length, dropped: dropped.length };
  // Reloading BOTH matters: authoring a cluster creates a candidate, so the review list and the
  // cluster list's per-cluster candidate list also goes stale at the same moment.
  const reloadAll = () => { reload(); clusters.reload(); };
  const openCandidate = (id) => { const n = new URLSearchParams(params); n.set('candidate', id); setParams(n); };
  const closeCandidate = () => { const n = new URLSearchParams(params); n.delete('candidate'); setParams(n); };
  // Keeps the open tab (Gates / Files / Author) across candidates, but not an open FILE path,
  // which belongs to the previous draft.
  const navigateCandidate = (id) => { const n = new URLSearchParams(params); n.set('candidate', id); n.delete('file'); setParams(n); };

  // key: each candidate gets fresh local state (busy, reject reason, Tier-3 prompt) when paging.
  if (openId) {
    return <CandidateDetail key={openId} id={openId} onClose={closeCandidate} reload={reloadAll}
      queue={cands.map((c) => c.id)} onNavigate={navigateCandidate} />;
  }

  return (
    <div className="space-y-5">
      <div className="flex items-end justify-between">
        <h2 className="font-display text-2xl font-semibold text-ink">Review queue</h2>
      </div>
      <FeaturedSession s={sessions[0]} />
      <PipelineBar />
      <TabBar tab={tab} setTab={setTab} counts={counts} />

      {tab === 'review' && (
        <>
          <LibraryProposals />
          {(hiddenHistory > 0 || showHistory) && (
            <div className="flex items-center justify-between rounded-xl2 border border-hair px-3 py-2 text-xs text-muted">
              <span>
                {showHistory
                  ? 'Showing every draft, including failed, rejected, and replaced ones.'
                  : `${hiddenHistory} finished attempt${hiddenHistory === 1 ? '' : 's'} hidden (failed, rejected, replaced by a newer draft, or merged).`}
              </span>
              <button className="btn" onClick={() => setShowHistory(showHistory ? '' : '1')}>
                {showHistory ? 'Show queue only' : 'Show history'}
              </button>
            </div>
          )}
          <FilteredList
            items={cands} label="candidates"
            schema={candidateSchema}
            placeholder="Search any skill field, plus status: and cluster:…"
            empty="Nothing is waiting for review. When the pipeline drafts a skill, it shows up here for you to approve or reject."
            render={(c) => <CandidateCard key={c.id} c={c} onOpen={openCandidate} />} />
        </>
      )}

      {tab === 'clusters' && (
        <div className="space-y-4">
          <p className="text-sm text-muted">
            Each card is a group of recorded sessions that look like the same kind of work, with the
            commits, commands, and files behind it. Use that to name the skill. The grouping is rough
            (same repo, same tools), so read the sessions before you decide a group is one skill. The
            pipeline only drafts a group by itself after it shows up{' '}
            {clusterList[0]?.minOccurrences ?? 3} times, which rarely happens for one developer, so
            you can author from any card here. The draft then goes through the same checks and still
            needs your approval.
          </p>
          <RejectionsPanel />
          <FilteredList
            items={clusterList} label="clusters"
            schema={CLUSTER_SCHEMA}
            placeholder="Filter by repo, ticket, title, area, command, or file…"
            empty="No recorded sessions to group yet."
            render={(c) => <ClusterCard key={c.clusterId} c={c} reload={reloadAll} />} />
          <MotifClusters onAuthored={reloadAll} />
          <ProcedureClusters />
        </div>
      )}

      {tab === 'sessions' && (
        <div className="space-y-4">
          <p className="text-sm text-muted">Recorded sessions, and whether each one moved toward a skill. Open one to see how it was classified and why it did or did not count.</p>
          <FilteredList
            items={sessions} label="sessions"
            schema={SESSION_SCHEMA}
            placeholder="Filter by skill, title, ticket, repo, or work type…"
            empty="No captured sessions yet."
            render={(s) => <SessionCard key={s.sessionId} s={s} />} />
        </div>
      )}

      {tab === 'pending' && (
        <div className="space-y-4">
          <p className="text-sm text-muted">Recorded sessions whose ticket title and PR description haven't been looked up yet. The lookup in Jira and GitHub happens when new captures are processed. Until then, each session shows an automatic summary.</p>
          <FilteredList
            items={pending} label="sessions"
            schema={SESSION_SCHEMA}
            placeholder="Filter by skill, title, ticket, repo, or work type…"
            empty="Nothing pending. Every session has its title and description."
            render={(s) => <SessionCard key={s.sessionId} s={s} />} />
        </div>
      )}

      {tab === 'dropped' && (
        <div className="space-y-4">
          <p className="text-sm text-muted">Sessions thrown away while recording because they might hold a secret or touched a sensitive file. Each one shows the reason.</p>
          <FilteredList
            items={dropped} label="drops"
            schema={DROP_SCHEMA}
            placeholder="Filter by session id or drop reason…"
            empty="Nothing dropped. Every recorded session passed the secret scan."
            render={(d, i) => <DroppedCard key={`${d.sessionId}-${i}`} d={d} />} />
        </div>
      )}
    </div>
  );
}
