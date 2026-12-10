/**
 * rejections.mjs — what a rejected draft means for the drafts that come after it.
 *
 * A rejection is a judgement about ONE draft in one context, and the reason decides how far it
 * reaches. Recommender research on "Not interested" found people mean the item sometimes and the
 * whole topic other times, and systems that treat every negative the same over-suppress (CHI 2025,
 * arXiv 2502.09869); skill-library work finds the same skill helps some tasks and hurts others
 * (arXiv 2606.15390), and that FOCUSED skills beat comprehensive ones (SkillsBench). So a draft
 * rejected as "too narrow" must never stop a broader, useful skill from being drafted — it steers
 * the next draft instead. Only reasons that say "this procedure is not wanted" block, only near
 * copies, and only for a while.
 *
 * Every reason is one of REJECT_REASONS; the effect is decided by the reason, not by free text.
 * Legacy rejections (free text only, from before reasons existed) count as `unspecified`: they
 * block nothing and feed nothing.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listCandidates } from './candidates.mjs';
import { corpusOverlap, listSkillNames, skillDescription } from './library-eval.mjs';
import { SKILLS_DIR } from './paths.mjs';

/**
 * `blocks`: near-copies of the rejected draft are not drafted again (report-only until
 * `gates.rejectionMemory.blocking` is on). `feedback`: the next similar draft is told the reason.
 * `effect` is what the review modal shows beside the option, so the reviewer sees the consequence.
 */
export const REJECT_REASONS = [
  { id: 'too-narrow', label: 'Too narrow, make it general', blocks: false, feedback: true,
    effect: 'Can be drafted again. The next draft from similar work is told to cover the general procedure.' },
  { id: 'bad-framing', label: 'Bad framing or name', blocks: false, feedback: true,
    effect: 'Can be drafted again. The next draft is told what was wrong with the framing or name.' },
  { id: 'wrong-content', label: 'Wrong content, worth another try', blocks: false, feedback: true,
    effect: 'Can be drafted again. The next draft is told what was wrong.' },
  { id: 'duplicate', label: 'Duplicate of an existing skill', blocks: true, feedback: false,
    effect: 'Near copies are not drafted again for a while. If that was a mistake, press Lift under Rejected drafts.' },
  { id: 'not-worth-a-skill', label: 'Not worth a skill', blocks: true, feedback: false,
    effect: 'Near copies are not drafted again for a while, unless the work keeps coming up.' },
  { id: 'unsafe', label: 'Unsafe or wrong procedure', blocks: true, feedback: false,
    effect: 'Near copies are not drafted again for a while. If that was a mistake, press Lift under Rejected drafts.' },
  { id: 'other', label: 'Other', blocks: false, feedback: true, requiresNote: true,
    effect: 'Can be drafted again. Your note is passed to the next similar draft.' },
];

const BY_ID = new Map(REJECT_REASONS.map((r) => [r.id, r]));
export const reasonById = (id) => BY_ID.get(id) ?? null;

export const DEFAULTS = {
  blocking: false, // REPORT-ONLY first: log "would refuse", refuse nothing, until proven
  days: 90,
  threshold: 0.6, // the same calibrated cutoff as the duplicate check — near copies only
  feedbackThreshold: 0.35, // looser: telling the next draft costs little, a missed hint costs a round
  reopenMultiplier: 2, // the work recurred in 2x the sessions it had when rejected -> ask again
};

export function rejectionPolicy(config) {
  const { _note, ...set } = config?.clustering?.preAuthor?.rejectionMemory ?? {};
  return { ...DEFAULTS, ...set };
}

/** Validate what the modal sends. Returns the record stored on the candidate, or throws. */
export function buildRejection({ reasonCode, note }, candidate, { by = 'human', description = null } = {}) {
  const reason = reasonById(reasonCode);
  if (!reason) throw new Error(`unknown rejection reason "${reasonCode}". Pick one of: ${REJECT_REASONS.map((r) => r.id).join(', ')}`);
  const text = String(note ?? '').trim();
  if (reason.requiresNote && !text) throw new Error(`"${reason.label}" needs a note that says why.`);
  return {
    reasonCode: reason.id,
    note: text || null,
    by,
    at: new Date().toISOString(),
    // Snapshotted now: the staged files may be pruned later, and matching needs what was rejected.
    skillName: candidate.skillName,
    description,
    clusterId: candidate.clusterId ?? null,
    supportAtRejection: candidate.preAuthor?.support ?? candidate.occurrences ?? null,
    lifted: null,
  };
}

/** Every rejection that carries a reason, with its computed state. */
export function listRejections({ candidates = listCandidates(), now = Date.now(), policy = DEFAULTS } = {}) {
  return candidates
    .filter((c) => c.status === 'rejected')
    .map((c) => {
      const r = c.rejection ?? null;
      const reason = r ? reasonById(r.reasonCode) : null;
      const ageDays = r ? (now - Date.parse(r.at)) / 86_400_000 : null;
      const expired = ageDays != null && ageDays > policy.days;
      return {
        candidateId: c.id,
        skillName: r?.skillName ?? c.skillName,
        description: r?.description ?? null,
        clusterId: r?.clusterId ?? c.clusterId ?? null,
        reasonCode: reason?.id ?? 'unspecified',
        reasonLabel: reason?.label ?? 'No reason given (rejected before reasons were recorded)',
        note: r?.note ?? c.rejectionReason ?? c.failureReason ?? null,
        at: r?.at ?? c.updatedAt,
        supportAtRejection: r?.supportAtRejection ?? null,
        lifted: r?.lifted ?? null,
        blocksNearCopies: Boolean(reason?.blocks && !r?.lifted && !expired),
        givesFeedback: Boolean(reason?.feedback),
        expiresAt: r ? new Date(Date.parse(r.at) + policy.days * 86_400_000).toISOString() : null,
      };
    });
}

/**
 * Rejected drafts this cluster resembles. Scored with the same corpus-relative overlap the duplicate
 * check uses, over the rejected drafts' own names and descriptions (snapshotted at rejection).
 * Same cluster id always counts as a match — that is the strongest evidence there is.
 *
 * Returns `{ blocking, feedback }`:
 * Policy lives at `clustering.preAuthor.rejectionMemory` in config.
 *
 *   blocking  rejections with a blocking reason, active, at or above `threshold`, and NOT reopened
 *             by recurrence (support now >= reopenMultiplier x support when rejected)
 *   feedback  rejections whose reason feeds the next draft, at or above `feedbackThreshold`
 */
export function matchRejections({ skillName, description, clusterId, support }, { rejections, policy = DEFAULTS, background } = {}) {
  const pool = (rejections ?? listRejections({ policy })).filter((r) => r.reasonCode !== 'unspecified');
  if (!pool.length) return { blocking: [], feedback: [] };

  const scored = scoreAgainst({ skillName, description }, pool, background).map((m) => {
    const sameCluster = !!clusterId && m.rejection.clusterId === clusterId;
    const overlap = sameCluster ? 1 : m.overlap;
    const reopened = m.rejection.supportAtRejection && support
      ? support >= policy.reopenMultiplier * m.rejection.supportAtRejection : false;
    return { ...m.rejection, overlap, sameCluster, reopened };
  });
  return {
    blocking: scored.filter((r) => r.blocksNearCopies && !r.reopened && r.overlap >= policy.threshold)
      .sort((a, b) => b.overlap - a.overlap),
    feedback: scored.filter((r) => r.givesFeedback && r.overlap >= policy.feedbackThreshold)
      .sort((a, b) => b.overlap - a.overlap),
  };
}

/** The live library's descriptions: the BACKGROUND corpus the IDF weights come from. Without it the
 *  corpus is just the query and a few rejections, every shared term has df = n, idf = log(1) = 0,
 *  and every overlap scores 0 — a check that can never fire. */
function libraryBackground() {
  return listSkillNames().map((name) => {
    const p = join(SKILLS_DIR, name, 'SKILL.md');
    return { name: `__lib__${name}`, description: existsSync(p) ? skillDescription(readFileSync(p, 'utf8')) : '', tokens: 1 };
  });
}

function scoreAgainst({ skillName, description }, pool, background = libraryBackground()) {
  const me = `__query__${skillName}`;
  const docs = [
    ...background,
    ...pool.map((r, i) => ({ name: `__rej${i}`, description: `${r.skillName} ${r.description ?? ''}`, tokens: 1 })),
    { name: me, description: `${skillName} ${description ?? ''}`, tokens: 1 },
  ];
  const { docs: scoredDocs, score } = corpusOverlap(docs);
  const q = scoredDocs.find((d) => d.name === me);
  return pool.map((rejection, i) => {
    const d = scoredDocs.find((x) => x.name === `__rej${i}`);
    return { rejection, overlap: q && d ? Number(score(q.terms, d.terms).toFixed(3)) : 0 };
  });
}

/** The prompt section a new draft gets from earlier rejections of similar work. Only the reason,
 *  the note, and the rejected draft's name and description — never its body, which a model shown
 *  a draft tends to reproduce. */
export function rejectionFeedbackSection(feedback = []) {
  if (!feedback.length) return '';
  const lines = feedback.slice(0, 3).map((r) => {
    const parts = [`- A draft named "${r.skillName}" was rejected: ${r.reasonLabel}.`];
    if (r.note) parts.push(`  The reviewer said: ${r.note}`);
    if (r.description) parts.push(`  It described itself as: ${String(r.description).slice(0, 300)}`);
    if (r.reasonCode === 'too-narrow') parts.push('  Write the GENERAL procedure this work is an instance of, not this one task.');
    return parts.join('\n');
  });
  return `## Earlier drafts of similar work were rejected — do better than they did

${lines.join('\n')}

Take the reviewer's reason as a requirement for this draft. Do not reuse the rejected name.`;
}
