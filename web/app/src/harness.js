/**
 * harness.js — how each evaluation harness is NAMED and DRAWN, in one place.
 *
 * Kiro and Claude Code have different success rates on the same skill, and the results layer
 * (lib/skill-eval.mjs) keeps their measurements apart. That separation is only worth anything if a
 * reader can see it, so every surface that shows a run, a verdict or a queue entry stamps the
 * harness beside it — with the product mark, because a logo is read faster than a word in a table.
 *
 * The ids are the bench's own (bench/lib/eval-harness.mjs: `claude-code`, `kiro-cli`). Anything
 * else — including the `unknown-harness` the reader assigns to runs written before the stamp —
 * renders as unknown, never as a default: absent must not read as Claude.
 */
export const HARNESS_META = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    logo: '/img/claude.svg',
    bills: 'dollars',
    how: 'Claude Code finds the skill in its config folder and decides whether to load it from the description alone.',
  },
  'kiro-cli': {
    id: 'kiro-cli',
    label: 'Kiro',
    logo: '/img/kiro.svg',
    bills: 'credits',
    how: 'Kiro finds the skill in .kiro/skills and loads it when the description fits the task.',
  },
};

/** Providers that draft but are not agent harnesses, so they are kept out of HARNESS_META (which mirrors the bench). */
export const PROVIDER_META = {
  api: {
    id: 'api',
    label: 'Anthropic API',
    logo: '/img/claude.svg',
    bills: 'dollars',
    how: 'The Anthropic API drafts skills, fixes, chat and summaries. It is not an agent harness, so agent evaluation runs use Claude Code or Kiro.',
  },
};

export const UNKNOWN_HARNESS = 'unknown-harness';

/** Metadata for a harness id; unknown ids get an honest placeholder rather than a guess. */
export function harnessMeta(id) {
  if (id && HARNESS_META[id]) return HARNESS_META[id];
  if (id && PROVIDER_META[id]) return PROVIDER_META[id];
  return {
    id: id || UNKNOWN_HARNESS,
    label: id && id !== UNKNOWN_HARNESS ? id : 'harness unknown',
    logo: null,
    bills: null,
    how: "This run is older than harness tracking, so the engine that ran it wasn't recorded.",
    unknown: true,
  };
}

/** The one-sentence rule every harness surface hangs on hover. */
export const HARNESS_RULE = 'Results are kept separate for each harness and never combined. '
  + 'Claude Code and Kiro are different tools that bill in different units, so a pass on one '
  + 'tells you nothing about the other.';

/**
 * Harnesses a skill can be INSTALLED into — the ids scripts/ai/installs-lib.mjs uses. Kept apart
 * from HARNESS_META above on purpose: those ids name the bench's eval runners (`kiro-cli`), these
 * name where a copy lives on this machine (`kiro`), and the two lists are not the same set.
 */
export const INSTALL_HARNESS_META = {
  'claude-code': { id: 'claude-code', label: 'Claude Code', short: 'Claude', logo: '/img/claude.svg' },
  kiro: { id: 'kiro', label: 'Kiro', short: 'Kiro', logo: '/img/kiro.svg' },
  cursor: { id: 'cursor', label: 'Cursor', short: 'Cursor', logo: '/img/cursor.svg' },
  copilot: { id: 'copilot', label: 'Copilot CLI', short: 'Copilot', logo: '/img/copilot.svg' },
  codex: { id: 'codex', label: 'Codex', short: 'Codex', logo: '/img/codex.svg' },
};

/** Metadata for an install harness id; an id this list does not know renders as itself, with no mark. */
export function installHarnessMeta(id) {
  return INSTALL_HARNESS_META[id] ?? { id, label: id, short: id, logo: null };
}
