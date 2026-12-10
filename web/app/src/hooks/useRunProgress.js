/**
 * useRunProgress — follow one Tier-3 run's record while it is in flight.
 *
 * The record at /api/runs/:id carries a `progress` object that tier3-runner rewrites on every step
 * the bench script reports (see lib/tier3-progress.mjs). Polled, not streamed: the queue card on
 * the Skills tab already polls the queue every 4s, and a second transport for the same screen is a
 * second thing that can disagree with it. Three seconds is well under the length of any step a
 * human would notice — the shortest is cutting a worktree, the longest is an agent call of several
 * minutes — so the screen is never more than one glance behind the run.
 *
 * `live` false fetches ONCE, for a finished run whose last state the card shows as "last status".
 */
import { useEffect, useState } from 'react';
import { api } from '../api.js';

export function useRunProgress(runId, { live = false, intervalMs = 3000 } = {}) {
  const [run, setRun] = useState(null);
  useEffect(() => {
    if (!runId) { setRun(null); return undefined; }
    let alive = true;
    const load = () => api.run(runId).then((r) => { if (alive && r?.run) setRun(r.run); });
    load();
    if (!live) return () => { alive = false; };
    const t = setInterval(load, intervalMs);
    return () => { alive = false; clearInterval(t); };
  }, [runId, live, intervalMs]);
  return run;
}

/** A clock that ticks, so "agent running for 2m 14s" counts up between polls. */
export function useNow(tickMs = 1000, enabled = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    const t = setInterval(() => setNow(Date.now()), tickMs);
    return () => clearInterval(t);
  }, [tickMs, enabled]);
  return now;
}
