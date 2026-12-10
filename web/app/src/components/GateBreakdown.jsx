/**
 * GateBreakdown.jsx — the ONE gate-by-gate breakdown, shared by the Skills Tests tab and the
 * Review queue.
 *
 * Same reason SkillFiles.jsx exists: the two pages grew separate renderings of the same idea
 * (Skills had per-check "what was checked" explanations, Review had findings and re-run actions;
 * each had what the other needed), and every future fix would have had to be made twice.
 *
 * Wording discipline: `how` / `expected` / `fix` arrive ON the row data — lib/remediation.mjs is
 * the single source and the routes inject it — so this file renders and never invents. A check the
 * server sent no wording for shows nothing rather than a guess.
 */
import { useState, useEffect } from 'react';
import { Empty } from './ui.jsx';
import { api } from '../api.js';

/**
 * One gate, one card, top to bottom — the shape a reader trying to PASS needs.
 *
 * The header states the question the gate asks, what it costs to run, what it feeds in the
 * combined score, and — because the free gates are structural — what a pass does NOT prove.
 * `actions` is the review page's re-run controls; the live library has none.
 *
 * COLLAPSED BY DEFAULT — all of them. Five stacked cards of check rows buried whichever one had
 * work in it; folded, the five headers are a scannable index of where this skill stands, and the
 * RESULT CHIP rides on the header so every verdict reads without expanding anything.
 * `defaultOpen` opens a card for a caller that knows better.
 *
 * `doesNotProve` is no longer a footer under every card — five permanent caveat blocks were
 * noise, and noise is not a safeguard: a warning nobody reads protects nothing. The sentence is
 * NOT deleted, because the standing rule that a structural pass is not evidence of quality
 * depends on it being answerable; it is the hover title on the result chip, where the reader is
 * already looking when they read the verdict.
 *
 * `actions` sit outside the toggle so clicking a re-run button never folds the card underneath it.
 */
/**
 * NAMING. One sequence, read top to bottom, and a skill passes by clearing every gate. Each gate is
 * named for what it checks, and that name is the one the code, the CLI and stored results use
 * (lib/gate-ids.mjs). The number in the circle is only the step's POSITION here, never a name: this
 * page used to say "Gate 1" for what the pipeline called Gate 4 — a third vocabulary on top of the
 * numbered and lettered ones, with no way for a reader to map one onto another.
 */
export function GateSection({ n, title, asks, cost, feeds, result, resultTone, doesNotProve, actions, defaultOpen, children }) {
  const chip = { ok: 'text-ok border-ok/40', warn: 'text-warn border-warn/40', bad: 'text-bad border-bad/40', muted: 'text-muted border-hair', accent: 'text-accent border-accent/40' };
  const [open, setOpen] = useState(defaultOpen ?? false);
  // `defaultOpen` is also a LATER signal, not only the initial one: the Tier-3 gate asks to open
  // when a run is in flight, and the queue that says so loads after mount. Opening is the only
  // direction taken here — a reader who folds a gate keeps it folded until the signal changes.
  useEffect(() => { if (defaultOpen) setOpen(true); }, [defaultOpen]);
  return (
    <section className="section">
      {/* The head is a different tint from the body on purpose — a title bar the same colour as
          what it opens onto is what made five stacked gates read as one undifferentiated column. */}
      <header className={`section-head flex items-start gap-2.5 ${open ? '' : 'section-head-closed'}`}>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          title={open ? 'Collapse this gate' : 'Expand this gate'}
          className="section-head-btn flex min-w-0 flex-1 items-start gap-2.5 p-3 text-left">
          <span title={`Step ${n}. A skill passes by clearing every gate in order.`}
            className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-hair-strong bg-panel-solid text-[10px] font-semibold text-ink">{n}</span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-semibold text-ink">{title}</span>
              {/* The result rides on the HEADER, so it is readable folded — and carries the
                  "does not prove" caveat as its title, so the verdict and its limit are the
                  same object rather than a block of prose at the bottom of the card. */}
              {result != null && (
                <span className={`rounded-pill border px-2 text-[11px] tabular-nums ${chip[resultTone ?? 'muted']}`}
                  title={doesNotProve ? `A pass here does NOT prove: ${doesNotProve}` : undefined}>{result}</span>
              )}
            </div>
            <div className="text-xs text-muted">{asks}</div>
            {cost || feeds ? (
              <div className="mt-0.5 text-[11px] text-muted opacity-80">{cost}{feeds ? <> · <span className="text-ink/70">{feeds}</span></> : null}</div>
            ) : null}
          </div>
          <span className={`mt-0.5 shrink-0 text-xs text-muted transition-transform duration-200 ${open ? 'rotate-90' : ''}`} aria-hidden="true">›</span>
        </button>
        {actions ? <div className="flex shrink-0 items-center gap-2 p-3 pl-0">{actions}</div> : null}
      </header>
      {open ? <div className="section-body">{children}</div> : null}
    </section>
  );
}

/**
 * Re-run one check, right where its verdict is.
 *
 * Every free check is already recomputed on every page read, so this is not about freshness — it is
 * about the question somebody EDITING a skill has: *I changed the file for this one check, did it
 * move?* A page reload recomputes forty checks and shows forty verdicts with no before, so the
 * answer had to be found by eye. This one reports the delta against the check's own last run.
 *
 * A first run says so. It does NOT render a delta of zero — that would be a comparison against a
 * value nobody measured, which is the "absence read as a result" failure this app keeps finding.
 */
function RecheckButton({ skill, checkId, onResult }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');

  const run = async (e) => {
    e.preventDefault();     // inside a <summary>/<details>: re-running must not toggle the row
    e.stopPropagation();
    setBusy(true); setErr('');
    try {
      const r = await api.runSkillCheck(skill, checkId);
      setResult(r);
      onResult?.(r);
    } catch (x) { setErr(x.message); } finally { setBusy(false); }
  };

  const delta = result?.delta;
  const word = result == null ? null
    : result.previous == null ? 'first run, nothing to compare against'
      : result.changed === false ? 'unchanged since the last run'
        : delta == null ? 'changed'
          : `${delta > 0 ? '+' : ''}${delta} since the last run`;

  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {result && (
        <span className={`text-[10px] ${result.changed ? 'text-ok' : 'text-muted'}`}>{word}</span>
      )}
      {err && <span className="text-[10px] text-bad" title={err}>failed</span>}
      <button type="button" onClick={run} disabled={busy}
        title="Re-runs just this check against the file on disk and shows what changed since last time. Free: it only reads files."
        className="rounded-pill border border-hair px-1.5 text-[10px] text-muted hover:border-hair-strong hover:text-ink disabled:opacity-50">
        {busy ? '…' : 're-run'}
      </button>
    </span>
  );
}

/**
 * One check. A FAILED check renders open — findings, what was checked, and how to fix it, since
 * that reader has work to do. A NOT-RUN check (pass === null) also renders open: for Tier 3 the
 * fix text IS the call to action, and folding it away is how absence once read as success. A
 * passing one collapses to a row; expanding answers "what was actually done for this?", the
 * question a bare green tick never answers.
 *
 * `skill` + `checkId` add the re-run control. Both are needed — a check with no stable id is not
 * addressable, and rendering the button anyway would offer an action that cannot work.
 */
export function CheckRow({ pass, partial, label, sub, right, how, fix, expected, findings, badge, skill, checkId, onRecheck }) {
  const notRun = pass === null || pass === undefined;
  const recheck = skill && checkId
    ? <RecheckButton skill={skill} checkId={checkId} onResult={onRecheck} />
    : null;
  const icon = pass ? '✓' : partial ? '~' : notRun ? '–' : '✗';
  const toneCls = pass ? 'text-ink' : notRun ? 'text-muted' : partial ? 'text-warn' : 'text-warn';
  const head = (
    <div className="flex flex-1 items-baseline justify-between gap-3">
      <span className={`text-sm ${toneCls}`}>
        {icon} {label}{sub ? <span className="ml-1 text-xs text-muted">· {sub}</span> : null}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {badge ? <span className="rounded-pill border border-hair px-1.5 text-[10px] text-muted">{badge}</span> : null}
        {right != null && <span className="tabular-nums text-xs text-muted">{right}</span>}
        {recheck}
      </span>
    </div>
  );
  if (!pass) {
    return (
      <div className={`well p-2 ${notRun ? '' : 'border-warn/30 bg-warn-soft'}`}>
        {head}
        {findings?.length ? <p className="mt-1 text-[11px] text-bad">Found: {findings.join(' · ')}</p> : null}
        {how ? <p className="mt-1 text-[11px] text-muted"><span className="text-ink/70">What was checked:</span> {how}</p> : null}
        {expected ? <p className="mt-1 text-[11px] text-muted"><span className="text-ink/70">Expected:</span> {expected}</p> : null}
        {fix ? <p className={`mt-1 text-[11px] ${notRun ? 'text-muted' : 'text-warn'}`}><span className="font-medium">To pass:</span> {fix}</p> : null}
      </div>
    );
  }
  return (
    <details className="group rounded-lg px-2 py-1 hover:bg-hair/30">
      <summary className="flex cursor-pointer list-none items-baseline gap-2 [&::-webkit-details-marker]:hidden">
        <span className="text-[10px] text-muted transition-transform group-open:rotate-90">▸</span>
        {head}
      </summary>
      {how ? <p className="mt-1 pl-4 text-[11px] text-muted"><span className="text-ink/70">What was checked:</span> {how}</p> : null}
    </details>
  );
}

/** Parse a cached breakdown string ("✓ (+10) label" / "✗ ( 0) label") — the fallback when the
 *  route could not compute live checks with ids. The space inside "( 0)" is real; the first
 *  version of this regex missed it and filed the corpus's only failing check under "Met". */
export function parseBreakdownLine(b) {
  const m = String(b).trim().match(/^([✓✗x×~])\s*\(\s*([+-]?\d+)\s*\)\s*(.*)$/);
  return m ? { pass: m[1] === '✓', weight: Number(m[2]), label: m[3] } : { pass: null, weight: null, label: String(b).trim() };
}

/** `skill` is optional: without it the rows render exactly as before, minus the re-run control.
 *  The Review queue passes a candidate, not an installed skill, and has no checks route to hit. */
export function StructureChecks({ structure, skill, onRecheck }) {
  // Prefer live checks (stable ids → server-injected wording, real weights). The cached snapshot
  // only has rendered strings, where a failure reads "( 0)" and its true weight is unknowable —
  // those rows say "not earned" rather than inventing a number.
  const rows = structure.checks?.length ? structure.checks : (structure.breakdown || []).map(parseBreakdownLine);
  const missed = rows.filter((r) => r.pass === false);
  const met = rows.filter((r) => r.pass !== false);
  if (!rows.length) return <Empty>no checks recorded</Empty>;
  return (
    <div className="space-y-1">
      {missed.map((r, i) => (
        <CheckRow key={r.id ?? i} pass={false} label={r.label} how={r.how} fix={r.fix}
          skill={skill} checkId={r.id} onRecheck={onRecheck}
          right={r.weight != null && structure.checks?.length ? `0 of ${r.weight}` : 'not earned'} />
      ))}
      {met.map((r, i) => (
        <CheckRow key={r.id ?? i} pass label={r.label} how={r.how}
          skill={skill} checkId={r.id} onRecheck={onRecheck}
          right={r.weight != null ? `+${r.weight}` : ''} />
      ))}
    </div>
  );
}

export function RubricChecks({ rubric, skill, onRecheck }) {
  return (
    <div className="space-y-1">
      <p className="mb-2 text-[11px] text-muted">
        Each criterion scores <strong className="text-ink">0–2</strong>: ✓ 2 = fully met, ~ 1 = partly, ✗ 0 = missing.
        Needs {rubric.threshold}/{rubric.max} to pass. Criteria marked <strong className="text-ink">proxy</strong> are
        simple text searches standing in for a judgment call, so treat them as rough signals.
      </p>
      {[...rubric.criteria].sort((x, y) => x.score - y.score).map((c) => {
        const [title, subtitle] = String(c.label).split('—').map((t) => t.trim());
        return (
          <CheckRow key={c.id} pass={c.score >= 2} partial={c.score === 1}
            label={c.approximate ? `${title} (proxy)` : title} sub={subtitle}
            skill={skill} checkId={c.id} onRecheck={onRecheck}
            right={`${c.score}/2`} how={c.how} fix={c.score < 2 ? c.fix : null} />
        );
      })}
    </div>
  );
}
