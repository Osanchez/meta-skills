/**
 * What an authored or revised skill must NOT capture from a session, as ONE list.
 *
 * Same pattern as PROHIBITED_IN_SKILLS (tooling/validate.mjs): the prompt renders this list, so the
 * wording a model is told and the wording a test or reviewer checks cannot drift. A prompt rule is
 * advice, not enforcement; the pre-author `final-run` check is the enforced counterpart for dead ends.
 *
 * Failed attempts are still valuable as PITFALLS (what was tried, why it failed, what worked), so the
 * `dead-end-as-procedure` rule bounds that instead of banning it.
 */
export const DO_NOT_CAPTURE = [
  {
    id: 'env-failure',
    label: 'setup problems of one machine (missing binary, expired login, full disk, port already in use)',
    why: 'They describe the machine that produced the session, not the work, and the next reader will not share them.',
  },
  {
    id: 'negative-tool-claim',
    label: 'statements that a tool or command "does not work"',
    why: 'Such claims harden into refusals later. State the condition under which it failed and the fix instead.',
  },
  {
    id: 'transient',
    label: 'transient trouble (timeouts, rate limits, flaky network, one-off retries)',
    why: 'They pass on their own and teach nothing about the task.',
  },
  {
    id: 'dead-end-as-procedure',
    label: 'a sequence of steps that never reached a passing check, presented as a workflow',
    why: 'A failed attempt may only appear as a pitfall: say what was tried and why it failed, attached to the step that did work.',
  },
  {
    id: 'one-off-narrative',
    label: 'ticket ids, dates, PR numbers, or this session\'s file names presented as if general',
    why: 'They are true of one session only; generalise to the kind of thing they stood for.',
  },
];

/** Bullet list for prompts: label plus reason, one line each. */
export function renderDoNotCapture(rules = DO_NOT_CAPTURE) {
  return rules.map(({ label, why }) => `- ${label}. ${why}`).join('\n');
}
