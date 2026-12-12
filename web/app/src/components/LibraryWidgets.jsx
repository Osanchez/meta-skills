import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { Card, SectionTitle, Empty, Loading, ErrorNote } from './ui.jsx';
import { formatDate } from '../time.js';

/**
 * Two dashboard widgets for the library lifecycle. They are registered in
 * web/app/src/widgets/registry.jsx (`stale-skills`, `revisions-unused`) with `needs: []`, because
 * they read /api/skills themselves: that endpoint carries `lifecycle` and `revisionInfo`, and the
 * shared `skills` source on the board is /api/metrics/skills, which does not.
 *
 * Both widgets share one fetch (a short-lived promise cache) so a board with both does not pay for
 * the library scan twice.
 */

let cache = null;
const TTL_MS = 30_000;
function loadSkills(force = false) {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.promise;
  const promise = api.skills();
  cache = { at: Date.now(), promise };
  promise.catch(() => { if (cache?.promise === promise) cache = null; });
  return promise;
}

function useLibrary() {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  useEffect(() => {
    let alive = true;
    loadSkills().then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => alive && setState({ data: null, error, loading: false }));
    return () => { alive = false; };
  }, []);
  return state;
}

function Row({ name, right, onOpen }) {
  return (
    <button className="flex w-full items-center justify-between gap-3 py-2 text-left" onClick={() => onOpen(name)}>
      <span className="truncate font-medium text-ink">{name}</span>
      <span className="shrink-0 text-xs text-muted">{right}</span>
    </button>
  );
}

/** Count and the top 5 stale skills, longest-stale first. */
export function StaleSkillsWidget() {
  const nav = useNavigate();
  const { data, error, loading } = useLibrary();
  if (loading) return <Card className="flex h-full flex-col"><Loading label="Loading skills…" /></Card>;
  if (error) return <Card className="flex h-full flex-col"><ErrorNote error={error} /></Card>;
  const stale = (data?.skills ?? [])
    .filter((s) => s.lifecycle?.state === 'stale')
    .sort((a, b) => String(a.lifecycle.since ?? '').localeCompare(String(b.lifecycle.since ?? '')));
  const unknown = (data?.skills ?? []).filter((s) => !s.lifecycle).length;
  return (
    <Card className="flex h-full flex-col">
      <SectionTitle info="Skills with no recorded real use for a long time, or that never fired since they were added or last revised. This is advisory. Review proposes archiving; nothing moves until you accept and the pull request is merged.">
        Stale skills ({stale.length})
      </SectionTitle>
      <div className="mt-2 min-h-0 flex-1 divide-y divide-hair overflow-y-auto">
        {stale.length === 0
          ? <Empty>{unknown ? 'No stale skills found, but session history could not be read for some.' : 'No stale skills.'}</Empty>
          : stale.slice(0, 5).map((s) => (
            <Row key={s.name} name={s.name} onOpen={(n) => nav(`/assets/skills/${n}`)}
              right={s.lifecycle.since ? `stale since ${formatDate(s.lifecycle.since)}` : 'stale'} />
          ))}
        {stale.length > 5 ? <p className="pt-2 text-xs text-muted">and {stale.length - 5} more. Filter the Skills page by Lifecycle: stale.</p> : null}
      </div>
    </Card>
  );
}

/** Skills whose newest revision no session has used yet, oldest revision first. */
export function RevisionsNotUsedWidget() {
  const nav = useNavigate();
  const { data, error, loading } = useLibrary();
  if (loading) return <Card className="flex h-full flex-col"><Loading label="Loading skills…" /></Card>;
  if (error) return <Card className="flex h-full flex-col"><ErrorNote error={error} /></Card>;
  const waiting = (data?.skills ?? [])
    .filter((s) => s.revisionInfo && s.revisionInfo.invocations === 0)
    .sort((a, b) => String(a.revisionInfo.mergedAt ?? '').localeCompare(String(b.revisionInfo.mergedAt ?? '')));
  return (
    <Card className="flex h-full flex-col">
      <SectionTitle info="Skills revised through the pipeline whose newest revision no recorded session has used yet. Until it is used there is no way to tell whether the revision helped. Hand edits outside the pipeline are not counted.">
        Revisions not yet used ({waiting.length})
      </SectionTitle>
      <div className="mt-2 min-h-0 flex-1 divide-y divide-hair overflow-y-auto">
        {waiting.length === 0
          ? <Empty>Every revised skill has been used since its latest revision.</Empty>
          : waiting.map((s) => (
            <Row key={s.name} name={s.name} onOpen={(n) => nav(`/assets/skills/${n}`)}
              right={`revision ${s.revisionInfo.generation} merged ${formatDate(s.revisionInfo.mergedAt)}`} />
          ))}
      </div>
    </Card>
  );
}
