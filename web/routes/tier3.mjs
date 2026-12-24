import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import { tier3JobName } from '../../lib/tier3-runner.mjs';
import {
  addEntries, startQueue, loadQueue, queueLoopActive, pendingWork, spentUsd,
} from '../../lib/eval-queue.mjs';
import { PROBES_DIR, STAGING_DIR, stagingSkillDir } from '../../lib/paths.mjs';
import { skillDir as liveSkillDir, evalDirFor } from '../../lib/skill-locator.mjs';
import { getCandidate } from '../../lib/candidates.mjs';
import { HARNESSES, DEFAULT_HARNESS } from '../../bench/lib/eval-harness.mjs';
import { evaluationHarness, getConfig } from '../../lib/config.mjs';
import { assertWithinBudget, BudgetExceededError } from '../../lib/usage.mjs';
import { projectRunCost } from '../../lib/run-cost.mjs';
import { discoverProbes, discoverContract } from '../../bench/lib/discover.mjs';
import { planContractRun } from '../../bench/run-contract-lift.mjs';
import { librarySkills, routingPrompts, ROUTING_OWNER } from '../../bench/run-routing.mjs';
import { readRoutingResult } from '../../bench/lib/routing-result.mjs';
import { queueEventSinks, refuseWithoutApi } from './eval-queue.mjs';
import { describeRunner, resolveJob } from '../../lib/providers/registry.mjs';
import { plannedCost } from '../../bench/lib/confirm-cost.mjs';

/** How a runner bills, from the registry: credits (legacy Kiro) or tokens and dollars. */
const billedIn = (harness) => (describeRunner(harness).billing === 'credits' ? 'credits' : 'tokens and dollars');

const KINDS = new Set(['lift', 'regression', 'contract']);
/** What a staged candidate can be measured with, by URL kind: `test` is the lift run approval reads. */
const CANDIDATE_KINDS = { test: 'lift', contract: 'contract' };

/**
 * The provider a NEW run is stamped with: an explicit body value, else the agent job's provider.
 * `--harness` names a registry provider id. Legacy ids (claude-code, kiro-cli) and the old alias
 * 'api' are readable in results but refused here, so nothing new is ever stamped with one.
 */
function runHarness(body) {
  const harness = body?.harness ?? evaluationHarness() ?? DEFAULT_HARNESS;
  if (!HARNESSES.includes(harness)) {
    const legacy = describeRunner(harness).legacy || harness === 'api';
    throw new HttpError(400, `${legacy ? 'legacy harness' : 'unknown harness'} "${harness}". Expected one of: ${HARNESSES.join(', ')}`);
  }
  return harness;
}

/**
 * Whether the agent job's model has a known price, for the confirm dialog. `unpriced` means no
 * rates and a provider that reports no cost: the spend is unknown, never $0, and the run is refused
 * unless the caller confirms it (body.confirmUnpriced -> the runner's --confirm-unpriced).
 */
function agentPricing() {
  try {
    const config = getConfig();
    const job = resolveJob('agent', config);
    const c = plannedCost({ provider: job.provider, model: job.model, plannedTrials: 1, config });
    return { provider: job.provider, model: job.model, basis: c.basis, unpriced: c.basis === 'unpriced' };
  } catch {
    return null;
  }
}

/** Runner args that carry the user's explicit "the cost is unknown, run anyway". */
const unpricedArgs = (body) => (body?.confirmUnpriced === true ? ['--confirm-unpriced'] : []);

/**
 * Refuse a Tier-3 start that would reach the monthly cap. `plannedUsd` is the same projection the
 * confirm dialog shows (`estimate.cost.projectedUsd`); null (never measured) plans as 0, so an
 * unmeasured run is still refused once spend alone has reached the cap.
 */
function refuseOverBudget(plannedUsd) {
  try {
    assertWithinBudget(getConfig(), { plannedUsd: plannedUsd ?? 0 });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      throw new HttpError(402, err.message, { code: err.code, spentUsd: err.spentUsd, plannedUsd: err.plannedUsd, capUsd: err.capUsd });
    }
    throw err;
  }
}

/**
 * The web-facing half of the Tier-3 cost gate. `bench/run-skill-test.mjs` /
 * `run-skill-regression.mjs` refuse to spend anything without `--yes`; this route refuses to pass
 * `--yes` without an explicit `confirmed: true` from the caller. A GET-then-POST split so the
 * warning is data the UI is forced to render, not a string it could skip past — the first POST
 * (no `confirmed`) returns the warning and does nothing; only a second POST that echoes
 * `confirmed: true` actually spends anything.
 *
 * A confirmed POST no longer spawns `runTier3` directly. It submits an entry to the measurement
 * queue and starts the queue if it is not already draining. Two doors onto the same spending —
 * "run now" here and "queue it" on the tab — meant a run could start while another was already
 * going, with nothing showing both, and it made queueing look like a third kind of measurement.
 * There is one door now: the queue IS the run mechanism, and the Dashboard panel is the live view
 * of what it is doing. A submit either starts the line or joins it; nothing else is asked for,
 * because the cap that used to be asked for here is gone (see lib/eval-queue.mjs).
 *
 * What the unconfirmed POST returns in its place is `estimate.cost` — this skill's own measured
 * cost per trial and that figure carried onto this run's trial count, from run-cost.mjs. The
 * question the cap field was really asking ("what is this about to cost me?") now gets an answer
 * out of the eval log instead of a blank input box.
 */
export function registerTier3Routes(router, { sseHub }) {
  /** Library routing results, per harness — never pooled across harnesses. */
  router.get('/api/routing', async (req, res) => {
    const library = librarySkills();
    sendJson(res, 200, { result: readRoutingResult(), library: library.length, prompts: routingPrompts(library).length });
  });

  /**
   * Library routing run: every skill installed, the trigger prompts of `skills` (all when absent).
   * Same two-step confirm as every other Tier-3 run; it joins the same queue.
   */
  router.post('/api/routing/run', async (req, res) => {
    refuseWithoutApi();
    const body = await readJsonBody(req);
    const runs = Math.max(1, Math.min(10, Number(body?.runs) || 1));
    const harness = runHarness(body);
    const library = librarySkills();
    const skills = Array.isArray(body?.skills) && body.skills.length ? body.skills : library;
    const unknown = skills.filter((s) => !library.includes(s));
    if (unknown.length) throw new HttpError(400, `not in the library: ${unknown.join(', ')}`);
    const prompts = routingPrompts(skills).length;
    const trials = prompts * runs;
    if (!body?.confirmed) {
      sendJson(res, 200, {
        confirmed: false, kind: 'routing', harness, runs, skills: skills.length, prompts, trials,
        warning: `This installs all ${library.length} skills and runs ${prompts} trigger prompt(s) from ${skills.length} skill(s) ${runs} time(s) each. That is `
          + `${trials} live agent invocation(s) via ${harness}, billed in ${billedIn(harness)}. `
          + 'Each prompt runs to the end, and outside systems are replaced by stand-ins.',
        estimate: { cost: projectRunCost({ skill: ROUTING_OWNER, kind: 'routing', trials }), pricing: agentPricing() },
      });
      return;
    }
    const alreadyRunning = queueLoopActive();
    // Joining a running queue starts nothing; the cap is checked when the loop would START.
    if (!alreadyRunning) refuseOverBudget(projectRunCost({ skill: ROUTING_OWNER, kind: 'routing', trials }).projectedUsd);
    const extraArgs = [...(skills.length === library.length ? [] : ['--skills', skills.join(',')]), ...unpricedArgs(body)];
    const { added } = addEntries({ skills: [ROUTING_OWNER], kind: 'routing', runs, harness, invocations: trials, extraArgs });
    if (!alreadyRunning) {
      startQueue({ confirmed: true, ...queueEventSinks(sseHub) }).catch((err) => {
        sseHub?.publish('events', 'queue-updated', { status: 'failed', error: err.message });
      });
    }
    sendJson(res, 202, { kind: 'routing', queued: added.length > 0, duplicate: added.length === 0, startedQueue: !alreadyRunning, trials });
  });

  /**
   * The one Tier-3 run path for a skill, shared by the library route and the staged-candidate route
   * so the confirm step, cost estimate, budget gate, sandbox and queue logic exist once. `skillDir`
   * is where the skill is read; `skillsDir` (null = the library) is passed to the queued run as
   * METASKILLS_SKILLS_DIR so the child measures that copy; `candidateId` marks a staged run.
   */
  const handleSkillRun = async (req, res, { name, kind, skillDir, skillsDir = null, candidateId = null }) => {
    if (!KINDS.has(kind)) throw new HttpError(404, `unknown tier3 kind: ${kind}`);
    if (!skillDir || !existsSync(join(skillDir, 'SKILL.md'))) throw new HttpError(404, `no such skill: ${name}`);
    refuseWithoutApi();

    const body = await readJsonBody(req);
    const runs = Math.max(1, Math.min(10, Number(body?.runs) || 1));
    // The UI sends no harness — Settings is the single place it is chosen, so a per-run selector
    // cannot quietly produce two harnesses' numbers side by side. An explicit body value still
    // wins for API callers; absent that, the configured evaluation harness, then the default.
    const harness = runHarness(body);
    let contractPlan = null;
    if (kind === 'contract') {
      const { contract, errors } = discoverContract(evalDirFor(skillDir));
      if (!contract) throw new HttpError(400, errors.length ? `the contract does not parse: ${errors[0]}` : `${name} has no eval-contract.md`);
      const trials = planContractRun(contract, { runs });
      contractPlan = {
        trials: trials.length,
        cases: contract.cases.length,
        triggerPrompts: contract.trigger.should_fire.length + contract.trigger.must_not_fire.length,
      };
    }

    if (!body?.confirmed) {
      // Structured, so the client can render a real breakdown instead of one warning sentence.
      //
      // NO PRICE IS PREDICTED HERE. This block used to return `estUsdPerTrial: 2.25` and a total
      // derived from it — a mean of a handful of one model's runs, returned for whichever model
      // and harness the reader had configured, and rendered as "Estimated cost ~$X". Trials and
      // conditions are facts about what the run will do and stay; what it will cost is not
      // knowable until it has run, and actuals land in skill-evals.jsonl. The same now goes for
      // DURATION: a `~3.2 min/trial` figure had the identical problem — measured on one model,
      // shown for every model — and a run that is actually running can just say so instead.
      // A regression run's trial count is real, not "potentially dozens": every probe in the
      // SHARED pool, K per condition each. The pool is the same for every skill — probes belong to
      // no skill — so this no longer varies with which skill is being measured, and no longer grows
      // as the library does.
      const foreignProbes = kind === 'regression' ? discoverProbes(PROBES_DIR).specs.length : null;
      const cases = kind === 'lift' ? 1 : kind === 'contract' ? contractPlan.cases : foreignProbes;
      const trials = kind === 'contract' ? contractPlan.trials : runs * 2 * Math.max(cases ?? 0, kind === 'lift' ? 1 : 0);
      const estimate = {
        harness,
        spendUnit: describeRunner(harness).billing === 'credits' ? 'credits' : 'dollars',
        harnessLabel: describeRunner(harness).label,
        runsPerCondition: runs,
        conditions: ['skill (only this skill installed)', 'noskill (no skills installed)'],
        cases,
        trials,
        ...(contractPlan ? { triggerPrompts: contractPlan.triggerPrompts } : {}),
        // The system's own evidential bar: below 3 runs per condition, consistency() reports
        // not-measurable and no result is statistically meaningful — indicative only.
        belowConsistencyBar: runs < 3,
        // What this skill's own trials have MEASURABLY cost, and that figure carried onto this
        // run's trial count. It replaced the budget-cap field: the reader was being asked to name a
        // dollar limit at the one moment they had no basis to pick one, when the eval log could
        // answer the question they were actually asking. `basis`/`trials`/`min`/`max` ride along so
        // no surface can render the mean on its own — see lib/run-cost.mjs.
        cost: projectRunCost({ skill: name, kind, trials }),
        // Lets the dialog explain an unknown price and ask for a separate confirmation.
        pricing: agentPricing(),
      };
      // States what the run does and what it bills in, once. The reader has already chosen to open
      // this dialog and the rows above it carry the counts and the measured cost; repeating "REAL
      // MONEY WILL BE SPENT" on top of that is not extra honesty, it is just harder to press.
      const warning = kind === 'contract'
        ? `This runs each of the ${contractPlan.cases} contract case(s) of "${name}" with and without the skill (${runs} per condition), `
          + `and each of its ${contractPlan.triggerPrompts} trigger prompt(s) ${runs} time(s) with the skill. That is ${trials} live agent run(s) via ${harness}, `
          + `billed in ${billedIn(harness)}. Outside systems are stand-ins: nothing reaches git remotes, GitHub or Jira.`

        : kind === 'lift'
        ? `This makes ${trials} live agent run(s) (${runs} with the skill and ${runs} without) against "${name}" `
          + `via ${harness}, billed in ${billedIn(harness)}.`
        : `This runs "${name}" against ${foreignProbes} test(s) written for other work, to see if it makes them worse. That is `
          + `${trials} live agent run(s) via ${harness}, billed in ${billedIn(harness)}.`;
      // What the confirm dialog needs in order to ask the right question: a cap when this submit
      // would START the loop, and nothing but a "joins the line" note when one is already capped
      // and draining. Asking for a second cap over a running batch would imply two budgets.
      const q = loadQueue();
      const queueState = {
        running: queueLoopActive(),
        status: q.status,
        ahead: q.entries.filter((e) => e.status === 'queued').length,
        spentUsd: spentUsd(q),
        pendingWork: pendingWork(q),
        alreadyQueued: q.entries.some((e) => e.skill === name && e.kind === kind && (e.harness ?? null) === harness
          && (e.candidateId ?? null) === candidateId && (e.status === 'queued' || e.status === 'running')),
      };
      sendJson(res, 200, { confirmed: false, kind, skill: name, ...(candidateId ? { candidateId } : {}), runs, harness, warning, estimate, queue: queueState });
      return;
    }

    const alreadyRunning = queueLoopActive();
    // The exact count of agent runs the entry will make — a regression run is every probe in both
    // arms, not the 2×K a lift run is; the queue and the Dashboard showed 6 for a 30-run entry.
    const exact = contractPlan?.trials ?? (kind === 'regression' ? runs * 2 * discoverProbes(PROBES_DIR).specs.length : null);
    if (!alreadyRunning) {
      const plannedTrials = exact ?? runs * 2 * (kind === 'lift' ? 1 : 0);
      refuseOverBudget(projectRunCost({ skill: name, kind, trials: plannedTrials }).projectedUsd);
    }
    const { queue, added } = addEntries({ skills: [name], kind, runs, harness, invocations: exact, extraArgs: unpricedArgs(body), skillsDir, candidateId });
    const entry = added[0] ?? queue.entries.find((e) => e.skill === name && e.kind === kind && (e.candidateId ?? null) === candidateId && e.status !== 'done');
    const ahead = queue.entries.filter((e) => e.status === 'queued' && e.id !== entry?.id).length;

    // Fire-and-return: the loop runs for minutes-to-hours. Progress lands in the queue file (polled
    // by the UI) and on the shared SSE events channel — the same path the Dashboard already reads.
    if (!alreadyRunning) {
      startQueue({ confirmed: true, ...queueEventSinks(sseHub) }).catch((err) => {
        sseHub?.publish('events', 'queue-updated', { status: 'failed', error: err.message });
      });
    }

    // `queued` is whether THIS submit put work in the queue, not whether work is in the queue. They
    // differ exactly when a duplicate is refused, which is the case a re-click produces, and saying
    // `queued: true` there tells the caller its click did something it did not do.
    sendJson(res, 202, {
      job: tier3JobName(kind), skill: name, kind, harness,
      ...(candidateId ? { candidateId } : {}),
      queued: added.length > 0,
      duplicate: added.length === 0,
      entryId: entry?.id ?? null,
      ahead,
      startedQueue: !alreadyRunning,
      status: 'queued',
    });
  };

  router.post('/api/skills/:name/tier3/:kind/run', async (req, res, { params }) => {
    const { name, kind } = params;
    await handleSkillRun(req, res, { name, kind, skillDir: liveSkillDir(name) });
  });

  /**
   * Run Tier-3 tests on a STAGED candidate, before approval. `test` is the lift run approval reads;
   * `contract` is the eval-contract run. The child reads <state>/staging/<id>/<skill> through
   * METASKILLS_SKILLS_DIR; results are recorded under the skill name as for any run. Only a
   * candidate awaiting review can be measured: anything else is not a thing about to be approved.
   */
  router.post('/api/candidates/:id/tier3/:kind/run', async (req, res, { params }) => {
    const candidate = getCandidate(params.id);
    if (!candidate) throw new HttpError(404, `no such candidate: ${params.id}`);
    if (candidate.status !== 'awaiting_review') {
      throw new HttpError(409, `cannot run tests on a candidate in status "${candidate.status}"`);
    }
    const kind = CANDIDATE_KINDS[params.kind];
    if (!kind) throw new HttpError(404, `unknown candidate test kind: ${params.kind}`);
    const skillsDir = join(STAGING_DIR, candidate.id);
    await handleSkillRun(req, res, {
      name: candidate.skillName, kind, skillDir: stagingSkillDir(candidate.id, candidate.skillName), skillsDir, candidateId: candidate.id,
    });
  });
}
