/**
 * Atlas.jsx — the session atlas, as a self-contained dashboard widget (it was its own page). It
 * fetches its own data rather than declaring `needs`, so the board's shared sources stay small.
 *
 * The session atlas: every real captured session summarised to one line, embedded
 * locally, clustered, and drawn as a packed bubble chart. "What kind of work happens here,
 * across which parts of the product, and where do skills actually fire."
 *
 * Two kinds of view, deliberately distinct:
 *  - **Clusters** — the similarity map: groups discovered from the embedded task lines, named by
 *    the model. This is the machine's reading of the corpus.
 *  - **Facet splits** (repo / work type / language / component type) — deterministic regroupings
 *    of the same mapped sessions by what the transcript records. No model, no similarity — the
 *    splits a person actually asks for ("which project", "which language"), and a session that
 *    touched two repos counts once under each, which the caption says out loud.
 *
 * Honesty markers are part of the design, not decoration:
 *  - sessions with no summary are listed as OFF the map, never guessed into a cluster;
 *  - eval runs are excluded and the count is shown;
 *  - a cluster the naming call never answered for renders as "unnamed";
 *  - an UNCALIBRATED map says so on screen; the calibration numbers themselves live in
 *    `npm run ms:calibrate:atlas` and state/atlas-calibration.json, not in a permanent
 *    metrics row above a map nobody reads them against.
 *
 * Spend stays a decision: the paid step (model summaries) is previewed with a free dry run and
 * confirmed explicitly; embedding and clustering are local and free.
 */

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { hierarchy, pack } from 'd3-hierarchy';
import { api } from '../api.js';
import { useApi } from '../useApi.js';
import { Card, SectionTitle, Pill, Bar, Empty, Loading, ErrorNote } from '../components/ui.jsx';
import { Pager } from '../components/Pager.jsx';
import { formatTimestamp, formatDate } from '../time.js';

/** Fixed categorical order, never cycled (tokens defined per theme in index.css). Parents are
 *  capped at three by construction (round(k/3), k <= 9), so a fourth hue never exists to need. */
const SERIES = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)'];
const NEUTRAL = 'var(--muted)';

function seriesColor(parentIndex) {
  if (parentIndex == null || parentIndex < 0) return SERIES[0];
  // NEVER cycled: a fourth+ domain wears neutral and carries its identity through its label —
  // the validated palette holds exactly three all-pairs-safe hues.
  return parentIndex < SERIES.length ? SERIES[parentIndex] : NEUTRAL;
}

/** The color a parent (domain) owns: its position among the non-unassigned parents, neutral past
 *  three and always neutral for "unassigned". */
function parentColor(atlas, parent) {
  if (!parent || parent.unassigned) return NEUTRAL;
  const idx = (atlas.parents || []).filter((p) => !p.unassigned).findIndex((p) => p.id === parent.id);
  return seriesColor(idx);
}

/** The summariser's closed workType vocabulary, dressed for display. The raw enum tokens are the
 *  STORED values (stable, machine-read); these are what a person reads on a dashboard. */
const WORK_TYPE_LABELS = {
  implement: 'Features',
  fix: 'Bug Fixes',
  investigate: 'Investigation',
  review: 'Code Review',
  operate: 'Stack Operations',
  configure: 'Configuration',
  document: 'Documentation',
  'author-tooling': 'Tool Authoring',
  other: 'Other',
};
const workTypeLabel = (v) => WORK_TYPE_LABELS[v] || v;

/** The taxonomy's language tokens (spec-taxonomy.yaml), dressed the way people write them —
 *  `proto` is protobuf/gRPC definitions, which nobody calls "proto" on a dashboard. Stored values
 *  stay the raw tokens; these are display only. */
const LANGUAGE_LABELS = {
  python: 'Python',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  go: 'Go',
  sql: 'SQL',
  bash: 'Shell',
  yaml: 'YAML',
  proto: 'Protobuf',
  dockerfile: 'Dockerfile',
};
const languageLabel = (v) => LANGUAGE_LABELS[v] || v;

/** The facet views: how one mapped session yields the value(s) it counts under. */
const VIEWS = {
  clusters: { label: 'Clusters', note: 'grouped by how alike the task summaries are, named by a model' },
  // A session with no value for the facet yields NO bucket — a "(unknown)" bubble is a bucket of
  // absences wearing a category's clothes. The left-out count is stated beside the chart instead.
  repos: {
    label: 'Repos',
    // Resolved against repos.yaml, never the raw launch directory — a session started in a
    // scratch dir is not a repo called "inspect".
    values: (s) => s.repos || [],
    note: 'repos from repos.yaml, based on where the session started and the files it touched. A session counts once per repo.',
    missing: 'no known repo',
  },
  worktypes: {
    label: 'Work types',
    values: (s) => [workTypeLabel(s.workType)],
    note: 'one work type per session, picked by the model that summarised it',
    missing: null,
  },
  languages: {
    label: 'Languages',
    values: (s) => (s.languages || []).map(languageLabel),
    note: 'based on the files the session touched. A session counts once per language.',
    missing: 'no language detected',
  },
  components: {
    label: 'Components',
    values: (s) => s.componentTypes || [],
    note: 'component types from the shared taxonomy, found in the transcript. A session counts once per type.',
    missing: 'no component type matched',
  },
};

/**
 * Fit a direct label inside a bubble by SCALING the font, not by hiding the label.
 *
 * The chart used a fixed 13px and a hard `r > 40` cut, so every small bubble was a silent circle
 * and the reader had to hover to learn anything. Here the size is solved from the geometry: the
 * chord available at the label's vertical offset, divided by the label's width in ems. Only when
 * the text will not fit at the legibility FLOOR does anything get dropped — first by truncating,
 * and finally by omitting the label, because 5px text is not a smaller label, it is a smudge that
 * looks like information. The tooltip and the list carry what the bubble cannot.
 */
const CHAR_EM = 0.56;   // average advance width of the UI sans, relative to font size
const LABEL_MAX = 13;
const LABEL_MIN = 8;    // below this, text stops being readable at normal zoom

function fitText(text, r, { dyRatio = 0.2, max = LABEL_MAX, min = LABEL_MIN } = {}) {
  if (!text) return null;
  const dy = r * dyRatio;
  const avail = 2 * Math.sqrt(Math.max(0, r * r - dy * dy)) * 0.9;  // 10% side padding
  const size = avail / (text.length * CHAR_EM);
  if (size >= min) return { fontSize: Math.min(max, Math.round(size * 10) / 10), text };
  const chars = Math.floor(avail / (min * CHAR_EM));
  if (chars >= 4) return { fontSize: min, text: `${text.slice(0, chars - 1)}\u2026` };
  return null;
}

function allSessions(atlas) {
  return atlas.clusters.flatMap((c) => c.sessions.map((s) => ({ ...s, clusterId: c.id, clusterName: c.name })));
}

/* ── shared bubble layout ────────────────────────────────────────────────────────────────────── */

function usePack(children, size) {
  return useMemo(() => {
    const root = hierarchy({ children }).sum((d) => d.value || 0).sort((a, b) => b.value - a.value);
    pack().size([size, size]).padding(10)(root);
    return root;
  }, [children, size]);
}

function BubbleSvg({ nodes: rawNodes, parents = [], size, selected, onSelect, tipFor }) {
  const [tip, setTip] = useState(null);
  // Solved once per node, here rather than at each call site, so the cluster chart and every facet
  // chart size their labels the same way.
  const nodes = rawNodes.map((n) => {
    const label = fitText(n.label, n.r, { dyRatio: 0.25 });
    // The count only earns room once the name has it — a bare number in a circle says nothing.
    const count = label ? fitText(String(n.count), n.r, { dyRatio: 0.55, max: 12, min: 7 }) : null;
    return { ...n, fit: { label, count } };
  });
  return (
    // Fills whatever height the widget gives it: the viewBox keeps the square and `meet` fits it
    // inside the box, so resizing the widget rescales the map instead of scrolling it.
    <div className="relative min-h-0 flex-1">
      <svg viewBox={`0 0 ${size} ${size}`} className="h-full w-full" role="img"
        aria-label="Bubbles sized by session count">
        {parents.map((raw) => {
          const p = { ...raw, fitLabel: fitText(raw.label, raw.r, { dyRatio: 0.8, max: 12, min: 8 }) };
          return (
          <g key={p.key}>
            <circle cx={p.x} cy={p.y} r={p.r} fill="none"
              stroke="var(--border-strong)" strokeDasharray="3 4" />
            {p.fitLabel && (
              <text x={p.x} y={p.y - p.r + p.fitLabel.fontSize + 4} textAnchor="middle"
                style={{ fill: 'var(--muted)', fontSize: p.fitLabel.fontSize, fontWeight: 600 }}>
                {p.fitLabel.text}
              </text>
            )}
          </g>
          );
        })}
        {nodes.map((n) => (
          <g key={n.key} className="cursor-pointer"
            onClick={() => onSelect(selected === n.key ? null : n.key)}
            onMouseMove={(e) => {
              const box = e.currentTarget.ownerSVGElement.getBoundingClientRect();
              setTip({
                x: ((e.clientX - box.left) / box.width) * 100,
                y: ((e.clientY - box.top) / box.height) * 100,
                node: n,
              });
            }}
            onMouseLeave={() => setTip(null)}>
            {/* 2px surface ring separates adjacent fills; selection thickens it in ink. */}
            <circle cx={n.x} cy={n.y} r={n.r} fill={n.fill} fillOpacity={n.fillOpacity}
              stroke={selected === n.key ? 'var(--text)' : 'var(--bg)'} strokeWidth={2} />
            {/* Direct labels scale to the bubble; text wears text tokens, never the series
                color. Only a bubble too small for legible text falls back to the tooltip. */}
            {n.fit.label && (
              <text x={n.x} y={n.fit.count ? n.y - 2 : n.y + n.fit.label.fontSize * 0.35}
                textAnchor="middle"
                style={{ fill: 'var(--text)', fontSize: n.fit.label.fontSize, fontWeight: 600 }}>
                {n.fit.label.text}
              </text>
            )}
            {n.fit.count && (
              <text x={n.x}
                y={n.fit.label ? n.y + n.fit.count.fontSize + 2 : n.y + n.fit.count.fontSize * 0.35}
                textAnchor="middle"
                style={{ fill: 'var(--muted)', fontSize: n.fit.count.fontSize }}>
                {n.fit.count.text}
              </text>
            )}
          </g>
        ))}
      </svg>
      {tip && (
        <div className="pointer-events-none absolute z-10 max-w-[260px] rounded-md border border-hair bg-panel-hover px-3 py-2 text-xs shadow-lg"
          style={{ left: `${Math.min(tip.x, 70)}%`, top: `${Math.min(tip.y + 3, 88)}%` }}>
          {tipFor(tip.node)}
        </div>
      )}
    </div>
  );
}

/* ── the similarity (clusters) view ──────────────────────────────────────────────────────────── */

function ClusterChart({ atlas, selected, onSelect }) {
  const size = 640;
  const hasParents = (atlas.parents || []).length >= 2;
  const children = useMemo(() => (hasParents
    ? atlas.parents.map((p) => ({
        key: p.id,
        parentName: p.name,
        soloLeaf: p.clusterIds.length === 1,
        children: atlas.clusters.filter((c) => p.clusterIds.includes(c.id))
          .map((c) => ({
            ...c,
            key: c.id,
            fillColor: parentColor(atlas, p),
            value: c.sessionCount,
            // A domain holding ONE leaf wears the DOMAIN's name: a second, model-invented label
            // inside "worker" reads as a cluster the settings never defined. The model
            // name stays in the tooltip and the detail panel; a sub-name earns the bubble only
            // when there is genuinely a sub-level.
            displayName: p.clusterIds.length === 1 && p.name ? p.name : c.name,
          })),
      }))
    : atlas.clusters.map((c) => ({ ...c, key: c.id, fillColor: SERIES[0], value: c.sessionCount, displayName: c.name }))
  ), [atlas, hasParents]);
  const root = usePack(children, size);

  const nodes = root.leaves().map((n) => ({
    key: n.data.id,
    x: n.x, y: n.y, r: n.r,
    label: n.data.displayName ?? 'unnamed',
    count: n.data.sessionCount,
    fill: n.data.displayName === null ? NEUTRAL : n.data.fillColor,
    fillOpacity: n.data.displayName === null ? 0.25 : 0.55,
    cluster: n.data,
  }));
  // Multi-leaf domains get their name ON the ring; a single-leaf domain is already named by its
  // bubble, and a second copy of the same word is noise.
  const parents = hasParents
    ? root.children.map((p) => ({
        key: p.data.key, x: p.x, y: p.y, r: p.r,
        label: !p.data.soloLeaf ? p.data.parentName : null,
      }))
    : [];

  return (
    <>
      <BubbleSvg nodes={nodes} parents={parents} size={size} selected={selected} onSelect={onSelect}
        tipFor={(n) => (
          <>
            <div className="font-semibold text-ink">{n.cluster.displayName ?? 'unnamed cluster'}</div>
            {n.cluster.displayName !== n.cluster.name && n.cluster.name && (
              <div className="text-muted">model's name: {n.cluster.name}</div>
            )}
            <div className="text-muted">{n.cluster.sessionCount} session(s)</div>
            {n.cluster.description && <div className="mt-1 text-muted">{n.cluster.description}</div>}
            {Object.keys(n.cluster.skills || {}).length > 0 && (
              <div className="mt-1">skills used: {Object.keys(n.cluster.skills).join(', ')}</div>
            )}
          </>
        )} />
      {hasParents && (
        <div className="mt-3 flex flex-wrap gap-3 text-xs text-muted">
          {atlas.parents.map((p) => (
            <span key={p.id} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: parentColor(atlas, p) }} />
              {p.name ?? 'unnamed group'}{p.sessionCount ? ` (${p.sessionCount})` : ''}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/* ── the deterministic facet views (repo / work type / language / component type) ────────────── */

function FacetChart({ atlas, view, valueGroups = {}, selected, onSelect }) {
  const size = 640;
  const { children, leftOut, groupNames } = useMemo(() => {
    const buckets = new Map();
    let leftOut = 0;
    for (const s of allSessions(atlas)) {
      const values = VIEWS[view].values(s);
      if (!values.length) { leftOut += 1; continue; }
      for (const v of values) {
        if (!buckets.has(v)) buckets.set(v, []);
        buckets.get(v).push(s);
      }
    }
    const flat = [...buckets.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([value, sessions]) => ({ key: `${view}:${value}`, value, sessions, count: sessions.length }));
    // Nest values into the user's committed groups (atlas.config.json). Matching is
    // case-insensitive and exact; an unclaimed value stays its own bubble.
    const claim = new Map();
    const groupNames = Object.keys(valueGroups);
    for (const [g, vals] of Object.entries(valueGroups)) {
      for (const v of vals) claim.set(String(v).toLowerCase(), g);
    }
    if (!groupNames.length) return { children: flat, leftOut, groupNames };
    const byGroup = new Map();
    const loose = [];
    for (const b of flat) {
      const g = claim.get(b.value.toLowerCase());
      if (!g) { loose.push(b); continue; }
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(b);
    }
    const children = [
      ...[...byGroup.entries()].map(([g, kids]) => ({
        key: `grp:${g}`, groupName: g,
        children: kids.map((b) => ({ ...b, inGroup: g })),
      })),
      ...loose,
    ];
    return { children, leftOut, groupNames };
  }, [atlas, view, valueGroups]);
  const attach = (g) => (g.children
    ? { ...g, children: g.children.map((b) => ({ ...b, value: b.count, group: b })) }
    : { ...g, value: g.count, group: g });
  const root = usePack(children.map(attach), size);

  // With groups, each group owns a hue (first three; neutral past that — never cycled) and loose
  // values wear neutral; without groups, one hue for all. Identity always rides the labels.
  const hueOf = (b) => {
    if (!groupNames.length) return SERIES[0];
    if (!b.inGroup) return NEUTRAL;
    return seriesColor(groupNames.indexOf(b.inGroup));
  };
  const nodes = root.leaves().map((n) => ({
    key: n.data.group.key,
    x: n.x, y: n.y, r: n.r,
    label: n.data.group.value,
    count: n.data.group.count,
    fill: hueOf(n.data.group),
    fillOpacity: 0.5,
    group: n.data.group,
  }));
  const parents = (root.children || []).filter((c) => c.data.groupName)
    .map((c) => ({ key: c.data.key, x: c.x, y: c.y, r: c.r }));

  return (
    <>
      <BubbleSvg nodes={nodes} parents={parents} size={size} selected={selected} onSelect={onSelect}
        tipFor={(n) => (
          <>
            <div className="font-semibold text-ink">{n.group.value}</div>
            <div className="text-muted">{n.group.count} session(s){n.group.inGroup ? ` · ${n.group.inGroup}` : ''}</div>
          </>
        )} />
      {groupNames.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-3 text-xs text-muted">
          {groupNames.map((g, i) => (
            <span key={g} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: seriesColor(i) }} />
              {g}
            </span>
          ))}
        </div>
      )}
      {leftOut > 0 && VIEWS[view].missing && (
        <div className="mt-2 text-xs text-muted">
          {leftOut} session(s) with {VIEWS[view].missing} are not on this chart
        </div>
      )}
    </>
  );
}

/* ── calibration notice ──────────────────────────────────────────────────────────────────────── */

/**
 * The calibration NUMBERS are not on this tab. Pair precision/recall against the eval-run task
 * families answer "is the instrument sound?", which is a question asked while tuning it, not
 * while reading the map — and a permanent row of metrics nobody acts on makes the map noisier.
 * They are still computed and still reported, in `npm run ms:calibrate:atlas` and in
 * state/atlas-calibration.json.
 *
 * What stays is the WARNING, because the standing rule is that an uncalibrated map must say so:
 * an unscored map renders one pill and nothing else. When calibration exists, this renders
 * nothing at all.
 */
function CalibrationNotice({ calibration }) {
  const r = calibration?.reconstruction;
  if (r && r.status !== 'UNCALIBRATED') return null;
  return (
    <Pill tone="warn" title={r?.why || 'This map has never been checked. Run npm run ms:calibrate:atlas to check it.'}>
      Uncalibrated: this map has not been checked against sessions whose groups are already known
    </Pill>
  );
}

/* ── detail panels (double as the accessible table view of the chart) ────────────────────────── */

function Histogram({ title, data, mapLabel = (v) => v }) {
  const entries = Object.entries(data || {}).map(([k, n]) => [mapLabel(k), n]);
  if (!entries.length) return null;
  const max = Math.max(...entries.map(([, n]) => n));
  return (
    <div className="mt-3">
      <div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted">{title}</div>
      {entries.slice(0, 6).map(([label, count]) => (
        <Bar key={label} label={label} count={count} max={max} />
      ))}
    </div>
  );
}

function SessionList({ sessions, showCluster = false }) {
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(5);
  const start = (Math.min(page, Math.max(1, Math.ceil(sessions.length / perPage))) - 1) * perPage;
  const visible = sessions.slice(start, start + perPage);
  return (
    <>
    <ul className="space-y-2">
      {visible.map((s) => (
        <li key={s.sessionId} className="rounded-md border border-hair p-2 text-xs">
          <div className="text-ink">{s.title}</div>
          <div className="mt-0.5 text-muted">{s.task}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-muted">
            <Pill tone="muted">{workTypeLabel(s.workType)}</Pill>
            {showCluster && s.clusterName && <Pill tone="muted">{s.clusterName}</Pill>}
            {(s.repos?.length ? s.repos : []).map((r) => <span key={r}>{r}</span>)}
            {s.domainWeak && (
              <Pill tone="warn" title={`Its closest domain only matched at ${s.domainScore}, so it was placed there loosely. A domain that really describes this work would score higher.`}>
                loose fit
              </Pill>
            )}
            {s.skills.map((sk) => <Pill key={sk} tone="ok">{sk}</Pill>)}
            {s.endedAt && <span>{formatDate(s.endedAt)}</span>}
          </div>
        </li>
      ))}
    </ul>
    {sessions.length > perPage && (
      <Pager total={sessions.length} page={page} perPage={perPage}
        onPage={setPage} onPerPage={(n) => { setPerPage(n); setPage(1); }} label="sessions" />
    )}
    </>
  );
}

function ClusterDetail({ cluster }) {
  return (
    <Card className="p-4">
      <div className="text-base font-semibold text-ink">{cluster.name ?? 'unnamed cluster'}</div>
      {cluster.description && <div className="mt-1 text-sm text-muted">{cluster.description}</div>}
      <div className="mt-2 text-xs text-muted">{cluster.sessionCount} session(s)</div>
      <Histogram title="Work types" data={cluster.workTypes} mapLabel={workTypeLabel} />
      <Histogram title="Repos" data={cluster.repos} />
      <Histogram title="Languages" data={cluster.languages} mapLabel={languageLabel} />
      <Histogram title="Skills used" data={cluster.skills} />
      <div className="mt-4">
        <div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted">Sessions</div>
        <SessionList key={cluster.id} sessions={cluster.sessions} />
      </div>
    </Card>
  );
}

function FacetDetail({ atlas, view, selectedKey }) {
  const value = selectedKey.slice(view.length + 1);
  const sessions = allSessions(atlas).filter((s) => VIEWS[view].values(s).includes(value));
  return (
    <Card className="p-4">
      <div className="text-base font-semibold text-ink">{value}</div>
      <div className="mt-1 text-xs text-muted">{sessions.length} session(s) · {VIEWS[view].note}</div>
      <div className="mt-4"><SessionList key={selectedKey} sessions={sessions} showCluster /></div>
    </Card>
  );
}

/* ── atlas settings: the committed structure file, edited behind the gear ───────────────────── */

/**
 * What a domain set would DO to the corpus, in one line. Free to compute (local embeddings), so
 * the panel can show it as you type instead of making you save-and-see. `weak` is the number that
 * matters: with a floor of 0 nothing is ever unassigned, so "0 unassigned" is guaranteed by the
 * floor and says nothing about whether the domains fit.
 */
function DomainScore({ score, label }) {
  if (!score) return null;
  if (!score.scored) return <span className="text-xs text-muted">{label}: {score.reason}</span>;
  const tone = score.weak === 0 && !score.emptyDomains.length ? 'ok' : 'warn';
  const fits = score.sessions - score.weak - score.unassigned;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Pill tone={tone}
        title={`Every session is placed in its closest domain. "Fits well" means the match was strong; "loose fit" means it was placed on thin evidence and a domain that actually describes that work would score higher.`}>
        {label}: {fits} of {score.sessions} sessions fit well
        {score.weak > 0 && ` · ${score.weak} loose fit`}
        {score.unassigned > 0 && ` · ${score.unassigned} unplaced`}
      </Pill>
      {/* The mean is a COMPARATIVE number and is labelled as one. On its own 0.58 means nothing —
          it is only useful against another set's score, which is why both sets are shown together
          when a proposal is on screen. */}
      <span className="text-muted"
        title="How close sessions are, on average, to the domain they landed in, from 0 to 1. Use it to compare two domain lists. No single value counts as good on its own.">
        avg closeness {score.meanSimilarity} (compare lists)
      </span>
      <span className="text-muted">
        {score.perDomain.map((d) => `${d.name} ${d.covers}`).join(' · ')}
      </span>
      {score.emptyDomains.length > 0 && (
        <Pill tone="warn" title="No sessions would land in these domains, so they would not show up on the map.">
          empty: {score.emptyDomains.join(', ')}
        </Pill>
      )}
    </div>
  );
}


/**
 * Edits `atlas.config.json` — a COMMITTED file, so the structure a team gives its atlas is
 * shared and reviewable rather than living in one machine's state. The panel edits the whole
 * document: domains for the similarity view (these affect how the map is BUILT), and named
 * value-groups per facet view (display-only nesting; changing them never costs a naming call).
 */
function AtlasSettings({ onClose, onDone }) {
  const [loaded, setLoaded] = useState(null);   // { config, path }
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [domainsText, setDomainsText] = useState('');
  const [floor, setFloor] = useState(0.25);
  const [facetGroups, setFacetGroups] = useState({ repos: [], worktypes: [], languages: [], components: [] });
  const [domainDescriptions, setDomainDescriptions] = useState({});
  const [suggesting, setSuggesting] = useState(false);
  const [suggestion, setSuggestion] = useState(null);
  const [liveScore, setLiveScore] = useState(null);

  const suggest = async () => {
    setSuggesting(true); setError(null);
    try { setSuggestion(await api.atlasSuggestDomains()); }
    catch (e) { setError(e); }
    setSuggesting(false);
  };

  useEffect(() => {
    api.atlasConfig().then((data) => {
      setLoaded(data);
      const doms = (data.config.clusters?.domains || [])
        .map((d) => (typeof d === 'string' ? { name: d, description: '' } : d));
      setDomainsText(doms.map((d) => d.name).join(', '));
      // Descriptions are kept beside the names rather than in the text box: they are what makes a
      // domain seed match a session's own "task — subject" shape, and typing them into a
      // comma-separated line would be unusable.
      setDomainDescriptions(Object.fromEntries(doms.map((d) => [d.name, d.description || ''])));
      setFloor(data.config.clusters?.floor ?? 0.25);
      const fg = {};
      for (const view of ['repos', 'worktypes', 'languages', 'components']) {
        fg[view] = Object.entries(data.config[view]?.groups || {})
          .map(([name, values]) => ({ name, valuesText: values.join(', ') }));
      }
      setFacetGroups(fg);
    }).catch(setError);
  }, []);

  // Score the set in the editor as it changes. Debounced, and free — the session embeddings are
  // cached locally, so this costs a few milliseconds of cosine, not a model call.
  useEffect(() => {
    if (!loaded) return undefined;
    const names = domainsText.split(',').map((t) => t.trim()).filter(Boolean);
    if (!names.length) { setLiveScore(null); return undefined; }
    const timer = setTimeout(() => {
      api.atlasScoreDomains(
        names.map((name) => ({ name, description: domainDescriptions[name] || '' })),
        Number(floor),
      ).then(setLiveScore).catch(() => setLiveScore(null));
    }, 400);
    return () => clearTimeout(timer);
  }, [loaded, domainsText, domainDescriptions, floor]);

  const setRow = (view, i, patch) => setFacetGroups((fg) => ({
    ...fg, [view]: fg[view].map((r, j) => (j === i ? { ...r, ...patch } : r)),
  }));
  const addRow = (view) => setFacetGroups((fg) => ({ ...fg, [view]: [...fg[view], { name: '', valuesText: '' }] }));
  const dropRow = (view, i) => setFacetGroups((fg) => ({ ...fg, [view]: fg[view].filter((_, j) => j !== i) }));

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const config = {
        clusters: {
          domains: domainsText.split(',').map((t) => t.trim()).filter(Boolean)
            .map((name) => ({ name, description: domainDescriptions[name] || '' })),
          floor: Number(floor),
        },
      };
      for (const [view, rows] of Object.entries(facetGroups)) {
        const groups = {};
        for (const r of rows) {
          const name = r.name.trim();
          const values = r.valuesText.split(',').map((t) => t.trim()).filter(Boolean);
          if (name && values.length) groups[name] = values;
        }
        config[view] = { groups };
      }
      await api.saveAtlasConfig(config);
      await api.atlasBuild(); // free: embeddings cached; naming only for changed memberships
      onDone();
      onClose();
    } catch (e) { setError(e); }
    setBusy(false);
  };

  const FACET_LABELS = { repos: 'Repos', worktypes: 'Work types', languages: 'Languages', components: 'Components' };

  // Portalled: a dashboard grid item is CSS-transformed, and `position: fixed` inside a transformed
  // ancestor is fixed to THAT box, not the viewport — the dialog would open inside the widget.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-6"
      onClick={onClose}>
      <Card className="w-full max-w-2xl p-5" onClick={undefined}>
        <div onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between">
            <div className="text-base font-semibold text-ink">Atlas settings</div>
            <button className="btn !rounded-full !px-2.5 !py-1" onClick={onClose} aria-label="Close">✕</button>
          </div>
          {!loaded && !error && <div className="mt-4"><Loading label="Loading settings…" /></div>}
          {loaded && (
            <>
              <div className="mt-1 text-xs text-muted">
                Saved to <code>{loaded.path}</code>. This file is
                tracked in git, so commit it to share these settings with your team.
              </div>

              <div className="mt-4">
                <div className="text-xs font-medium uppercase tracking-wide text-muted">Clusters view: top-level domains</div>
                <div className="mb-2 mt-1 text-xs text-muted">
                  Domain names, separated by commas. Domains are the rings on the map. Each session
                  goes into the domain it is closest to in meaning. The floor is the weakest match that
                  still counts: a session below it goes under “unassigned” instead of being forced in,
                  and at 0 every session goes into its nearest domain. Leave the list empty to let the
                  app choose the groups. The bubbles inside each ring are found and named
                  automatically, so you can't list them here.
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input className="field flex-1 min-w-[260px]"
                    placeholder="e.g. meta-skills pipeline, worker, billing"
                    value={domainsText} onChange={(e) => setDomainsText(e.target.value)} />
                  <label className="flex items-center gap-1.5 text-xs text-muted">floor
                    <input className="field !w-20" type="number" min="0" max="1" step="0.05"
                      value={floor} onChange={(e) => setFloor(e.target.value)} />
                  </label>
                  <button className="btn !py-1 !text-xs" disabled={suggesting} onClick={suggest}
                    title="Makes one model call that reads each session's one-line task and suggests a list of domains. Nothing is saved until you save it.">
                    {suggesting ? 'Asking…' : 'Suggest domains (model call)'}
                  </button>
                </div>
                {liveScore && (
                  <div className="mt-2"><DomainScore score={liveScore} label="this list" /></div>
                )}
                {suggestion && !suggestion.suggested && (
                  <div className="mt-2 text-xs text-muted">No proposal: {suggestion.reason}</div>
                )}
                {suggestion?.suggested && (
                  <div className="mt-2 rounded-md border border-hair p-2">
                    <div className="mb-1 text-xs text-muted">
                      Suggested from {suggestion.sessionsShown} sessions. Both lists below are scored
                      on the same sessions at floor {suggestion.floor}, so you can compare before saving:
                    </div>
                    <div className="mb-2 space-y-1">
                      <DomainScore score={suggestion.proposed} label="proposed" />
                      <DomainScore score={suggestion.current} label="saved now" />
                    </div>
                    <button className="btn !py-1 !text-xs"
                      onClick={() => {
                        setDomainsText(suggestion.domains.map((d) => d.name).join(', '));
                        setDomainDescriptions((prev) => ({
                          ...prev,
                          ...Object.fromEntries(suggestion.domains.map((d) => [d.name, d.description || ''])),
                        }));
                      }}>
                      Use: {suggestion.domains.map((d) => d.name).join(', ')}
                    </button>
                    <ul className="mt-2 space-y-0.5 text-xs text-muted">
                      {suggestion.domains.map((d) => (
                        <li key={d.name}>
                          <b className="text-ink">{d.name}</b>
                          {d.covers != null && ` (~${d.covers})`}: {d.description}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {Object.entries(FACET_LABELS).map(([view, label]) => (
                <div className="mt-4" key={view}>
                  <div className="text-xs font-medium uppercase tracking-wide text-muted">{label} view: value groups</div>
                  <div className="mb-2 mt-1 text-xs text-muted">
                    Optional. Name a group and list the {label.toLowerCase()} values that belong in it.
                    Values you don't list keep their own bubble. This only changes how the chart is drawn.
                  </div>
                  {facetGroups[view].map((r, i) => (
                    <div className="mb-1.5 flex items-center gap-2" key={i}>
                      <input className="field !w-40" placeholder="group name" value={r.name}
                        onChange={(e) => setRow(view, i, { name: e.target.value })} />
                      <input className="field flex-1" placeholder="values, comma-separated" value={r.valuesText}
                        onChange={(e) => setRow(view, i, { valuesText: e.target.value })} />
                      <button className="btn !px-2 !py-1" onClick={() => dropRow(view, i)} aria-label="Remove group">✕</button>
                    </div>
                  ))}
                  <button className="btn !py-1 !text-xs" onClick={() => addRow(view)}>+ Add group</button>
                </div>
              ))}

              <div className="mt-5 flex items-center gap-2">
                <button className="btn" disabled={busy} onClick={save}>
                  {busy ? 'Saving & rebuilding…' : 'Save & rebuild (free)'}
                </button>
                <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
              </div>
            </>
          )}
          {error && <div className="mt-3"><ErrorNote error={error} /></div>}
        </div>
      </Card>
    </div>,
    document.body,
  );
}

/* ── build flow: preview (free) → confirm (paid) → build (free) ──────────────────────────────── */

function BuildControls({ status, hasAtlas, onDone }) {
  const [phase, setPhase] = useState('idle'); // idle | previewing | preview | running | error
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState('');

  const previewBuild = async () => {
    setPhase('previewing'); setError(null);
    try {
      setPreview(await api.atlasSummarise(true));
      setPhase('preview');
    } catch (e) { setError(e); setPhase('error'); }
  };

  const runBuild = async (paySummaries) => {
    setPhase('running'); setError(null);
    try {
      if (paySummaries) {
        setProgress('summarising sessions (model call)…');
        await api.atlasSummarise(false);
      }
      setProgress('grouping sessions on this machine (free)…');
      const result = await api.atlasBuild();
      setProgress('');
      setPhase('idle');
      setPreview(null);
      onDone(result);
    } catch (e) { setError(e); setPhase('error'); }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {status.unsummarised > 0 && (
        <button className="btn" disabled={phase === 'previewing' || phase === 'running'} onClick={previewBuild}>
          {phase === 'previewing' ? 'Previewing…' : `Preview summaries (${status.unsummarised} new, free)`}
        </button>
      )}
      {!hasAtlas && (
        <button className="btn" disabled={phase === 'running' || status.summarised < 4}
          title={status.summarised < 4 ? 'Fewer than 4 sessions are summarised, so there is nothing to map yet' : 'Builds the map from summaries already saved. This runs free on your machine, plus one model call to name any groups that changed.'}
          onClick={() => runBuild(false)}>
          Build from saved summaries
        </button>
      )}
      {phase === 'preview' && preview && (
        <span className="text-xs text-muted">
          this would summarise {preview.toSummarise} session(s) in {preview.batches} batch(es)
          {preview.blocked?.length ? ` · ${preview.blocked.length} held back because they look like they contain secrets` : ''}.{' '}
          <button className="btn !py-0.5" onClick={() => runBuild(true)}>Summarise & build (model call)</button>
        </span>
      )}
      {phase === 'running' && <span className="text-xs text-muted">{progress}</span>}
      {phase === 'error' && <ErrorNote error={error} />}
    </div>
  );
}

/* ── the view ────────────────────────────────────────────────────────────────────────────────── */

/** The whole atlas in one dashboard card: header + controls fixed, body scrolls inside the card. */
export function AtlasWidget() {
  const { data, error, loading, reload } = useApi(() => api.atlas(), []);
  const cfg = useApi(() => api.atlasConfig(), []);
  const [view, setView] = useState('clusters');
  const [selected, setSelected] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (loading) return <Card className="flex h-full flex-col"><Loading label="Loading atlas…" /></Card>;
  if (error) return <Card className="flex h-full flex-col justify-center"><ErrorNote error={error} /></Card>;

  const { atlas, calibration, status } = data;
  const selectedCluster = view === 'clusters' && atlas
    ? atlas.clusters.find((c) => c.id === selected) || null : null;

  const switchView = (v) => { setView(v); setSelected(null); };

  return (
    <Card className="flex h-full flex-col">
      <SectionTitle
        info="A map of what recorded sessions were about. Each session is summarised in one line, and sessions with similar summaries are grouped on your machine at no cost. It shows topic only: two sessions in one bubble did not necessarily follow the same steps, so it is not evidence that they share a procedure."
        right={(
          <div className="flex items-center gap-2">
            <BuildControls status={status} hasAtlas={Boolean(atlas)} onDone={reload} />
            <button className="btn !rounded-full !px-2.5" title="Atlas settings: domains and value groups (atlas.config.json)"
              aria-label="Atlas settings" onClick={() => setSettingsOpen(true)}>⚙</button>
          </div>
        )}>
        Session atlas
      </SectionTitle>

      {settingsOpen && (
        <AtlasSettings onClose={() => setSettingsOpen(false)} onDone={() => { reload(); cfg.reload(); }} />
      )}
      {/* no-drag: clicking a bubble must never start a widget drag while the board is in edit mode. */}
      {/* The card never scrolls: the map rescales to the space it gets and only the detail panel
          on the right scrolls. */}
      <div className="no-drag mt-3 flex min-h-0 flex-1 flex-col">
      <div className="mb-4 shrink-0 empty:mb-0"><CalibrationNotice calibration={calibration} /></div>

      {!atlas ? (
        <Empty>
          No map built yet. {status.realSessions} real session(s) recorded
          ({status.summarised} summarised, {status.unsummarised} not) ·{' '}
          {status.evalRunsExcluded} test run(s) left out.
          {status.summarised < 4
            ? ' Start by previewing the summaries above.'
            : ' Build the map from the saved summaries above.'}
        </Empty>
      ) : (
        <>
          <div className="mb-3 flex shrink-0 flex-wrap items-center gap-1">
            {Object.entries(VIEWS).map(([key, v]) => (
              <button key={key}
                className={`btn !py-1 !text-xs ${view === key ? '!border-accent text-ink' : 'text-muted'}`}
                onClick={() => switchView(key)}>
                {v.label}
              </button>
            ))}
            <span className="ml-2 text-xs text-muted">{VIEWS[view].note}</span>
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(260px,34%)] gap-4">
            <div className="well flex min-h-0 flex-col p-3">
              <div className="flex min-h-0 flex-1 flex-col">
                {view === 'clusters'
                  ? <ClusterChart atlas={atlas} selected={selected} onSelect={setSelected} />
                  : <FacetChart atlas={atlas} view={view} selected={selected} onSelect={setSelected}
                      valueGroups={cfg.data?.config?.[view]?.groups || {}} />}
              </div>
              <div className="mt-3 shrink-0 text-xs text-muted">
                {atlas.sessionsMapped} of {atlas.realSessions} real sessions on the map
                {atlas.unsummarised > 0 && <> · <b>{atlas.unsummarised} not summarised yet, so left off the map</b></>}
                {atlas.uncategorised > 0 && <> · {atlas.uncategorised} session(s) too short to place, left out</>}
                {' '}· {atlas.evalRunsExcluded} test runs left out
                {view === 'clusters' && atlas.domainSource === 'user' && (
                  <> · top level: your domains (floor {atlas.domainFloor})
                    {atlas.unassigned > 0 && <>, {atlas.unassigned} unassigned</>}
                    {atlas.weakAssignments > 0 && <>, {atlas.weakAssignments} loose fit(s)</>}</>
                )}
                {view === 'clusters' && atlas.domainSource !== 'user' && atlas.silhouette !== null && (
                  <> · <span title="Separation is the silhouette score of the top-level split, from -1 to 1. Higher means the groups are more clearly apart.">{atlas.k} groups, separation {atlas.silhouette}</span></>
                )}
                {' '}· built {formatTimestamp(atlas.builtAt)}
              </div>
            </div>
            <div className="widget-scroll min-h-0 overflow-y-auto">
              {selectedCluster ? (
                <ClusterDetail cluster={selectedCluster} />
              ) : view !== 'clusters' && selected ? (
                <FacetDetail atlas={atlas} view={view} selectedKey={selected} />
              ) : (
                <Card className="p-4">
                  <div className="text-sm text-muted">
                    {/* One shape for every view: the chart is the picker. A pre-rendered list of
                        clusters beside it duplicated the bubbles and made the similarity view
                        behave differently from the facet views for no reason. */}
                    Click a bubble to see its sessions.
                  </div>
                </Card>
              )}
            </div>
          </div>
        </>
      )}
      </div>
    </Card>
  );
}

export default AtlasWidget;
