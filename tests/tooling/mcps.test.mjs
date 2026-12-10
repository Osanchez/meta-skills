/**
 * mcps.test.mjs — registering MCP servers with each harness, in a sandbox home.
 *
 * What matters most: an install writes each harness's own format, an existing entry for the right
 * server is never rewritten (it may carry a working literal token), an update touches only entries
 * this module wrote, and Codex's TOML keeps every line that is not ours.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mcpStatus, installMcp, uninstallMcp, updateMcps, entryFor, readTomlServer, writeTomlServer, mcpRemovedByUser, canonicalMcps,
} from '../../tooling/mcps-lib.mjs';

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), 'mcps-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const root = join(base, 'devtools');
  const src = join(root, '.ai-shared/mcp');
  mkdirSync(home, { recursive: true });
  const addMcp = (name, meta) => {
    mkdirSync(join(src, name), { recursive: true });
    writeFileSync(join(src, name, 'mcp.meta.json'), JSON.stringify({ name, url: 'http://127.0.0.1:9000/mcp', ...meta }));
  };
  return { base, home, root, src, addMcp, opts: { home, root, src } };
}

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

test('each harness gets its own entry format', () => {
  const mcp = { url: 'http://h/mcp', bearerTokenEnv: 'TOK', autoApprove: ['a'] };
  assert.deepEqual(entryFor('claude-code', mcp), { type: 'http', url: 'http://h/mcp', headers: { Authorization: 'Bearer ${TOK}' } });
  assert.deepEqual(entryFor('kiro', mcp).autoApprove, ['a']);
  assert.equal(entryFor('cursor', mcp).type, undefined);
  assert.deepEqual(entryFor('copilot', mcp).tools, ['*']);
  assert.deepEqual(entryFor('codex', mcp), { url: 'http://h/mcp', bearer_token_env_var: 'TOK' });
});

test('install writes every harness config, without the claude CLI', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', { bearerTokenEnv: 'DEMO_TOKEN', autoApprove: ['read_it'] });
  const missing = async () => ({ ok: false, missing: true, stderr: '' });
  const { results, status } = await installMcp('demo', 'all', { ...s.opts, claude: missing });
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.ok(status.targets.every((x) => x.state === 'installed'));
  assert.equal(read(join(s.home, '.claude.json')).mcpServers.demo.url, 'http://127.0.0.1:9000/mcp');
  assert.deepEqual(read(join(s.home, '.kiro/settings/mcp.json')).mcpServers.demo.autoApprove, ['read_it']);
  assert.ok(read(join(s.home, '.cursor/mcp.json')).mcpServers.demo);
  assert.deepEqual(read(join(s.home, '.copilot/mcp-config.json')).mcpServers.demo.tools, ['*']);
  assert.match(readFileSync(join(s.home, '.codex/config.toml'), 'utf8'), /\[mcp_servers\.demo\]\nurl = "http:\/\/127\.0\.0\.1:9000\/mcp"\nbearer_token_env_var = "DEMO_TOKEN"/);
});

test('the claude CLI is used when present', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', { bearerTokenEnv: 'TOK' });
  const calls = [];
  const claude = async (args) => { calls.push(args.join(' ')); return { ok: true, missing: false, stderr: '' }; };
  await installMcp('demo', ['claude-code'], { ...s.opts, claude });
  assert.deepEqual(calls, [
    'mcp remove --scope user demo',
    'mcp add --scope user --transport http demo http://127.0.0.1:9000/mcp --header Authorization: Bearer ${TOK}',
  ]);
  assert.ok(!existsSync(join(s.home, '.claude.json')), 'the CLI owns the file');
});

test('other servers and settings in a config are kept', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', {});
  mkdirSync(join(s.home, '.cursor'));
  writeFileSync(join(s.home, '.cursor/mcp.json'), JSON.stringify({ theme: 'dark', mcpServers: { other: { url: 'x' } } }));
  await installMcp('demo', ['cursor'], s.opts);
  await uninstallMcp('demo', ['cursor'], s.opts);
  assert.deepEqual(read(join(s.home, '.cursor/mcp.json')), { theme: 'dark', mcpServers: { other: { url: 'x' } } });
});

test('an existing entry for the right server is left alone, even with a literal token', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', { bearerTokenEnv: 'TOK' });
  mkdirSync(join(s.home, '.kiro/settings'), { recursive: true });
  const mine = { type: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer literal-secret' } };
  writeFileSync(join(s.home, '.kiro/settings/mcp.json'), JSON.stringify({ mcpServers: { demo: mine } }));
  assert.equal((await mcpStatus('demo', s.opts)).targets.find((x) => x.id === 'kiro').state, 'installed');
  const r = await installMcp('demo', ['kiro'], s.opts);
  assert.equal(r.results[0].action, 'unchanged');
  assert.deepEqual(read(join(s.home, '.kiro/settings/mcp.json')).mcpServers.demo, mine);
});

test('update rewrites only entries this module wrote, when the url moved', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', {});
  await installMcp('demo', ['cursor'], s.opts);
  mkdirSync(join(s.home, '.copilot'));
  writeFileSync(join(s.home, '.copilot/mcp-config.json'), JSON.stringify({ mcpServers: { demo: { type: 'http', url: 'http://elsewhere/mcp' } } }));
  s.addMcp('demo', { url: 'http://127.0.0.1:9100/mcp' });
  const st = await mcpStatus('demo', s.opts);
  assert.equal(st.targets.find((x) => x.id === 'cursor').state, 'different');
  const { changes } = await updateMcps(s.opts);
  assert.deepEqual(changes.map((c) => c.target), ['cursor'], 'copilot\'s entry was not written here');
  assert.equal(read(join(s.home, '.cursor/mcp.json')).mcpServers.demo.url, 'http://127.0.0.1:9100/mcp');
  assert.equal(read(join(s.home, '.copilot/mcp-config.json')).mcpServers.demo.url, 'http://elsewhere/mcp');
});

test('an uninstall is remembered, so setup can leave that harness alone', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', {});
  await installMcp('demo', ['kiro'], s.opts);
  assert.equal(mcpRemovedByUser('kiro', 'demo', s.root), false);
  await uninstallMcp('demo', ['kiro'], s.opts);
  assert.equal(mcpRemovedByUser('kiro', 'demo', s.root), true);
  await installMcp('demo', ['kiro'], s.opts);
  assert.equal(mcpRemovedByUser('kiro', 'demo', s.root), false);
});

test('Codex TOML: replace and remove one table, keep the rest', () => {
  const text = 'model = "o5"\n\n[mcp_servers.demo]\nurl = "old"\n\n[mcp_servers.demo.env]\nX = "1"\n\n[mcp_servers.other]\nurl = "keep"\n';
  const replaced = writeTomlServer(text, 'demo', { url: 'new' });
  assert.equal(readTomlServer(replaced, 'demo').url, 'new');
  assert.doesNotMatch(replaced, /demo\.env/, 'its sub-tables go with it');
  assert.equal(readTomlServer(replaced, 'other').url, 'keep');
  assert.match(replaced, /^model = "o5"/);
  const removed = writeTomlServer(replaced, 'demo', null);
  assert.equal(readTomlServer(removed, 'demo'), null);
  assert.equal(readTomlServer(removed, 'other').url, 'keep');
  assert.equal(readTomlServer(writeTomlServer('', 'a.b', { url: 'q' }), 'a.b').url, 'q', 'dotted names are quoted');
});

test('unknown servers and harnesses are refused; folders without a manifest are not servers', async (t) => {
  const s = sandbox(t);
  s.addMcp('demo', {});
  mkdirSync(join(s.src, 'not-a-server'));
  assert.deepEqual(await canonicalMcps(s.src), ['demo']);
  await assert.rejects(mcpStatus('nope', s.opts), (e) => e.status === 404);
  await assert.rejects(installMcp('demo', ['vim'], s.opts), /not an install target/);
  await assert.rejects(mcpStatus('../demo', s.opts), (e) => e.status === 404);
});
