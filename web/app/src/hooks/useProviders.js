import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api.js';
import { getProviders, setProviders, subscribeProviders } from '../harness.js';

let inflight = null;

/** Fetch /api/providers once and cache it in harness.js. `fresh` refetches (after a key is saved). */
export function loadProviders({ fresh = false } = {}) {
  if (inflight && !fresh) return inflight;
  inflight = api.providers().then((p) => { setProviders(p); return p; }).catch(() => null);
  return inflight;
}

/**
 * The provider registry as the server serves it: { defaultProvider, jobs, providers: [{id, label,
 * family, billing, costSource, keyEnv, keySet, models, jobDefaults}] }, or null until loaded.
 * Every component that draws a run label calls this so it redraws once the list arrives.
 */
export function useProviders() {
  const data = useSyncExternalStore(subscribeProviders, getProviders, getProviders);
  useEffect(() => { if (!getProviders()) loadProviders(); }, []);
  return { data, reload: () => loadProviders({ fresh: true }) };
}
