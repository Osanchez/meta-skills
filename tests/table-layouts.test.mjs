/**
 * table-layouts.test.mjs — each table's saved arrangement: shape is checked, single bad entries are
 * dropped, widths are clamped, and a reset removes the entry instead of storing a copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readTableLayouts, writeTableLayout, resetTableLayout, normalizeTableLayout, TableLayoutError, MIN_WIDTH, MAX_WIDTH } from '../lib/table-layouts.mjs';

function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-tables-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { path: join(dir, 'table-layouts.json') };
}

test('nothing saved reads as no tables', (t) => {
  assert.deepEqual(readTableLayouts(store(t)), {});
});

test('a layout round-trips per table', (t) => {
  const s = store(t);
  writeTableLayout('skills', { order: ['name', 'score'], hidden: ['rev'], known: ['name', 'score', 'rev'], widths: { name: 300 }, sort: { id: 'score', dir: 'desc' }, pageSize: 50, sidebar: true }, s);
  writeTableLayout('mods', { order: ['name'] }, s);
  const all = readTableLayouts(s);
  assert.deepEqual(Object.keys(all).sort(), ['mods', 'skills']);
  assert.deepEqual(all.skills.order, ['name', 'score']);
  assert.deepEqual(all.skills.sort, { id: 'score', dir: 'desc' });
  assert.equal(all.skills.pageSize, 50);
  assert.equal(all.skills.sidebar, true);
});

test('bad entries are dropped and widths clamped; a wrong shape is refused', () => {
  const n = normalizeTableLayout({ order: ['ok', 'Bad Id', 'ok'], widths: { a: 5, b: 99999, 'x y': 100 }, sort: { id: 'a', dir: 'sideways' }, pageSize: 7 });
  assert.deepEqual(n.order, ['ok']);
  assert.deepEqual(n.widths, { a: MIN_WIDTH, b: MAX_WIDTH });
  assert.equal(n.sort, null);
  assert.equal(n.pageSize, null);
  assert.throws(() => normalizeTableLayout([]), TableLayoutError);
  assert.throws(() => normalizeTableLayout({ order: 'name' }), TableLayoutError);
});

test('an invalid table id is refused, and reset removes the entry', (t) => {
  const s = store(t);
  assert.throws(() => writeTableLayout('../etc', {}, s), TableLayoutError);
  writeTableLayout('skills', { order: ['name'] }, s);
  resetTableLayout('skills', s);
  assert.deepEqual(readTableLayouts(s), {});
});
