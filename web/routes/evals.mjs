/**
 * evals.mjs — the Tier-3 evaluation audit trail, served for the Evals tab.
 *
 * Read-only. Sessions are reassembled from the append-only log on every request rather than cached,
 * so a run that is still in flight shows its partial progress instead of appearing only once it
 * finishes — the whole point of writing the plan before the work.
 */

import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import { readEvalSessions, groupSessionsBySkill } from '../../lib/skill-eval-log.mjs';
import { readTier3Result } from '../../lib/skill-eval.mjs';
import { readLibraryEvals, skillOverlapHistory, skillScoreHistory, snapshotLibrary, snapshotSkill } from '../../lib/library-eval.mjs';
import { evaluationState, evaluationStateOutsideLibrary, EVAL_STATES, EVAL_STEPS } from '../../lib/eval-state.mjs';
import { listCandidates } from '../../lib/candidates.mjs';
import { STAGING_DIR } from '../../lib/paths.mjs';
import { join } from 'node:path';

export function registerEvalRoutes(router) {
  router.get('/api/evals', async (req, res, { query }) => {
    const limit = Number(query.limit) || 50;
    const sessions = readEvalSessions({ limit, skill: query.skill || null });
    // The list view carries totals only; per-trial rows are fetched with the detail so a long
    // history stays cheap to render.
    const strip = ({ trials, ...rest }) => ({ ...rest, trialCount: trials.length });
    // Grouped HERE rather than in the browser so the no-pooling rule has exactly one implementation
    // — a second copy in the client is a second place for it to drift into averaging.
    const grouped = new Map(groupSessionsBySkill(sessions).map((g) => [g.skill, g]));

    // EVERY skill gets a row, not only those with recorded runs. This page answers "what state is
    // each skill's evaluation in", and a skill nobody has ever measured is the single most important
    // row on it — omitting it would let an unevaluated library look like an evaluated one. The
    // state comes from bench/results (the measurements), the runs from the eval log (the audit
    // trail); they are joined, never conflated, because either can exist without the other.
    const snapshot = snapshotLibrary();
    const rows = snapshot.skills.map((snap) => {
      const g = grouped.get(snap.name);
      // Harnesses from BOTH sources. The log knows which engine each recorded session used; the
      // results dir knows which engines produced a stored measurement. They differ exactly when a
      // run predates the log or a logged run was plumbing only — write-db-tests' Kiro result exists
      // on disk with no log session behind it — and a column that read only one would name the
      // wrong engine for the verdict the row links to.
      const stored = readTier3Result(snap.name)?.harnesses ?? [];
      return {
        skill: snap.name,
        ...evaluationState(snap),
        runs: g ? g.runs.map(strip) : [],
        runCount: g?.runCount ?? 0,
        measuredRuns: g?.measuredRuns ?? 0,
        incomplete: g?.incomplete ?? 0,
        lastRunAt: g?.lastRunAt ?? null,
        tokens: g?.tokens ?? 0,
        costUsd: g?.costUsd ?? 0,
        // Ids, not copies: the run objects are already in `runs`, and shipping them twice would let
        // the two views of the same run disagree after any future change to `strip`.
        latest: {
          lift: g?.latest.lift?.evalId ?? null,
          regression: g?.latest.regression?.evalId ?? null,
        },
        // Per harness, so the row can say WHICH engine produced each half rather than one
        // "latest" that silently belongs to whichever ran last.
        harnesses: [...new Set([...(g?.harnesses ?? []), ...stored])].sort(),
        latestByHarness: Object.fromEntries(Object.entries(g?.latestByHarness ?? {}).map(([h, v]) => [h, {
          lift: v.lift?.evalId ?? null, regression: v.regression?.evalId ?? null,
        }])),
      };
    });

    // A skill with recorded runs but no snapshot entry (deleted from .ai-shared/skills after being
    // measured) would otherwise vanish along with the evidence that it was ever evaluated.
    // A candidate still in review is not "removed": its SKILL.md lives in its staging dir, so the
    // free checks are read from there and its stage comes from its real results.
    const openCandidates = listCandidates({ actionable: true });
    for (const [name, g] of grouped) {
      if (snapshot.skills.some((s) => s.name === name)) continue;
      const cand = openCandidates.find((c) => c.skillName === name) ?? null;
      let staged = null;
      if (cand) { try { staged = snapshotSkill(name, join(STAGING_DIR, cand.id)); } catch { staged = null; } }
      rows.push({
        skill: name,
        ...evaluationStateOutsideLibrary(staged, cand ? { id: cand.id, status: cand.status } : null),
        runs: g.runs.map(strip), runCount: g.runCount, measuredRuns: g.measuredRuns,
        incomplete: g.incomplete, lastRunAt: g.lastRunAt, tokens: g.tokens, costUsd: g.costUsd,
        latest: { lift: g.latest.lift?.evalId ?? null, regression: g.latest.regression?.evalId ?? null },
        harnesses: g.harnesses,
        latestByHarness: Object.fromEntries(Object.entries(g.latestByHarness).map(([h, v]) => [h, {
          lift: v.lift?.evalId ?? null, regression: v.regression?.evalId ?? null,
        }])),
        removed: !cand,
      });
    }

    sendJson(res, 200, { sessions: sessions.map(strip), rows, states: EVAL_STATES, steps: EVAL_STEPS.map(({ command, ...r }) => r) });
  });

  /**
   * The library-wide regression job's own history — a different experiment from the Tier-3 runs
   * above, and served separately so the two can never be pooled. These runs are free and static:
   * they say what changed across the corpus, never whether a skill helps.
   */
  /**
   * The shared regression PROBE pool — a library-level asset, served at library level.
   *
   * Probes belong to no skill, so a skill's Tests tab is the wrong home for them: nesting one under
   * whichever skill happened to store it is exactly the mistake that made that skill the only one
   * unable to be measured against it. Calibration is included because a probe that cannot separate
   * a good answer from a bad one reports "no regression" for the WHOLE library, which is a
   * library-level failure and belongs where a reader can see it.
   */
  router.get('/api/probes', async (req, res) => {
    const { discoverProbes } = await import('../../bench/lib/discover.mjs');
    const { calibrateSpecInSkill, calibrationReport } = await import('../../bench/lib/calibrate.mjs');
    const { PROBES_DIR } = await import('../../lib/paths.mjs');
    const { specs, errors } = discoverProbes(PROBES_DIR);
    const probes = specs.map((spec) => {
      // Calibration is free and deterministic (no agent, no model, no worktree), so it is computed
      // per request rather than cached — a stale "CALIBRATED" is worse than a slow one.
      let cal = null;
      try { cal = calibrateSpecInSkill(spec, PROBES_DIR); } catch (e) { cal = { calibrated: false, reasons: [e.message] }; }
      return {
        name: spec.name,
        repos: spec.repos,
        // The skill(s) this probe is AIMED at — whose over-reach its task sits next to. Every probe
        // still runs against every skill; this says which regression result to read it for.
        targets: spec.targets ?? [],
        // Which kinds of failure it can see at all. A probe with none of these only checks the text
        // of the requested file, which misses the usual over-reach (extra files, side effects).
        checkKinds: {
          scope: Object.keys(spec.expect?.onlyFiles ?? {}).length > 0,
          trajectory: (spec.expect?.forbiddenCommands ?? []).length > 0,
          behaviour: (spec.expect?.verify ?? []).length > 0,
        },
        checks: spec.expect?.requiredContent?.length ?? 0,
        calibrated: !!cal?.calibrated,
        reasons: cal?.reasons ?? [],
        discriminatingChecks: cal?.discriminatingChecks ?? null,
        negativeChecked: cal?.negativeChecked ?? false,
        caughtBy: cal?.caughtBy ?? [],
        // Status, failure-category chips, and the good/bad answer lines behind an expanded row.
        report: cal?.positive !== undefined ? calibrationReport(spec, cal) : { status: 'broken', categories: [], good: [], bad: [], reasons: cal?.reasons ?? [] },
        totalChecks: cal?.totalChecks ?? null,
      };
    });
    sendJson(res, 200, {
      probes,
      errors,
      // Every skill runs against this same set, which is the property that keeps a full sweep
      // O(skills x probes) rather than O(skills^2). Stated so the page can say it.
      repos: [...new Set(probes.flatMap((p) => p.repos))].sort(),
    });
  });

  /** One probe's raw content, for the editor. */
  router.get('/api/probes/:name', async (req, res, { params }) => {
    const { readProbe, InvalidProbePathError } = await import('../../lib/probe-draft.mjs');
    try { sendJson(res, 200, { name: params.name, content: readProbe(params.name) }); }
    catch (e) { throw new HttpError(e instanceof InvalidProbePathError ? 404 : 400, e.message); }
  });

  /**
   * Create or update a probe, and CALIBRATE it in the same response.
   *
   * "Saved" is not an outcome here. A probe that does not discriminate reports "no regression" for
   * the whole library, so the verdict travels with the write rather than waiting for someone to run
   * a CLI they may not know exists.
   */
  router.post('/api/probes', async (req, res) => {
    const body = await readJsonBody(req);
    const { writeProbe, InvalidProbePathError } = await import('../../lib/probe-draft.mjs');
    try {
      sendJson(res, 200, writeProbe(body?.name, body?.content, {
        // Explicit, so a "new probe" cannot silently overwrite one somebody else added.
        expectExisting: body?.mode === 'update' ? true : body?.mode === 'create' ? false : null,
      }));
    } catch (e) { throw new HttpError(e instanceof InvalidProbePathError ? 400 : 500, e.message); }
  });

  router.delete('/api/probes/:name', async (req, res, { params }) => {
    const { deleteProbe, InvalidProbePathError } = await import('../../lib/probe-draft.mjs');
    try { sendJson(res, 200, deleteProbe(params.name)); }
    catch (e) { throw new HttpError(e instanceof InvalidProbePathError ? 404 : 400, e.message); }
  });

  /**
   * Agent-assisted draft. Writes NOTHING — same two-step posture as `draft-test`: the model
   * proposes, a human reads it, and applying is a separate explicit POST. The prompt is built from
   * the `write-regression-probe` SKILL and the shipped probe, so the format cannot drift from the
   * parser and the model is not left to infer what a probe is (it infers "lift test").
   */
  router.post('/api/probes/draft', async (req, res) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const { draftProbeProposal } = await import('../../lib/probe-draft.mjs');
    try {
      sendJson(res, 200, await draftProbeProposal({
        brief: body?.brief ?? '',
        targetSkill: body?.targetSkill ?? null,
        targets: Array.isArray(body?.targets) ? body.targets.map(String) : null,
        reviseFrom: body?.reviseFrom ? {
          files: body.reviseFrom.files,
          calibration: body.reviseFrom.calibration,
          revisions: Number(body.reviseFrom.revisions ?? 0),
        } : null,
      }));
    } catch (e) { throw new HttpError(400, e.message); }
  });

  router.get('/api/library-evals', async (req, res, { query }) => {
    const limit = Number(query.limit) || 50;
    const runs = readLibraryEvals({ limit });
    // The per-skill `nearest` map is the bulk of a row and is only needed by the per-skill series,
    // so it is dropped from the list view rather than shipped 36-deep on every row.
    sendJson(res, 200, {
      // `nearest` and `scores.perSkill` are per-skill payloads served by their own routes below;
      // sending them with every list row would ship ~38 entries per run to a page that draws
      // corpus-level trends only.
      runs: runs.map(({ nearest, scores, ...rest }) => ({
        ...rest,
        ...(scores ? { scores: (({ perSkill, ...agg }) => agg)(scores) } : {}),
        perSkillRecorded: !!nearest,
      })),
    });
  });

  /** One skill's description-overlap series, from the recorded library-eval runs. */
  router.get('/api/library-evals/overlap/:skill', async (req, res, { params, query }) => {
    sendJson(res, 200, skillOverlapHistory(params.skill, { limit: Number(query.limit) || 100 }));
  });

  router.get('/api/library-evals/score/:skill', async (req, res, { params, query }) => {
    sendJson(res, 200, skillScoreHistory(params.skill, { limit: Number(query.limit) || 100 }));
  });

  router.get('/api/evals/:evalId', async (req, res, { params }) => {
    const [session] = readEvalSessions({ limit: 1000 }).filter((s) => s.evalId === params.evalId);
    if (!session) throw new HttpError(404, `no eval session: ${params.evalId}`);
    // The scored outcome lives in bench/results, not in the log — the log records what a run COST
    // and how far it got, the results dir records what it MEASURED. Joined here, never merged:
    // a session can exist with no result (died early) and a result can exist with no session
    // (produced before this log existed), and both must stay visible as what they are.
    const outcome = session.skill ? readTier3Result(session.skill) : null;
    sendJson(res, 200, { session, outcome });
  });
}
