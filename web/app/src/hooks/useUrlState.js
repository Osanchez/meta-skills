/**
 * useUrlState — keep view state in the URL instead of component state.
 *
 * The bug that motivated it: deleting a file in the review queue reloaded the candidate, the detail
 * component remounted, and the tab reset — dropping the reviewer back to Gates from Files, losing
 * the file they had open. Any reload, any parent refresh, and any browser Back took the same state
 * with it, and none of it survived sharing a link.
 *
 * Keeping it in the URL fixes all of those at once: a refresh lands where you were, Back does what
 * Back should, and a link to "this candidate's Files tab with SKILL.md open" is just a URL.
 *
 * `replace: true` by default — a tab click is not a navigation someone wants to press Back through
 * twenty times. Deep links (a candidate, a skill) push instead, because those ARE navigations.
 */

import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useUrlState(key, fallback = '', { replace = true } = {}) {
  const [params, setParams] = useSearchParams();
  const value = params.get(key) ?? fallback;

  const set = useCallback((next) => {
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      // An empty value REMOVES the param rather than leaving `?tab=` behind — a URL full of empty
      // keys is noise, and "absent" and "empty" must not become two different states.
      if (next === null || next === undefined || next === '' || next === fallback) p.delete(key);
      else p.set(key, String(next));
      return p;
    }, { replace });
  }, [key, fallback, replace, setParams]);

  return [value, set];
}

/** Several keys at once, so one action does not queue several history entries that fight. */
export function useUrlStates(defaults, { replace = true } = {}) {
  const [params, setParams] = useSearchParams();
  const values = {};
  for (const [k, d] of Object.entries(defaults)) values[k] = params.get(k) ?? d;

  const patch = useCallback((next) => {
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(next)) {
        if (v === null || v === undefined || v === '' || v === defaults[k]) p.delete(k);
        else p.set(k, String(v));
      }
      return p;
    }, { replace });
  }, [defaults, replace, setParams]);

  return [values, patch];
}
