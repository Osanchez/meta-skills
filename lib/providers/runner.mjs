/**
 * runner.mjs — who runs a model job: an API provider, or the program on the owner's Mac.
 *
 * One checkbox decides (`localRunner.enabled`), for the whole hub, and neither side ever stands in for
 * the other: a program that is not ready fails the job with its reason, it does not fall back to a paid
 * API call. `resolveJob` (registry.mjs) keeps answering only for the API side, because config loading
 * writes its answer into `models.<job>`.
 */

import { resolveJob, adapterFor, localJobSettings, localRunnerFor, LOCAL_JOBS, DEFAULT_LOCAL_HARNESS } from './registry.mjs';

/** Why a runner is `blocked`: reason code -> what the user reads. */
export const BLOCKED_MESSAGES = {
  local_executable: 'Skill tests need an API key. Uncheck "Use the program on this Mac" in Settings and add a key.',
  unknown_harness: 'localRunner.harness must be claude or codex. Pick the program in Settings.',
  invalid_setting: 'Model jobs are stopped: localRunner.enabled must be true or false, and METASKILLS_LOCAL_RUNNER, when set, must be 0, 1, true or false. Nothing runs until that is fixed, so no job uses the paid API by mistake.',
  unknown_job: 'The program on this Mac does not run this kind of job.',
};

/** Thrown when a job cannot run while the program on this Mac is selected. `code` is the reason. */
export class RunnerBlockedError extends Error {
  constructor(reason) {
    super(BLOCKED_MESSAGES[reason] ?? reason);
    this.name = 'RunnerBlockedError';
    this.code = reason;
  }
}

/**
 * {kind: 'api'|'local'|'blocked', provider, model, effort, harness?, reason?}. Only `enabled === true`
 * selects the program; missing or false is the API, and any other value blocks every job. Never throws.
 */
export function resolveRunner(job, config = {}) {
  const setting = config?.localRunner ?? {};
  // Not a block of settings at all is a mistake too, even a bare true.
  const enabled = typeof setting === 'object' && !Array.isArray(setting) ? setting.enabled : null;
  if (enabled === undefined || enabled === false) return { kind: 'api', ...resolveJob(job, config) };
  if (enabled !== true) return { kind: 'blocked', provider: null, model: null, effort: null, harness: null, reason: 'invalid_setting' };
  const harness = config.localRunner.harness ?? DEFAULT_LOCAL_HARNESS;
  const runner = localRunnerFor(harness);
  const blocked = (reason) => ({ kind: 'blocked', provider: runner?.id ?? null, model: null, effort: null, harness, reason });
  if (!runner) return blocked('unknown_harness');
  if (job === 'agent') return blocked('local_executable');
  if (!LOCAL_JOBS.includes(job)) return blocked('unknown_job');
  return { kind: 'local', provider: runner.id, ...localJobSettings(harness, job, config), harness };
}

/** The single-shot chat function for a job. Loads only the module that will run it. */
export async function chatForJob(job, config = {}) {
  const runner = resolveRunner(job, config);
  if (runner.kind === 'blocked') throw new RunnerBlockedError(runner.reason);
  if (runner.kind === 'local') return (await import('./local-cli.mjs')).chat;
  return (await adapterFor(runner.provider)).chat;
}
