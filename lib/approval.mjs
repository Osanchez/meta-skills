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
 *
 * Note on the advisory rubric being required here: measured against the LIVE corpus, most existing
 * skills would not clear it (30 of 35 exceed the token ceiling). That is a deliberate difference in
 * standard, not an oversight — this gate applies to NEW candidates coming through review, where a
 * higher bar costs nothing already shipped. It is emphatically NOT a statement that the existing
 * corpus is bad, and it must never be used to retro-fail a shipped skill.
 */

import { readTier3Result } from './skill-eval.mjs';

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
 * @returns {{ canApprove: boolean, reasons: string[], checks: Array<{id,label,pass,detail}> }}
 * `reasons` is empty exactly when `canApprove` is true. Every check is reported whether it passed
 * or not, so the reviewer sees the whole standard rather than only the first thing blocking them.
 */
export function approvalState(candidate) {
  const checks = [];
  const g = candidate?.gateResult ?? null;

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
    pass: !!g,
    detail: g ? 'Structure, safety and rubric checks have results.'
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

  // Tier 3 is read from the skill's own results, not from the gate rows: the gate records a
  // point-in-time snapshot, while this must reflect whether a measurement exists NOW.
  const tier3 = candidate?.skillName ? readTier3Result(candidate.skillName) : null;
  const liftMeasured = !!tier3 && tier3.liftMeasured !== false;
  // A run whose agents errored is reported as FAILED (not "never run"): the reviewer must see the cause.
  const agentFailure = tier3?.agentFailure && !tier3.agentFailure.partial ? tier3.agentFailure : null;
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
  });

  const reasons = checks.filter((c) => !c.pass).map((c) => c.detail);
  return { canApprove: reasons.length === 0, reasons, checks, structureThreshold: STRUCTURE_THRESHOLD };
}
