import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A React hook called after an early `return` renders a BLANK PAGE, not an error.
 *
 * Hooks must run in the same order on every render. A `useEffect` placed below an
 * `if (loading) return …` guard is called on some renders and skipped on others, and React responds
 * by throwing during render — so the tab goes white with the failure only in the browser console.
 * Nothing else in this repo catches it: `vite build` checks syntax and the app has no ESLint, so a
 * broken page ships green. It shipped exactly once, in Calibrate.jsx, which is why this exists.
 *
 * The usual fix is `eslint-plugin-react-hooks`. This is deliberately not that: a source scan costs
 * no dependency, no config, and no build step, and it catches the one shape that actually bit —
 * a hook at function-body indent below an early return at the same indent. It is not a general
 * rules-of-hooks checker and does not pretend to be; if the app ever gains ESLint, delete this.
 */

const VIEW_DIRS = ['web/app/src/views', 'web/app/src/components'];
const HOOK = /^ {2}(?:const .*=\s*)?(use[A-Z]\w*)\s*\(/;
const EARLY_RETURN = /^ {2}if\s*\(.*\)\s*return[\s;]/;

function offenders(source) {
  const lines = source.split('\n');
  const found = [];
  let guardLine = null;
  for (const [i, line] of lines.entries()) {
    // Any top-level declaration starts a new function body, so the guard state resets.
    //
    // This has to match EVERY spelling used in this codebase, not the two that came to mind first.
    // The first version missed `export function Pager` and so carried an early return out of the
    // plain helper above it and into the component below — reporting a false positive on correct
    // code, which is the fastest way to get a guard like this deleted.
    if (/^(export\s+)?(default\s+)?(async\s+)?function\s+\w+/.test(line)
        || /^(export\s+)?const\s+\w+\s*=/.test(line)) {
      guardLine = null;
    }
    if (EARLY_RETURN.test(line)) { guardLine ??= i + 1; continue; }
    const m = line.match(HOOK);
    if (m && guardLine !== null) found.push({ hook: m[1], line: i + 1, guardLine });
  }
  return found;
}

test('no React hook is called after an early return — that renders a blank page, not an error', () => {
  const root = new URL('../', import.meta.url).pathname;
  const problems = [];
  for (const dir of VIEW_DIRS) {
    let files = [];
    try { files = readdirSync(join(root, dir)).filter((f) => f.endsWith('.jsx')); } catch { continue; }
    for (const f of files) {
      const src = readFileSync(join(root, dir, f), 'utf8');
      for (const o of offenders(src)) {
        problems.push(`${dir}/${f}:${o.line} calls ${o.hook}() after the early return on line ${o.guardLine}`);
      }
    }
  }
  assert.deepEqual(problems, [], `hooks after an early return:\n  ${problems.join('\n  ')}`);
});

/** The detector has to actually detect. A guard that passes on the broken shape guards nothing. */
test('the detector fires on the shape that shipped', () => {
  const broken = [
    'export default function Thing() {',
    '  const [a, setA] = useState(0);',
    '  if (loading) return <Loading />;',
    '  const pair = pairs[a];',
    '  useEffect(() => {}, [pair]);',
    '  return <div />;',
    '}',
  ].join('\n');
  const found = offenders(broken);
  assert.equal(found.length, 1, 'the useEffect below the guard must be reported');
  assert.equal(found[0].hook, 'useEffect');

  const fixed = [
    'export default function Thing() {',
    '  const [a, setA] = useState(0);',
    '  const pair = pairs[a];',
    '  useEffect(() => {}, [pair]);',
    '  if (loading) return <Loading />;',
    '  return <div />;',
    '}',
  ].join('\n');
  assert.deepEqual(offenders(fixed), [], 'the corrected order must pass');
});

/** The regression that made the detector honest: a guard inside a plain helper must not be carried
 *  into the component declared after it. `Pager.jsx` has exactly that shape and is correct code. */
test('an early return inside a top-level helper does not implicate the component below it', () => {
  const src = [
    'function pageNumbers(page, count) {',
    '  if (count <= 7) return [];',
    '  return [1];',
    '}',
    '',
    'export function Pager({ total }) {',
    '  const nums = useMemo(() => pageNumbers(1, total), [total]);',
    '  return <div />;',
    '}',
  ].join('\n');
  assert.deepEqual(offenders(src), []);
});
