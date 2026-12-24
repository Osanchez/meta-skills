/**
 * probe-draft.mjs — write, edit and agent-draft regression PROBES in `.ai-shared/probes/`.
 *
 * Mirrors test-draft.mjs deliberately: same two-step shape (draft a proposal, review it, apply it
 * and calibrate in the same response), same "the calibration verdict IS the result" posture, same
 * refusal to write through a symlink. A probe that reached the pool unverified would be worse than
 * a skill test that did — an uncalibrated probe reports "no regression" for the WHOLE library, not
 * for one skill.
 *
 * The agent-assisted path is grounded in `write-regression-probe`: the SKILL is loaded and rendered
 * into the prompt, and the shipped probe is shown as the worked example. This is the technique the
 * authoring prompt already uses for the test format — prompt and parser cannot drift when the
 * prompt is generated FROM the artifact the parser reads. A model asked to "write a probe" with no
 * skill in front of it writes a lift test, because lift tests are what the corpus is full of.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { PROBES_DIR } from './paths.mjs';
import { skillDir, builtinSkillDir } from './skill-locator.mjs';
import { getConfig } from './config.mjs';
import { recordAudit } from './audit.mjs';
import { parseAuthorResponse } from './author.mjs';
import { discoverProbes } from '../bench/lib/discover.mjs';
import { calibrateSpecInSkill, calibrationReport } from '../bench/lib/calibrate.mjs';
import { PROBE_DRAFT_SCHEMA } from './schemas/probe-draft.mjs';

/** The skill that defines what a probe IS. Its prose is the drafting contract. */
export const PROBE_SKILL = 'write-regression-probe';

export class InvalidProbePathError extends Error {
  constructor(name, reason) {
    super(`invalid probe "${name}": ${reason}`);
    this.name = 'InvalidProbePathError';
  }
}

/**
 * A probe is addressed by NAME, never by a path from the client.
 *
 * Accepting a path would put traversal defence on every caller; accepting a name means the only
 * writable location is one directory, computed here. The filename shape is also the discovery
 * contract — `discoverProbes` reads `*.test.md` and reports anything else as an error rather than
 * skipping it, so a name that cannot produce that shape is refused up front.
 */
/* `dir` is injectable on every mutator so tests never write into the REAL pool. They must not:
   a malformed probe is a LIBRARY-wide outage (foreignTests throws on any pool parse error), so a
   test that seeds one into the live directory breaks every other test that reads it — which is
   exactly what happened the first time these ran in parallel. */
export function probePath(name, dir = PROBES_DIR) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(name)) {
    throw new InvalidProbePathError(String(name), 'must be lower-case letters, digits and hyphens (2-64 chars)');
  }
  return join(dir, `${name}.test.md`);
}

/** Names currently in the pool. */
export function listProbes(dir = PROBES_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.test.md'))
    .map((f) => basename(f, '.test.md'))
    .sort();
}

export function readProbe(name, dir = PROBES_DIR) {
  const abs = probePath(name, dir);
  if (!existsSync(abs)) throw new InvalidProbePathError(name, 'no such probe');
  return readFileSync(abs, 'utf8');
}

/**
 * Write a probe and calibrate it in the same call. `applied` alone is not an outcome — the point of
 * a probe is that it discriminates, and "saved" says nothing about that.
 *
 * Re-discovers the whole pool rather than trusting the content just written: parse errors, a
 * `kind: lift` slipped into the pool, and a mis-named neighbour all surface here, through the same
 * reader the regression runner uses.
 */
export function writeProbe(name, content, { expectExisting = null, dir = PROBES_DIR } = {}) {
  const abs = probePath(name, dir);
  if (typeof content !== 'string' || !content.trim()) {
    throw new InvalidProbePathError(name, 'content is required');
  }
  const exists = existsSync(abs);
  // Create-vs-update is stated by the caller and enforced here, so a "new probe" cannot silently
  // overwrite one somebody else added, and an "edit" cannot resurrect one just deleted.
  if (expectExisting === true && !exists) throw new InvalidProbePathError(name, 'no such probe to update');
  if (expectExisting === false && exists) throw new InvalidProbePathError(name, 'a probe with this name already exists');
  if (exists && lstatSync(abs).isSymbolicLink()) {
    throw new InvalidProbePathError(name, 'refuses to write through an existing symlink');
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(abs, content);

  const result = calibrateProbe(name, dir);
  recordAudit('probe-written', {
    probe: name, created: !exists,
    calibrated: result.calibrated, parseErrors: result.parseErrors.length,
  });
  return result;
}

export function deleteProbe(name, dir = PROBES_DIR) {
  const abs = probePath(name, dir);
  if (!existsSync(abs)) throw new InvalidProbePathError(name, 'no such probe');
  rmSync(abs, { force: true });
  recordAudit('probe-deleted', { probe: name, remaining: listProbes(dir).length });
  // Stated rather than left to be discovered: with an empty pool, every regression run in the
  // library has nothing to measure, which is a library-wide outage, not a per-skill gap.
  return { deleted: name, remaining: listProbes(dir), poolEmpty: listProbes(dir).length === 0 };
}

/**
 * Calibration for ONE probe, plus any parse error in the pool around it.
 *
 * Errors from the whole pool ride along because a malformed neighbour is not somebody else's
 * problem here: `foreignTests` throws on any pool parse error, so one bad file stops every
 * regression run in the library, whichever probe you were looking at.
 */
export function calibrateProbe(name, dir = PROBES_DIR) {
  const { specs, errors } = discoverProbes(dir);
  const spec = specs.find((s) => s.name === name);
  if (!spec) {
    return {
      probe: name, calibrated: false, parseErrors: errors,
      reasons: errors.length
        ? ['the file could not be parsed. See parseErrors']
        : ['the file parsed but declared a different `name:` than its filename'],
      discriminatingChecks: null, totalChecks: null, deadChecks: [],
    };
  }
  let cal;
  try { cal = calibrateSpecInSkill(spec, dir); }
  catch (e) { return { probe: name, calibrated: false, parseErrors: errors, reasons: [e.message], discriminatingChecks: null, totalChecks: null, deadChecks: [] }; }
  return {
    probe: name,
    calibrated: !!cal.calibrated,
    parseErrors: errors,
    reasons: cal.reasons ?? [],
    deadChecks: cal.deadChecks ?? [],
    discriminatingChecks: cal.discriminatingChecks ?? null,
    negativeChecked: cal.negativeChecked ?? false,
    caughtBy: cal.caughtBy ?? [],
    totalChecks: cal.totalChecks ?? null,
    positive: cal.positive?.status ?? null,
    negative: cal.negative?.status ?? null,
    // The same status / chips / good-vs-bad lines the probe pool shows, so the editor matches it.
    report: calibrationReport(spec, cal),
  };
}

// ─────────────────────────────── agent-assisted drafting ───────────────────────────────

/** One automated revision, for the same reason test-draft caps it there: a second round is a model
 *  converging on its own checker rather than on the task. */
export const MAX_REVISIONS = 1;

function truncate(text, max) {
  return text.length <= max ? text : `${text.slice(0, max)}\n… [truncated]`;
}

/** The shipped probe, rendered as the worked example. Prompt and parser cannot drift when the
 *  example IS the artifact the parser reads. */
function loadExampleProbe() {
  const { specs } = discoverProbes(PROBES_DIR);
  // The example the model copies should show every check kind (targets, scope, trajectory,
  // behaviour); plain-python-helper does. Falls back to any probe if it is ever removed.
  const first = specs.find((sp) => sp.name === 'plain-python-helper') ?? specs[0];
  return first?.path && existsSync(first.path) ? truncate(readFileSync(first.path, 'utf8'), 6000) : null;
}

/** The skill is the contract. Drafting without it in context produces a lift test — that is what
 *  the corpus is full of, so it is what a model reaches for. */
function loadProbeSkill() {
  const dir = skillDir(PROBE_SKILL) ?? builtinSkillDir(PROBE_SKILL);
  return dir ? truncate(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 12000) : null;
}

/** What the pool already covers, so the model can be told not to duplicate it. */
export function poolCoverage() {
  const { specs } = discoverProbes(PROBES_DIR);
  return {
    probes: specs.map((s) => ({ name: s.name, repos: s.repos })),
    repos: [...new Set(specs.flatMap((s) => s.repos))].sort(),
  };
}

export function buildProbeDraftMessages({ brief, skillMd, exampleProbe, coverage, targetSkill, targets }) {
  const aimed = [...new Set([...(targets ?? []), ...(targetSkill ? [targetSkill] : [])])];
  const system = [
    'You author REGRESSION PROBES for the meta-skills evaluation harness.',
    '',
    'The skill below defines what a probe is and how to write one. Follow it exactly. The single',
    'rule everything else follows from: THE BASELINE MUST PASS — an agent with NO skills installed',
    'must complete the task correctly every time. A task that needs repo conventions, cross-file',
    'knowledge, or anything discoverable only by grepping is a LIFT test, not a probe, and is wrong',
    'here. If you cannot state everything the task needs inside the task itself, say so instead of',
    'writing one.',
    '',
    '--- SKILL: write-regression-probe ---',
    skillMd ?? '(unavailable — refuse and say so rather than guessing the format)',
    '--- END SKILL ---',
    '',
    exampleProbe ? `--- WORKED EXAMPLE (a shipped probe, this exact format) ---\n${exampleProbe}\n--- END EXAMPLE ---` : '',
    '',
    `The pool already covers these repos: ${coverage.repos.join(', ') || '(none)'}.`,
    `Existing probes: ${coverage.probes.map((p) => `${p.name} [${p.repos.join('/')}]`).join(', ') || '(none)'}.`,
    'Every probe added is paid for by EVERY skill on EVERY regression run, so a probe in a repo or',
    'language not listed above is worth several in one already covered. Do not duplicate coverage',
    'without saying what it buys.',
    '',
    'Return JSON only: {"files":[{"path":"<name>.test.md","content":"<full file>"}],',
    '"rationale":"<which skill\'s over-reach this catches, and what that failure would look like>",',
    '"coverageAdded":"<repo/language this adds that the pool lacked, or NONE and why it is still worth it>"}',
    'Exactly ONE file. `path` is the bare filename, no directories.',
  ].filter(Boolean).join('\n');

  const user = [
    aimed.length
      ? `The probe should be positioned to catch over-reach by: ${aimed.map((t) => `"${t}"`).join(', ')}. `
        + `Put exactly these in the frontmatter as \`targets: [${aimed.join(', ')}]\`.`
      : '',
    brief ? `What the reviewer asked for:\n${brief}` : 'Choose an ordinary task that widens the pool\'s coverage.',
  ].filter(Boolean).join('\n\n');

  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

export function buildProbeReviseMessages({ files, calibration }) {
  return [
    {
      role: 'system',
      content: [
        'Your probe did not calibrate. Calibration runs the Positive and Negative examples through',
        'the same scorer that grades live agent runs: the Positive must PASS every check and the',
        'Negative must fail at least one.',
        '',
        'A DEAD CHECK — one a known-good answer cannot satisfy — is always a bug in the check, never',
        'in the answer. Fix the check. Do not weaken the task to fit a bad regex, and do not make the',
        'checks stricter to force the Negative to fail: a probe picky about formatting reports a',
        'regression every time an agent writes idiomatic code, and a noisy probe is worse than none.',
        '',
        'Return the same JSON shape, with the whole corrected file.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `Calibration result:\n${JSON.stringify(calibration, null, 2)}\n\nYour draft:\n${
        files.map((f) => `--- ${f.path} ---\n${f.content}`).join('\n\n')}`,
    },
  ];
}

/** Validate a proposal before it is shown, let alone written. */
export function validateProbeProposal(files) {
  if (!Array.isArray(files) || files.length !== 1) throw new Error('expected exactly one file');
  const [f] = files;
  if (!f?.path || typeof f.content !== 'string' || !f.content.trim()) throw new Error('file needs a path and content');
  if (f.path.includes('/') || f.path.includes('\\')) throw new Error(`path must be a bare filename: ${f.path}`);
  if (!f.path.endsWith('.test.md')) throw new Error(`probe files must be named <name>.test.md (got ${f.path})`);
  const name = basename(f.path, '.test.md');
  probePath(name); // throws on a bad name
  if (!/^kind:\s*probe\s*$/m.test(f.content)) {
    throw new Error('the draft is not `kind: probe`. A lift test cannot go in the probe pool');
  }
  for (const section of ['## Task', '## Expect', '## Positive', '## Negative']) {
    if (!f.content.includes(section)) throw new Error(`the draft is missing its "${section}" section`);
  }
  return name;
}

/**
 * Draft a probe with the model, grounded in the skill. Writes NOTHING — the proposal is returned
 * for a human to read, exactly like `draftTestProposal`. Applying is a separate, explicit call.
 */
export async function draftProbeProposal(opts = {}) {
  const config = opts.config ?? getConfig();
  const { resolveProvider } = await import('./author.mjs');
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'probes'));

  if (opts.reviseFrom && (opts.reviseFrom.revisions ?? 0) >= MAX_REVISIONS) {
    throw new Error(`revision limit reached (${MAX_REVISIONS}). Any further fixes are up to the reviewer`);
  }

  const messages = opts.reviseFrom
    ? buildProbeReviseMessages({ files: opts.reviseFrom.files, calibration: opts.reviseFrom.calibration })
    : buildProbeDraftMessages({
      brief: opts.brief ?? '',
      targetSkill: opts.targetSkill ?? null,
      targets: opts.targets ?? null,
      skillMd: loadProbeSkill(),
      exampleProbe: loadExampleProbe(),
      coverage: poolCoverage(),
    });

  const response = await chatFn({ messages, responseFormat: { type: 'json_schema', schema: PROBE_DRAFT_SCHEMA } }, { config, skillName: PROBE_SKILL, job: 'probes' });
  const raw = response?.choices?.[0]?.message?.content ?? response?.content ?? '';
  const parsed = parseAuthorResponse(typeof raw === 'string' ? raw : JSON.stringify(raw));
  const name = validateProbeProposal(parsed.files);
  recordAudit('probe-drafted', { probe: name, revised: Boolean(opts.reviseFrom), targetSkill: opts.targetSkill ?? null, targets: opts.targets ?? null });
  return {
    files: parsed.files,
    name,
    rationale: parsed.rationale ?? null,
    coverageAdded: parsed.coverageAdded ?? null,
    revised: Boolean(opts.reviseFrom),
  };
}
