import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ResponsiveGridLayout, useContainerWidth, verticalCompactor } from 'react-grid-layout';
import { useUrlState } from '../hooks/useUrlState.js';
import { api } from '../api.js';
import { Loading, ErrorNote, Modal, Pill } from '../components/ui.jsx';
import { WIDGETS, WIDGET_IDS, WIDGET_GROUPS, DEFAULT_COLUMNS, defaultLayoutFor } from '../widgets/registry.jsx';
import { useDashboardData } from '../widgets/useDashboardData.js';
import { UnservedModal } from '../widgets/UnservedWork.jsx';

/**
 * The dashboard is a WIDGET BOARD, not a fixed stack of cards.
 *
 * It used to be cards in source order, so "I do not want to see this one" was a code change and
 * "put the thing I look at first at the top" was not possible at all. Widgets are now placed on a
 * grid the reader owns: drag to move, drag the corner to resize, remove one, add it back, and the
 * arrangement is saved server-side (state/dashboard-layout.json) rather than in one browser's
 * localStorage — the hub is a service reachable from more than one browser and a per-browser
 * layout would silently diverge between them.
 *
 * Three decisions worth stating, because each one has an obvious wrong version:
 *
 * 1. EDIT MODE IS A MODE. Drag and resize are off until you turn them on. A board that rearranges
 *    itself when you meant to select text is worse than one that needs a click first, and a
 *    resize handle on every card is visual noise on a page whose job is reading numbers.
 *
 * 2. `dismissed` IS STORED, and is not the same as "absent from the layout". A widget you removed
 *    must stay gone; a widget that did not exist when you last saved should appear once rather
 *    than hiding in a picker you never open. Without that distinction the two cases are
 *    indistinguishable and one of them has to behave wrongly.
 *
 * 3. AN EMPTY STORED LAYOUT MEANS "NEVER CUSTOMISED", not "no widgets". The shipped arrangement is
 *    computed from the registry at render time, so changing a default does not require migrating
 *    anyone's saved file, and Reset genuinely returns to the current default rather than to a
 *    snapshot of an old one.
 */

/**
 * react-grid-layout v2 dropped the `WidthProvider` HOC for a `useContainerWidth` hook and moved the
 * flat props into config objects (`dragConfig`, `resizeConfig`, `compactor`). Pinned here rather
 * than papered over with a v1 shim: the v1 API is what most examples still show, so a reader
 * comparing this against a tutorial should see the difference is deliberate.
 */
const ROW_HEIGHT = 44;
const MARGIN = [20, 20];
const BREAKPOINT_PX = { lg: 1200, md: 768, sm: 0 };

/** Debounce a save so dragging one widget across the board is one write, not forty. */
function useDebounced(fn, ms) {
  const timer = useRef(null);
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback((...args) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => latest.current(...args), ms);
  }, [ms]);
}

function AddWidgetPanel({ present, onAdd, onClose }) {
  const available = WIDGET_IDS.filter((id) => !present.has(id));
  return (
    <Modal onClose={onClose} className="max-w-2xl">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg text-ink">Add a widget</h2>
          <p className="text-xs text-muted">Pick one to put it back on the board.</p>
        </div>
        <button className="btn !py-1" onClick={onClose}>Close</button>
      </div>
      {available.length === 0 ? (
        <p className="mt-6 text-center text-sm text-muted">Every widget is already on the board.</p>
      ) : (
        <div className="mt-4 space-y-4">
          {WIDGET_GROUPS.map((group) => {
            const ids = available.filter((id) => WIDGETS[id].group === group);
            if (!ids.length) return null;
            return (
              <div key={group}>
                <p className="text-[11px] uppercase tracking-wide text-muted">{group}</p>
                <div className="mt-1 space-y-1">
                  {ids.map((id) => (
                    <button key={id} onClick={() => onAdd(id)}
                      className="flex w-full items-start justify-between gap-3 rounded-xl2 border border-hair px-3 py-2 text-left hover:border-hair-strong hover:bg-hair/40">
                      <span className="min-w-0">
                        <span className="block text-sm text-ink">{WIDGETS[id].title}</span>
                        <span className="block text-xs text-muted">{WIDGETS[id].blurb}</span>
                      </span>
                      <span className="shrink-0 text-accent">＋</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

export default function Dashboard() {
  const [editing, setEditing] = useState(false);
  const [picker, setPicker] = useState(false);
  // In the URL, matching the rest of the app: a row becomes shareable and survives a refresh.
  // MUST sit with the other hooks, above the early returns — placing it after them made it
  // conditional and React threw #310 ("rendered more hooks than during the previous render"),
  // which blanks the whole page rather than degrading.
  const [openRow, setOpenRow] = useUrlState('unserved', '');

  const [stored, setStored] = useState(null);   // { layouts, dismissed, grid } from the server
  const [loadError, setLoadError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [breakpoint, setBreakpoint] = useState('lg');
  const [dropped, setDropped] = useState([]);   // ids in the saved layout that no longer exist
  // v2 measures the container rather than wrapping the grid in a width-providing HOC.
  //
  // `measureBeforeMount` matters: without it the hook reports a GUESSED 1280 until its observer
  // fires, and the grid lays out one frame at a width its container may not have. Measured at a
  // 1280 viewport, where the padded container is 1232: items were positioned for 1280 and the page
  // picked up 72px of horizontal scroll.
  const { width, mounted, containerRef } = useContainerWidth({ measureBeforeMount: true });

  useEffect(() => {
    let alive = true;
    api.dashboardLayout()
      .then((d) => alive && setStored(d))
      .catch((e) => alive && setLoadError(e));
    return () => { alive = false; };
  }, []);

  const columns = stored?.grid?.columns ?? DEFAULT_COLUMNS;

  /**
   * The layout actually rendered, per breakpoint.
   *
   * Reconciles three things the stored file cannot know on its own: ids that no longer exist are
   * dropped (and reported, so a silently shrinking board is distinguishable from a broken one);
   * registry widgets that are neither placed nor dismissed are appended at the bottom, which is
   * how a newly shipped widget becomes visible exactly once; and a breakpoint with nothing stored
   * falls back to the computed default rather than to an empty grid.
   */
  const layouts = useMemo(() => {
    if (!stored) return {};
    const dismissed = new Set(stored.dismissed || []);
    const out = {};
    const unknown = new Set();
    for (const bp of Object.keys(columns)) {
      const saved = stored.layouts?.[bp];
      if (!saved || saved.length === 0) {
        out[bp] = defaultLayoutFor(bp, columns[bp],
          WIDGET_IDS.filter((id) => WIDGETS[id].default.on && !dismissed.has(id)));
        continue;
      }
      const kept = saved.filter((it) => {
        if (WIDGETS[it.i]) return true;
        unknown.add(it.i);
        return false;
      });
      const placed = new Set(kept.map((it) => it.i));
      // Neither placed nor dismissed = shipped after this layout was saved. Append below everything.
      const fresh = WIDGET_IDS.filter((id) => !placed.has(id) && !dismissed.has(id) && WIDGETS[id].default.on);
      const bottom = kept.reduce((m, it) => Math.max(m, it.y + it.h), 0);
      out[bp] = [
        ...kept,
        ...defaultLayoutFor(bp, columns[bp], fresh).map((it) => ({ ...it, y: it.y + bottom })),
      ];
    }
    if (unknown.size) setDropped([...unknown]);
    return out;
  }, [stored, columns]);

  const present = useMemo(() => new Set((layouts[breakpoint] || []).map((it) => it.i)), [layouts, breakpoint]);

  // Only the sources the widgets ON THE BOARD actually read. A board with just the score trend on
  // it must not pay for the skills scan, which recomputes every skill's gates server-side.
  const needs = useMemo(
    () => [...new Set([...present].flatMap((id) => WIDGETS[id]?.needs || []))],
    [present],
  );
  const { sources, reload } = useDashboardData(needs);

  const persist = useDebounced((next) => {
    api.saveDashboardLayout(next)
      .then((saved) => { setSaveError(null); setStored(saved); })
      .catch(setSaveError);
  }, 600);

  const onLayoutChange = useCallback((_current, all) => {
    if (!stored) return;
    // RGL hands back every breakpoint it has computed, including ones derived from the default
    // rather than chosen by a person. Storing all of them is correct: the derived one IS what the
    // user saw at that width, and leaving it unsaved means the next visit re-derives something
    // different from what they arranged.
    const next = { layouts: all, dismissed: stored.dismissed || [] };
    setStored((s) => ({ ...s, layouts: all }));
    persist(next);
  }, [stored, persist]);

  const removeWidget = useCallback((id) => {
    setStored((s) => {
      const layoutsNext = {};
      for (const bp of Object.keys(s.layouts || {})) layoutsNext[bp] = (s.layouts[bp] || []).filter((it) => it.i !== id);
      // Every breakpoint the board KNOWS about, not just the ones already stored — removing at
      // `lg` must not leave the widget waiting at `sm`.
      for (const bp of Object.keys(columns)) {
        if (!layoutsNext[bp]) layoutsNext[bp] = (layouts[bp] || []).filter((it) => it.i !== id);
      }
      const dismissed = [...new Set([...(s.dismissed || []), id])];
      const next = { layouts: layoutsNext, dismissed };
      persist(next);
      return { ...s, ...next };
    });
  }, [columns, layouts, persist]);

  const addWidget = useCallback((id) => {
    setPicker(false);
    setStored((s) => {
      const layoutsNext = {};
      for (const bp of Object.keys(columns)) {
        const existing = (s.layouts?.[bp]?.length ? s.layouts[bp] : layouts[bp]) || [];
        const bottom = existing.reduce((m, it) => Math.max(m, it.y + it.h), 0);
        const [placed] = defaultLayoutFor(bp, columns[bp], [id]);
        layoutsNext[bp] = [...existing.filter((it) => it.i !== id), { ...placed, y: bottom }];
      }
      const dismissed = (s.dismissed || []).filter((d) => d !== id);
      const next = { layouts: layoutsNext, dismissed };
      persist(next);
      return { ...s, ...next };
    });
  }, [columns, layouts, persist]);

  const resetLayout = useCallback(() => {
    api.resetDashboardLayout()
      .then((d) => { setStored(d); setDropped([]); setSaveError(null); })
      .catch(setSaveError);
  }, []);

  // NOTE the shape of what follows: the measured container is rendered UNCONDITIONALLY, and the
  // loading and error states go inside it. An early return here is what broke the measurement the
  // first time — the hook's ResizeObserver attaches on the first render, found `containerRef`
  // still null because that render returned <Loading/>, and never re-attached when the real div
  // mounted. The grid then kept the library's guessed 1280 forever, which is invisible on a wide
  // window and 72px of horizontal scroll on a narrow one.
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {loadError ? <Pill tone="bad">Layout unavailable</Pill> : null}
          {editing ? <Pill tone="accent">Editing: drag a widget to move it, drag a corner to resize it</Pill> : null}
          {saveError ? <Pill tone="bad" title={String(saveError?.message || saveError)}>Layout not saved</Pill> : null}
          {dropped.length ? (
            <Pill tone="warn" title={dropped.join(', ')}>
              {dropped.length} saved widget{dropped.length === 1 ? ' was' : 's were'} removed from the app
            </Pill>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <button className="btn !py-1 !px-3" onClick={reload} title="Load fresh data for every widget">Refresh data</button>
          {editing ? (
            <>
              <button className="btn !py-1 !px-3" onClick={() => setPicker(true)}>Add widget</button>
              <button className="btn !py-1 !px-3" onClick={resetLayout} title="Go back to the default layout">Reset layout</button>
            </>
          ) : null}
          <button className={`btn !py-1 !px-3 ${editing ? '!bg-accent-soft !text-accent' : ''}`}
            onClick={() => setEditing((v) => !v)} disabled={!stored}>
            {editing ? 'Done' : 'Edit layout'}
          </button>
        </div>
      </div>

      <div ref={containerRef}>
        {loadError ? <ErrorNote error={loadError} />
          : !stored || !mounted ? <Loading label="Loading dashboard…" /> : (
        <ResponsiveGridLayout
          className={`dashboard-grid ${editing ? 'is-editing' : ''}`}
          width={width}
          layouts={layouts}
          breakpoints={BREAKPOINT_PX}
          cols={columns}
          rowHeight={ROW_HEIGHT}
          margin={MARGIN}
          containerPadding={[0, 0]}
          // Vertical compaction is the "snap into place" behaviour: a widget dropped in a gap rises
          // to fill it and nothing is left floating over empty space.
          compactor={verticalCompactor}
          dragConfig={{ enabled: editing, cancel: '.no-drag' }}
          resizeConfig={{ enabled: editing }}
          onBreakpointChange={setBreakpoint}
          onLayoutChange={onLayoutChange}
        >
          {(layouts[breakpoint] || []).map((item) => {
            const widget = WIDGETS[item.i];
            if (!widget) return null;
            const { Component } = widget;
            return (
              <div key={item.i} className="group/widget relative">
                {editing ? (
                  <button
                    className="no-drag absolute right-2 top-2 z-10 rounded-pill border border-hair-strong bg-panel-solid px-2 py-0.5 text-xs text-muted opacity-0 transition-opacity group-hover/widget:opacity-100 hover:text-bad"
                    onClick={() => removeWidget(item.i)}
                    title={`Remove ${widget.title}`}
                  >
                    Remove
                  </button>
                ) : null}
                <Component sources={sources} openRow={openRow} setOpenRow={setOpenRow} />
              </div>
            );
          })}
        </ResponsiveGridLayout>
        )}
      </div>

      {picker ? <AddWidgetPanel present={present} onAdd={addWidget} onClose={() => setPicker(false)} /> : null}
      {openRow ? <UnservedModal id={openRow} onClose={() => setOpenRow('')} /> : null}
    </div>
  );
}
