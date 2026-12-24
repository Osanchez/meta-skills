/**
 * approval.mjs — the single rule for whether a candidate may be approved.
 *
 * Lives in one place, server-side, because it is a real gate and not a UI affordance. A disabled
 * button is a hint; if approval is only enforced by the button being greyed out, a POST straight to
 * the endpoint bypasses the whole review standard. The UI asks this module what to render, and the
 * route asks the SAME module before acting, so the two cannot drift.
 *
 * The rules, in the order a reader needs them:
 *
 *   1. The candidate must be sitting in `awaiting_review`. Anything else is not a thing to approve.
 *   2. The free gates must have run and passed — structure, safety, the structure rubric at >= 85, and
 *      the advisory rubric. These are free and deterministic, so there is no excuse for skipping.
 *   3. Tier 3 must have been RUN for this skill. This is the expensive one, and requiring it is a
 *      deliberate choice: the free gates measure whether a skill is SHAPED like a good skill, and
 *      33 of 35 skills score 100/100 on that, so passing them says nearly nothing about whether the
 *      skill helps. Approving on the free gates alone is exactly the failure this layer exists to
 *      prevent — a plausible-looking skill shipped with no evidence behind it.
 *      It is the one check a person can waive, with a written reason, because it can not run
 *      everywhere. Only when it is the last thing missing, and never over a run that FAILED: that is
 *      a cause to fix, not a missing measurement. See `waivable` and `buildWaiver`.
 *   4. In a domain library, the draft must have a folder to go in and meet that repo's rules.
 *
 * Note on the advisory rubric being required here: measured against the LIVE corpus, most existing
 * skills would not clear it (30 of 35 exceed the token ceiling). That is a deliberate difference in
 * standard, not an oversight — this gate applies to NEW candidates coming through review, where a
 * higher bar costs nothing already shipped. It is emphatically NOT a statement that the existing
 * corpus is bad, and it must never be used to retro-fail a shipped skill.
 */

import { readTier3Result } from './skill-eval.mjs';
import { stagingSkillDir } from './paths.mjs';
import { checkLibraryRules, otherLibraryError, outOfDateError, placementOf, stagedHash } from './library-rules.mjs';

/** The Structure score a candidate must reach. Matches the threshold the gate itself already uses. */
export const STRUCTURE_THRESHOLD = 85;

/**
 * The rows that stand between a draft and approval on the FREE checks — everything approval
 * requires except the status and Tier 3: blocking gate rows, and the advisory rows approval holds
 * a candidate to. Authoring aims at exactly this, so a draft is not declared finished on a lighter
 * bar than the one a reviewer is then held to.
 */
export function freeApprovalGaps(gateResult) {
  const rows = gateResult?.rows ?? [];
  return {
    blocking: rows.filter((r) => r.pass === false && !r.advisory),
    advisory: rows.filter((r) => r.pass === false && r.advisory),
  };
}

/** True when a draft would pass every free approval check (see freeApprovalGaps). */
export function meetsFreeApprovalBar(gateResult) {
  return !!gateResult?.overallPass && freeApprovalGaps(gateResult).advisory.length === 0;
}

/**
 * @returns {{ canApprove: boolean, reasons: string[], checks: Array<{id,label,pass,detail,waivable?}> }}
 * `reasons` is empty exactly when `canApprove` is true. Every check is reported whether it passed
 * or not, so the reviewer sees the whole standard rather than only the first thing blocking them.
 * `waivable: true` is on the Tier 3 check exactly when approval without an agent test is possible now.
 */
export function approvalState(candidate) {
  const checks = [];
  const g = candidate?.gateResult ?? null;
  // Results are about the files they were made from, contract and tests included.
  const isCurrent = !!g && !!candidate.id && g.stagedHash === stagedHash(stagingSkillDir(candidate.id, candidate.skillName));

  checks.push({
    id: 'status',
    label: 'Waiting for review',
    pass: candidate?.status === 'awaiting_review',
    detail: candidate?.status === 'awaiting_review'
      ? 'The draft is in the review queue.'
      : `Status is "${candidate?.status ?? 'unknown'}". Only a draft that is waiting for review can be approved.`,
  });

  checks.push({
    id: 'gates-ran',
    label: 'Free checks have run',
    pass: isCurrent,
    detail: isCurrent ? 'Structure, safety and rubric checks have results.'
      : g ? 'The draft has changed since the free checks ran. Run them again.'
        : 'The free checks have not run on this draft yet.',
  });

  checks.push({
    id: 'gates-pass',
    label: 'Free checks pass',
    pass: !!g?.overallPass,
    detail: !g ? 'Not run yet.'
      : g.overallPass ? 'No blocking check failed.'
        : `${(g.rows ?? []).filter((r) => r.pass === false && !r.advisory).length} blocking check(s) failed.`,
  });

  const structure = g?.structureScore ?? null;
  checks.push({
    id: 'structure',
    label: `Structure score at least ${STRUCTURE_THRESHOLD}`,
    pass: typeof structure === 'number' && structure >= STRUCTURE_THRESHOLD,
    detail: typeof structure === 'number'
      ? `Scored ${structure}/100. This only measures whether the skill follows the template. It says nothing about whether the skill helps.`
      : 'No structure score recorded.',
  });

  // Advisory rows are reported by the gate but excluded from overallPass on purpose (see gates.mjs).
  // Approval holds them to a higher standard than shipping does — see the header note.
  const advisoryRows = (g?.rows ?? []).filter((r) => r.advisory && r.pass !== null);
  const advisoryFailed = advisoryRows.filter((r) => r.pass === false);
  checks.push({
    id: 'advisory',
    label: 'Advisory checks pass',
    pass: advisoryRows.length > 0 && advisoryFailed.length === 0,
    detail: advisoryRows.length === 0
      ? 'No advisory rows recorded.'
      : advisoryFailed.length === 0
        ? `All ${advisoryRows.length} advisory check(s) pass.`
        : `${advisoryFailed.length} of ${advisoryRows.length} advisory check(s) fail: `
          + `${advisoryFailed.slice(0, 3).map((r) => r.label).join('; ')}${advisoryFailed.length > 3 ? '…' : ''}`,
  });

  const otherLibrary = otherLibraryError(candidate);
  if (otherLibrary) checks.push({ id: 'library', label: 'Made for this library', pass: false, detail: otherLibrary });

  const placement = otherLibrary ? null : placementOf(candidate);
  if (placement) {
    checks.push({
      id: 'placement',
      label: 'Folder in the library is set',
      pass: placement.errors.length === 0,
      detail: placement.errors.length ? placement.errors.join(' ') : `Goes in ${placement.path}/.`,
    });
    const outOfDate = outOfDateError(candidate);
    checks.push({
      id: 'up-to-date',
      label: 'Made from the current version',
      pass: !outOfDate,
      detail: outOfDate ?? (placement.isNew ? 'This skill is new, so there is no earlier version.' : 'The skill on origin, as last fetched, is the version this draft was made from.'),
    });
    // Read from the files as they are now: they may have been edited since the free checks ran, and
    // a draft can not be edited any more once it is approved.
    const { errors, warnings } = checkLibraryRules({ dir: stagingSkillDir(candidate.id, candidate.skillName), name: candidate.skillName });
    checks.push({
      id: 'library-rules',
      label: 'Library rules pass',
      pass: errors.length === 0,
      detail: (errors.length ? `This library would refuse the draft: ${errors.join('; ')}.` : 'The draft meets the rules of this library.')
        + (warnings.length ? ` Check before it becomes public: ${warnings.join('; ')}.` : ''),
      warnings,
    });
  }

  // Tier 3 is read from the skill's own results, not from the gate rows: the gate records a
  // point-in-time snapshot, while this must reflect whether a measurement exists NOW.
  const tier3 = candidate?.skillName ? readTier3Result(candidate.skillName) : null;
  const liftMeasured = !!tier3 && tier3.liftMeasured !== false;
  // A run whose agents errored is reported as FAILED (not "never run"): the reviewer must see the cause.
  const agentFailure = tier3?.agentFailure && !tier3.agentFailure.partial ? tier3.agentFailure : null;
  const waivable = !liftMeasured && !tier3?.agentFailure && checks.every((c) => c.pass);
  checks.push({
    id: 'tier3',
    label: 'Tier 3 has been run (costs money)',
    pass: liftMeasured,
    detail: liftMeasured
      ? 'A real agent run has compared this skill against working with no skill.'
      : agentFailure
        ? `the agent runs failed: ${agentFailure.error ?? 'unknown error'}. Nothing was measured, so fix the cause and rerun Tier 3.`
        : 'No agent has run this skill\'s tests yet. The free checks above cannot tell you whether it '
        + 'helps. Only an agent run can, so it is required before approval.',
    ...(waivable ? { waivable: true } : {}),
  });

  const reasons = checks.filter((c) => !c.pass).map((c) => c.detail);
  return { canApprove: reasons.length === 0, reasons, checks, structureThreshold: STRUCTURE_THRESHOLD };
}

export const WAIVER_REASON_MAX = 500;

/**
 * The record of an approval without an agent test: `{ withoutAgentTest: true, reason, at }`, or
 * `{ error }` when the reason is not usable. Whether it MAY be waived is approvalState's answer.
 */
export function buildWaiver(reason, now = new Date()) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text || text.length > WAIVER_REASON_MAX) {
    return { error: `Approving without an agent test needs a reason of 1 to ${WAIVER_REASON_MAX} characters.` };
  }
  return { waiver: { withoutAgentTest: true, reason: text, at: now.toISOString() } };
}
