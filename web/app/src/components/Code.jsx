/**
 * Code.jsx — file content with line numbers, for reading and for editing.
 *
 * ONE CONSTRAINT DRIVES THE WHOLE DESIGN: a line number is only true if one source line occupies
 * one rendered row. Soft wrapping breaks that — a wrapped line takes two rows and every number
 * below it points at the wrong text — and a gutter that drifts is worse than no gutter, because
 * it is confidently wrong. So content here does NOT wrap; long lines scroll horizontally, which
 * is what an editor does and what makes "line 42" mean something you can act on.
 *
 * The gutter and the content are separate elements, so their line boxes must be identical by
 * construction rather than by coincidence: both use the same font stack, size, line-height and
 * vertical padding, declared once in LINE and PAD below. Change one and you change both.
 *
 * Rendered markdown is deliberately NOT numbered elsewhere in the app — it is prose the reader is
 * judging, not source they are locating a line in.
 */
import { useRef } from 'react';

/** Shared metrics. Gutter rows and content rows are the same height only because of these. */
const LINE = 'font-mono text-[11px] leading-[1.6]';
const PAD = 'py-3';

const countLines = (text) => Math.max(1, String(text ?? '').split('\n').length);

function Gutter({ count, innerRef, tone = 'text-muted/60' }) {
  return (
    <div ref={innerRef} aria-hidden="true"
      className={`${LINE} ${PAD} shrink-0 select-none overflow-hidden border-r border-hair bg-hair/20 px-2 text-right ${tone}`}>
      {Array.from({ length: count }, (_, i) => <div key={i}>{i + 1}</div>)}
    </div>
  );
}

/**
 * Read-only file content with a line gutter.
 *
 * `max` is a Tailwind max-height class; the gutter scrolls WITH the content because both live
 * inside the one scrolling box, so there is no synchronisation to get wrong.

 */
export function CodeBlock({ children, max = 'max-h-[34rem]', tone = 'text-ink' }) {
  const text = String(children ?? '');
  return (
    <div className={`${max} overflow-auto rounded-lg border border-hair bg-bg`}>
      <div className="flex min-w-max">
        <Gutter count={countLines(text)} />
        <pre className={`${LINE} ${PAD} flex-1 whitespace-pre px-3 ${tone}`}>{text}</pre>
      </div>
    </div>
  );
}

/**
 * An editable textarea with a line gutter.
 *
 * A textarea cannot host its own gutter, so the gutter is a sibling and the two are kept aligned
 * by SCROLL SYNC: the textarea is the only thing that scrolls, and its scrollTop is mirrored onto
 * the gutter on every scroll event. `wrap="off"` is load-bearing — with wrapping on, the textarea
 * would reflow long lines and the gutter, which cannot see that reflow, would silently desync.
 */
export function CodeEditor({ value, onChange, rows = 26, ...rest }) {
  const gutterRef = useRef(null);
  const onScroll = (e) => {
    if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
  };
  return (
    <div className="mt-2 flex overflow-hidden rounded-lg border border-hair bg-bg focus-within:border-hair-strong">
      <Gutter count={countLines(value)} innerRef={gutterRef} />
      <textarea
        {...rest}
        rows={rows}
        wrap="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={onScroll}
        className={`${LINE} ${PAD} flex-1 resize-y overflow-auto whitespace-pre border-0 bg-transparent px-3 text-ink outline-none`}
      />
    </div>
  );
}
