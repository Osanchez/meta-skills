/**
 * skill-name.mjs — what a skill may be called.
 *
 * A skill's name is how a router, a reviewer and a directory listing refer to it, so it has to say
 * what the skill does. The meta-skills pipeline named auto-drafted candidates after the cluster id
 * that produced them (`auto-motif-2683e59d-2687-430a-9e55-7072d8c49bc7-2`,
 * `auto-authoring-unknown-repo-bash-code-grep-read-task-write`), and the model copied that into the
 * SKILL.md frontmatter, so the placeholder became the skill's name. The shipped library already
 * follows these rules — its longest name is 28 characters and 4 words — so they codify it.
 *
 * Rules:
 *   - kebab-case: lower-case letters and digits, words joined by single hyphens
 *   - 2 to 5 words, at most 32 characters
 *   - no id-shaped word: a hex run of 6+ characters, or 4+ digits (a UUID, a hash, a timestamp)
 *   - no pipeline placeholder word (auto, motif, authoring, candidate, draft, untitled, unknown, …)
 *   - no word repeated
 */

export const SKILL_NAME_MAX_CHARS = 32;
export const SKILL_NAME_MIN_WORDS = 2;
export const SKILL_NAME_MAX_WORDS = 5;

const KEBAB = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PLACEHOLDER_WORDS = new Set([
  'auto', 'motif', 'authoring', 'candidate', 'draft', 'untitled', 'unknown', 'unnamed',
  'misc', 'tmp', 'temp', 'rev', 'placeholder', 'todo', 'foo', 'bar',
]);

/** @returns {{ ok: boolean, problems: string[] }} */
export function checkSkillName(name) {
  const problems = [];
  const n = String(name ?? '');
  if (!KEBAB.test(n)) {
    problems.push('must be kebab-case: lower-case letters and digits, words joined by single hyphens');
    return { ok: false, problems };
  }
  if (n.length > SKILL_NAME_MAX_CHARS) problems.push(`is ${n.length} characters; the limit is ${SKILL_NAME_MAX_CHARS}`);
  const words = n.split('-');
  if (words.length < SKILL_NAME_MIN_WORDS) problems.push(`has ${words.length} word; use ${SKILL_NAME_MIN_WORDS}–${SKILL_NAME_MAX_WORDS} words that say what it does (e.g. verb-object: ship-pr, report-bug)`);
  if (words.length > SKILL_NAME_MAX_WORDS) problems.push(`has ${words.length} words; the limit is ${SKILL_NAME_MAX_WORDS}`);
  const idLike = words.filter((w) => /^[0-9a-f]{6,}$/.test(w) || /\d{4,}/.test(w));
  if (idLike.length) problems.push(`contains an id-shaped word (${idLike.join(', ')}) — name what the skill does, not where it came from`);
  const placeholders = words.filter((w) => PLACEHOLDER_WORDS.has(w));
  if (placeholders.length) problems.push(`contains a placeholder word (${placeholders.join(', ')})`);
  const repeated = words.filter((w, i) => words.indexOf(w) !== i);
  if (repeated.length) problems.push(`repeats a word (${[...new Set(repeated)].join(', ')})`);
  return { ok: problems.length === 0, problems };
}

/** The rules as prose, for a prompt or an error message — one source, so they cannot drift. */
export function skillNameRules() {
  return [
    `kebab-case, ${SKILL_NAME_MIN_WORDS}–${SKILL_NAME_MAX_WORDS} words, at most ${SKILL_NAME_MAX_CHARS} characters`,
    'says what the skill DOES, verb-object where it fits (ship-pr, report-bug, spin-worker-services, write-db-tests)',
    'no ids, hashes, timestamps or pipeline words (auto, motif, authoring, candidate, draft, unknown)',
  ].join('; ');
}
