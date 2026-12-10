// mcps-lib.mjs — registering this repo's MCP servers with each AI harness, per user.
//
// An MCP server here is a folder under .ai-shared/mcp/<name>/ with an mcp.meta.json that says how a
// client reaches it (a local HTTP url, and optionally the env var holding its bearer token). The
// server itself runs on its own (a systemd unit, `npm start`); installing it means adding an entry
// to a harness's user-level MCP config so the harness connects to it:
//
//   Claude Code  `claude mcp add --scope user` (falls back to ~/.claude.json when the CLI is absent)
//   Kiro         ~/.kiro/settings/mcp.json        mcpServers.<name>
//   Cursor       ~/.cursor/mcp.json               mcpServers.<name>
//   Copilot CLI  ~/.copilot/mcp-config.json       mcpServers.<name>
//   Codex        ~/.codex/config.toml             [mcp_servers.<name>]
//
// "Installed" means the harness has an entry under that name pointing at the server's url. Headers
// and auto-approve lists are not compared: a working entry with a literal token must not read as
// broken, and must never be overwritten by an update. An entry with the name but another url is
// `different`. Entries this module wrote are remembered in .ai-shared/personal/mcp-installs.json; an
// update only rewrites those, and an uninstall is remembered too so ai:setup does not add it back.
import { readdir, readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';

import { REPO_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
export const MCPS_SRC = join(REPO_ROOT, '.ai-shared/mcp');
const STATE_FILE = (root) => join(root, '.ai-shared/personal/mcp-installs.json');
const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

export class McpError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export const MCP_HARNESSES = [
  { id: 'claude-code', label: 'Claude Code', file: '.claude.json' },
  { id: 'kiro', label: 'Kiro', file: '.kiro/settings/mcp.json' },
  { id: 'cursor', label: 'Cursor', file: '.cursor/mcp.json' },
  { id: 'copilot', label: 'Copilot CLI', file: '.copilot/mcp-config.json' },
  { id: 'codex', label: 'Codex', file: '.codex/config.toml' },
];

// ─── Manifests ──────────────────────────────────────────────────────────────────────────────────

export async function readMcp(name, src = MCPS_SRC) {
  if (!NAME_RE.test(String(name))) return null;
  const metaPath = join(src, name, 'mcp.meta.json');
  if (!existsSync(metaPath)) return null;
  let meta;
  try { meta = JSON.parse(await readFile(metaPath, 'utf8')); } catch { return null; }
  if (!meta || typeof meta.url !== 'string') return null;
  const readmePath = meta.readme ? join(src, name, meta.readme) : null;
  return {
    name,
    title: meta.title || name,
    description: meta.description || null,
    url: meta.url,
    bearerTokenEnv: meta.bearerTokenEnv || null,
    autoApprove: Array.isArray(meta.autoApprove) ? meta.autoApprove : [],
    start: meta.start || null,
    readme: readmePath && existsSync(readmePath) ? await readFile(readmePath, 'utf8') : null,
  };
}

export async function canonicalMcps(src = MCPS_SRC) {
  if (!existsSync(src)) return [];
  const out = [];
  for (const e of await readdir(src, { withFileTypes: true })) {
    if (e.isDirectory() && existsSync(join(src, e.name, 'mcp.meta.json'))) out.push(e.name);
  }
  return out.sort();
}

/** The entry each harness expects, built from the manifest. */
export function entryFor(harness, mcp) {
  const headers = mcp.bearerTokenEnv ? { Authorization: `Bearer \${${mcp.bearerTokenEnv}}` } : null;
  switch (harness) {
    case 'claude-code': return { type: 'http', url: mcp.url, ...(headers ? { headers } : {}) };
    case 'kiro': return { type: 'http', url: mcp.url, ...(headers ? { headers } : {}), ...(mcp.autoApprove.length ? { autoApprove: mcp.autoApprove } : {}) };
    case 'cursor': return { url: mcp.url, ...(headers ? { headers } : {}) };
    case 'copilot': return { type: 'http', url: mcp.url, ...(headers ? { headers } : {}), tools: ['*'] };
    case 'codex': return { url: mcp.url, ...(mcp.bearerTokenEnv ? { bearer_token_env_var: mcp.bearerTokenEnv } : {}) };
    default: throw new McpError(`unknown harness: ${harness}`);
  }
}

// ─── Config files ───────────────────────────────────────────────────────────────────────────────

async function readJson(path) {
  if (!existsSync(path)) return {};
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { throw new McpError(`${path} is not valid JSON; fix it before installing`, 409); }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

const tomlKey = (name) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));

/** The lines of `[mcp_servers.<name>]` and its sub-tables, as [start, end) indexes, or null. */
function tomlBlock(lines, name) {
  const head = `mcp_servers.${tomlKey(name)}`;
  const start = lines.findIndex((l) => l.trim() === `[${head}]`);
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length) {
    const t = lines[end].trim();
    if (t.startsWith('[') && !t.startsWith(`[${head}.`)) break;
    end++;
  }
  return [start, end];
}

/** The simple `key = "value"` pairs of a Codex server table. Enough to read back what we write. */
export function readTomlServer(text, name) {
  const lines = String(text).split('\n');
  const b = tomlBlock(lines, name);
  if (!b) return null;
  const out = {};
  for (const l of lines.slice(b[0] + 1, b[1])) {
    const m = l.match(/^\s*([A-Za-z0-9_]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*$/);
    if (m) out[m[1]] = JSON.parse(`"${m[2]}"`);
  }
  return out;
}

/** Replace (or remove, entry null) one server table, leaving every other line as it was. */
export function writeTomlServer(text, name, entry) {
  const lines = String(text ?? '').split('\n');
  const b = tomlBlock(lines, name);
  const block = entry ? [`[mcp_servers.${tomlKey(name)}]`, ...Object.entries(entry).map(([k, v]) => `${k} = ${JSON.stringify(v)}`)] : [];
  if (b) {
    lines.splice(b[0], b[1] - b[0], ...block, ...(entry ? [''] : []));
  } else if (entry) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(...block, '');
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

function configPath(harness, home) {
  const h = MCP_HARNESSES.find((x) => x.id === harness);
  if (!h) throw new McpError(`unknown harness: ${harness}`);
  return join(home, h.file);
}

/** What the harness has registered under `name` right now, or null. */
async function currentEntry(harness, name, home) {
  const path = configPath(harness, home);
  if (harness === 'codex') return existsSync(path) ? readTomlServer(await readFile(path, 'utf8'), name) : null;
  const cfg = await readJson(path);
  return cfg?.mcpServers?.[name] ?? null;
}

/** Write (entry) or remove (null) a JSON or TOML registration directly. */
async function writeEntry(harness, name, entry, home) {
  const path = configPath(harness, home);
  if (harness === 'codex') {
    const text = existsSync(path) ? await readFile(path, 'utf8') : '';
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, writeTomlServer(text, name, entry));
    return;
  }
  const cfg = await readJson(path);
  const servers = { ...(cfg.mcpServers || {}) };
  if (entry) servers[name] = entry; else delete servers[name];
  await writeJson(path, { ...cfg, mcpServers: servers });
}

/** The claude CLI as a promise; a test seam with execFile's signature. */
export function claudeRunner({ binary = 'claude', runner = execFile } = {}) {
  return (args) => new Promise((done) => {
    runner(binary, args, { timeout: 60_000 }, (err, stdout = '', stderr = '') => done({ ok: !err, missing: err?.code === 'ENOENT', stdout: String(stdout), stderr: String(stderr) }));
  });
}

/**
 * Claude Code keeps user-scope servers in ~/.claude.json, which the running app also rewrites, so
 * its own CLI makes the change when it can. Without the CLI the file is edited directly, as ai:setup
 * already does.
 */
async function claudeWrite(name, entry, { home, claude }) {
  if (claude) {
    const removed = await claude(['mcp', 'remove', '--scope', 'user', name]);
    if (!removed.missing) {
      if (!entry) return;
      const args = ['mcp', 'add', '--scope', 'user', '--transport', 'http', name, entry.url];
      for (const [k, v] of Object.entries(entry.headers || {})) args.push('--header', `${k}: ${v}`);
      const r = await claude(args);
      if (r.ok) return;
      throw new McpError(`claude mcp add failed: ${r.stderr.trim() || 'unknown error'}`, 502);
    }
  }
  await writeEntry('claude-code', name, entry, home);
}

// ─── Ownership state ────────────────────────────────────────────────────────────────────────────

function readState(root) {
  try { return JSON.parse(readFileSync(STATE_FILE(root), 'utf8')); } catch { return { written: {}, removed: {} }; }
}
async function saveState(state, root) {
  await mkdir(dirname(STATE_FILE(root)), { recursive: true });
  await writeFile(STATE_FILE(root), JSON.stringify(state, null, 2) + '\n');
}
function mark(state, harness, name, kind) {
  for (const k of ['written', 'removed']) { state[k] ??= {}; state[k][harness] = (state[k][harness] || []).filter((n) => n !== name); }
  if (kind) state[kind][harness].push(name);
}

/** Whether a person removed `name` from `harness` here — ai:setup leaves such a harness alone. */
export function mcpRemovedByUser(harness, name, root = REPO_ROOT) {
  return (readState(root).removed?.[harness] || []).includes(name);
}

// ─── Status, install, uninstall, update ─────────────────────────────────────────────────────────

/** `state` per harness: installed | different | absent. */
export async function mcpStatus(name, { home, src = MCPS_SRC, root = REPO_ROOT } = {}) {
  const mcp = await readMcp(name, src);
  if (!mcp) throw new McpError(`no such MCP server: ${name}`, 404);
  const state = readState(root);
  const targets = [];
  for (const h of MCP_HARNESSES) {
    const cur = await currentEntry(h.id, name, home).catch(() => null);
    const st = !cur ? 'absent' : cur.url === mcp.url ? 'installed' : 'different';
    targets.push({
      id: h.id, scope: 'user', harness: h.id, label: h.label, path: configPath(h.id, home), state: st,
      ...(st === 'different' ? { reason: `registered with ${cur.url}` } : {}),
      ours: (state.written?.[h.id] || []).includes(name),
    });
  }
  return { kind: 'mcp', name, url: mcp.url, bearerTokenEnv: mcp.bearerTokenEnv, targets };
}

function pick(targets, status, fallback) {
  if (targets === 'all' || targets == null) return status.targets.filter(fallback);
  const ids = Array.isArray(targets) ? targets : [targets];
  const unknown = ids.filter((id) => !status.targets.some((t) => t.id === id));
  if (unknown.length) throw new McpError(`not an install target for ${status.name}: ${unknown.join(', ')}`);
  return status.targets.filter((t) => ids.includes(t.id));
}

export async function installMcp(name, targets = 'all', { home, src = MCPS_SRC, root = REPO_ROOT, claude = null } = {}) {
  const mcp = await readMcp(name, src);
  const before = await mcpStatus(name, { home, src, root });
  const state = readState(root);
  const results = [];
  for (const t of pick(targets, before, () => true)) {
    if (t.state === 'installed') { mark(state, t.id, name, 'written'); results.push({ id: t.id, ok: true, action: 'unchanged' }); continue; }
    try {
      const entry = entryFor(t.id, mcp);
      if (t.id === 'claude-code') await claudeWrite(name, entry, { home, claude });
      else await writeEntry(t.id, name, entry, home);
      mark(state, t.id, name, 'written');
      results.push({ id: t.id, ok: true, action: t.state === 'different' ? 'updated' : 'installed' });
    } catch (err) {
      results.push({ id: t.id, ok: false, action: 'failed', reason: err.message });
    }
  }
  await saveState(state, root);
  return { results, status: await mcpStatus(name, { home, src, root }) };
}

export async function uninstallMcp(name, targets = 'all', { home, src = MCPS_SRC, root = REPO_ROOT, claude = null } = {}) {
  const before = await mcpStatus(name, { home, src, root });
  const state = readState(root);
  const results = [];
  for (const t of pick(targets, before, (x) => x.state !== 'absent')) {
    if (t.state === 'absent') { mark(state, t.id, name, 'removed'); results.push({ id: t.id, ok: true, action: 'unchanged' }); continue; }
    try {
      if (t.id === 'claude-code') await claudeWrite(name, null, { home, claude });
      else await writeEntry(t.id, name, null, home);
      mark(state, t.id, name, 'removed');
      results.push({ id: t.id, ok: true, action: 'removed' });
    } catch (err) {
      results.push({ id: t.id, ok: false, action: 'failed', reason: err.message });
    }
  }
  await saveState(state, root);
  return { results, status: await mcpStatus(name, { home, src, root }) };
}

/**
 * Point registrations this module wrote at the manifest's current url. An entry somebody else wrote,
 * or one that already points at the right server, is left exactly as it is.
 */
export async function updateMcps({ home, src = MCPS_SRC, root = REPO_ROOT, claude = null, dryRun = false } = {}) {
  const changes = [];
  const errors = [];
  for (const name of await canonicalMcps(src)) {
    const s = await mcpStatus(name, { home, src, root });
    for (const t of s.targets.filter((x) => x.ours && x.state === 'different')) {
      if (dryRun) { changes.push({ kind: 'mcp', name, target: t.id, action: 'updated' }); continue; }
      const r = await installMcp(name, [t.id], { home, src, root, claude });
      const res = r.results[0];
      if (res.ok) changes.push({ kind: 'mcp', name, target: t.id, action: 'updated' });
      else errors.push({ kind: 'mcp', name, target: t.id, error: res.reason });
    }
  }
  return { changes, errors };
}

/** Is the server answering? Any HTTP response counts; a refused or timed-out connection does not. */
export async function mcpServerUp(url, { timeoutMs = 1500 } = {}) {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    await fetch(url, { method: 'GET', signal: ctl.signal }).finally(() => clearTimeout(timer));
    return true;
  } catch { return false; }
}
