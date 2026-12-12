/**
 * paths.mjs — every path the meta-skills subsystem touches, derived once.
 * The two roots (APP_ROOT, LIBRARY_ROOT) come from roots.mjs.
 */

import { existsSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import {
  APP_ROOT, STATE_DIR as RESOLVED_STATE_DIR, REPO_ROOT, LIBRARY_ROOT, AI_SHARED_DIR,
  BENCH_DIR, TOOLING_DIR, INTEGRATIONS_DIR, BENCH_RESULTS_DIR,
} from './roots.mjs';

export { APP_ROOT, REPO_ROOT, LIBRARY_ROOT, AI_SHARED_DIR, BENCH_DIR, TOOLING_DIR, INTEGRATIONS_DIR, BENCH_RESULTS_DIR };

/** The hub's own code root (config.default.json, assets/, hooks/, web/). */
export const METASKILLS_ROOT = APP_ROOT;

// The interpreter for the integrations/ clients (github_tool.py, jira_tool.py). The venv that
// `npm run setup` creates; METASKILLS_PYTHON overrides it — the container sets it to the image's
// own python3, and a host without the venv falls back to python3 on PATH.
export const INTEGRATIONS_PYTHON = process.env.METASKILLS_PYTHON
  || (existsSync(join(APP_ROOT, '.venv', 'bin', 'python')) ? join(APP_ROOT, '.venv', 'bin', 'python') : 'python3');

/**
 * Every mutable path below derives from STATE_DIR, so overriding this one variable relocates the
 * whole writable surface — sessions, candidates, staging, schedules, config override, locks, runs,
 * and all four logs.
 *
 * `METASKILLS_STATE_DIR` exists for the test suite. Without it the tests wrote into the developer's
 * real state: a suite run appended fixture rows to llm-usage.jsonl (which the Settings usage meter
 * then counted as genuine spend), left candidates that showed up in the review queue, and
 * accumulated 1,522 orphaned staging directories. Tests that needed to assert against real defaults
 * were reduced to backing up and restoring the developer's own files.
 *
 * It must be set BEFORE this module is first imported — paths are resolved once, at import time.
 * tests/setup-isolated-state.mjs does that via node --test --import.
 */
// A test process that never got the isolated-state preload must fail HERE, not write to the real
// store. This has happened — a bare `node --test tests/<file>` (without npm run ms:selftest's
// --import) created fixture candidates (`ms-test-audit-*`, `detected`, `hand-picked`) that sat in
// the developer's real review queue looking like pipeline output, plus orphaned staging dirs.
// NODE_TEST_CONTEXT is set by the node:test runner in every spawned test child, so it is exactly
// the signal "this is a test that skipped the preload".
if (process.env.NODE_TEST_CONTEXT && !process.env.METASKILLS_STATE_DIR) {
  throw new Error(
    'refusing to touch the real state dir from a test: run via `npm run ms:selftest`, or '
    + '`node --test --import ./tests/setup-isolated-state.mjs <file>` '
    + 'for a single file',
  );
}

export const STATE_DIR = RESOLVED_STATE_DIR;

/**
 * Where skills are read from. `METASKILLS_SKILLS_DIR` (an absolute path) overrides the library's
 * `.ai-shared/skills`. It exists so a Tier-3 run can measure a STAGED candidate before approval:
 * the web server sets it, for that one child process only, to `<state>/staging/<candidateId>`, and
 * every runner then reads and installs `<dir>/<skill>` from there. Results still go under the skill
 * name. A relative value is refused rather than resolved against some cwd.
 */
export function resolveSkillsDir(env = process.env, base = AI_SHARED_DIR) {
  const o = env.METASKILLS_SKILLS_DIR;
  if (o === undefined || o === '') return join(base, 'skills');
  if (!isAbsolute(o)) throw new Error(`METASKILLS_SKILLS_DIR must be an absolute path, got "${o}"`);
  return resolve(o);
}

export const SKILLS_DIR = resolveSkillsDir();
/**
 * Regression PROBES — standalone control tasks that belong to no skill.
 *
 * They live outside `skills/` because they are not a skill's property. A probe is ordinary work any
 * competent agent does unaided; it asserts nothing about any skill and exists only to be run as a
 * foreign case, to catch a skill damaging work it was never written for. Filing one under some
 * skill's `tests/` made its parent arbitrary and had a real cost: `foreignTests` excludes a skill's
 * own directory, so the single probe in the corpus was invisible to the one skill that happened to
 * host it — a blind spot created purely by where the file sat.
 *
 * Keeping the pool flat and shared also decouples regression cost from library size: every skill is
 * measured against the SAME fixed set, so a sweep is O(skills x probes) rather than O(skills^2).
 */
export const PROBES_DIR = join(AI_SHARED_DIR, 'probes');
export const SENSITIVE_PATHS_YAML = join(AI_SHARED_DIR, 'context', 'sensitive-paths.yaml');
export const CREATING_SKILLS_GUIDE = join(AI_SHARED_DIR, 'guides', 'creating-skills.md');
export const FORBIDDEN_STRINGS_PATH = join(AI_SHARED_DIR, 'context', 'forbidden-strings.yaml');
/** The library's skill catalog by evaluation type. Lives in the library because it describes it. */
export const SKILL_CLASSIFICATION_PATH = join(AI_SHARED_DIR, 'metaskills', 'skill-classification.json');

export const CONFIG_DEFAULT_PATH = join(METASKILLS_ROOT, 'config.default.json');
export const CONFIG_OVERRIDE_PATH = join(STATE_DIR, 'config.json');

export const SESSIONS_DIR = join(STATE_DIR, 'sessions');
export const SESSIONS_FINALIZED_DIR = join(SESSIONS_DIR, 'finalized');
export const DROPPED_LOG_PATH = join(STATE_DIR, 'dropped.jsonl');

export const CLUSTERS_DIR = join(STATE_DIR, 'clusters');
export const CANDIDATES_DIR = join(STATE_DIR, 'candidates');
export const STAGING_DIR = join(STATE_DIR, 'staging');
export const WORKTREES_DIR = join(STATE_DIR, 'worktrees');

export const SCHEDULES_PATH = join(STATE_DIR, 'schedules.json');
export const RUNS_DIR = join(STATE_DIR, 'runs');
export const RUNS_LOG_PATH = join(STATE_DIR, 'runs.jsonl');
export const LLM_USAGE_LOG_PATH = join(STATE_DIR, 'llm-usage.jsonl');
export const MODEL_LIST_CACHE_PATH = join(STATE_DIR, 'model-list.json');
export const AUDIT_LOG_PATH = join(STATE_DIR, 'audit.jsonl');

/** Tier-3 skill-evaluation audit trail: one row per session/trial/end — see lib/skill-eval-log.mjs. */
export const SKILL_EVAL_LOG_PATH = join(STATE_DIR, 'skill-evals.jsonl');
export const EVAL_QUEUE_PATH = join(STATE_DIR, 'eval-queue.json');

/** Hand-labelled motif pairs — the ONLY evidence the motif clusterer's threshold has. Kept in the
 *  state dir (not the repo) because they are one install's judgements about one install's work. */
export const MOTIF_LABELS_PATH = join(STATE_DIR, 'motif-labels.json');

/** The dashboard's widget arrangement. Server-side, not localStorage: the hub is a service one
 *  person reaches from more than one browser, and a per-browser layout would silently diverge. */
export const DASHBOARD_LAYOUT_PATH = join(STATE_DIR, 'dashboard-layout.json');
export const TABLE_LAYOUTS_PATH = join(STATE_DIR, 'table-layouts.json');

export function sessionSpoolPath(sessionId) {
  return join(SESSIONS_DIR, `${sessionId}.ndjson`);
}

export function sessionFinalizedPath(sessionId) {
  return join(SESSIONS_FINALIZED_DIR, `${sessionId}.json`);
}

export function candidatePath(candidateId) {
  return join(CANDIDATES_DIR, `${candidateId}.json`);
}

export function stagingSkillDir(candidateId, skillName) {
  return join(STAGING_DIR, candidateId, skillName);
}

/** Module-private: nothing outside this file addresses the lock directory, only lockPath(). */
const LOCKS_DIR = join(STATE_DIR, 'locks');

export function lockPath(job) {
  return join(LOCKS_DIR, `${job}.lock`);
}

export function runPath(runId) {
  return join(RUNS_DIR, `${runId}.json`);
}

export function runLogPath(runId) {
  return join(RUNS_DIR, `${runId}.log`);
}

/** Where one candidate's repo-exploration transcript (the agent loop's events, JSON lines, redacted) is saved. */
export function exploreTranscriptPath(candidateId) {
  const safe = String(candidateId ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'unknown';
  return join(STATE_DIR, 'explore', `${safe}.jsonl`);
}
