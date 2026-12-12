import { useState } from 'react';
import { Card, SectionTitle, Pill } from './ui.jsx';
import { exploreView } from '../exploreTerms.js';

const INFO = 'Before drafting, a read-only agent looked through your registered repos so the draft could be checked against real code. Only findings that cite a real file and line are kept; the draft saw those and nothing else from the repos.';

/** The "Explored repos" block on a candidate. Old candidates (no record) render nothing. */
export function ExploredRepos({ candidate }) {
  const [open, setOpen] = useState(false);
  const v = exploreView(candidate);
  if (!v) return null;
  return (
    <Card>
      <SectionTitle info={INFO}>Explored repos</SectionTitle>
      {v.kind === 'running' ? <p className="mt-2 text-sm text-muted">Exploring repos now…</p> : null}
      {v.kind === 'none' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Pill tone="muted">no repo context</Pill>
          <span className="text-sm text-muted">{v.text}</span>
        </div>
      ) : null}
      {v.kind === 'used' ? (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <Pill tone="ok">repo context used</Pill>
            <span>{v.repos.length ? v.repos.join(', ') : 'repos not recorded'}</span>
            {v.turns != null ? <span>· {v.turns} turn{v.turns === 1 ? '' : 's'}</span> : null}
            <span>· {v.costUsd != null ? `$${v.costUsd.toFixed(4)}` : 'cost unknown'}</span>
            {v.kept != null ? <span>· {v.kept} citation{v.kept === 1 ? '' : 's'} kept{v.dropped != null ? `, ${v.dropped} dropped` : ''}</span> : null}
          </div>
          {v.findings ? (
            <div>
              <button type="button" className="text-xs text-accent hover:underline" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                {open ? 'Hide findings' : 'Show findings'}
              </button>
              {open ? <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-hair bg-hair/30 p-3 text-xs text-ink">{v.findings}</pre> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
