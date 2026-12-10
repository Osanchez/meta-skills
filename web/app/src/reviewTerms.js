/**
 * reviewTerms.js — plain-English definitions for every badge on the Review queue.
 *
 * Same rule as evalTerms.js, and for the same reason: a badge reading `unknown` next to a session
 * card tells a reader nothing, and worse, it *looks* like a fault. It is not — it means no evidence
 * has been gathered yet. A one-word status with no definition anywhere on screen is a puzzle, and
 * the reader's guess is usually wrong in the pessimistic direction.
 *
 * Wording rules carried over:
 *   - never let an absent signal read as a negative one;
 *   - say what the badge means for what happens NEXT, since that is what the reader is deciding;
 *   - distinguish "not measured yet" from "measured, inconclusive" — they look identical and only
 *     one of them is worth acting on.
 */

/** What kind of work the session was, inferred from what the agent actually did. */
export const WORK_TYPE_TERMS = {
  feature: 'New behaviour was built. This kind of session is the best source for a new skill.',
  bugfix: 'Something broken was repaired.',
  test: 'Test coverage was written or extended.',
  investigation: 'Reading and diagnosis, with little or no code changed.',
  ops: 'Environment, deployment, or tooling work rather than product code.',
  docs: 'Documentation only.',
  refactor: 'Code restructured without changing behaviour.',
};

/** Where the session was captured from. Claude is the default and stays unlabelled. */
export const SOURCE_TERMS = {
  kiro: 'Imported from a Kiro session. (Claude Code sessions are recorded by hooks instead.)',
};

/** Candidate lifecycle — a drafted skill's position between authoring and going live. */
export const CANDIDATE_TERMS = {
  clustered: {
    tone: 'muted',
    short: 'Work that keeps coming up and has no skill yet. Nothing drafted so far.',
    long: 'Enough recorded sessions did the same kind of work to make a skill worth writing. The '
      + 'authoring job will draft one from them the next time it runs.',
  },
  authoring: {
    tone: 'accent',
    short: 'A model is writing the draft right now.',
    long: 'This is the one step that costs money. The result is a draft waiting for review. It '
      + 'does not go live on its own.',
  },
  gated: {
    tone: 'warn',
    short: 'Drafted, and now going through the automatic checks (format and quality rubric).',
    long: 'These checks look at how the skill is written and laid out. They cannot tell whether it '
      + 'actually helps an agent. A skill has to pass them, but passing is not enough by itself.',
  },
  awaiting_review: {
    tone: 'accent',
    short: 'Passed the automatic checks. Waiting for a person to decide.',
    long: 'Nothing gets into the skill library unless someone approves it here. Approve it to open '
      + 'a PR, or reject it and say why.',
  },
  approved: {
    tone: 'ok',
    short: 'A person approved it. Ready to open a PR.',
    long: 'This is where the automatic steps end. The skill still goes in through a normal PR, '
      + 'so it gets a regular code review before anyone can use it.',
  },
  rejected: {
    tone: 'bad',
    short: 'A person turned it down and wrote down why.',
    long: 'The record is kept so the same weak idea is recognised next time, instead of being '
      + 'proposed again and again.',
  },
  failed: {
    tone: 'bad',
    short: 'It could not be drafted, or the draft failed a check.',
    long: 'Either the model wrote something unusable, or the draft broke a format or rubric rule. '
      + 'The reason is saved with the draft.',
  },
};

/** Why a captured session was thrown away instead of stored. */
export const DROP_TERMS = {
  'verify-failed': 'Secrets were scrubbed out, but a second scan still found something that looked '
    + 'like a password or key. The whole session was thrown away so no secret could be stored.',
  'denied-path': 'The session touched a file on the list of sensitive paths, so it was thrown away '
    + 'without being stored.',
};
