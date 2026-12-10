import { formatTimestamp } from './time.js';
/**
 * gitLabels.js — how a git "last changed" answer is worded.
 *
 * A plain module, not part of the component, for one reason: the three states below are the part
 * that can silently lie, and a `.jsx` file cannot be imported by `node --test`. Same arrangement as
 * `evalTerms.js` — wording that carries a claim lives where a test can reach it.
 *
 * The claim being made is narrow. Git knows who authored the last COMMIT that touched a file. That
 * is not the same as who last CHANGED it — a working-tree edit has no author yet, and a squash-merge
 * attributes the whole branch to whoever merged it. Both are stated rather than smoothed over.
 */

/** Coarse on purpose: "who and roughly when" is the question, and an exact clock reading invites a
 *  precision the git answer does not have (it is the AUTHOR date, not when it landed). */
export function relTime(iso) {
  return formatTimestamp(iso);
}

/**
 * "Last changed" for one file, or '' when there is nothing true to say.
 *
 * THREE states, deliberately distinguished — collapsing them is how a UI ends up asserting an
 * author it does not have:
 *
 *   committed    who and when, from git.
 *   uncommitted  the working tree disagrees with git, so the last CHANGE has no author yet. Said
 *                as "uncommitted", never as the previous committer's name — that name is the
 *                author of the change BEFORE the one you are looking at, which is the single most
 *                misleading thing this field could say.
 *   unknown      no git entry at all. Renders NOTHING, because an empty field and an unanswerable
 *                one look identical and only one of them is a gap somebody should act on. The
 *                staged draft in the review queue is this case: it lives under `state/staging/`
 *                and is not in a repo, so there is no history to show and none is invented.
 */
export function lastChangedLabel(lc) {
  if (!lc) return '';
  if (lc.uncommitted) return lc.author ? `uncommitted · was ${lc.author}` : 'uncommitted';
  if (!lc.author) return '';
  const when = relTime(lc.date);
  return when ? `${lc.author} · ${when}` : lc.author;
}

/** The same fact spelled out for a tooltip, where there is room for the commit it came from. */
export function lastChangedTitle(path, lc) {
  const label = lastChangedLabel(lc);
  if (!label) return path;
  const commit = lc.sha && !lc.uncommitted ? `\n${lc.sha} ${lc.subject ?? ''}`.trimEnd() : '';
  return `${path}\nLast changed: ${label}${commit}`;
}

/** Why the field is missing / flagged, for the tooltip on the header row. */
export function lastChangedHint(lc) {
  if (lc?.uncommitted) return 'Changed on disk since the last commit, so git cannot say who made this change yet.';
  return `${lc?.sha ?? ''} ${lc?.subject ?? ''}`.trim();
}
