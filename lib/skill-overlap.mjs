/**
 * skill-overlap.mjs — is this draft a duplicate of something the library already has?
 *
 * The gap this closes: nothing checked. Naming is arbitrary (a human types it, or the automatic
 * path slugifies a cluster id), and authoring the SAME cluster twice under two names produced two
 * independent skills, both scoring Structure gate 100/100, both landing in review as unrelated entries.
 * `isNewSkill()` is a bare `existsSync` on the directory, so only an EXACT name match was noticed —
 * and that flipped the candidate to a revision rather than flagging it.
 *
 * Calibrated against the live 36-skill corpus before being given a threshold, because a check whose
 * scale nobody measured is not evidence:
 *
 *   answer-pr-review-comment (real new skill)   nearest 0.085  (ship-pr)
 *   verify-web-app-branch   (real new skill)   nearest 0.063  (write-db-tests)
 *   highest pair between two LEGITIMATE skills  0.426          (okta <-> auth0)
 *   verbatim duplicate of ship-pr (control)     1.000
 *
 * So 0.6 sits in a wide empty band: nothing legitimate approaches it, and a duplicate lands far
 * above it. What is NOT established is where a *paraphrased* duplicate falls — same procedure,
 * different words. That case is untested, so this ships REPORT-ONLY and blocking is opt-in. See
 * `gates.duplicateOverlap` in config.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SKILLS_DIR } from './paths.mjs';
import { corpusOverlap, skillDescription, listSkillNames } from './library-eval.mjs';
import { listCandidates } from './candidates.mjs';
import { stagingSkillDir } from './paths.mjs';

/** Above this, a draft is reported as a likely duplicate. Calibrated above; not blocking by default. */
export const DUPLICATE_THRESHOLD = 0.6;

/**
 * BODY-level thresholds, on term CONTAINMENT — asymmetric on purpose, because description overlap
 * alone cannot tell three different situations apart, and only one of them is bad:
 *
 *   duplicate   the same procedure twice          → mutual containment high BOTH directions
 *   split       a focused child extracted from a  → child mostly contained in parent (one-way
 *               kitchen-sink skill                  high), parent NOT contained in child
 *   distinct    different procedures              → both directions low
 *
 * The split case is the one the system is EXPECTED to produce — healing an overgrown skill by
 * breaking it up — so flagging it as a duplicate would fight the intended evolution. Calibrated on
 * the live corpus before choosing numbers:
 *
 *   verbatim duplicate                mutual 1.000
 *   worst LEGITIMATE pair             mutual 0.622  (okta <-> auth0, templated siblings)
 *   simulated split (one section of   one-way 0.996, mutual 0.428
 *     review-jira-ticket as a child)
 *
 * So MUTUAL >= 0.8 sits between the worst legitimate pair and a true duplicate, and ONE-WAY >= 0.8
 * with mutual below that is the split signature. Both are term-bag proxies for "same procedure" —
 * the real verification is behavioral (do they trigger on the same tasks), which is Tier-3-shaped
 * and not built; these classifications are labelled approximate wherever they surface.
 */
export const MUTUAL_CONTAINMENT_DUPLICATE = 0.8;
export const ONE_WAY_CONTAINMENT_SPLIT = 0.8;

const STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'with',
  'use', 'when', 'not', 'do', 'that', 'this', 'is', 'it', 'as', 'by', 'from', 'at', 'be', 'are']);

function bodyTerms(content) {
  const body = String(content ?? '').replace(/^---[\s\S]*?---/, '');
  return new Set((body.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []).filter((w) => !STOPWORDS.has(w)));
}

function containment(A, B) {
  if (!A.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / A.size;
}

/**
 * How this draft's BODY relates to another skill's body. Returns the relationship, not a verdict —
 * a split is information for the reviewer ("consider a heal for the parent to hand off"), never a
 * failure.
 */
export function classifyRelationship(draftContent, otherContent) {
  const draft = bodyTerms(draftContent);
  const other = bodyTerms(otherContent);
  const draftInOther = Number(containment(draft, other).toFixed(3));
  const otherInDraft = Number(containment(other, draft).toFixed(3));
  const mutual = Math.min(draftInOther, otherInDraft);
  let kind = 'distinct';
  if (mutual >= MUTUAL_CONTAINMENT_DUPLICATE) kind = 'duplicate';
  else if (draftInOther >= ONE_WAY_CONTAINMENT_SPLIT) kind = 'split';
  return { kind, draftInOther, otherInDraft, mutual: Number(mutual.toFixed(3)) };
}

/** How many neighbours to report. More than one because the second-nearest is what tells a reviewer
 *  whether a high score is a real duplicate or just a crowded corner of the library. */
const REPORT_N = 3;

function liveSkills() {
  return listSkillNames().map((name) => {
    const p = join(SKILLS_DIR, name, 'SKILL.md');
    const content = existsSync(p) ? readFileSync(p, 'utf8') : '';
    return { name, description: skillDescription(content), content, tokens: 1 };
  });
}

/**
 * Other drafts still in flight. Included deliberately: two candidates authored from the same cluster
 * in the same sitting would BOTH be pending, so a check that only looked at the live corpus would
 * miss the exact case that motivated this — and would keep missing it until one was approved.
 *
 * Rejected and failed candidates are excluded: they are not going to become skills, so flagging a
 * draft against one would be noise.
 */
function pendingDrafts(excludeCandidateId, { includeQueued = false } = {}) {
  const out = [];
  for (const c of listCandidates()) {
    if (c.id === excludeCandidateId) continue;
    if (['rejected', 'failed'].includes(c.status)) continue;
    const p = join(stagingSkillDir(c.id, c.skillName), 'SKILL.md');
    if (!existsSync(p)) {
      // A candidate with no draft yet has only the stand-in description its pre-author check built
      // from the cluster. Comparing a new cluster's stand-in against it is like for like, and it is
      // what keeps several queued candidates from being the same procedure. A written draft is not
      // compared against these, since its real description uses different words.
      const proxy = c.preAuthor?.proxyDescription;
      if (includeQueued && proxy) {
        out.push({ name: `${c.skillName} (queued, not drafted yet)`, description: proxy, content: null, tokens: 1, pending: true, candidateId: c.id });
      }
      continue;
    }
    const content = readFileSync(p, 'utf8');
    out.push({
      name: `${c.skillName} (pending draft)`,
      description: skillDescription(content),
      content,
      tokens: 1,
      pending: true,
      candidateId: c.id,
    });
  }
  return out;
}

/**
 * Nearest existing skills to this draft's description.
 *
 * `description` is passed in rather than read, so a caller can check a draft that is not on disk
 * yet. Returns `{ nearest, matches, threshold, isDuplicate }` — `nearest` may be null when the
 * corpus is empty, which reads as "nothing to compare against", never as "no duplicate".
 */
export function findOverlaps(name, description, { excludeCandidateId, threshold = DUPLICATE_THRESHOLD, draftContent = null, includeQueued = false } = {}) {
  const others = [...liveSkills().filter((s) => s.name !== name), ...pendingDrafts(excludeCandidateId, { includeQueued })];
  if (!description || others.length === 0) {
    return { nearest: null, matches: [], threshold, isDuplicate: false, splitOf: null, comparedAgainst: others.length };
  }

  const all = [...others, { name, description, tokens: 1 }];
  const { docs, score } = corpusOverlap(all);
  const me = docs.find((d) => d.name === name);
  const matches = docs
    .filter((d) => d.name !== name)
    .map((d) => {
      const other = others.find((o) => o.name === d.name);
      return {
        skill: d.name,
        overlap: Number(score(me.terms, d.terms).toFixed(3)),
        pending: !!other?.pending,
        candidateId: other?.candidateId ?? null,
        _content: other?.content ?? null,
      };
    })
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, REPORT_N)
    // Body-level classification for the surfaced matches only — descriptions rank, bodies verify.
    // A description can look similar while the procedures differ (or vice versa), so the verdict a
    // reviewer sees comes from what the skills actually DO, not just how they introduce themselves.
    .map(({ _content, ...m }) => ({
      ...m,
      relationship: draftContent && _content ? classifyRelationship(draftContent, _content) : null,
    }));

  const nearest = matches[0] ?? null;
  // A body-verified duplicate counts regardless of description score; a body-verified SPLIT is
  // exempted even above the description threshold — a child extracted from a kitchen-sink skill
  // shares its parent's vocabulary by construction, and flagging that as a duplicate would fight
  // the exact evolution (break big skills into small ones) the system is meant to perform.
  const dupByBody = matches.some((m) => m.relationship?.kind === 'duplicate');
  const nearestIsSplit = nearest?.relationship?.kind === 'split';
  return {
    nearest,
    matches,
    threshold,
    isDuplicate: dupByBody || (!!nearest && nearest.overlap >= threshold && !nearestIsSplit),
    splitOf: matches.find((m) => m.relationship?.kind === 'split')?.skill ?? null,
    comparedAgainst: others.length,
  };
}

/** Convenience for a staged candidate: read its SKILL.md and check it. */
export function findOverlapsForStaged(candidateId, skillName, opts = {}) {
  const p = join(stagingSkillDir(candidateId, skillName), 'SKILL.md');
  const content = existsSync(p) ? readFileSync(p, 'utf8') : '';
  return findOverlaps(skillName, skillDescription(content), {
    excludeCandidateId: candidateId, draftContent: content, ...opts,
  });
}
