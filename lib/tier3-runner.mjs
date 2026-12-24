/**
 * tier3-runner.mjs — on-demand Tier-3 runs triggered from the web UI.
 *
 * Every other job in this pipeline (capture-ingest, cluster, author, gate, library-eval) is free or
 * cheap enough to schedule unattended. Tier 3 is the one exception: it makes real, billed agent
 * calls (see bench/run-skill-test.mjs and bench/run-skill-regression.mjs; isolation is per-run via
 * CLAUDE_CONFIG_DIR and no longer touches ~/.claude/skills — cost is the remaining gate). It must
 * never be reachable by a single click with no warning —
 * so unlike scheduler.mjs's JOB_HANDLERS, there is no "run now" without a caller-supplied
 * `confirmed: true` (enforced one layer up, in web/routes/tier3.mjs) AND the child CLI process is
 * itself invoked with `--yes`, which only ever happens after that confirmation. Running the CLI
 * script directly, unconfirmed, still gates on its own — this module is not the only door.
 *
 * Shares the runs/log/SSE plumbing scheduler.mjs uses (same paths.mjs helpers, same lock file
 * shape) so the existing /api/runs/:id endpoints and the Runs UI work on a Tier-3 run with zero
 * changes — a run record doesn't care whether the job that produced it was a cron job or a click.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { acquireLock, LockHeldError } from './locks.mjs';
import { appendLine, writeJsonAtomic } from './store.mjs';
import { RUNS_LOG_PATH, runPath, runLogPath, REPO_ROOT, BENCH_DIR } from './paths.mjs';
import { recordAudit } from './audit.mjs';
import { getConfig } from './config.mjs';
import { resolveJob, canonicalProviderId } from './providers/registry.mjs';
import { resolveRunner, RunnerBlockedError } from './providers/runner.mjs';
import { scopeSecrets, keyEnvFor } from '../bench/lib/eval-harness.mjs';
import { parseProgressLine, applyProgress, describeProgress, emptyProgress, noteOutputLine } from './tier3-progress.mjs';

export const TIER3_SCRIPTS = {
  lift: join(BENCH_DIR, 'run-skill-test.mjs'),
  regression: join(BENCH_DIR, 'run-skill-regression.mjs'),
  // Lift with the skill's eval-contract.md as the ruler: its cases' tasks, with vs without the skill.
  contract: join(BENCH_DIR, 'run-contract-lift.mjs'),
  // Library-wide: every skill installed, every contract's trigger prompts — which skill loads?
  routing: join(BENCH_DIR, 'run-routing.mjs'),
};

export function tier3JobName(kind) {
  return `tier3-${kind}`;
}

export function newTier3RunId(kind, skill) {
  return `tier3-${kind}-${skill}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

/**
 * Fire one Tier-3 run as a child process and wait for it to finish. `runs` is trials per condition
 * (2 conditions: noskill/skill), matching what the CLI scripts themselves accept.
 *
 * `scriptPath` is overridable so tests can point this at a stub script instead of the real,
 * multi-minute bench harness — the orchestration (locking, run records, log capture, exit-code
 * handling) is what this module owns and what needs covering, not bench's own agent-running logic.
 *
 * PROGRESS. The child is asked for its step stream (`BENCH_PROGRESS_STREAM=1`, see
 * lib/tier3-progress.mjs) and every `::progress` line it prints is folded into a `progress` object
 * on the run record — written to disk as it changes, so `/api/runs/:id` answers "which trial, which
 * step, since when" for a run that is still going, and handed to `onProgress` for SSE. The marker
 * itself is NOT written to the run log; a one-line narration of it is, so the log stays readable.
 * Before this the record said `running` for twenty minutes and nothing else, and a human watching
 * the first agent call of a lift run reported it as failed.
 */
/**
 * The child's environment. BENCH_MODEL (what the bench runners read) comes from `evaluation.agentModel`
 * unless the caller's environment already sets it: an explicit BENCH_MODEL always wins. BENCH_PROVIDER
 * is the agent job's provider, unless the caller's environment already names one.
 *
 * SECRETS (F7). The child gets the API key of the agent job's provider and no other secret: every other
 * *_API_KEY / *_TOKEN / *_SECRET / *_PASSWORD variable is dropped. The one addition is the key of the
 * judge job's provider, because a contract run grades some answers with a model of another family and
 * would otherwise fail at that call; it is the same key when both jobs use one provider. The agent
 * loop process narrows this again (only the agent provider's key), and tool processes get none.
 */
export function tier3ChildEnv(config, baseEnv = process.env, { skillsDir } = {}) {
  const agent = resolveJob('agent', config ?? {});
  const provider = canonicalProviderId(baseEnv.BENCH_PROVIDER || agent.provider);
  const judge = resolveJob('judge', config ?? {});
  const env = { ...scopeSecrets(baseEnv, [keyEnvFor(provider), keyEnvFor(judge.provider)]), BENCH_PROGRESS_STREAM: '1' };
  const model = config?.evaluation?.agentModel;
  // The configured model belongs to the configured provider; a different provider picks its own.
  if (!env.BENCH_MODEL && provider === agent.provider && typeof model === 'string' && model.trim()) env.BENCH_MODEL = model.trim();
  if (!env.BENCH_PROVIDER) env.BENCH_PROVIDER = provider;
  // Where the child reads skills from. Only an explicit, absolute override is passed on: whatever the
  // server itself inherited is dropped, so a stray METASKILLS_SKILLS_DIR cannot redirect a library run.
  delete env.METASKILLS_SKILLS_DIR;
  if (skillsDir !== undefined && skillsDir !== null) {
    if (typeof skillsDir !== 'string' || !isAbsolute(skillsDir)) throw new Error(`skillsDir must be an absolute path, got "${skillsDir}"`);
    env.METASKILLS_SKILLS_DIR = skillsDir;
  }
  return env;
}

export async function runTier3({ kind, skill, runs = 1, harness, runId, onLog, onProgress, scriptPath, extraArgs = [], skillsDir } = {}) {
  const script = scriptPath ?? TIER3_SCRIPTS[kind];
  if (!script) throw new Error(`unknown tier3 kind: ${kind}`);
  if (!skill) throw new Error('skill is required');
  // Skill tests need API tool calls. Refused before a lock, a run record or a child process exists.
  const runner = resolveRunner('agent', getConfig());
  if (runner.kind === 'blocked') throw new RunnerBlockedError(runner.reason);

  const job = tier3JobName(kind);
  const lockName = `${job}-${skill}`;
  let lock;
  try {
    lock = acquireLock(lockName);
  } catch (err) {
    if (err instanceof LockHeldError) {
      recordAudit('tier3-run-skipped-locked', { kind, skill });
      return { skipped: true, reason: 'locked', runId: runId ?? null };
    }
    throw err;
  }

  const id = runId ?? newTier3RunId(kind, skill);
  const startedAt = new Date().toISOString();
  const base = { runId: id, job, skill, kind, status: 'running', trigger: 'manual', startedAt };
  let progress = emptyProgress();
  const persist = () => writeJsonAtomic(runPath(id), { ...base, progress });
  persist();

  const log = (line) => {
    appendLine(runLogPath(id), line);
    onLog?.(id, line);
  };
  log(`[${startedAt}] starting Tier-3 ${kind} for "${skill}" (${runs} run(s) per condition${harness ? `, harness ${harness}` : ''}, --yes)`);

  // One captured line: a step marker becomes state plus a narrated log line; anything else is
  // logged as-is and remembered as the run's latest word about itself.
  const feedLine = (line) => {
    const ev = parseProgressLine(line);
    if (ev) {
      progress = applyProgress(progress, ev);
      const said = describeProgress(ev);
      if (said) log(`[${ev.ts ?? new Date().toISOString()}] ${said}`);
    } else {
      log(line);
      progress = noteOutputLine(progress, line);
    }
    persist();
    onProgress?.(id, progress);
  };

  // --harness is only passed when explicitly chosen, so the bench CLI keeps owning the default and
  // the two cannot drift into disagreeing about what "no harness given" means.
  const args = [script, skill, '--runs', String(runs), '--yes',
    ...(harness ? ['--harness', harness] : []), ...extraArgs];

  let exitInfo;
  try {
    exitInfo = await new Promise((resolvePromise) => {
      const child = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        // A --harness (provider) choice also decides which key the child is given.
        env: tier3ChildEnv(getConfig(), harness ? { ...process.env, BENCH_PROVIDER: harness } : process.env, { skillsDir }),
      });
      let buf = '';
      const feed = (chunk) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) feedLine(l);
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', feed);
      child.stderr.on('data', feed);
      child.on('error', (err) => resolvePromise({ code: null, error: err.message }));
      child.on('close', (code) => {
        if (buf) feedLine(buf);
        resolvePromise({ code });
      });
    });
  } finally {
    lock.release();
  }

  const endedAt = new Date().toISOString();
  const record = exitInfo.code === 0
    ? { ...base, status: 'success', endedAt }
    : { ...base, status: 'failed', endedAt, error: exitInfo.error || `exit code ${exitInfo.code}` };

  // The final step state rides on the record (on disk and as returned), not in runs.jsonl: the
  // record is what "last status" reads back, and the append-only log is one line per run and
  // stays that way.
  const full = { ...record, progress };
  writeJsonAtomic(runPath(id), full);
  appendLine(RUNS_LOG_PATH, record);
  recordAudit('tier3-run', { kind, skill, runId: id, status: record.status, runs });
  return full;
}
