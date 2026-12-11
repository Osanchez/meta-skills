/**
 * atlas.mjs — the session atlas: every REAL captured session, summarised to one line, embedded
 * locally, clustered, and named — the Clio-shaped "what kind of work happens here" map.
 *
 * Pipeline per build (all steps cached, so a rebuild pays only for what changed):
 *   listSessions → partitionRealSessions   (eval runs excluded from the map, counted visibly)
 *   → cachedSessionSummary per session     (model, paid once per session content — see
 *                                           session-summary.mjs; an unsummarised session is
 *                                           EXCLUDED and reported, never guessed at)
 *   → embedTexts                           (local CPU model, zero cost — see embedder.mjs)
 *   → clusterAuto                          (deterministic k-means, silhouette-chosen k)
 *   → nameClusters                         (model names each cluster from member task lines
 *                                           ONLY — blind to repos/facets, so the name describes
 *                                           the work, not the metadata)
 *   → state/atlas.json
 *
 * This is a SUBJECT instrument. It answers "what was this session about", which is exactly the
 * question the procedure-identity layer had to unlearn. An atlas cluster is never evidence that
 * two sessions are the same procedure, and nothing here feeds the authoring gates.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { getConfig } from './config.mjs';
import { checkEgressSafe } from './egress-guard.mjs';
import { listSessions } from './session-store/index.mjs';
import { foldSubagents } from './subagents.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { loadSessionSummaryCache, cachedSessionSummary } from './session-summary.mjs';
import { embedTexts } from './embedder.mjs';
import { clusterAuto } from './kmeans.mjs';
import { deriveSessionFacets, canonicalRepoName, isKnownRepo } from './session-facets.mjs';
import { loadAtlasConfig } from './atlas-config.mjs';
import { buildNamingSchema, SUGGEST_DOMAINS_SCHEMA } from './schemas/atlas.mjs';

export const ATLAS_PATH = join(STATE_DIR, 'atlas.json');
export const ATLAS_NAMES_CACHE_PATH = join(STATE_DIR, 'atlas-names.json');
export const ATLAS_CONTRACT = 'v4';

/** Below this many summarised real sessions a "map" is a scatter of anecdotes; refuse to draw one. */
export const MIN_ATLAS_SESSIONS = 4;
/** The hierarchy is COARSE-TO-FINE: domains first (few, broad), leaves within each domain.
 *  The first design derived parents bottom-up from leaf centroids, and at k=5 the forced 2-parent
 *  split measurably lumped metaskills, billing and web-app work under one dominant-member name
 *  — a parent layer worse than none. Top-down replaces it: either the USER names the domains
 *  (`atlas.domains` in Settings — each name is an embedding seed, sessions land on the nearest by
 *  cosine, below `atlas.domainFloor` they land under "unassigned" rather than being forced), or
 *  the coarse stage clusters at kMax=3 first. Three, because the validated categorical palette
 *  carries exactly three all-pairs-safe hues; user domains beyond three keep their identity
 *  through labels, not invented hues. */
const COARSE_K_MAX = 3;
/** A domain smaller than this stays one leaf — subdividing eight-or-fewer sessions manufactures
 *  distinctions a reader cannot use. */
const SUBDIVIDE_FROM = 8;
/** Below this cosine an assignment is real but WEAK — shown as such rather than silently equal to
 *  a strong one. Advisory only: it never refuses an assignment, it only labels it. */
const WEAK_MATCH = 0.25;

const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();

/** The text the atlas embeds for one session: the task line plus the subject, which strengthens
 *  the feature-area signal the dashboard groups by. */
export function embeddableText(summary) {
  return `${summary.task} — ${summary.subject}`;
}

function histogram(values) {
  const out = {};
  for (const v of values) { if (v) out[v] = (out[v] || 0) + 1; }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
}

function skillsInvoked(session) {
  return [...new Set((session?.steps || [])
    .filter((s) => s.tool_name === 'Skill' && typeof s.tool_input?.skill === 'string')
    .map((s) => s.tool_input.skill))];
}

/**
 * Which REGISTERED repos a session touched — resolved against `.ai-shared/context/repos.yaml`,
 * never the raw launch directory.
 *
 * `repoName` is only `basename(cwd)`, so a session started in a scratch or worktree directory
 * entered the corpus as a repo called `inspect` (and another as `x`) — names that are not repos
 * and that this workspace's registry has never heard of. The registry is the authority on what a
 * repo IS, so the launch directory only counts when it resolves to a registered repo (by canonical
 * name or detect alias), and the repos matched from the transcript's own evidence — the files and
 * commands, which is stronger evidence than where the shell happened to be — are added beside it.
 *
 * A session that resolves to nothing yields an EMPTY list rather than a made-up bucket: the facet
 * view counts it out and says how many it left out. The raw `repoName` is still kept on the record,
 * because "where this was launched" is a real fact — it is just not the answer to "which repo".
 */
export function registeredRepos(session, facets) {
  const out = [];
  if (isKnownRepo(session?.repoName)) out.push(canonicalRepoName(session.repoName));
  for (const r of [facets.anchorRepo, ...(facets.relatedRepos || [])]) {
    if (r && isKnownRepo(r) && !out.includes(canonicalRepoName(r))) out.push(canonicalRepoName(r));
  }
  return out;
}

/**
 * A summary the model could not categorise — "brief session, nothing resolved", subject unknown.
 * The contract ASKS for that honesty rather than an invented purpose, so these are valid summaries
 * of sessions with nothing to map. They are excluded from the atlas and COUNTED, never mapped:
 * the first live build clustered four of them into a "mixed session work" bubble, which is a
 * bucket of absences wearing a category's clothes.
 */
export function isUncategorisable(summary) {
  if (!summary) return false;
  if (String(summary.subject).trim().toLowerCase() === 'unknown') return true;
  return /nothing resolved|unclear from these steps/i.test(summary.task || '');
}

/**
 * Everything a build (or the status endpoint) needs to know about the corpus, with the
 * summarised/unsummarised split made explicit.
 */
export async function collectAtlasInput() {
  // Subagents folded into their parent: one map point per session a person started.
  const sessions = foldSubagents(await listSessions());
  const { real, excluded } = partitionRealSessions(sessions);
  const cache = loadSessionSummaryCache();
  const summaries = new Map();
  const unsummarised = [];
  for (const s of real) {
    const sum = cachedSessionSummary(s, cache);
    if (sum) summaries.set(s.sessionId, sum);
    else unsummarised.push(s.sessionId);
  }
  return { sessions, real, excluded, summaries, unsummarised };
}

function membershipFingerprint(memberTasks) {
  return createHash('sha256')
    .update(`${ATLAS_CONTRACT}\n${memberTasks.slice().sort().join('\n')}`)
    .digest('hex').slice(0, 16);
}

export function loadNamesCache() {
  const data = readJson(ATLAS_NAMES_CACHE_PATH, null);
  return data && typeof data === 'object' ? data : {};
}

// The order of fields follows Clio's published naming method: the model writes the DESCRIPTION
// first — a two-sentence, past-tense account of what the members did — and derives the name from
// it, "specific but reflective of most of the statements". Name-first prompting produced generic
// labels; describing before naming is what makes the label earn its words.
const NAMING_SYSTEM = `You name clusters of engineering sessions for a dashboard. For each cluster
you are shown only its members' one-line task descriptions.

For each cluster, FIRST write the description, THEN derive the name from it:
  description — two sentences, past tense, summarising what the members actually did. Specific,
                and reflective of MOST members — not just the first one.
  name        — derived from your description: AT MOST TWO WORDS, Title Case, like a dashboard
                category ("Login Setup", "Worker Fixes", "Schedule Validation"). Specific
                beats generic: "Motif Gating" over "Pipeline Work". Never three words.

Rules:
- Name what the members share. If they share little, say so honestly ("Mixed Sessions") rather
  than inventing a theme.
- No ticket numbers, no repo paths, no markdown, no preamble.

Respond with a JSON object: { "<clusterId>": { "description": "...", "name": "..." }, ... }
with exactly one entry per cluster you were given.`;

/**
 * Name clusters through the cache. Uncached clusters go to the model in ONE call; a cluster whose
 * membership has not changed is never paid for twice. A cluster the model does not answer for
 * stays UNNAMED — the dashboard renders that as unnamed, never as a guessed label.
 */
export async function nameClusters(drafts, { chatCompletion, config, log = () => {} } = {}) {
  const cache = loadNamesCache();
  const out = new Map();
  const todo = [];
  for (const d of drafts) {
    const fp = membershipFingerprint(d.memberTasks);
    const hit = cache[fp];
    if (hit?.name) out.set(d.id, { ...hit, fingerprint: fp });
    else todo.push({ ...d, fingerprint: fp });
  }
  if (!todo.length) return out;

  const prompt = todo.map((d) => [
    `### ${d.id} (${d.memberTasks.length} sessions)`,
    ...d.memberTasks.slice(0, 12).map((t) => `  - ${t}`),
  ].join('\n')).join('\n\n');

  const verdict = checkEgressSafe(prompt);
  if (!verdict.safe) {
    log(`naming BLOCKED by egress guard: ${verdict.reasons.join(', ')} — clusters stay unnamed`);
    return out;
  }

  const chatFn = chatCompletion
    ?? (await (await import('./author.mjs')).resolveProvider(config ?? getConfig(), 'atlas'));
  let parsed = null;
  try {
    const res = await chatFn({
      messages: [{ role: 'system', content: NAMING_SYSTEM }, { role: 'user', content: prompt }],
      responseFormat: { type: 'json_schema', schema: buildNamingSchema(todo.map((d) => d.id)) },
    }, { config: config ?? getConfig(), job: 'atlas' });
    const text = typeof res === 'string'
      ? res
      : (res?.choices?.[0]?.message?.content ?? res?.content ?? res?.text ?? '');
    parsed = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
  } catch (err) {
    log(`naming call failed: ${err.message} — clusters stay unnamed`);
    return out;
  }
  for (const d of todo) {
    const e = parsed?.[d.id];
    if (!e || typeof e.name !== 'string' || !e.name.trim()) continue;
    // The two-word cap is enforced here, not just asked for: a model that answers three words
    // gets its first two kept. Deterministic and visible — never a re-ask, never a fabrication.
    const cappedName = clean(e.name).split(/\s+/).slice(0, 2).join(' ');
    const entry = { name: cappedName, description: clean(e.description || ''), at: new Date().toISOString() };
    cache[d.fingerprint] = entry;
    out.set(d.id, { ...entry, fingerprint: d.fingerprint });
  }
  writeJsonAtomic(ATLAS_NAMES_CACHE_PATH, cache);
  return out;
}

/**
 * Build the atlas from whatever is currently summarised, and persist it.
 *
 * Free except for cluster NAMING (one model call, only for clusters whose membership changed).
 * Summarisation is deliberately NOT triggered from here — it is the paid step, and it stays an
 * explicit, separate action with its own dry run.
 */
export async function buildAtlas({ chatCompletion, config, embedFn, atlasConfig, log = () => {} } = {}) {
  // Structure comes from the COMMITTED atlas.config.json (shared, reviewable), never from
  // machine-local settings — two sources of truth for the same top level would drift.
  const structure = atlasConfig ?? loadAtlasConfig();
  const { real, excluded, summaries, unsummarised } = await collectAtlasInput();
  const uncategorised = real
    .filter((s) => summaries.has(s.sessionId) && isUncategorisable(summaries.get(s.sessionId)))
    .map((s) => s.sessionId);
  const uncategorisedSet = new Set(uncategorised);
  const covered = real.filter((s) => summaries.has(s.sessionId) && !uncategorisedSet.has(s.sessionId));
  if (covered.length < MIN_ATLAS_SESSIONS) {
    return {
      built: false,
      reason: `only ${covered.length} summarised real session(s). The map needs at least ${MIN_ATLAS_SESSIONS}`,
      realSessions: real.length,
      unsummarised: unsummarised.length,
      evalRunsExcluded: excluded.length,
    };
  }

  const texts = covered.map((s) => embeddableText(summaries.get(s.sessionId)));
  const embedOpts = embedFn ? { embedFn } : {};
  const vectors = await embedTexts(texts, embedOpts);

  // ── stage 1: the TOP LEVEL — user-named domains, or an automatic coarse cut ──────────────────
  // A domain's SEED is its name plus its description, matching the shape a session is embedded in
  // ("task — subject"). Name-only seeds depressed every cosine — see atlas-config.mjs.
  const domainDefs = (structure.clusters?.domains ?? [])
    .map((d) => (typeof d === 'string' ? { name: d, description: '' } : d))
    .filter((d) => d?.name);
  const domainNames = domainDefs.map((d) => d.name);
  const domainSeeds = domainDefs.map((d) => (d.description ? `${d.description} — ${d.name}` : d.name));
  // 0 (the default) means EVERY session is assigned to its nearest domain; above 0 re-opens the
  // unassigned bucket for sessions that clear nothing.
  const domainFloor = Number(structure.clusters?.floor ?? 0);
  const dot = (a, b) => a.reduce((acc, x, i) => acc + x * b[i], 0);

  let domainOf;      // per covered session: domain ordinal, or -1 for unassigned
  let domainScores = null;  // per covered session: { best, sim } — null in auto mode
  let domainMeta;    // [{ name|null, userDefined? }]
  let domainSource;
  let coarseSilhouette = null;
  let kScan = [];
  if (domainNames.length >= 1) {
    // Each user domain name is an embedding seed; vectors are unit-normalised so dot = cosine.
    // A session clearing no seed by the floor is UNASSIGNED, never forced somewhere wrong.
    const seeds = await embedTexts(domainSeeds, embedOpts);
    domainScores = vectors.map((v) => {
      let best = -1;
      let bestSim = -Infinity;
      seeds.forEach((sv, i) => { const sim = dot(v, sv); if (sim > bestSim) { bestSim = sim; best = i; } });
      return { best, sim: bestSim };
    });
    // With floor 0 nothing is refused — but a WEAK match is still recorded per session and
    // counted, so "assigned" and "confidently assigned" stay distinguishable on the card. A
    // forced assignment that looked identical to a strong one would be the quiet fabrication the
    // unassigned bucket used to prevent.
    domainOf = domainScores.map((d) => (d.sim >= domainFloor ? d.best : -1));
    domainMeta = domainNames.map((n) => ({ name: n, userDefined: true }));
    domainSource = 'user';
  } else {
    const coarse = clusterAuto(vectors, { seed: 7, kMax: COARSE_K_MAX });
    domainOf = coarse.assignments;
    domainMeta = Array.from({ length: Math.max(...coarse.assignments) + 1 }, () => ({ name: null }));
    domainSource = coarse.k > 1 ? 'auto' : 'none';
    coarseSilhouette = coarse.silhouette;
    kScan = coarse.scanned;
  }

  // ── stage 2: leaves — subdivide any domain big enough for the split to mean something ────────
  const byDomain = new Map();
  domainOf.forEach((d, i) => {
    if (!byDomain.has(d)) byDomain.set(d, []);
    byDomain.get(d).push(i);
  });
  // User domains keep the user's order; auto domains order by size; unassigned always last.
  const domainOrder = [...byDomain.keys()].sort((a, b) => {
    if (a === -1) return 1;
    if (b === -1) return -1;
    return domainSource === 'user' ? a - b : byDomain.get(b).length - byDomain.get(a).length;
  });
  const leaves = []; // { domain, idxs }
  for (const d of domainOrder) {
    const idxs = byDomain.get(d);
    let parts = [idxs];
    if (d !== -1 && idxs.length >= SUBDIVIDE_FROM) {
      const sub = clusterAuto(idxs.map((i) => vectors[i]), { seed: 13 });
      if (sub.k > 1) {
        const grouped = new Map();
        sub.assignments.forEach((g, j) => {
          if (!grouped.has(g)) grouped.set(g, []);
          grouped.get(g).push(idxs[j]);
        });
        parts = [...grouped.values()].sort((a, b) => b.length - a.length);
      }
    }
    for (const part of parts) leaves.push({ domain: d, idxs: part });
  }

  const drafts = [];
  const clusters = [];
  const leafDomain = new Map(); // leaf id -> domain ordinal
  leaves.forEach((leaf, li) => {
    const id = `c${li}`;
    leafDomain.set(id, leaf.domain);
    const members = leaf.idxs.map((i) => covered[i]);
    const memberSummaries = members.map((s) => summaries.get(s.sessionId));
    // Derived facets are computed once per member and carried onto the session record itself, so
    // the UI can regroup the whole map by repo / language / component type without a second
    // derivation that could disagree with the histograms.
    const facetsOf = new Map(members.map((s) => [s.sessionId, deriveSessionFacets(s)]));
    const rowOf = new Map(covered.map((s, i) => [s.sessionId, i]));
    drafts.push({ id, memberTasks: memberSummaries.map((m) => m.task) });
    clusters.push({
      id,
      sessionCount: members.length,
      workTypes: histogram(memberSummaries.map((m) => m.workType)),
      repos: histogram(members.flatMap((s) => registeredRepos(s, facetsOf.get(s.sessionId)))),
      languages: histogram(members.flatMap((s) => facetsOf.get(s.sessionId).languages || [])),
      componentTypes: histogram(members.flatMap((s) => facetsOf.get(s.sessionId).componentTypes || [])),
      skills: histogram(members.flatMap((s) => skillsInvoked(s))),
      outcomes: histogram(members.map((s) => s.outcome || 'unknown')),
      sessions: members.map((s) => ({
        sessionId: s.sessionId,
        title: clean(s.title || s.prompt || '').slice(0, 120) || '(untitled)',
        // The literal launch directory, kept because it is a real fact — but `repos` is what
        // "which repo" is answered with.
        repoName: s.repoName || null,
        repos: registeredRepos(s, facetsOf.get(s.sessionId)),
        endedAt: s.endedAt || null,
        outcome: s.outcome || 'unknown',
        workType: summaries.get(s.sessionId).workType,
        subject: summaries.get(s.sessionId).subject,
        task: summaries.get(s.sessionId).task,
        skills: skillsInvoked(s),
        ...(domainScores ? (() => {
          const sc = domainScores[rowOf.get(s.sessionId)];
          return { domainScore: Number(sc.sim.toFixed(3)), domainWeak: sc.sim < WEAK_MATCH };
        })() : {}),
        languages: facetsOf.get(s.sessionId).languages || [],
        componentTypes: facetsOf.get(s.sessionId).componentTypes || [],
      })),
    });
  });

  // ── parents: the domain layer, rendered only when it adds a level ────────────────────────────
  // User domains always render — they are the deliverable, even wrapping a single leaf. Automatic
  // domains render only when at least one was subdivided; a parent ring per leaf is noise.
  let parents = [];
  const domainCount = domainOrder.filter((d) => d !== -1).length;
  if (domainSource === 'user' || (domainSource === 'auto' && clusters.length > domainCount && domainCount >= 2)) {
    parents = domainOrder.map((d, pi) => ({
      id: `p${pi}`,
      clusterIds: clusters.filter((c) => leafDomain.get(c.id) === d).map((c) => c.id),
      sessionCount: byDomain.get(d).length,
      ...(d === -1
        ? { name: 'unassigned', unassigned: true }
        : domainMeta[d].userDefined
          ? { name: domainMeta[d].name, userDefined: true }
          : { name: null }),
    })).filter((p) => p.clusterIds.length > 0);
    // Auto parents are model-named from their members' tasks; user parents keep the user's words.
    for (const par of parents) {
      if (par.name === null) {
        const memberTasks = par.clusterIds.flatMap((cid) => drafts.find((dr) => dr.id === cid).memberTasks);
        drafts.push({ id: par.id, memberTasks });
      }
    }
  }

  const names = await nameClusters(drafts, { chatCompletion, config, log });
  for (const cl of clusters) {
    const n = names.get(cl.id);
    cl.name = n?.name || null;      // null renders as "unnamed" — never a fabricated label
    cl.description = n?.description || null;
  }
  for (const par of parents) {
    if (par.name !== null) continue; // user-defined and "unassigned" names are not the model's
    const n = names.get(par.id);
    par.name = n?.name || null;
    par.description = n?.description || null;
  }

  const unassignedCount = byDomain.get(-1)?.length ?? 0;
  const atlas = {
    contract: ATLAS_CONTRACT,
    builtAt: new Date().toISOString(),
    embedModel: 'Xenova/all-MiniLM-L6-v2 (q8, local CPU)',
    k: clusters.length,
    silhouette: coarseSilhouette === null ? null : Number(coarseSilhouette.toFixed(4)),
    kScan,
    domainSource,
    domainFloor: domainSource === 'user' ? domainFloor : null,
    unassigned: unassignedCount,
    weakAssignments: domainScores ? domainScores.filter((d) => d.sim < WEAK_MATCH).length : 0,
    sessionsMapped: covered.length,
    realSessions: real.length,
    unsummarised: unsummarised.length,
    unsummarisedIds: unsummarised,
    uncategorised: uncategorised.length,
    uncategorisedIds: uncategorised,
    evalRunsExcluded: excluded.length,
    clusters,
    parents,
  };
  writeJsonAtomic(ATLAS_PATH, atlas);
  return { built: true, atlas };
}

/**
 * Score a domain set against the corpus WITHOUT building anything.
 *
 * Free and local: the session embeddings are cached and the seeds are a handful of short strings,
 * so a proposal can be judged on what it would actually do rather than on whether its names read
 * well. This is the gap the suggester alone could not close — it proposes from task TEXT and never
 * sees the embedding assignment that ultimately places a session, which is why a list that
 * "covers" the corpus in prose still left five sessions matched on thin evidence.
 *
 * Reports the same two numbers the built map reports, so a proposal and the live map are
 * comparable: how many sessions clear nothing (only possible above floor 0) and how many are
 * assigned WEAKLY. The per-domain counts come along because "one domain absorbing 20 sessions" is
 * a different problem from "five weak matches" and a single score would hide both.
 */
export async function scoreDomainSet(domains, { floor = 0, embedFn, texts = null } = {}) {
  const defs = (domains || [])
    .map((d) => (typeof d === 'string' ? { name: d, description: '' } : d))
    .filter((d) => d?.name);
  if (!defs.length) return { scored: false, reason: 'no domains to score' };

  let items = texts;
  if (!items) {
    const { real, summaries } = await collectAtlasInput();
    items = real
      .filter((x) => summaries.has(x.sessionId) && !isUncategorisable(summaries.get(x.sessionId)))
      .map((x) => embeddableText(summaries.get(x.sessionId)));
  }
  if (!items.length) return { scored: false, reason: 'no summarised sessions to score against' };

  const embedOpts = embedFn ? { embedFn } : {};
  const vectors = await embedTexts(items, embedOpts);
  const seeds = await embedTexts(
    defs.map((d) => (d.description ? `${d.description} — ${d.name}` : d.name)), embedOpts,
  );
  const dot = (a, b) => a.reduce((acc, x, i) => acc + x * b[i], 0);

  const counts = defs.map(() => 0);
  let unassigned = 0;
  let weak = 0;
  let simTotal = 0;
  for (const v of vectors) {
    let best = -1;
    let bestSim = -Infinity;
    seeds.forEach((sv, i) => { const sim = dot(v, sv); if (sim > bestSim) { bestSim = sim; best = i; } });
    simTotal += bestSim;
    if (bestSim < floor) { unassigned += 1; continue; }
    counts[best] += 1;
    if (bestSim < WEAK_MATCH) weak += 1;
  }
  return {
    scored: true,
    sessions: items.length,
    unassigned,
    weak,
    meanSimilarity: Number((simTotal / vectors.length).toFixed(3)),
    perDomain: defs.map((d, i) => ({ name: d.name, covers: counts[i] })),
    // A domain that would hold NOTHING is worth seeing before it is saved: it draws no ring and
    // silently does nothing, which reads as a working domain that happens to be empty.
    emptyDomains: defs.filter((_, i) => counts[i] === 0).map((d) => d.name),
  };
}

/**
 * Propose a top-level domain list from the corpus — Clio's hierarchizer, pointed at our sessions.
 *
 * One model call reading every mapped session's task line. Returns proposals only: nothing is
 * written to atlas.config.json — the gear panel shows them and a person decides. The prompt's
 * specificity rule is Clio's, near-verbatim: names must be "specific enough to be meaningful, but
 * not so specific that they can't represent many different clusters".
 */
const SUGGEST_SYSTEM = `You propose TOP-LEVEL DOMAINS for a dashboard that maps an engineering
team's work sessions. You are shown every session's one-line task description.

Propose between 3 and 7 domain names that together cover most of the sessions:
- Each name: at most three words, Title Case, a category a teammate recognises at a glance.
- Specific enough to be meaningful, but not so specific that it cannot represent many different
  sessions. Avoid overly general or vague terms ("Development", "Miscellaneous").
- Do NOT invent a domain for one stray session — leave outliers uncovered; the dashboard has an
  "unassigned" bucket for them by design.
- For each domain, one sentence on what belongs in it, and a rough count of the sessions shown
  that it would cover.

Respond with a JSON object:
{ "domains": [ { "name": "...", "description": "...", "covers": <number> }, ... ] }`;

export async function suggestDomains({ chatCompletion, config, log = () => {} } = {}) {
  const { real, summaries } = await collectAtlasInput();
  const tasks = real
    .filter((s) => summaries.has(s.sessionId) && !isUncategorisable(summaries.get(s.sessionId)))
    .map((s) => embeddableText(summaries.get(s.sessionId)));
  if (tasks.length < MIN_ATLAS_SESSIONS) {
    return { suggested: false, reason: `only ${tasks.length} summarised session(s), which is too few to suggest anything` };
  }
  const prompt = tasks.map((t) => `- ${t}`).join('\n');
  const verdict = checkEgressSafe(prompt);
  if (!verdict.safe) return { suggested: false, reason: `egress guard: ${verdict.reasons.join(', ')}` };

  const chatFn = chatCompletion
    ?? (await (await import('./author.mjs')).resolveProvider(config ?? getConfig(), 'atlas'));
  try {
    const res = await chatFn({
      messages: [{ role: 'system', content: SUGGEST_SYSTEM }, { role: 'user', content: prompt }],
      responseFormat: { type: 'json_schema', schema: SUGGEST_DOMAINS_SCHEMA },
    }, { config: config ?? getConfig(), job: 'atlas' });
    const text = typeof res === 'string'
      ? res
      : (res?.choices?.[0]?.message?.content ?? res?.content ?? res?.text ?? '');
    const parsed = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
    const domains = (parsed?.domains || [])
      .filter((d) => d && typeof d.name === 'string' && d.name.trim())
      .map((d) => ({
        name: clean(d.name),
        description: clean(d.description || ''),
        covers: Number.isFinite(Number(d.covers)) ? Number(d.covers) : null,
      }));
    if (!domains.length) return { suggested: false, reason: 'the model returned no usable domains' };
    // Score the proposal AND the set currently on disk against the same corpus, at the floor
    // actually configured, so the choice is made on what each set would do rather than on which
    // names read better. Both are free — the embeddings are local and cached.
    const structure = loadAtlasConfig();
    const floor = Number(structure.clusters?.floor ?? 0);
    const [proposed, current] = await Promise.all([
      scoreDomainSet(domains, { floor, texts: tasks }),
      scoreDomainSet(structure.clusters?.domains || [], { floor, texts: tasks }),
    ]);
    return { suggested: true, domains, sessionsShown: tasks.length, floor, proposed, current };
  } catch (err) {
    return { suggested: false, reason: err.message };
  }
}

export function loadAtlas() {
  return readJson(ATLAS_PATH, null);
}
