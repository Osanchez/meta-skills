/** web-origin.test.mjs — another web page must not be able to change anything through the hub. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createApp } from '../web/server.mjs';
import { getConfig } from '../lib/config.mjs';

let server;
let host;
before(async () => {
  ({ server } = createApp(getConfig()));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const JSON_TYPE = { 'content-type': 'application/json' };
/** A raw request, because fetch cannot set Host. Resolves to {status, body}. */
const send = (method, headers = {}, body = undefined, path = '/api/settings') => new Promise((resolve, reject) => {
  const req = request(`http://${host}${path}`, { method, agent: false, headers }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, body: text }));
  });
  req.on('error', reject);
  req.end(body);
});
const budget = async () => JSON.parse((await send('GET')).body).settings['authoring.monthlyTokenBudget'].value;
const patch = (n) => JSON.stringify({ 'authoring.monthlyTokenBudget': n });

test('a change from any other origin is refused, whatever the method', async () => {
  const start = await budget();
  const { port } = server.address();
  for (const origin of ['http://evil.example', 'null', '', `http://127.0.0.1:${port + 1}`, `https://${host}`, `http://localhost:${port}`, `http://${host}.evil.example`]) {
    assert.equal((await send('PATCH', { ...JSON_TYPE, origin }, patch(111))).status, 403, origin);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await send(method, { origin: 'http://evil.example' }, undefined, '/api/schedules/cluster/run')).status, 403, method);
  assert.equal(await budget(), start);
});

test('the hub\'s own page, under either loopback name, and curl without an Origin keep working', async () => {
  const { port } = server.address();
  assert.equal((await send('PATCH', { ...JSON_TYPE, origin: `http://${host}` }, patch(222))).status, 200);
  assert.equal(await budget(), 222);
  assert.equal((await send('PATCH', { ...JSON_TYPE, host: `localhost:${port}`, origin: `http://localhost:${port}` }, patch(333))).status, 200);
  assert.equal((await send('PATCH', { 'content-type': 'Application/JSON; charset=utf-8' }, patch(444))).status, 200);
  assert.equal(await budget(), 444);
  assert.equal((await send('GET', { origin: 'http://evil.example' })).status, 200, 'reading is not a change; the browser hides the reply');
});

test('a body that does not say it is JSON is refused; a request with no body needs no type', async () => {
  const start = await budget();
  for (const headers of [{}, { 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }, { 'content-type': 'text/plain; application/json' }, { 'content-type': 'application/jsonp' }, { 'transfer-encoding': 'chunked' }]) {
    assert.equal((await send('PATCH', headers, patch(555))).status, 415, JSON.stringify(headers));
  }
  assert.equal(await budget(), start);
  for (const origin of [undefined, `http://${host}`]) {
    const r = await send('POST', origin ? { origin } : {}, undefined, '/api/schedules/not-a-job/run');
    assert.equal(r.status, 404, 'let through to the route, which does not know the job');
  }
});

test('every call the page makes with a body says it is JSON', async (t) => {
  const { api } = await import('../web/app/src/api.js');
  const calls = [];
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (path, opts = {}) => { calls.push({ path, opts }); return new Response('{}'); };
  for (const fn of Object.values(api)) {
    if (typeof fn === 'function') await Promise.resolve().then(() => fn('a', { a: 1 }, 'b')).catch(() => {}); // only what was sent matters
  }
  const withBody = calls.filter((c) => c.opts.body !== undefined);
  assert.ok(withBody.length > 25, `${withBody.length} calls with a body`);
  for (const { path, opts } of withBody) assert.equal(new Headers(opts.headers).get('content-type'), 'application/json', path);
  assert.ok(calls.some((c) => c.opts.method === 'POST' && c.opts.body === undefined), 'some POSTs have no body');
});
