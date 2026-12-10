/**
 * mcps-routes.test.mjs — the MCPs asset tab's routes, over a real HTTP server with a stubbed
 * "is it running" probe. Registration itself is covered in scripts/ai/tests/mcps.test.mjs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRouter } from '../web/router.mjs';
import { registerMcpRoutes } from '../web/routes/mcps.mjs';

test('list and detail report the manifest, the README and whether the server answers', async (t) => {
  const src = mkdtempSync(join(tmpdir(), 'ms-mcps-'));
  t.after(() => rmSync(src, { recursive: true, force: true }));
  mkdirSync(join(src, 'up'));
  writeFileSync(join(src, 'up/mcp.meta.json'), JSON.stringify({ title: 'Up', url: 'http://127.0.0.1:1/up', readme: 'README.md', bearerTokenEnv: 'UP_TOKEN' }));
  writeFileSync(join(src, 'up/README.md'), '# Up\n');
  mkdirSync(join(src, 'down'));
  writeFileSync(join(src, 'down/mcp.meta.json'), JSON.stringify({ url: 'http://127.0.0.1:1/down' }));
  mkdirSync(join(src, 'no-manifest'));

  const router = createRouter();
  registerMcpRoutes(router, { src, probe: async (url) => url.endsWith('/up') });
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const list = await (await fetch(`${base}/api/mcps`)).json();
  assert.deepEqual(list.mcps.map((m) => [m.name, m.running, m.hasReadme]), [['down', false, false], ['up', true, true]]);
  assert.equal(list.mcps[1].readme, undefined, 'the list stays light');
  const one = await (await fetch(`${base}/api/mcps/up`)).json();
  assert.equal(one.readme, '# Up\n');
  assert.equal(one.bearerTokenEnv, 'UP_TOKEN');
  assert.equal((await fetch(`${base}/api/mcps/no-manifest`)).status, 404);
  assert.equal((await fetch(`${base}/api/mcps/..%2Fup`)).status, 404);
});
