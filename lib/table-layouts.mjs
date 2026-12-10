/**
 * table-layouts.mjs — how each data table in the hub is arranged: column order, which columns are
 * hidden, column widths, the sort, the page size and whether the filter sidebar is open.
 *
 * Stored server-side for the same reason as the dashboard layout: the hub is one service reached
 * from more than one browser, and a layout kept in one browser would quietly differ in the others.
 *
 * Like the dashboard store, this does not know which tables or columns exist; that lives beside the
 * components. Validation is shape and bounds only, and the client drops ids it no longer has.
 * `known` lists every column the table had when it was saved, so a column added later shows up with
 * its default visibility instead of being treated as one the user hid.
 */

import { readJson, writeJsonAtomic } from './store.mjs';
import { TABLE_LAYOUTS_PATH } from './paths.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_TABLES = 100;
const MAX_COLUMNS = 60;
const PAGE_SIZES = [5, 10, 25, 50, 100];
export const MIN_WIDTH = 48;
export const MAX_WIDTH = 1200;

export class TableLayoutError extends Error {}

function ids(v, field) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new TableLayoutError(`${field} must be an array`);
  if (v.length > MAX_COLUMNS) throw new TableLayoutError(`${field} has ${v.length} entries, max ${MAX_COLUMNS}`);
  return [...new Set(v.map(String).filter((x) => ID_RE.test(x)))];
}

/** Validate one table's layout. Throws on a wrong shape; drops single bad entries. */
export function normalizeTableLayout(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TableLayoutError('layout must be an object');
  const widths = {};
  if (input.widths != null) {
    if (typeof input.widths !== 'object' || Array.isArray(input.widths)) throw new TableLayoutError('widths must be an object');
    for (const [k, v] of Object.entries(input.widths)) {
      const n = Number(v);
      if (ID_RE.test(k) && Number.isFinite(n)) widths[k] = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(n)));
    }
  }
  let sort = null;
  if (input.sort != null) {
    const id = String(input.sort.id ?? '');
    if (ID_RE.test(id) && (input.sort.dir === 'asc' || input.sort.dir === 'desc')) sort = { id, dir: input.sort.dir };
  }
  const pageSize = PAGE_SIZES.includes(Number(input.pageSize)) ? Number(input.pageSize) : null;
  return {
    order: ids(input.order, 'order'),
    hidden: ids(input.hidden, 'hidden'),
    known: ids(input.known, 'known'),
    widths,
    sort,
    pageSize,
    sidebar: Boolean(input.sidebar),
  };
}

function readAll(path) {
  const raw = readJson(path, null);
  return raw && typeof raw === 'object' && raw.tables && typeof raw.tables === 'object' ? raw : { version: 1, tables: {} };
}

export function readTableLayouts({ path = TABLE_LAYOUTS_PATH } = {}) {
  return readAll(path).tables;
}

export function writeTableLayout(id, input, { path = TABLE_LAYOUTS_PATH } = {}) {
  if (!ID_RE.test(String(id))) throw new TableLayoutError(`invalid table id: ${id}`);
  const all = readAll(path);
  if (!all.tables[id] && Object.keys(all.tables).length >= MAX_TABLES) throw new TableLayoutError(`at most ${MAX_TABLES} tables`);
  const layout = { ...normalizeTableLayout(input), updatedAt: new Date().toISOString() };
  all.tables[id] = layout;
  writeJsonAtomic(path, all);
  return layout;
}

/** Back to the table's built-in arrangement: the stored entry is removed, not replaced. */
export function resetTableLayout(id, { path = TABLE_LAYOUTS_PATH } = {}) {
  if (!ID_RE.test(String(id))) throw new TableLayoutError(`invalid table id: ${id}`);
  const all = readAll(path);
  delete all.tables[id];
  writeJsonAtomic(path, all);
}
