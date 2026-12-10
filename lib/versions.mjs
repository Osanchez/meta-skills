/**
 * versions.mjs — what is running on this machine: this app, the runtime it runs on, and every AI
 * harness it talks to. Shown on the Settings page so a bug report can say exactly what was in use.
 *
 * Every tool is asked for its own `--version`, in parallel and with a short timeout. A tool that is
 * not installed reads as `installed: false` rather than an error: most machines have only some of
 * the harnesses, and that is normal.
 */

import { execFile } from 'node:child_process';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { REPO_ROOT, METASKILLS_ROOT } from './paths.mjs';
import { resolveClaudeBinary } from './claude-code.mjs';
import { resolveKiroBinary } from './kiro-cli.mjs';

function run(binary, args, { timeout = 10_000, cwd } = {}) {
  return new Promise((done) => {
    execFile(binary, args, { encoding: 'utf8', timeout, cwd }, (err, stdout = '', stderr = '') => {
      done({ ok: !err, missing: err?.code === 'ENOENT', out: `${stdout}\n${stderr}`.trim() });
    });
  });
}

/** The first version-looking token in a tool's output: "2.1.311 (Claude Code)" -> "2.1.311". */
export function pickVersion(text) {
  const m = String(text).match(/\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

/** This app's own version (version.json) plus the commit it was built from. */
async function appVersion() {
  let version = null;
  try { version = JSON.parse(readFileSync(join(METASKILLS_ROOT, 'version.json'), 'utf8')).version ?? null; } catch { /* unversioned */ }
  const [sha, date, branch, dirty] = await Promise.all([
    run('git', ['rev-parse', '--short', 'HEAD'], { cwd: METASKILLS_ROOT }),
    run('git', ['log', '-1', '--format=%cs'], { cwd: METASKILLS_ROOT }),
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: METASKILLS_ROOT }),
    run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: METASKILLS_ROOT }),
  ]);
  return {
    id: 'metaskills', label: 'Meta-skills', group: 'app', installed: true, version,
    detail: sha.ok ? `commit ${sha.out}${date.ok ? ` · ${date.out}` : ''}${branch.ok ? ` · ${branch.out}` : ''}${dirty.ok && dirty.out ? ' · local changes' : ''}` : null,
  };
}

/** One tool: its version, or `installed: false`. */
async function tool(id, label, group, binary, args = ['--version']) {
  const r = await run(binary, args);
  if (r.missing) return { id, label, group, installed: false, version: null, detail: null };
  return { id, label, group, installed: true, version: pickVersion(r.out), detail: r.ok ? null : 'did not report a version' };
}

/**
 * npm sits next to the node binary running this hub, but a service's PATH often lacks that folder,
 * and npm is a script that finds node through PATH. So it is run with this process's own node.
 */
function npmVersion() {
  const beside = join(dirname(process.execPath), 'npm');
  if (!existsSync(beside)) return tool('npm', 'npm', 'runtime', 'npm');
  return tool('npm', 'npm', 'runtime', process.execPath, [realpathSync(beside), '--version']);
}

let cache = null;
const TTL_MS = 5 * 60 * 1000;

/** Everything, grouped app / runtime / harness. Cached for five minutes; `fresh` asks again. */
export async function collectVersions({ fresh = false, now = Date.now() } = {}) {
  if (cache && !fresh && now - cache.at < TTL_MS) return cache.value;
  const items = await Promise.all([
    appVersion(),
    Promise.resolve({ id: 'node', label: 'Node.js', group: 'runtime', installed: true, version: process.versions.node, detail: 'runs this hub' }),
    npmVersion(),
    tool('python', 'Python', 'runtime', 'python3'),
    tool('git', 'Git', 'runtime', 'git'),
    tool('claude-code', 'Claude Code', 'harness', resolveClaudeBinary()),
    tool('kiro-cli', 'Kiro CLI', 'harness', resolveKiroBinary()),
    tool('cursor', 'Cursor CLI', 'harness', 'cursor-agent'),
    tool('copilot', 'Copilot CLI', 'harness', 'copilot'),
    tool('codex', 'Codex CLI', 'harness', 'codex'),
  ]);
  const value = { items, checkedAt: new Date(now).toISOString() };
  cache = { at: now, value };
  return value;
}
