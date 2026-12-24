/**
 * setup-isolated-state.mjs — preloaded via `node --test --import` so it runs in EVERY test child
 * process before any test module is imported.
 *
 * Why it has to be a preload: paths.mjs resolves STATE_DIR once, at import time. Setting the env var
 * inside a test file would be too late — the module graph is already evaluated by then.
 *
 * What this buys: the suite stops writing to the developer's real state. Before it, a run appended
 * fixture rows to llm-usage.jsonl that the Settings usage meter counted as real spend, left
 * candidates visible in the review queue, and grew state/staging without bound (1,522 orphaned
 * directories, 6.1 MB). Tests that wanted to assert against real defaults had to back up and restore
 * the developer's own schedules.json, config.json and .env.
 *
 * Each child gets its OWN directory, so parallel test files cannot collide — which is what made the
 * scheduler/session pair flaky (one file deleting spools another was mid-sweep over).
 */

import { mkdtempSync, rmSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'metaskills-test-state-'));

process.env.METASKILLS_STATE_DIR = root;
// .env lives beside the code, not under state/, so it needs its own override.
process.env.METASKILLS_ENV_FILE = join(root, '.env');
// The atlas structure file normally lives IN THE REPO (it is committed and shared); the suite
// gets its own copy so a test exercising the save path cannot dirty the checkout.
process.env.METASKILLS_ATLAS_CONFIG = join(root, 'atlas.config.json');

// Mirror the shape a real state/ has on a fresh clone: present, empty, with the ignore marker.
mkdirSync(root, { recursive: true });
writeFileSync(join(root, '.gitignore'), '*\n!.gitignore\n');

// The skill library gets the same treatment as state: a throwaway git repo built from
// templates/library, never the library the hub is configured to use. Several tests write into
// skill folders (a dirty-file probe, staged revisions, git branches for the approve path), and a
// suite run must not leave those in a real library.
//
// The folder is named `skill-library` so harness self-work detection (which keys on the library's
// folder name) sees a stable name. Origin is a GitHub-shaped URL that is never contacted: every test
// that would push or open a PR injects its own transport.
const library = join(root, 'skill-library');
cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'library'), library, { recursive: true });
const git = (...args) => execFileSync('git', ['-C', library, ...args], { stdio: 'ignore' });
git('init', '-q', '-b', 'main');
// Two commits, so each skill package has files from more than one commit (per-file history tests).
const commit = (msg) => git('-c', 'user.name=Fixture Author', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg);
git('add', '-A');
git('reset', '-q', '--', '.ai-shared/skills/*/SKILL.md');
commit('fixture library');
git('add', '-A');
commit('fixture skill definitions');
git('remote', 'add', 'origin', 'https://github.com/example-org/skill-library.git');
process.env.METASKILLS_LIBRARY_ROOT = library;
process.env.GIT_TERMINAL_PROMPT = '0';

// The home folder too. Skill installs, the scheduler's install-update job, the capture-hook installer
// (~/.claude/settings.json) and MCP registrations all default to the real home folder, and a suite
// run once replaced the developer's ~/.claude/skills with the test library's skills. Every one of
// those resolves through os.homedir(), which reads HOME on POSIX but USERPROFILE on Windows, so both
// are overridden; with HOME alone the suite could write to the developer's real ~/.claude on Windows.
const home = join(root, 'home');
mkdirSync(home, { recursive: true });
process.env.METASKILLS_REAL_HOME = process.env.HOME || process.env.USERPROFILE || '';
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.METASKILLS_INSTALL_HOME = home;
process.env.METASKILLS_WORKSPACE_ROOT = home;
// Commits made by the approve-path tests need an identity, which the real ~/.gitconfig used to supply.
writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Test Author\n\temail = test@example.test\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n');

// No-network guard. No test may ever reach the real Anthropic API: a developer's shell often has a
// real key exported, and a test that forgot to stub the client would spend money. Remove every
// credential the SDK or CLI could pick up, and point the base URL at a closed port (discard
// service, port 9) so any call that slips through fails fast with a connection error.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_PROFILE;
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
process.env.METASKILLS_LOCAL_RUNNER = '0'; // tests cover the API path unless they pass their own config

// Best-effort teardown. A killed process (SIGKILL, a crashed runner) leaves the directory behind in
// the OS temp dir, which is the right place for it to be reaped.
const cleanup = () => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* nothing useful to do here */ }
};
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
