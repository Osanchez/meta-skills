/**
 * skill-checks.mjs — re-run ONE check against what is on disk right now.
 *
 * Everything on a skill's Tests tab is already computed live on every read, so the page has always
 * been current. What it could not do is answer the question somebody EDITING a skill actually has:
 * *I changed the file to fix this one check — did it work, and did anything else move?* Reloading
 * the whole page recomputes forty checks and shows forty verdicts with no before/after, so the
 * answer had to be found by eye.
 *
 * So each free check is addressable by id, can be re-run on its own, and its previous value is
 * kept. `runCheck` returns `{ previous, current, delta }`, and when there is no previous run it
 * says `previous: null` rather than showing a delta against a zero nobody measured.
 *
 * ONLY THE FREE TIERS ARE HERE. Structure gate, the rubric, the advisory checks, the safety scan, the
 * anti-patterns and calibration are all deterministic file reads — a re-run costs nothing and
 * cannot spend. Tier 3 is a live agent run and keeps its own confirm-and-queue path; a "re-run"
 * button that quietly spent money would be the same failure this system keeps writing down.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { skillDir, evalDirFor } from './skill-locator.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { advisoryChecks, qualityRubric, safetyGate, antiPatterns, estimateTokens } from './skill-eval.mjs';
import { discoverSkillTestsFor } from '../bench/lib/discover.mjs';
import { calibrationStatus } from '../bench/lib/calibrate.mjs';
import { scoreSkill } from '../tooling/judge-skills.mjs';
import { checkTerm } from './remediation.mjs';

const RUNS_PATH = join(STATE_DIR, 'skill-check-runs.json');

/**
 * Groups, in the order the Tests tab shows them. `scale` says how to read `value`:
 *   - `binary`  — pass/fail; `value` is 0 or 1 and `max` is 1
 *   - `points`  — `value` of `max` points (Structure gate weights, rubric 0-2)
 * A caller must never have to guess whether 1 means "one point" or "passed".
 */
export const CHECK_GROUPS = {
  structure: { label: 'Structure', scale: 'points' },
  rubric: { label: 'Advisory rubric', scale: 'points' },
  advisory: { label: 'Advisory checks', scale: 'binary' },
  safety: { label: 'Safety scan', scale: 'binary' },
  antiPattern: { label: 'Anti-patterns', scale: 'binary' },
  calibration: { label: 'Tests & calibration', scale: 'binary' },
};

function skillDirOf(name) {
  const dir = skillDir(name);
  if (!dir) throw new Error(`no such skill: ${name}`);
  return dir;
}

/**
 * Compute every re-runnable check for one skill, from disk.
 *
 * Returns a flat list of `{ id, group, label, value, max, pass, detail, how, fix }` so one shape
 * covers a Structure gate weight, a 0-2 rubric criterion and a boolean scan. `pass` is derived, never
 * stored twice: a points check passes at full marks, and a partial is neither pass nor fail.
 */
export function computeChecks(name) {
  const dir = skillDirOf(name);
  const content = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const evals = evalDirFor(dir);
  const tests = discoverSkillTestsFor(evals);
  const out = [];
  const push = (row) => {
    const t = checkTerm(row.id);
    out.push({ ...row, how: t?.how ?? null, fix: t?.fix ?? null });
  };

  // Structure gate — weighted structural checks. Computed live, same call the detail route uses.
  try {
    const live = scoreSkill(name, content, { skillDir: dir });
    for (const c of live.checks || []) {
      push({
        id: c.id, group: 'structure', label: c.label,
        value: c.pass ? (c.weight ?? 0) : 0, max: c.weight ?? 0, pass: Boolean(c.pass),
      });
    }
  } catch (err) {
    // A broken scorer is reported, never rendered as a corpus of failures.
    push({ id: 'structure.unavailable', group: 'structure', label: 'Structure could not be scored',
      value: null, max: null, pass: null, detail: err.message });
  }

  // The 0-2 rubric. `approximate` rides along — a proxy must not read as a measurement.
  const rubric = qualityRubric(content, { tests });
  for (const c of rubric.criteria) {
    push({
      id: c.id, group: 'rubric', label: c.label,
      value: c.score, max: 2, pass: c.score === 2, approximate: Boolean(c.approximate),
      detail: c.score === 2 ? null : c.score === 1 ? 'partial credit' : null,
    });
  }

  // Advisory pass/fail checks, budget included.
  const advisory = advisoryChecks(content);
  for (const r of advisory.rows) {
    push({
      id: r.id, group: 'advisory', label: r.label,
      value: r.pass === null ? null : (r.pass ? 1 : 0), max: 1, pass: r.pass,
      detail: r.id.startsWith('budget.') ? `${estimateTokens(content)} tokens` : (r.hint ?? null),
    });
  }

  // Safety. One row per rule that fired, plus the clean verdict — an empty list is a RESULT here,
  // not an absence, so it renders as a row rather than as nothing.
  const safety = safetyGate(content);
  push({
    id: 'safety.scan', group: 'safety', label: 'No blocking safety pattern matched',
    value: safety.pass ? 1 : 0, max: 1, pass: safety.pass,
    detail: safety.blocking.length ? safety.blocking.map((b) => b.label).join(' · ')
      : safety.warnings.length ? `${safety.warnings.length} warning(s): ${safety.warnings.map((w) => w.label).join(' · ')}`
        : null,
  });

  // Anti-patterns are findings: a match is the failure, so no match is the pass.
  const anti = antiPatterns(content);
  push({
    id: 'anti.scan', group: 'antiPattern', label: 'No anti-pattern matched',
    value: anti.length ? 0 : 1, max: 1, pass: anti.length === 0,
    detail: anti.length ? anti.map((a) => a.label).join(' · ') : null,
  });

  // Calibration — does this skill's own test tell a right answer from a wrong one?
  // A test that cannot be read is said to be unreadable: it must not look like a skill with no tests.
  let cal = null;
  let unreadable = tests.errors.length ? tests.errors.join(' · ') : null;
  let failed = false;
  try { cal = calibrationStatus(tests.specs, evals); } catch (err) { failed = true; unreadable = err.message; }
  const allCalibrated = Boolean(cal?.allCalibrated) && !unreadable;
  push({
    id: 'tests.calibrated', group: 'calibration', label: 'Every shipped test is calibrated',
    value: failed ? null : allCalibrated ? 1 : 0, max: 1,
    pass: failed || (!cal && !unreadable) ? null : allCalibrated,
    detail: unreadable ? `could not be read: ${unreadable}`
      : !cal ? 'no tests to calibrate'
        : `${cal.calibrated} of ${cal.total} calibrated`,
  });

  return out;
}

/** The stored history of single-check runs: `{ [skill]: { [checkId]: { value, pass, at } } }`. */
function loadRuns() {
  return readJson(RUNS_PATH) ?? {};
}

/**
 * Re-run one check and report it against the last time it was run.
 *
 * `previous` is null on the first run of a check, and the caller must render that as "first run"
 * rather than as an unchanged result — a delta of zero against a value nobody measured is exactly
 * the "absence read as a result" failure this codebase keeps finding.
 */
export function runCheck(name, checkId) {
  const rows = computeChecks(name);
  const current = rows.find((r) => r.id === checkId);
  if (!current) throw new Error(`no such check: ${checkId}`);

  const runs = loadRuns();
  const previous = runs[name]?.[checkId] ?? null;
  const at = new Date().toISOString();
  runs[name] = { ...(runs[name] ?? {}), [checkId]: { value: current.value, pass: current.pass, at } };
  writeJsonAtomic(RUNS_PATH, runs);

  const delta = previous && typeof previous.value === 'number' && typeof current.value === 'number'
    ? current.value - previous.value
    : null;

  return {
    check: { ...current, at },
    previous,
    // null means "not comparable" — a first run, or a check whose value is not a number.
    delta,
    changed: previous ? previous.value !== current.value || previous.pass !== current.pass : null,
  };
}

/** Re-run every check in one group — "re-check this whole gate" after an edit. */
export function runGroup(name, group) {
  if (!CHECK_GROUPS[group]) throw new Error(`no such check group: ${group}`);
  const results = computeChecks(name)
    .filter((r) => r.group === group)
    .map((r) => runCheck(name, r.id));
  return { group, results };
}

/** Every check plus the last time each was individually re-run. */
export function listChecks(name) {
  const runs = loadRuns()[name] ?? {};
  return {
    groups: CHECK_GROUPS,
    checks: computeChecks(name).map((c) => ({ ...c, lastRun: runs[c.id] ?? null })),
  };
}
