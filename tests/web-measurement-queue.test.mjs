/**
 * web-measurement-queue.test.mjs — the Dashboard's queue says why it is blocked. The component is
 * bundled in memory with the frontend's own esbuild, its data hook replaced by a fixed answer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { APP_ROOT } from '../lib/paths.mjs';
import { BLOCKED_MESSAGES } from '../lib/providers/runner.mjs';

const APP = join(APP_ROOT, 'web/app');
const skip = existsSync(join(APP, 'node_modules')) ? false : 'frontend node_modules absent';

test('a blocked queue shows its reason; any other state does not', { skip }, async () => {
  const require = createRequire(join(APP, 'package.json'));
  const out = await require('esbuild').build({
    stdin: {
      contents: `
        export { QueueControl } from './components/MeasurementQueue.jsx';
        export { createElement } from 'react';
        export { MemoryRouter } from 'react-router-dom';
        export { renderToStaticMarkup } from 'react-dom/server';`,
      resolveDir: join(APP, 'src'),
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
    plugins: [{
      name: 'fixed-data',
      setup(b) {
        b.onLoad({ filter: /[\\/]src[\\/]useApi\.js$/ }, () => ({ contents: 'export const useApi = () => ({ data: globalThis.__queueData, error: null, reload() {} });' }));
      },
    }],
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  const ui = mod.exports;
  const message = BLOCKED_MESSAGES.local_executable;
  const render = (status) => {
    globalThis.__queueData = {
      queue: { status, blocked: { code: 'local_executable', message }, entries: [{ id: 'q-1', skill: 's', kind: 'lift', runs: 1, harness: 'anthropic', status: 'queued', invocations: 2 }] },
      spentUsd: 0, pendingWork: { invocations: 2 },
    };
    try {
      return ui.renderToStaticMarkup(ui.createElement(ui.MemoryRouter, null, ui.createElement(ui.QueueControl)))
        .replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/\s+/g, ' ');
    } finally { delete globalThis.__queueData; }
  };
  const blocked = render('blocked');
  assert.ok(blocked.includes(message), blocked);
  assert.match(blocked, /Measurement queue.* blocked /);
  assert.doesNotMatch(blocked, /hub restarted/);
  assert.equal(render('done').includes(message), false);
});
