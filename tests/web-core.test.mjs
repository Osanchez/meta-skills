import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../web/router.mjs';
import { createStaticHandler } from '../web/static.mjs';
import { readJsonBody, isAllowedHost, isAuthorized, HttpError, sendJson } from '../web/http-util.mjs';
import { SseHub } from '../web/sse.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function urlFor(server, path) {
  return `http://127.0.0.1:${server.address().port}${path}`;
}

test('router: matches a registered route, extracts :params, and 405s the wrong method', async (t) => {
  const router = createRouter();
  router.get('/api/items/:id', async (req, res, { params }) => sendJson(res, 200, { id: params.id }));

  const server = await startServer(async (req, res) => {
    const handled = await router.handle(req, res);
    if (!handled) sendJson(res, 404, { error: 'not found' });
  });
  t.after(() => server.close());

  const ok = await fetch(urlFor(server, '/api/items/42'));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { id: '42' });

  const wrongMethod = await fetch(urlFor(server, '/api/items/42'), { method: 'POST' });
  assert.equal(wrongMethod.status, 405);

  const unmatched = await fetch(urlFor(server, '/api/nope'));
  assert.equal(unmatched.status, 404);
});

test('router: a thrown HttpError becomes the matching status code, not a 500', async (t) => {
  const router = createRouter();
  router.get('/api/boom', async () => { throw new HttpError(403, 'nope'); });

  const server = await startServer(async (req, res) => {
    const handled = await router.handle(req, res);
    if (!handled) sendJson(res, 404, {});
  });
  t.after(() => server.close());

  const res = await fetch(urlFor(server, '/api/boom'));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: 'nope' });
});

test('static: serves real files with correct MIME, blocks traversal and dotfiles, falls back to index.html', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-static-test-'));
  writeFileSync(join(dir, 'index.html'), '<html>shell</html>');
  mkdirSync(join(dir, 'js'));
  writeFileSync(join(dir, 'js', 'app.mjs'), 'export const x = 1;');
  writeFileSync(join(dir, '.env'), 'SECRET=should-never-be-served');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const handler = createStaticHandler(dir);
  const server = await startServer(handler);
  t.after(() => server.close());

  const index = await fetch(urlFor(server, '/'));
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.equal(await index.text(), '<html>shell</html>');

  const js = await fetch(urlFor(server, '/js/app.mjs'));
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /text\/javascript/);

  const dotfile = await fetch(urlFor(server, '/.env'));
  const dotfileBody = await dotfile.text();
  assert.notEqual(dotfileBody, 'SECRET=should-never-be-served', 'dotfile content must never be served');

  const traversal = await fetch(urlFor(server, '/../../../../etc/passwd'));
  const traversalBody = await traversal.text();
  assert.doesNotMatch(traversalBody, /root:.*:0:0:/, 'path traversal must not escape the static root');

  const spaFallback = await fetch(urlFor(server, '/some/client/route'));
  assert.equal(spaFallback.status, 200);
  assert.equal(await spaFallback.text(), '<html>shell</html>', 'unknown paths fall back to index.html for the hash router');
});

test('readJsonBody: parses valid JSON, rejects invalid JSON, enforces the size cap', async (t) => {
  const server = await startServer(async (req, res) => {
    try {
      const body = await readJsonBody(req, { maxBytes: 20 });
      sendJson(res, 200, body);
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message });
    }
  });
  t.after(() => server.close());

  const ok = await fetch(urlFor(server, '/'), { method: 'POST', body: JSON.stringify({ a: 1 }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { a: 1 });

  const bad = await fetch(urlFor(server, '/'), { method: 'POST', body: 'not json' });
  assert.equal(bad.status, 400);

  const tooBig = await fetch(urlFor(server, '/'), { method: 'POST', body: JSON.stringify({ a: 'x'.repeat(100) }) });
  assert.equal(tooBig.status, 413);
});

test('isAllowedHost / isAuthorized guard functions', () => {
  assert.equal(isAllowedHost('localhost:8095'), true);
  assert.equal(isAllowedHost('127.0.0.1:8095'), true);
  assert.equal(isAllowedHost('evil.example.com'), false);
  assert.equal(isAllowedHost(''), false);

  assert.equal(isAuthorized({ headers: {} }, null), true, 'no token configured = no auth required');
  assert.equal(isAuthorized({ headers: { authorization: 'Bearer secret' } }, 'secret'), true);
  assert.equal(isAuthorized({ headers: { authorization: 'Bearer wrong' } }, 'secret'), false);
  assert.equal(isAuthorized({ headers: {} }, 'secret'), false);
});

test('SseHub: publish reaches a subscribed client as a real event-stream message', async (t) => {
  const hub = new SseHub();
  const server = await startServer((req, res) => hub.subscribe('run-1', req, res));
  t.after(() => server.close());

  const controller = new AbortController();
  const response = await fetch(urlFor(server, '/events'), { signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  // Read past the initial ":ok" comment, then publish and read the real event.
  let buffer = '';
  while (!buffer.includes('\n\n')) buffer += decoder.decode((await reader.read()).value);

  hub.publish('run-1', 'log', { line: 'hello from the run' });
  let eventBuffer = '';
  while (!eventBuffer.includes('\n\n')) eventBuffer += decoder.decode((await reader.read()).value);

  assert.match(eventBuffer, /event: log/);
  assert.match(eventBuffer, /hello from the run/);

  controller.abort();
});
