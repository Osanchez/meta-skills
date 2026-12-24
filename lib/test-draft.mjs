/**
 * test-draft.mjs — hand a LIVE skill with no usable test to the authoring model and get one back.
 *
 * The gap it closes, measured: 32 of 36 shipped skills carry no test, which caps their combined
 * score at 25/100 — the tests component and the entire empirical half are unreachable, and the
 * Tier-3 queue cannot even offer them. This is the cheapest edit that changes the library's
 * numbers rather than the app around them.
 *
 * Same loop shape as autofix.mjs, and deliberately so: prompt → JSON files[] → validate → write →
 * RE-MEASURE. The measurement here is calibration, which is free and instant — the generated
 * test's known-good fixture must pass and known-bad must fail through the same scorer that grades
 * live runs, or the test is a ruler with no markings.
 *
 * Two properties matter more than the convenience:
 *
 *   1. PROPOSED, THEN APPLIED, NEVER SILENT. Drafting writes nothing; the reviewer sees the files
 *      and applies them explicitly. Apply writes ONLY under `.ai-shared/skills/<name>/tests/` —
 *      tests are the eval instrument, not shipped skill content (generate-skills excludes tests/
 *      from the installed package), so this is not an exception to "the live library is read-only
 *      from the UI": SKILL.md and every other package path are refused here by construction.
 *   2. A GENERATED TEST IS UNPROVEN UNTIL CALIBRATED. Apply returns the calibration verdict in the
 *      same breath, and an uncalibrated result is reported with its reasons — dead checks first,
 *      since "a required check the positive fixture does not satisfy" is the exact defect that
 *      once held a paid-for eval at 0% in both arms. One automated revision round is allowed;
 *      after that the draft is the human's problem, because a model revising against its own
 *      misunderstanding converges on satisfying the checker, not on a real test.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { skillDir, builtinSkillDir, evalDir, evalDirFor } from './skill-locator.mjs';
import { getConfig } from './config.mjs';
import { parseAuthorResponse } from './author.mjs';
import { recordAudit } from './audit.mjs';
import { discoverSkillTestsFor } from '../bench/lib/discover.mjs';
import { calibrationStatus } from '../bench/lib/calibrate.mjs';
import { FILES_PROPOSAL_SCHEMA } from './schemas/files-proposal.mjs';

export class InvalidTestPathError extends Error {
  constructor(path, why) {
    super(`refusing "${path}": ${why}`);
    this.name = 'InvalidTestPathError';
  }
}

/** One automated revision, then a human. See the header for why this is not a loop. */
export const MAX_REVISIONS = 1;

const MAX_SKILL_CHARS = 14000;
const MAX_EXAMPLE_CHARS = 9000;

function truncate(text, max) {
  const t = String(text ?? '');
  return t.length <= max ? t : `${t.slice(0, max)}\n… [truncated, ${t.length - max} more characters]`;
}

/**
 * Every proposed path must live under tests/. Same segment rules as the staging allowlist
 * (no "..", no ".", no absolute paths, no backslashes) — re-stated here rather than imported
 * because staging's checker also admits SKILL.md and the asset dirs, which this flow must not.
 */
export function assertTestPath(relPath) {
  const p = String(relPath ?? '');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\')) {
    throw new InvalidTestPathError(p, 'must be a relative forward-slash path');
  }
  const segments = p.split('/');
  if (segments.some((s) => s === '..' || s === '.' || s === '')) {
    throw new InvalidTestPathError(p, 'no "..", "." or empty segments');
  }
  if (segments[0] !== 'tests' || segments.length < 2) {
    throw new InvalidTestPathError(p, 'only paths under tests/ may be written. This step cannot change SKILL.md or the rest of the skill');
  }
  return p;
}

/** Shape-check a whole proposal: paths legal, a spec .md present, both fixture arms present. */
export function validateProposal(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('proposal has no files');
  for (const f of files) {
    assertTestPath(f?.path);
    if (typeof f?.content !== 'string') throw new InvalidTestPathError(f?.path, 'content must be a string');
  }
  const paths = files.map((f) => f.path);
  if (!paths.some((p) => /^tests\/[^/]+\.md$/.test(p))) {
    throw new Error('the proposal has no tests/<name>.md spec, and example answers with no spec test nothing');
  }
  // A test that ships no fixtures cannot be calibrated, and an uncalibratable test is exactly what
  // this flow exists to not produce. Both sections are checked: a spec with only a POSITIVE proves
  // the assertions describe a real answer and nothing at all about whether they can FAIL.
  for (const f of files.filter((x) => /^tests\/[^/]+\.md$/.test(x.path))) {
    for (const section of ['Positive', 'Negative']) {
      if (!new RegExp(`^##\\s+${section}\\s*$`, 'im').test(f.content)) {
        throw new Error(`${f.path} has no "## ${section}" section, so the test cannot be calibrated`);
      }
    }
  }
  return files;
}

/** A real shipped, calibrated VALIDATION example to mirror — the format spec by example, not by
 *  description (a tests/<name>.example.md, the effectiveness axis). */
function loadExampleTest() {
  const dir = skillDir('write-regression-probe') ?? builtinSkillDir('write-regression-probe');
  if (!dir) return '';
  const p = join(evalDirFor(dir), 'tests', 'write-regression-probe.authors-probe.example.md');
  try { return truncate(readFileSync(p, 'utf8'), MAX_EXAMPLE_CHARS); } catch { return ''; }
}

export function buildDraftMessages({ skillName, skillContent, exampleTest }) {
  return [
    {
      role: 'system',
      content: 'You write ONE evaluation test package for an existing skill. '
        + 'Reply with a single JSON object listing every file:\n'
        + '{"files":[{"path":"tests/<name>.md","content":"..."}]}\n'
        + 'Only tests/ paths are writable. No prose outside the JSON.',
    },
    {
      role: 'user',
      content: `Write a test package for the skill "${skillName}".

## The skill under test (SKILL.md)

${truncate(skillContent, MAX_SKILL_CHARS)}

## Format — mirror this real, calibrated test exactly

${exampleTest || '(example unavailable — follow the format rules below strictly)'}

## Rules

- \`tests/<name>.md\`: YAML frontmatter (\`name:\`, \`repos: [<repo-alias>]\`, optional \`kind: lift\`),
  a short rationale, a \`## Task\` section holding the prompt an agent will be given verbatim, and a
  \`## Expect\` section holding a yaml fence with \`requiredFiles\`, \`requiredContent\` (name + regex
  pattern rows), and \`forbiddenContent\`.
- The task must exercise what the SKILL teaches — the conventions an agent could not invent
  without it. Assertions must check those conventions, not incidental formatting.
- The SAME file carries both example answers, as \`## Positive\` and \`## Negative\` sections. There
  is no fixtures directory and no second file. Inside each, one \`###\` heading per file the answer
  touches, and the fence language says which shape it is:

      ## Positive

      ### <path/in/the/repo>
      \`\`\`python
      <the correct answer, as the file would actually look>
      \`\`\`

      ## Negative

      ### <path/in/the/repo>
      \`\`\`python
      <the plausible wrong answer>
      \`\`\`

  A \`\`\`diff fence means a literal unified patch and its heading names only the REPO
  (\`### web-app\`); use it when the answer MODIFIES an existing file, since a whole-file block
  cannot express a removed line. Prefix the path with the repo (\`### web-app:requirements.txt\`)
  when the test declares more than one.
- The POSITIVE must be a REALISTIC correct answer: EVERY requiredContent pattern must match it and
  it must touch every requiredFile. A required check the positive does not satisfy is a DEAD check
  no correct answer could ever pass, and the calibrator will reject the package for it.
- The NEGATIVE must be a PLAUSIBLE wrong answer — the mistake an agent without the skill would
  actually make (wrong convention, missing guard), not gibberish. It must fail at least one check.
- Anchor regex patterns tightly enough not to fire on unrelated diff content, and never assert a
  convention the skill does not teach.
- Choose ONE test name in kebab-case; it is the frontmatter \`name:\` and the filename.
- Repo aliases must be ones this workspace defines (e.g. web-app, golang, shared) and match what
  the skill actually targets.`,
    },
  ];
}

export function buildReviseMessages({ skillName, files, calibration }) {
  const failures = (calibration?.results ?? [])
    .filter((r) => !r.calibrated)
    .map((r) => {
      const bits = [`- ${r.test}:`];
      for (const reason of r.reasons ?? []) bits.push(`  ${reason}`);
      if (r.deadChecks?.length) bits.push(`  dead checks (positive fixture does not satisfy them): ${r.deadChecks.join('; ')}`);
      return bits.join('\n');
    }).join('\n');
  return [
    {
      role: 'system',
      content: 'You revise a test package for a skill so it CALIBRATES: the known-good '
        + 'fixture must pass every check and the known-bad one must fail. Reply with a single JSON '
        + 'object listing every file you are rewriting (the full package): {"files":[...]}. '
        + 'Only tests/ paths. No prose outside the JSON.',
    },
    {
      role: 'user',
      content: `The test package below for "${skillName}" failed calibration. Fix it.

## Calibration failures — address every one

${failures || '(calibration produced no per-test reasons; re-check fixture completeness)'}

## Rules

- Fix by making the POSITIVE fixture genuinely satisfy each dead check, OR by deleting a check
  that asserts a convention the skill does not actually teach — never by weakening a check into
  matching anything.
- The negative fixture must still FAIL at least one check after your changes.
- Emit the complete package again: every file, tests/ paths only.

## Current package

${(files ?? []).map((f) => `### ${f.path}\n\n${truncate(f.content, 4000)}`).join('\n\n')}`,
    },
  ];
}

/** True when the skill already ships at least one parseable test. */
export function hasUsableTest(skillName) {
  const { specs } = discoverSkillTestsFor(evalDir(skillName));
  return specs.length > 0;
}

/**
 * Generate a proposal. Writes NOTHING — the returned files are for the reviewer to apply.
 * `opts.chatCompletion` is injectable so tests exercise the real control flow without a model.
 */
export async function draftTestProposal(skillName, opts = {}) {
  const config = opts.config ?? getConfig();
  const dir = skillDir(skillName);
  if (!dir) throw new Error(`no such skill: ${skillName}`);
  if (!opts.force && hasUsableTest(skillName)) {
    const err = new Error(`"${skillName}" already has a usable test. Pass force to draft another`);
    err.code = 'HAS_TEST';
    throw err;
  }

  // The cap is enforced HERE, not trusted to the UI: a second automated revision is a model
  // converging on its own checker, and the header says why that ends at one.
  if (opts.reviseFrom && (opts.reviseFrom.revisions ?? 0) >= MAX_REVISIONS) {
    throw new Error(`revision limit reached (${MAX_REVISIONS}). Any further fixes are up to the reviewer`);
  }

  const { resolveProvider } = await import('./author.mjs');
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'tests'));
  const messages = opts.reviseFrom
    ? buildReviseMessages({ skillName, files: opts.reviseFrom.files, calibration: opts.reviseFrom.calibration })
    : buildDraftMessages({ skillName, skillContent: readFileSync(join(dir, 'SKILL.md'), 'utf8'), exampleTest: loadExampleTest() });

  const response = await chatFn({ messages, responseFormat: { type: 'json_schema', schema: FILES_PROPOSAL_SCHEMA } }, { config, skillName, job: 'tests' });
  const raw = response?.choices?.[0]?.message?.content ?? response?.content ?? '';
  const parsed = parseAuthorResponse(typeof raw === 'string' ? raw : JSON.stringify(raw));
  validateProposal(parsed.files);
  recordAudit('test-drafted', {
    skillName, files: parsed.files.map((f) => f.path), revised: Boolean(opts.reviseFrom),
  });
  return { files: parsed.files, revised: Boolean(opts.reviseFrom) };
}

/**
 * Write an approved proposal under the skill's evals folder (`tests/`; private in a domain library)
 * and calibrate it immediately.
 * The calibration verdict IS the result — "applied" alone is not an outcome.
 */
export function applyTestProposal(skillName, files, opts = {}) {
  if (!skillDir(skillName)) throw new Error(`no such skill: ${skillName}`);
  validateProposal(files);
  const evals = evalDir(skillName);

  for (const f of files) {
    const abs = join(evals, f.path);
    // Same symlink posture as staging: never write through a link, wherever it points.
    if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
      throw new InvalidTestPathError(f.path, 'refuses to write through an existing symlink');
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content);
  }

  // Re-measured, not asserted: discovery + calibration through the same scorer that grades live
  // runs. Parse errors surface here too — a malformed spec checks nothing.
  const { specs, errors } = discoverSkillTestsFor(evals);
  const status = specs.length ? calibrationStatus(specs, evals) : null;
  recordAudit('test-applied', {
    skillName,
    paths: files.map((f) => f.path),
    calibrated: status?.allCalibrated ?? false,
    parseErrors: errors.length,
  });
  return {
    applied: files.map((f) => f.path),
    calibration: status ? {
      tests: specs.length,
      calibrated: status.calibrated,
      total: status.total,
      allCalibrated: status.allCalibrated,
      results: status.results.map((r) => ({
        test: r.test, kind: r.kind, calibrated: r.calibrated,
        reasons: r.reasons ?? [], deadChecks: r.deadChecks ?? [],
        discriminatingChecks: r.discriminatingChecks ?? null, totalChecks: r.totalChecks ?? null,
      })),
    } : { tests: 0, calibrated: 0, total: 0, allCalibrated: false, results: [] },
    parseErrors: errors,
  };
}
