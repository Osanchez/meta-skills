import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';

/**
 * One fetch per endpoint, shared by every widget that needs it.
 *
 * When the dashboard was a fixed stack, four `useApi` calls at the top and props all the way down
 * was fine. A widget board cannot do that: which widgets are mounted is a runtime decision, so
 * either every widget fetches for itself — four widgets reading `/api/metrics/dead` would fetch it
 * four times — or something upstream fetches once and hands it out.
 *
 * It is also LAZY BY NEED. A board with only the score trend on it must not pay for the skills
 * scan, which recomputes every skill's gates on the server. Each widget declares `needs` in the
 * registry; the board unions them and only those sources load.
 */
const SOURCES = {
  summary: () => api.metricsSummary(),
  classification: () => api.metricsClassification(),
  dead: () => api.metricsDead('all'),
  skills: () => api.metricsSkills(),
  libraryEvals: () => api.libraryEvals(100),
};

export const DATA_SOURCES = Object.keys(SOURCES);

export function useDashboardData(needs) {
  // Sorted + joined so a re-render with an equivalent set does not retrigger every fetch.
  const key = useMemo(() => [...new Set(needs)].filter((n) => SOURCES[n]).sort().join(','), [needs]);
  const [state, setState] = useState({});
  // What has already been requested, so adding a widget fetches only ITS source and does not
  // re-request the four already on screen.
  const requested = useRef(new Set());

  useEffect(() => {
    let alive = true;
    for (const name of key ? key.split(',') : []) {
      if (requested.current.has(name)) continue;
      requested.current.add(name);
      setState((s) => ({ ...s, [name]: { ...(s[name] || {}), loading: true } }));
      Promise.resolve(SOURCES[name]())
        .then((data) => alive && setState((s) => ({ ...s, [name]: { data, error: null, loading: false } })))
        .catch((error) => alive && setState((s) => ({ ...s, [name]: { data: null, error, loading: false } })));
    }
    return () => { alive = false; };
  }, [key]);

  const reload = useMemo(() => () => {
    requested.current = new Set();
    setState({});
  }, []);

  return { sources: state, reload };
}
