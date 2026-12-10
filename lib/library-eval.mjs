/**
 * library-eval.mjs — the continuous, library-WIDE regression job.
 *
 * The steering rule names this as a standing gap: per-skill evaluation answers "is this skill good
 * on the day someone ran it", and nothing re-asks that question afterwards. Skills are living
 * products; the world underneath them moves (a model changes, an API changes, someone edits the
 * skill, someone edits a NEIGHBOURING skill and collides with its description). Without a job that
 * re-scores the whole corpus on a cadence and compares against what it scored last time, a
 * regression is only found when a human happens to look.
 *
 * What this job can and cannot do, stated plainly because the distinction is the whole point:
 *
 *   CAN, on every run, free and unattended — re-score every skill on Tier 1/2 (structure, budget,
 *   safety, anti-patterns, machine paths, test coverage), plus library-level health (description
 *   collisions, corpus token cost), and diff it against the stored baseline. Any drop is a
 *   regression event with a named cause.
 *
 *   CANNOT, from a cron tick — re-run Tier 3. Measuring lift or negative transfer means real agent
 *   runs that cost money, and firing that from a schedule would bill an absent user. (The old
 *   second reason — isolation emptied ~/.claude/skills for the duration — died when per-run
 *   CLAUDE_CONFIG_DIR isolation landed in bench/lib/eval-harness.mjs; runs are mechanically safe
 *   unattended now. Cost is the gate that remains, which is why the eval queue requires an explicit
 *   confirmed budget and this job still never starts one.) So this job does the honest other half:
 *   it reports which skills' empirical results are MISSING, or STALE
 *   (measured against a revision of the skill that no longer exists on disk), or of UNKNOWN vintage
 *   (measured before fingerprints were recorded) — and never fills any of those in with a guess.
 *
 * That split follows the standing constraint directly: report the gap, never fill it with a guess.
 * A run of this job that says "18 stale, 14 unmeasured" is a true statement about the library. A
 * run that quietly reused last quarter's lift number would not be.
 */

import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { evaluateSkillDir, readTier3Result, skillContentHash } from './skill-eval.mjs';
import { readJson, writeJsonAtomic, appendLine, readNdjson } from './store.mjs';
import { recordAudit } from './audit.mjs';
import { SKILLS_DIR, STATE_DIR } from './paths.mjs';

export const LIBRARY_BASELINE_PATH = join(STATE_DIR, 'library-baseline.json');
export const LIBRARY_EVALS_LOG_PATH = join(STATE_DIR, 'library-evals.jsonl');

/** Tier-3 vintage, as four distinct states. Only `current` means "this number describes this skill". */
export const TIER3_STATE = {
  CURRENT: 'current',
  STALE: 'stale',
  UNKNOWN_VINTAGE: 'unknown-vintage',
  UNMEASURED: 'unmeasured',
};

export function listSkillNames(skillsDir = SKILLS_DIR) {
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(skillsDir, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();
}

/**
 * Classify one Tier-3 experiment's vintage against the skill as it is on disk right now.
 *
 * `measuredSha` null means the result predates fingerprinting — reported as unknown vintage, which
 * is deliberately NOT folded into either "current" or "stale". Collapsing it into "current" would
 * assert something unmeasured; collapsing it into "stale" would manufacture a regression event out
 * of a bookkeeping gap.
 */
export function tier3Vintage(measuredSha, currentSha) {
  if (measuredSha == null) return TIER3_STATE.UNKNOWN_VINTAGE;
  if (currentSha == null) return TIER3_STATE.UNKNOWN_VINTAGE;
  return measuredSha === currentSha ? TIER3_STATE.CURRENT : TIER3_STATE.STALE;
}

/**
 * The per-skill record stored in the baseline. Deliberately small and scalar: this file is diffed
 * on every run, so it holds the numbers that can regress, not the prose they were derived from.
 */
export function snapshotSkill(name, skillsDir = SKILLS_DIR) {
  const dir = join(skillsDir, name);
  const r = evaluateSkillDir(dir, name);
  if (!r) return null;
  const description = skillDescription(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
  const contentHash = skillContentHash(dir);
  const t3 = readTier3Result(name);

  const liftSha = t3?.liftMeasured ? t3.measuredSkillSha : null;
  const regrSha = t3?.regressionMeasured ? t3.regression.measuredSkillSha : null;

  return {
    name,
    contentHash,
    tokens: r.tokens,
    rubricTotal: r.rubric.total,
    rubricMax: r.rubric.max,
    rubricPass: r.rubric.pass,
    advisoryPassed: r.advisory.passed,
    advisoryTotal: r.advisory.total,
    safetyPass: r.safety.pass,
    safetyWarnings: r.safety.warnings.length,
    antiPatterns: r.antiPatterns.map((a) => a.id).sort(),
    machinePaths: (r.machinePaths ?? []).length,
    testSpecs: r.tests.specs.length,
    testErrors: r.tests.errors.length,
    description,
    tier3: {
      // Absence stays absence at every level — `false` here never means "ran and found nothing".
      liftMeasured: !!t3?.liftMeasured,
      liftVintage: t3?.liftMeasured ? tier3Vintage(liftSha, contentHash) : TIER3_STATE.UNMEASURED,
      outcomePassRateDelta: t3?.liftMeasured ? t3.outcomePassRateDelta : null,
      liftK: t3?.skill?.k ?? null,
      liftConsistencyMeasurable: t3?.skill?.consistencyMeasurable ?? false,
      regressionMeasured: !!t3?.regressionMeasured,
      regressionVintage: t3?.regressionMeasured ? tier3Vintage(regrSha, contentHash) : TIER3_STATE.UNMEASURED,
      regressionPassRateDelta: t3?.regression?.outcomePassRateDelta ?? null,
      regressionRunsPerCondition: t3?.regression?.runsPerCondition ?? null,
      regressedCases: t3?.regression?.regressed ?? [],
      weakProbes: t3?.regression?.weakProbes ?? [],
    },
  };
}

/**
 * The `description:` from a SKILL.md's frontmatter, as one line. Handles both the plain form and the
 * `|` block scalar the corpus mostly uses. Deliberately not a YAML parser — this reads one field
 * from a file whose shape Schema gate already enforces, and a dependency for that would be worse.
 */
export function skillDescription(content = '') {
  const fm = (String(content).match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const m = fm.match(/^description:[ \t]*(\|[-+]?|>[-+]?)?[ \t]*(.*)$/m);
  if (!m) return '';
  if (!m[1]) return m[2].trim().replace(/^["']|["']$/g, '');
  // Block scalar: take the indented lines that follow, up to the next top-level key.
  const after = fm.slice(fm.indexOf(m[0]) + m[0].length).split(/\r?\n/);
  const lines = [];
  for (const line of after) {
    if (line.trim() === '') { lines.push(''); continue; }
    if (!/^[ \t]/.test(line)) break;
    lines.push(line.trim());
  }
  return lines.join(' ').trim();
}

/**
 * The overlap above which a pair is FLAGGED rather than merely ranked.
 *
 * Calibrated against the live corpus rather than picked, and the calibration is the reason this is
 * a RANKING and never a score. Plain Jaccard put create-okta-login <-> create-auth0-login
 * at 0.563 — but the terms driving that were shared template boilerplate ("create configure assign
 * and run", "use when user wants", "triggers", "do NOT use for other") plus the two skills NAMING
 * EACH OTHER in their disambiguation clauses. Both run the wrong way: a skill that correctly says
 * "do NOT use for Auth0 — that is create-auth0-login" is routing WELL, and plain Jaccard charged
 * it for the mention.
 *
 * `corpusOverlap` below fixes both (IDF weighting sinks corpus-wide boilerplate; other skills'
 * names are dropped outright), which moves that pair to 0.430 and leaves the top-two ranking
 * unchanged. That is the finding: the ranking is usable, the absolute scale is not. So nothing here
 * feeds a rubric score, and a threshold that fires on nothing is still printed as a ranked list —
 * a check whose only output is a verdict that never fires is indistinguishable from a broken one.
 */
export const COLLISION_THRESHOLD = 0.6;

/** How many ranked pairs to carry in the snapshot, flagged or not. */
export const COLLISION_TOP_N = 5;

/** How many nearest neighbours to record per skill. */
export const NEIGHBOURS_PER_SKILL = 3;

const STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'with',
  'use', 'when', 'not', 'do', 'that', 'this', 'is', 'it', 'as', 'by', 'from', 'at', 'be', 'are']);

function terms(text) {
  return new Set(String(text).toLowerCase().match(/[a-z][a-z0-9-]{2,}/g)?.filter((w) => !STOPWORDS.has(w)) ?? []);
}

/**
 * Plain (unweighted) Jaccard over two descriptions. Kept because it is the honest pairwise question
 * — "how much vocabulary do these two share" — and it needs no corpus. It is NOT what the library
 * report ranks on; see `corpusOverlap` for why.
 */
export function descriptionOverlap(a = '', b = '') {
  const A = terms(a);
  const B = terms(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/**
 * Build a corpus-aware pairwise scorer: IDF-weighted Jaccard with other skills' names removed.
 *
 * IDF weighting is what separates "these two skills are about the same thing" from "these two
 * skills were written from the same template" — a term appearing in most descriptions carries
 * almost no weight, a term appearing in two carries a lot. Dropping skill names stops a
 * disambiguation clause (the thing that makes routing WORK) from reading as evidence of collision.
 *
 * Returns a function (aTerms, bTerms) -> number, plus the term sets, so callers score pairs without
 * re-tokenising 630 times.
 */
export function corpusOverlap(skills) {
  const names = new Set(skills.map((s) => s.name));
  const docs = skills.map((s) => ({
    name: s.name,
    // A skill's own name is not dropped from its own bag — only OTHER skills' names, which are
    // references rather than subject matter.
    terms: new Set([...terms(s.description)].filter((t) => !names.has(t) || t === s.name)),
  }));
  const df = new Map();
  for (const d of docs) for (const t of d.terms) df.set(t, (df.get(t) || 0) + 1);
  const n = docs.length || 1;
  const idf = (t) => Math.log(n / (df.get(t) || 1));

  const score = (A, B) => {
    if (!A.size || !B.size) return 0;
    let inter = 0;
    let union = 0;
    for (const t of new Set([...A, ...B])) {
      const w = idf(t);
      union += w;
      if (A.has(t) && B.has(t)) inter += w;
    }
    return union > 0 ? inter / union : 0;
  };
  return { docs, score };
}

/**
 * Library-level health that no per-skill score can see. Two skills can each be excellent and still
 * degrade routing when their descriptions overlap, and a corpus can grow past what fits in a
 * context window one well-scoring skill at a time.
 *
 * Also computes each skill's NEAREST NEIGHBOURS, which is the form an author can act on: "your
 * closest neighbour is X at 0.43, sharpen your triggers" is a lead to follow. The library-level
 * pair list answers a different question — whether the corpus as a whole is getting muddier — and
 * neither of them is a score.
 */
export function libraryHealth(skills, { threshold = COLLISION_THRESHOLD, topN = COLLISION_TOP_N, perSkill = NEIGHBOURS_PER_SKILL } = {}) {
  const { docs, score } = corpusOverlap(skills);
  const pairs = [];
  const neighbours = new Map(skills.map((s) => [s.name, []]));
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const overlap = Number(score(docs[i].terms, docs[j].terms).toFixed(3));
      if (overlap <= 0) continue;
      pairs.push({ pair: [docs[i].name, docs[j].name].sort(), overlap });
      neighbours.get(docs[i].name).push({ skill: docs[j].name, overlap });
      neighbours.get(docs[j].name).push({ skill: docs[i].name, overlap });
    }
  }
  pairs.sort((a, b) => b.overlap - a.overlap || a.pair[0].localeCompare(b.pair[0]));
  const nearest = {};
  for (const [name, list] of neighbours) {
    nearest[name] = list.sort((a, b) => b.overlap - a.overlap || a.skill.localeCompare(b.skill)).slice(0, perSkill);
  }
  const withoutDescription = skills.filter((s) => !s.description).map((s) => s.name);
  return {
    skillCount: skills.length,
    totalTokens: skills.reduce((a, s) => a + s.tokens, 0),
    // The ranked list is the primary output; the threshold verdict is a secondary highlight. The
    // regression signal the diff watches is MOVEMENT in `maxOverlap`, which works whether or not
    // anything ever crosses the line.
    collisionThreshold: threshold,
    topOverlaps: pairs.slice(0, topN),
    maxOverlap: pairs.length ? pairs[0].overlap : 0,
    descriptionCollisions: pairs.filter((p) => p.overlap >= threshold),
    // IDF-weighted Jaccard with other skills' names removed. An approximation of "would a router
    // confuse these", labelled as one — a proxy for judgement, never a measurement, never a score.
    // See COLLISION_THRESHOLD for the calibration that forced the weighting.
    descriptionCollisionsApproximate: true,
    // Per-skill: who each skill sits closest to. The actionable view.
    nearest,
    // A skill whose description could not be read scores 0 overlap against everything, which would
    // read as "no collision risk". Named so that absence cannot pass for a clean result.
    withoutDescription,
  };
}

/** Score the whole corpus. Free, deterministic, no model call, no mutation of anything outside state/. */
export function snapshotLibrary({ skillsDir = SKILLS_DIR, at } = {}) {
  const skills = listSkillNames(skillsDir).map((n) => snapshotSkill(n, skillsDir)).filter(Boolean);
  return {
    version: 1,
    // The caller supplies the clock so this function stays pure enough to unit-test.
    at: at ?? new Date().toISOString(),
    skills,
    health: libraryHealth(skills),
  };
}

/**
 * Diff two snapshots into REGRESSIONS, improvements, and membership changes.
 *
 * A regression is any measured number moving the wrong way. Each carries the metric and both
 * values, so a run's output names a cause rather than asserting "something got worse". Note what is
 * NOT a regression: a Tier-3 result going stale because the skill was edited. That is expected and
 * routine — it is reported as work to schedule, not as a fault.
 */
export function diffSnapshots(prev, next) {
  const regressions = [];
  const improvements = [];
  const byName = new Map((prev?.skills ?? []).map((s) => [s.name, s]));
  const nextNames = new Set(next.skills.map((s) => s.name));

  const added = next.skills.filter((s) => !byName.has(s.name)).map((s) => s.name);
  const removed = [...byName.keys()].filter((n) => !nextNames.has(n));

  for (const cur of next.skills) {
    const old = byName.get(cur.name);
    if (!old) continue;
    const note = (list, metric, from, to, detail) => list.push({ skill: cur.name, metric, from, to, ...(detail ? { detail } : {}) });

    if (old.safetyPass && !cur.safetyPass) note(regressions, 'safety', 'pass', 'HIT');
    if (!old.safetyPass && cur.safetyPass) note(improvements, 'safety', 'HIT', 'pass');
    if (cur.safetyWarnings > old.safetyWarnings) note(regressions, 'safetyWarnings', old.safetyWarnings, cur.safetyWarnings);
    if (cur.rubricTotal < old.rubricTotal) note(regressions, 'rubric', old.rubricTotal, cur.rubricTotal);
    if (cur.rubricTotal > old.rubricTotal) note(improvements, 'rubric', old.rubricTotal, cur.rubricTotal);
    if (cur.advisoryPassed < old.advisoryPassed) note(regressions, 'advisory', old.advisoryPassed, cur.advisoryPassed);
    if (cur.testSpecs < old.testSpecs) note(regressions, 'testCoverage', old.testSpecs, cur.testSpecs);
    if (cur.testErrors > old.testErrors) note(regressions, 'testParseErrors', old.testErrors, cur.testErrors);
    if (cur.machinePaths > old.machinePaths) note(regressions, 'machinePaths', old.machinePaths, cur.machinePaths);

    const newAnti = cur.antiPatterns.filter((a) => !old.antiPatterns.includes(a));
    if (newAnti.length) note(regressions, 'antiPatterns', old.antiPatterns.length, cur.antiPatterns.length, newAnti.join(','));

    // A Tier-3 result disappearing (results dir wiped) is a real loss of evidence, and distinct
    // from it going stale.
    if (old.tier3.liftMeasured && !cur.tier3.liftMeasured) note(regressions, 'liftEvidence', 'measured', 'unmeasured');
    if (old.tier3.regressionMeasured && !cur.tier3.regressionMeasured) note(regressions, 'regressionEvidence', 'measured', 'unmeasured');

    // Movement in the empirical numbers themselves, when both sides are real measurements of the
    // SAME revision. Comparing across revisions would report the edit, not a regression.
    const comparable = old.tier3.liftVintage === TIER3_STATE.CURRENT && cur.tier3.liftVintage === TIER3_STATE.CURRENT;
    if (comparable && old.tier3.outcomePassRateDelta != null && cur.tier3.outcomePassRateDelta != null
      && cur.tier3.outcomePassRateDelta < old.tier3.outcomePassRateDelta) {
      note(regressions, 'lift', old.tier3.outcomePassRateDelta, cur.tier3.outcomePassRateDelta);
    }
  }

  const oldTokens = prev?.health?.totalTokens ?? null;
  const tokenGrowth = oldTokens != null ? next.health.totalTokens - oldTokens : null;
  const oldCollisions = prev?.health?.descriptionCollisions?.length ?? null;
  if (oldCollisions != null && next.health.descriptionCollisions.length > oldCollisions) {
    regressions.push({ skill: null, metric: 'descriptionCollisions', from: oldCollisions, to: next.health.descriptionCollisions.length });
  }
  // The signal that works even though nothing in the corpus crosses the threshold today: the worst
  // pair getting worse. Epsilon-guarded so rounding cannot manufacture an event.
  const oldMax = prev?.health?.maxOverlap ?? null;
  if (oldMax != null && next.health.maxOverlap - oldMax > 0.02) {
    regressions.push({
      skill: null, metric: 'maxDescriptionOverlap', from: oldMax, to: next.health.maxOverlap,
      detail: next.health.topOverlaps[0]?.pair.join(' <-> ') ?? null,
    });
  }
  // A description that stopped being readable is a real loss: it silences the collision check for
  // that skill AND degrades routing for it, and it would otherwise show up as an improvement.
  const oldMissing = prev?.health?.withoutDescription?.length ?? null;
  if (oldMissing != null && next.health.withoutDescription.length > oldMissing) {
    regressions.push({
      skill: null, metric: 'skillsWithoutDescription', from: oldMissing, to: next.health.withoutDescription.length,
      detail: next.health.withoutDescription.join(','),
    });
  }

  return {
    baselineAt: prev?.at ?? null,
    firstRun: !prev,
    regressions,
    improvements,
    added,
    removed,
    tokenGrowth,
  };
}

/**
 * What Tier 3 owes the library right now, bucketed by vintage. This is the queue a human (or a
 * supervised `bench/run-skill-test.mjs` run) works off; the job never runs it itself.
 */
export function tier3Debt(snapshot) {
  const bucket = (pick) => {
    const out = { unmeasured: [], stale: [], unknownVintage: [], current: [] };
    for (const s of snapshot.skills) {
      const v = pick(s);
      if (v === TIER3_STATE.UNMEASURED) out.unmeasured.push(s.name);
      else if (v === TIER3_STATE.STALE) out.stale.push(s.name);
      else if (v === TIER3_STATE.UNKNOWN_VINTAGE) out.unknownVintage.push(s.name);
      else out.current.push(s.name);
    }
    return out;
  };
  const lift = bucket((s) => s.tier3.liftVintage);
  const regression = bucket((s) => s.tier3.regressionVintage);
  // Consistency is the other standing gap: a K=1 result is indicative, never proof. Named here so
  // the job's output cannot be read as "measured and therefore settled".
  const underpowered = snapshot.skills
    .filter((s) => s.tier3.liftMeasured && !s.tier3.liftConsistencyMeasurable)
    .map((s) => ({ skill: s.name, k: s.tier3.liftK }));
  return { lift, regression, underpowered };
}

export function loadBaseline(path = LIBRARY_BASELINE_PATH) {
  return readJson(path);
}

export function saveBaseline(snapshot, path = LIBRARY_BASELINE_PATH) {
  writeJsonAtomic(path, snapshot);
  return snapshot;
}

/**
 * One full pass: snapshot, diff against the baseline, record, and (unless `dryRun`) advance the
 * baseline. `log` is the scheduler's line logger; a CLI passes console.log.
 *
 * The baseline advances even when regressions are found. The alternative — holding the baseline
 * until someone fixes the regression — makes every subsequent run re-report the same finding and
 * trains the reader to ignore it. The event is durable in `library-evals.jsonl` and the audit log;
 * the baseline's job is to answer "what changed since last time", not to remember grievances.
 */
/**
 * Combined-score distribution across the corpus, recorded per run so the Dashboard can show a
 * TREND — the per-run numbers already on screen say where the library is, never whether it is
 * moving. Free: the same gate pass the skills list runs on every page load.
 *
 * A skill whose gates throw is counted in `unscored` rather than silently dropped — 36 skills
 * averaging 27 and 30 skills averaging 32 are different facts, and hiding the denominator would
 * let the second read as progress.
 */
export async function scoreDistribution({ skillsDir = SKILLS_DIR } = {}) {
  // Dynamic import: gates.mjs statically imports from this module, so a static import back is a cycle.
  const { runGates } = await import('./gates.mjs');
  const { combinedScore } = await import('./skill-score.mjs');
  const names = listSkillNames(skillsDir);
  const scores = [];
  // PER-SKILL, kept rather than discarded. These values were already being computed on every run
  // and thrown away, so a skill's own page could show today's score and no history behind it —
  // the corpus average moved and nobody could say which skill moved it. Free: no extra gate pass.
  const perSkill = {};
  let withTests = 0;
  let unscored = 0;
  for (const name of names) {
    try {
      const gates = await runGates(join(skillsDir, name), name);
      const s = combinedScore(gates, readTier3Result(name));
      scores.push(s.score);
      perSkill[name] = {
        score: s.score,
        structure: s.components.structure.earned,
        tests: s.components.tests.earned,
        empirical: s.components.empirical.earned,
      };
      if (s.components.tests.earned > 0) withTests += 1;
    } catch { unscored += 1; }   // absent from perSkill, never recorded as a zero
  }
  if (!scores.length) return { scored: 0, of: names.length, unscored, avg: null, median: null, passing: 0, withTests: 0, perSkill };
  const sorted = [...scores].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    scored: scores.length,
    of: names.length,
    unscored,
    avg: Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10,
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    passing: scores.filter((v) => v >= 70).length,
    withTests,
    perSkill,
  };
}

export async function runLibraryEval({ log = () => {}, skillsDir = SKILLS_DIR, dryRun = false, at } = {}) {
  const snapshot = snapshotLibrary({ skillsDir, at });
  const scores = await scoreDistribution({ skillsDir });
  const baseline = loadBaseline();
  const diff = diffSnapshots(baseline, snapshot);
  const debt = tier3Debt(snapshot);

  const n = snapshot.skills.length;
  if (diff.firstRun) {
    log(`no baseline yet — recording the first snapshot of ${n} skill(s); regressions are reported from the next run on`);
  } else {
    log(`compared ${n} skill(s) against the baseline of ${diff.baselineAt}`);
  }
  if (diff.added.length) log(`added: ${diff.added.join(', ')}`);
  if (diff.removed.length) log(`removed: ${diff.removed.join(', ')}`);

  if (diff.regressions.length) {
    log(`REGRESSIONS (${diff.regressions.length}):`);
    for (const r of diff.regressions) log(`  ${r.skill ?? 'library'}: ${r.metric} ${r.from} -> ${r.to}${r.detail ? ` (${r.detail})` : ''}`);
  } else if (!diff.firstRun) {
    log('no static regressions');
  }
  if (diff.improvements.length) log(`improvements: ${diff.improvements.length}`);
  if (diff.tokenGrowth) log(`corpus tokens: ${diff.tokenGrowth >= 0 ? '+' : ''}${diff.tokenGrowth} (now ${snapshot.health.totalTokens})`);
  // Printed every run, flagged or not: a threshold verdict that never fires reads the same as a
  // broken check, so the ranked list is what actually gets reported.
  log(`description overlap (approximate — proxy for router confusion, not a measurement; `
    + `${snapshot.health.descriptionCollisions.length} at/over ${snapshot.health.collisionThreshold}):`);
  for (const c of snapshot.health.topOverlaps) {
    log(`  ${c.overlap >= snapshot.health.collisionThreshold ? 'FLAG ' : '     '}${c.pair.join(' <-> ')} ${c.overlap}`);
  }
  if (snapshot.health.withoutDescription.length) {
    log(`  no readable description (scores 0 against everything — absence, not safety): ${snapshot.health.withoutDescription.join(', ')}`);
  }

  // The half this job cannot run. Said every time, because a run that only printed "no regressions"
  // would read as a clean bill of health for the library — and Tier 3 is where the bad news lives.
  log(`Tier-3 lift: ${debt.lift.current.length}/${n} current · ${debt.lift.stale.length} stale · `
    + `${debt.lift.unknownVintage.length} unknown-vintage · ${debt.lift.unmeasured.length} UNMEASURED`);
  log(`Tier-3 regression: ${debt.regression.current.length}/${n} current · ${debt.regression.stale.length} stale · `
    + `${debt.regression.unknownVintage.length} unknown-vintage · ${debt.regression.unmeasured.length} UNMEASURED`);
  if (debt.lift.stale.length) log(`  stale lift (skill edited since it was measured): ${debt.lift.stale.join(', ')}`);
  if (debt.regression.stale.length) log(`  stale regression: ${debt.regression.stale.join(', ')}`);
  if (debt.underpowered.length) {
    log(`  measured at K<3, so consistency is not measurable — indicative only: `
      + debt.underpowered.map((u) => `${u.skill}(K=${u.k})`).join(', '));
  }
  log('Tier 3 is not run here: it spends real money, so a human must start it. Isolation is '
    + 'per-run (CLAUDE_CONFIG_DIR) and no longer touches ~/.claude/skills — start runs from a '
    + 'skill\'s Tests tab, or run `node bench/run-skill-test.mjs <skill> --runs 3` / '
    + '`node bench/run-skill-regression.mjs <skill>`.');

  log(`combined score: avg ${scores.avg ?? 'n/a'} · median ${scores.median ?? 'n/a'} · `
    + `${scores.passing}/${scores.of} at/above 70 · ${scores.withTests} with a usable test`
    + (scores.unscored ? ` · ${scores.unscored} unscored (gates threw)` : ''));

  const record = {
    at: snapshot.at,
    skillCount: n,
    totalTokens: snapshot.health.totalTokens,
    firstRun: diff.firstRun,
    baselineAt: diff.baselineAt,
    regressions: diff.regressions,
    improvements: diff.improvements,
    added: diff.added,
    removed: diff.removed,
    tokenGrowth: diff.tokenGrowth,
    descriptionCollisions: snapshot.health.descriptionCollisions.length,
    maxOverlap: snapshot.health.maxOverlap,
    topOverlaps: snapshot.health.topOverlaps,
    withoutDescription: snapshot.health.withoutDescription,
    // The corpus combined-score distribution at this run — the Dashboard's trend reads these.
    // Rows predating the field simply lack it; the trend skips them rather than backfilling.
    scores,
    // Per-skill neighbours are recorded, not just the library-level top pairs, so a single skill's
    // overlap can be tracked over time on its own detail page. ~36x3 small objects per run — a few
    // KB against a job that runs daily.
    nearest: snapshot.health.nearest,
    tier3Debt: {
      lift: { current: debt.lift.current.length, stale: debt.lift.stale.length, unknownVintage: debt.lift.unknownVintage.length, unmeasured: debt.lift.unmeasured.length },
      regression: { current: debt.regression.current.length, stale: debt.regression.stale.length, unknownVintage: debt.regression.unknownVintage.length, unmeasured: debt.regression.unmeasured.length },
      staleLift: debt.lift.stale,
      staleRegression: debt.regression.stale,
      underpowered: debt.underpowered,
    },
    dryRun,
  };

  if (!dryRun) {
    appendLine(LIBRARY_EVALS_LOG_PATH, JSON.stringify(record));
    saveBaseline(snapshot);
    if (diff.regressions.length) recordAudit('library-eval-regression', { count: diff.regressions.length, regressions: diff.regressions });
  }

  return { snapshot, diff, debt, record };
}

/** The recorded history of this job, newest first. */
export function readLibraryEvals({ limit = 50, path = LIBRARY_EVALS_LOG_PATH } = {}) {
  const rows = readNdjson(path) || [];
  return rows.filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
}

/**
 * One skill's recorded SCORE history, and what each measurement cost.
 *
 * Two independent event streams, joined and never merged:
 *
 *  - `library-evals.jsonl` — a free, unattended re-score of the whole corpus on a cadence. These
 *    rows say what the skill scored on a date. They cost nothing: no agent, no model call.
 *  - the skill's Tier-3 eval runs — real agent runs with real spend. These are what MOVE the
 *    evidence half of the score, and they are the only rows that can carry a dollar figure.
 *
 * A score row therefore shows `cost: null`, which means "free", NOT "unknown" — and an eval-run
 * row shows `score: null`, because the score is not re-derived until the next library-eval pass.
 * Attributing a run's cost to the score row after it would be inventing a causal link the data
 * does not record: several runs can land between two passes, and a score can move because the
 * SKILL changed rather than because anything was measured.
 *
 * The series starts when RECORDING started, not when the skill did. Runs predating the per-skill
 * field are counted in `runsWithoutPerSkillData` rather than drawn as zeros — a zero here would
 * read as "scored nothing", which is a claim this has no basis to make.
 */
export function skillScoreHistory(skill, { limit = 100, path = LIBRARY_EVALS_LOG_PATH } = {}) {
  const rows = (readNdjson(path) || []).filter(Boolean)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const points = [];
  let runsWithoutPerSkillData = 0;
  for (const r of rows) {
    const per = r.scores?.perSkill;
    if (!per) { runsWithoutPerSkillData += 1; continue; }
    const v = per[skill];
    // Absent means the skill did not exist yet, or its gates threw and it was counted `unscored`.
    // Either way it is not a zero.
    if (!v) continue;
    points.push({
      at: r.at,
      score: v.score,
      structure: v.structure,
      tests: v.tests,
      empirical: v.empirical,
      corpusAvg: r.scores.avg ?? null,
    });
  }
  const trimmed = points.slice(-limit);
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  return {
    skill,
    points: trimmed,
    firstRecordedAt: first?.at ?? null,
    latest: last ?? null,
    delta: trimmed.length >= 2 ? last.score - first.score : null,
    runsWithoutPerSkillData,
  };
}

/**
 * One skill's description-overlap history, oldest first — what its nearest neighbour was, and how
 * close, at each recorded run.
 *
 * Two absences are kept apart on purpose. A run that predates per-skill recording has no `nearest`
 * map at all and is SKIPPED (it cannot say anything about this skill); a run that recorded the map
 * but found this skill absent from it — a skill that did not exist yet — is also skipped. Neither
 * is emitted as a zero, because a zero here reads as "no overlap", which is a claim.
 *
 * The series therefore starts when recording started, never when the skill did. Callers must render
 * `firstRecordedAt` rather than implying the history goes back further.
 */
export function skillOverlapHistory(skill, { limit = 100, path = LIBRARY_EVALS_LOG_PATH } = {}) {
  const rows = (readNdjson(path) || []).filter(Boolean)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const points = [];
  let runsWithoutPerSkillData = 0;
  for (const r of rows) {
    if (!r.nearest) { runsWithoutPerSkillData += 1; continue; }
    const list = r.nearest[skill];
    if (!list) continue;
    points.push({
      at: r.at,
      // An empty neighbour list is a real, meaningful state — "nothing else looks like this" — and
      // is distinct from the skill not having been measured. Null neighbour, not zero overlap.
      nearest: list[0]?.skill ?? null,
      overlap: list[0]?.overlap ?? null,
      neighbours: list,
    });
  }
  const trimmed = points.slice(-limit);
  return {
    skill,
    points: trimmed,
    firstRecordedAt: trimmed[0]?.at ?? null,
    latest: trimmed[trimmed.length - 1] ?? null,
    // The change across the recorded window, null when there is not enough history to state one.
    delta: trimmed.length >= 2 && trimmed[0].overlap != null && trimmed[trimmed.length - 1].overlap != null
      ? Number((trimmed[trimmed.length - 1].overlap - trimmed[0].overlap).toFixed(3))
      : null,
    // Named so a short series is visibly short rather than looking like the whole story.
    runsWithoutPerSkillData,
  };
}
