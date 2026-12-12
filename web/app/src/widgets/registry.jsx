import { lazy, Suspense } from 'react';
import { QueueControl } from '../components/MeasurementQueue.jsx';
import { Card, Loading } from '../components/ui.jsx';
import { UnservedWorkWidget } from './UnservedWork.jsx';
import { StaleSkillsWidget, RevisionsNotUsedWidget } from '../components/LibraryWidgets.jsx';
import {
  Stat, SkillQuality, ScoreTrend, WorkTypes, FeatureAreas, CandidatesByStatus, CaptureHealth,
} from './panels.jsx';

/**
 * The widget catalog — the ONE place that knows what can go on the dashboard.
 *
 * The server store (lib/dashboard-layout.mjs) deliberately does not have a copy of this list. It
 * validates shape and bounds; the names live here, beside the components they name, because two
 * lists of widget ids would be one more pair of things to drift apart. The cost of that choice is
 * that a saved layout can name a widget that no longer exists, so the board drops unknown ids on
 * load and re-saves — handled once, in the board, rather than guarded in two places.
 *
 * Each entry declares:
 *   group      where it appears in the "Add widget" panel
 *   title      what the picker calls it (the widget draws its own heading)
 *   blurb      one line, so adding a widget is not a guess
 *   needs      which data sources it reads; the board unions these and fetches only those
 *   default    grid geometry per breakpoint, and whether it is on the board out of the box
 *
 * `default.on: false` means "available, not shown". That is how the two capture-diagnostic
 * counters left the headline row without the numbers ceasing to be collected: they are one
 * addable widget now instead of two permanent tiles.
 */

// Lazy: the atlas pulls in d3-hierarchy and ~900 lines of chart code, which a board without the
// widget should not pay for.
const AtlasWidget = lazy(() => import('./Atlas.jsx'));

const STAT = { w: 3, h: 2, minW: 2, minH: 2 };
const PANEL = { w: 6, h: 7, minW: 3, minH: 4 };

export const WIDGETS = {
  'stat-sessions': {
    group: 'Numbers',
    title: 'Recorded sessions',
    blurb: 'Agent sessions recorded from start to finish. Everything else on this page is built from them.',
    needs: ['summary'],
    default: { on: true, order: 0, ...STAT },
    Component: ({ sources }) => (
      <Stat label="Recorded sessions"
        value={sources.summary?.data?.sessions?.finalizedCount ?? 0}
        loading={sources.summary?.loading} error={sources.summary?.error}
        hint="Agent sessions recorded from start to finish. Everything else on this page is built from them." />
    ),
  },
  'stat-unserved': {
    group: 'Numbers',
    title: 'Unserved work',
    blurb: 'Kinds of work people keep doing by hand with no skill. Counts the unserved and not-routed rows.',
    needs: ['dead'],
    default: { on: true, order: 1, ...STAT },
    Component: ({ sources }) => (
      <Stat label="Unserved work"
        value={(sources.dead?.data?.unservedWork?.rows || []).filter((r) => r.verdict !== 'excluded').length}
        loading={sources.dead?.loading} error={sources.dead?.error}
        hint="Areas of work done by hand in 3 or more sessions with no skill used. Counts rows marked unserved (no skill covers it) or not routed (a skill covers it but was not loaded). Rows that were excluded are listed in the Unserved work panel and not counted here." />
    ),
  },
  'stat-dead-skills': {
    group: 'Numbers',
    title: 'Unused skills',
    blurb: 'Library skills that no recorded session has used in 90 days.',
    needs: ['dead'],
    default: { on: true, order: 2, ...STAT },
    Component: ({ sources }) => (
      <Stat label="Unused skills"
        value={(sources.dead?.data?.deadSkills || []).length}
        loading={sources.dead?.loading} error={sources.dead?.error}
        hint="Library skills that no recorded session used in the last 90 days. Only sessions this app recorded are counted." />
    ),
  },
  'stat-candidates': {
    group: 'Numbers',
    title: 'Awaiting review',
    blurb: 'Skill drafts waiting for a person to approve or reject them.',
    needs: ['summary'],
    default: { on: true, order: 3, ...STAT },
    Component: ({ sources }) => (
      <Stat label="Awaiting review"
        value={sources.summary?.data?.candidatesByStatus?.awaiting_review ?? 0}
        loading={sources.summary?.loading} error={sources.summary?.error}
        hint="Skill drafts waiting for a person to approve or reject them. Nothing is published without that. Working through this queue is a regular task, like triaging bugs." />
    ),
  },

  'work-types': {
    group: 'Corpus',
    title: 'Work types',
    blurb: 'What kind of work each session was (feature, bug fix, docs and so on), judged from what it did.',
    needs: ['classification'],
    default: { on: true, order: 4, ...PANEL },
    Component: WorkTypes,
  },
  'feature-areas': {
    group: 'Corpus',
    title: 'Feature areas',
    blurb: 'Which part of the product each session worked on.',
    needs: ['classification'],
    default: { on: true, order: 5, ...PANEL },
    Component: FeatureAreas,
  },
  'session-atlas': {
    group: 'Corpus',
    title: 'Session atlas',
    blurb: 'A bubble map of what sessions were about, with views by repo, work type and language. '
      + 'It groups by topic only, so sessions in one bubble did not necessarily follow the same steps.',
    // Self-contained: fetches /api/atlas itself, so it declares no shared sources.
    needs: [],
    default: { on: true, order: 11, w: 12, h: 16, minW: 6, minH: 8 },
    Component: () => (
      <Suspense fallback={<Card className="flex h-full flex-col"><Loading label="Loading atlas…" /></Card>}>
        <AtlasWidget />
      </Suspense>
    ),
  },
  'capture-health': {
    group: 'Corpus',
    title: 'Capture health',
    blurb: 'How many recorded steps were dropped to keep secrets out, or skipped because they touched a '
      + 'blocked path. A check on the recorder itself, off the board by default.',
    needs: ['summary'],
    default: { on: false, ...PANEL, h: 5 },
    Component: CaptureHealth,
  },

  'candidates-by-status': {
    group: 'Pipeline',
    title: 'Candidates by status',
    blurb: 'Possible new skills and skill fixes, counted by where they are in the pipeline.',
    needs: ['summary'],
    // Shorter than the other panels on purpose: it is a handful of rows, and a default that leaves
    // half the card empty teaches the reader that the board's sizes are arbitrary.
    default: { on: true, order: 6, ...PANEL, h: 5 },
    Component: CandidatesByStatus,
  },
  'unserved-work': {
    group: 'Pipeline',
    title: 'Unserved work',
    blurb: 'Work people keep doing by hand, each with a verdict: unserved (no skill covers it), not '
      + 'routed (a skill exists but was not used), or excluded.',
    needs: ['dead'],
    default: { on: true, order: 7, ...PANEL },
    Component: UnservedWorkWidget,
  },
  'measurement-queue': {
    group: 'Pipeline',
    title: 'Measurement queue',
    blurb: 'Paid agent runs that test whether a skill actually helps. They run one at a time, under a '
      + 'spending cap.',
    // `skills` so the empty state can say how many skills have never been measured — a number is
    // worth more than a paragraph, and on the default board this fetch is already shared with the
    // Skill quality panel.
    needs: ['skills'],
    default: { on: true, order: 8, w: 12, h: 4, minW: 4, minH: 3 },
    Component: ({ sources }) => <QueueControl embedded sources={sources} />,
  },

  'score-trend': {
    group: 'Library',
    title: 'Library score trend',
    blurb: 'The average skill score across the library over time, one point per run of the library-eval job.',
    needs: ['libraryEvals'],
    default: { on: true, order: 9, w: 12, h: 5, minW: 4, minH: 4 },
    Component: ScoreTrend,
  },
  'skill-quality': {
    group: 'Library',
    title: 'Skill quality',
    blurb: 'Every skill scored out of 100: 25 for structure, 25 for having a test, 50 for being measured in a real run.',
    needs: ['skills'],
    default: { on: true, order: 10, w: 12, h: 10, minW: 4, minH: 5 },
    Component: SkillQuality,
  },
  'stale-skills': {
    group: 'Library',
    title: 'Stale skills',
    blurb: 'Skills with no recorded real use for a long time. Advisory: the Review page proposes archiving, and nothing moves until you accept.',
    // Self-contained: reads /api/skills itself (lifecycle lives there, not in the shared skills source).
    needs: [],
    default: { on: true, order: 12, w: 6, h: 7, minW: 3, minH: 4 },
    Component: StaleSkillsWidget,
  },
  'revisions-unused': {
    group: 'Library',
    title: 'Revisions not yet used',
    blurb: 'Skills revised through the pipeline whose newest revision no session has used yet, oldest first.',
    needs: [],
    default: { on: true, order: 13, w: 6, h: 7, minW: 3, minH: 4 },
    Component: RevisionsNotUsedWidget,
  },
};

export const WIDGET_IDS = Object.keys(WIDGETS);

/** Groups in the order the picker shows them. */
export const WIDGET_GROUPS = [...new Set(WIDGET_IDS.map((id) => WIDGETS[id].group))];

/** Columns per breakpoint. Must agree with lib/dashboard-layout.mjs, which is why the server
 *  sends its own copy with every layout response and the board prefers that one. */
export const DEFAULT_COLUMNS = { lg: 12, md: 8, sm: 4 };

/**
 * The shipped arrangement, computed rather than stored.
 *
 * `order` lays widgets out left-to-right, wrapping when a row fills — so adding a widget to the
 * registry does not require hand-editing x/y for everything after it, and an empty stored layout
 * always produces the current default instead of a snapshot of some older one.
 */
export function defaultLayoutFor(breakpoint, columns, ids = WIDGET_IDS.filter((id) => WIDGETS[id].default.on)) {
  const cols = columns ?? DEFAULT_COLUMNS[breakpoint] ?? 12;
  const ordered = [...ids].sort((a, b) => (WIDGETS[a]?.default.order ?? 999) - (WIDGETS[b]?.default.order ?? 999));
  const out = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const id of ordered) {
    const d = WIDGETS[id]?.default;
    if (!d) continue;
    const w = Math.min(cols, d.w);
    if (x + w > cols) { x = 0; y += rowH; rowH = 0; }
    out.push({ i: id, x, y, w, h: d.h, minW: Math.min(cols, d.minW ?? 1), minH: d.minH ?? 1 });
    x += w;
    rowH = Math.max(rowH, d.h);
  }
  return out;
}
