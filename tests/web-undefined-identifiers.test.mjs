/**
 * web-undefined-identifiers.test.mjs — a view may not reference an identifier nothing binds.
 *
 * The bug this exists for, three times now: a free identifier in a React component is a
 * ReferenceError at RENDER time, not at build time. `vite build` succeeds — bundlers do not
 * resolve free identifiers — the module parses, and the page goes blank the moment the branch
 * containing it renders. `reviewTerms.js` did it by a missing import (Review and Settings dead),
 * Settings did it by a missed rename (`<SaveState>` for `Status`), and `ConfirmRunModal` in
 * Skills.jsx did it by a refactor that used `q` / `needsBudget` / `budget` / `capOk` and declared
 * none of them — every Tests tab's run dialog blanked the app.
 *
 * `web-view-imports.test.mjs` is the regex check over the shared TERM modules and says in its own
 * header that a general check "needs a real JSX-aware linter, which this repo does not have".
 * This is that check, without a linter: Babel's own scope analysis, which ships transitively with
 * `@vitejs/plugin-react` and is therefore already installed wherever the frontend builds.
 *
 * It reports Program-scope `globals` — every reference Babel could not bind to a declaration,
 * parameter, import or function name in any enclosing scope — minus the browser and language
 * globals a browser module is entitled to use. A name that is genuinely global and missing from
 * the list below belongs in the list, not in a skipped test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';

const APP = join(APP_ROOT, 'web/app');
const SRC = join(APP, 'src');

/**
 * Globals a browser module may reference freely. Deliberately short and hand-kept: a broad
 * environment preset would readmit exactly the typo'd names this test exists to catch.
 */
const ALLOWED = new Set([
  // Language
  'globalThis', 'console', 'JSON', 'Math', 'Date', 'Number', 'String', 'Boolean', 'Array',
  'Object', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Error', 'TypeError', 'RangeError',
  'Symbol', 'Intl', 'BigInt', 'RegExp', 'Function', 'Proxy', 'Reflect', 'parseInt', 'parseFloat',
  'isNaN', 'isFinite', 'NaN', 'Infinity', 'undefined', 'structuredClone', 'queueMicrotask',
  'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  // DOM / browser
  'window', 'document', 'navigator', 'location', 'history', 'fetch', 'Headers', 'Request',
  'Response', 'AbortController', 'URL', 'URLSearchParams', 'FormData', 'Blob', 'File',
  'FileReader', 'Image', 'Audio', 'Event', 'CustomEvent', 'EventSource', 'WebSocket',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'localStorage', 'sessionStorage',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'getComputedStyle', 'matchMedia', 'alert', 'confirm', 'prompt',
  'crypto', 'performance', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'Node', 'Element',
  'HTMLElement', 'SVGElement', 'DOMParser', 'CSS', 'ClipboardItem',
  // Build-time
  'process', 'import',
]);

/** Every `.jsx` / `.js` module under src/, recursively — views are not the only thing that renders. */
function sources(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.jsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

test('no frontend module references an identifier nothing binds', (t) => {
  // A fresh checkout that has never installed the frontend has nothing to parse WITH. That is the
  // only skip: if node_modules exists, Babel must resolve, because a check that quietly stops
  // running is indistinguishable from a check that passes.
  if (!existsSync(join(APP, 'node_modules'))) {
    t.skip('frontend node_modules absent — run npm --prefix .ai-shared/metaskills/web/app install');
    return;
  }
  const require = createRequire(join(APP, 'package.json'));
  const { parse } = require('@babel/parser');
  const traverse = require('@babel/traverse').default;

  const files = sources(SRC);
  assert.ok(files.length > 0, 'there are frontend modules to check');

  const problems = [];
  for (const file of files) {
    const ast = parse(readFileSync(file, 'utf8'), {
      sourceType: 'module',
      plugins: ['jsx'],
    });
    traverse(ast, {
      Program(path) {
        for (const [name, refs] of Object.entries(path.scope.globals)) {
          if (ALLOWED.has(name)) continue;
          const line = refs?.loc?.start?.line ?? refs?.node?.loc?.start?.line;
          problems.push(`${file.slice(SRC.length + 1)}${line ? `:${line}` : ''} — `
            + `\`${name}\` is referenced but never declared, imported or passed in`);
        }
        path.stop();
      },
    });
  }
  assert.deepEqual(problems, [], `${problems.length} free identifier(s):\n${problems.join('\n')}`);
});
