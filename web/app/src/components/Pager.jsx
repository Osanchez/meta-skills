import { useMemo } from 'react';

const SIZES = [5, 10, 25, 50, 100];

function pageNumbers(page, count) {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);
  const set = new Set([1, count]);
  for (let p = page - 2; p <= page + 2; p++) if (p > 0 && p <= count) set.add(p);
  const s = [...set].sort((a, b) => a - b);
  const out = [];
  s.forEach((n, i) => { if (i && n - s[i - 1] > 1) out.push(null); out.push(n); });
  return out;
}

// Controlled pager: parent owns { page, perPage } state.
export function Pager({ total, page, perPage, onPage, onPerPage, label = 'items' }) {
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  const p = Math.min(page, pageCount);
  const nums = useMemo(() => pageNumbers(p, pageCount), [p, pageCount]);
  const first = total === 0 ? 0 : (p - 1) * perPage + 1;
  const last = Math.min(p * perPage, total);
  const Btn = ({ n, children, active, disabled, title }) => (
    <button className={`btn !px-2.5 !py-1 min-w-[26px] justify-center ${active ? '!border-accent !bg-accent-soft !text-accent' : ''}`}
      disabled={disabled} title={title} onClick={() => !disabled && !active && onPage(n)}>{children}</button>
  );
  // `flex-wrap` and the `min-w-0` below are load-bearing on a narrow window: the count text, the
  // per-page select and up to nine page buttons are ~390px of fixed content, and without them the
  // row refused to shrink and pushed the whole PAGE into horizontal scroll rather than wrapping
  // onto a second line. Same defect as the top nav, and the same reason — a flex item defaults to
  // `min-width: auto`, so it will widen its parent before it will shrink itself.
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2 text-xs">
      <span className="min-w-0 text-muted">{total === 0 ? `No ${label}` : `${first}–${last} of ${total} ${label}`}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-muted">Per page</span>
        <select className="field !w-auto !py-1.5" value={perPage} onChange={(e) => onPerPage(Number(e.target.value))}>
          {SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <div className="flex flex-wrap items-center gap-1">
          <Btn n={p - 1} disabled={p <= 1} title="Previous">‹</Btn>
          {nums.map((n, i) => n === null
            ? <span key={`g${i}`} className="px-1 text-muted select-none">…</span>
            : <Btn key={n} n={n} active={n === p}>{n}</Btn>)}
          <Btn n={p + 1} disabled={p >= pageCount} title="Next">›</Btn>
        </div>
      </div>
    </div>
  );
}
