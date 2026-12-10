/**
 * calibrate-atlas.mjs — does the atlas instrument actually separate different kinds of work?
 *
 * The standing rule: a measurement you have not calibrated is not evidence. Before the bubble
 * chart is read as "what our sessions work on", the same summarise→embed→cluster machinery is
 * scored against sessions whose TRUE grouping is known — no human labelling required:
 *
 *  1. **Eval-run reconstruction.** Tier-3 evaluation sessions are excluded from the atlas as not
 *     being real work — which is exactly what makes them calibration truth: each ran a KNOWN task,
 *     and the task PROMPT it was handed is on the record by construction. Sessions sharing one
 *     prompt are one true family (skill and noskill conditions share it, which is the point).
 *     Cluster them blind; report purity and adjusted Rand index against the known families,
 *     beside what CHANCE scores on the same label mix.
 *
 *     The first draft of this script used the worktree REPO (`web-app-*` vs `shared-lib-*`) as
 *     the family, and its own first run showed why that was wrong: one repo held 91% of the
 *     sessions AND several genuinely different tasks, so chance purity was 0.91 and a clustering
 *     that correctly subdivided the big repo read as "NO real separation". The repo was never the
 *     task — the prompt is.
 *  2. **Skill co-clustering spot checks.** A real session that invoked a skill is self-labelled by
 *     that skill. For every skill invoked by ≥2 real sessions, report whether the CURRENT atlas
 *     put them in one cluster. Sparse, so reported as spot checks, never rolled into one rate.
 *
 *   npm run ms:calibrate:atlas               # free; UNCALIBRATED if eval summaries are missing
 *   npm run ms:calibrate:atlas -- --summarise  # pay to summarise missing eval sessions first
 */

import { join } from 'node:path';
import { STATE_DIR } from '../lib/paths.mjs';
import { writeJsonAtomic } from '../lib/store.mjs';
import { createHash } from 'node:crypto';
import { listSessions } from '../lib/session-store/index.mjs';
import { partitionRealSessions } from '../lib/session-provenance.mjs';
import {
  loadSessionSummaryCache, cachedSessionSummary, summariseSessions,
} from '../lib/session-summary.mjs';
import { embedTexts } from '../lib/embedder.mjs';
import { clusterAuto } from '../lib/kmeans.mjs';
import { purity, adjustedRandIndex, chancePurity, pairScores } from '../lib/partition-metrics.mjs';
import { embeddableText, loadAtlas } from '../lib/atlas.mjs';

export const ATLAS_CALIBRATION_PATH = join(STATE_DIR, 'atlas-calibration.json');

/** A calibration needs at least this many labelled sessions per family, in ≥2 families.
 *  Two is enough here because a family is sessions handed the IDENTICAL task prompt — a repeat by
 *  construction, not a judgement call. */
const MIN_PER_FAMILY = 2;

const argv = process.argv.slice(2);
const paySummaries = argv.includes('--summarise');

const sessions = await listSessions();
const { real, excluded } = partitionRealSessions(sessions);

// ── 1. Eval-run reconstruction ──────────────────────────────────────────────────────────────────
// Family = the task prompt the eval handed the agent, normalised and hashed. A session with no
// captured prompt has no known family and is counted out, never guessed into one.
const familyOf = (s) => {
  if (!s.prompt) return null;
  const norm = s.prompt.replace(/\s+/g, ' ').trim().toLowerCase();
  return `task-${createHash('sha256').update(norm).digest('hex').slice(0, 8)} "${norm.slice(0, 60)}…"`;
};
const labelled = excluded
  .map((s) => ({ session: s, family: familyOf(s) }))
  .filter((e) => e.family);
if (excluded.length > labelled.length) {
  console.log(`${excluded.length - labelled.length} eval session(s) have no captured prompt — no known family, left out`);
}

if (paySummaries) {
  const result = await summariseSessions(labelled.map((e) => e.session), { log: (m) => console.log(m) });
  console.log(`eval summaries: written ${result.written} · cached ${result.cached} `
    + `· failed ${result.failed} · blocked ${result.blocked.length}`);
}

const cache = loadSessionSummaryCache();
const usable = labelled
  .map((e) => ({ ...e, summary: cachedSessionSummary(e.session, cache) }))
  .filter((e) => e.summary);

const families = new Map();
for (const e of usable) families.set(e.family, (families.get(e.family) || 0) + 1);
const strongFamilies = [...families.entries()].filter(([, n]) => n >= MIN_PER_FAMILY);

let reconstruction;
if (strongFamilies.length < 2) {
  reconstruction = {
    status: 'UNCALIBRATED',
    why: `need >=2 task families with >=${MIN_PER_FAMILY} summarised eval sessions each; have `
      + `${strongFamilies.length} (${[...families.entries()].map(([f, n]) => `${f}:${n}`).join(', ') || 'none'})`
      + `${usable.length < labelled.length
        ? ` — ${labelled.length - usable.length} eval session(s) unsummarised; run with --summarise`
        : ''}`,
  };
} else {
  const keep = usable.filter((e) => families.get(e.family) >= MIN_PER_FAMILY);
  const vectors = await embedTexts(keep.map((e) => embeddableText(e.summary)));
  const { k, assignments, silhouette } = clusterAuto(vectors, { seed: 7 });
  const labels = keep.map((e) => e.family);
  const pairs = pairScores(assignments, labels);
  reconstruction = {
    status: 'measured',
    sessions: keep.length,
    families: Object.fromEntries(strongFamilies),
    k,
    silhouette: Number(silhouette.toFixed(4)),
    purity: Number(purity(assignments, labels).toFixed(4)),
    chancePurity: Number(chancePurity(assignments, labels).toFixed(4)),
    adjustedRand: Number(adjustedRandIndex(assignments, labels).toFixed(4)),
    // Mixing and fragmenting are DIFFERENT failures and are reported apart: precision is the
    // claim a grouped display makes ("these belong together"), recall is what fragmentation costs.
    pairPrecision: pairs.pairPrecision === null ? null : Number(pairs.pairPrecision.toFixed(4)),
    pairRecall: pairs.pairRecall === null ? null : Number(pairs.pairRecall.toFixed(4)),
  };
}

// ── 2. Skill co-clustering spot checks against the CURRENT atlas ────────────────────────────────
const atlas = loadAtlas();
const skillChecks = [];
if (atlas?.clusters) {
  const clusterOf = new Map();
  for (const c of atlas.clusters) for (const s of c.sessions) clusterOf.set(s.sessionId, c.id);
  const bySkill = new Map();
  for (const s of real) {
    for (const step of s.steps || []) {
      if (step.tool_name === 'Skill' && typeof step.tool_input?.skill === 'string') {
        if (!bySkill.has(step.tool_input.skill)) bySkill.set(step.tool_input.skill, new Set());
        bySkill.get(step.tool_input.skill).add(s.sessionId);
      }
    }
  }
  for (const [skill, ids] of bySkill) {
    if (ids.size < 2) continue;
    const placed = [...ids].map((id) => clusterOf.get(id)).filter(Boolean);
    const clusters = [...new Set(placed)];
    skillChecks.push({
      skill,
      sessions: ids.size,
      onMap: placed.length,
      coClustered: placed.length >= 2 && clusters.length === 1,
      clusters,
    });
  }
}

const record = {
  at: new Date().toISOString(),
  reconstruction,
  skillChecks,
  atlasBuiltAt: atlas?.builtAt ?? null,
};
writeJsonAtomic(ATLAS_CALIBRATION_PATH, record);

// ── Report ──────────────────────────────────────────────────────────────────────────────────────
console.log('── atlas calibration ──────────────────────────────────────────');
if (reconstruction.status === 'UNCALIBRATED') {
  console.log(`reconstruction: UNCALIBRATED — ${reconstruction.why}`);
} else {
  const r = reconstruction;
  console.log(`reconstruction over ${r.sessions} eval sessions, ${Object.keys(r.families).length} known families:`);
  console.log(`  purity ${r.purity} vs chance ${r.chancePurity} · adjusted Rand ${r.adjustedRand}`
    + ` · k=${r.k} silhouette ${r.silhouette}`);
  console.log(`  pair precision ${r.pairPrecision ?? 'n/a'} (grouped pairs that truly share a task)`
    + ` · pair recall ${r.pairRecall ?? 'n/a'} (same-task pairs the map kept together)`);
  if ((r.pairPrecision ?? 0) >= 0.9) {
    console.log(r.pairRecall >= 0.5
      ? '  groups are trustworthy and families mostly hold together'
      : '  what the map GROUPS is trustworthy; large families fragment (costs recall, not truth)');
  } else if (r.adjustedRand > 0.15) {
    console.log('  weak separation — read the map as suggestive, not as measurement');
  } else {
    console.log('  NO real separation — the map may not be trusted for grouping claims');
  }
}
if (skillChecks.length) {
  console.log('skill co-clustering spot checks (self-labelled sessions):');
  for (const c of skillChecks) {
    console.log(`  ${c.skill}: ${c.onMap}/${c.sessions} on map → `
      + `${c.coClustered ? 'ONE cluster' : `${c.clusters.length || 0} cluster(s)`}`);
  }
} else {
  console.log('skill co-clustering: nothing checkable '
    + (atlas ? '(no skill invoked by >=2 mapped real sessions)' : '(no atlas built yet)'));
}
console.log(`written: ${ATLAS_CALIBRATION_PATH}`);
