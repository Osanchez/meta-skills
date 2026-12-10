/**
 * discover.mjs — find and parse the per-skill test files under a skills directory.
 *
 * A skill's tests live beside it at `.ai-shared/skills/<skill>/tests/*.md` (versioned with the
 * skill, excluded from the installed package so the grading rubric never ships into the agent's
 * own ~/.claude/skills). This is the one place that enumerates them, so the eval report and the
 * future A/B runner discover the same set and cannot drift.
 *
 * Returns, per skill that HAS a tests/ dir: { skill, specs, errors, files }. A file that fails to
 * parse contributes to `errors` (with its path) and is omitted from `specs` — never silently
 * dropped, because a malformed test that checks nothing is exactly the failure the whole system
 * exists to catch.
 */

import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { parseTestFile } from './test-spec.mjs';
import { parseContract } from './contract.mjs';

/** The single-file trajectory eval for an action/plan skill: `<skill>/eval-contract.md`, or null.
 *  Parse errors are returned (never thrown) so a caller reports them beside test-file errors. */
export function discoverContract(skillDir) {
  const path = join(skillDir, 'eval-contract.md');
  if (!existsSync(path)) return { contract: null, errors: [] };
  return parseContract(readFileSync(path, 'utf8'), { path });
}

/**
 * Parse a skill's VALIDATION EXAMPLE files under its tests/ dir — `<name>.example.md`, a known-good
 * example output the skill's result is validated against (the EFFECTIVENESS axis). These are not the
 * process eval — that is the single-file eval-contract.md. A `README.md` or `contract.md` beside
 * them is a human DOC and is skipped rather than parsed.
 */
const SKILL_TEST_DOCS = new Set(['README.md', 'contract.md']);
export function discoverSkillTestsFor(skillDir) {
  const testsDir = join(skillDir, 'tests');
  if (!existsSync(testsDir)) return { specs: [], errors: [], files: [] };
  const files = readdirSync(testsDir).filter((n) => n.endsWith('.md') && !SKILL_TEST_DOCS.has(n)).sort();
  const specs = [];
  const errors = [];
  for (const f of files) {
    const path = join(testsDir, f);
    const { spec, errors: errs } = parseTestFile(readFileSync(path, 'utf8'), {
      path, fallbackName: basename(basename(f, '.md'), '.example'),
    });
    if (!spec) { errors.push(...errs); continue; }
    // A probe belongs to the shared pool, never to a skill. Reported as an ERROR rather than
    // relocated or ignored: a second home for probes is a second thing to keep working, and the
    // skill hosting one is precisely the skill that could not then be measured against it.
    if (spec.kind === 'probe') {
      errors.push(`${path}: a \`kind: probe\` test may not live under a skill — probes belong to no `
        + 'skill and go in .ai-shared/probes/. Move it there.');
      continue;
    }
    specs.push(spec);
  }
  return { specs, errors, files };
}

/**
 * The shared REGRESSION PROBE pool — control tasks owned by no skill.
 *
 * A flat directory of `*.test.md`, each `kind: probe`. They are foreign to EVERY skill by
 * construction, which is the whole point: the previous layout forced a probe to live under some
 * skill's `tests/`, and `foreignTests` excludes a skill's own directory, so the host skill could
 * never be regression-tested against the probe it happened to store. That blind spot was an
 * artefact of file placement, not of the experiment.
 *
 * `owner` is reported as `null`. Callers that need a display name use `PROBE_OWNER`, never a skill
 * name — attributing a shared control task to a skill is what this layout exists to stop.
 *
 * A `kind: lift` file here is an ERROR, not a silent skip: a lift test's baseline fails by design,
 * so one sitting in the probe pool would be run as a foreign case whose metric is pinned to the
 * floor, and read as "no regression" forever.
 */
export function discoverProbes(probesDir, skillsDir = join(dirname(probesDir), 'skills')) {
  if (!existsSync(probesDir)) return { specs: [], errors: [], files: [] };
  // `targets` must name real skills. A typo would label a probe as aimed at a skill that does not
  // exist, and the skill it was really meant for would show no probe aimed at it.
  const knownSkills = existsSync(skillsDir)
    ? new Set(readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name))
    : null;
  const all = readdirSync(probesDir).filter((n) => n.endsWith('.md')).sort();
  const files = all.filter((n) => n.endsWith('.test.md'));
  const specs = [];
  const errors = [];
  // A stray .md is REPORTED, never skipped. Silently ignoring it is how a probe with a typo'd
  // filename becomes a control task nobody runs, while the pool still looks populated. README.md
  // is the one documented exception, since the pool needs somewhere to explain itself.
  for (const f of all) {
    if (f.endsWith('.test.md') || f === 'README.md') continue;
    errors.push(`${join(probesDir, f)}: probe files must be named <name>.test.md`);
  }
  for (const f of files) {
    const path = join(probesDir, f);
    const { spec, errors: errs } = parseTestFile(readFileSync(path, 'utf8'), {
      path, fallbackName: basename(f, ".test.md"),
    });
    if (!spec) { errors.push(...errs); continue; }
    if (spec.kind !== 'probe') {
      errors.push(`${path}: files in the probe pool must be \`kind: probe\` (found "${spec.kind}") — `
        + 'a lift test\'s baseline fails by design and cannot show regression');
      continue;
    }
    const unknown = knownSkills ? (spec.targets ?? []).filter((t) => !knownSkills.has(t)) : [];
    if (unknown.length) {
      errors.push(`${path}: targets names skill(s) that do not exist: ${unknown.join(', ')}`);
      continue;
    }
    specs.push(spec);
  }
  return { specs, errors, files };
}

/** Walk a skills root and parse every skill's tests. Skills with no tests/ dir are omitted. */
export function discoverSkillTests(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  const out = [];
  for (const d of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const skillDir = join(skillsDir, d.name);
    if (!existsSync(join(skillDir, 'tests'))) continue;
    out.push({ skill: d.name, ...discoverSkillTestsFor(skillDir) });
  }
  return out;
}
