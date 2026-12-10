/**
 * skill-package.mjs — what belongs in a DISTRIBUTED skill package, and what only belongs in the
 * canonical source.
 *
 * A skill's tests live beside it (`.ai-shared/skills/<name>/tests/`) so they are versioned and
 * reviewed with the skill they describe. They must NOT travel with it when it is installed or
 * projected, for one non-negotiable reason: a test file contains the EXPECT block — every required
 * path and regex the run is graded on. `openskills install` copies a skill directory recursively
 * (`cpSync(skillDir, target, { recursive: true })`), so an unfiltered install would place the
 * grading rubric inside `~/.claude/skills/<name>/tests/`, where the agent under test can read it.
 *
 * That leak would not merely add noise — it only exists in the WITH-skill condition, so it would
 * inflate measured lift specifically, in the direction that makes a skill look good. A number
 * produced that way is worse than no number.
 *
 * Excluding these entries also keeps the projected copies byte-comparable to the source, which is
 * what check-generated.mjs asserts — so the exclusion must be applied to the content hash and the
 * copy together, never one without the other.
 */

/** Top-level entries inside a skill directory that are source-only, never distributed. */
// `eval-contract.md` is the grader's answer key (the expected commands, a known-good trace) — the
// same kind of eval instrument as tests/, so it is not shipped either. It was, and an agent with the
// skill installed could read the contract it was being graded against.
export const SKILL_PACKAGE_EXCLUDE = ['tests', 'eval-contract.md'];

/**
 * Is `relPath` (a skill-root-relative POSIX path) excluded from the distributed package?
 * Matches the entry itself and everything beneath it.
 */
export function isExcludedFromPackage(relPath) {
  const first = String(relPath).replaceAll('\\', '/').replace(/^\.\//, '').split('/')[0];
  return SKILL_PACKAGE_EXCLUDE.includes(first);
}

/** `filter` for node:fs `cp`/`cpSync`: keeps everything except excluded top-level entries. */
export function packageCopyFilter(skillRootAbs) {
  const root = String(skillRootAbs).replaceAll('\\', '/').replace(/\/+$/, '');
  return (src) => {
    const s = String(src).replaceAll('\\', '/');
    if (s === root) return true;
    if (!s.startsWith(root + '/')) return true;
    return !isExcludedFromPackage(s.slice(root.length + 1));
  };
}
