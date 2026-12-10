/**
 * dashboard-layout.test.mjs — the store behind the dashboard's widget board.
 *
 * The interesting property under test is what this file DOESN'T do: it never checks whether a
 * widget id exists. That catalog lives in the frontend registry beside the components, and a second
 * copy here would be one more pair of lists to drift apart. So the contract is shape and bounds
 * only, and the tests pin exactly that — including the cases where being permissive would be wrong
 * (a duplicate id, an item that would land off-grid) and the case where being strict would be wrong
 * (an unrecognised id, which must survive a round trip so the client can decide).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import {
  normalizeLayout, readLayout, writeLayout, resetLayout, LayoutWriteError, COLUMNS,
} from '../lib/dashboard-layout.mjs';
import { DASHBOARD_LAYOUT_PATH } from '../lib/paths.mjs';

test('an unwritten layout reads as never-customised, not as an empty board', () => {
  // Empty means "the client places every registry widget at its declared default". If this
  // returned a concrete arrangement instead, changing a default would need a migration of
  // everyone's saved file, and Reset would return to a snapshot of an old layout.
  const l = readLayout();
  assert.equal(l.version, 1);
  assert.deepEqual(l.layouts, {});
  assert.deepEqual(l.dismissed, []);
});

test('a layout round-trips, and the id it names is not checked against any catalog', () => {
  const saved = writeLayout({
    layouts: { lg: [{ i: 'a-widget-that-does-not-exist', x: 1, y: 2, w: 3, h: 4 }] },
    dismissed: ['capture-health'],
  });
  assert.deepEqual(saved.layouts.lg, [{ i: 'a-widget-that-does-not-exist', x: 1, y: 2, w: 3, h: 4 }]);
  assert.deepEqual(saved.dismissed, ['capture-health']);
  assert.equal(typeof saved.updatedAt, 'string');
  assert.deepEqual(readLayout().layouts.lg, saved.layouts.lg);
  resetLayout();
});

test('items are clamped into the grid rather than stored off it', () => {
  const l = normalizeLayout({ layouts: { lg: [{ i: 'w', x: 99, y: -4, w: 40, h: 0 }] } });
  const [item] = l.layouts.lg;
  assert.equal(item.w, COLUMNS.lg, 'a width past the grid is the whole grid');
  assert.equal(item.x, 0, 'and x is pulled back so the item still fits');
  assert.equal(item.y, 0, 'a negative row is row zero');
  assert.equal(item.h, 1, 'a zero height would render an invisible widget');
});

test('a duplicate id is dropped, because it would render one widget twice', () => {
  const l = normalizeLayout({ layouts: { lg: [
    { i: 'dup', x: 0, y: 0, w: 3, h: 2 },
    { i: 'dup', x: 3, y: 0, w: 3, h: 2 },
  ] } });
  assert.equal(l.layouts.lg.length, 1);
  assert.equal(l.layouts.lg[0].x, 0, 'the first placement wins');
});

test('one malformed item does not cost the user the rest of the board', () => {
  const l = normalizeLayout({ layouts: { lg: [
    { i: 'good', x: 0, y: 0, w: 3, h: 2 },
    { i: 'Not A Valid Id!', x: 0, y: 0, w: 3, h: 2 },
    null,
    { i: 'also-good', x: 3, y: 0, w: 3, h: 2 },
  ] } });
  assert.deepEqual(l.layouts.lg.map((i) => i.i), ['good', 'also-good']);
});

test('structurally wrong payloads are refused, not coerced', () => {
  assert.throws(() => normalizeLayout(null), LayoutWriteError);
  assert.throws(() => normalizeLayout([]), LayoutWriteError);
  assert.throws(() => normalizeLayout({ layouts: [] }), LayoutWriteError);
  assert.throws(() => normalizeLayout({ layouts: { lg: 'nope' } }), LayoutWriteError);
  assert.throws(() => normalizeLayout({ dismissed: 'nope' }), LayoutWriteError);
  // An unknown breakpoint is a client that disagrees with the validator about the grid, which is
  // exactly the disagreement the GET response ships `grid` to prevent. Fail loudly.
  assert.throws(() => normalizeLayout({ layouts: { xl: [] } }), LayoutWriteError);
});

test('an item count past the cap is refused rather than truncated', () => {
  const many = Array.from({ length: 61 }, (_, i) => ({ i: `w${i}`, x: 0, y: i, w: 1, h: 1 }));
  assert.throws(() => normalizeLayout({ layouts: { lg: many } }), LayoutWriteError);
});

test('an unreadable stored layout degrades to never-customised instead of breaking the tab', () => {
  // Losing an arrangement is recoverable; a dashboard that will not render is not.
  writeLayout({ layouts: { lg: [{ i: 'x', x: 0, y: 0, w: 2, h: 2 }] } });
  writeFileSync(DASHBOARD_LAYOUT_PATH, '{ not json', 'utf8');
  assert.deepEqual(readLayout().layouts, {});
  resetLayout();
});

test('reset empties the file rather than filling it with a copy of the defaults', () => {
  writeLayout({ layouts: { lg: [{ i: 'x', x: 0, y: 0, w: 2, h: 2 }] }, dismissed: ['y'] });
  const after = resetLayout();
  assert.deepEqual(after.layouts, {});
  assert.deepEqual(after.dismissed, []);
  assert.equal(typeof after.updatedAt, 'string');
});
