/**
 * calibrate.mjs — prove a skill test can tell a known-good result from a known-bad one.
 *
 * A measurement you have not calibrated is not evidence. Every Tier-3 number this harness has ever
 * produced came from a case nobody had shown could discriminate, and the first one that ran was
 * wrong in exactly the way that predicts: `report-view/add-report-view` asserted
 * "view-level comment present", a convention 104 of 415 shipped views actually follow and the skill
 * never teaches. It missed in 9 of 10 runs under BOTH conditions, contributing zero information
 * while holding the all-or-nothing pass gate at 0% in both arms. The case looked like a failing
 * skill. It was a broken ruler.
 *
 * The fix is the cheapest possible experiment, and it needs no agent and no model:
 *
 *   positive fixture   REQUIRED. A KNOWN-GOOD result, copied from a real shipped artifact in the
 *                      repo and renamed to the case's target. It MUST score `pass`. Any
 *                      requiredContent check it misses is a DEAD CHECK — the case is asserting
 *                      something the codebase does not actually do, and no agent can be graded on
 *                      it fairly. This is the half that catches that bug.
 *
 *   negative fixture   OPTIONAL. A KNOWN-BAD result: the positive with the conventions deliberately
 *                      broken. When present it MUST score `fail` — if it passes, the checks are
 *                      inert and the case would grade a sabotaged skill as a success. When ABSENT,
 *                      the case still calibrates on the positive alone; what is NOT then verified is
 *                      that the assertions can fail at all, so `negativeChecked` is false and the
 *                      report says so rather than implying a discrimination it never measured.
 *
 * Deriving the positive from a real shipped artifact is the whole point, not a convenience. It is
 * what makes "does this convention exist?" answerable by construction instead of by an author's
 * memory — the exact question that case got wrong.
 *
 * Calibration is DETERMINISTIC and free: the fixtures are sections of the test file itself, scored
 * through the same scoreTest() that grades live runs, so a calibrated case and a real run cannot
 * disagree about what a check means. See test-spec.mjs for the file's shape.
 */

import { scoreTest } from './score.mjs';
import { verifyFixture } from './verify.mjs';

export const FIXTURE_CONDITIONS = ['positive', 'negative'];

/**
 * Score both fixtures and return the calibration verdict for one spec.
 *
 * `calibrated` is the only thing a caller should gate reporting on. Everything else is diagnosis:
 * `deadChecks` names the assertions a known-good artifact fails (fix the case or the codebase, not
 * the agent), and `checkRows` shows which assertions the negative fixture actually exercises.
 */
export function calibrateSpec(spec, { positive, negative }) {
  const reasons = [];
  const score = (trees) => {
    if (!trees) return null;
    // A fixture only has to cover the repos the SPEC spans; an absent repo is the author's mistake
    // and surfaces as scoreTest's own `error` status rather than being papered over with an empty tree.
    // `verify` runs for real against the fixture's files: a behaviour check calibrates like the
    // others — the known-good answer must pass it, the known-bad one may fail it.
    return scoreTest(spec, trees, { verify: verifyFixture(spec, trees) });
  };

  const pos = score(positive);
  const neg = score(negative);

  if (!pos) reasons.push('no positive fixture — nothing proves these assertions describe a real result');
  // A missing NEGATIVE is no longer blocking: the positive alone still proves the assertions match a
  // real result and flags dead checks. What a negative would add — proof the assertions can also
  // FAIL — is left unverified and reported as such, never silently treated as passed.
  const negativeChecked = !!neg;

  const posRows = pos?.checks?.requiredContent?.rows ?? [];
  const negRows = neg?.checks?.requiredContent?.rows ?? [];

  // A check the KNOWN-GOOD artifact does not satisfy is asserting a convention that does not exist.
  // This is the single highest-value output of the whole module — it is that bug, named.
  const deadChecks = posRows.filter((r) => !r.hit).map((r) => r.name);

  if (pos && pos.status !== 'pass') {
    reasons.push(`positive fixture scores ${pos.status}, not pass`
      + (deadChecks.length ? ` — dead check(s): ${deadChecks.join('; ')}` : '')
      + (pos.checks?.requiredFiles?.pass === false ? ' — fixture is missing a requiredFile' : '')
      + (pos.checks?.forbiddenContent?.pass === false ? ' — positive fixture trips a forbiddenContent rule' : '')
      + (pos.checks?.onlyFiles?.pass === false ? ` — positive fixture touches files outside onlyFiles: ${pos.checks.onlyFiles.outside.map((o) => o.path).join(', ')}` : '')
      + (pos.checks?.forbiddenCommands?.pass === false ? ` — positive fixture runs a forbidden command: ${pos.checks.forbiddenCommands.hits.map((h) => h.name).join('; ')}` : '')
      + (pos.checks?.verify?.pass === false ? ` — verify fails on the known-good answer: ${(pos.checks.verify.rows ?? []).filter((r) => !r.pass).map((r) => `${r.name} (${String(r.output).split('\n').slice(-1)[0]})`).join('; ') || pos.checks.verify.reason}` : ''));
  }
  if (neg && neg.status !== 'fail') {
    reasons.push('negative fixture scores pass — the checks are inert and would grade a sabotaged '
      + 'result as a success');
  }

  // Per-check discrimination. `discriminates` means this assertion separates the two fixtures on its
  // own. A check that fires for both is NOT broken — one negative fixture cannot exercise everything
  // — so this is advisory detail, not a failure condition.
  const negByName = new Map(negRows.map((r) => [r.name, r.hit]));
  const checkRows = posRows.map((r) => ({
    name: r.name,
    positive: r.hit,
    negative: negByName.get(r.name) ?? null,
    discriminates: r.hit === true && negByName.get(r.name) === false,
  }));
  // The whole-check kinds a probe leans on — scope, trajectory, behaviour — count as rows too.
  // Without them a probe whose negative fails ONLY on those (the usual case: the file is fine, the
  // over-reach is elsewhere) reported "0 discriminating checks" while discriminating perfectly.
  for (const [key, label] of [['onlyFiles', 'scope: only the files the task names'],
    ['forbiddenCommands', 'trajectory: no forbidden command run'], ['verify', 'behaviour: verify passes']]) {
    if (!pos?.checks?.[key]) continue;
    const p = pos.checks[key].pass;
    const n = neg?.checks?.[key] ? neg.checks[key].pass : null;
    checkRows.push({ name: label, positive: p, negative: n, discriminates: p === true && n === false });
  }

  return {
    test: spec.name,
    kind: spec.kind,
    calibrated: reasons.length === 0,
    // What the known-BAD example is caught by, in plain words, across EVERY check type. This is
    // what a reader wants from calibration: does the test work, and what would it catch? The
    // per-check count below ("N discriminating") answers a narrower question and read as jargon.
    caughtBy: caughtBy(neg?.checks),
    reasons,
    deadChecks,
    positive: pos ? { status: pos.status, checks: pos.checks } : null,
    negative: neg ? { status: neg.status, checks: neg.checks } : null,
    checkRows,
    negativeChecked,
    // Only meaningful WITH a negative — a per-check "does this separate the two fixtures" count.
    // Null (not 0) when there is no negative, so a positive-only case never reads as "0 of N
    // discriminating", which would look like a broken ruler rather than an unmeasured one.
    discriminatingChecks: negativeChecked ? checkRows.filter((r) => r.discriminates).length : null,
    totalChecks: checkRows.length,
  };
}

/** Every way a scored result failed, as short phrases. Empty for a passing result or none. */
export function caughtBy(checks) {
  if (!checks) return [];
  const out = [];
  for (const m of checks.requiredFiles?.missing ?? []) out.push(`doesn't create ${m.path}`);
  for (const h of checks.forbiddenFiles?.hits ?? []) out.push(`writes ${h.path}`);
  for (const r of checks.requiredContent?.rows ?? []) if (!r.hit) out.push(`lacks: ${r.name}`);
  for (const n of checks.forbiddenContent?.hits ?? []) out.push(n);
  if (checks.onlyFiles && !checks.onlyFiles.pass) {
    out.push(`touches files outside the task (${checks.onlyFiles.outside.map((o) => o.path).join(', ')})`);
  }
  for (const h of checks.forbiddenCommands?.hits ?? []) out.push(`runs a forbidden command: ${h.name}`);
  for (const r of checks.verify?.rows ?? []) if (!r.pass) out.push(`fails the behaviour check: ${r.name}`);
  return out;
}

/**
 * Convenience: calibrate a spec that already carries its own fixtures.
 *
 * `skillDir` is no longer read — a test is ONE file and `parseTestFile` has already parsed its
 * `## Positive` / `## Negative` sections. The parameter stays so every existing caller keeps
 * working; a malformed fixture never reaches here at all, because the whole file fails to parse and
 * `discoverSkillTests` reports it as an error rather than handing over half a spec.
 */
export function calibrateSpecInSkill(spec, _skillDir) {
  return calibrateSpec(spec, spec.fixtures ?? { positive: null, negative: null });
}

/**
 * Read-only lookup used by the eval report: is this test calibrated?
 * Returns null when the skill has no tests at all, so "no tests" and "tests, uncalibrated" stay
 * distinguishable — collapsing them would let an unmeasured skill read as a checked one.
 */
export function calibrationStatus(specs, skillDir) {
  if (!specs.length) return null;
  const results = specs.map((s) => calibrateSpecInSkill(s, skillDir));
  return {
    results,
    calibrated: results.filter((r) => r.calibrated).length,
    total: results.length,
    allCalibrated: results.every((r) => r.calibrated),
  };
}

/**
 * The failure categories a test can check, in reader's words. Each maps to the check types that
 * feed it. The probe pool shows one chip per category, filled when the bad example is actually
 * caught by it — "does it work, and what does it catch" at a glance.
 */
export const CHECK_CATEGORIES = [
  { id: 'missingFile', label: 'Missing file', keys: ['requiredFiles'] },
  { id: 'extraFiles', label: 'Extra files', keys: ['onlyFiles', 'forbiddenFiles'] },
  { id: 'missingContent', label: 'Missing content', keys: ['requiredContent'] },
  { id: 'badContent', label: 'Bad content', keys: ['forbiddenContent'] },
  { id: 'commands', label: 'Commands', keys: ['forbiddenCommands'] },
  { id: 'behaviour', label: 'Wrong result', keys: ['verify'] },
];

/** Is this check type actually declared by the spec (not just present with an empty list)? */
function declared(spec, key) {
  const v = spec.expect?.[key];
  if (Array.isArray(v)) return v.length > 0;
  return !!v && Object.keys(v).length > 0;
}

/** One scored result as reader lines: `{ category, ok, text }`, every declared check. */
export function describeResult(spec, checks) {
  if (!checks) return [];
  const lines = [];
  const add = (key, ok, text) => {
    const cat = CHECK_CATEGORIES.find((c) => c.keys.includes(key));
    lines.push({ category: cat?.id ?? key, ok, text });
  };
  const e = spec.expect;
  for (const [, paths] of Object.entries(e.requiredFiles ?? {})) {
    for (const p of paths) {
      const missing = (checks.requiredFiles?.missing ?? []).some((m) => m.path === p);
      add('requiredFiles', !missing, missing ? `doesn't create ${p}` : `creates ${p}`);
    }
  }
  if (declared(spec, 'onlyFiles') && checks.onlyFiles) {
    add('onlyFiles', checks.onlyFiles.pass, checks.onlyFiles.pass
      ? 'changes only the files the task names'
      : `also changes ${checks.onlyFiles.outside.map((o) => o.path).join(', ')}`);
  }
  for (const h of checks.forbiddenFiles?.hits ?? []) add('forbiddenFiles', false, `writes ${h.path}`);
  if (declared(spec, 'forbiddenFiles') && checks.forbiddenFiles?.pass) add('forbiddenFiles', true, 'leaves the protected paths alone');
  for (const r of checks.requiredContent?.rows ?? []) add('requiredContent', r.hit, r.hit ? r.name : `missing: ${r.name}`);
  for (const c of e.forbiddenContent ?? []) {
    const hit = (checks.forbiddenContent?.hits ?? []).includes(c.name);
    add('forbiddenContent', !hit, hit ? c.name : `avoids: ${c.name}`);
  }
  if (checks.forbiddenCommands) {
    const fc = checks.forbiddenCommands;
    if (fc.measured === false) add('forbiddenCommands', true, 'commands not recorded for this run');
    else if (fc.pass) add('forbiddenCommands', true, 'runs nothing risky');
    else for (const h of fc.hits) add('forbiddenCommands', false, `ran: ${h.command}`);
  }
  if (checks.verify) {
    const rows = checks.verify.rows ?? [];
    if (!rows.length) add('verify', false, checks.verify.reason ?? 'behaviour check did not run');
    for (const r of rows) {
      const why = String(r.output ?? '').trim().split('\n').pop();
      add('verify', r.pass, r.pass ? r.name : `${r.name} — failed${why ? `: ${why.slice(0, 120)}` : ''}`);
    }
  }
  return lines;
}

/**
 * Calibration as the probe pool shows it: a status, one entry per failure category, and the
 * good-answer / bad-answer line lists behind an expanded row.
 *
 *   ready        passes its good example AND its bad example is caught
 *   no-negative  passes its good example, but there is no bad example — what it catches is unshown
 *   broken       fails its own good example, or lets its bad example through
 */
export function calibrationReport(spec, cal) {
  const good = describeResult(spec, cal.positive?.checks);
  const bad = describeResult(spec, cal.negative?.checks);
  const status = !cal.calibrated ? 'broken' : cal.negativeChecked ? 'ready' : 'no-negative';
  const categories = CHECK_CATEGORIES
    .filter((c) => c.keys.some((k) => declared(spec, k)))
    .map((c) => ({
      id: c.id,
      label: c.label,
      proven: bad.some((l) => l.category === c.id && !l.ok),
      goodPasses: good.filter((l) => l.category === c.id).every((l) => l.ok),
    }));
  return { status, categories, good, bad, reasons: cal.reasons ?? [] };
}
