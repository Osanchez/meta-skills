/**
 * skill-eval-log.mjs — the audit trail for Tier-3 skill evaluations.
 *
 * Why this exists: the per-skill runners were spending real agent runs and recording only a
 * pass/fail. `claude -p --output-format json` hands back tokens, cost, turns and duration on every
 * run, and the per-skill runners used to throw it away. An evaluation layer that cannot say what a measurement COST is missing half of
 * what it exists to report — efficiency is a stated non-negotiable alongside accuracy.
 *
 * Shape: one append-only JSONL, one row per event, grouped by `evalId`.
 *
 *   session  emitted when a run starts — carries the PLAN (how many trials are expected)
 *   trial    emitted as each trial completes — condition, outcome, tokens, cost, duration
 *   end      emitted when the run finishes or dies — carries how it ended
 *
 * The plan is written up front on purpose: it is what makes an in-flight run legible ("4 of 12")
 * and, more importantly, what makes an ABANDONED run legible. A log that only appends completed
 * trials cannot distinguish "finished, 4 trials" from "died after 4 of 12" — and the second one
 * silently reads as a smaller but valid measurement.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, readNdjson } from './store.mjs';
import { SKILL_EVAL_LOG_PATH } from './paths.mjs';

/**
 * The harness a session ran on. Newer rows stamp it on the session and on every trial; rows
 * written before the stamp carry none, and for those the trial's own `verification.json` (which
 * has carried `harness` for longer) is the only honest source. Read once per path, because the
 * Evals page reassembles every session on every request. Null when nothing says — the UI renders
 * that as unknown, never as the default harness.
 */
const harnessByResultDir = new Map();
function harnessFromResultDir(dir) {
  if (!dir) return null;
  if (!harnessByResultDir.has(dir)) {
    let h = null;
    try {
      const file = join(dir, 'verification.json');
      if (existsSync(file)) h = JSON.parse(readFileSync(file, 'utf8')).harness ?? null;
    } catch { /* unreadable => unknown */ }
    harnessByResultDir.set(dir, h);
  }
  return harnessByResultDir.get(dir);
}
export function sessionHarness(meta, trials) {
  if (meta?.harness) return meta.harness;
  const stamped = trials.find((t) => t.harness);
  if (stamped) return stamped.harness;
  for (const t of trials) {
    const h = harnessFromResultDir(t.resultDir);
    if (h) return h;
  }
  return null;
}

/**
 * Normalise the JSON `claude -p --output-format json` returns. Input tokens INCLUDE both cache
 * reads and cache creation — they are billed and they occupy the context window, so a "tokens"
 * figure that omits them understates the context cost this layer is meant to measure.
 */
export function parseClaudeUsage(d) {
  if (!d || typeof d !== 'object') return null;
  const u = d.usage || {};
  const cacheRead = u.cache_read_input_tokens || 0;
  const cacheCreation = u.cache_creation_input_tokens || 0;
  const input = (u.input_tokens || 0) + cacheRead + cacheCreation;
  const output = u.output_tokens || 0;
  return {
    input, output, total: input + output, cacheRead, cacheCreation,
    // null stays null: an unpriced run is unknown, never free (0 would read as zero spend).
    costUsd: typeof d.total_cost_usd === 'number' && Number.isFinite(d.total_cost_usd) ? d.total_cost_usd : null,
    turns: d.num_turns || 0,
    isError: !!d.is_error,
    sessionId: d.session_id || null,
  };
}

/** Append one record. Every row carries `evalId` so a session can be reassembled by grouping. */
export function appendEvalRecord(record, path = SKILL_EVAL_LOG_PATH) {
  appendLine(path, JSON.stringify(record));
  return record;
}

/**
 * Group the flat log into sessions, newest first.
 *
 * `status` is derived, not trusted: a session with an `end` row reports how it ended; one without
 * is `incomplete`, never `success`. A runner killed mid-suite writes no end row, and that MUST NOT
 * read as a completed measurement — same reason the readers elsewhere treat absence as unmeasured
 * rather than clean.
 */
export function readEvalSessions({ limit = 50, skill = null, path = SKILL_EVAL_LOG_PATH } = {}) {
  const rows = readNdjson(path) || [];
  const byId = new Map();
  for (const r of rows) {
    if (!r || !r.evalId) continue;
    if (!byId.has(r.evalId)) {
      byId.set(r.evalId, { evalId: r.evalId, trials: [], session: null, end: null });
    }
    const s = byId.get(r.evalId);
    if (r.event === 'session') s.session = r;
    else if (r.event === 'end') s.end = r;
    else if (r.event === 'trial') s.trials.push(r);
  }

  const sessions = [];
  for (const s of byId.values()) {
    const meta = s.session || {};
    if (skill && meta.skill !== skill) continue;
    const usable = s.trials.filter((t) => t.agentRan !== false);
    const sum = (f) => usable.reduce((a, t) => a + (f(t) || 0), 0);
    const planned = meta.plannedTrials ?? null;
    sessions.push({
      evalId: s.evalId,
      kind: meta.kind ?? null,
      skill: meta.skill ?? null,
      model: meta.model ?? null,
      harness: sessionHarness(meta, s.trials),
      startedAt: meta.ts ?? null,
      endedAt: s.end?.ts ?? null,
      // An unfinished session is `incomplete`. Never infer success from trial rows alone.
      status: s.end ? (s.end.status || 'unknown') : 'incomplete',
      plannedTrials: planned,
      completedTrials: s.trials.length,
      // Agent-free (--skip-agent) trials are plumbing checks; they are logged, but they are not a
      // measurement and must not contribute tokens, cost, or an outcome rate.
      measuredTrials: usable.length,
      progress: planned ? Math.min(1, s.trials.length / planned) : null,
      durationMs: sum((t) => t.durationMs),
      tokens: sum((t) => t.usage?.total),
      outputTokens: sum((t) => t.usage?.output),
      costUsd: sum((t) => t.usage?.costUsd),
      turns: sum((t) => t.usage?.turns),
      // Every skill that was actually installed for any trial in this session — the PROVEN set the
      // runner asserted, not the set it intended to install.
      skillsInvolved: [...new Set(s.trials.flatMap((t) => t.skillsInstalled || []))].sort(),
      cases: [...new Set(s.trials.map((t) => t.case).filter(Boolean))].sort(),
      trials: s.trials.sort((a, b) => String(a.ts).localeCompare(String(b.ts))),
      error: s.end?.error ?? null,
    });
  }

  sessions.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return sessions.slice(0, limit);
}

/**
 * Group sessions into ONE REPORT PER SKILL — the readable unit, since a wall of near-identical rows
 * for the same skill hides more than it shows.
 *
 * Grouped, deliberately NOT merged. Repeated runs of the same runner on the same skill are separate
 * experiments: they cover different case sets, at different sample sizes, on possibly different
 * models. Averaging them would produce one confident number describing no experiment that was
 * actually run — the same failure `readCondition` guards against when it excludes stale runs by
 * `evalId` instead of pooling them. So each half reports its LATEST run and keeps the rest listed.
 *
 * `latest` also skips runs that never invoked an agent (`--skip-agent` plumbing checks, and runs
 * that died before any trial). Those are recorded and counted, but a plumbing run must never become
 * the headline result — a live smoke once reported a confident "+0pp over 3 foreign cases" from
 * exactly that. When only plumbing runs exist, `latest` is null and `measuredRuns` is 0, which reads
 * as unmeasured rather than as a result.
 */
export function groupSessionsBySkill(sessions) {
  const bySkill = new Map();
  for (const s of sessions) {
    const key = s.skill || '(unknown)';
    if (!bySkill.has(key)) bySkill.set(key, []);
    bySkill.get(key).push(s);
  }

  const groups = [];
  for (const [skill, runs] of bySkill) {
    // Newest first, so "latest" is a lookup rather than a comparison.
    runs.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    const newestMeasured = (kind, harness = null) => runs.find((r) => r.kind === kind && r.measuredTrials > 0
      && (!harness || (r.harness ?? 'unknown-harness') === harness)) ?? null;
    const sum = (f) => runs.reduce((a, r) => a + (f(r) || 0), 0);
    // Every harness that has run this skill, each with ITS OWN latest half. `latest` stays the
    // newest overall; this is what lets a reader see that Kiro and Claude measured the same skill
    // differently instead of only whichever ran last.
    const harnesses = [...new Set(runs.map((r) => r.harness ?? 'unknown-harness'))].sort();
    const latestByHarness = Object.fromEntries(harnesses.map((h) => [h, {
      lift: newestMeasured('lift', h), regression: newestMeasured('regression', h),
    }]));
    groups.push({
      skill,
      runs,
      runCount: runs.length,
      // Runs that actually invoked an agent. The gap between this and runCount is what makes a
      // suite of plumbing checks visibly not a measurement.
      measuredRuns: runs.filter((r) => r.measuredTrials > 0).length,
      latest: { lift: newestMeasured('lift'), regression: newestMeasured('regression') },
      harnesses,
      latestByHarness,
      lastRunAt: runs[0]?.startedAt ?? null,
      incomplete: runs.filter((r) => r.status === 'incomplete').length,
      tokens: sum((r) => r.tokens),
      costUsd: sum((r) => r.costUsd),
      trials: sum((r) => r.completedTrials),
      measuredTrials: sum((r) => r.measuredTrials),
    });
  }
  groups.sort((a, b) => String(b.lastRunAt).localeCompare(String(a.lastRunAt)));
  return groups;
}

/** Deterministic, sortable id. The caller supplies the timestamp — bench scripts must stay pure. */
export function makeEvalId(kind, skill, iso) {
  return `${kind}-${skill}-${iso.replace(/[:.]/g, '-')}`;
}
