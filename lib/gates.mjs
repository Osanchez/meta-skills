/**
 * gates.mjs — run every gate against a STAGED skill package directory and return a flat list
 * of red/green rows: Schema gate, References gate (referenced files resolve), Forbidden-strings gate (forbidden
 * vocabulary), the 11 Structure rubric checks, and one behavioral-eval row reporting `skipped`
 * (no task-replay harness exists yet).
 *
 * Reuses the real gates from scripts/ai/ rather than re-implementing them — same logic the
 * canonical `npm run ai:validate` / `npm run ai:sync` pipeline runs, just pointed at a staged
 * directory instead of .ai-shared/skills/<name>. This only works because those two modules
 * were made import-safe (guarded CLI entrypoint) as part of this same build.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIBRARY_LAYOUT } from './roots.mjs';
import { skillDir as locateSkill, evalDirFor } from './skill-locator.mjs';
import { checkLibraryRules, packageFiles, stagedHash } from './library-rules.mjs';
import { parseRequires, undeclared } from '../tooling/skill-requires.mjs';
import {
  validateSkillPackage, loadForbiddenStrings, scanForForbidden,
} from '../tooling/validate.mjs';
import { scoreSkill, PASSING_SCORE, RUBRIC } from '../tooling/judge-skills.mjs';
import { AI_SHARED_DIR, SKILLS_DIR, stagingSkillDir } from './paths.mjs';
import { evaluateSkill, readTier3Result } from './skill-eval.mjs';
import { findOverlaps, classifyRelationship, DUPLICATE_THRESHOLD, ONE_WAY_CONTAINMENT_SPLIT } from './skill-overlap.mjs';
import { compilePattern } from '../bench/lib/pattern.mjs';
import { skillDescription } from './library-eval.mjs';
import { getCandidate, transition, updateCandidate } from './candidates.mjs';
import { getConfig } from './config.mjs';
import { discoverSkillTestsFor, discoverContract } from '../bench/lib/discover.mjs';
import { calibrateContract, isScaffoldContract } from '../bench/lib/contract.mjs';

const FORBIDDEN_STRINGS_PATH = join(AI_SHARED_DIR, 'context', 'forbidden-strings.yaml'); // the library's own list

/** Skill-scoped analog of the repo-wide References gate (which checks repos.yaml/catalog references):
 *  every references/, assets/, or scripts/ path the skill body MENTIONS must actually exist
 *  in the staged package — catches an author citing a file it never wrote. */
function extractMentionedPackagePaths(body) {
  const re = /\b(references|assets|scripts)\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]+/g;
  return [...new Set(body.match(re) || [])];
}

function runReferencesGate(skillDir, content) {
  const body = content.replace(/^---[\s\S]*?---\n/, '');
  const mentioned = extractMentionedPackagePaths(body);
  const missing = mentioned.filter((rel) => !existsSync(join(skillDir, rel)));
  return {
    id: 'references',
    label: 'References — every file the skill points to under assets/, references/ or scripts/ exists',
    weight: null,
    pass: missing.length === 0,
    missing,
  };
}

function runForbiddenStringsGate(content) {
  const strings = loadForbiddenStrings(FORBIDDEN_STRINGS_PATH);
  const findings = scanForForbidden(content, strings);
  return {
    id: 'forbidden-strings',
    label: 'Forbidden strings — no names of retired systems or old architecture',
    weight: null,
    pass: findings.length === 0,
    findings: findings.map((f) => f.string),
  };
}

async function runSchemaGate(skillDir, name) {
  const result = await validateSkillPackage(skillDir, name);
  return {
    id: 'schema',
    label: 'Schema — SKILL.md exists, its frontmatter is valid, its name matches the folder, and it has no banned patterns',
    weight: null,
    pass: result.errors.length === 0,
    errors: result.errors,
  };
}

/**
 * requires — the skill's own statement of the keys, services, MCP servers and commands it needs.
 * Only a declaration that can not be read fails: it would look the same as declaring nothing. A key or
 * server the skill mentions but does not declare is a warning. Blocking for candidates only.
 */
function runRequiresGate(skillDir, content, blocking) {
  const { errors } = parseRequires(content);
  const scripts = packageFiles(skillDir).filter((f) => !f.symlink && f.rel.startsWith('scripts/')).map((f) => readFileSync(f.abs, 'utf8'));
  const missing = undeclared(content, scripts);
  const why = 'the skill mentions it but does not declare it';
  return {
    id: 'requires',
    label: 'Requirements — the keys, services, MCP servers and commands the skill declares can be read',
    weight: null,
    advisory: !blocking,
    pass: errors.length === 0,
    errors,
    warnings: [
      ...missing.env.map((label) => ({ label, why: `${why} in requires-env` })),
      ...missing.mcp.map((label) => ({ label, why: `${why} in requires-mcp` })),
    ],
  };
}

/** library-rules — a domain library's own rules, on the staged draft. Delivery checks them again. */
function runLibraryRulesGate(skillDir, name) {
  const { errors, warnings } = checkLibraryRules({ dir: skillDir, name });
  return {
    id: 'library-rules',
    label: 'Library rules — the skill meets the rules of the public library it goes to',
    weight: null,
    pass: errors.length === 0,
    errors,
    warnings: warnings.map((label) => ({ label, why: 'check that it may be public' })),
  };
}

/**
 * Tier 3: the empirical A/B. Reports a real result when `bench/run-skill-test.mjs` has been run for this
 * skill, and `skipped` — with the exact command to produce one — when it has not.
 *
 * This row stays ADVISORY. Lift is measured over a handful of runs per condition, which is too
 * small a sample to auto-reject on; and reporting "no result yet" as a failure would be false.
 */
export function behavioralEvalRow(name, tier3 = readTier3Result(name)) {
  if (!tier3) {
    return {
      id: 'behavioral-eval',
      label: 'Tier 3 — measured lift vs no skill',
      weight: null,
      advisory: true,
      pass: null,
      status: 'skipped',
      note: `No with-and-without comparison has run for this skill yet. Run one with: `
        + `node bench/run-skill-test.mjs ${name} (or from the skill's Tests tab in the hub)`,
    };
  }
  // Regression-only: the negative-transfer half ran, the lift half never did. Lift is unmeasured,
  // not failed — and reading the missing lift conditions as if present crashed every gate read.
  if (tier3.liftMeasured === false) {
    return {
      id: 'behavioral-eval',
      label: 'Tier 3 — measured lift vs no skill',
      weight: null,
      advisory: true,
      pass: null,
      status: 'skipped',
      tier3,
      note: tier3.agentFailure && !tier3.agentFailure.partial
        ? `the agent runs failed: ${tier3.agentFailure.error ?? 'unknown error'}`
        : 'Lift is not measured yet. Only the other test has run: whether the skill hurts tasks it was not written for.',
    };
  }
  const total = tier3.contentTotal ?? '?';
  return {
    id: 'behavioral-eval',
    label: `Tier 3 — lift ${tier3.lift > 0 ? '+' : ''}${tier3.lift?.toFixed(1) ?? '?'} of ${total}`
      + ` (${tier3.noskill.meanContentScore?.toFixed(1)} → ${tier3.skill.meanContentScore?.toFixed(1)},`
      + ` ${tier3.skill.runs} runs/condition)`,
    weight: null,
    advisory: true,
    pass: tier3.lift != null ? tier3.lift > 0 : null,
    tier3,
    note: tier3.regressionMeasured
      ? null
      : 'Lift only. Whether the skill hurts tasks it was not written for is not measured yet.',
  };
}

/**
 * absorbed-into — consolidate candidates only. VERIFIED, not declared: for every skill the draft
 * absorbs, (a) each `must_mention` pattern in its eval-contract matches the draft, and (b) the
 * absorbed body is contained in the draft at least `minContainment` (one-way, absorbed -> draft).
 * Blocking: archiving a skill whose content the umbrella does not carry would lose behaviour.
 * The failure names each uncovered skill. `coverage` lists the per-skill result for the review UI.
 */
function runAbsorbedIntoGate(content, absorbs, { skillsDir = SKILLS_DIR, minContainment }) {
  const coverage = [];
  for (const skill of absorbs) {
    const entry = { skill, mentionsMissing: [], containment: null, pass: false, reason: null };
    coverage.push(entry);
    const dir = locateSkill(skill, skillsDir);
    if (!dir) { entry.reason = 'the absorbed skill was not found in the library'; continue; }
    const mdPath = join(dir, 'SKILL.md');
    const evals = evalDirFor(dir);
    const { contract, errors } = discoverContract(evals);
    // A contract that exists but does not parse cannot be verified, so it must not pass silently.
    if (existsSync(join(evals, 'eval-contract.md')) && !contract) {
      entry.reason = `its eval-contract.md does not parse, so its must_mention checks cannot be verified (${errors[0] ?? 'unknown error'})`;
      continue;
    }
    for (const c of contract?.cases ?? []) {
      for (const pattern of c.must_mention ?? []) {
        let hit = false;
        try { hit = compilePattern(pattern).test(content); } catch { hit = false; }
        if (!hit && !entry.mentionsMissing.includes(pattern)) entry.mentionsMissing.push(pattern);
      }
    }
    entry.containment = classifyRelationship(content, readFileSync(mdPath, 'utf8')).otherInDraft;
    const reasons = [];
    if (entry.mentionsMissing.length) reasons.push(`the draft never matches: ${entry.mentionsMissing.join(', ')}`);
    if (entry.containment < minContainment) reasons.push(`only ${entry.containment} of its body is carried over (needs ${minContainment})`);
    entry.pass = reasons.length === 0;
    entry.reason = reasons.join('; ') || null;
  }
  const uncovered = coverage.filter((c) => !c.pass);
  return {
    id: 'absorbed-into',
    label: 'Absorbed into — the draft covers every skill it replaces',
    weight: null,
    pass: uncovered.length === 0,
    minContainment,
    coverage,
    findings: uncovered.map((c) => `${c.skill}: ${c.reason}`),
  };
}

/**
 * Run every gate against `skillDir` (a staged package directory containing SKILL.md).
 * Returns { name, rows, structureScore, passingScore, overallPass, evaluatedAt }.
 */
export async function runGates(skillDir, name, opts = {}) {
  // Taken first: a file edited while the checks run must not look checked.
  const hash = opts.candidateId ? stagedHash(skillDir) : null;
  const skillMdPath = join(skillDir, 'SKILL.md');
  const content = existsSync(skillMdPath) ? readFileSync(skillMdPath, 'utf8') : '';

  const schemaGate = await runSchemaGate(skillDir, name);
  const referencesGate = runReferencesGate(skillDir, content);
  const forbiddenStringsGate = runForbiddenStringsGate(content);
  const requiresGate = runRequiresGate(skillDir, content, Boolean(opts.requireTests));
  const libraryRulesGate = LIBRARY_LAYOUT === 'domain' && opts.requireTests ? runLibraryRulesGate(skillDir, name) : null;
  const evalsDir = evalDirFor(skillDir);

  const { score: structureScore, checks } = content
    ? scoreSkill(name, content, { skillDir })
    : { score: 0, checks: RUBRIC.map((r) => ({ ...r, pass: false })) };

  const structureRows = checks.map((c) => ({
    id: `structure.${c.id}`,
    label: `Structure — ${c.label}`,
    weight: c.weight,
    pass: c.pass,
  }));

  // SkillsBench tiers, ADVISORY: reported alongside the gates but deliberately excluded from
  // `overallPass`, so nothing that passes today starts failing. Measured against the live corpus
  // first: 30 of 35 existing skills exceed the token ceiling and 2 trip the safety tier on
  // legitimate documented local-dev steps (a `DROP DATABASE IF EXISTS` teardown, an nvm
  // `curl | bash`). Making any of these blocking before those are triaged would wedge the
  // pipeline on false positives. Promote a check to blocking only with that evidence in hand.
  // The rubric's `tested` criterion scores from the test files on disk, so it needs them handed in.
  // It was called without them here and at both /api/skills routes, which meant the criterion
  // scored 0 for EVERY skill in the library — including the ones whose tests Tests gate credits fifty
  // lines below, off the very same discovery call. The page and the per-check re-run button
  // therefore disagreed permanently: `computeChecks` passes tests and reported 2/2, the page
  // reported 0/2, and no amount of re-running could reconcile them because neither was wrong about
  // what it had been given. Discovery moves above this call so one result feeds both.
  const tests = discoverSkillTestsFor(evalsDir);
  const skillEval = evaluateSkill(name, content, { tests });
  const advisoryRows = [
    ...skillEval.advisory.rows.map((r) => ({
      id: `advisory.${r.id}`,
      label: `Advisory — ${r.label}`,
      weight: null,
      advisory: true,
      pass: r.pass,
      hint: r.hint ?? null,
    })),
    {
      id: 'advisory.rubric',
      label: `Advisory — quality rubric ${skillEval.rubric.total}/${skillEval.rubric.max} (needs ${skillEval.rubric.threshold})`,
      weight: null,
      advisory: true,
      pass: skillEval.rubric.pass,
      criteria: skillEval.rubric.criteria,
      approximateCriteria: skillEval.rubric.approximateCriteria,
    },
    {
      id: 'advisory.safety',
      label: 'Advisory — safety scan',
      weight: null,
      advisory: true,
      pass: skillEval.safety.pass,
      blocking: skillEval.safety.blocking,
      warnings: skillEval.safety.warnings,
    },
    {
      id: 'advisory.anti-patterns',
      label: 'Advisory — patterns known to make agents worse',
      weight: null,
      advisory: true,
      pass: skillEval.antiPatterns.length === 0,
      findings: skillEval.antiPatterns,
    },
  ];

  // Duplicate detection. Calibrated against the live corpus (see skill-overlap.mjs): real new
  // skills score <= 0.085 against their nearest neighbour, the highest LEGITIMATE pair in the whole
  // library is 0.426, and a verbatim duplicate is 1.000. So 0.6 sits in a wide empty band.
  //
  // Ships REPORT-ONLY. It is a new check, and the steering rule is that a new check lands advisory
  // first and proves it discriminates before it blocks — and one case is genuinely untested here: a
  // PARAPHRASED duplicate, same procedure in different words, which would score below a verbatim
  // copy by an unknown amount. Set `gates.duplicateOverlap.blocking` once that has a measurement.
  const dupConfig = getConfig().gates?.duplicateOverlap ?? {};
  const dupThreshold = dupConfig.threshold ?? DUPLICATE_THRESHOLD;
  const dupBlocking = dupConfig.blocking === true;
  let overlap = { nearest: null, matches: [], isDuplicate: false, threshold: dupThreshold, comparedAgainst: 0 };
  try {
    // `candidateId` excludes this draft's OWN staged copy from the comparison set. Without it a
    // candidate matched itself at 1.000 and every draft reported as a duplicate of itself — found
    // by running it against the two real pending candidates, not by reading the code.
    overlap = findOverlaps(name, skillDescription(content), {
      threshold: dupThreshold, excludeCandidateId: opts.candidateId, draftContent: content,
    });
  } catch { /* a corpus that cannot be read must not stop the gates from running */ }

  const prefix = dupBlocking ? 'Duplicate' : 'Advisory';
  const overlapRow = {
    id: dupBlocking ? 'duplicate' : 'advisory.duplicate',
    // A split is called a split, not a near-duplicate: a child extracted from a kitchen-sink skill
    // is the evolution this system is SUPPOSED to produce, and it passes — with a pointer to the
    // parent that should be healed to hand off to it.
    label: overlap.splitOf
      ? `${prefix} — looks like a piece split out of ${overlap.splitOf}. Consider a fix to ${overlap.splitOf} so it hands off to this skill`
      : overlap.nearest
        ? `${prefix} — nearest existing skill: ${overlap.nearest.skill} (${overlap.nearest.overlap})`
        : `${prefix} — no comparable skill in the library`,
    weight: null,
    advisory: !dupBlocking,
    pass: !overlap.isDuplicate,
    threshold: dupThreshold,
    matches: overlap.matches,
    splitOf: overlap.splitOf,
    comparedAgainst: overlap.comparedAgainst,
  };

  // Tests gate — the skill must ship its own tests.
  //
  // BLOCKING for candidates only (`opts.requireTests`), never for the live corpus: 32 of 36 shipped
  // skills have no tests, and a check that retro-fails what already ships wedges the pipeline on
  // findings nobody can act on. A NEW draft is different — it costs nothing to hold it to the bar
  // from the start, and without tests it can never be measured, so it could never be approved anyway.
  //
  // A test file that does not PARSE counts as absent. A malformed test checks nothing while looking
  // like coverage, which is the exact shape this system exists to catch. `tests` is discovered
  // above, where the rubric also reads it — two discovery calls would be two chances to disagree.
  // A starter template PARSES — that is what makes it usable as a starting point, and what would
  // otherwise let it satisfy this gate while measuring nothing. An unfilled placeholder is the
  // signal: the template ships `<angle bracket>` markers in its task text, file paths and patterns,
  // and no real test contains one. Counting a template as coverage is precisely the failure this
  // gate exists to prevent, so it is treated as absent and named as such.
  const isTemplate = (spec) => {
    const parts = [
      spec.input || '',
      ...Object.values(spec.expect?.requiredFiles ?? {}).flat(),
      ...(spec.expect?.requiredContent ?? []).map((r) => r.pattern),
      ...(spec.expect?.forbiddenContent ?? []).map((r) => r.pattern),
    ];
    return parts.some((t) => /<[^>\n]{3,}>/.test(String(t)));
  };
  const realSpecs = tests.specs.filter((sp) => !isTemplate(sp));
  const templateSpecs = tests.specs.filter(isTemplate);
  const testsGate = {
    id: 'tests',
    label: 'Tests — the skill includes at least one valid test',
    weight: null,
    advisory: !opts.requireTests,
    pass: realSpecs.length > 0,
    findings: [
      ...(tests.specs.length ? [] : ['no valid test found under tests/']),
      ...templateSpecs.map((sp) => `${sp.name}: still the starter template. Replace every <placeholder>`),
      ...tests.errors,
    ],
    testCount: realSpecs.length,
    templateCount: templateSpecs.length,
  };

  // Contract gate — the skill must ship a CALIBRATED eval-contract.md: the process eval every skill in the
  // library carries (bench/check-contracts.mjs enforces it at commit). Without this a draft could pass
  // every gate here and then be refused the moment someone tried to merge it. Blocking for candidates
  // only, same reason as Tests gate. An unfilled scaffold counts as absent, like a starter test.
  const contractPath = join(evalsDir, 'eval-contract.md');
  const contractGate = { id: 'contract', label: 'Contract — the skill includes an eval-contract.md that passes calibration', weight: null, advisory: !opts.requireTests, pass: false, findings: [] };
  if (!existsSync(contractPath)) {
    contractGate.findings.push('no eval-contract.md');
  } else if (isScaffoldContract(readFileSync(contractPath, 'utf8'))) {
    contractGate.findings.push('eval-contract.md is still the starter template. Replace every placeholder');
  } else {
    const { contract, errors } = discoverContract(evalsDir);
    if (!contract) contractGate.findings.push(...errors);
    else {
      const cal = calibrateContract(contract);
      contractGate.pass = cal.calibrated;
      for (const c of cal.cases) if (!c.calibrated) contractGate.findings.push(`case ${c.name}: ${c.reasons.join('; ')}`);
      contractGate.caseCount = cal.total;
    }
  }

  const absorbedGate = opts.clusterKind === 'consolidate' && opts.absorbs?.length
    ? runAbsorbedIntoGate(content, opts.absorbs, {
      skillsDir: opts.skillsDir,
      minContainment: getConfig().consolidate?.minContainment ?? ONE_WAY_CONTAINMENT_SPLIT,
    })
    : null;

  const rows = [schemaGate, referencesGate, forbiddenStringsGate, testsGate, contractGate, requiresGate, ...(libraryRulesGate ? [libraryRulesGate] : []), ...(absorbedGate ? [absorbedGate] : []), ...structureRows, behavioralEvalRow(name), overlapRow, ...advisoryRows];
  const overallPass = schemaGate.pass && referencesGate.pass && forbiddenStringsGate.pass && structureScore >= PASSING_SCORE
    && (!absorbedGate || absorbedGate.pass)
    && (!dupBlocking || !overlap.isDuplicate)
    && (!libraryRulesGate || libraryRulesGate.pass)
    && (!opts.requireTests || (testsGate.pass && contractGate.pass && requiresGate.pass));

  return {
    name,
    rows,
    structureScore,
    passingScore: PASSING_SCORE,
    skillEval,
    overallPass,
    ...(hash ? { stagedHash: hash } : {}),
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * The "re-run gates" action: re-evaluate an `awaiting_review` candidate's staged package (e.g.
 * to catch drift if the live skill it diffs against, or a shared rule, changed since it was
 * last gated). If it still passes, the refreshed result is stored WITHOUT a status change
 * (updateCandidate, not transition).
 * A failing re-run keeps the candidate in `awaiting_review` with the failing result stored. It does
 * NOT move it to `failed`, for two reasons found by making a re-run able to fail at all:
 *
 *   1. `awaiting_review -> failed` is not an allowed transition, so that path threw rather than
 *      doing anything. It had simply never fired, because before Tests gate a re-run could not fail.
 *   2. `failed` is TERMINAL. Moving there would make a failing re-check a one-way door — the review
 *      page's whole point is to edit the draft, re-check, and iterate, and the first failed check
 *      would have ended that loop permanently.
 *
 * The original intent — "a human should not be asked to approve something that silently regressed"
 * — is now enforced where it belongs: approvalState() refuses approval unless the gates pass, and
 * says which check is blocking. That is strictly better than a status change, because it explains
 * itself and is reversible.
 */
export async function reRunGatesForCandidate(candidateId) {
  const candidate = getCandidate(candidateId);
  if (!candidate) throw new Error(`candidate not found: ${candidateId}`);
  if (candidate.status !== 'awaiting_review') {
    throw new Error(`cannot run the checks again on a draft in status "${candidate.status}" (it must be awaiting_review)`);
  }
  const result = await runGates(stagingSkillDir(candidate.id, candidate.skillName), candidate.skillName, {
    candidateId: candidate.id, requireTests: true, clusterKind: candidate.clusterKind, absorbs: candidate.absorbs,
  });
  return updateCandidate(candidateId, {
    gateResult: result,
    failureReason: result.overallPass ? null : 'checks ran again and are still failing',
  });
}
