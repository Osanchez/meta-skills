// workspace-root.mjs — the one base folder the tooling falls back to: the user's home folder.
//
// There is no "Root folder" setting any more. Repos are registered with absolute paths, so this is
// only used where something genuinely needs a base directory: the target of "every project" skill
// installs (<home>/.claude/skills and the other harness folders), the fallback `<home>/<name>` for
// a repo with no registered path, and the folder picker's starting point.
// METASKILLS_WORKSPACE_ROOT overrides it, which is what tests and sandboxes use.
// NOT used for MCP servers or Claude Code mods: those are registered in each harness's own config
// file, which the harness only ever reads from the real home folder.
import { resolve } from 'path';
import { homedir } from 'os';

const expand = (p, home) => String(p).trim().replace(/^~(?=\/|$)/, home);

/** The base folder as an absolute path: the env override if set (tests, sandboxes), else the home folder. */
export function workspaceRoot({ env = process.env, home = homedir() } = {}) {
  if (env.METASKILLS_WORKSPACE_ROOT) return resolve(expand(env.METASKILLS_WORKSPACE_ROOT, home));
  return home;
}
