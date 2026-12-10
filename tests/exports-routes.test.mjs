/**
 * exports-routes.test.mjs — the hub's skill download, over a real HTTP server against a sandbox
 * skill tree. The packaging itself is covered in scripts/ai/tests/export-skill.test.mjs; this checks
 * the contract the Install menu depends on: a file on success, the checker's reasons on refusal.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRouter } from '../web/router.mjs';
import { registerExportRoutes } from '../web/routes/exports.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ms-exports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skillsSrc = join(root, 'skills');
  const add = (name, body) => {
    mkdirSync(join(skillsSrc, name), { recursive: true });
    writeFileSync(join(skillsSrc, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Do the thing.\n---\n${body}\n`);
    writeFileSync(join(skillsSrc, name, 'eval-contract.md'), 'answer key');
  };
  add('good-skill', 'body');
  add('broken-skill', 'Run `scripts/missing.sh`.');
  return { root, skillsSrc };
}

async function serve(t, skillsSrc) {
  const router = createRouter();
  registerExportRoutes(router, { skillsSrc });
  const server = createServer(async (req, res) => { if (!(await router.handle(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('lists the harnesses and the browser formats', async (t) => {
  const base = await serve(t, fixture(t).skillsSrc);
  const body = await (await fetch(`${base}/api/exports/harnesses`)).json();
  assert.ok(body.harnesses.some((h) => h.id === 'kiro' && h.dir === '~/.kiro/skills'));
  assert.ok(body.harnesses.some((h) => h.id === 'generic' && h.dir === null));
  assert.deepEqual(body.formats, ['tar.gz', 'zip'], 'a server-side folder is not offered to a browser');
});

test('downloads a tar.gz as an attachment, without the contract', async (t) => {
  const f = fixture(t);
  const base = await serve(t, f.skillsSrc);
  const res = await fetch(`${base}/api/exports/skill/good-skill?harness=kiro`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  assert.match(res.headers.get('content-disposition'), /attachment; filename="good-skill-kiro\.tar\.gz"/);
  const file = join(f.root, 'dl.tar.gz');
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const members = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' });
  assert.match(members, /good-skill\/SKILL\.md/);
  assert.doesNotMatch(members, /eval-contract/);
});

test('a refused export is a 422 with the reasons, not a broken file', async (t) => {
  const base = await serve(t, fixture(t).skillsSrc);
  const res = await fetch(`${base}/api/exports/skill/broken-skill?harness=claude-code`);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.match(body.error, /cannot export broken-skill for claude-code/);
  assert.ok(body.problems.some((p) => /scripts\/missing\.sh/.test(p)));
});

test('bad input is a 400', async (t) => {
  const base = await serve(t, fixture(t).skillsSrc);
  assert.equal((await fetch(`${base}/api/exports/skill/good-skill`)).status, 400, 'no harness');
  assert.equal((await fetch(`${base}/api/exports/skill/good-skill?harness=notepad`)).status, 400, 'unknown harness');
  assert.equal((await fetch(`${base}/api/exports/skill/good-skill?harness=kiro&format=dir`)).status, 400, 'folder format');
  assert.equal((await fetch(`${base}/api/exports/skill/nope?harness=kiro`)).status, 400, 'unknown skill');
});
