/**
 * routes/skills.mjs — browse the canonical skill library.
 *
 * READ-ONLY by design. `.ai-shared/skills/` is the source of truth, and a change there does
 * nothing until `npm run ai:sync && npm run ai:setup` projects it. A web editor that wrote
 * canonical files would silently diverge from what is installed, and would bypass the review the
 * steering rule requires.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { AI_SHARED_DIR } from '../../lib/paths.mjs';
import { listSkills, listBuiltins, skillDir, skillRelDir, evalDirFor, packageFileBase } from '../../lib/skill-locator.mjs';
import { resolveWithin } from '../../lib/safe-path.mjs';
import { skillOwnership, skillHistory, fileLastChanged } from '../../lib/skill-ownership.mjs';
import { evaluateSkill, readTier3Result, TOKEN_CEILING, skillContentHash } from '../../lib/skill-eval.mjs';
import { discoverSkillTestsFor, discoverContract } from '../../bench/lib/discover.mjs';
import { calibrateContract, isScaffoldContract, contractHash } from '../../bench/lib/contract.mjs';
import { contractReality } from '../../bench/lib/contract-reality.mjs';
import { skillTouch } from '../../lib/skill-touch.mjs';
import { calibrationStatus } from '../../bench/lib/calibrate.mjs';
import { specHash } from '../../bench/lib/test-spec.mjs';
import { combinedScore } from '../../lib/skill-score.mjs';
import { checkTerm } from '../../lib/remediation.mjs';
import { runGates } from '../../lib/gates.mjs';
import { listChecks, runCheck, runGroup } from '../../lib/skill-checks.mjs';
import { scoreSkill } from '../../tooling/judge-skills.mjs';
import { loadFinalizedSessions } from '../../lib/cluster.mjs';
import { skillsUsedInSession } from '../../lib/context-signals.mjs';
import { readEvalSessions } from '../../lib/skill-eval-log.mjs';
import { readContractResult } from '../../bench/lib/contract-result.mjs';
import { skillUsageSummary } from '../../lib/skill-usage-history.mjs';
import { snapshotLibrary } from '../../lib/library-eval.mjs';
import { sendJson, readJsonBody, HttpError } from '../http-util.mjs';
import { spawn } from 'node:child_process';
import { listCandidates } from '../../lib/candidates.mjs';
import { REPO_ROOT } from '../../lib/paths.mjs';
import { readRegistry, checkSkill, updateSkill, ExternalSkillError } from '../../tooling/external-skills.mjs';
import { extractFrontmatter } from '../../tooling/judge-skills.mjs';
import { parseRequires, requiresText, parseCredits } from '../../tooling/skill-requires.mjs';
import { isExcludedFromPackage } from '../../tooling/skill-package.mjs';
import { declaredRepos } from '../../tooling/installs-lib.mjs';
import { getConfig } from '../../lib/config.mjs';
import { skillRecords } from '../../lib/skill-usage.mjs';
import { lifecycle, lifecyclePolicy, findReferencedBy } from '../../lib/skill-lifecycle.mjs';
import { revisionsFor, reuseAfter } from '../../lib/skill-revisions.mjs';
import { correctionsInSession } from '../../lib/corrections.mjs';
import { partitionRealSessions } from '../../lib/session-provenance.mjs';

const MAX_FILE_BYTES = 512 * 1024;
const SKILL_SCORES_PATH = join(AI_SHARED_DIR, 'generated', 'skill-scores.json');

/** Structure gate result for one skill from the scores file — the structural "test" run by judge-skills. */
function structureFor(name) {
  if (!existsSync(SKILL_SCORES_PATH)) return null;
  try {
    const all = JSON.parse(readFileSync(SKILL_SCORES_PATH, 'utf8'));
    const g = all[name];
    if (!g) return null;
    return { score: g.score, breakdown: g.breakdown || [], notes: g.notes || [], scoredAt: g.scoredAt || null };
  } catch {
    return null;
  }
}

/** A frontmatter scalar field (category, lastReviewed) via a simple line match. */
export function fmScalar(content, key) {
  const fm = (content.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  const m = fm.match(new RegExp(`^\\s*${key}:\\s*["']?([^"'\\n]+)`, 'm'));
  return m ? m[1].trim() : null;
}

/** The compact health signals shown in the list strip and used for filtering. Cheap to compute
 *  for every skill (no git history — just eval + the cached gate score). */
function healthSignals(name, content, evaluation) {
  const structure = structureFor(name);
  return {
    tokens: evaluation.tokens,
    overBudget: evaluation.tokens > TOKEN_CEILING,
    rubric: { total: evaluation.rubric.total, max: evaluation.rubric.max, pass: evaluation.rubric.pass },
    safetyPass: evaluation.safety.pass,
    safetyWarnings: evaluation.safety.warnings.length,
    antiPatterns: evaluation.antiPatterns.length,
    structureScore: structure ? structure.score : null,
    structurePass: structure ? structure.score >= 85 : null,
    category: fmScalar(content, 'category'),
    lastReviewed: fmScalar(content, 'lastReviewed'),
  };
}

/**
 * The frontmatter a reader searches and filters on: tags, and the repos the skill says it supports
 * (`metadata.skillport.repos` — empty means general). Same parser the Structure gate uses, so a tag
 * the gate counts is a tag the search finds. `requires` is what the skill declares it needs, with
 * `text` as its display lines; `credits` is the outside work it came from or adapts.
 */
export function skillTags(content) {
  const fm = extractFrontmatter(content) ?? {};
  const tags = fm.metadata?.skillport?.tags;
  const requires = parseRequires(content);
  return {
    tags: Array.isArray(tags) ? tags.map(String) : [],
    repos: declaredRepos(content),
    license: typeof fm.license === 'string' ? fm.license : null,
    requires: { ...requires, text: requiresText(requires) },
    credits: parseCredits(content).credits,
  };
}

function listSkillNames() {
  return listSkills().map((s) => s.name);
}

const readSkillMd = (dir) => readFileSync(join(dir, 'SKILL.md'), 'utf8');

/** The hub's own starter skills that the library does not hold itself: installable, read-only, not scored. */
function hubSkills(library) {
  return listBuiltins().filter((s) => !library.some((l) => l.name === s.name)).map(({ name, dir }) => {
    const content = readSkillMd(dir);
    return { name, description: frontmatterField(content, 'description'), ...skillTags(content) };
  });
}

/**
 * Where a skill came from: imported from GitHub (the external-skills lockfile), written by the
 * meta-skills pipeline (an approved or merged candidate for this name), or authored by hand.
 * Without a record of the first two, a skill that credits outside work shows that credit. Anything
 * else is manual, with its `createdBy` passed through as detail.
 */
export function skillSource(name, content, registry, candidates) {
  const ext = registry[name];
  if (ext) {
    return { kind: 'github', label: 'Imported from GitHub', detail: `${ext.source.repo}${ext.source.path ? `/${ext.source.path}` : ''} @ ${ext.commit.slice(0, 7)}`, repo: ext.source.repo };
  }
  if (candidates.some((c) => c.skillName === name && ['approved', 'merged'].includes(c.status))) {
    return { kind: 'metaskill', label: 'Meta skill', detail: 'authored by the meta-skills pipeline' };
  }
  const createdBy = fmScalar(content, 'createdBy');
  if (createdBy === 'meta-generator') return { kind: 'metaskill', label: 'Meta skill', detail: 'generated' };
  const { credits } = parseCredits(content);
  if (credits.length) {
    return {
      kind: 'credited',
      label: credits.map((c) => `${c.author}, ${c.project}`).join('; '),
      detail: credits.map((c) => `${c.licence}, ${c.url}`).join('; '),
    };
  }
  return { kind: 'manual', label: 'Manually authored', detail: createdBy && createdBy !== 'manual' ? createdBy.replace(/-/g, ' ') : null };
}

/**
 * True while the live skill's newest approval waived the agent test and no agent run has compared it
 * against working without it since — the same measurement approval asks for (lib/approval.mjs).
 */
export function notAgentTested(name, candidates, tier3) {
  if (tier3 && tier3.liftMeasured !== false) return false;
  const approvedAt = (c) => c.history?.findLast((h) => h.status === 'approved')?.at ?? c.approval?.at ?? c.createdAt ?? '';
  const [newest] = candidates
    .filter((c) => c.skillName === name && ['approved', 'merged'].includes(c.status))
    .sort((a, b) => approvedAt(b).localeCompare(approvedAt(a)));
  return newest?.approval?.withoutAgentTest === true;
}

// Upstream checks hit the GitHub API (60 requests/hour without a token), so a result is reused for
// a few minutes and dropped the moment that skill is updated.
const EXTERNAL_TTL_MS = 5 * 60 * 1000;
const externalChecks = new Map();

async function externalStatus(name, { fresh = false } = {}) {
  const hit = externalChecks.get(name);
  if (!fresh && hit && Date.now() - hit.at < EXTERNAL_TTL_MS) return hit.status;
  const status = { ...(await checkSkill(name)), checkedAt: new Date().toISOString() };
  // A failed check is not cached: the next page view should try again.
  if (!status.error) externalChecks.set(name, { at: Date.now(), status });
  return status;
}

/** Runs `ai:sync` so an updated skill reaches every registered repo; resolves with its exit code and tail. */
function runSync() {
  // The library's own projection step, when it has one (a library repo that carries an ai:* build
  // pipeline at scripts/ai/cli.mjs). A library without one has nothing to project, which is fine.
  const syncScript = join(REPO_ROOT, 'scripts', 'ai', 'cli.mjs');
  if (!existsSync(syncScript)) return Promise.resolve({ code: 0, tail: 'no sync step: this library has no scripts/ai/cli.mjs' });
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [syncScript, 'sync'], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const keep = (b) => { out = (out + b).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
    child.on('close', (code) => { clearTimeout(timer); resolveRun({ code, tail: out.trim().split('\n').slice(-12).join('\n') }); });
    child.on('error', (e) => { clearTimeout(timer); resolveRun({ code: -1, tail: e.message }); });
  });
}

export function frontmatterField(content, key) {
  const fm = (content.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [null, ''])[1];
  // The value is the rest of the key's line plus every following INDENTED line. The previous
  // version used a lazy match up to `$` under the `m` flag — where `$` is end of EVERY line — so a
  // block scalar (`description: |`) captured only the `|`, the marker-strip reduced it to "", and
  // every block-scalar skill rendered "No description" while Structure gate scored the same field as
  // 100+ chars. Caught by a screenshot, not a test — hence the test that now pins it.
  const m = fm.match(new RegExp(`^${key}:[ \\t]*([^\\n]*(?:\\n[ \\t]+[^\\n]*)*)`, 'm'));
  if (!m) return null;
  const block = /^[|>]/.test(m[1]);
  const value = m[1].replace(/^[|>][+-]?[ \t]*/, '');
  // Fold to one line: this field is shown as a subtitle, and YAML folded/literal blocks are a
  // formatting choice in the file, not content.
  const line = value.split('\n').map((l) => l.trim()).join(' ').trim();
  return (block ? line : unquote(line)) || null;
}

/** A YAML scalar without the quotes around it. Quotes inside a block or plain scalar are text and stay. */
function unquote(value) {
  const double = value.match(/^"((?:[^"\\]|\\.)*)"$/);
  if (double) return double[1].replace(/\\(["\\])/g, '$1');
  const single = value.match(/^'((?:[^']|'')*)'$/);
  return single ? single[1].replaceAll("''", "'") : value;
}

/**
 * Recursive file tree of a skill package. Directories sort first, then name.
 *
 * `lastChanged` is the whole package's git answer, resolved ONCE by the caller and looked up here.
 * Per-file it would be a `git log` per node on every page load; per-package it is one call, and the
 * tree is the only place that knows which nodes exist. A file the map has no entry for keeps
 * `lastChanged: null` — the client renders nothing rather than an invented author.
 */
function fileTree(absDir, base, lastChanged = {}) {
  const entries = readdirSync(absDir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));

  return entries.map((e) => {
    const abs = join(absDir, e.name);
    const rel = relative(base, abs);
    if (e.isDirectory()) return { type: 'dir', name: e.name, path: rel, children: fileTree(abs, base, lastChanged) };
    // Normalised to forward slashes: `relative()` yields the platform separator, and the git map is
    // keyed the way git reports paths, which is `/` everywhere.
    const key = rel.split(sep).join('/');
    return { type: 'file', name: e.name, path: rel, lastChanged: lastChanged[key] ?? null };
  }).sort(byTypeThenName);
}

const byTypeThenName = (a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);

/**
 * The tree the file route can serve: the package, plus the evals when they are kept outside it. Those
 * have no git history to show.
 */
function skillTree(dir, lastChanged) {
  const tree = fileTree(dir, dir, lastChanged);
  const evals = evalDirFor(dir);
  if (evals === dir) return tree;
  const kept = existsSync(evals) ? fileTree(evals, evals).filter((n) => isExcludedFromPackage(n.path)) : [];
  return [...tree.filter((n) => !isExcludedFromPackage(n.path)), ...kept].sort(byTypeThenName);
}

/**
 * Nearest neighbours by description overlap, for the whole corpus at once.
 *
 * Corpus-wide on purpose: overlap is pairwise, so computing it over a filtered set would report
 * "no neighbours" as a property of the skill rather than of the filter. Advisory and approximate —
 * it is a lead for an author ("sharpen your triggers against this one"), never a score. See
 * COLLISION_THRESHOLD in lib/library-eval.mjs for why the scale is not one.
 */
function nearestNeighbours() {
  try {
    return snapshotLibrary().health.nearest ?? {};
  } catch {
    // A corpus that cannot be read must not take the whole skills page down with it.
    return {};
  }
}

/**
 * Can this skill's tests actually tell a good answer from a bad one?
 *
 * Every test ships two committed fixtures: a `positive` derived from a real shipped artifact, which
 * MUST score pass, and a `negative` which MUST score fail. Running both through the same scorer that
 * grades live runs is what makes "does this convention exist?" answerable rather than asserted.
 * A check the positive fixture misses is a DEAD check — the test demands something no correct answer
 * satisfies, so no agent can be graded on it fairly.
 *
 * Returns null when the skill has no tests, so "nothing to calibrate" stays distinct from
 * "calibrated" and from "tests exist but do not discriminate".
 */
/**
 * The stored Tier-3 result, ASKED the staleness question rather than left agnostic about it.
 *
 * `readTier3Result` reports `specStale` and `calibrated` as null unless it is handed the current
 * ruler to compare against — null meaning "nobody asked", which is correct and is also what every
 * web route was getting, because only `ms:eval` ever passed the opts. So a result scored against an
 * `Expect` block or a task prompt that has since been rewritten rendered on the Skills page
 * indistinguishably from a fresh one, which is the exact confusion the stamps were added to remove.
 *
 * The lift experiment runs the first non-probe test, the same selection `run-skill-test.mjs` makes;
 * matching it here is what makes the comparison meaningful rather than a hash from some other file.
 */
function tier3For(name, dir) {
  let opts = {};
  const evals = evalDirFor(dir);
  try {
    const { specs } = discoverSkillTestsFor(evals);
    const liftSpec = specs.find((sp) => sp.kind !== 'probe');
    if (liftSpec) {
      const cal = calibrationStatus(specs, evals).results.find((c) => c.test === liftSpec.name);
      opts = { currentTestSha: specHash(liftSpec), currentlyCalibrated: cal ? cal.calibrated : null };
    }
  } catch { /* an unreadable test leaves the question unasked (null), never answered "fresh" */ }
  return readTier3Result(name, undefined, opts);
}

/**
 * The PROCESS eval: the skill's eval-contract.md, parsed and calibrated. Free and deterministic, so
 * it is computed on every read. `present: false` (no file) and a parse error are different states
 * from "present but uncalibrated", and each renders as itself.
 */
function contractSummary(dir) {
  const path = join(dir, 'eval-contract.md');
  if (!existsSync(path)) return { present: false };
  const text = readFileSync(path, 'utf8');
  const { contract, errors } = discoverContract(dir);
  if (!contract) return { present: true, errors };
  const cal = calibrateContract(contract);
  const byName = new Map(cal.cases.map((c) => [c.name, c]));
  return {
    present: true,
    scaffold: isScaffoldContract(text),
    type: contract.type,
    mutation: contract.mutation,
    hash: contractHash(contract),
    calibrated: cal.calibrated,
    trigger: contract.trigger,
    cases: contract.cases.map((c) => ({
      name: c.name,
      trigger: c.trigger,
      task: c.task,
      required: c.required,
      forbidden: c.forbidden,
      mustMention: c.must_mention,
      mustNotMention: c.must_not_mention,
      outputMust: c.output_must,
      outputMustNot: c.output_must_not,
      calibrated: byName.get(c.name)?.calibrated ?? false,
      reasons: byName.get(c.name)?.reasons ?? [],
      counterChecked: byName.get(c.name)?.negativeChecked ?? false,
    })),
  };
}

function calibrationSummary(name, dir) {
  const { specs, errors } = discoverSkillTestsFor(dir);
  if (!specs.length) return { tests: 0, errors, status: null };
  const status = calibrationStatus(specs, dir);
  return {
    tests: specs.length,
    errors,
    calibrated: status.calibrated,
    total: status.total,
    allCalibrated: status.allCalibrated,
    results: status.results.map((r) => ({
      test: r.test, kind: r.kind, calibrated: r.calibrated,
      reasons: r.reasons ?? [],
      // A check the POSITIVE fixture misses asserts something no correct answer satisfies.
      deadChecks: r.deadChecks ?? [],
      // How many checks actually separate the good fixture from the bad one. A test can be
      // "calibrated" overall while most of its checks fire identically in both — that is a weak
      // ruler, and the count is the only place it shows.
      discriminatingChecks: r.discriminatingChecks ?? null,
      caughtBy: r.caughtBy ?? [],
      totalChecks: r.totalChecks ?? null,
    })),
  };
}


/** One gate pass over the whole corpus, cached briefly. The list route always needed this; the
 *  corpus stats the copy renders ("N of M skills score full marks") need the same pass, and
 *  recomputing ~36 runGates per detail request would be a second full scan for one sentence.
 *  30s staleness is acceptable: these numbers move when a skill is edited, not per request. */
let gatesCache = { at: 0, byName: null };
const GATES_TTL_MS = 30_000;
async function allGates() {
  if (gatesCache.byName && Date.now() - gatesCache.at < GATES_TTL_MS) return gatesCache.byName;
  const byName = new Map();
  for (const { name: n, dir } of listSkills()) {
    try { byName.set(n, await runGates(dir, n)); } catch { /* unreadable => absent */ }
  }
  gatesCache = { at: Date.now(), byName };
  return byName;
}

/** The live corpus numbers the UI copy states. Served WITH the data so a sentence like
 *  "34 of 36 skills score full marks here" can never go stale in the source — it was hardcoded
 *  copy before, and one instance was already wrong ("33 of 35"). */
async function corpusStats() {
  const gates = await allGates();
  const library = listSkills();
  let structureFull = 0; let withTest = 0; let measured = 0;
  for (const { name: n, dir } of library) {
    const g = gates.get(n);
    if (g?.structureScore === 100) structureFull += 1;
    const testsGate = (g?.rows ?? []).find((r) => r.id === 'tests');
    if (testsGate?.pass === true) withTest += 1;
    const t3 = tier3For(n, dir);
    if (t3 && t3.liftMeasured !== false) measured += 1;
  }
  return { total: library.length, structureFull, withTest, measured };
}

/**
 * Lifecycle state, revision history and recent correction counts for every skill, computed once per
 * request. Every part is best-effort: a failure leaves that part null rather than failing the list.
 * Read-only: lifecycle only PROPOSES (see routes/proposals.mjs); nothing here changes a skill.
 */
export async function lifecycleSignals(names, candidates, { now = new Date(), config = null, sessions = null } = {}) {
  const cfg = config ?? getConfig();
  const policy = lifecyclePolicy(cfg);
  let all = sessions;
  if (!all) { try { all = await loadFinalizedSessions(); } catch { all = null; } }
  let records = new Map();
  try { records = new Map((await skillRecords(all)).map((r) => [r.name, r])); } catch { /* leave empty */ }
  const real = all ? partitionRealSessions(all).real : [];
  const windowDays = cfg?.clustering?.heal?.windowDays ?? 30;
  const cutoff = new Date(now).getTime() - windowDays * 86400000;
  const recent = real.filter((s) => new Date(s.finalizedAt).getTime() >= cutoff);
  const dirs = new Map(listSkills().map((s) => [s.name, s.dir]));
  const bodies = Object.fromEntries(names.map((n) => [n, dirs.has(n) ? readSkillMd(dirs.get(n)) : '']));

  const corrected = {}; // skill -> Set(sessionId)
  const noTurnData = {};
  for (const s of recent) {
    if (!Array.isArray(s.turns) || !s.turns.length) {
      for (const k of skillsUsedInSession(s)) noTurnData[k] = (noTurnData[k] ?? 0) + 1;
      continue;
    }
    let found = [];
    try { found = correctionsInSession(s, cfg, { skillNames: names }); } catch { found = []; }
    for (const c of found) (corrected[c.skill] ??= new Set()).add(s.sessionId);
  }

  const out = {};
  for (const name of names) {
    const rec = records.get(name) ?? { status: null, trigger_count: 0, last_triggered_at: null };
    const revisions = revisionsFor(name, candidates);
    const reuse = reuseAfter(revisions, real);
    const latest = revisions[revisions.length - 1] ?? null;
    const latestReuse = reuse[reuse.length - 1] ?? null;
    out[name] = {
      lifecycle: all ? lifecycle(rec, {
        now, policy,
        lastRevisedAt: latest?.mergedAt ?? null,
        referencedBy: findReferencedBy(name, bodies),
      }) : null,
      revisions: latest ? {
        generation: latest.generation, of: latest.of, mergedAt: latest.mergedAt,
        invocations: latestReuse?.invocations ?? 0, lastReuseAt: latestReuse?.lastReuseAt ?? null,
      } : null,
      corrections: all ? {
        sessions: corrected[name]?.size ?? 0,
        fired: recent.filter((s) => skillsUsedInSession(s).has(name)).length,
        windowDays,
        noTurnData: noTurnData[name] ?? 0,
        reportOnly: cfg?.corrections?.createCandidates !== true,
      } : null,
    };
  }
  return out;
}

export function registerSkillRoutes(router) {
  /** The library, with ownership and the advisory evaluation for each skill. */
  router.get('/api/skills', async (req, res) => {
    // One gate pass per skill, shared by every row below and by corpusStats(). Free — no agent,
    // no model — and the alternative is the list disagreeing with the page it links to.
    const gatesByName = await allGates();
    const nearest = nearestNeighbours();
    // Observed use over the real-session corpus — the same count the Usage tab lists. Null, not 0,
    // when the corpus cannot be read, so the list never shows "unused" for "not measured".
    const observed = await skillUsageSummary().catch(() => null);
    const registry = readRegistry();
    const candidates = listCandidates();
    const library = listSkills();
    const signals = await lifecycleSignals(library.map((s) => s.name), candidates).catch(() => ({}));
    const skills = library.map(({ name, dir, domain, clash }) => {
      const content = readSkillMd(dir);
      const relDir = skillRelDir(name);
      let tier3 = null;
      let score = null;
      try {
        tier3 = tier3For(name, dir);
        score = combinedScore(gatesByName.get(name), tier3);
      } catch { /* unreadable results or gates: no score */ }
      // `tests` feeds the rubric's `tested` criterion — without it the criterion scores 0 for every
      // skill, including ones that ship a calibrated test. See the note in gates.mjs.
      const evaluation = evaluateSkill(name, content, { tests: discoverSkillTestsFor(evalDirFor(dir)) });
      const ownership = skillOwnership(relDir, content);
      return {
        name,
        domain,
        clash,
        description: frontmatterField(content, 'description'),
        health: healthSignals(name, content, evaluation),
        // The LIVE combined score, same as the detail page and the dashboard. `health.structureScore`
        // beside it comes from the cached skill-scores.json snapshot and is structure ONLY — the
        // list showed that as the headline, so it disagreed with every other view.
        score,
        revision: ownership.commitCount,
        owner: ownership.owner,
        lastModifiedAt: ownership.lastModifiedAt,
        lastChangedAt: ownership.lastChangedAt,
        lastChangedSource: ownership.lastChangedSource,
        pendingChanges: ownership.pendingChanges,
        ownership,
        // Closest neighbour only in the list view; the detail page carries the full set.
        nearest: (nearest[name] ?? [])[0] ?? null,
        usage: observed ? (observed.bySkill[name] ?? { sessions: 0, lastUsedAt: null }) : null,
        external: Object.hasOwn(registry, name) ? { repo: registry[name].source.repo, commit: registry[name].commit } : null,
        source: skillSource(name, content, registry, candidates),
        notAgentTested: notAgentTested(name, candidates, tier3),
        contributors: ownership.contributors ?? [],
        // Derived and advisory; null when sessions cannot be read. Nothing here changes a skill.
        lifecycle: signals[name]?.lifecycle ?? null,
        revisionInfo: signals[name]?.revisions ?? null,
        corrections: signals[name]?.corrections ?? null,
        ...skillTags(content),
      };
    });
    sendJson(res, 200, { skills, hubSkills: hubSkills(library), observedSessions: observed?.observedSessions ?? null });
  });

  /**
   * Every skill's searchable metadata and nothing that costs a gate pass — for the pages whose rows
   * carry only a skill NAME (evaluation runs, review candidates, the dashboard) and want the same
   * search the skills list has.
   */
  router.get('/api/skills/meta', async (req, res) => {
    const registry = readRegistry();
    const candidates = listCandidates();
    const skills = listSkills().map(({ name, dir, domain, clash }) => {
      const content = readSkillMd(dir);
      const ownership = skillOwnership(skillRelDir(name), content);
      return {
        name,
        domain,
        clash,
        description: frontmatterField(content, 'description'),
        category: fmScalar(content, 'category') ?? (Object.hasOwn(registry, name) ? 'external' : null),
        owner: ownership.owner,
        contributors: ownership.contributors ?? [],
        source: skillSource(name, content, registry, candidates),
        notAgentTested: notAgentTested(name, candidates, readTier3Result(name)),
        ...skillTags(content),
      };
    });
    sendJson(res, 200, { skills });
  });

  /** The corpus numbers the UI states in prose — live, so the prose cannot rot. */
  router.get('/api/skills/stats', async (req, res) => {
    sendJson(res, 200, await corpusStats());
  });

  /**
   * Every re-runnable check for one skill, with the last time each was individually re-run.
   *
   * The detail route already computes all of this on every read; what this adds is ADDRESSABILITY.
   * Somebody editing a skill to fix one check needs to re-run that check and see whether it moved,
   * which a whole-page recompute cannot answer — it recomputes forty checks and shows no before.
   */
  /**
   * Does the contract accept a REAL run of this skill? Separate from the detail read because it
   * scans the whole session corpus; the Contract section asks for it only when it is opened.
   */
  router.get('/api/skills/:name/contract/reality', async (req, res, { params }) => {
    // Same allowlist the detail route uses: a name that is not a real skill never reaches a path.
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const evals = evalDirFor(skillDir(params.name));
    const r = contractReality(await loadFinalizedSessions(), evals, params.name);
    sendJson(res, 200, r);
  });

  router.get('/api/skills/:name/checks', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    sendJson(res, 200, listChecks(params.name));
  });

  /**
   * Re-run ONE check against what is on disk right now, and report it against its last run.
   *
   * Free by construction: every check reachable here is a deterministic file read. Tier 3 is not
   * among them and keeps its own confirm-and-queue path — a re-run button that quietly spent money
   * is the failure this system keeps writing down.
   */
  router.post('/api/skills/:name/checks/:checkId/run', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    try {
      sendJson(res, 200, runCheck(params.name, params.checkId));
    } catch (err) {
      throw new HttpError(err.message.startsWith('no such check') ? 404 : 500, err.message);
    }
  });

  /** Re-run every check in one group — "re-check this whole gate" after an edit. */
  router.post('/api/skills/:name/checks/group/:group/run', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    try {
      sendJson(res, 200, runGroup(params.name, params.group));
    } catch (err) {
      throw new HttpError(err.message.startsWith('no such check group') ? 404 : 500, err.message);
    }
  });

  /** Every observed use of this skill, mapped to its session and the user turn it happened under. */
  /** Draft a contract case from one real use of the skill (the Usage tab). Reads only. */
  router.get('/api/skills/:name/case-draft', async (req, res, { params, query }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const step = Number(query.step);
    if (!query.session || !Number.isInteger(step) || step < 0) throw new HttpError(400, 'session and step are required');
    const session = (await loadFinalizedSessions()).find((s) => s.sessionId === query.session);
    if (!session || !session.steps?.[step]) throw new HttpError(404, 'no such session step');
    const { draftCaseFromUse } = await import('../../lib/case-draft.mjs');
    sendJson(res, 200, draftCaseFromUse({ session, stepIndex: step, skill: params.name, as: query.as === 'bad' ? 'bad' : 'good' }));
  });

  /**
   * Check, and with `save: true` append, a case to the skill's eval-contract.md. Nothing is written
   * unless the whole contract still parses and every case calibrates — a half-finished draft cannot
   * weaken the ruler. A skill with no contract yet gets one from the starter template. eval-contract.md is the eval instrument, not shipped skill content.
   */
  router.post('/api/skills/:name/contract/case', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const body = await readJsonBody(req);
    if (typeof body?.block !== 'string' || !body.block.includes('## case:')) throw new HttpError(400, 'block must be a "## case:" section');
    const { appendCase } = await import('../../lib/case-draft.mjs');
    const r = await appendCase(params.name, body.block, { write: body.save === true });
    sendJson(res, r.ok ? 200 : 422, { ...r, saved: r.ok && body.save === true });
  });

  router.get('/api/skills/:name/usage-history', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const { skillUsageHistory } = await import('../../lib/skill-usage-history.mjs');
    sendJson(res, 200, await skillUsageHistory(params.name));
  });

  /** One skill: its package tree, frontmatter, ownership and full advisory evaluation. */
  // Where an externally-installed skill came from and whether upstream has moved. Not-external is a
  // 200 with `external: null` so the detail page can ask unconditionally.
  router.get('/api/skills/:name/external', async (req, res, { params, query }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    if (!Object.hasOwn(readRegistry(), params.name)) return sendJson(res, 200, { external: null });
    sendJson(res, 200, { external: await externalStatus(params.name, { fresh: query.fresh === '1' }) });
  });

  // Pulls the latest upstream version into the canonical skill, then distributes it with ai:sync.
  // The click is the human approval; local edits block the update unless the caller sends force.
  router.post('/api/skills/:name/external/update', async (req, res, { params }) => {
    if (!Object.hasOwn(readRegistry(), params.name)) throw new HttpError(404, `${params.name} is not an external skill`);
    const body = await readJsonBody(req).catch(() => ({}));
    let result;
    try {
      result = await updateSkill(params.name, { force: body?.force === true });
    } catch (err) {
      if (err instanceof ExternalSkillError) throw new HttpError(err.code === 'modified' ? 409 : 400, err.message);
      throw err;
    }
    externalChecks.delete(params.name);
    const sync = result.updated ? await runSync() : null;
    sendJson(res, 200, { ...result, sync, external: await externalStatus(params.name, { fresh: true }) });
  });

  router.get('/api/skills/:name', async (req, res, { params }) => {
    const skill = listSkills().find((s) => s.name === params.name);
    if (!skill) throw new HttpError(404, `no such skill: ${params.name}`);
    const { dir, domain, clash } = skill;
    const evals = evalDirFor(dir);
    const content = readSkillMd(dir);
    const relDir = skillRelDir(params.name);
    const evaluation = evaluateSkill(params.name, content, { tests: discoverSkillTestsFor(evals) });
    const candidates = listCandidates();
    const tier3 = tier3For(params.name, dir);
    sendJson(res, 200, {
      name: params.name,
      domain,
      clash,
      description: frontmatterField(content, 'description'),
      category: fmScalar(content, 'category') ?? (Object.hasOwn(readRegistry(), params.name) ? 'external' : null),
      lastReviewed: fmScalar(content, 'lastReviewed'),
      source: skillSource(params.name, content, readRegistry(), candidates),
      notAgentTested: notAgentTested(params.name, candidates, tier3),
      ...skillTags(content),
      tree: skillTree(dir, fileLastChanged(relDir)),
      // An imported skill has no git history of its own here, so its owner is the upstream repo's.
      ownership: (() => {
        const o = skillOwnership(relDir, content);
        const ext = readRegistry()[params.name];
        return ext && !o.owner ? { ...o, owner: ext.source.repo.split('/')[0], ownerSource: 'github' } : o;
      })(),
      // Same injection as structure.checks below: each rubric criterion carries its own how/fix.
      evaluation: {
        ...evaluation,
        rubric: {
          ...evaluation.rubric,
          criteria: (evaluation.rubric?.criteria ?? []).map((c) => {
            const t = checkTerm(c.id);
            return { ...c, how: t?.how ?? null, fix: t?.fix ?? null };
          }),
        },
      },
      // Live corpus numbers for the prose ("N of M skills score full marks here") — hardcoded
      // copies of these went stale and read as measurements.
      corpus: await corpusStats(),
      // Computed LIVE (same pass the combined score uses), with per-check ids so the client can
      // explain what each check actually did. The cached skill-scores.json snapshot only carries
      // rendered breakdown strings — labels with no identity — and it lags edits by days.
      structure: (() => {
        try {
          const live = scoreSkill(params.name, content, { skillDir: dir });
          // Wording travels WITH each check (lib/remediation.mjs is the single source), so the
          // client renders row data and holds no copy of its own to drift.
          const checks = (live.checks || []).map((c) => {
            const t = checkTerm(c.id);
            return { ...c, how: t?.how ?? null, fix: t?.fix ?? null };
          });
          return { score: live.score, breakdown: live.breakdown || [], notes: live.notes || [], checks, scoredAt: null, live: true };
        } catch { return structureFor(params.name); }
      })(),
      // What this skill actually touches — files it modifies (from its tests, authoritative), the
      // paths it names, and the scripts it runs (from its own body, via the shell-aware extractor).
      // See lib/skill-touch.mjs. Concrete tool/file evidence, not keyword guessing.
      touch: (() => {
        const { specs } = discoverSkillTestsFor(evals);
        return skillTouch({ content, specs });  // repoRoots resolved live inside skillTouch
      })(),
      history: skillHistory(relDir),
      // The behavioral A/B — null until one has been run for this skill. Reported, never faked.
      tier3,
      // Lift measured with the contract as the ruler (bench/run-contract-lift.mjs). Null until one has run.
      contractLift: (() => { try { return readContractResult(params.name, { skillSha: skillContentHash(dir) }); } catch { return null; } })(),
      // Whether this skill's TESTS can tell a known-good answer from a known-bad one. Free and
      // deterministic (no agent, no model, no worktree), so it is computed on every read rather
      // than being something you have to remember to run. null = the skill has no tests at all,
      // which is a different state from "has tests that are uncalibrated" — collapsing the two
      // would let an unmeasured skill read as a checked one.
      calibration: calibrationSummary(params.name, evals),
      // The process eval (eval-contract.md). The effectiveness validation is `calibration` above.
      contract: contractSummary(evals),
      // ONE number across every gate, weighted toward evidence. Advisory for an installed skill —
      // reported honestly, never used to retro-fail what already ships.
      score: combinedScore(await runGates(dir, params.name), tier3),
      // Who this skill sits closest to in description space. Advisory, approximate, not a score.
      nearest: nearestNeighbours()[params.name] ?? [],
      // OBSERVED usage: Skill tool calls and `openskills read` commands in captured sessions —
      // never a self-reported field. The denominator ships with the number, because "used in 0
      // sessions" from a corpus of 6 is an absence of observation, not proof of disuse.
      usage: await (async () => {
        try {
          const sessions = await loadFinalizedSessions();
          const cutoff30 = Date.now() - 30 * 864e5;
          let usedIn = 0; let usedIn30d = 0; let lastUsedAt = null;
          for (const sn of sessions) {
            if (!skillsUsedInSession(sn).has(params.name)) continue;
            usedIn += 1;
            const t = sn.finalizedAt || sn.endedAt || null;
            if (t && new Date(t).getTime() >= cutoff30) usedIn30d += 1;
            if (t && (!lastUsedAt || t > lastUsedAt)) lastUsedAt = t;
          }
          return { observedSessions: sessions.length, usedIn, usedIn30d, lastUsedAt };
        } catch { return null; }
      })(),
      // Summary of every eval session ever logged for this skill. Plumbing runs (--skip-agent)
      // are counted but reported separately — a run that never invoked an agent is not a test.
      evalHistory: (() => {
        try {
          const sessions = readEvalSessions({ skill: params.name, limit: 1000 });
          const kinds = { lift: 0, regression: 0 };
          for (const sn of sessions) { if (sn.measuredTrials > 0 && kinds[sn.kind] != null) kinds[sn.kind] += 1; }
          return {
            sessions: sessions.length,
            measuredSessions: sessions.filter((sn) => sn.measuredTrials > 0).length,
            trials: sessions.reduce((a, sn) => a + sn.completedTrials, 0),
            measuredTrials: sessions.reduce((a, sn) => a + sn.measuredTrials, 0),
            costUsd: sessions.reduce((a, sn) => a + (sn.costUsd || 0), 0),
            kinds,
            lastAt: sessions[0]?.startedAt ?? null,
            lastStatus: sessions[0]?.status ?? null,
            lastKind: sessions[0]?.kind ?? null,
          };
        } catch { return null; }
      })(),
    });
  });

  /** One file from a skill package. */
  /**
   * Draft a test package for a live skill with an agent. Generates a PROPOSAL — nothing is
   * written until the reviewer applies it. 409 when a usable test already exists, because the
   * whole point of the flow is the 32-of-36 gap, not piling drafts onto measured skills.
   */
  router.post('/api/skills/:name/draft-test', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const body = await readJsonBody(req).catch(() => ({}));
    const { draftTestProposal } = await import('../../lib/test-draft.mjs');
    try {
      const proposal = await draftTestProposal(params.name, {
        force: Boolean(body?.force),
        // One automated revision round, capped in the lib. The client sends back the failed
        // proposal + its calibration so the server stays stateless (same posture as skill-chat).
        reviseFrom: body?.reviseFrom ? {
          files: body.reviseFrom.files,
          calibration: body.reviseFrom.calibration,
          revisions: Number(body.reviseFrom.revisions ?? 0),
        } : null,
      });
      sendJson(res, 200, proposal);
    } catch (err) {
      if (err.code === 'HAS_TEST') throw new HttpError(409, err.message);
      throw new HttpError(400, err.message);
    }
  });

  /**
   * Apply a reviewed proposal and calibrate it in the same response. Writes ONLY under the skill's
   * `tests/` (in a domain library, in the private support folder) — tests are the eval instrument, not shipped skill content
   * (generate-skills excludes tests/ from the installed package), so the live-viewer-is-read-only
   * invariant over the skill's CONTENT stands untouched; the lib refuses every non-tests/ path.
   */
  router.post('/api/skills/:name/apply-test', async (req, res, { params }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    const body = await readJsonBody(req);
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!files.length) throw new HttpError(400, 'files[] is required');
    const { applyTestProposal, InvalidTestPathError } = await import('../../lib/test-draft.mjs');
    try {
      sendJson(res, 200, applyTestProposal(params.name, files));
    } catch (err) {
      if (err instanceof InvalidTestPathError) throw new HttpError(400, err.message);
      throw new HttpError(400, err.message);
    }
  });

  router.get('/api/skills/:name/file', async (req, res, { params, query }) => {
    if (!listSkillNames().includes(params.name)) throw new HttpError(404, `no such skill: ${params.name}`);
    if (!query.path) throw new HttpError(400, 'missing required query param: path');

    // Containment is enforced here, not by join(): join normalises, so `../../../etc/passwd`
    // would resolve cleanly out of the skill directory and be served.
    const abs = resolveWithin(packageFileBase(params.name, query.path), query.path);
    if (!abs) throw new HttpError(400, `path escapes the skill package: ${query.path}`);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new HttpError(404, `file not found: ${query.path}`);

    const { size } = statSync(abs);
    if (size > MAX_FILE_BYTES) {
      throw new HttpError(413, `file is ${size} bytes; too large to display (limit ${MAX_FILE_BYTES})`);
    }
    sendJson(res, 200, { path: query.path, bytes: size, content: readFileSync(abs, 'utf8') });
  });
}
