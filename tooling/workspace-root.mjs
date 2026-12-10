// workspace-root.mjs — the folder this person's repos live under, and where "every project" skill
// installs go. A personal setting: it defaults to the home folder (~) and nothing about any one
// machine is written into the code.
//
// Stored in .ai-shared/personal/workspace.json (gitignored) as { "root": "~" } or an absolute path.
// METASKILLS_WORKSPACE_ROOT overrides it, which is what tests and sandboxes use.
//
// Used for: the root-folder skill install target (<root>/.claude/skills and the other harness
// folders), finding a repo by convention at <root>/<name>, and the folder picker's starting point.
// NOT used for MCP servers or Claude Code mods: those are registered in each harness's own config
// file, which the harness only ever reads from the real home folder.
import { readFileSync, writeFileSync, mkdirSync, statSync, realpathSync } from 'fs';
import { join, dirname, resolve, isAbsolute } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';

import { REPO_ROOT } from '../lib/roots.mjs';
export { REPO_ROOT };
const settingsPath = (root) => join(root, '.ai-shared/personal/workspace.json');

export class WorkspaceRootError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const expand = (p, home) => String(p).trim().replace(/^~(?=\/|$)/, home);

/** What is stored ("~" when nothing is), before expanding ~. */
export function storedWorkspaceRoot({ root = REPO_ROOT } = {}) {
  try {
    const v = JSON.parse(readFileSync(settingsPath(root), 'utf8')).root;
    return typeof v === 'string' && v.trim() ? v.trim() : '~';
  } catch { return '~'; }
}

/** The root folder as an absolute path. Falls back to the home folder if the stored one is gone. */
export function workspaceRoot({ root = REPO_ROOT, env = process.env, home = homedir() } = {}) {
  if (env.METASKILLS_WORKSPACE_ROOT) return resolve(expand(env.METASKILLS_WORKSPACE_ROOT, home));
  const p = resolve(expand(storedWorkspaceRoot({ root }), home));
  try { if (statSync(p).isDirectory()) return p; } catch { /* gone: use the home folder */ }
  return home;
}

/** Everything the Settings card shows. */
export function describeWorkspaceRoot(opts = {}) {
  const home = opts.home ?? homedir();
  const stored = storedWorkspaceRoot(opts);
  const path = workspaceRoot(opts);
  const wanted = resolve(expand(stored, home));
  return { stored, path, home, isHome: path === home, missing: wanted !== path, overridden: Boolean((opts.env ?? process.env).METASKILLS_WORKSPACE_ROOT) };
}

/** Save a root folder: "~", "~/code", or an absolute path to an existing directory. */
export function setWorkspaceRoot(value, { root = REPO_ROOT, home = homedir() } = {}) {
  const raw = String(value ?? '').trim() || '~';
  const abs = resolve(expand(raw, home));
  if (!isAbsolute(expand(raw, home))) throw new WorkspaceRootError(`use ~, ~/folder or an absolute path: ${raw}`);
  let real;
  try { real = realpathSync(abs); if (!statSync(real).isDirectory()) throw new Error('not a directory'); } catch {
    throw new WorkspaceRootError(`not a folder on this machine: ${abs}`, 404);
  }
  // Keep it portable when it is inside the home folder: "~/code" means the same thing on any machine.
  const stored = real === home ? '~' : real.startsWith(home + '/') ? `~${real.slice(home.length)}` : real;
  mkdirSync(dirname(settingsPath(root)), { recursive: true });
  writeFileSync(settingsPath(root), JSON.stringify({ root: stored }, null, 2) + '\n');
  return describeWorkspaceRoot({ root, home });
}
