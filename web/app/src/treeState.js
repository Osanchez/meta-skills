/**
 * treeState.js — which folders in the package explorer are collapsed.
 *
 * A plain module so it can be tested: the rule below is one line of set arithmetic and it was
 * wrong in a way no amount of reading the JSX would show.
 *
 * State is COLLAPSED, not expanded, so a folder that appears later — `tests/fixtures/` created
 * mid-session — is open by default. Tracking "expanded" would hide anything new.
 */

/**
 * Open every ancestor of `openPath`, so a file the component opens ITSELF (a scaffolded test, a
 * deep link, a newly created file) is visible rather than selected invisibly inside a closed folder.
 *
 * This has to be applied ONCE, when the open path changes — not derived on every render.
 *
 * The bug it replaces: the reveal was computed inline each render and passed down AS the collapsed
 * set, so it silently overrode the user's own clicks. Any ancestor of the open file could not be
 * collapsed at all — the chevron updated state, the next render deleted it again, and the folder
 * sprang back open with no indication that anything had happened. With the default open file at the
 * package root nothing is an ancestor, so the tree looked fine until you opened a file inside a
 * folder, which is the normal case.
 *
 * Returns the SAME set when nothing changed. Identity matters: this feeds a `setState` updater, and
 * a fresh Set every time is a re-render on every render.
 */
export function revealAncestors(collapsed, openPath) {
  if (!openPath) return collapsed;
  const parts = openPath.split('/');
  let next = null;
  for (let i = 1; i < parts.length; i += 1) {
    const ancestor = parts.slice(0, i).join('/');
    if (!collapsed.has(ancestor)) continue;
    next = next ?? new Set(collapsed);
    next.delete(ancestor);
  }
  return next ?? collapsed;
}

/** Toggle one folder. Same identity contract as above — always a new set, because it always changes. */
export function toggleCollapsed(collapsed, path) {
  const next = new Set(collapsed);
  if (next.has(path)) next.delete(path); else next.add(path);
  return next;
}
