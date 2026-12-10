/**
 * routes/metrics.mjs — read-only dashboard data, derived entirely from CAPTURED SESSIONS. No
 * dependency on the context MCP: task facets come from each session's transcript
 * (lib/session-facets.mjs), and the pipeline no longer reads MCP calls out of the capture log.
 */

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sendJson, HttpError } from '../http-util.mjs';
import { readNdjson, listDir, readJson } from '../../lib/store.mjs';
import { DROPPED_LOG_PATH, REPO_ROOT, SESSIONS_FINALIZED_DIR, AI_SHARED_DIR, SKILLS_DIR } from '../../lib/paths.mjs';
import { loadFinalizedSessions } from '../../lib/cluster.mjs';
import { listCandidates } from '../../lib/candidates.mjs';
import { detectDeadSkills } from '../../lib/context-signals.mjs';
import { detectUnservedWork } from '../../lib/unserved-work.mjs';
import { classifySession } from '../../classification/classify.mjs';
import { sessionBlurb } from '../../lib/session-blurb.mjs';
import { evalRunReason, partitionRealSessions, describeExclusion } from '../../lib/session-provenance.mjs';
import { extractFrontmatter } from '../../tooling/judge-skills.mjs';
import { combinedScore } from '../../lib/skill-score.mjs';
import { runGates } from '../../lib/gates.mjs';
import { readTier3Result } from '../../lib/skill-eval.mjs';

const SKILL_SCORES_PATH = join(AI_SHARED_DIR, 'generated', 'skill-scores.json');

function windowCutoffIso(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

export function registerMetricsRoutes(router) {
  router.get('/api/metrics/summary', async (req, res, { query }) => {
    const windowDays = Number(query.window?.replace('d', '')) || 30;
    const cutoff = windowCutoffIso(windowDays);
    const sessions = await loadFinalizedSessions();
    const dropped = readNdjson(DROPPED_LOG_PATH);
    const candidatesByStatus = {};
    for (const c of listCandidates()) candidatesByStatus[c.status] = (candidatesByStatus[c.status] || 0) + 1;

    sendJson(res, 200, {
      windowDays,
      // Split by REASON. Reported as one "dropped (redaction)" number, these read as 244 redaction
      // failures — but half are path-policy exclusions (node_modules, dist/, *.log: noise and size
      // filters, working exactly as intended and nothing to do with secrets), and they are STEPS,
      // not sessions. Conflating the two made a working filter look like a broken scrubber.
      sessions: {
        finalizedCount: sessions.length,
        droppedCount: dropped.length,
        droppedSteps: dropped.length,
        droppedSessions: new Set(dropped.map((d) => d.sessionId)).size,
        droppedByReason: dropped.reduce((acc, d) => {
          const r = d.reason || 'unknown';
          acc[r] = (acc[r] || 0) + 1;
          return acc;
        }, {}),
        droppedByRule: dropped.reduce((acc, d) => {
          for (const id of d.ruleIds || []) acc[id] = (acc[id] || 0) + 1;
          return acc;
        }, {}),
      },
      candidatesByStatus,
    });
  });

  router.get('/api/metrics/classification', async (req, res, { query }) => {
    const windowDays = Number(query.window?.replace('d', '')) || 30;
    const cutoff = windowCutoffIso(windowDays);
    // The full three-axis classification of every captured session (classification/classify.mjs):
    // what kind of work, which subsystems, which repos. No MCP involved.
    const sessions = (await loadFinalizedSessions())
      .filter((sess) => (sess.finalizedAt || sess.endedAt || '') >= cutoff);

    const workTypes = {};
    const areas = {};   // keyed by "area" or "area/subArea"
    const repos = {};
    for (const sess of sessions) {
      const c = classifySession(sess);
      workTypes[c.workType.type] = (workTypes[c.workType.type] || 0) + 1;
      // A session counts once per distinct area it touched; the sub-area sharpens the label.
      for (const fa of c.featureAreas) {
        const key = fa.subArea ? `${fa.area}/${fa.subArea}` : fa.area;
        areas[key] = (areas[key] || 0) + 1;
      }
      for (const r of [c.repos.anchor, ...c.repos.related].filter(Boolean)) repos[r] = (repos[r] || 0) + 1;
    }
    const rank = (obj, keyName) => Object.entries(obj)
      .sort(([, a], [, b]) => b - a).map(([k, count]) => ({ [keyName]: k, count }));

    sendJson(res, 200, {
      windowDays,
      sessionsConsidered: sessions.length,
      workTypes: rank(workTypes, 'workType'),
      featureAreas: rank(areas, 'area'),
      repos: rank(repos, 'repo'),
      source: 'derived',
    });
  });

  /**
   * Explain ONE unserved-work row: what it is, the sessions behind it, and the verdict that was
   * reached on it.
   *
   * The old `/api/metrics/gap/:id` served a `caveats` array — four sentences of prose recited
   * identically on every row, saying that an area is a bucket and that a gap is a signal. Every one
   * of those caveats is now a DECIDED fact carried on the row (`verdict`, `reasons`,
   * `coveringSkills`, `attributableSessions`), so the prose is gone. A reason that fired names the
   * sessions it fired on; a reason that did not is simply absent, which is the difference between
   * a finding and a disclaimer.
   */
  router.get('/api/metrics/unserved/:id', async (req, res, { params }) => {
    const sessions = await loadFinalizedSessions();
    const { rows, corpus } = detectUnservedWork(sessions);
    const row = rows.find((r) => r.id === params.id);
    if (!row) throw new HttpError(404, `no such unserved-work row: ${params.id}`);

    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    // The EVIDENCE, one row per session. Title and ticket are the human-written ground truth
    // resolved at capture; a session with neither shows its prompt rather than an invented summary.
    const evidence = row.sessionIds.map((id) => {
      const s = byId.get(id);
      return {
        sessionId: id,
        title: s?.title ?? null,
        // THE TASK, verbatim from the UserPromptSubmit hook. `title` is only set when a session
        // resolved to a Jira ticket or PR, which most do not.
        prompt: s?.prompt ?? null,
        ticket: s?.ticket ?? null,
        prNumber: s?.prNumber ?? null,
        outcome: s?.outcome ?? 'unknown',
        finalizedAt: s?.finalizedAt ?? null,
        repoName: s?.repoName ?? null,
        source: s?.source ?? null,
        toolsUsed: [...new Set((s?.steps ?? []).map((x) => x.tool_name).filter(Boolean))].sort().slice(0, 8),
        stepCount: s?.stepCount ?? null,
      };
    });

    // Whether anything has already been done about it. Without this the same row reads as untouched
    // forever, even after someone authored a skill from it.
    const { listCandidates: allCandidates } = await import('../../lib/candidates.mjs');
    const related = allCandidates().filter((c) => (c.sourceSessionIds ?? []).some((id) => row.sessionIds.includes(id)))
      .map((c) => ({ id: c.id, skillName: c.skillName, status: c.status }));

    sendJson(res, 200, {
      row,
      evidence,
      related,
      successes: evidence.filter((e) => e.outcome === 'success').length,
      corpus,
    });
  });

  router.get('/api/metrics/skills', async (req, res) => {
    const scores = existsSync(SKILL_SCORES_PATH) ? JSON.parse(readFileSync(SKILL_SCORES_PATH, 'utf8')) : {};
    const names = existsSync(SKILLS_DIR)
      ? readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
      : Object.keys(scores);

    // Computed per request. It is free — no agent, no model, just re-reading files — and a cached
    // quality number is how the dashboard came to disagree with every other page in the app.
    const live = new Map();
    for (const name of names) {
      try {
        const dir = join(SKILLS_DIR, name);
        live.set(name, combinedScore(await runGates(dir, name), readTier3Result(name)));
      } catch { /* an unreadable skill reports null rather than a fabricated score */ }
    }

    const skills = names.map((name) => {
      const s = scores[name] || {};
      const skillMdPath = join(SKILLS_DIR, name, 'SKILL.md');
      let description = '';
      let category = 'general';
      let tags = [];
      let lastReviewed = null;
      if (existsSync(skillMdPath)) {
        const fm = extractFrontmatter(readFileSync(skillMdPath, 'utf8'));
        const sp = fm.metadata?.skillport || {};
        description = fm.description || '';
        category = sp.category || 'general';
        tags = Array.isArray(sp.tags) ? sp.tags : [];
        lastReviewed = sp.lastReviewed || null;
      }
      return {
        name,
        // The COMBINED score, computed live. This used to serve `skill-scores.json` — a cached
        // Structure gate snapshot that averaged 99.5 and was days stale — so the dashboard reported the
        // library as near-perfect while 32 of 36 skills had no test and nothing had been measured.
        // Two problems at once: the wrong question, and an answer nobody had recomputed.
        score: live.get(name)?.score ?? null,
        combined: live.get(name) ?? null,
        // Kept, clearly named, as ONE component of the above rather than as the headline.
        structureScore: s.score ?? null,
        scoredAt: s.scoredAt ?? null,
        breakdown: s.breakdown ?? [],
        notes: s.notes ?? [],
        description,
        category,
        tags,
        lastReviewed,
      };
    });
    skills.sort((a, b) => (a.score ?? -1) - (b.score ?? -1));
    sendJson(res, 200, { skills });
  });

  router.get('/api/metrics/dead', async (req, res, { query }) => {
    const kind = query.kind || 'all';
    const sessions = await loadFinalizedSessions();
    const result = {};
    if (kind === 'all' || kind === 'skills') result.deadSkills = detectDeadSkills(sessions);
    if (kind === 'all' || kind === 'unservedWork') result.unservedWork = detectUnservedWork(sessions);
    sendJson(res, 200, result);
  });

  router.get('/api/metrics/sessions', async (req, res, { query }) => {
    const windowDays = Number(query.window?.replace('d', '')) || 30;
    const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
    const allSessions = await loadFinalizedSessions();
    const sessions = allSessions.filter((s) => new Date(s.finalizedAt).getTime() >= cutoff);
    const byOutcome = {};
    for (const s of sessions) byOutcome[s.outcome] = (byOutcome[s.outcome] || 0) + 1;
    sendJson(res, 200, { windowDays, total: sessions.length, byOutcome });
  });

  /** Recent captured sessions, each with its three-axis classification and WHY it did or did not
   *  advance to a skill candidate — the "dive deeper" data behind the Review page's Sessions tab.
   *  Also returns the redaction-dropped sessions (which never became a capture at all). */
  router.get('/api/sessions', async (req, res, { query }) => {
    const limit = Number(query.limit) || 40;
    const all = (await loadFinalizedSessions())
      .sort((a, b) => (b.finalizedAt || '').localeCompare(a.finalizedAt || ''))
      .slice(0, limit);

    // Every real session feeds clustering; there is no outcome gate. The only exclusion is the
    // pipeline's own Tier-3 eval runs. Subagent sessions are folded into their parent by
    // loadFinalizedSessions, so they never appear here as sessions of their own.
    const advanceReason = (sess) => {
      const evalRun = evalRunReason(sess);
      if (evalRun) {
        return {
          advanced: false,
          reason: evalRun.inferred
            ? `Left out of grouping. This looks like a Tier-3 test run (${evalRun.reason}) and not a developer's work. That is a guess from the record's shape; new sessions are labelled when they are recorded.`
            : 'Left out of grouping. It was recorded inside a Tier-3 test run, so it is the app testing itself.',
        };
      }
      const subs = sess.subagentSessionIds?.length || 0;
      return {
        advanced: true,
        reason: subs
          ? `Used for grouping, with ${subs} subagent session${subs === 1 ? '' : 's'} merged in where ${subs === 1 ? 'it was' : 'they were'} started.`
          : 'Used for grouping.',
      };
    };

    const sessions = all.map((sess) => {
      const c = classifySession(sess);
      const { advanced, reason } = advanceReason(sess);
      const { blurb, tickets, commits } = sessionBlurb(sess, c);
      const evalRun = evalRunReason(sess);
      return {
        blurb,
        source: sess.source || 'claude',
        // Captured, kept and shown — but excluded from clustering and gap detection. See
        // session-provenance.mjs: these are the pipeline's own Tier-3 runs.
        evalRun: evalRun ? { reason: evalRun.reason, inferred: evalRun.inferred } : null,
        title: sess.title || null,
        description: sess.description || null,
        ticket: sess.ticket || null,
        prNumber: sess.prNumber || null,
        prUrl: sess.prUrl || null,
        pending: !sess.contextResolvedAt,
        tickets,
        commitCount: commits.length,
        sessionId: sess.sessionId,
        repoName: sess.repoName,
        startedAt: sess.startedAt,
        finalizedAt: sess.finalizedAt,
        endReason: sess.endReason,
        stepCount: sess.stepCount ?? (sess.steps || []).length,
        // The prompts a person typed in this session. Its turns are what relate one ask to the next;
        // the session id is the whole grouping — no outcome label is needed to make them one unit.
        promptCount: Array.isArray(sess.turns) && sess.turns.length
          ? sess.turns.length
          : (sess.promptBoundaries?.length || (sess.prompt ? 1 : 0)),
        subagentSessionIds: sess.subagentSessionIds || [],
        classification: c,
        advanced,
        reason,
      };
    });

    const dropped = readNdjson(DROPPED_LOG_PATH)
      .slice(-limit).reverse()
      .map((d) => ({ sessionId: d.sessionId, ts: d.ts, reason: d.reason, ruleIds: d.ruleIds || [] }));

    sendJson(res, 200, { sessions, dropped });
  });
}
