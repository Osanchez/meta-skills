/**
 * retired-routes.test.mjs — retired API surfaces stay retired.
 *
 * The pair-labelling screen (`/api/calibrate/*`) and its sorting replacement (`/api/sort/*`) are
 * both gone: the pair task produced 55 labels in months, every one a proxy, and the sort task was
 * never used once (one deck drawn, zero placements). This file is the house convention for a
 * removed surface — a test asserting it 404s, so a route cannot quietly come back half-wired and
 * serve stale instruments. The label and sort STATE files stay on disk as history; only the
 * serving code is gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../web/server.mjs';

async function startTestApp() {
  const { server } = createApp({
    authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('the retired calibrate and sort APIs 404 rather than quietly still serving', async () => {
  const { server, base } = await startTestApp();
  try {
    for (const [method, path] of [
      ['GET', '/api/calibrate/pairs'],
      ['GET', '/api/calibrate/evidence?a=x&b=y'],
      ['POST', '/api/calibrate/label'],
      ['GET', '/api/calibrate/history'],
      ['GET', '/api/sort/decks'],
      ['POST', '/api/sort/decks'],
      ['GET', '/api/sort/metrics'],
      ['GET', '/api/sort/status'],
      ['POST', '/api/sort/ask'],
    ]) {
      const res = await fetch(`${base}${path}`, { method });
      assert.equal(res.status, 404, `${method} ${path} should be gone, got ${res.status}`);
    }
  } finally {
    server.close();
  }
});
