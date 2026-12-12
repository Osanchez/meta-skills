/**
 * cluster-intent.mjs — cluster sessions on INTENT AND STRUCTURE rather than on which tools they
 * happened to call. Runs alongside the shape-key detector in lib/cluster.mjs; it does not replace
 * it, because a detector that has not been calibrated must not be the one making decisions.
 *
 * Two stages, deliberately:
 *
 *   A. A cheap bucket — task type × repo × where it wrote × what it ran to prove itself. This alone
 *      separates "fix a Python test" from "build an iOS target" from "implement a Jira ticket",
 *      with no similarity maths at all.
 *   B. Procedural similarity WITHIN a bucket, over the compressed subgoal structure.
 *
 * Stage B compares a PROFILE, not the literal subgoal path, and that is a finding rather than a
 * design preference: measured on this corpus, real sessions collapse to 25–556 intent runs whose
 * path alternates explore→patch→verify for hundreds of cycles. A day of work contains many
 * procedures, so two sessions doing the same job never share a literal path. What they do share is
 * the DISTRIBUTION of transitions, the directories they wrote to, and the command they ran to prove
 * themselves — the verification sink.
 *
 * What this deliberately cannot do: find the reusable procedure INSIDE one long session. That needs
 * motif extraction within a session, and is not attempted here rather than being approximated and
 * reported as if it worked.
 *
 * Everything is deterministic. No model is asked to find meaning in a sequence of `git status`.
 */

import { sessionEnvelope, eligibility, SUBGOALS, INTENTS } from './intents.mjs';
import { commandVerbs } from './cluster-evidence.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { agglomerateCompleteLinkage, groupLinks, blockPairs } from './linkage.mjs';
import { finalConclusiveRun } from './outcome.mjs';
import { classifySession } from '../classification/classify.mjs';
import { ticketKeyRe, TICKET_KEY_SOURCE, PLACEHOLDER_TICKET_RE } from './ticket-key.mjs';

/** Support: the number of sessions a pattern must appear in before it is a pattern at all. */
export const MIN_SUPPORT = 3;
/**
 * Above this, two sessions are the same kind of procedure.
 *
 * Chosen from a separation measurement, not picked: on labelled pairs from the live corpus the
 * lowest genuine same-procedure pair scores 0.328 and the highest unrelated pair 0.203, and the
 * resulting clustering is IDENTICAL anywhere in [0.25, 0.30] — a stable band rather than a
 * knife-edge, which is the part that makes it defensible. Above 0.33 a real recurrence (two PR
 * reviews) stops linking; at 0.20 an unrelated session joins.
 *
 * What this is NOT: independent evidence. See `calibrationNote` on the detector's result.
 */
export const SIMILARITY_THRESHOLD = 0.27;
/** The band the same clustering holds across — reported so a reader can see it is not knife-edge. */
export const STABLE_BAND = [0.25, 0.30];

/** Home-relative display path: a cluster row must never print a developer's home directory. */
function shortPath(path) {
  return String(path).replace(/^\/(?:home|Users)\/[^/]+\//, '').replace(/^\/+/, '');
}

/**
 * Every write directory reduced to its three-segment bucket.
 *
 * Similarity compared exact directories, so `web-app/tests/report-export-file-name` and
 * `web-app/tests/api` scored zero against each other — two runs of the same procedure on different
 * features. The bucket is the unit that generalizes; the leaf is the parameter. Kept as a SET
 * beside the single dominant bucket, because a window that touched three areas is not described by
 * whichever one it touched most.
 */
function writeBuckets(writeDirs) {
  return [...new Set(writeDirs.map((d) => shortPath(d).split('/').slice(0, 3).join('/')).filter(Boolean))].sort();
}

/** The write-set bucket: the directory a session's changes concentrated in, three segments deep. */
function writeBucket(writeDirs) {
  if (!writeDirs.length) return 'no-writes';
  const counts = new Map();
  for (const d of writeDirs) {
    const key = shortPath(d).split('/').slice(0, 3).join('/');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

/**
 * The verification sink: WHAT the session ran to prove itself. `pytest` and `npm test` are
 * different jobs even in the same repo, and a session with no sink proved nothing.
 *
 * Normalized to the command FAMILY, never the individual file. Left raw, a session that ran
 * `node canary.test.mjs` and one that ran `node scheduler.test.mjs` looked like different jobs —
 * every session became its own bucket, which is the same fragmentation the tool-set key suffered
 * from, arrived at by a different route. The file is the parameter; the runner is the procedure.
 */
function verificationSink(verifications) {
  const out = new Set();
  for (const raw of verifications) {
    // Strip a container wrapper before normalizing. `podman exec app-tools pytest` truncated
    // to its first three words is "podman exec app-tools" — the CONTAINER, not the runner —
    // so two sessions running the same suite in different containers looked like different jobs.
    // Same failure as keying on the test FILE, reached from the other direction: the container is
    // the parameter, the runner is the procedure.
    const v = String(raw).trim().replace(/^(?:docker|podman)\s+(?:exec|run)\s+/i, '');
    const scriptRunner = v.match(/^(node|python3?|bash|sh|go|cargo)\s+\S+$/);
    if (scriptRunner) { out.add(`${scriptRunner[1]} <script>`); continue; }
    // Same rule for a test runner pointed at a file or directory: `pytest tests/foo.py` and
    // `pytest tests/bar.py` are one procedure with a parameter, not two jobs.
    const testRunner = v.match(/^((?:npx\s+)?(?:pytest|unittest|jest|vitest|mocha|tox|eslint|ruff|flake8|mypy))\s+\S+$/);
    if (testRunner) { out.add(`${testRunner[1]} <target>`); continue; }
    out.add(v.split(' ').slice(0, 3).join(' '));
  }
  return [...out].sort();
}

/**
 * The integration surface: which external systems the work actually talked to — a PR, a ticket, a
 * container, an HTTP API.
 *
 * Added because the calibration below FAILED without it. Two sessions that were both "review a PR
 * and answer its comments" scored 0.179, against 0.173 for an unrelated pair — indistinguishable —
 * because they wrote to different directories and ran different checks. What they shared was
 * `python github_tool.py` and `python jira_tool.py`, and nothing in the profile looked at that.
 *
 * Being added AFTER seeing that failure is exactly why the recalibrated number is not independent
 * evidence, and `calibrationNote` says so. With eleven eligible sessions there is no held-out set
 * to prove it on.
 */
/**
 * Which external system ONE target string reached, or null.
 *
 * Extracted from `integrationSurface` so that a caller working at a different grain — the unserved-
 * work detector reads whole sessions, not typed intent runs — can ask the same question of a raw
 * command without restating this table. A second copy of it is how the two would come to disagree
 * about what `github` means, which is the failure `writeBuckets` and the `TEST_RUNNERS` list were
 * both consolidated to prevent.
 */
export function surfaceOf(target) {
  const v = String(target).toLowerCase();
  // `gh` must be in PROGRAM position. Unanchored, `gh pr` matched inside "throuGH PRogressive
  // disclosure" — ordinary prose in a captured command body — and reported an external GitHub
  // surface for a session that never touched GitHub. The `*_tool.py` names are specific enough to
  // stay substring matches.
  if (/github_tool/.test(v) || /(?:^|\s)gh\s+(?:pr|issue)\b/.test(v)) return 'github';
  if (/jira_tool/.test(v)) return 'jira';
  if (/confluence_tool/.test(v)) return 'confluence';
  if (/^(podman|docker) exec/.test(v)) return 'container';
  if (/^curl|^wget/.test(v)) return 'http';
  if (/^psql|^mysql|^sqlite3/.test(v)) return 'database';
  return null;
}

function integrationSurface(runs) {
  const out = new Set();
  for (const r of runs) {
    if (r.intent !== INTENTS.DELIVER && r.intent !== INTENTS.HTTP && r.intent !== INTENTS.RUN) continue;
    for (const t of r.targets) {
      const s = surfaceOf(t);
      if (s) out.add(s);
    }
  }
  return [...out].sort();
}

function jaccard(a, b) {
  const A = new Set(a); const B = new Set(b);
  if (!A.size && !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** Subgoal-transition profile: how often the session moved from one subgoal to the next. The
 *  literal path is unusable at these lengths; its transition distribution is not. */
function transitionProfile(subgoalPath) {
  const counts = new Map();
  for (let i = 0; i + 1 < subgoalPath.length; i++) {
    const key = `${subgoalPath[i]}>${subgoalPath[i + 1]}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  const profile = {};
  for (const [k, v] of counts) profile[k] = v / total;
  return profile;
}

function cosine(p, q) {
  const keys = new Set([...Object.keys(p), ...Object.keys(q)]);
  let dot = 0; let np = 0; let nq = 0;
  for (const k of keys) {
    const a = p[k] || 0; const b = q[k] || 0;
    dot += a * b; np += a * a; nq += b * b;
  }
  return np && nq ? dot / Math.sqrt(np * nq) : 0;
}

const STOP = new Set(('the a an and or of to in for on with is are be was were i we you it this that at as by from can could '
  + 'would should lets let do does did have has had what how why need want please my our your me us so just also then than '
  + 'there here now new all any some more most other into out up down over under again very really thing things get got make '
  + 'use used using work working help continue continues continued').split(' '));

/**
 * Replace the identifiers that make two runs of the SAME procedure look like different jobs.
 *
 * Measured: `lets review PROJ-10001` fragmented into ten-plus support-1 motif clusters, because the
 * ticket key is the most distinctive token in the prompt and no two reviews share one. The ticket
 * and the PR number are the PARAMETERS of "review a ticket"; the procedure is what is left when
 * they are removed. Same argument the verification sink already makes for the test FILE and the
 * container NAME, applied to the thing a human types.
 *
 * Normalized to word-shaped tokens (`ticket-ref`, `pr-ref`) rather than `$TICKET`, because the
 * tokenizer below strips everything outside `[a-z0-9\s/_.-]` and a `$` would not survive it.
 */
export function normalizeIdentifiers(text) {
  return String(text || '')
    .replace(/https?:\/\/\S*?\/pull\/\d+\S*/gi, ' pr-ref ')
    .replace(/\bpull\/\d+\b/gi, ' pr-ref ')
    .replace(/\b(?:pr|pull request)\s*#?\s*\d+\b/gi, ' pr-ref ')
    .replace(ticketKeyRe('g'), ' ticket-ref ')
    .replace(/#\d{2,}\b/g, ' pr-ref ')
    .replace(/https?:\/\/\S+/g, ' url-ref ');
}

function promptTerms(session) {
  return new Set(normalizeIdentifiers(session.prompt).toLowerCase().replace(/[^a-z0-9\s/_.-]/g, ' ').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w)));
}

/**
 * Session → the facets both stages read. `eligible` is the brief's deterministic gate, applied
 * BEFORE anything else: a session with fewer than three intent fragments, or that only looked at
 * state, or that neither changed nor proved anything, has no procedure in it to cluster.
 */
export function profileSession(session) {
  const env = sessionEnvelope(session, { commandVerbs });
  const gate = eligibility(env);
  const c = classifySession(session);
  const sink = verificationSink(env.verifications);
  return {
    sessionId: session.sessionId,
    repoName: session.repoName || 'unknown-repo',
    taskType: c.workType?.type || 'unknown',
    areas: (c.featureAreas || []).map((f) => (f.subArea ? `${f.area}/${f.subArea}` : f.area)),
    writeBucket: writeBucket(env.writeDirs),
    writeDirs: env.writeDirs.map(shortPath),
    writeBuckets: writeBuckets(env.writeDirs),
    verificationSink: sink,
    integrationSurface: integrationSurface(env.runs),
    transitions: transitionProfile(env.subgoalPath),
    subgoalPath: env.subgoalPath,
    subgoalCounts: env.subgoalPath.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {}),
    terms: promptTerms(session),
    intentRuns: env.runs.length,
    changed: env.changed,
    verified: env.verified,
    delivered: env.delivered,
    handedOff: env.handedOff,
    recovered: env.recovered,
    errors: env.errors,
    longestRun: env.longestRun,
    outcome: session.outcome,
    // Last conclusive test verdict over the whole session; null = no conclusive run.
    finalRun: finalConclusiveRun(session.steps),
    eligible: gate.eligible,
    ineligibleReasons: gate.reasons,
  };
}

/**
 * Stage A — cheap BLOCKING keys. Every key a session belongs to; two sessions are compared if they
 * share any one of them.
 *
 * Blocking, not bucketing, and the difference is the whole point. A bucket keyed on the exact tuple
 * (repo × task type × write dir × sink) put all eleven live sessions in eleven buckets, so stage B
 * never ran — including on a pair scoring 0.68 that differed only in which label the work-type
 * classifier had guessed. Blocking may never PREVENT a link stage B would make; it exists to keep
 * the comparison count down on a large corpus, not to decide anything.
 */
export function blockingKeys(p) {
  const keys = [`repo:${p.repoName}`];
  for (const surface of p.integrationSurface) keys.push(`surface:${surface}`);
  if (p.writeBucket !== 'no-writes') keys.push(`write:${p.writeBucket}`);
  for (const sink of p.verificationSink) keys.push(`sink:${sink}`);
  return keys;
}

/** A human-readable label for a formed cluster — what its members have in common. */
export function bucketKey(p) {
  return [p.repoName, p.taskType, p.writeBucket, p.verificationSink.join('+') || 'no-verify'].join(' :: ');
}

/**
 * Stage B — procedural similarity, only ever computed inside a stage-A bucket. The weights it reads
 * are stated below rather than buried, and are adjustable from config without touching this file.
 */
/**
 * Facet weights — STATED, never fitted.
 *
 * Every number below was declared before a single human label existed, so that
 * `bench/calibrate-motifs.mjs` measures THESE WEIGHTS rather than measuring how well they were
 * fitted to the set they are scored against. That is the mistake the session-level threshold made
 * and records in `calibrationNote`, and it matters more than usual here, because the metric these
 * weights feed is already known to be weak: at the frozen 0.27, `motifSimilarity` scores **31.6%
 * precision on 26 held-out labelled pairs** and is at CHANCE in the band immediately around the
 * threshold (the band table lives in procedure-signature.mjs). A reweighting is a hypothesis about
 * why that is, not a fix for it, and it is worth exactly what a hold-out says it is worth.
 *
 * The ordering, and the argument for each position:
 *
 *  - `filesWritten` (0.24) — what a window WROTE is the strongest evidence of what it did. It is
 *    also newly VISIBLE: the old `write` facet read `writeDirs`, which comes from
 *    `tool_input.file_path` alone, while command strings name **3.7–8.4x more file references than
 *    tool inputs do** (window-files.mjs measures that multiple three ways and refuses to quote a
 *    single one of them). So this facet is not the old one renamed — it sees a set the old one
 *    could not.
 *  - `area` (0.18) — WHICH subsystem, from the window's own primary areas. Two windows that both
 *    grepped, edited and ran `pytest` in web-app agree on every shape facet whether one was DNS
 *    work and the other RBAC. This is the only axis that separates them.
 *  - `summary` (0.15) — the LLM one-liner: the most semantic signal available, and the only one
 *    written in the language a person would use. Held below the write surface deliberately, because
 *    it is DERIVED from the same steps the other facets read — correlated evidence, not independent
 *    evidence — and two summaries can agree because two windows were DESCRIBED alike rather than
 *    because they did the same thing.
 *  - `sink` (0.11) — the runner that proved the work. Discriminating but coarse: most of this
 *    corpus proves itself with one of about three runners.
 *  - `filesRead` (0.09) — reading a file is weaker evidence than editing it. An agent reads
 *    whatever is nearby; it edits what the task is about. Kept well BELOW `filesWritten` rather
 *    than beside it, which is the whole reason the two are separate facets instead of one
 *    "files touched" set.
 *  - `words` (0.08) and `shape` (0.07) — prompt terms and the subgoal-transition profile. Both are
 *    structure without subject, and both survive only as tie-breaks.
 *  - `surface` (0.05) — github / jira / container. It rescued exactly one labelled pair (see
 *    `integrationSurface`), and that anecdote is the whole of its evidence.
 *  - `repos` (0.03) — near-zero ON PURPOSE. web-app and dev-tools dominate the corpus, so two
 *    windows agreeing on the repo have said almost nothing. It stays above zero only because the
 *    changed-repo view is not the cwd anchor — they **disagree on 63 of 119 windows** — so
 *    DISagreement on this facet is real information even where agreement is not.
 *
 * Sums to 1.00. `similarity` renormalises over whatever is present, so the sum is not load-bearing
 * for correctness; it is load-bearing for READING the table, and a test asserts it so a future edit
 * cannot quietly rebalance the ordering by forgetting to.
 */
/**
 * The share of the weight table a pair must actually evidence before it is scored at full strength.
 *
 * See `similarityDetail` for the measurement that set it. Exported so a sweep can vary it without
 * editing this file, and so a reader can find the number rather than the effect.
 */
export const COVERAGE_FLOOR = 0.64;

export const FACET_WEIGHTS = {
  filesWritten: 0.24,
  area: 0.18,
  summary: 0.15,
  sink: 0.11,
  filesRead: 0.09,
  words: 0.08,
  shape: 0.07,
  surface: 0.05,
  repos: 0.03,
};

/**
 * The weights as CONFIGURED — per key, falling back to the stated default for anything absent.
 *
 * Same shape as `preAuthorPolicy` in pre-author-gates.mjs, and for the same reasons: a partial
 * config object must work (override one weight, inherit eight), and an unknown key must be ignored
 * rather than silently becoming a facet nothing computes. Tuning the metric is then a config edit
 * — `clustering.similarity.weights` in config.default.json, or the UI-editable override that
 * deep-merges over it — and never a code edit.
 *
 * Deliberately NOT called from `similarity`. That runs in a tight pairwise loop (thousands of calls
 * per clustering pass), so a config read per call would be pathological: the CALLER resolves the
 * weights once and passes them down.
 */
export function coverageFloor(config) {
  const f = config?.clustering?.similarity?.coverageFloor;
  return typeof f === 'number' && f >= 0 && f <= 1 ? f : COVERAGE_FLOOR;
}

export function facetWeights(config) {
  const w = config?.clustering?.similarity?.weights || {};
  return {
    filesWritten: w.filesWritten ?? FACET_WEIGHTS.filesWritten,
    area: w.area ?? FACET_WEIGHTS.area,
    summary: w.summary ?? FACET_WEIGHTS.summary,
    sink: w.sink ?? FACET_WEIGHTS.sink,
    filesRead: w.filesRead ?? FACET_WEIGHTS.filesRead,
    words: w.words ?? FACET_WEIGHTS.words,
    shape: w.shape ?? FACET_WEIGHTS.shape,
    surface: w.surface ?? FACET_WEIGHTS.surface,
    repos: w.repos ?? FACET_WEIGHTS.repos,
  };
}

/**
 * Inverse document frequency over feature areas, built from the corpus being clustered.
 *
 * WHY `area` NEEDED THIS. Plain Jaccard treats every shared area as equally informative. Measured
 * on the live corpus, it is not close: `devtools-tooling` sits on **48 of 125** area-bearing windows
 * (38%) and accounts for **55% of every cross-session area agreement**. Two windows agreeing on it
 * have established that both were work on this repo's own tooling — true of most of the corpus and
 * silent about the procedure.
 *
 * That is not a misclassification. Checked: all 48 either wrote into devtools (29) or wrote nothing
 * (19), and NONE wrote elsewhere, so the launch directory is not leaking into the classifier. The
 * corpus really is mostly this repo working on itself — only 23 of 152 windows wrote into a product
 * repo at all. The label is accurate and uninformative at the same time, which is exactly what an
 * IDF weight is for.
 *
 * Consequence, measured against the 55 labelled pairs: `area` scored **AUC 0.354** — worse than
 * chance, because harness self-work pairs are disproportionately NOT the same procedure, so
 * agreeing on `devtools-tooling` predicted the opposite of what the facet was being added for. A
 * facet applied with the wrong sign is worse than an absent one.
 *
 * Same instrument blob-guard already uses (`dfIndex`), and deliberately NOT the same rule: a hard
 * stoplist at 10% would delete `reporting`, `secrets`, `networking` and `database/schema` too, which
 * are 16–17% each and genuinely discriminating. IDF damps rather than deletes — `devtools-tooling`
 * keeps about a fifth of a rare area's weight instead of none.
 *
 * An area the index has never seen weighs 1 (maximally informative). That is the safe direction: a
 * new area is by definition rare, and treating it as boilerplate would hide the first window of a
 * genuinely new kind of work.
 */
export function areaIdfIndex(windows = []) {
  const df = new Map();
  let n = 0;
  for (const w of windows) {
    const areas = w?.primaryAreas || [];
    if (!areas.length) continue;
    n += 1;
    for (const a of new Set(areas)) df.set(a, (df.get(a) || 0) + 1);
  }
  if (!n) return null;
  // Normalised by the rarest possible area (df = 1) so weights land in (0, 1] and the facet keeps
  // the same range as every other one — a facet that could exceed 1 would quietly outrank its weight.
  const ceiling = Math.log(n) || 1;
  const idf = new Map();
  for (const [a, d] of df) idf.set(a, Math.log(n / d) / ceiling);
  return { n, df, idf, weightOf: (a) => (idf.has(a) ? idf.get(a) : 1) };
}

/**
 * IDF-weighted overlap over feature areas. Falls back to plain Jaccard with NO index, which is what
 * a direct `similarity()` call in a test gets; the clustering entry points always build one.
 */
function areaOverlap(A, B, index) {
  if (!index) return jaccard(A, B);
  const sa = new Set(A); const sb = new Set(B);
  let shared = 0; let union = 0;
  for (const area of new Set([...sa, ...sb])) {
    const w = index.weightOf(area);
    union += w;
    if (sa.has(area) && sb.has(area)) shared += w;
  }
  return union ? shared / union : null;
}

/** Sets and arrays both, because motifs carry Sets for token bags and arrays for path lists. */
const facetSize = (x) => x?.size ?? x?.length ?? 0;
/** A facet is PRESENT only when both sides have something to say. */
const both = (x, y) => facetSize(x) > 0 && facetSize(y) > 0;

/**
 * The write facet: what the window WROTE, scored at every grain both sides can express.
 *
 * Two grains, averaged, and the averaging is the load-bearing part:
 *
 *  - FILES (`writeFiles`) — the precise answer, and the newly visible one. `writeDirs` is derived
 *    from `tool_input.file_path` alone, while command strings name 3.7–8.4x more file references
 *    than tool inputs do (window-files.mjs measures that multiple three ways and refuses to quote
 *    one of them).
 *  - BUCKETS (`writeBuckets`, three segments) — the generalising answer. The leaf is the PARAMETER
 *    and the bucket is the procedure: two runs of one job write `worker-version-match/x` and `api/x`,
 *    which agree on nothing at leaf grain.
 *
 * Scoring files ALONE would have reintroduced the exact fragmentation `writeBuckets` was added to
 * fix, one level finer — `a_test.py` against `b_test.py` is zero overlap between two runs of the
 * same procedure — and cluster-motif's bucket regression test is what caught it. Scoring buckets
 * alone throws away the file evidence. The mean says what is actually meant: agreeing on the exact
 * files is stronger than agreeing on the area, and agreeing on the area is stronger than nothing.
 *
 * Grains are never compared ACROSS sides. A file set scored against a directory set is near-zero by
 * construction, so a pair caught mid-migration — one side profiled with file capture, one without —
 * would read as "wrote nothing in common" on the heaviest facet in the table. Each grain
 * contributes only when BOTH sides have it.
 *
 * All grains empty is absent, not zero: a window that changed nothing has not disagreed with
 * another window that changed nothing. Same argument `changedRepos` makes for the empty repo set.
 */
function writeOverlap(a, b) {
  const grains = [];
  if (both(a.writeFiles, b.writeFiles)) grains.push(jaccard(a.writeFiles, b.writeFiles));
  // Buckets, not leaf directories — see writeBuckets. Falls back to the raw dirs for any caller
  // that has not been taught to compute them.
  const aDirs = a.writeBuckets ?? a.writeDirs;
  const bDirs = b.writeBuckets ?? b.writeDirs;
  if (both(aDirs, bDirs)) grains.push(jaccard(aDirs, bDirs));
  if (!grains.length) return null;
  return grains.reduce((sum, v) => sum + v, 0) / grains.length;
}

/**
 * A facet that is ABSENT on either side is dropped and the rest renormalise.
 *
 * Previously this was two hardcoded weight vectors, one for "has prompt terms" and one for
 * "does not". Adding a sixth facet would have needed four, then eight; this build adds four at
 * once. More importantly, scoring an absent facet as 0 punishes a pair for evidence nobody has — a
 * window with no recoverable prompt would score lower than an identical one that happened to be
 * captured with a prompt, and after this change a window whose files were never captured would
 * score lower than one whose were.
 *
 * `shape` is still scored when both sides are empty — cosine over transitions is defined for any
 * pair of windows, so it is never absent.
 *
 * **Absence must not PROMOTE a pair.** Dropping and renormalising was written to stop absence
 * punishing a pair, and it does — but renormalising alone hands the missing weight to whatever
 * facet survived, and the facet that always survives is `shape`. Measured on the live corpus before
 * the floor: a pair where NEITHER window wrote a file scored a mean **0.160**, against **0.109**
 * for a pair where both did. Content-free windows outscored real ones. They are 6.6% of all pairs
 * and were 11.4% of everything above the threshold, matched to each other on nothing but
 * `explore→reproduce` and `container`, which every window in this corpus has.
 *
 * `COVERAGE_FLOOR` fixes it without a second weight table: the denominator is the evidenced weight
 * or the floor, whichever is LARGER. A pair carrying full evidence renormalises exactly as before;
 * a pair carrying 0.07 of the table can reach at most 0.07/0.80 of its facet value and cannot climb
 * to the threshold on one boilerplate facet. Monotone by construction — more evidence never lowers
 * a score — so it adds no new way to game the metric.
 *
 * **0.64 is a PARTIAL fix, and the shortfall is the honest part of this note.** Swept over the
 * whole corpus and the 55 labelled pairs:
 *
 * | floor | AUC | pairs >= 0.27 | share of those that are write-free |
 * |---|---|---|---|
 * | 0.00 | 0.688 | 838 | 11.3% |
 * | **0.64** | **0.705** | **643** | **9.5%** |
 * | 0.80 | 0.723 | 378 | 6.6% — parity with the 6.6% population share |
 *
 * The bias only fully clears at 0.80, and 0.80 is refused anyway: real cross-session REVIEW pairs
 * have a median coverage of **0.66** (n=550, only 125 of them reach 0.80), so an 0.80 floor buys
 * its bias-fix by taxing the review procedure — the most transferable thing in the corpus, and the
 * one cluster the pre-author gates were changed to stop refusing. Two committed tests bound it from
 * above independently: at 0.80 a disagreeing facet stops lowering the score at all in the thin
 * region (both sides land on the same floored denominator), and the ticket-key normalisation
 * finding, which clears the threshold by 0.007, goes back under.
 *
 * 0.64 is the largest floor that leaves both of those intact. Be precise about what it buys: it
 * improves the RANKING (AUC 0.688 → 0.705) and cuts junk volume (838 → 643 pairs above the
 * threshold, write-free share 11.3% → 9.5%), but precision AT the threshold on the labelled set is
 * unchanged — 6 same / 12 other either way. The precision gain belongs to 0.80, which is refused. Choosing between 0.64 and 0.80 is a
 * question about REVIEW pairs specifically, and the 55 labels are PROXY labels — a model that read
 * the same windows the facets are computed from. It is not evidence that can settle it. That is a
 * human-label decision, and `clustering.similarity.coverageFloor` is the knob it moves.
 *
 * @param {object} a first profile or motif
 * @param {object} b second profile or motif
 * @param {{weights?: Record<string, number>}} [opts] resolved weights, defaulting to the stated
 *   table. Optional so existing callers — `detectProcedureClusters` below, and `motifSimilarity`
 *   in cluster-motif.mjs — keep working untouched.
 */
export function similarity(a, b, opts = {}) {
  return similarityDetail(a, b, opts).score;
}

/**
 * The same score, with the evidence behind it: which facets were comparable, how much of the weight
 * table they account for, and whether the floor was applied.
 *
 * Split out so a labeller's view and the CLI can say "this pair is thin evidence" instead of
 * printing a bare number that looks identical whether it rests on nine facets or one.
 *
 * @returns {{score: number, coverage: number, evidenced: number, floored: boolean,
 *   facets: Array<{facet: string, value: number, weight: number}>}}
 */
export function similarityDetail(a, b, { weights = FACET_WEIGHTS, coverageFloor = COVERAGE_FLOOR, areaIdf = null } = {}) {
  const present = [
    ['filesWritten', writeOverlap(a, b)],
    ['area', both(a.primaryAreas, b.primaryAreas) ? areaOverlap(a.primaryAreas, b.primaryAreas, areaIdf) : null],
    ['summary', both(a.summaryTerms, b.summaryTerms) ? jaccard(a.summaryTerms, b.summaryTerms) : null],
    // `sink` and `surface` drop when NEITHER side has content, closing an asymmetry the layered
    // rewrite deliberately left in place so its own effect stayed measurable.
    //
    // Measured by `npm run ms:tune -- --facets` once the nine facets landed: **3,207 of 5,919
    // cross-session pairs have no verification sink on either side and were still paying sink's
    // 0.11 of the denominator**, and **4,729 were paying surface's 0.05** the same way. Those pairs
    // scored 0 on a facet that said nothing about them, diluting every facet that did — a larger
    // lever on the distribution than any of the weight numbers.
    //
    // "Neither side has it" is not agreement and it is not disagreement; it is absence, which is
    // what the drop-and-renormalise rule already exists to express.
    ['sink', both(a.verificationSink, b.verificationSink)
      ? jaccard(a.verificationSink, b.verificationSink) : null],
    ['filesRead', both(a.readFiles, b.readFiles) ? jaccard(a.readFiles, b.readFiles) : null],
    ['words', both(a.terms, b.terms) ? jaccard(a.terms, b.terms) : null],
    ['shape', cosine(a.transitions, b.transitions)],
    ['surface', both(a.integrationSurface, b.integrationSurface)
      ? jaccard(a.integrationSurface, b.integrationSurface) : null],
    ['repos', both(a.changedRepos, b.changedRepos) ? jaccard(a.changedRepos, b.changedRepos) : null],
  ].filter(([, v]) => v !== null);

  // `?? 0` rather than `?? FACET_WEIGHTS[k]`: a caller that hands over a deliberately narrowed
  // weight set (an ablation, say) must get the facet it left out DROPPED, not restored behind its
  // back. `facetWeights()` is the supported way to get a complete set.
  const evidenced = present.reduce((sum, [k]) => sum + (weights[k] ?? 0), 0);
  const facets = present.map(([facet, value]) => ({ facet, value, weight: weights[facet] ?? 0 }));
  if (!evidenced) return { score: 0, coverage: 0, evidenced: 0, floored: false, facets };

  // The floor scales with the weight set it is given, so an ablation that hands over a narrowed
  // table is judged against ITS total rather than against a 1.0 it can never reach.
  const table = Object.values(weights).reduce((sum, w) => sum + w, 0) || 1;
  const coverage = evidenced / table;
  const denominator = Math.max(evidenced, coverageFloor * table);
  const numerator = present.reduce((sum, [k, v]) => sum + v * (weights[k] ?? 0), 0);
  return {
    score: numerator / denominator,
    coverage,
    evidenced,
    floored: denominator > evidenced,
    facets,
  };
}

/**
 * The full detector. Returns clusters that PASS every deterministic gate, and — separately — every
 * session it refused and why. The refusals are the point: a queue that silently shrank would look
 * exactly like a capture that stopped working.
 */
export function detectProcedureClusters(sessions, {
  threshold = SIMILARITY_THRESHOLD, minSupport = MIN_SUPPORT, weights = FACET_WEIGHTS,
  coverageFloor: floor = COVERAGE_FLOOR,
} = {}) {
  const { real, excluded } = partitionRealSessions(sessions);
  // No outcome gate: every real session is a candidate, and eligibility (below) is about what the
  // session DID, not whether a merge or a test verdict was observed.
  const profiled = real.map(profileSession);
  const eligible = profiled.filter((p) => p.eligible);
  const rejected = profiled.filter((p) => !p.eligible);

  // Stage A — candidate pairs from shared blocking keys. A comparison-count reduction only; it may
  // never PREVENT a link stage B would make (see blockingKeys).
  const candidatePairs = blockPairs(eligible, blockingKeys);

  // Stage B — score every candidate pair, then agglomerate with COMPLETE LINKAGE. Why complete and
  // not single linkage is a measured finding, recorded in linkage.mjs.
  const scores = new Map();
  const scoreKey = (i, j) => (i < j ? `${i}:${j}` : `${j}:${i}`);
  // Built ONCE from the population being clustered, never per pair — the df of an area is a
  // property of the corpus, and recomputing it inside the loop would be both slow and, worse,
  // dependent on which pairs happened to be compared.
  const areaIdf = areaIdfIndex(eligible);
  for (const pair of candidatePairs) {
    const [i, j] = pair.split(':').map(Number);
    // Weights resolved ONCE, above the loop — see facetWeights() for why similarity() must not
    // read config itself.
    scores.set(scoreKey(i, j), similarity(eligible[i], eligible[j], { weights, coverageFloor: floor, areaIdf }));
  }
  const pairScore = (i, j) => scores.get(scoreKey(i, j)) ?? 0;

  const groupsList = agglomerateCompleteLinkage(eligible.length, pairScore, threshold);
  const edges = groupLinks(groupsList, pairScore, (i) => eligible[i].sessionId);
  const groups = new Map(groupsList.map((g, i) => [i, g.map((idx) => eligible[idx])]));

  const clusters = [];
  for (const group of groups.values()) {
    const ids = new Set(group.map((p) => p.sessionId));
    const key = bucketKey(group[0]);
    clusters.push({
      clusterId: `procedure::${group.map((p) => p.sessionId).sort()[0]}`,
      bucketKey: key,
      repoName: group[0].repoName,
      taskType: group[0].taskType,
      writeBucket: group[0].writeBucket,
      verificationSink: [...new Set(group.flatMap((p) => p.verificationSink))],
      sessionIds: group.map((p) => p.sessionId),
      support: group.length,
      meetsSupport: group.length >= minSupport,
      // Kept for a reader: which pairs actually linked, and how strongly.
      links: edges.filter((e) => ids.has(e.a) && ids.has(e.b)),
      members: group,
    });
  }

  clusters.sort((a, b) => b.support - a.support || a.clusterId.localeCompare(b.clusterId));
  return {
    clusters,
    // Everything the gates removed, with the reason. Never a silent drop.
    rejected: rejected.map((p) => ({ sessionId: p.sessionId, reasons: p.ineligibleReasons })),
    excludedEvalRuns: excluded.length,
    consideredSessions: real.length,
    comparedPairs: candidatePairs.size,
    threshold,
    minSupport,
    stableBand: STABLE_BAND,
    // Stated plainly so no caller can read a passing cluster as a validated one.
    calibrationNote: 'Advisory only. The threshold was set from seven hand-labelled pairs on this install '
      + '(lowest same-procedure score 0.328, highest unrelated 0.203) and holds anywhere from 0.25 to 0.30. '
      + 'That is not independent evidence. The integration-surface trait was added after the score failed '
      + 'on one of those pairs, and with eleven eligible sessions there is no held-out set to test it '
      + 'on. Treat these clusters as suggestions. Nothing is drafted from them.',
  };
}

// Exported so motifs.mjs describes a WINDOW with exactly the same facet code that describes a
// session. Two facet implementations that drift apart is how a segmentation layer starts
// silently measuring something other than the layer it is supposed to refine.
export { shortPath, writeBucket, writeBuckets, verificationSink, integrationSurface, transitionProfile, promptTerms, jaccard, cosine, SUBGOALS };
