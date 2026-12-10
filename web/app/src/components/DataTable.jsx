import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { Pager } from './Pager.jsx';

/**
 * The hub's data table. Every list of records uses it, so they all behave the same way:
 *
 * - Columns can be shown or hidden (the cog menu), dragged to a new position, and resized by
 *   dragging the right edge of a header. Clicking a header sorts by it.
 * - The Filters menu holds one filter per column, hidden columns included. It opens over the page,
 *   so the table never moves. A filter only works out its values when you open it, so a long list
 *   costs nothing until you look.
 * - The arrangement (order, hidden columns, widths, sort, page size) is saved on the
 *   server per table, the same way the dashboard layout is, so it survives leaving the page and
 *   reads the same from any browser. Filters are not saved: a filter you forgot about would
 *   quietly hide rows the next time you came back.
 *
 * A column:
 *   id          stable id, lowercase with dashes; it is what the saved layout refers to
 *   label       header text; title is the header tooltip
 *   render(row) the cell; defaults to value(row)
 *   value(row)  what sorting and filtering use (string, number, array or null)
 *   sortValue   optional, overrides value for sorting only
 *   filter      'values' (pick from a list), 'range' (min/max) or 'text' (contains); omit for none
 *   filterValues(row) the values a row has for a 'values' filter; defaults to value(row)
 *   defaultHidden, hideable (false keeps it always shown), width (px, the starting width once resized)
 *   defaultFilter  list this column's filter at the top of the panel, already open; the other
 *               filters sit under "More filters"
 *   quickFilter  also offer this 'values' filter as a dropdown beside the Filters button
 *   className   extra classes for the cell
 *
 * renderExpanded(row), when it returns something, draws a full-width row under that row (for a
 * table whose rows open to show more).
 */

let layoutsPromise = null;
const layoutCache = {};

function loadLayouts() {
  if (!layoutsPromise) layoutsPromise = api.tableLayouts().then((r) => r.tables || {}).catch(() => ({}));
  return layoutsPromise;
}

/** The saved layout for one table: undefined while loading, null when never customised. */
function useSavedLayout(id) {
  const [saved, setSaved] = useState(id in layoutCache ? layoutCache[id] : undefined);
  const pending = useRef(null);
  const timer = useRef(null);

  useEffect(() => {
    let live = true;
    if (id in layoutCache) { setSaved(layoutCache[id]); return undefined; }
    loadLayouts().then((all) => {
      if (!live) return;
      if (!(id in layoutCache)) layoutCache[id] = all[id] ?? null;
      setSaved(layoutCache[id]);
    });
    return () => { live = false; };
  }, [id]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (pending.current) {
      const body = pending.current;
      pending.current = null;
      api.saveTableLayout(id, body).catch(() => { /* the next change saves again */ });
    }
  }, [id]);

  // Leaving the page must not drop the last change, so a pending save goes out on unmount.
  useEffect(() => flush, [flush]);

  const save = useCallback((layout) => {
    layoutCache[id] = layout;
    setSaved(layout);
    pending.current = layout;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 400);
  }, [id, flush]);

  const reset = useCallback(() => {
    clearTimeout(timer.current);
    pending.current = null;
    layoutCache[id] = null;
    setSaved(null);
    api.resetTableLayout(id).catch(() => { /* stays reset on screen; the server keeps the old one */ });
  }, [id]);

  return [saved, save, reset];
}

const DEFAULT_WIDTH = 160;
const MIN_WIDTH = 48;
const MAX_WIDTH = 1200;

/** Saved layout + the current columns -> what to draw. New columns land where the code puts them. */
function resolveLayout(columns, saved, { defaultSort, defaultPageSize }) {
  const ids = columns.map((c) => c.id);
  const byId = new Map(columns.map((c) => [c.id, c]));
  const order = (saved?.order ?? []).filter((id) => byId.has(id));
  ids.forEach((id, i) => {
    if (order.includes(id)) return;
    const before = ids.slice(0, i).reverse().find((p) => order.includes(p));
    order.splice(before ? order.indexOf(before) + 1 : 0, 0, id);
  });
  const known = new Set(saved?.known ?? []);
  const hidden = new Set();
  for (const c of columns) {
    if (c.hideable === false) continue;
    const seen = saved && known.has(c.id);
    if (seen ? saved.hidden.includes(c.id) : c.defaultHidden) hidden.add(c.id);
  }
  const widths = {};
  for (const [k, v] of Object.entries(saved?.widths ?? {})) if (byId.has(k)) widths[k] = v;
  // A sort the user cleared stays cleared; one on a column that no longer exists falls back.
  let sort = defaultSort ?? null;
  if (saved) sort = saved.sort === null ? null : saved.sort && byId.has(saved.sort.id) ? saved.sort : sort;
  return { order, hidden, widths, sort, pageSize: saved?.pageSize ?? defaultPageSize };
}

const asList = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const valueOf = (col, row) => (col.value ? col.value(row) : null);
const facetValues = (col, row) => asList(col.filterValues ? col.filterValues(row) : valueOf(col, row)).map(String);

function filterActive(f) {
  if (!f) return false;
  if (f.type === 'values') return f.selected.length > 0;
  if (f.type === 'range') return f.min !== '' || f.max !== '';
  return Boolean(f.q?.trim());
}

function rowMatches(col, row, f) {
  if (f.type === 'values') {
    const vals = facetValues(col, row);
    return f.selected.some((s) => (s === '' ? vals.length === 0 : vals.includes(s)));
  }
  if (f.type === 'range') {
    const n = Number(valueOf(col, row));
    if (valueOf(col, row) == null || !Number.isFinite(n)) return false;
    if (f.min !== '' && n < Number(f.min)) return false;
    if (f.max !== '' && n > Number(f.max)) return false;
    return true;
  }
  const hay = asList(valueOf(col, row)).join(' ').toLowerCase();
  return hay.includes(f.q.trim().toLowerCase());
}

function applyFilters(rows, filters, byId, exceptId) {
  const active = Object.entries(filters).filter(([id, f]) => id !== exceptId && byId.has(id) && filterActive(f));
  if (!active.length) return rows;
  return rows.filter((row) => active.every(([id, f]) => rowMatches(byId.get(id), row, f)));
}

function compare(a, b) {
  const na = a == null || a === '' || (Array.isArray(a) && !a.length);
  const nb = b == null || b === '' || (Array.isArray(b) && !b.length);
  if (na || nb) return na === nb ? 0 : na ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(Array.isArray(a) ? a.join(', ') : a).localeCompare(String(Array.isArray(b) ? b.join(', ') : b), undefined, { numeric: true, sensitivity: 'base' });
}

/* ── Filters ─────────────────────────────────────────────────────── */

/** Each value a column takes across these rows, with how many rows have it; '' counts rows with none. */
function countValues(col, rows) {
  const m = new Map();
  let none = 0;
  for (const row of rows) {
    const vals = facetValues(col, row);
    if (!vals.length) none++;
    for (const v of new Set(vals)) m.set(v, (m.get(v) || 0) + 1);
  }
  const list = [...m.entries()].map(([v, n]) => ({ v, n })).sort((a, b) => b.n - a.n || a.v.localeCompare(b.v));
  if (none) list.push({ v: '', n: none });
  return list;
}

function ValuesFilter({ col, rows, f, onChange }) {
  const [q, setQ] = useState('');
  const [all, setAll] = useState(false);
  const counts = useMemo(() => countValues(col, rows), [col, rows]);
  const selected = f?.selected ?? [];
  const shown = counts.filter((c) => !q || (c.v || '(none)').toLowerCase().includes(q.toLowerCase()));
  const visible = all ? shown : shown.slice(0, 12);
  const toggle = (v) => {
    const next = selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v];
    onChange({ type: 'values', selected: next });
  };
  if (!counts.length) return <div className="text-[11px] text-muted">No values.</div>;
  return (
    <div className="space-y-1">
      {counts.length > 8 ? <input className="field !py-1 !text-xs" placeholder="Find a value…" value={q} onChange={(e) => setQ(e.target.value)} /> : null}
      {visible.map(({ v, n }) => (
        <label key={v || '(none)'} className="flex cursor-pointer items-center gap-2 text-xs">
          <input type="checkbox" checked={selected.includes(v)} onChange={() => toggle(v)} />
          <span className={`min-w-0 flex-1 truncate ${v ? 'text-ink' : 'italic text-muted'}`} title={v || 'No value'}>{col.formatValue && v ? col.formatValue(v) : v || '(none)'}</span>
          <span className="tabular-nums text-muted">{n}</span>
        </label>
      ))}
      {shown.length > visible.length ? <button className="text-[11px] text-accent hover:underline" onClick={() => setAll(true)}>Show all {shown.length}</button> : null}
    </div>
  );
}

function RangeFilter({ col, rows, f, onChange }) {
  const [lo, hi] = useMemo(() => {
    const nums = rows.map((r) => Number(valueOf(col, r))).filter((n) => Number.isFinite(n));
    return nums.length ? [Math.min(...nums), Math.max(...nums)] : [null, null];
  }, [col, rows]);
  const cur = f ?? { type: 'range', min: '', max: '' };
  return (
    <div className="flex items-center gap-1.5">
      <input className="field !py-1 !text-xs" type="number" placeholder={lo ?? 'min'} value={cur.min} onChange={(e) => onChange({ ...cur, type: 'range', min: e.target.value })} aria-label={`${col.label} at least`} />
      <span className="text-xs text-muted">to</span>
      <input className="field !py-1 !text-xs" type="number" placeholder={hi ?? 'max'} value={cur.max} onChange={(e) => onChange({ ...cur, type: 'range', max: e.target.value })} aria-label={`${col.label} at most`} />
    </div>
  );
}

function TextFilter({ col, f, onChange }) {
  return <input className="field !py-1 !text-xs" placeholder={`${col.label} contains…`} value={f?.q ?? ''} onChange={(e) => onChange({ type: 'text', q: e.target.value })} />;
}

/** One column's filter. Its body (and the work of counting values) only exists while it is open. */
function FilterSection({ col, rowsFor, f, onChange, hidden }) {
  const active = filterActive(f);
  const [open, setOpen] = useState(active || Boolean(col.defaultFilter));
  return (
    <div className="border-b border-hair py-2 last:border-0">
      <button className="flex w-full items-center gap-2 text-left text-xs" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="text-muted">{open ? '▾' : '▸'}</span>
        <span className={`min-w-0 flex-1 truncate ${active ? 'font-semibold text-accent' : 'text-ink'}`}>{col.label}</span>
        {hidden ? <span className="text-[10px] text-muted" title="This column is hidden, but you can still filter on it.">hidden</span> : null}
        {active ? <span role="button" tabIndex={0} className="text-[10px] text-muted hover:text-ink" onClick={(e) => { e.stopPropagation(); onChange(null); }}>clear</span> : null}
      </button>
      {open ? (
        <div className="mt-2 pl-4">
          {col.filter === 'values' ? <ValuesFilter col={col} rows={rowsFor()} f={f} onChange={onChange} />
            : col.filter === 'range' ? <RangeFilter col={col} rows={rowsFor()} f={f} onChange={onChange} />
              : <TextFilter col={col} f={f} onChange={onChange} />}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A one-pick dropdown for a 'values' filter, beside the Filters button. It shares the panel's filter
 * state, so a pick here shows in the panel; several picks made in the panel read "n selected".
 */
function QuickFilter({ col, rows, f, onChange }) {
  const counts = useMemo(() => countValues(col, rows), [col, rows]);
  const sel = f?.selected ?? [];
  const value = sel.length === 1 ? sel[0] : sel.length ? '__many' : '__any';
  return (
    <select className={`field !w-auto !py-1 !text-xs ${sel.length ? '!border-accent !text-accent' : ''}`} value={value} aria-label={`Filter by ${col.label}`}
      onChange={(e) => onChange(e.target.value === '__any' ? null : { type: 'values', selected: [e.target.value] })}>
      <option value="__any">{col.label}</option>
      {value === '__many' ? <option value="__many" disabled>{col.label}: {sel.length} selected</option> : null}
      {counts.map(({ v, n }) => <option key={v || '(none)'} value={v}>{col.label}: {col.formatValue && v ? col.formatValue(v) : v || '(none)'} ({n})</option>)}
    </select>
  );
}

/** The filters that are not shown by default, folded away until asked for. */
function MoreFilters({ count, active, children }) {
  const [open, setOpen] = useState(active);
  return (
    <div className="py-2">
      <button className="text-[11px] text-accent hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? 'Fewer filters' : `More filters (${count})`}
      </button>
      {open ? <div className="mt-1 border-t border-hair">{children}</div> : null}
    </div>
  );
}

/**
 * A menu that opens over the page, anchored under its button. It is drawn at the top level of the
 * page, so a card's own layer cannot hide it and nothing under it moves when it opens.
 */
export function Popover({ anchor, open, onClose, width = 240, children, label }) {
  const ref = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    if (!open) { setPos(null); return undefined; }
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
      setPos({ top: r.bottom + 4, left, maxHeight: Math.max(200, window.innerHeight - r.bottom - 16) });
    };
    place();
    const away = (e) => { if (!ref.current?.contains(e.target) && !anchor.current?.contains(e.target)) closeRef.current(); };
    const esc = (e) => { if (e.key === 'Escape') closeRef.current(); };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open, anchor, width]);
  if (!open || !pos) return null;
  return createPortal(
    <div ref={ref} role="dialog" aria-label={label}
      style={{ position: 'fixed', top: pos.top, left: pos.left, width, maxHeight: pos.maxHeight }}
      className="z-50 overflow-y-auto rounded-lg border border-hair-strong bg-panel-solid p-2 shadow-glass">
      {children}
    </div>,
    document.body,
  );
}

function FiltersMenu({ count, onClearAll, children }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  return (
    <>
      <button ref={anchor} className={`btn !px-3 !py-1 ${open || count ? '!border-accent !text-accent' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        Filters{count ? ` (${count})` : ''} <span aria-hidden="true" className="text-[10px]">▾</span>
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={300} label="Filters">
        <div className="flex items-center justify-between px-1.5 pb-1">
          <span className="eyebrow">Filters</span>
          {count ? <button className="text-[11px] text-muted hover:text-ink" onClick={onClearAll}>Clear all</button> : null}
        </div>
        <div className="px-1.5">{children}</div>
      </Popover>
    </>
  );
}

function ColumnsMenu({ columns, order, hidden, onToggle, onShowAll, onReset }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  const byId = new Map(columns.map((c) => [c.id, c]));
  return (
    <>
      <button ref={anchor} className="btn !p-1.5" onClick={() => setOpen(!open)} aria-expanded={open}
        aria-label="Columns" title={`Columns${hidden.size ? ` (${columns.length - hidden.size} of ${columns.length} shown)` : ''}`}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} label="Columns">
        <div className="eyebrow px-1.5 pb-1">Columns</div>
        {order.map((id) => {
          const c = byId.get(id);
          return (
            <label key={id} className={`flex items-center gap-2 rounded px-1.5 py-1 text-xs ${c.hideable === false ? 'text-muted' : 'cursor-pointer hover:bg-hair/50'}`}>
              <input type="checkbox" checked={!hidden.has(id)} disabled={c.hideable === false} onChange={() => onToggle(id)} />
              <span>{c.label}</span>
            </label>
          );
        })}
        <div className="mt-2 flex justify-between border-t border-hair px-1.5 pt-2 text-[11px]">
          <button className="text-accent hover:underline" onClick={onShowAll}>Show all</button>
          <button className="text-muted hover:text-ink" onClick={() => { onReset(); setOpen(false); }} title="Back to the default columns, order, widths and sort.">Reset layout</button>
        </div>
      </Popover>
    </>
  );
}

/* ── The table ───────────────────────────────────────────────────────────── */

export function DataTable({
  id, columns, rows, rowKey, onRowClick, rowClassName, renderExpanded,
  defaultSort = null, defaultPageSize = 25, paged = true,
  label = 'rows', empty = 'Nothing to show.', toolbar = null, compact = false,
}) {
  const [saved, save, reset] = useSavedLayout(id);
  const byId = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const layout = useMemo(() => resolveLayout(columns, saved, { defaultSort, defaultPageSize }), [columns, saved, defaultSort, defaultPageSize]);
  const [filters, setFilters] = useState({});
  const [page, setPage] = useState(1);
  const [liveWidths, setLiveWidths] = useState(null);
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const resizing = useRef(false);

  const commit = (patch) => {
    const next = { ...layout, ...patch };
    save({
      order: next.order,
      hidden: [...next.hidden],
      known: columns.map((c) => c.id),
      widths: next.widths,
      sort: next.sort,
      pageSize: next.pageSize,
    });
  };

  const setFilter = (colId, f) => { setFilters((cur) => { const n = { ...cur }; if (f && filterActive(f)) n[colId] = f; else delete n[colId]; return n; }); setPage(1); };
  const activeCount = Object.values(filters).filter(filterActive).length;

  const filtered = useMemo(() => applyFilters(rows, filters, byId), [rows, filters, byId]);
  const sorted = useMemo(() => {
    const s = layout.sort && byId.get(layout.sort.id);
    if (!s) return filtered;
    const get = s.sortValue ?? s.value;
    if (!get) return filtered;
    const dir = layout.sort.dir === 'desc' ? -1 : 1;
    return [...filtered].sort((a, b) => {
      const c = compare(get(a), get(b));
      // Empty values stay last whichever way the sort runs.
      const ea = get(a) == null || get(a) === '';
      const eb = get(b) == null || get(b) === '';
      return ea || eb ? c : c * dir;
    });
  }, [filtered, layout.sort, byId]);

  const pageSize = layout.pageSize;
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pageCount);
  const shownRows = paged ? sorted.slice((current - 1) * pageSize, current * pageSize) : sorted;
  const visible = layout.order.filter((cid) => !layout.hidden.has(cid)).map((cid) => byId.get(cid));
  // Columns always have a width. In an auto-sized table one long description can stretch a column
  // to thousands of pixels, because text can only be cut off inside a fixed width.
  const widths = liveWidths ?? layout.widths;
  const widthOf = (c) => widths[c.id] ?? c.width ?? DEFAULT_WIDTH;
  const tableWidth = visible.reduce((n, c) => n + widthOf(c), 0);

  const toggleSort = (c) => {
    if (!(c.sortValue ?? c.value)) return;
    const cur = layout.sort?.id === c.id ? layout.sort.dir : null;
    commit({ sort: cur === 'asc' ? { id: c.id, dir: 'desc' } : cur === 'desc' ? null : { id: c.id, dir: 'asc' } });
  };

  const startResize = (e, c) => {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    const base = { ...layout.widths };
    for (const v of visible) if (base[v.id] == null) base[v.id] = widthOf(v);
    const startX = e.clientX;
    const startW = base[c.id];
    let latest = base;
    setLiveWidths(base);
    const move = (ev) => {
      const w = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(startW + ev.clientX - startX)));
      latest = { ...base, [c.id]: w };
      setLiveWidths(latest);
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      resizing.current = false;
      setLiveWidths(null);
      commit({ widths: latest });
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  };

  const dropOn = (targetId) => {
    setOver(null);
    if (!drag || drag === targetId) { setDrag(null); return; }
    const order = layout.order.filter((x) => x !== drag);
    order.splice(order.indexOf(targetId), 0, drag);
    setDrag(null);
    commit({ order });
  };

  const filterable = layout.order.map((cid) => byId.get(cid)).filter((c) => c.filter);
  const pad = compact ? 'py-1.5' : 'py-2';

  if (saved === undefined) return <div className="py-6 text-center text-xs text-muted">Loading table…</div>;

  const primary = filterable.filter((c) => c.defaultFilter);
  const others = primary.length ? filterable.filter((c) => !c.defaultFilter) : filterable;
  const filteredNote = sorted.length === rows.length ? label : `${label}, filtered from ${rows.length}`;
  const section = (c) => (
    <FilterSection key={c.id} col={c} f={filters[c.id]} hidden={layout.hidden.has(c.id)}
      rowsFor={() => applyFilters(rows, filters, byId, c.id)} onChange={(f) => setFilter(c.id, f)} />
  );

  return (
    <div>
      <div>
        <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
          {toolbar ? <div className="mr-auto flex flex-wrap items-center gap-2">{toolbar}</div> : null}
          {columns.filter((c) => c.quickFilter && c.filter === 'values').map((c) => (
            <QuickFilter key={c.id} col={c} f={filters[c.id]} rows={applyFilters(rows, filters, byId, c.id)} onChange={(f) => setFilter(c.id, f)} />
          ))}
          {filterable.length ? (
            <FiltersMenu count={activeCount} onClearAll={() => { setFilters({}); setPage(1); }}>
              {primary.map(section)}
              {primary.length && others.length ? <MoreFilters count={others.length} active={others.some((c) => filterActive(filters[c.id]))}>{others.map(section)}</MoreFilters> : null}
              {!primary.length ? others.map(section) : null}
            </FiltersMenu>
          ) : null}
          <ColumnsMenu columns={columns} order={layout.order} hidden={layout.hidden}
            onToggle={(cid) => { const h = new Set(layout.hidden); h.has(cid) ? h.delete(cid) : h.add(cid); commit({ hidden: h }); }}
            onShowAll={() => commit({ hidden: new Set() })}
            onReset={reset} />
        </div>

        {shownRows.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted">
            {rows.length && activeCount ? <>No {label} match these filters. <button className="text-accent hover:underline" onClick={() => setFilters({})}>Clear filters</button></> : empty}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className={`text-left ${compact ? 'text-xs' : 'text-sm'}`} style={{ tableLayout: 'fixed', width: tableWidth, minWidth: '100%' }}>
              <colgroup>{visible.map((c) => <col key={c.id} style={{ width: widthOf(c) }} />)}</colgroup>
              <thead className="text-xs uppercase tracking-wide text-muted">
                <tr>
                  {visible.map((c) => {
                    const sorting = layout.sort?.id === c.id ? layout.sort.dir : null;
                    const canSort = Boolean(c.sortValue ?? c.value);
                    return (
                      <th key={c.id} scope="col"
                        draggable onDragStart={(e) => { if (resizing.current) { e.preventDefault(); return; } setDrag(c.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.id); }}
                        onDragOver={(e) => { if (drag) { e.preventDefault(); if (over !== c.id) setOver(c.id); } }} onDrop={(e) => { e.preventDefault(); dropOn(c.id); }} onDragEnd={() => { setDrag(null); setOver(null); }}
                        className={`dt-cell group relative select-none pb-2 pr-3 align-bottom font-medium ${drag && over === c.id && drag !== c.id ? 'shadow-[inset_2px_0_0_var(--accent)]' : ''} ${drag === c.id ? 'opacity-40' : ''}`}
                        title={c.title || undefined}>
                        <span className={`inline-flex max-w-full items-center gap-1 ${canSort ? 'cursor-pointer hover:text-ink' : 'cursor-grab'}`}
                          onClick={() => toggleSort(c)} aria-sort={sorting === 'asc' ? 'ascending' : sorting === 'desc' ? 'descending' : undefined}>
                          <span className="truncate">{c.label}</span>
                          {sorting ? <span className="text-accent">{sorting === 'asc' ? '▲' : '▼'}</span> : null}
                          {filterActive(filters[c.id]) ? <span className="text-accent" title="Filtered">●</span> : null}
                        </span>
                        <span role="separator" aria-orientation="vertical" aria-label={`Resize ${c.label}`}
                          onPointerDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()}
                          className="absolute right-0 top-0 h-full w-2 cursor-col-resize border-r border-transparent group-hover:border-hair-strong" />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {shownRows.map((row, i) => {
                  const key = rowKey ? rowKey(row) : i;
                  const more = renderExpanded ? renderExpanded(row) : null;
                  return (
                    <Fragment key={key}>
                      <tr onClick={onRowClick ? () => onRowClick(row) : undefined}
                        className={`border-t border-hair ${onRowClick ? 'cursor-pointer hover:bg-hair/40' : ''} ${rowClassName ? rowClassName(row) : ''}`}>
                        {visible.map((c) => (
                          <td key={c.id} className={`dt-cell ${pad} pr-3 align-top ${c.className ?? ''}`}>
                            {c.render ? c.render(row) : (() => { const v = valueOf(c, row); return v == null || v === '' ? <span className="text-muted">—</span> : asList(v).join(', '); })()}
                          </td>
                        ))}
                      </tr>
                      {more ? <tr className="border-t border-hair/50 bg-hair/20"><td colSpan={visible.length} className="px-3 py-3">{more}</td></tr> : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {paged && sorted.length > 5 ? (
          <Pager total={sorted.length} page={current} perPage={pageSize} label={filteredNote}
            onPage={setPage} onPerPage={(n) => { setPage(1); commit({ pageSize: n }); }} />
        ) : (
          <div className="py-2 text-xs text-muted">{sorted.length} {filteredNote}</div>
        )}
      </div>

    </div>
  );
}
