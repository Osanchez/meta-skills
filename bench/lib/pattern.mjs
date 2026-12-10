/**
 * pattern.mjs — compile a test/contract pattern. Every assertion pattern goes through here, so the
 * validator, the scorer and the trajectory checker cannot disagree about what a pattern means.
 *
 * Patterns are JavaScript regexes matched with `i` and `m`. Models authoring skills write the
 * Python/PCRE inline-flag prefix out of habit — `(?i)migration` — which JavaScript rejects as
 * "Invalid group". A real auto-fixed draft shipped six of them, so its test counted as absent on
 * every revision. A LEADING inline-flag group is read as the flags it names (i, m, s); anywhere
 * else it is still an error, because JavaScript cannot scope a flag to part of a pattern.
 */

const LEADING_FLAGS = /^\(\?([ims]+)\)/;

/** Split a leading `(?flags)` off. Returns the pattern body and the extra JS flags it asked for. */
export function normalizePattern(pattern) {
  const src = String(pattern ?? '');
  const m = src.match(LEADING_FLAGS);
  if (!m) return { source: src, flags: '' };
  return { source: src.slice(m[0].length), flags: [...new Set(m[1])].join('') };
}

/** The RegExp for a pattern: always `i` and `m`, plus `s` if a leading `(?s)` asked for it. */
export function compilePattern(pattern) {
  const { source, flags } = normalizePattern(pattern);
  const all = new Set(['i', 'm', ...flags]);
  return new RegExp(source, [...all].join(''));
}
