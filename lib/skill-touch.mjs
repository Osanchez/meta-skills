/**
 * skill-touch.mjs — what a skill actually TOUCHES, from concrete evidence rather than keyword hits.
 *
 * The earlier version guessed a skill's repos by matching registry keywords against its prose, which
 * over-attributed ("mentions django" -> web-app). This answers the question the way the work does:
 * the files it MODIFIES, the files it NAMES, the SCRIPTS it runs, and the repos those imply.
 *
 * Two evidence sources, both concrete:
 *
 *   TESTS   a skill's test declares `expect.requiredFiles` (the files a correct run must change) and
 *           `expect.forbiddenFiles` (files it must NOT touch), already grouped by repo. This is the
 *           authoritative "what running the skill modifies" — it is the skill exercised for real.
 *   BODY    the SKILL.md itself names paths and runs commands. Paths are pulled by shape (a real
 *           `dir/dir/file.ext`, never a bare word), commands through the SAME shell-aware verb
 *           extractor the clustering uses (`commandVerbs` — quote- and heredoc-aware), so a fenced
 *           example yields `npm run ai:sync` and `podman exec pytest`, not `import` and `SELECT`.
 *
 * A skill that touches nothing registered is a real answer (`repos: []`), not a gap.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { splitTopLevel, commandVerbs } from './cluster-evidence.mjs';
import { canonicalRepoName, isKnownRepo } from './session-facets.mjs';
import { resolveConfiguredRepos } from '../tooling/repo-path.mjs';

const FILE_EXT = /\.(?:py|go|ts|tsx|vue|mjs|cjs|js|jsx|sql|ya?ml|json|md|sh|scss|css|toml|cfg|ini|txt|conf|service|env)$/i;
/** A path is at least one `dir/` then a filename with a real extension. Excludes bare words and
 *  single tokens — the noise the keyword matcher let through. */
const PATH_RE = /(?<![\w./@-])((?:\.?[\w.@-]+\/)+[\w.@-]+\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/])/g;
/** Directory heads that are never a repo (mirrors window-files.mjs SCRATCH_HEAD). */
const SCRATCH_HEAD = /^(?:tmp|var|home|users|root|opt|usr|etc|node_modules|dist|build|coverage)$/i;
/**
 * A command LINE is only a "script the skill runs" if its first token is a real runner, or an
 * executable script actually invoked (`./x.sh`, `manage.py`). Without this gate, commandVerbs —
 * which takes the first token of ANY line as a verb — turned a SQL block into `select`/`create`
 * "scripts" and a prose filename into a "script". The allowlist is hand-kept: a new runner is a
 * one-word add, and the failure mode of omitting one is a missing entry, never a false command.
 */
const RUNNER = /^(?:npm|yarn|pnpm|npx|node|python3?|pytest|py\.test|go|podman|docker|docker-compose|psql|pg_dump|pg_restore|bash|sh|make|git|ruff|eslint|vitest|jest|curl|wget|pip3?|systemctl|journalctl|migrate_app|sudo|kubectl|helm|terraform)$/;
function isCommandLine(line) {
  const first = (line.trim().split(/\s+/)[0] || '').replace(/^[`$]+/, '');
  if (RUNNER.test(first)) return true;
  if (/^\.\/[\w./-]+\.(?:sh|py|mjs)$/.test(first)) return true; // ./script.sh invoked
  if (/^[\w-]+\.py$/.test(first)) return true;                    // manage.py-style invocation
  return false;
}

function addAll(map, repo, files) {
  if (!map.has(repo)) map.set(repo, new Set());
  for (const f of files || []) map.get(repo).add(f);
}
function mapToList(map) {
  return [...map.entries()]
    .map(([repo, set]) => ({ repo, files: [...set].sort() }))
    .sort((a, b) => a.repo.localeCompare(b.repo));
}

/** Concrete paths named in the body, deduped, scratch and URLs removed. */
export function pathsInText(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(PATH_RE)) {
    const p = m[1];
    if (!FILE_EXT.test(p)) continue;
    if (p.includes('://')) continue;
    const head = p.split('/')[0].toLowerCase();
    if (SCRATCH_HEAD.test(head)) continue;
    out.add(p);
  }
  return [...out];
}

/** The fenced code blocks of a markdown doc, joined — where a skill's commands actually live. */
function codeBlocks(md) {
  const blocks = [];
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(md))) blocks.push(m[1]);
  return blocks;
}

/** Scripts/commands the skill runs, ranked by how often they appear. Uses the shell-aware verb
 *  extractor so a heredoc body is never mistaken for the commands around it. */
export function scriptsInText(md) {
  const counts = new Map();
  const consider = (line) => {
    if (!isCommandLine(line)) return;
    for (const verb of commandVerbs(line)) {
      if (verb) counts.set(verb, (counts.get(verb) || 0) + 1);
    }
  };
  for (const block of codeBlocks(md)) {
    for (const seg of splitTopLevel(block)) consider(seg);
    for (const line of block.split('\n')) if (line.trim()) consider(line.trim());
  }
  // Inline `code` spans in prose — a skill often names a command inline ("run `migrate_app`").
  for (const m of String(md).matchAll(/`([^`\n]{2,120})`/g)) consider(m[1]);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([verb]) => verb);
}

/**
 * The repos a skill touches — nothing finer. An earlier version listed every file and command; that
 * was more than a reader wants on an overview, and it buried the one useful fact (which repos) under
 * a wall of paths. This returns the repos, resolved from real evidence.
 *
 * A repo is attributed two ways, both concrete:
 *   - a test's `requiredFiles`/`forbiddenFiles` key names the repo outright (authoritative);
 *   - a path in the body is RESOLVED ON DISK against the configured checkouts — so `docker/stack/…`
 *     and `scripts/…` land in dev-tools (where those script files actually live) and
 *     `billing/…` in web-app, without a per-path guess. This is why repo access needed the
 *     checkouts: the same resolution that lets authoring READ a repo tells us which repo a path is.
 *
 * `repoRoots` (name -> absolute path) is injected so this stays testable without the real layout;
 * it defaults to the live resolution. An empty set falls back to path-head attribution, so the
 * function still answers on a machine with no checkouts, just more coarsely.
 */
export function skillTouch({ content = '', specs = [], repoRoots = null } = {}) {
  const roots = repoRoots ?? Object.fromEntries(resolveConfiguredRepos().available.map((r) => [r.name, r.path]));
  const repos = new Set();
  let fromTests = false;
  let fromBody = false;

  // Tests name the repo directly — the strongest statement of what a run changes.
  for (const sp of specs) {
    for (const key of Object.keys(sp?.expect?.requiredFiles ?? {})) { repos.add(canonicalRepoName(key)); fromTests = true; }
    for (const key of Object.keys(sp?.expect?.forbiddenFiles ?? {})) repos.add(canonicalRepoName(key));
  }

  // Body paths: which checkout does this path actually exist under?
  const resolveOnDisk = (path) => {
    for (const [name, root] of Object.entries(roots)) {
      const abs = join(root, path);
      try { if (existsSync(abs) && statSync(abs)) return name; } catch { /* unreadable -> not here */ }
    }
    return null;
  };
  for (const p of pathsInText(content)) {
    const onDisk = resolveOnDisk(p);
    // The resolver's own name is the display name (e.g. `dev-tools`, not the registry short key);
    // don't re-canonicalise it through the taxonomy, which would rename it back to `devtools`.
    if (onDisk) { repos.add(onDisk); fromBody = true; continue; }
    // No checkout has it (a path that moved, or no checkouts configured): fall back to the head, but
    // only when the head is itself a known repo name — never a bare `docker`/`billing` guess.
    const head = p.split('/')[0];
    if (isKnownRepo(head)) { repos.add(canonicalRepoName(head)); fromBody = true; }
  }

  return {
    repos: [...repos].sort(),
    sources: { tests: fromTests, body: fromBody },
  };
}
