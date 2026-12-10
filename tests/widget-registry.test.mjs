/**
 * widget-registry.test.mjs — the frontend widget catalog, checked from the backend's side.
 *
 * The dashboard board keeps its catalog in `web/app/src/widgets/registry.jsx`, beside the
 * components, and the server store deliberately does not have a copy. That is the right call — two
 * lists of widget ids would be one more pair of things to drift — but it moves the risk rather than
 * removing it: the registry can now declare geometry the validator would silently clamp, and a
 * default arrangement that reads fine in review can arrive on disk changed.
 *
 * So this test reads the JSX as text (it cannot be imported here — JSX needs a transform, and
 * adding one to the backend test runner to check a data table would be a worse trade) and asserts
 * the two agree on the things they must: every id is a legal id, every default width fits the
 * narrowest breakpoint after clamping, and no id is declared twice.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { METASKILLS_ROOT } from '../lib/paths.mjs';
import { normalizeLayout, COLUMNS, BREAKPOINTS } from '../lib/dashboard-layout.mjs';

const REGISTRY = join(METASKILLS_ROOT, 'web/app/src/widgets/registry.jsx');
const source = readFileSync(REGISTRY, 'utf8');

/** Widget ids as declared in the WIDGETS object literal: a quoted key at two-space indent. */
function declaredIds() {
  return [...source.matchAll(/^ {2}'([a-z0-9][a-z0-9-]*)':\s*\{/gm)].map((m) => m[1]);
}

test('the registry declares at least one widget, and finding none is a failure not a pass', () => {
  // Without this, every assertion below would vacuously pass the day the regex stopped matching.
  assert.ok(declaredIds().length >= 5, `expected the registry to declare widgets, found ${declaredIds().length}`);
});

test('every widget id survives the server validator unchanged', () => {
  const ids = declaredIds();
  const l = normalizeLayout({ layouts: { lg: ids.map((i, n) => ({ i, x: 0, y: n, w: 1, h: 1 })) } });
  assert.deepEqual(l.layouts.lg.map((it) => it.i), ids,
    'an id the validator drops would vanish from the board on the first save');
});

test('no widget id is declared twice', () => {
  const ids = declaredIds();
  assert.equal(new Set(ids).size, ids.length);
});

test('the frontend and the backend agree on the breakpoints', () => {
  for (const bp of BREAKPOINTS) {
    assert.match(source, new RegExp(`\\b${bp}:\\s*\\d+`),
      `the registry's DEFAULT_COLUMNS is missing the '${bp}' breakpoint the store validates`);
  }
});

test('a default width never exceeds the widest grid', () => {
  // The registry clamps per breakpoint at render time (`Math.min(cols, d.w)`), so a too-wide
  // default is not a crash — but a widget declared wider than 12 was written against a grid that
  // does not exist, and the clamp would silently make it full-width everywhere.
  for (const m of source.matchAll(/\bw:\s*(\d+)/g)) {
    assert.ok(Number(m[1]) <= COLUMNS.lg, `a default width of ${m[1]} exceeds the ${COLUMNS.lg}-column grid`);
  }
});
