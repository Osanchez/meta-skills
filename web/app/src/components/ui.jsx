import { createPortal } from 'react-dom';
// Shared presentational primitives — the design system's building blocks.

export function Card({ children, className = '', hover = false, style }) {
  return <div className={`card ${hover ? 'card-hover' : ''} ${className}`} style={style}>{children}</div>;
}

export function SectionTitle({ children, right, info }) {
  return (
    <div className="flex items-center justify-between">
      <span className="flex items-center gap-1.5">
        <span className="eyebrow">{children}</span>
        {info ? <span title={info} className="inline-flex h-3.5 w-3.5 cursor-help items-center justify-center rounded-full border border-hair-strong text-[9px] text-muted">?</span> : null}
      </span>
      {right ? <span className="text-xs text-muted">{right}</span> : null}
    </div>
  );
}

/** A labelled value inside a card — the Revision/Score/Owner/Category row on a skill header. */
export const Stat = ({ k, v, sub }) => (
  <div><div className="text-lg font-display font-semibold text-ink truncate" title={String(v)}>{v}</div><div className="eyebrow">{k}</div>{sub ? <div className="text-[11px] text-muted mt-0.5">{sub}</div> : null}</div>
);

export function StatCard({ label, value, hint }) {
  return (
    <Card hover className="animate-rise">
      <div className="text-4xl font-display font-semibold tracking-tight text-ink">{value}</div>
      <div className="mt-1 flex items-center gap-1.5">
        <span className="eyebrow">{label}</span>
        {hint ? <span title={hint} className="inline-flex h-3.5 w-3.5 cursor-help items-center justify-center rounded-full border border-hair-strong text-[9px] text-muted">?</span> : null}
      </div>
    </Card>
  );
}

export function Bar({ label, count, max, sub }) {
  const pct = max ? Math.round((count / max) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-sm">
        <span className="text-ink">{label}{sub ? <span className="text-muted"> · {sub}</span> : null}</span>
        <span className="text-muted tabular-nums">{count}</span>
      </div>
      <div className="h-1 rounded-pill bg-hair overflow-hidden">
        <div className="h-full rounded-pill bg-accent transition-all duration-700 ease-spring" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Pill({ children, tone = 'muted', title }) {
  const tones = {
    muted: 'bg-hair text-muted',
    accent: 'bg-accent-soft text-accent',
    ok: 'bg-ok-soft text-ok',
    warn: 'bg-warn-soft text-warn',
    bad: 'bg-bad-soft text-bad',
    // Same shape as a filled pill, drawn as an outline: for a value that is REAL but not counted.
    // Used for feature areas a window touched incidentally — dropping them to grey prose made them
    // read as an afterthought, and a reader could not tell why only some areas were badged.
    outline: 'border border-hair-strong bg-transparent text-muted',
  };
  return <span title={title} className={`pill ${tones[tone] || tones.muted}`}>{children}</span>;
}

export function Empty({ children }) {
  return <div className="py-8 text-center text-sm text-muted">{children}</div>;
}

export function Loading({ label = 'Loading…' }) {
  return <div className="py-16 text-center text-sm text-muted animate-pulse">{label}</div>;
}

export function ErrorNote({ error }) {
  return <div className="rounded-xl2 border border-hair-strong bg-bad-soft p-4 text-sm text-bad">{String(error?.message || error)}</div>;
}

/**
 * A modal that is actually on top of everything.
 *
 * PORTALLED TO document.body, deliberately. `position: fixed` is resolved against the nearest
 * ancestor that establishes a containing block, and `.card` sets `backdrop-filter` — so a modal
 * rendered inside a card is trapped INSIDE that card, centred on it and clipped by it, no matter
 * what `fixed inset-0 z-50` claims. Every overlay in this app must portal or it works only where
 * it happens to have no glass ancestor, which is a property of where it was written rather than
 * of the component.
 *
 * The panel is OPAQUE (`bg-panel-solid`): the glass surface is right for a card on the page and
 * wrong for a dialog, where the page showing through makes the modal read as part of it.
 */
export function Modal({ onClose, children, className = 'max-w-2xl' }) {
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/70 p-6"
      onClick={onClose}>
      <div className={`w-full ${className} my-auto rounded-xl2 border border-hair-strong bg-panel-solid p-4 shadow-glass`}
        onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
