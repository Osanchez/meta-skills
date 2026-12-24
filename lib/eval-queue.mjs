/**
 * eval-queue.mjs — the persistent, sequential queue EVERY Tier-3 run goes through.
 *
 * It used to be an alternative to running now: a skill's Tests tab offered "Lift test",
 * "Regression suite" and, beside them, "Or queue it" with its own trial-count field. Nobody ever
 * wants to run something later — what they want is for the second run not to trample the first,
 * and one place that says what is in flight. So there is no "later" any more. Pressing run submits
 * an entry, the loop starts if it is not already going, and the queue is the live view of the work
 * rather than a parallel way to request it.
 *
 * Two consequences the code has to honour, both of them tested:
 *   - Entries carry a `kind`. It was hardcoded `lift` while queueing was opt-in and lift-only;
 *     a regression run submitted from the tab has to be able to land here too.
 *   - Adding while the loop is DRAINING has to work, so the loop reloads between entries instead
 *     of iterating a snapshot it captured at start (see startQueue).
 *
 * The library's own numbers are why this exists: 32 of 36 skills have never been measured, and at
 * ~$13–18 per skill nobody will click "Run" 36 times and babysit each one. The old blocker on
 * unattended runs — isolation emptied ~/.claude/skills for the duration — died when per-run
 * CLAUDE_CONFIG_DIR isolation landed (bench/lib/eval-harness.mjs). What remains is COST, so the
 * queue is built around the cost gate rather than around convenience:
 *
 *   - NOTHING starts it automatically. Not the scheduler, not a daemon restart. Starting requires
 *     an explicit confirmation, with what the run will DO shown. A restart that finds the queue
 *     mid-run marks it `paused` and waits for a human.
 *   - Spend accounting is ACTUALS from the eval log (state/skill-evals.jsonl) or nothing. A run
 *     whose cost did not parse, or that ran on a harness billing credits, is recorded `unpriced`
 *     rather than back-filled with a guess.
 *
 * THERE IS NO BUDGET CAP, AND ITS ABSENCE IS A DELIBERATE POSITION. The queue used to demand a
 * dollar figure before it would start and halt as `budget-exhausted` when measured spend reached
 * it. Both halves were weak. The figure was asked for at the one moment the reader had no basis to
 * pick it — before a run whose price the system had never shown them — and the stop had two blind
 * spots that no amount of wording fixed: it fired only AFTER measured spend passed the cap, so it
 * always overshot by up to a run (a run's cost is not knowable until it has happened), and on a
 * harness reporting no dollars it could not fire at all, so the protection it advertised did not
 * exist for kiro-cli.
 *
 * What replaced it is information rather than a gate: `run-cost.mjs` reports what THIS skill's own
 * trials have actually cost, so the confirm dialog states a measured per-run figure and a
 * projection before anything is spent. The stop is human and explicit — the Dashboard halts the
 * line after the current entry — which is what the cap effectively was anyway, minus the arithmetic
 * that pretended otherwise.
 *
 * Execution is strictly sequential (one child CLI at a time, via tier3-runner) because parallel
 * Tier-3 runs would contend on worktrees and make the eval log's session boundaries ambiguous.
 */

import { evaluationHarness, getConfig } from './config.mjs';
import { assertWithinBudget } from './usage.mjs';
import { randomBytes } from 'node:crypto';
import { readJson, writeJsonAtomic } from './store.mjs';
import { EVAL_QUEUE_PATH } from './paths.mjs';
import { recordAudit } from './audit.mjs';
import { newTier3RunId } from './tier3-runner.mjs';
import { describeRunner } from './providers/registry.mjs';
import { BLOCKED_MESSAGES, resolveRunner } from './providers/runner.mjs';

/**
 * How many agent invocations one entry will make: `runs` trials in each of two conditions
 * (skill / noskill).
 *
 * This replaced `estimateUsd`, and the difference is the point. A count of invocations is a FACT
 * about what the queue will do; a dollar figure was a prediction about a model whose identity and
 * price this code does not know. The queue plans in the unit it can be right about.
 */
export function invocationsFor(runs) {
  return Math.max(1, Number(runs) || 1) * 2;
}

/**
 * Runners that bill in dollars: every registry provider and the legacy claude-code (the registry says
 * `billing: 'usd'`). Everything else (Kiro's credits, an unknown or null id) runs unpriced: its runs
 * really happen, but no dollar figure is ever attached to them, and `pendingWork` says so rather
 * than letting a $0 read as free.
 */
const isPriced = (harness) => describeRunner(harness).billing === 'usd';

/**
 * What is queued, and how much of it will report a price.
 *
 * This is what `capCoverage` became when the cap went. The cap-shaped question — "can a dollar
 * limit see these runs" — stopped having an answer worth returning; the useful half of it did not.
 * A reader looking at measured cost figures still has to know that some queued runs will never
 * produce one, or an unpriced run reads as a cheap run.
 */
export function pendingWork(q = loadQueue()) {
  const pending = q.entries.filter((e) => e.status === 'queued');
  const priced = pending.filter((e) => isPriced(e.harness));
  const unpriced = pending.filter((e) => !isPriced(e.harness));
  return {
    pending: pending.length,
    invocations: pending.reduce((a, e) => a + (e.invocations ?? invocationsFor(e.runs)), 0),
    pricedRuns: priced.length,
    unpricedRuns: unpriced.length,
    unpricedHarnesses: [...new Set(unpriced.map((e) => e.harness ?? 'unknown'))],
    unpricedLabels: [...new Set(unpriced.map((e) => describeRunner(e.harness).label))],
    // Whether any queued run will produce a dollar figure at all. False means every cost surface
    // for this batch will read `unpriced`, which is a fact about the harness, not about the price.
    anyPriced: priced.length > 0,
  };
}

const EMPTY_QUEUE = Object.freeze({
  // idle | running | paused | blocked | cancelled | done. While `blocked`, the queue also carries
  // `blocked: { code, message }`: why the entries left are waiting. Starting it again clears that.
  status: 'idle',
  startedAt: null,
  endedAt: null,
  entries: [],
});

// One in-process loop at most. The flag distinguishes "the daemon that is running the loop" from
// "a fresh daemon that merely found `running` on disk" — only the latter must reconcile to paused.
let loopActive = false;
let cancelRequested = false;

export function queueLoopActive() {
  return loopActive;
}

function save(q) {
  writeJsonAtomic(EVAL_QUEUE_PATH, q);
  return q;
}

/**
 * Load the queue, reconciling state a dead process left behind. An entry stuck `running` with no
 * live loop was interrupted mid-run: its result (if the child finished) is in the eval log, but
 * this process cannot know — so it is marked `interrupted`, never `done`, and the queue pauses
 * until a human resumes it. Absence of a result must never read as success.
 */
export function loadQueue() {
  const q = readJson(EVAL_QUEUE_PATH) ?? structuredClone(EMPTY_QUEUE);
  if (!loopActive) {
    let dirty = false;
    for (const e of q.entries) {
      if (e.status === 'running') {
        e.status = 'interrupted';
        e.error = 'the hub restarted during the run. Check the eval log for a partial result, and queue it again to rerun';
        e.endedAt = new Date().toISOString();
        dirty = true;
      }
    }
    if (q.status === 'running') {
      q.status = 'paused';
      dirty = true;
    }
    if (dirty) save(q);
  }
  return q;
}

/** The Tier-3 experiments an entry can be. Mirrors TIER3_SCRIPTS in tier3-runner.mjs. */
export const QUEUE_KINDS = ['lift', 'regression', 'contract', 'routing'];

/**
 * Append entries. Enqueueing spends nothing and starts nothing — the cost gate lives at
 * startQueue(), mirroring the single-run route's GET-then-POST confirm shape. Duplicate IN-FLIGHT
 * entries for the same skill AND kind are refused, where in-flight means queued OR running: two
 * live runs of one skill's lift test would just pay twice for the same answer. Lift and regression
 * are different experiments and neither substitutes for the other, so they are never collapsed
 * into one entry. A FINISHED entry is no bar — re-running a skill you have already measured is a
 * legitimate thing to want, and K>=3 consistency depends on it.
 *
 * Adding while the queue is RUNNING is allowed, and has to be: the run button on a skill's Tests
 * tab is now the only way in, so a second skill submitted while the first is draining must join
 * the line rather than be refused. The loop reloads the queue between entries, so an entry added
 * here is picked up by a loop already in flight.
 */
export function addEntries({ skills, runs = 1, harness = null, kind = 'lift', invocations = null, extraArgs = [], trigger = 'manual', skillsDir = null, candidateId = null }) {
  if (!QUEUE_KINDS.includes(kind)) throw new Error(`unknown tier3 kind: ${kind}`);
  // Recorded per entry AT ENQUEUE time, from the one configured place. A queue drained tomorrow
  // must run on the harness chosen when it was built, not whatever Settings says by then —
  // silently switching mid-queue would pool two harnesses' numbers into one measurement.
  harness = harness ?? evaluationHarness() ?? null;
  if (!Array.isArray(skills) || skills.length === 0) throw new Error('skills[] is required');
  const k = Math.max(1, Math.min(10, Number(runs) || 1));
  const q = loadQueue();

  // Keyed on skill AND kind — a queued lift run is not a reason to refuse a regression run.
  //
  // RUNNING counts as in-flight, not just QUEUED. It used to filter on `queued` alone, so the one
  // moment a duplicate was easiest to create — the minutes an entry spends RUNNING, which is
  // exactly when someone re-clicks because nothing looks like it is happening — was the one moment
  // nothing blocked it. The result would have been two live agent runs of the same experiment on
  // the same skill, paid for twice, whose sessions the eval log then has to be untangled from.
  const inFlight = new Set(q.entries
    .filter((e) => e.status === 'queued' || e.status === 'running')
    // Keyed on harness too: a Claude run and a Kiro run of one experiment are two measurements.
    .map((e) => `${e.skill}::${e.kind}::${e.harness ?? ''}::${e.candidateId ?? ''}`));
  const added = [];
  for (const skill of skills) {
    if (inFlight.has(`${skill}::${kind}::${harness ?? ''}::${candidateId ?? ''}`)) continue;
    const entry = {
      id: `q-${randomBytes(4).toString('hex')}`,
      skill,
      kind,
      runs: k,
      harness,
      status: 'queued',
      // No price is recorded at enqueue time — there is nothing true to record. What the entry
      // WILL do is known exactly, so that is what it carries.
      // The caller's exact count when it has one (a contract run's trials depend on its cases).
      invocations: invocations ?? invocationsFor(k),
      // Extra CLI arguments for the runner (a routing run limited to some skills: --skills a,b).
      extraArgs: Array.isArray(extraArgs) ? extraArgs.map(String) : [],
      // 'schedule' when the tier3-watch job queued it — what its monthly cap counts.
      trigger,
      // A staged candidate's run: the skills dir to read (METASKILLS_SKILLS_DIR for the child) and the
      // candidate it belongs to. Both null for a library run, which behaves exactly as before.
      ...(skillsDir ? { skillsDir, candidateId } : {}),
      enqueuedAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      // Filled after the run, from the log: actual dollars when they parsed, null when they did
      // not (or when the harness bills credits). It stays null for an unpriced run rather than
      // being back-filled with a guess, which is what makes it safe to average in run-cost.mjs.
      actualCostUsd: null,
      chargeUsd: null,
      chargeBasis: null,
      evalIds: [],
      runId: null,
      error: null,
    };
    q.entries.push(entry);
    inFlight.add(`${skill}::${kind}::${harness ?? ''}::${candidateId ?? ''}`);
    added.push(entry);
  }
  // A finished queue with new work goes back to idle so it can be started again.
  if (['done', 'cancelled'].includes(q.status) && added.length) q.status = 'idle';
  save(q);
  recordAudit('eval-queue-add', { skills: added.map((e) => e.skill), kind, runs: k, harness });
  return { queue: q, added };
}

export function removeEntry(id) {
  const q = loadQueue();
  const e = q.entries.find((x) => x.id === id);
  if (!e) throw new Error(`no such queue entry: ${id}`);
  if (e.status === 'running') throw new Error('this entry is running. Cancel the queue instead');
  q.entries = q.entries.filter((x) => x.id !== id);
  save(q);
  recordAudit('eval-queue-remove', { id, skill: e.skill, status: e.status });
  return q;
}

/** Request a stop. Takes effect between entries — the in-flight child run is never killed, because
 *  a half-killed agent run would leave a session the log could misread. */
export function cancelQueue() {
  const q = loadQueue();
  if (q.status === 'running') {
    cancelRequested = true;
    recordAudit('eval-queue-cancel-requested', {});
    return q; // status flips when the loop observes the flag
  }
  if (q.entries.some((e) => e.status === 'queued')) {
    q.status = 'cancelled';
    delete q.blocked;
    q.endedAt = new Date().toISOString();
    save(q);
  }
  recordAudit('eval-queue-cancelled', {});
  return q;
}

/** Measured spend so far: finished entries only, at their recorded cost. Reported, never enforced —
 *  nothing in this file stops on it. */
export function spentUsd(q) {
  return q.entries.reduce((a, e) => a + (e.chargeUsd || 0), 0);
}

/**
 * What one finished entry actually cost: ACTUAL logged spend, or nothing.
 *
 * Reads the eval sessions this entry produced (kind + skill match, started at/after the entry did).
 * When nothing priced was logged — or the harness bills credits — the charge is `null` and the
 * basis says `unpriced`. It used to fall back to a flat dollar estimate on the argument that
 * "overcharging the cap is the safe direction"; that argument is sound about SAFETY and wrong about
 * TRUTH, and it put a fabricated dollar figure in a column whose other rows were measurements.
 * With the cap gone the safety argument is gone with it and only the truth one remains: an
 * unpriced run is visibly unpriced, `pendingWork` says how much of a batch will be, and every
 * per-run average is built from these actuals alone.
 */
export async function chargeForEntry(entry, { readSessions } = {}) {
  const read = readSessions ?? (await import('./skill-eval-log.mjs')).readEvalSessions;
  const sessions = read({ skill: entry.skill, limit: 50 })
    .filter((s) => s.kind === entry.kind && s.startedAt && entry.startedAt && s.startedAt >= entry.startedAt);
  const evalIds = sessions.map((s) => s.evalId);
  const actual = sessions.reduce((a, s) => a + (s.costUsd || 0), 0);

  // The runner's own account of what went wrong, carried onto the entry. Without this the queue's
  // error is whatever tier3-runner made of the child's exit code — "exit code 1" — which tells a
  // reader that something failed and nothing about what. The eval log already holds the real
  // sentence ("the agent never launched for 6 of 6 trials — ... was not found on PATH"); this is
  // just the two records being joined instead of the useful one being left where nobody looks.
  const failed = sessions.find((s) => s.status === 'failed' && s.error);
  const sessionError = failed?.error ?? null;

  const runner = describeRunner(entry.harness);
  if (runner.billing === 'credits') {
    return {
      evalIds, sessionError, actualCostUsd: null, chargeUsd: null,
      chargeBasis: `unpriced: ${runner.label} bills in credits, which are never turned into dollars`,
    };
  }
  if (actual > 0) {
    return { evalIds, sessionError, actualCostUsd: actual, chargeUsd: actual, chargeBasis: 'actual (from the eval log)' };
  }
  return {
    evalIds, sessionError, actualCostUsd: null, chargeUsd: null,
    // An entry that reports no cost is the symptom this whole path exists to explain. When the
    // session says why, say why here too rather than leaving "unpriced" to be read as "cheap".
    chargeBasis: sessionError
      ? `no cost recorded, because the run did not measure anything: ${sessionError}`
      : 'unpriced: no cost was found in the eval log for this run',
  };
}

/**
 * Run the queue until it is empty or cancelled, or until the program on this Mac is selected: skill
 * tests need an API, so the entries left stay `queued` and the queue says why.
 *
 * `confirmed: true` is required — this function is the LAST door before spending and it does not
 * trust its callers to have gated. It is now the ONLY door: there is no cap, so nothing downstream
 * of this call will stop the line on its own, and stopping it is `cancelQueue()`, driven by a human
 * from the Dashboard. That is stated here rather than buried, because a reader who remembers the
 * old `budget-exhausted` stop would otherwise assume a backstop that no longer exists.
 *
 * `runFn`/`chargeFn` are injectable so tests exercise the ordering, the mid-drain add and the
 * resume logic without a single real agent call. `onLog`/`onProgress` are passed through to the
 * runner so a route can stream the in-flight run (see tier3-runner.mjs).
 */
export async function startQueue({ confirmed = false, runFn, chargeFn, onEvent, onLog, onProgress, plannedUsd = 0, config } = {}) {
  if (!confirmed) throw new Error('refusing to start unconfirmed: Tier-3 runs spend real money');
  // Monthly cap (budgets.totalMonthlyUsd): throws BudgetExceededError before anything is marked running.
  assertWithinBudget(config ?? getConfig(), { plannedUsd });
  if (loopActive) throw new Error('queue is already running');

  let q = loadQueue();
  if (!q.entries.some((e) => e.status === 'queued')) throw new Error('nothing queued');

  loopActive = true;
  cancelRequested = false;
  q.status = 'running';
  delete q.blocked;
  q.startedAt = q.startedAt ?? new Date().toISOString();
  q.endedAt = null;
  save(q);
  recordAudit('eval-queue-started', { queued: q.entries.filter((e) => e.status === 'queued').length });
  onEvent?.('queue-updated', { status: q.status });

  const run = runFn ?? (await import('./tier3-runner.mjs')).runTier3;
  const charge = chargeFn ?? chargeForEntry;

  try {
    // Resume-safe by construction: only `queued` entries are eligible, so done/failed/skipped
    // entries from an earlier session are never re-run and their recorded costs are not re-counted.
    //
    // The queue is RELOADED each time round rather than iterated as a snapshot. Since the run
    // button on a skill's Tests tab is the only way work gets in, entries arrive while the loop is
    // draining; a snapshot would both miss them and then clobber them on its next save(). Reading
    // from disk each iteration is what makes "submit a second skill while the first is running"
    // land in the same batch instead of vanishing.
    for (;;) {
      const live = loadQueue();
      const entry = live.entries.find((e) => e.status === 'queued');
      if (!entry) break;
      q = live;

      if (cancelRequested) {
        q.status = 'cancelled';
        q.endedAt = new Date().toISOString();
        save(q);
        recordAudit('eval-queue-cancelled', { at: entry.skill });
        onEvent?.('queue-updated', { status: q.status });
        return q;
      }

      // Read fresh for each entry: the box can be checked while an earlier one runs.
      const runner = resolveRunner('agent', config ?? getConfig());
      if (runner.kind === 'blocked') {
        q.status = 'blocked';
        q.blocked = { code: runner.reason, message: BLOCKED_MESSAGES[runner.reason] };
        save(q);
        recordAudit('eval-queue-blocked', { at: entry.skill, code: runner.reason });
        onEvent?.('queue-updated', { status: q.status, blocked: q.blocked });
        return q;
      }

      entry.status = 'running';
      entry.startedAt = new Date().toISOString();
      // The run id is minted HERE, before the run, and saved on the entry — not read back from the
      // runner's record afterwards. An entry only got its `runId` when it finished, so for the
      // whole of a run the one link from "this queue entry" to "that run's record and log" was
      // null, and the card that submitted it could show nothing but the word `running`.
      entry.runId = newTier3RunId(entry.kind, entry.skill);
      save(q);
      onEvent?.('queue-updated', { status: q.status, running: entry.skill, runId: entry.runId });

      // Everything decided about the entry is accumulated here rather than written straight onto
      // the in-memory object. A run takes minutes, and an add during those minutes writes a NEWER
      // queue to disk; saving the object this iteration loaded would drop that entry on the floor.
      // The result is merged onto a re-read queue below.
      const result = { endedAt: null };
      try {
        const record = await run({
          kind: entry.kind, skill: entry.skill, runs: entry.runs, harness: entry.harness ?? undefined,
          runId: entry.runId, onLog, onProgress, extraArgs: entry.extraArgs ?? [],
          ...(entry.skillsDir ? { skillsDir: entry.skillsDir } : {}),
        });
        result.runId = record?.runId ?? entry.runId ?? null;
        if (record?.skipped) {
          result.status = 'skipped';
          result.error = record.reason ?? 'skipped';
        } else {
          result.status = record?.status === 'success' ? 'done' : 'failed';
          if (record?.status !== 'success') result.error = record?.error ?? 'run failed';
        }
      } catch (err) {
        result.status = 'failed';
        result.error = err.message;
      }
      result.endedAt = new Date().toISOString();

      // A skipped entry made no run, so charging it would inflate spend with money never spent.
      if (result.status !== 'skipped') {
        try {
          const settled = await charge({ ...entry, ...result });
          Object.assign(result, settled);
          // Prefer the runner's own sentence over "exit code 1". The exit code is how this process
          // FOUND OUT there was a failure; it is not what the failure was.
          if (settled.sessionError) result.error = settled.sessionError;
        } catch (err) {
          // A failed lookup is UNKNOWN cost, not zero cost and not a guessed cost. The entry rides
          // as unpriced and says why; inventing a number here is exactly what this change removed.
          result.chargeUsd = null;
          result.chargeBasis = `unpriced — cost lookup failed (${err.message})`;
        }
      }

      q = loadQueue();
      Object.assign(q.entries.find((e) => e.id === entry.id) ?? entry, result);
      save(q);
      recordAudit('eval-queue-entry-finished', {
        skill: entry.skill, kind: entry.kind, status: result.status,
        costUsd: result.chargeUsd ?? null, basis: result.chargeBasis ?? null,
      });
      onEvent?.('queue-updated', { status: q.status, finished: entry.skill, entryStatus: result.status });
    }

    q = loadQueue();
    q.status = 'done';
    q.endedAt = new Date().toISOString();
    save(q);
    recordAudit('eval-queue-done', { spentUsd: spentUsd(q) });
    onEvent?.('queue-updated', { status: q.status });
    return q;
  } finally {
    loopActive = false;
    cancelRequested = false;
  }
}
