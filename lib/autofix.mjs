/**
 * autofix.mjs — hand a candidate's FAILING gates back to the authoring model and let it revise.
 *
 * This is deliberately not a chat window. The work is rewriting files that already exist, against a
 * checklist that is already machine-readable, and the loop that does that well is the same one
 * authoring already uses: prompt → JSON files[] → write to staging → re-run the gates. A chat UI
 * would add a conversation the reviewer has to drive, to reach the same edit.
 *
 * Two properties matter more than the convenience:
 *
 *   1. It only ever writes the STAGED copy. `.ai-shared/skills/` is the canonical source and is
 *      written by the merge step after a human approves — an auto-fix that edited it directly would
 *      put model output into the library with nobody having looked.
 *   2. It re-runs the gates itself and reports the before/after. A fix that claims success without
 *      re-measuring is the failure this whole layer exists to prevent, and "the model said it fixed
 *      it" is not evidence.
 *
 * It can make things WORSE, and says so: the result reports both counts, and a run that increases
 * failures is reported as such rather than being quietly kept. The staged package is overwritten
 * either way — the candidate's branch holds the prior revision, which is what that history is for.
 */

import { getCandidate, updateCandidate } from './candidates.mjs';
import { getConfig } from './config.mjs';
import { describeRunner } from './providers/registry.mjs';
import { resolveRunner } from './providers/runner.mjs';
import { stagingSkillDir } from './paths.mjs';
import { writeStagedSkill, starterTest } from './staging.mjs';
import { starterContract } from '../bench/lib/contract.mjs';
import { readText } from './store.mjs';
import { runGates } from './gates.mjs';
import { parseAuthorResponse } from './author.mjs';
import { enrichRows } from './remediation.mjs';
import {
  loadCreatingSkillsGuideExcerpt, PATTERN_RULE, repoFindingsSection, skillHomeText, declarationsSection, domainLibrarySection,
} from './prompt.mjs';
import { recordAudit } from './audit.mjs';
import { join } from 'node:path';
import { FILES_PROPOSAL_SCHEMA } from './schemas/files-proposal.mjs';

/** The revision prompt: the CURRENT file, the checks that failed, and what each expects. */
/** The Contract gate instruction, with the exact contract format from the same starterContract() the parser
 *  is tested against. Shown only when Contract gate failed, to keep an ordinary fix prompt short. */
function contractRule(skillName) {
  return `- Contract gate says the skill has no calibrated \`eval-contract.md\`. WRITE ONE from the literal commands
  SKILL.md prescribes: \`required\` in order, \`forbidden\` for the unsafe path, and a \`trace\` of the
  prescribed run that MUST pass its own case. Exact format — replace every placeholder:

\`\`\`markdown
${starterContract().replaceAll('<skill-name>', skillName)}
\`\`\`
`;
}

export function buildAutofixMessages({ skillName, content, failedRows, guideExcerpt }) {
  const library = domainLibrarySection();
  const needsContract = failedRows.some((r) => r.id === 'contract');
  const failures = failedRows.map((r) => {
    const bits = [`- ${r.label}`];
    if (r.findings?.length) bits.push(`  found: ${r.findings.join('; ')}`);
    if (r.expected) bits.push(`  expected: ${r.expected}`);
    if (r.fix) bits.push(`  fix: ${r.fix}`);
    return bits.join('\n');
  }).join('\n');

  return [
    {
      role: 'system',
      // The example deliberately shows MORE than SKILL.md. When it showed only SKILL.md the model
      // had no reason to emit anything else, so a Tests gate failure ("ships no test") was unfixable by
      // the very pass meant to fix it.
      content: 'You revise an existing skill package so that specific, named quality checks pass. '
        + 'Reply with a single JSON object listing every file you are writing:\n'
        + '{"files":[{"path":"SKILL.md","content":"..."},{"path":"eval-contract.md","content":"..."},{"path":"tests/my-test.example.md","content":"..."}]}\n'
        + 'Only the files you list are written; the rest of the package is left alone. '
        + 'No prose outside the JSON.',
    },
    {
      role: 'user',
      content: `Revise the skill "${skillName}" so the checks below pass.

## Current SKILL.md

${content}

## Checks that FAILED — fix every one

${failures}

## Rules

- Preserve what the skill already does. You are fixing named defects, not rewriting its purpose.
- You may write files OTHER than SKILL.md. Allowed paths: \`SKILL.md\`; one segment inside
  \`references/\`, \`scripts/\`, \`templates/\` or \`assets/\`; any path under \`tests/\`.
- You may also write \`eval-contract.md\` beside SKILL.md.
- If Tests gate says the skill ships no test, WRITE ONE: \`tests/<name>.example.md\` — ONE file holding the
  frontmatter, the task, the assertions and a \`## Positive\` example answer. There is no fixtures
  directory; the retired \`tests/fixtures/…\` layout and \`<!-- name: -->\` markers do not parse. The
  positive answer must be a realistic correct result — a required check it does not satisfy is a DEAD
  check that no correct answer could ever pass. Exact format:

\`\`\`markdown
${starterTest(skillName)}
\`\`\`
${needsContract ? contractRule(skillName) : ''}- ${PATTERN_RULE}
- Do NOT weaken or delete content to make a check pass. If a check appears to demand something
  wrong, leave that part alone and fix the others.
- Keep the frontmatter \`name:\` exactly "${skillName}".
- Never reference .claude/skills/, .cursor/ or .kiro/ — the canonical source is ${skillHomeText()}.
- Never include an absolute home directory path.

${library ? `${library}\n\n${declarationsSection()}\n\n` : ''}${guideExcerpt ? `## Authoring conventions\n\n${guideExcerpt}\n` : ''}`,
    },
  ];
}

/** Rows that failed, enriched with what each expects — the checklist the model is handed. */
/**
 * Failing checks a revision of the draft cannot change. The duplicate check compares the draft with
 * OTHER skills in the library — whether it overlaps one is a reviewer's call (reject, merge, or keep
 * as a split), not a defect in the draft's text. Sending it to the model only invites it to reword
 * the description until the similarity number moves.
 */
const NOT_AUTOFIXABLE = new Set(['duplicate', 'advisory.duplicate']);

/** The failing checks Auto-fix acts on: sent in its prompt, counted before and after, and — when
 *  there are none — the reason the review page hides the Auto-fix section. */
export function autofixableRows(gateResult) {
  return enrichRows(gateResult?.rows ?? []).filter((r) => r.pass === false && !NOT_AUTOFIXABLE.has(r.id));
}

function failingRows(gateResult) {
  return autofixableRows(gateResult);
}

/**
 * The exact messages one revision pass would send for this candidate right now, or `{ failed: [] }`
 * when nothing is failing. Shared by the run and the review page's preview, so what a reviewer
 * reads under "what the agent will be sent" is the prompt, not a description of it.
 */
export function autofixMessagesFor(candidate, config = getConfig()) {
  const failed = failingRows(candidate.gateResult);
  if (!failed.length) return { failed, messages: null };
  const content = readText(join(stagingSkillDir(candidate.id, candidate.skillName), 'SKILL.md'), '');
  if (!content) throw new Error('the staged package has no SKILL.md to revise');
  const messages = buildAutofixMessages({
    skillName: candidate.skillName,
    content,
    failedRows: failed,
    guideExcerpt: loadCreatingSkillsGuideExcerpt(),
  });
  // The findings the drafting run verified are reused, never re-explored (authoring.explore.reuseForAutofix).
  const saved = candidate.repoFindings?.text;
  const section = config?.authoring?.explore?.reuseForAutofix === false ? '' : repoFindingsSection(saved);
  if (!section) return { failed, messages };
  const last = messages[messages.length - 1];
  return { failed, messages: [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${section}` }] };
}

/**
 * Run one revision pass. `opts.chatCompletion` / `opts.runGates` are injectable so tests exercise
 * the real control flow without calling a model.
 *
 * @returns {{ changed, before, after, improved, gateResult, failedBefore, failedAfter }}
 */
export async function autofixCandidate(candidateId, opts = {}) {
  const config = opts.config ?? getConfig();
  const candidate = getCandidate(candidateId);
  if (!candidate) throw new Error(`candidate not found: ${candidateId}`);
  if (candidate.status !== 'awaiting_review') {
    throw new Error(`auto-fix needs a candidate awaiting review (this one is "${candidate.status}")`);
  }

  const { failed, messages } = autofixMessagesFor(candidate, config);
  if (!failed.length) {
    return { changed: false, reason: 'Nothing is failing, so there is nothing to fix.' };
  }

  const dir = stagingSkillDir(candidate.id, candidate.skillName);

  // The SAME provider selection authoring uses, so a revision cannot silently run on a different
  // engine than the draft it is revising.
  const { resolveProvider } = await import('./author.mjs');
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'autofix'));
  const gateFn = opts.runGates ?? runGates;
  // Progress for the live log: stage lines from here, the agent's own stream from the provider.
  const progress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const runner = resolveRunner('autofix', config);
  progress({ kind: 'status', text: `Sending ${failed.length} failing check(s) and SKILL.md to ${describeRunner(runner.provider, runner.model).label}…` });

  const response = await chatFn({ messages, responseFormat: { type: 'json_schema', schema: FILES_PROPOSAL_SCHEMA } }, { config, candidateId, onProgress: opts.onProgress, job: 'autofix' });
  const raw = response?.choices?.[0]?.message?.content ?? response?.content ?? '';
  const parsed = parseAuthorResponse(typeof raw === 'string' ? raw : JSON.stringify(raw));

  // The call takes minutes. A draft that was decided on meanwhile must keep the files it was decided on.
  const now = getCandidate(candidateId);
  if (now?.status !== 'awaiting_review') throw new Error(`the draft is "${now?.status ?? 'gone'}" now, so the revision was not written`);

  // Staged only. The canonical .ai-shared/skills/ copy is written by the merge step after approval.
  progress({ kind: 'status', text: `Writing ${parsed.files.length} file(s) to the staged draft: ${parsed.files.map((f) => f.path).join(', ')}` });
  writeStagedSkill(candidate.id, candidate.skillName, parsed.files);
  progress({ kind: 'status', text: 'Re-running the gates against the revision…' });

  // Re-measured, not asserted. "The model said it fixed it" is not evidence.
  // requireTests: the SAME bar authoring and "Re-run all gates" apply to a draft. Without it the
  // re-measure quietly turned Tests/Contract into advisory rows — a revision could "fix" a broken
  // test into an approvable draft by no longer being graded on it.
  const gateResult = await gateFn(dir, candidate.skillName, { candidateId: candidate.id, requireTests: true });
  const failedAfter = failingRows(gateResult);

  updateCandidate(candidateId, { gateResult, autofixedAt: new Date().toISOString() });
  recordAudit('candidate-autofixed', {
    candidateId, skillName: candidate.skillName,
    failedBefore: failed.length, failedAfter: failedAfter.length,
  });

  return {
    changed: true,
    before: failed.map((r) => r.label),
    after: failedAfter.map((r) => r.label),
    failedBefore: failed.length,
    failedAfter: failedAfter.length,
    // Reported, never assumed. A pass that made things worse must read as worse.
    improved: failedAfter.length < failed.length,
    gateResult,
  };
}
