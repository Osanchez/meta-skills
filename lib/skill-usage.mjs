/**
 * skill-usage.mjs — per-skill usage + status, so the library can be ordered MOST-USED FIRST.
 *
 * Two facts about a skill are tracked, and they are kept apart on purpose because one is DERIVED and
 * the other is SET:
 *
 *   trigger_count / last_triggered_at   DERIVED from the real-session corpus, never a hand-kept
 *                                       counter. A counter that increments on an event double-counts
 *                                       on replay and cannot be rebuilt; deriving from
 *                                       `skillsUsedInSession` over `partitionRealSessions(...).real`
 *                                       is idempotent, rebuilds from scratch every time, and is
 *                                       correct BY CONSTRUCTION against the three rules the spec set:
 *                                         · counts only a real FIRE — a `Skill` tool call or an
 *                                           `openskills read <name>` bash command — never a file open
 *                                           or edit (those are not tool calls);
 *                                         · never an eval-harness run (provenance excludes them);
 *                                         · leaves a never-fired skill at 0 rather than inventing use.
 *                                       This IS the sanctioned backfill: "backfill only from real logs
 *                                       if they already exist" — the sessions ARE those logs.
 *
 *   status / last_eval_status / last_eval_at   SET by a person or by the harness, so they cannot be
 *                                       derived and must be stored. They live in state/skill-usage.json
 *                                       (runtime, gitignored), NOT in the skill's SKILL.md — the
 *                                       canonical files are read-only source of truth (see
 *                                       web/routes/skills.mjs) and every skill starts `draft`.
 *
 * type / mutation / testable come from the committed classification catalog
 * (skill-classification.json). A skill record is the join of the three sources.
 *
 * Nothing here writes a SKILL.md, pins anything automatically, or invents usage.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { METASKILLS_ROOT, STATE_DIR, SKILLS_DIR, SKILL_CLASSIFICATION_PATH } from './paths.mjs';
import { loadFinalizedSessions } from './cluster.mjs';
import { partitionRealSessions, describeExclusion } from './session-provenance.mjs';
import { skillsUsedInSession } from './context-signals.mjs';

export const SKILL_TYPES = ['artifact', 'action', 'preference', 'plan'];
export const SKILL_STATUSES = ['draft', 'pinned', 'parked'];
export const EVAL_STATUSES = ['none', 'pass', 'fail'];

const CLASSIFICATION_PATH = SKILL_CLASSIFICATION_PATH;
const USAGE_STORE_PATH = join(STATE_DIR, 'skill-usage.json');

/** The runtime defaults for a skill nobody has touched: draft, never evaluated. */
function defaultRecordState() {
  return { status: 'draft', last_eval_status: 'none', last_eval_at: null };
}

/* ── the three sources ─────────────────────────────────────────────────────── */

/** The committed classification catalog. Missing file is an ERROR, not an empty catalog — a silent
 *  empty catalog would type every skill as unknown and route the priority rule at nothing. */
export function readClassification() {
  if (!existsSync(CLASSIFICATION_PATH)) {
    throw new Error(`missing classification catalog: ${CLASSIFICATION_PATH} — run classification first`);
  }
  const doc = JSON.parse(readFileSync(CLASSIFICATION_PATH, 'utf8'));
  return doc.skills || {};
}

/** The canonical skill directory names — the set a record must exist for. */
export function canonicalSkills() {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
}

/** The mutable store: { [skill]: { status, last_eval_status, last_eval_at } }. Absent file -> {}. */
export function readUsageStore() {
  if (!existsSync(USAGE_STORE_PATH)) return {};
  try { return JSON.parse(readFileSync(USAGE_STORE_PATH, 'utf8')); } catch { return {}; }
}

export function writeUsageStore(store) {
  mkdirSync(dirname(USAGE_STORE_PATH), { recursive: true });
  writeFileSync(USAGE_STORE_PATH, JSON.stringify(store, null, 2) + '\n');
}

/**
 * Derive { [skill]: { trigger_count, last_triggered_at } } from the REAL-session corpus.
 * `trigger_count` is the number of distinct real sessions in which the skill fired (a session that
 * loads a skill twice is one use of it, not two), and `last_triggered_at` is the newest such
 * session's finalize time. Also returns the exclusion note so a caller can report what was held out.
 */
export async function deriveUsage(sessions = null) {
  const all = sessions ?? await loadFinalizedSessions();
  const { real, excluded } = partitionRealSessions(all);
  const usage = {};
  for (const s of real) {
    const at = s.finalizedAt || null;
    for (const name of skillsUsedInSession(s)) {
      const u = (usage[name] ??= { trigger_count: 0, last_triggered_at: null });
      u.trigger_count += 1;
      if (at && (!u.last_triggered_at || new Date(at) > new Date(u.last_triggered_at))) u.last_triggered_at = at;
    }
  }
  return { usage, realCount: real.length, excludedNote: describeExclusion(excluded) };
}

/* ── the joined record ─────────────────────────────────────────────────────── */

/**
 * One record per CANONICAL skill (plus any classified-but-removed skill, flagged), joining
 * classification + derived usage + stored state. `unclassifiedUsage` collects names that FIRED in
 * real sessions but are not canonical skills (global/anthropic skills, or a renamed skill) — kept
 * visible rather than dropped, so a rename does not silently zero a skill's history.
 */
export async function skillRecords(sessions = null) {
  const classification = readClassification();
  const store = readUsageStore();
  const { usage, realCount, excludedNote } = await deriveUsage(sessions);
  const canonical = new Set(canonicalSkills());

  const names = new Set([...canonical, ...Object.keys(classification)]);
  const records = [...names].sort().map((name) => {
    const cls = classification[name] || {};
    const u = usage[name] || { trigger_count: 0, last_triggered_at: null };
    const st = { ...defaultRecordState(), ...(store[name] || {}) };
    return {
      name,
      type: cls.type ?? null,
      mutation: cls.mutation ?? null,
      testable: cls.testable ?? null,
      note: cls.note ?? null,
      classified: name in classification,
      present: canonical.has(name),
      status: st.status,
      trigger_count: u.trigger_count,
      last_triggered_at: u.last_triggered_at,
      last_eval_status: st.last_eval_status,
      last_eval_at: st.last_eval_at,
    };
  });

  const classifiedOrCanonical = names;
  const unclassifiedUsage = Object.entries(usage)
    .filter(([n]) => !classifiedOrCanonical.has(n))
    .map(([name, u]) => ({ name, ...u }))
    .sort((a, b) => b.trigger_count - a.trigger_count);

  return { records, unclassifiedUsage, realCount, excludedNote };
}

/**
 * MOST-USED ordering: trigger_count desc, then last_triggered_at desc. Status is NOT a sort key —
 * "pinned skills stay visible but do not jump the draft backlog just because they are pinned." A
 * pinned skill sorts on its usage like any other; the draft-backlog report filters by status, it
 * does not reorder by it.
 */
export function mostUsed(records) {
  return [...records].sort((a, b) =>
    b.trigger_count - a.trigger_count
    || new Date(b.last_triggered_at || 0) - new Date(a.last_triggered_at || 0)
    || a.name.localeCompare(b.name));
}

/**
 * The report the spec asks for, plus the priority queue the "next skills to contract" rule reads.
 *   topUsedDrafts   status=draft, fired at least once, most-used first — the backlog.
 *   contractQueue   topUsedDrafts narrowed to type action|plan with mutation known — the actual
 *                   next-to-contract order after this pass.
 *   unused          trigger_count=0 — park or leave draft, no tests this pass.
 *   noEval          never evaluated — draft or not.
 */
export async function usageReport(sessions = null) {
  const { records, unclassifiedUsage, realCount, excludedNote } = await skillRecords(sessions);
  const ordered = mostUsed(records);
  const topUsedDrafts = ordered.filter((r) => r.status === 'draft' && r.trigger_count > 0);
  const contractQueue = topUsedDrafts.filter((r) => (r.type === 'action' || r.type === 'plan') && r.mutation !== null);
  const unused = ordered.filter((r) => r.trigger_count === 0);
  const noEval = ordered.filter((r) => r.last_eval_status === 'none');
  return { records: ordered, topUsedDrafts, contractQueue, unused, noEval, unclassifiedUsage, realCount, excludedNote };
}

/* ── the two setters (the only things that mutate the store) ────────────────── */

function updateRecord(name, patch) {
  const store = readUsageStore();
  store[name] = { ...defaultRecordState(), ...(store[name] || {}), ...patch };
  writeUsageStore(store);
  return store[name];
}

/** Set status. Validates against the closed set — a typo'd status would silently park a skill. */
export function setStatus(name, status) {
  if (!SKILL_STATUSES.includes(status)) {
    throw new Error(`invalid status "${status}" — expected one of: ${SKILL_STATUSES.join(', ')}`);
  }
  return updateRecord(name, { status });
}

/** Record an eval outcome. Called by the harness after a trajectory/artifact test runs; never
 *  auto-pins — status is left exactly as it was. */
export function setEvalResult(name, status, at = new Date().toISOString()) {
  if (!EVAL_STATUSES.includes(status)) {
    throw new Error(`invalid eval status "${status}" — expected one of: ${EVAL_STATUSES.join(', ')}`);
  }
  return updateRecord(name, { last_eval_status: status, last_eval_at: at });
}
