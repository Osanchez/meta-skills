/**
 * dashboard-layout.mjs — where the dashboard's widget arrangement is stored.
 *
 * The dashboard was a fixed stack of cards in source order, so "I do not want to see this one" was
 * a code change. It is a widget board now: widgets are placed on a grid, dragged, resized, removed
 * and re-added, and the arrangement persists here rather than in a browser's localStorage — the
 * hub runs as a service one person reaches from more than one browser, and a layout that lived in
 * one of them would silently differ from the others.
 *
 * WHAT THIS FILE DOES NOT KNOW: which widgets exist. The catalog lives in the frontend registry
 * (`web/app/src/widgets/registry.jsx`) beside the components it describes, and a second copy here
 * would be one more pair of lists to drift apart — the same argument that put `writeBuckets` and
 * `TEST_RUNNERS` in exactly one place each. So validation is SHAPE and BOUNDS only: an id has to
 * look like an id, a coordinate has to be a number inside the grid, and there is a cap on how many
 * items a layout may carry. The client drops ids it does not recognise on load and re-saves.
 *
 * `dismissed` is stored explicitly and is not the same thing as "not in the layout". A widget the
 * user REMOVED must stay gone; a widget that did not exist when the layout was saved should appear
 * once, at the bottom, rather than hiding in a picker nobody opens. Without the distinction those
 * two cases are indistinguishable and one of them has to be wrong.
 */

import { readJson, writeJsonAtomic } from './store.mjs';
import { DASHBOARD_LAYOUT_PATH } from './paths.mjs';

/** Breakpoint names the frontend grid uses. A layout is stored per breakpoint. */
export const BREAKPOINTS = ['lg', 'md', 'sm'];

/** Grid width in columns, per breakpoint. Bounds validation is against these. */
export const COLUMNS = { lg: 12, md: 8, sm: 4 };

const MAX_ITEMS = 60;
const MAX_ROWS = 400;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class LayoutWriteError extends Error {}

export function defaultLayout() {
  // Deliberately EMPTY, not a copy of the frontend's default arrangement. An empty stored layout
  // means "never customised", and the client then places every registry widget at its own declared
  // default position — so the shipped arrangement is defined once, in the registry, and changing it
  // does not require a migration of everyone's saved file.
  return { version: 1, layouts: {}, dismissed: [], updatedAt: null };
}

function coerceItem(raw, columns) {
  if (!raw || typeof raw !== 'object') return null;
  const i = String(raw.i ?? '');
  if (!ID_RE.test(i)) return null;
  const num = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const w = num(raw.w, 1, columns, 1);
  const x = num(raw.x, 0, Math.max(0, columns - w), 0);
  return {
    i,
    x,
    y: num(raw.y, 0, MAX_ROWS, 0),
    w,
    h: num(raw.h, 1, MAX_ROWS, 1),
    // Carried through so the client's per-widget minimums survive a round trip, but clamped the
    // same way: a stored minW larger than the grid would wedge the item off-screen.
    ...(raw.minW == null ? {} : { minW: num(raw.minW, 1, columns, 1) }),
    ...(raw.minH == null ? {} : { minH: num(raw.minH, 1, MAX_ROWS, 1) }),
  };
}

/**
 * Validate and normalise a layout payload. Throws `LayoutWriteError` on anything structurally
 * wrong; silently drops individual items that are not coercible, because one malformed item should
 * not cost the user the other nineteen.
 */
export function normalizeLayout(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new LayoutWriteError('layout payload must be an object');
  }
  const layouts = {};
  const raw = input.layouts;
  if (raw != null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new LayoutWriteError('layouts must be an object keyed by breakpoint');
    for (const bp of BREAKPOINTS) {
      const items = raw[bp];
      if (items == null) continue;
      if (!Array.isArray(items)) throw new LayoutWriteError(`layouts.${bp} must be an array`);
      if (items.length > MAX_ITEMS) throw new LayoutWriteError(`layouts.${bp} has ${items.length} items, max ${MAX_ITEMS}`);
      const seen = new Set();
      const out = [];
      for (const item of items) {
        const coerced = coerceItem(item, COLUMNS[bp]);
        // A duplicate id would render one widget twice and make removal ambiguous.
        if (!coerced || seen.has(coerced.i)) continue;
        seen.add(coerced.i);
        out.push(coerced);
      }
      layouts[bp] = out;
    }
    const unknown = Object.keys(raw).filter((k) => !BREAKPOINTS.includes(k));
    if (unknown.length) throw new LayoutWriteError(`unknown breakpoint(s): ${unknown.join(', ')}`);
  }

  let dismissed = [];
  if (input.dismissed != null) {
    if (!Array.isArray(input.dismissed)) throw new LayoutWriteError('dismissed must be an array');
    if (input.dismissed.length > MAX_ITEMS) throw new LayoutWriteError(`dismissed has ${input.dismissed.length} entries, max ${MAX_ITEMS}`);
    dismissed = [...new Set(input.dismissed.map((d) => String(d)).filter((d) => ID_RE.test(d)))];
  }

  return { version: 1, layouts, dismissed };
}

export function readLayout() {
  const stored = readJson(DASHBOARD_LAYOUT_PATH, null);
  if (!stored) return defaultLayout();
  try {
    return { ...normalizeLayout(stored), updatedAt: stored.updatedAt ?? null };
  } catch {
    // A file that cannot be read is reported as never-customised rather than crashing the tab.
    // The user loses an arrangement, which is recoverable; a dashboard that will not render is not.
    return defaultLayout();
  }
}

export function writeLayout(input) {
  const next = { ...normalizeLayout(input), updatedAt: new Date().toISOString() };
  writeJsonAtomic(DASHBOARD_LAYOUT_PATH, next);
  return next;
}

/** Back to "never customised" — the client then re-places every widget from the registry. */
export function resetLayout() {
  const next = { ...defaultLayout(), updatedAt: new Date().toISOString() };
  writeJsonAtomic(DASHBOARD_LAYOUT_PATH, next);
  return next;
}
