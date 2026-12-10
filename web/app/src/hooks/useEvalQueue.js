/**
 * useEvalQueue — the ONE read of the measurement queue a page makes.
 *
 * Polled while anything is queued or running, so a card that submitted a run watches it without a
 * poller of its own. Lifted out of the Tier-3 card so the gate HEADER above it can say "running"
 * while folded — the card used to be the only thing that knew, and it sat inside a section that is
 * collapsed by default, which is how a run in flight was invisible on the very tab that started it.
 */
import { useEffect } from 'react';
import { api } from '../api.js';
import { useApi } from '../useApi.js';

export function queueBusy(queue) {
  return !!queue?.entries?.some((e) => e.status === 'queued' || e.status === 'running');
}

/** This skill's in-flight entry (queued or running), newest first; `kind` narrows to one experiment. */
export function liveEntryFor(queue, skill, kind = null) {
  return [...(queue?.entries ?? [])].reverse().find((e) => e.skill === skill
    && (!kind || (e.kind ?? 'lift') === kind)
    && (e.status === 'queued' || e.status === 'running')) ?? null;
}

export function useEvalQueue({ intervalMs = 4000 } = {}) {
  const { data, error, reload } = useApi(() => api.evalQueue(), []);
  const busy = queueBusy(data?.queue);
  useEffect(() => {
    if (!busy) return undefined;
    const t = setInterval(reload, intervalMs);
    return () => clearInterval(t);
  }, [busy, reload, intervalMs]);
  return { data, error, reload, busy };
}
