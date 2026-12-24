import { HttpError, sendJson, readJsonBody } from '../http-util.mjs';
import { listCandidates, getCandidate, transition, updateCandidate } from '../../lib/candidates.mjs';
import { diffStaged, writeStagedFile, listStagedTree, createStagedDir, deleteStagedPath, starterTest, InvalidStagedPathError } from '../../lib/staging.mjs';
import { readText } from '../../lib/store.mjs';
import { stagingSkillDir, SKILLS_DIR, REPO_ROOT } from '../../lib/paths.mjs';
import { resolveWithin } from '../../lib/safe-path.mjs';
import { pipelineSummary } from '../../lib/pipeline-summary.mjs';
import { recordAudit } from '../../lib/audit.mjs';
import { reRunGatesForCandidate } from '../../lib/gates.mjs';
import { approvalState, buildWaiver } from '../../lib/approval.mjs';
import { LIBRARY_LAYOUT } from '../../lib/roots.mjs';
import { skillDir, builtinSkillDir, packageFileBase, skillRelDir } from '../../lib/skill-locator.mjs';
import { catalogRowErrors, isDomainName, placementOf, reviewHash } from '../../lib/library-rules.mjs';
import { enrichRows, fixBrief, groupRows } from '../../lib/remediation.mjs';
import { combinedScore, passes } from '../../lib/skill-score.mjs';
import { join } from 'node:path';
import { skillOwnership } from '../../lib/skill-ownership.mjs';
import { frontmatterField, fmScalar } from './skills.mjs';
import * as preAuthorModule from '../../lib/pre-author-gates.mjs';
import { checkSkillName, skillNameRules } from '../../tooling/skill-name.mjs';
import { describeRunner } from '../../lib/providers/registry.mjs';
import { resolveRunner } from '../../lib/providers/runner.mjs';
import { reviseModeFor } from '../../lib/author.mjs';

/** Candidate plus the revision fields a reviewer needs: what it extends, what it absorbs, how it is authored. */
export function withRevisionInfo(c) {
  if (!c) return c;
  let mode = null;
  try { mode = reviseModeFor(c); } catch { mode = null; }
  return { ...c, reviseTarget: c.reviseTarget ?? null, absorbs: c.absorbs ?? [], mode };
}

/** The helper's limit for one run of the program on this Mac. */
const LOCAL_RUN_TIMEOUT_MS = 600_000;

/** What runs a job: its id and a display label. For the program on this Mac also its time limit, which
 *  replaces the API one a caller put before it. */
function runnerFor(job, config) {
  const r = resolveRunner(job, config);
  return {
    provider: r.provider, providerLabel: describeRunner(r.provider, r.model).label, model: r.model,
    ...(r.kind === 'local' ? { timeoutMs: LOCAL_RUN_TIMEOUT_MS } : {}),
  };
}

/** A name a person typed is checked before anything is created — the same rule the library and the
 *  candidate gates apply, so a name refused later is never accepted here first. */
function assertGoodSkillName(skillName) {
  const { ok, problems } = checkSkillName(skillName);
  if (!ok) throw new HttpError(400, `"${skillName}" is not a usable skill name: it ${problems.join('; it ')}. Rules: ${skillNameRules()}.`);
  if (builtinSkillDir(skillName) && !skillDir(skillName)) throw new HttpError(409, `"${skillName}" is the name of one of the hub's own skills`);
}

/**
 * Run the pre-author gates over a shape-key group. Kept next to the route rather than inside the
 * detector: the detector's job is to find groups, and whether a group may be paid to be written up
 * is policy, which belongs where the policy is applied.
 */
async function runPreAuthorForSessionGroup(group, sessions, skillName) {
  const { sessionClusterView, preAuthorGates, preAuthorPolicy } = preAuthorModule;
  const { getConfig } = await import('../../lib/config.mjs');
  const view = sessionClusterView(group, sessions);
  return { view, result: preAuthorGates(view, skillName, preAuthorPolicy(getConfig())) };
}

/**
 * The header fields the Skills page shows (description, category, owner), read from the STAGED
 * SKILL.md — that is what would ship. Owner falls back to the live skill's git history, so an
 * update or heal shows who owns the skill today; a new skill with no declared owner reports none.
 */
function stagedSkillHeader(candidate) {
  const content = readText(join(stagingSkillDir(candidate.id, candidate.skillName), 'SKILL.md'), '');
  // Null when a domain library has no such skill yet: then there is no history to read an owner from.
  const relDir = skillRelDir(candidate.skillName);
  const declared = frontmatterField(content, 'owner') || null;
  const ownership = relDir ? skillOwnership(relDir, content) : { owner: declared, ownerSource: declared ? 'frontmatter' : 'unknown' };
  return {
    description: frontmatterField(content, 'description'),
    category: fmScalar(content, 'category'),
    owner: ownership.owner,
    ownerSource: ownership.ownerSource,
  };
}

function notFoundIfMissing(candidate, id) {
  if (!candidate) throw new HttpError(404, `candidate not found: ${id}`);
  return candidate;
}

/** A draft that may be edited now. Read it AFTER the last await before a write: it can be approved during one. */
function editable(id) {
  const candidate = notFoundIfMissing(getCandidate(id), id);
  if (candidate.status !== 'awaiting_review') throw new HttpError(409, `cannot edit a candidate in status "${candidate.status}"`);
  return candidate;
}

/**
 * A refusal a person can act on: which checks blocked, what each one measured, and the exact shape
 * of the override that would proceed anyway. A 422 that only says "gates failed" trains people to
 * pass the override reflexively, which is how a gate stops being one.
 */
function preAuthorMessage(result) {
  return `pre-author gates blocked this cluster:\n`
    + result.blocking.map((b) => `  · ${b.id}: ${b.detail}`).join('\n')
    + '\n\nYou can still draft it, and the override is recorded. Send the request again with '
    + '{"override": {"reason": "<why this cluster is worth drafting despite the above>"}}.';
}

/** An override is a written reason or it is nothing. There is deliberately no boolean force. */
function buildOverride(result, body) {
  const reason = body?.override?.reason;
  if (!reason) return null;
  const { overrideRecord } = preAuthorModule;
  try {
    return overrideRecord(result, reason, body?.override?.by || 'human');
  } catch (err) {
    // A stub reason is a CLIENT error, not a server one. Letting it fall through as a 500 told the
    // caller the server broke, when what happened is that the override was refused on purpose.
    throw new HttpError(400, err.message);
  }
}

/** `chatCompletion` is a test seam for the workspace chat; production leaves it unset. */
export function registerCandidateRoutes(router, { sseHub, chatCompletion = null }) {
  /** A funnel + plain-language diagnosis of what the pipeline's last run produced, and why the
   *  review queue is or isn't empty — surfaced as the Review page's top bar. */
  router.get('/api/pipeline/summary', async (req, res) => sendJson(res, 200, await pipelineSummary()));

  /**
   * `scope=active` returns only what a person can still act on. It is opt-in rather than the
   * default so no existing caller silently loses rows — but it is what the Review queue asks for,
   * because that page listed every candidate ever created, terminal `failed` records included,
   * while calling itself a queue.
   */
  router.get('/api/candidates', async (req, res, { query }) => {
    const candidates = listCandidates({
      status: query.status,
      actionable: query.scope === 'active',
    });
    const filtered = query.kind ? candidates.filter((c) => c.kind === query.kind) : candidates;
    sendJson(res, 200, {
      candidates: filtered.map(withRevisionInfo),
      scope: query.scope === 'active' ? 'active' : 'all',
      // So "the queue is empty" and "everything here is history" never look the same.
      totalIncludingHistory: listCandidates().length,
    });
  });

  /**
   * Every successful shape-group, threshold-passing or not — the raw material for authoring a skill
   * ON DEMAND. Automatic clustering only proposes groups at `minOccurrences`, which one developer
   * rarely reaches (measured: 4 successes, 4 distinct shapes, none at 3). These are the same real
   * clusters; the threshold is the only thing separating them.
   *
   * Each group carries its EVIDENCE: what the clustered sessions did, summarized from their own
   * transcripts. Without it the reviewer is asked to name a skill from `repo::Bash+Edit+Write`,
   * while the authoring model downstream receives the full transcripts — the person making the
   * judgement call had strictly less to go on than the model executing it.
   */
  router.get('/api/clusters', async (req, res) => {
    const { detectAuthoringGroups, loadFinalizedSessions } = await import('../../lib/cluster.mjs');
    const { clusterEvidence } = await import('../../lib/cluster-evidence.mjs');
    const { listCandidates } = await import('../../lib/candidates.mjs');
    const sessions = await loadFinalizedSessions();
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const groups = await detectAuthoringGroups(sessions);
    // Every candidate already tried from each cluster, keyed by clusterId — NOT a single yes/no.
    // A cluster's session shape does not imply exactly one skill: the same evidence can justify two
    // different named skills, and a rejected draft should not permanently lock the cluster against
    // a retry under a different name. The UI shows what has been tried and still offers a new name.
    const byCluster = new Map();
    for (const c of listCandidates()) {
      if (!c.clusterId) continue;
      if (!byCluster.has(c.clusterId)) byCluster.set(c.clusterId, []);
      byCluster.get(c.clusterId).push({ id: c.id, skillName: c.skillName, status: c.status });
    }
    sendJson(res, 200, {
      clusters: groups.map((g) => ({
        ...g,
        candidates: byCluster.get(g.clusterId) ?? [],
        evidence: clusterEvidence(g, byId),
      })),
    });
  });

  /**
   * ADVISORY second detector: clusters formed from INTENT AND SUBGOAL STRUCTURE rather than from
   * which tools a session happened to call.
   *
   * Read-only by design. It runs beside `/api/clusters`, never in place of it, and has no author
   * button — a detector whose threshold was separated on seven hand-labelled pairs from one install
   * is a proposal to read, not a decision-maker. Promoting it is a separate call that needs a real
   * calibration set behind it.
   */
  router.get('/api/clusters/procedures', async (req, res, { query }) => {
    const { detectProcedureClusters } = await import('../../lib/cluster-intent.mjs');
    const { clusterEvidence } = await import('../../lib/cluster-evidence.mjs');
    const { loadFinalizedSessions } = await import('../../lib/cluster.mjs');
    const sessions = await loadFinalizedSessions();
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const threshold = query.threshold ? Number(query.threshold) : undefined;
    const result = detectProcedureClusters(sessions, threshold ? { threshold } : {});
    sendJson(res, 200, {
      ...result,
      clusters: result.clusters.map((c) => ({
        ...c,
        // The per-member profile is large and only its summary is shown; drop it from the wire.
        members: c.members.map((m) => ({
          sessionId: m.sessionId, taskType: m.taskType, intentRuns: m.intentRuns,
          integrationSurface: m.integrationSurface, verificationSink: m.verificationSink,
          changed: m.changed, verified: m.verified, delivered: m.delivered, recovered: m.recovered,
          errors: m.errors, longestRun: m.longestRun,
        })),
        evidence: clusterEvidence(c, byId),
      })),
    });
  });

  /**
   * Author a skill from a cluster on demand, bypassing the occurrence threshold.
   *
   * Everything downstream is the SAME path the automatic route takes — author, gates, review queue,
   * human approval. Only the trigger differs, and the candidate records that so a reader can never
   * mistake a hand-picked cluster for detected recurrence.
   */
  router.post('/api/clusters/author', async (req, res) => {
    const body = await readJsonBody(req);
    const clusterId = body?.clusterId;
    const skillName = String(body?.skillName || '').trim();
    if (!clusterId) throw new HttpError(400, 'clusterId is required');
    assertGoodSkillName(skillName);

    const { detectAuthoringGroups, loadFinalizedSessions } = await import('../../lib/cluster.mjs');
    const { createCandidate, candidateExistsFor } = await import('../../lib/candidates.mjs');
    const sessions = await loadFinalizedSessions();
    const group = (await detectAuthoringGroups(sessions)).find((g) => g.clusterId === clusterId);
    if (!group) throw new HttpError(404, `no such cluster: ${clusterId}`);
    // Scoped to (cluster, name), not the cluster alone — see candidateExistsFor for why. This is
    // the one real duplicate: the SAME skill drafted twice from the SAME evidence.
    if (candidateExistsFor(clusterId, skillName)) {
      throw new HttpError(409, `"${skillName}" has already been authored from this cluster`);
    }

    // PRE-author gates. They run here, before a candidate exists, so a blocked cluster never
    // becomes a row in the review queue that somebody has to read and dismiss. Overriding is a
    // written reason, not a flag — see lib/pre-author-gates.mjs.
    const gate = await runPreAuthorForSessionGroup(group, sessions, skillName);
    const override = buildOverride(gate.result, body);
    if (!gate.result.pass && !override) {
      throw new HttpError(422, preAuthorMessage(gate.result), { preAuthor: gate.result });
    }

    const candidate = createCandidate({
      skillName,
      clusterId: group.clusterId,
      clusterKind: 'authoring',
      sourceSessionIds: group.sessionIds,
      // Provenance. `occurrences: 1` from a detector that requires 3 is not evidence of recurrence,
      // and a later reader must be able to tell that a human made this call.
      trigger: 'manual',
      thresholdOverridden: !group.meetsThreshold,
      occurrences: group.occurrences,
      preAuthor: gate.result,
      preAuthorOverride: override,
    });
    recordAudit('candidate-authored-on-demand', {
      candidateId: candidate.id, clusterId, skillName, occurrences: group.occurrences,
      thresholdOverridden: !group.meetsThreshold,
      preAuthorPass: gate.result.pass,
      preAuthorBlocking: gate.result.blocking.map((b) => b.id),
      ...(override ? { overrideReason: override.reason } : {}),
    });
    sendJson(res, 201, { candidate, preAuthor: gate.result, override });
  });

  /**
   * MOTIF clusters — procedure windows cut out of sessions, grouped across sessions.
   *
   * The unit here is a procedure, not a working day, which is the whole reason this detector
   * exists: measured on the live corpus, motif clustering finds 16 groups at support >= 2 distinct
   * sessions (6 at >= 3) where session-level clustering finds 2 and the tool-set shape key finds 0.
   *
   * Each cluster carries its PRE-AUTHOR GATE RESULT, so the UI can show why a group may or may not
   * be authored from without a second round-trip, and so a refusal is visible next to the evidence
   * it refuses rather than only appearing after a click.
   */
  router.get('/api/clusters/motifs', async (req, res, { query }) => {
    const { detectMotifClusters } = await import('../../lib/cluster-motif.mjs');
    const { coverageFloor } = await import('../../lib/cluster-intent.mjs');
    const { preAuthorGates, preAuthorPolicy } = await import('../../lib/pre-author-gates.mjs');
    const { clusterEvidence } = await import('../../lib/cluster-evidence.mjs');
    const { loadFinalizedSessions } = await import('../../lib/cluster.mjs');
    const { writeClusterSnapshotIfChanged, diffLatestSnapshots } = await import('../../lib/cluster-snapshot.mjs');
    const { getConfig } = await import('../../lib/config.mjs');
    const { listCandidates } = await import('../../lib/candidates.mjs');

    const config = getConfig();
    const sessions = await loadFinalizedSessions();
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    const threshold = query.threshold ? Number(query.threshold) : config.clustering?.motif?.similarityThreshold;
    const result = detectMotifClusters(sessions, {
      ...(threshold ? { threshold } : {}),
      minSupport: config.clustering?.motif?.minSupport,
      coverageFloor: coverageFloor(config),
      segmentOpts: { idleGapMinutes: config.clustering?.motif?.idleGapMinutes },
    });

    const policy = preAuthorPolicy(config);
    const tried = new Map();
    for (const c of listCandidates()) {
      if (!c.clusterId) continue;
      if (!tried.has(c.clusterId)) tried.set(c.clusterId, []);
      tried.get(c.clusterId).push({ id: c.id, skillName: c.skillName, status: c.status });
    }

    const clusters = result.clusters.map((c) => ({
      ...c,
      preAuthor: preAuthorGates({ ...c, preferredSupport: result.preferredSupport }, 'proposed-skill', policy),
      candidates: tried.get(c.clusterId) ?? [],
      evidence: clusterEvidence({ ...c, sessionIds: c.sessionIds }, byId),
      // The per-window facets are large; the UI shows a summary. Keep what identifies the window
      // and why it was cut there — a reader has to be able to argue with the boundary.
      members: c.members.map((m) => ({
        motifId: m.motifId, sessionId: m.sessionId, day: m.day, intentRuns: m.intentRuns,
        toolCalls: m.toolCalls, subgoalPath: m.subgoalPath, endReason: m.endReason,
        absorbed: m.absorbed, verificationSink: m.verificationSink,
        integrationSurface: m.integrationSurface, writeBucket: m.writeBucket,
        changed: m.changed, verified: m.verified, delivered: m.delivered, recovered: m.recovered,
        errors: m.errors,
      })),
    }));

    // Diagnostic only — nothing reads a snapshot back to make a decision, and a snapshot is only
    // written when the detector's output actually moved, so opening the tab is not an event.
    writeClusterSnapshotIfChanged('motif', result, { route: '/api/clusters/motifs' });
    sendJson(res, 200, { ...result, clusters, snapshotDiff: diffLatestSnapshots('motif') });
  });

  /**
   * Author from a MOTIF cluster. Same downstream path as every other trigger — author, gates,
   * review queue, human approval — with the pre-author gates in front of the model call.
   */
  router.post('/api/clusters/motifs/author', async (req, res) => {
    const body = await readJsonBody(req);
    const clusterId = body?.clusterId;
    const skillName = String(body?.skillName || '').trim();
    if (!clusterId) throw new HttpError(400, 'clusterId is required');
    assertGoodSkillName(skillName);

    const { detectMotifClusters } = await import('../../lib/cluster-motif.mjs');
    const { coverageFloor } = await import('../../lib/cluster-intent.mjs');
    const { preAuthorGates, preAuthorPolicy } = await import('../../lib/pre-author-gates.mjs');
    const { loadFinalizedSessions } = await import('../../lib/cluster.mjs');
    const { createCandidate, candidateExistsFor } = await import('../../lib/candidates.mjs');
    const { getConfig } = await import('../../lib/config.mjs');

    const config = getConfig();
    const result = detectMotifClusters(await loadFinalizedSessions(), {
      minSupport: config.clustering?.motif?.minSupport,
      coverageFloor: coverageFloor(config),
      segmentOpts: { idleGapMinutes: config.clustering?.motif?.idleGapMinutes },
    });
    const cluster = result.clusters.find((c) => c.clusterId === clusterId);
    if (!cluster) throw new HttpError(404, `no such motif cluster: ${clusterId}`);
    if (candidateExistsFor(clusterId, skillName)) {
      throw new HttpError(409, `"${skillName}" has already been authored from this cluster`);
    }

    const gateResult = preAuthorGates(
      { ...cluster, preferredSupport: result.preferredSupport }, skillName, preAuthorPolicy(config),
    );
    const override = buildOverride(gateResult, body);
    if (!gateResult.pass && !override) {
      throw new HttpError(422, preAuthorMessage(gateResult), { preAuthor: gateResult });
    }

    const candidate = createCandidate({
      skillName,
      clusterId,
      clusterKind: 'authoring',
      sourceSessionIds: cluster.sessionIds,
      motifIds: cluster.motifIds,
      trigger: 'manual',
      thresholdOverridden: !cluster.meetsPreferredSupport,
      occurrences: cluster.support,
      preAuthor: gateResult,
      preAuthorOverride: override,
    });
    recordAudit('candidate-authored-from-motif', {
      candidateId: candidate.id, clusterId, skillName,
      support: cluster.support, daySupport: cluster.daySupport, motifCount: cluster.motifCount,
      preAuthorPass: gateResult.pass,
      preAuthorBlocking: gateResult.blocking.map((b) => b.id),
      ...(override ? { overrideReason: override.reason } : {}),
    });
    sendJson(res, 201, { candidate, preAuthor: gateResult, override });
  });

  /** Persisted detector snapshots — what each run produced, and what moved since the one before.
   *  Diagnostic: the live detector is always re-run, so a stale snapshot cannot mislead the
   *  pipeline, only a reader who mistakes it for the current state. */
  router.get('/api/clusters/snapshots', async (req, res, { query }) => {
    const { listClusterSnapshots, diffLatestSnapshots } = await import('../../lib/cluster-snapshot.mjs');
    const kind = query.kind || null;
    sendJson(res, 200, {
      snapshots: listClusterSnapshots(kind, query.limit ? Number(query.limit) : 20),
      diff: kind ? diffLatestSnapshots(kind) : null,
    });
  });

  /**
   * Author a NEW skill from a human brief, rather than from a cluster of captured sessions.
   *
   * Returns 202 immediately with the candidate id and an SSE topic, because authoring makes real
   * model calls and takes tens of seconds — a synchronous response would hold the request open and
   * give the user no sign of progress. Every phase is published to the topic so the page can show
   * what is happening instead of a spinner that could equally mean "working" or "hung".
   *
   * The candidate records `trigger: 'manual'` and carries the brief. It has NO sessions, and that
   * absence is the point: a described skill is a weaker claim than one distilled from work that
   * actually happened, and the record must not blur the two.
   */
  router.post('/api/skills/create', async (req, res) => {
    const body = await readJsonBody(req);
    const skillName = String(body?.skillName || '').trim();
    assertGoodSkillName(skillName);
    const purpose = String(body?.purpose || '').trim();
    if (purpose.length < 20) {
      throw new HttpError(400, 'The purpose must say what the skill is for, in at least 20 characters.');
    }
    if (skillDir(skillName)) {
      throw new HttpError(409, `a skill named "${skillName}" already exists`);
    }

    const { createCandidate } = await import('../../lib/candidates.mjs');
    const candidate = createCandidate({
      skillName,
      clusterId: `brief::${skillName}`,
      clusterKind: 'authoring',
      sourceSessionIds: [],
      trigger: 'manual',
      brief: {
        purpose,
        failureMode: String(body?.failureMode || '').trim(),
        testing: String(body?.testing || '').trim(),
      },
    });
    recordAudit('skill-authored-from-brief', { candidateId: candidate.id, skillName });

    const topic = `authoring:${candidate.id}`;
    const step = (phase, detail) => sseHub?.publish(topic, 'phase', { phase, detail });
    sseHub?.begin(topic);

    // Fire-and-forget: the response has already gone out. Every terminal state publishes, including
    // failure — a page waiting on a stream that simply stops cannot tell "still working" from
    // "died", which is the same ambiguity the phases exist to remove.
    (async () => {
      try {
        step('authoring', 'Drafting the skill with the authoring model…');
        const { authorCandidate } = await import('../../lib/author.mjs');
        const result = await authorCandidate(candidate.id, { onProgress: (p) => sseHub?.publish(topic, 'progress', p) });
        step('gated', 'Running the free checks: structure, safety, rubric…');
        const final = getCandidate(candidate.id);
        sseHub?.publish(topic, 'done', {
          status: result.status,
          candidateId: candidate.id,
          gateResult: final?.gateResult ?? null,
          approval: approvalState(final),
        });
        sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: result.status });
      } catch (err) {
        sseHub?.publish(topic, 'failed', { error: err.message, candidateId: candidate.id });
        sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: 'failed' });
      } finally {
        sseHub?.end(topic);
      }
    })();

    sendJson(res, 202, { candidate, topic });
  });

  /**
   * The interview BEFORE a skill exists — no candidate yet, so it is a skills-level route.
   *
   * Returns a `proposal` only once the agent has a complete, legally-named brief; a half-filled one
   * would put a Create button in front of the engineer that /api/skills/create would then reject.
   * Costs a model call per turn.
   */
  router.post('/api/skills/intake', async (req, res) => {
    const body = await readJsonBody(req);
    const { intakeChatTurn } = await import('../../lib/skill-chat.mjs');
    try {
      const turn = await intakeChatTurn({
        history: Array.isArray(body?.history) ? body.history : [],
        message: body?.message,
      });
      sendJson(res, 200, turn);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  router.get('/api/candidates/:id', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    // The approval standard travels WITH the candidate, so the button and the endpoint cannot
    // disagree about whether it may be approved, or about why not.
    const approval = approvalState(candidate);
    const placement = placementOf(candidate);
    const hash = reviewHash(candidate, placement); // before the first await, so it is about the same files
    // Rows enriched with what each check EXPECTS and what to do about a failure. Without this the
    // breakdown says a check failed and nothing else, which is not something a reviewer can act on.
    const rows = enrichRows(candidate.gateResult?.rows ?? []);
    // Grouped into gate families, each carrying what it tests and what a pass there does NOT prove.
    // A flat list of 24 checks has no shape: nothing tells a reader that a schema check and a
    // safety check are answering entirely different questions.
    const { groups, ungrouped } = groupRows(rows);
    const { readTier3Result } = await import('../../lib/skill-eval.mjs');
    const score = combinedScore(candidate.gateResult, readTier3Result(candidate.skillName));
    const { getConfig } = await import('../../lib/config.mjs');
    sendJson(res, 200, {
      candidate: withRevisionInfo(candidate), approval, rows, groups, ungrouped,
      // The folder and README row in a domain library; null in an ai-shared one.
      placement,
      // Sent back with an approval, to show it is about what this answer describes.
      reviewHash: hash,
      // Whether Approve also opens the PR, so the button can say what it is about to do.
      opensPrOnApprove: getConfig().delivery?.openPrOnApprove === true,
      skill: stagedSkillHeader(candidate),
      // How many failing checks Auto-fix can act on. Zero hides the Auto-fix section: what is left
      // (a duplicate call, Tier 3, taste) is for the chat, a file edit, or the reviewer.
      autofixable: (await import('../../lib/autofix.mjs')).autofixableRows(candidate.gateResult).length,
      // Blocking for a candidate: this is the bar a NEW skill must clear.
      score: { ...score, passes: passes(score, { blocking: true }) },
      // A ready-to-paste brief for the coding agent, built from what ACTUALLY failed — the work is
      // editing files in the repo, which an agent does well and a browser text box does not.
      fixBrief: fixBrief({ skillName: candidate.skillName, rows: candidate.gateResult?.rows ?? [], approval }),
    });
  });

  /** Live authoring progress for one candidate. Its own route rather than reusing the run stream:
   *  the topic is namespaced (`authoring:<id>`) so it cannot collide with a scheduler run id. */
  router.get('/api/candidates/:id/stream', async (req, res, { params }) => {
    // Replay: a page that connects after the run started (or after it ended, briefly) still sees
    // the whole log and the outcome, instead of waiting on events that already went out.
    sseHub.subscribe(`authoring:${params.id}`, req, res, { replay: true });
  });

  router.get('/api/candidates/:id/diff', async (req, res, { params, query }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    const diff = diffStaged(candidate.id, candidate.skillName);
    if (query.path) {
      const file = diff.files.find((f) => f.path === query.path);
      if (!file) throw new HttpError(404, `no such file in this candidate's diff: ${query.path}`);
      return sendJson(res, 200, { kind: diff.kind, file });
    }
    sendJson(res, 200, diff);
  });

  router.get('/api/candidates/:id/file', async (req, res, { params, query }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (!query.path) throw new HttpError(400, 'missing required query param: path');
    const base = query.which === 'live' ? packageFileBase(candidate.skillName, query.path) ?? join(SKILLS_DIR, candidate.skillName) : stagingSkillDir(candidate.id, candidate.skillName);
    // join() NORMALISES, so `join(base, '../../../../etc/passwd')` resolves cleanly out of the
    // package and the read succeeds. Containment must be checked explicitly.
    const abs = resolveWithin(base, query.path);
    if (!abs) throw new HttpError(400, `path escapes the skill package: ${query.path}`);
    const content = readText(abs);
    if (content === null) throw new HttpError(404, `file not found: ${query.path}`);
    sendJson(res, 200, { path: query.path, content });
  });

  /**
   * Approve records the human decision AND is the first point at which anything reaches git.
   *
   * Authoring used to commit and push the draft branch on every attempt, before review — so an
   * unreviewed draft could reach the shared remote, and rejected ones left branches behind. Now the
   * branch is created here, once, from a decision a person made. Opening the PR remains a separate
   * deliberate step (POST /api/candidates/:id/pr) taken after the gate results have been read.
   *
   * A branch failure does NOT undo the approval: the decision is recorded, and the error is
   * returned so the caller can retry the branch without re-approving.
   */
  /** The staged package's file list — what the Files tab shows. Staged, never the canonical copy. */
  router.get('/api/candidates/:id/files', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    // Directories travel too — an empty tests/ is invisible in a file walk, and that is precisely
    // the state a reviewer needs to see and act on.
    sendJson(res, 200, { ...listStagedTree(candidate.id, candidate.skillName), skillName: candidate.skillName });
  });

  /**
   * Save a manual edit to ONE staged file.
   *
   * Writes the staged copy only. `.ai-shared/skills/` is the canonical source and is written by the
   * merge step after approval, so an edit here cannot put unreviewed content into the library. The
   * path goes through the same allowlist as authoring rather than being trusted — a review UI that
   * could write an arbitrary path would be a browser-reachable write primitive aimed at the repo.
   */
  router.put('/api/candidates/:id/file', async (req, res, { params, query }) => {
    const body = await readJsonBody(req);
    const candidate = editable(params.id);
    if (!query.path) throw new HttpError(400, 'missing required query param: path');
    if (typeof body?.content !== 'string') throw new HttpError(400, 'body.content must be a string');
    try {
      const written = writeStagedFile(candidate.id, candidate.skillName, query.path, body.content);
      recordAudit('candidate-file-edited', { candidateId: candidate.id, path: query.path, bytes: written.bytes });
      sendJson(res, 200, { written });
    } catch (err) {
      if (err instanceof InvalidStagedPathError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  /**
   * Scaffold a starter test. Creates tests/<skill>.md from a template that PARSES but is full of
   * `<placeholder>` markers — deliberately, because Tests gate counts an unfilled template as no test
   * at all. A scaffold that satisfied the gate would be worse than none: it would look like
   * coverage while measuring nothing, which is the failure the gate exists to prevent.
   */
  router.post('/api/candidates/:id/scaffold-test', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (candidate.status !== 'awaiting_review') throw new HttpError(409, `cannot edit a candidate in status "${candidate.status}"`);
    // Naming convention: a VALIDATION file `<skill>.example.md` (a known-good example output the
    // skill's result is validated against), `<skill>.<case>.example.md` once a skill has more than
    // one. It is not a test — the eval-contract.md grades the process; this grades the file content.
    const path = `tests/${candidate.skillName}.example.md`;
    const { files } = listStagedTree(candidate.id, candidate.skillName);
    if (files.includes(path)) throw new HttpError(409, `${path} already exists`);
    writeStagedFile(candidate.id, candidate.skillName, path, starterTest(candidate.skillName));
    recordAudit('candidate-test-scaffolded', { candidateId: candidate.id, path });
    sendJson(res, 201, { path });
  });

  /**
   * One turn of the review workspace's agent. Runs in the background and streams on `chat:<id>`:
   * `started` (with the time limit), `progress` (the agent's text as it writes — the page decodes
   * the files out of it live), then `turn` or `failed`.
   *
   * The files it returns are WRITTEN to the staged draft when the turn ends — the workspace has no
   * Apply step (owner's decision, 2026-09-25). What keeps that safe: the current content of every
   * path is snapshotted first so the turn can be undone, writes go through the staging allowlist,
   * the gates re-run immediately, and nothing reaches the library without approval.
   *
   * Stateless: the client sends the transcript back each turn. Costs a model call per turn.
   */
  router.post('/api/candidates/:id/chat', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    const candidate = editable(params.id);
    const message = String(body?.message ?? '').trim();
    if (!message) throw new HttpError(400, 'message is required');
    const topic = `chat:${candidate.id}`;
    // Both write the same staged files; two at once would overwrite each other.
    if (sseHub?.isRunning(topic)) throw new HttpError(409, 'the agent is already working on this draft');
    if (sseHub?.isRunning(`authoring:${candidate.id}`)) throw new HttpError(409, 'Auto-fix is running on this draft. Wait for it to finish.');

    const { getConfig } = await import('../../lib/config.mjs');
    const { requestTimeoutMs } = await import('../../lib/providers/progress.mjs');
    const config = getConfig();
    sseHub?.begin(topic);
    sseHub?.publish(topic, 'started', {
      kind: 'chat', startedAt: new Date().toISOString(), timeoutMs: requestTimeoutMs(config),
      ...runnerFor('chat', config), message,
    });

    (async () => {
      try {
        const { skillChatTurn } = await import('../../lib/skill-chat.mjs');
        const turn = await skillChatTurn(candidate.id, {
          history: Array.isArray(body?.history) ? body.history : [],
          message,
        }, { config, chatCompletion, onProgress: (p) => sseHub?.publish(topic, 'progress', p) });

        let written = [];
        let undoId = null;
        let gates = null;
        if (turn.files?.length) {
          const { snapshotStaged } = await import('../../lib/chat-undo.mjs');
          const { autofixableRows } = await import('../../lib/autofix.mjs');
          const before = new Set(listStagedTree(candidate.id, candidate.skillName).files);
          editable(candidate.id); // from here to the last write nothing else can run
          undoId = snapshotStaged(candidate.id, candidate.skillName, turn.files.map((f) => f.path));
          for (const f of turn.files) writeStagedFile(candidate.id, candidate.skillName, f.path, f.content);
          written = turn.files.map((f) => ({ path: f.path, created: !before.has(f.path) }));
          recordAudit('candidate-chat-written', { candidateId: candidate.id, paths: written.map((w) => w.path), undoId });
          sseHub?.publish(topic, 'progress', { kind: 'status', text: 'Re-running the gates…' });
          const updated = await reRunGatesForCandidate(candidate.id);
          gates = {
            failing: (updated.gateResult?.rows ?? []).filter((r) => r.pass === false).length,
            autofixable: autofixableRows(updated.gateResult).length,
          };
          sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: updated.status });
        }
        sseHub?.publish(topic, 'turn', { reply: turn.reply, files: written, undoId, gates });
      } catch (err) {
        recordAudit('candidate-chat-failed', { candidateId: candidate.id, error: err.message });
        sseHub?.publish(topic, 'failed', { error: err instanceof InvalidStagedPathError ? `refused a file: ${err.message}` : err.message });
      } finally {
        sseHub?.end(topic);
      }
    })();

    sendJson(res, 202, { started: true, topic });
  });

  /** The workspace agent's stream, with replay so a page that connects late sees the whole turn. */
  router.get('/api/candidates/:id/chat/stream', async (req, res, { params }) => {
    sseHub.subscribe(`chat:${params.id}`, req, res, { replay: true });
  });

  /** Undo one agent turn: restore every path it wrote to what it held before, then re-gate. */
  router.post('/api/candidates/:id/chat/undo', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    const { restoreSnapshot } = await import('../../lib/chat-undo.mjs');
    const candidate = editable(params.id);
    if (sseHub?.isRunning(`chat:${candidate.id}`)) throw new HttpError(409, 'wait for the agent to finish before undoing');
    let result;
    try {
      result = restoreSnapshot(candidate.id, candidate.skillName, body?.undoId);
    } catch (err) {
      throw new HttpError(err instanceof InvalidStagedPathError ? 400 : 404, err.message);
    }
    recordAudit('candidate-chat-undone', { candidateId: candidate.id, undoId: body?.undoId, ...result });
    const updated = await reRunGatesForCandidate(candidate.id);
    sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: updated.status });
    sendJson(res, 200, { ...result, candidate: updated });
  });

  /** Create an empty directory in the staged package. */
  router.post('/api/candidates/:id/dir', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    const candidate = editable(params.id);
    try {
      const made = createStagedDir(candidate.id, candidate.skillName, String(body?.path || '').trim());
      recordAudit('candidate-dir-created', { candidateId: candidate.id, path: made.dir });
      sendJson(res, 201, made);
    } catch (err) {
      if (err instanceof InvalidStagedPathError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  /** Delete one file, or a directory and everything in it. Staged copy only. */
  router.delete('/api/candidates/:id/path', async (req, res, { params, query }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (candidate.status !== 'awaiting_review') throw new HttpError(409, `cannot edit a candidate in status "${candidate.status}"`);
    if (!query.path) throw new HttpError(400, 'missing required query param: path');
    try {
      const gone = deleteStagedPath(candidate.id, candidate.skillName, query.path);
      recordAudit('candidate-path-deleted', { candidateId: candidate.id, ...gone });
      sendJson(res, 200, gone);
    } catch (err) {
      if (err instanceof InvalidStagedPathError) throw new HttpError(400, err.message);
      throw err;
    }
  });

  /**
   * Hand the failing gates to the authoring model and let it revise. Returns 202 and streams
   * progress on the candidate's topic, because this makes a real model call taking tens of seconds.
   *
   * The result reports failures BEFORE and AFTER, re-measured by re-running the gates — a pass that
   * made things worse must read as worse rather than as "fixed".
   */
  /** The prompt Auto-fix would send right now — for the review page's "show details". Free: no
   *  model call. Built by the same function the run uses, so the preview cannot drift from it. */
  router.get('/api/candidates/:id/autofix/prompt', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    const { autofixMessagesFor } = await import('../../lib/autofix.mjs');
    try {
      const { failed, messages } = autofixMessagesFor(candidate);
      sendJson(res, 200, { failing: failed.length, messages });
    } catch (err) {
      throw new HttpError(409, err.message);
    }
  });

  router.post('/api/candidates/:id/autofix', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    const topic = `authoring:${candidate.id}`;
    // One run per candidate: two would race to overwrite the same staged files.
    if (sseHub?.isRunning(topic)) throw new HttpError(409, 'a run is already in progress for this candidate');
    if (sseHub?.isRunning(`chat:${candidate.id}`)) throw new HttpError(409, 'The workspace agent is writing to this draft. Wait for it to finish.');

    const { getConfig } = await import('../../lib/config.mjs');
    const { requestTimeoutMs } = await import('../../lib/providers/progress.mjs');
    const config = getConfig();
    sseHub?.begin(topic);
    // `started` carries the limit, so the page can show "0:18 / 2:00" and knows when a run that
    // sends nothing more has been lost rather than slow.
    sseHub?.publish(topic, 'started', {
      kind: 'autofix', startedAt: new Date().toISOString(), timeoutMs: requestTimeoutMs(config),
      ...runnerFor('autofix', config),
    });
    sseHub?.publish(topic, 'phase', { phase: 'authoring', detail: 'Revising the skill against the failing checks…' });

    (async () => {
      try {
        const { autofixCandidate } = await import('../../lib/autofix.mjs');
        const result = await autofixCandidate(candidate.id, {
          config, onProgress: (p) => sseHub?.publish(topic, 'progress', p),
        });
        sseHub?.publish(topic, 'autofixed', result);
        sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: getCandidate(candidate.id)?.status });
      } catch (err) {
        // Recorded, not only streamed: a failure seen by nobody must still be findable afterwards.
        recordAudit('candidate-autofix-failed', { candidateId: candidate.id, skillName: candidate.skillName, error: err.message });
        sseHub?.publish(topic, 'failed', { error: err.message, candidateId: candidate.id });
      } finally {
        sseHub?.end(topic);
      }
    })();

    sendJson(res, 202, { started: true, topic });
  });

  /**
   * Set where a new skill goes in a domain library: `{ domain, catalogRow }`, either one alone too.
   * `catalogRow: null` goes back to the default README row, and so does changing the domain, because
   * the row links to the folder.
   */
  router.patch('/api/candidates/:id/placement', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    const candidate = editable(params.id);
    const placement = placementOf(candidate);
    if (!placement) throw new HttpError(409, 'this library keeps every skill in one folder, so there is nothing to choose');
    if (!placement.selectable) throw new HttpError(409, `"${candidate.skillName}" stays in the folder where it already is`);
    const patch = {};
    if (body?.domain !== undefined) {
      if (!isDomainName(body.domain)) throw new HttpError(400, 'a domain name has lower-case letters, digits and hyphens only');
      patch.domain = body.domain;
      if (body.domain !== candidate.domain) patch.catalogRow = null;
    }
    if (body?.catalogRow !== undefined) {
      const row = body.catalogRow;
      if (row !== null) {
        const domain = patch.domain ?? candidate.domain;
        if (!domain) throw new HttpError(400, 'choose the domain before editing the README row');
        const readme = readText(join(REPO_ROOT, 'README.md'), '');
        const errors = catalogRowErrors(row, readme, { name: candidate.skillName, domain });
        if (errors.length) throw new HttpError(400, errors.join('; '));
      }
      patch.catalogRow = row;
    }
    if (!Object.keys(patch).length) throw new HttpError(400, 'nothing to change: send domain or catalogRow');
    const updated = updateCandidate(candidate.id, patch);
    recordAudit('candidate-placement-set', { candidateId: candidate.id, ...patch });
    sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: updated.status });
    sendJson(res, 200, { candidate: withRevisionInfo(updated), placement: placementOf(updated), approval: approvalState(updated) });
  });

  /**
   * `{ withoutAgentTest: true, reason }` waives the Tier 3 check, and only that one: it is accepted when
   * nothing else is missing and no agent run failed. The reason is kept on the candidate and in the
   * audit log, never in the commit or the PR.
   *
   * `reviewHash` is the one GET gave with the draft. Without it, or when the draft is another one by now,
   * nobody has read what would be approved. A repeated delivery does not need it: that was approved.
   */
  router.post('/api/candidates/:id/approve', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    // Loaded before the candidate is read: from there to the end of the delivery nothing else can run,
    // so two requests at once can not approve or deliver the same draft twice.
    const { pushCandidateBranch, openPullRequest } = await import('../../lib/merge.mjs');
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (sseHub?.isRunning(`chat:${candidate.id}`) || sseHub?.isRunning(`authoring:${candidate.id}`)) {
      throw new HttpError(409, 'the agent is working on this draft. Wait for it to finish, then read what it changed before approving.');
    }
    // Enforced server-side. A greyed-out button is a hint; without this check a POST straight to
    // the endpoint would approve a skill that no agent has ever measured.
    // In a domain library an approved draft whose commit was never made is delivered again, as it is.
    const isRetry = LIBRARY_LAYOUT === 'domain' && candidate.status === 'approved' && !candidate.delivery?.commitSha;
    let approved = candidate;
    if (!isRetry) {
      const approval = approvalState(candidate);
      if (body?.reviewHash !== reviewHash(candidate)) {
        sendJson(res, 409, { error: 'The draft changed since you opened it. Read it again.', changed: true, approval });
        return;
      }
      const wantsWaiver = body.withoutAgentTest === true;
      const mayWaive = approval.checks.some((c) => c.waivable);
      if (wantsWaiver ? !mayWaive : !approval.canApprove) {
        const error = wantsWaiver && approval.canApprove
          ? 'an agent test has run for this skill, so approve it without a waiver'
          : 'this candidate does not meet the approval standard';
        sendJson(res, 409, { error, approval });
        return;
      }
      const { waiver, error } = wantsWaiver ? buildWaiver(body.reason) : {};
      if (error) throw new HttpError(400, error);
      approved = transition(candidate.id, 'approved', { ...(waiver ? { approval: waiver } : {}), ...(candidate.returnedToReview ? { returnedToReview: null } : {}) });
      if (waiver) recordAudit('candidate-approved-without-agent-test', { candidateId: candidate.id, skillName: candidate.skillName, reason: waiver.reason });
    }

    let branch = null;
    let branchError = null;
    let prUrl = null;
    let prError = null;
    try {
      const updated = await pushCandidateBranch(candidate.id, { candidate: approved });
      branch = updated.delivery ?? null;
    } catch (err) {
      branchError = err.message;
    }
    // Opening the PR here is a setting (delivery.openPrOnApprove); off, the PR waits for Open PR.
    // A PR that fails to open leaves the approval in place, the same way a failed push does.
    const { getConfig } = await import('../../lib/config.mjs');
    if (getConfig().delivery?.openPrOnApprove === true && branch?.pushed) {
      try {
        prUrl = (await openPullRequest(candidate.id)).delivery?.prUrl ?? null;
      } catch (err) {
        prError = err.message;
      }
    }

    // Read again: a draft made from an outdated copy goes back to awaiting_review.
    const after = getCandidate(candidate.id);
    sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: after.status });
    sendJson(res, 200, { candidate: after, branch, branchError, prUrl, prError });
  });

  router.post('/api/candidates/:id/pr', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    const { openPullRequest, DeliveryBlockedError } = await import('../../lib/merge.mjs');
    try {
      const updated = await openPullRequest(candidate.id);
      sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: updated.status });
      sendJson(res, 200, { candidate: updated, prUrl: updated.delivery?.prUrl ?? null });
    } catch (err) {
      // A blocked delivery is a 409 (the request was understood, the state does not allow it) —
      // not a 500, and not a silent success with no PR.
      if (err instanceof DeliveryBlockedError) { sendJson(res, 409, { error: err.message }); return; }
      throw err;
    }
  });

  /**
   * Reject with a REASON from a fixed list (lib/rejections.mjs) and an optional note. The reason
   * decides what happens next — whether near-copies may be drafted again, and whether the next
   * similar draft is told why this one failed. A bare `{ reason: "text" }` (the old shape) is kept
   * working as "Other" with that text as the note.
   */
  router.post('/api/candidates/:id/reject', async (req, res, { params }) => {
    const body = await readJsonBody(req);
    const { buildRejection } = await import('../../lib/rejections.mjs');
    const { skillDescription } = await import('../../lib/library-eval.mjs');
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (candidate.status !== 'awaiting_review') throw new HttpError(409, `cannot reject a candidate in status "${candidate.status}"`);
    const staged = readText(join(stagingSkillDir(candidate.id, candidate.skillName), 'SKILL.md'), '');
    let rejection;
    try {
      rejection = buildRejection(
        body?.reasonCode ? { reasonCode: body.reasonCode, note: body.note } : { reasonCode: 'other', note: body?.reason },
        candidate, { description: skillDescription(staged) || null },
      );
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const updated = transition(candidate.id, 'rejected', { rejection, rejectionReason: rejection.note || rejection.reasonCode });
    recordAudit('candidate-rejected', { candidateId: candidate.id, reasonCode: rejection.reasonCode });
    sseHub?.publish('events', 'candidate-updated', { id: candidate.id, status: 'rejected' });
    sendJson(res, 200, { candidate: updated });
  });

  /** The reason list for the reject modal, and every rejection with what it currently does —
   *  including how often a report-only block "would have refused" a new cluster. */
  router.get('/api/rejections', async (req, res) => {
    const { REJECT_REASONS, listRejections, rejectionPolicy } = await import('../../lib/rejections.mjs');
    const { getConfig } = await import('../../lib/config.mjs');
    const { readAudit } = await import('../../lib/audit.mjs');
    const policy = rejectionPolicy(getConfig());
    const matches = {};
    try {
      for (const e of readAudit({ action: 'rejection-match' })) {
        const k = e.rejectedCandidateId;
        if (!k) continue;
        matches[k] = matches[k] ?? { wouldHaveRefused: 0, refused: 0, lastClusterId: null };
        if (e.enforced) matches[k].refused += 1; else matches[k].wouldHaveRefused += 1;
        matches[k].lastClusterId = e.clusterId;
      }
    } catch { /* an unreadable audit log leaves the counts empty, never invented */ }
    sendJson(res, 200, {
      reasons: REJECT_REASONS,
      policy,
      rejections: listRejections({ policy }).map((r) => ({ ...r, matches: matches[r.candidateId] ?? null })),
    });
  });

  /** Lift a rejection's block: near-copies may be drafted again. The rejection itself stays on
   *  record — lifting undoes its EFFECT, not the fact that a reviewer said no. */
  router.post('/api/rejections/:id/lift', async (req, res, { params }) => {
    const candidate = notFoundIfMissing(getCandidate(params.id), params.id);
    if (candidate.status !== 'rejected' || !candidate.rejection) throw new HttpError(409, 'not a rejection with a recorded reason');
    const updated = updateCandidate(candidate.id, { rejection: { ...candidate.rejection, lifted: { at: new Date().toISOString() } } });
    recordAudit('rejection-lifted', { candidateId: candidate.id, reasonCode: candidate.rejection.reasonCode });
    sendJson(res, 200, { candidate: updated });
  });

  router.post('/api/candidates/:id/gates', async (req, res, { params }) => {
    notFoundIfMissing(getCandidate(params.id), params.id);
    const updated = await reRunGatesForCandidate(params.id);
    sseHub?.publish('events', 'candidate-updated', { id: params.id, status: updated.status });
    sendJson(res, 200, { candidate: updated });
  });
}
