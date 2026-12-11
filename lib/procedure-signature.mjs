/**
 * procedure-signature.mjs — a compact, DISCRETE identity for one procedure window, and the rule
 * that decides whether two windows are the same procedure.
 *
 * Why this exists, measured rather than assumed: `motifSimilarity` at the frozen 0.27 scores
 * **31.6% precision / 66.7% recall** on 26 held-out labelled pairs. Split by band, over all 54
 * labelled pairs:
 *
 *   |s − 0.27| ≤ 0.05 →  32 pairs: 10 same,  9 related, 13 unrelated   ← chance
 *   s ≥ 0.42          →  11 pairs:  5 same,  3 related,  3 unrelated   ← weak
 *   s ≤ 0.12          →  11 pairs:  0 same,  3 related,  8 unrelated   ← trustworthy
 *
 * So the soft score can say "definitely NOT the same procedure" and cannot say "the same
 * procedure" anywhere near where clustering decisions get made. A weighted blend of five facets
 * collapses everything into one number in which a strong agreement on the runner is worth the same
 * as a weak agreement on four things that do not matter — and the number lands at 0.27 either way.
 *
 * This module takes the other route: keep the facets DISCRETE, require exact agreement on the ones
 * that carry procedure identity, and let the score come back only as ranking and as a veto. It is
 * the input to `auto-draft-policy.mjs`; nothing here decides anything on its own.
 *
 * **UNVALIDATED against human labels.** The clauses below are stated as rules, before any human
 * label exists, exactly so that `bench/calibrate-motifs.mjs` measures them rather than measuring
 * how well they were fitted — the mistake the session-level threshold made and documents. Read
 * `identityAgreesWith` in the calibration output, never these comments, for whether it works.
 */

import { normalizeIdentifiers } from './cluster-intent.mjs';
import { INTENTS, SUBGOALS } from './intents.mjs';

/**
 * What the window was FOR, at window grain.
 *
 * Distinct from `motif.taskType`, which is `classifySession().workType` — a SESSION-level label
 * copied onto every window of that session (see motifs.mjs, which says so in its own comment). A
 * 1,000-step working day is one `taskType`, so the window where the agent reviewed a PR and the
 * window where it fixed the bug are indistinguishable by it, and `FAMILY_BONUS` in cluster-motif.mjs
 * is currently firing on that session-level label. `workRole` is computed from the window's own
 * runs and never from the session. Both are kept: the session label is a legitimate prior, it is
 * just not an identity.
 */
export const WORK_ROLES = {
  REVIEW: 'review',     // wrote a document about code and handed it to a ticket/PR
  FIX: 'fix',           // changed product source and proved it
  TEST: 'test',         // the change IS the test
  LAND: 'land',         // changed nothing, shipped: PR, ticket transition, comment
  OPS: 'ops',           // stood the environment up; no source change
  DIAGNOSE: 'diagnose', // ran the system to find out what it does; no source change
  EXPLORE: 'explore',   // looked around, changed nothing, proved nothing
  UNKNOWN: 'unknown',
};

/**
 * Roles that may be considered the same procedure when every other facet agrees.
 *
 * Deliberately sparse. `fix` and `test` pair because "add the failing test, fix it, re-run" is one
 * procedure that different windows of it will type differently depending on where the cut landed.
 * `diagnose` and `explore` pair because the boundary between them is one errored verify. Nothing
 * else pairs: `review` is not `land`, and `ops` is not work on the product.
 */
const ROLE_KIN = [
  new Set([WORK_ROLES.FIX, WORK_ROLES.TEST]),
  new Set([WORK_ROLES.DIAGNOSE, WORK_ROLES.EXPLORE]),
];

export function rolesCompatible(a, b) {
  if (!a || !b || a === WORK_ROLES.UNKNOWN || b === WORK_ROLES.UNKNOWN) return false;
  if (a === b) return true;
  return ROLE_KIN.some((kin) => kin.has(a) && kin.has(b));
}

/** Directories that are scratch space, not a place work lands. A window whose only writes are here
 *  did not change the product, whatever `changed` says. */
const SCRATCH = /^(?:tmp|\/tmp|var\/tmp|scratch|scratchpad)(?:\/|$)/i;
/** Documentation trees. Writing prose about code is not changing it. */
const DOCS = /(?:^|\/)(?:docs?|guides?)(?:\/|$)|\.md$/i;
/** Test trees, by the shapes this workspace actually uses. */
const TESTS = /(?:^|\/)(?:tests?|__tests__|spec|specs|e2e)(?:\/|$)/i;

const isScratch = (d) => SCRATCH.test(String(d || ''));
const isDocs = (d) => DOCS.test(String(d || ''));
const isTests = (d) => TESTS.test(String(d || ''));

/** External systems that mean "this work was handed to a person or a process". */
const HANDOFF_SURFACES = new Set(['github', 'jira', 'confluence']);

/**
 * The work role of one window.
 *
 * First match wins, and the order encodes precedence rather than frequency: a window that changed
 * product source is a `fix` even if it also posted to a ticket, because the source change is the
 * part a skill has to describe. The handoff-only roles are tested first only because they are
 * defined by the ABSENCE of a source change, which is cheap to establish.
 */
export function workRoleOf(motif) {
  const dirs = (motif.writeDirs || []).map(String);
  const productWrites = dirs.filter((d) => !isScratch(d) && !isDocs(d));
  const testWrites = productWrites.filter(isTests);
  const surfaces = new Set(motif.integrationSurface || []);
  const path = motif.subgoalPath || [];
  const intents = new Set(motif.intents || []);
  const handedOff = Boolean(motif.handedOff) || [...surfaces].some((s) => HANDOFF_SURFACES.has(s));
  const verified = Boolean(motif.verified);

  // ---- changed nothing in the product ----------------------------------------------------------
  if (!productWrites.length) {
    // Wrote a document (spec, closeout, report) and handed it over. This is the PR/ticket review
    // procedure, and it is the reason `review` is not merged into `land`: the artifact is the point,
    // and a skill written from it has to say how the document is composed, not just how it is
    // posted.
    if (handedOff && dirs.some((d) => isScratch(d) || isDocs(d))) return WORK_ROLES.REVIEW;
    // Handed work over having written nothing: push, open the PR, transition the ticket, answer a
    // review comment.
    if (handedOff) return WORK_ROLES.LAND;
    if (!verified) return WORK_ROLES.EXPLORE;
    // Stood something up rather than asked it a question. `setup` here is PKG/DEPLOY/BUILD — see
    // segmentSubgoals — so this is "installed it, restarted it, brought it up".
    const setupRuns = path.filter((s) => s === SUBGOALS.SETUP).length;
    if (setupRuns && setupRuns * 3 >= path.length) return WORK_ROLES.OPS;
    if (intents.has(INTENTS.DEPLOY) && !intents.has(INTENTS.TEST)) return WORK_ROLES.OPS;
    // Ran the system to find out what it does. Distinct from `explore` by exactly one thing — it
    // executed something — and that distinction is most of the kiro corpus.
    return WORK_ROLES.DIAGNOSE;
  }

  // ---- changed the product ----------------------------------------------------------------------
  // The change IS the test when the writes land predominantly in a test tree. Half is the bar, not
  // all of it: fixing a bug and pinning it in one window writes to both, and calling that `test`
  // would lose the fix.
  if (testWrites.length * 2 > productWrites.length) return WORK_ROLES.TEST;
  if (verified) return WORK_ROLES.FIX;
  // Changed source and never proved it. Not `fix` — a procedure with no prove step is the failure
  // mode the pre-author gates exist to refuse, and naming it `fix` would smuggle it past a rule
  // that reads roles.
  return WORK_ROLES.UNKNOWN;
}

/**
 * Collapse a verification sink to its RUNNER FAMILY.
 *
 * `verificationSink` in cluster-intent.mjs already strips the container wrapper and the target
 * file, for the reason recorded there: the container and the test file are parameters, the runner
 * is the procedure. This goes one step further and drops the invocation style, because
 * `npx vitest <target>`, `vitest` and `node_modules/.bin/vitest` are the same act and were three
 * different strings — which is a Jaccard of 0 between two windows running the same suite.
 */
export function sinkFamily(sink) {
  const v = String(sink || '').trim().toLowerCase()
    .replace(/^(?:docker|podman)\s+(?:exec|run)\s+/, '')
    .replace(/^npx\s+/, '')
    .replace(/^node_modules\/\.bin\//, '');
  if (/\bvitest\b/.test(v)) return 'vitest';
  if (/\bpytest\b/.test(v)) return 'pytest';
  if (/\bunittest\b/.test(v)) return 'unittest';
  if (/\bjest\b/.test(v)) return 'jest';
  if (/\bmocha\b/.test(v)) return 'mocha';
  if (/\bgo test\b/.test(v)) return 'go-test';
  if (/\b(?:eslint|ruff|flake8|mypy|pylint|tsc)\b/.test(v)) return 'lint';
  // This repo's own suites. Collapsed together on purpose: `ai:selftest`, `ms:selftest` and
  // `ai:check` are one act — "run the workspace's own checks" — and a cluster whose only proof is
  // this is refused by not-harness-selfwork anyway.
  if (/^npm run (?:ai|ms):|^node --test\b/.test(v)) return 'repo-selftest';
  if (/\b(?:build|vite build|webpack)\b/.test(v)) return 'build';
  if (/^(?:node|python3?|bash|sh|go|cargo)\s+<script>$/.test(v)) return 'script';
  if (/^curl|^wget/.test(v)) return 'http-probe';
  return v.split(/\s+/)[0] || 'unknown';
}

/** Runner families that are not evidence of a shared procedure on their own. `script` is "we ran
 *  something with node"; `repo-selftest` is every session in this repo. Sharing one links nothing. */
const GENERIC_SINKS = new Set(['script', 'repo-selftest', 'unknown', 'http-probe']);

/**
 * The write bucket reduced to a FAMILY — its first two segments.
 *
 * `writeBucket` is already three segments (`web-app/appmain/frontend`), which is the right grain
 * for "same area" and slightly too tight for "same procedure": one window edits
 * `web-app/appmain/frontend` and the next `web-app/appmain/components`, and those are the same
 * job. Two segments keeps `web-app/appmain` together and still refuses to merge it with
 * `web-app/billing`.
 */
export function bucketFamily(bucket) {
  const b = String(bucket || '');
  if (!b || b === 'no-writes' || isScratch(b)) return null;
  return b.split('/').slice(0, 2).join('/') || null;
}

/** Subgoal path with runs of the same subgoal collapsed, capped. `explore→patch→explore→patch` and
 *  `explore→patch` are the same procedure executed a different number of times. */
export function intentSketch(subgoalPath, cap = 8) {
  const collapsed = (subgoalPath || []).filter((s, i, a) => s !== a[i - 1]);
  return collapsed.slice(0, cap);
}

/** Levenshtein over subgoal tokens, normalized by the longer sketch. 0 = identical, 1 = disjoint. */
export function sketchDistance(a, b) {
  const s = a || []; const t = b || [];
  if (!s.length && !t.length) return 0;
  if (!s.length || !t.length) return 1;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length] / Math.max(s.length, t.length);
}

/** How different two sketches may be and still be the same procedure. One edit in three — enough
 *  for a window that lost its `deliver` to the cut, not enough to merge explore with land. */
export const SKETCH_TAU = 0.34;

/** The signature of one motif window. Pure projection — no scoring, no thresholds. */
export function signatureOf(motif) {
  const sinks = [...new Set((motif.verificationSink || []).map(sinkFamily))].sort();
  return {
    motifId: motif.motifId,
    sessionId: motif.sessionId,
    repoName: motif.repoName,
    workRole: workRoleOf(motif),
    sinkFamilies: sinks,
    // Runner families that actually discriminate; the generic ones are kept above for reporting.
    discriminatingSinks: sinks.filter((s) => !GENERIC_SINKS.has(s)),
    bucketFamily: bucketFamily(motif.writeBucket),
    surfaceSet: [...new Set(motif.integrationSurface || [])].sort(),
    // Skills the window INVOKED. The only field here that is a DECLARATION rather than an
    // inference — see the `strong-skill` clause for why that earns it first place in the ladder.
    skills: [...new Set(motif.skills || [])].sort(),
    intentSketch: intentSketch(motif.subgoalPath),
    // Prompt terms with ticket keys, PR numbers and URLs normalized out — the same treatment
    // cluster-intent.mjs applies before similarity, reused rather than reimplemented.
    paramNorm: normalizeIdentifiers([...(motif.terms || [])].join(' ')),

    // ---- the file/area facets, projected so `signaturesMatch` reads a SIGNATURE and never a raw
    // motif. It accepts either, and the difference only shows up when a facet is missing from one
    // of the two shapes — which is how a clause silently stops firing.
    //
    // All four default to `[]`, never `undefined`: an empty array is a real answer here (43 of 119
    // live windows changed nothing at all, 24 of 119 carry no primary area) and every clause below
    // has to be able to tell "no area" from "field absent" without guessing.
    //
    // `writeFiles`/`readFiles` are window-grain and see paths that exist only inside a shell command
    // string, which `writeDirs` — built from `tool_input.file_path` alone — does not.
    writeFiles: [...new Set(motif.writeFiles || [])].sort(),
    readFiles: [...new Set(motif.readFiles || [])].sort(),
    // The repos the window CHANGED, derived from what it wrote rather than from `basename(cwd)`.
    // The cwd anchor and this view disagree on 63 of 119 live windows.
    changedRepos: [...new Set(motif.changedRepos || [])].sort(),
    // Already filtered to PRIMARY by window-facets.mjs — top-2 rank AND >= 2 keyword hits — so an
    // area the transcript brushed past once cannot appear here. The ones that failed that bar are
    // kept by the producer as `incidentalAreas` and are deliberately NOT projected: identity may
    // not key on a mention.
    primaryAreas: [...new Set(motif.primaryAreas || [])].sort(),

    changed: Boolean(motif.changed),
    verified: Boolean(motif.verified),
  };
}

const intersects = (a, b) => (a || []).some((x) => (b || []).includes(x));
const shared = (a, b) => (a || []).filter((x) => (b || []).includes(x));
/** Set equality over two already-deduplicated, already-sorted arrays. */
const sameSet = (a, b) => (a || []).length === (b || []).length && (a || []).every((x, i) => x === b[i]);

/** Carry the `strong-area` near-miss into the refusal text. A pair that failed on ONE guard is a
 *  different fact from a pair that shares nothing, and a reason nobody can read is a reason nobody
 *  can argue with — the same argument the clause name itself is returned for. */
const withArea = (why, areaWhy) => (areaWhy ? `${why}; ${areaWhy}` : why);

/**
 * Are these two windows the same procedure?
 *
 * Three clauses, and the clause that fired is returned rather than a boolean, because a rule nobody
 * can audit after the fact is a rule that gets tuned in the dark.
 *
 *  - `strong-sink`  — they prove the work the same way, in the same area of the same repo, doing a
 *                     compatible kind of job. The runner is the single most procedure-shaped facet
 *                     there is: it is what a skill's verification gate gets written from.
 *  - `strong-area`  — same role, a shared PRIMARY feature area, and the same set of changed repos.
 *                     The only SEMANTIC claim the three make: the other two read shapes (a runner
 *                     string, a path prefix, an external host) and are blind to what the work was
 *                     about. Two windows can share a runner and a write bucket while doing
 *                     unrelated jobs, and two windows can share neither and both be "fix a
 *                     cloud deploy bug".
 *  - `strong-surface` — same role, same external system, and near-identical shape. This is the
 *                     clause that has to carry PR/ticket review, which writes only to /tmp and
 *                     often runs no test at all, so `strong-sink` can never fire for it.
 *  - `strong-skill`  — both windows invoked the SAME skill. Checked first and gated by nothing,
 *                     because it is the one clause reading a declaration instead of residue. Fires
 *                     on 1 cross-session pair in the current corpus; that is a bet on growth, not
 *                     a result.
 *
 * Nothing else matches. In particular the soft score cannot rescue a pair that fails all three —
 * that is the whole point, given what the score measures.
 *
 * Order is `sink → area → surface`, and it is not arbitrary: `strong-surface` returns EARLY with a
 * refusal when the role and surface agree but the shape does not, so anything checked after it is
 * unreachable for exactly the pairs it half-matches.
 */
export function signaturesMatch(a, b) {
  const sa = a.workRole ? a : signatureOf(a);
  const sb = b.workRole ? b : signatureOf(b);
  const no = (why) => ({ ok: false, clause: null, why });

  // NO repo equality guard, and that is a measured correction rather than a looseness.
  //
  // `repoName` is `basename(cwd)`, so it describes where the terminal was, not what was worked on.
  // Two windows of the PR/ticket-review procedure — identical in role, surface and shape — come
  // back as `unknown-repo` and `dev-tools` because the sessions were started from different
  // directories, and the live gate-passing cluster reads `unknown-repo :: web-app/appmain/frontend`
  // with the repo in the WRITE PATH and not in the name. Blocking on it refused the one procedure
  // this layer exists to catch.
  //
  // What replaces it: `strong-sink` requires an identical `bucketFamily`, which is derived from the
  // write path and therefore carries the repo reliably. `strong-surface` is repo-agnostic BY
  // DESIGN — "review a ticket" and "land a PR" are the same procedure wherever they are run, which
  // is exactly what makes them worth a skill.
  // ---- strong-skill ----------------------------------------------------------------------------
  // Checked BEFORE the role gate, and that ordering is the claim: every other clause infers the
  // procedure from residue — a runner string, a path prefix, an external host — while a `Skill`
  // step NAMES it. Two windows that both invoked `jira-review-ticket` did not merely resemble each
  // other; they ran the same documented procedure on purpose. Nothing downstream can be more
  // certain than that, so nothing downstream is allowed to veto it.
  //
  // In particular it must outrank `rolesCompatible`. `workRole` is derived from what the window did
  // — a review that ends in a commit reads as a different role from one that ends in a comment —
  // and letting an inferred role refuse a declared skill would be the weaker evidence overruling
  // the stronger.
  //
  // SPARSE, and honestly so: 4 of 152 live windows carry a skill call and exactly ONE cross-session
  // pair shares one, because 16 of the corpus's 23 Skill steps sit inside excluded Tier-3 eval runs.
  // This clause therefore changes nothing measurable today. It is here because the cost is a set
  // intersection and the payoff arrives with the corpus — the same bet `auto-draft-policy.mjs`
  // makes, and stated as a bet rather than as a result.
  const sharedSkills = shared(sa.skills, sb.skills);
  if (sharedSkills.length) {
    return {
      ok: true,
      clause: 'strong-skill',
      why: `both used the ${sharedSkills.join(', ')} skill, so the procedure is declared, not inferred`,
    };
  }

  if (!rolesCompatible(sa.workRole, sb.workRole)) {
    return no(`work roles ${sa.workRole} / ${sb.workRole} are not the same job`);
  }

  // ---- strong-sink -----------------------------------------------------------------------------
  // The area half of this clause is satisfied two ways, and the second is the stronger evidence of
  // the two even though it is the addition:
  //
  //  - the same `bucketFamily`, a two-segment write-dir prefix — "the same part of the same repo";
  //  - a direct `writeFiles` intersection — LITERALLY the same file. `bucketFamily` is a prefix and
  //    prefixes disagree for reasons that have nothing to do with the work: a window that edits
  //    `web-app/appmain/frontend/src/x.js` and one that edits `web-app/billing/x.py` share
  //    no family, and so do two windows that both edit `lib/motifs.mjs` from different cwds, where
  //    one path resolved to `dev-tools/.ai-shared/...` and the other to `.ai-shared/...`.
  //
  // The file overlap is an ADDITIONAL way to satisfy the AREA half. It is never a substitute for
  // the runner half: two windows editing one file with no shared discriminating runner have shown
  // nothing about how the work is proved, which is the part a skill's verification gate is written
  // from and the part `no-verification-sink` exists to refuse.
  const fam = Boolean(sa.bucketFamily) && sa.bucketFamily === sb.bucketFamily;
  const sameFiles = shared(sa.writeFiles, sb.writeFiles);
  const sameRunners = shared(sa.discriminatingSinks, sb.discriminatingSinks);
  if ((fam || sameFiles.length) && sameRunners.length) {
    return {
      ok: true,
      clause: 'strong-sink',
      why: `both ${sa.workRole} ${fam ? `under ${sa.bucketFamily}` : `editing ${sameFiles.join(', ')}`}, `
        + `proved with ${sameRunners.join(', ')}`,
    };
  }

  // ---- strong-area -----------------------------------------------------------------------------
  // Same role, a shared PRIMARY feature area, the same set of changed repos — and proof on BOTH
  // sides that discriminates.
  //
  // Three guards, each answering a way "agreement" can be vacuous:
  //
  // 1. An EMPTY `primaryAreas` on either side never matches. 24 of 119 live windows have none, and
  //    "neither of us is about anything in particular" is not agreement — the same rule the module
  //    already applies to `no-writes` in `bucketFamily` and to `unknown` in `rolesCompatible`.
  //
  // 2. An EMPTY `changedRepos` on either side never matches, for the reason window-files.mjs states
  //    where it computes the field: 43 of 119 live windows changed nothing, and two windows that
  //    both changed nothing must not read as agreeing about a repo. Review and land windows land
  //    here, and they are `strong-surface`'s job, not this one's.
  //
  // 3. Both sides must carry a DISCRIMINATING runner. This is the guard the harness's own self-work
  //    forced, and it was not in the first cut of the clause: `devtools-tooling` is 35 of 119 live
  //    windows — the single largest area — so two windows editing `.ai-shared/` and running
  //    `npm run ms:selftest` share a role (`fix`), an area (`devtools-tooling`) and a repo
  //    (`devtools`) while being nothing more specific than "a session in this repo". Role equality
  //    alone does not separate them; the whole corpus's largest area cannot. What does is the
  //    concept `GENERIC_SINKS` already names one line above the clause it guards — `repo-selftest`
  //    and `script` are not evidence of a procedure, and a pair whose only proof is those has shown
  //    only that it ran something. Note the requirement is that EACH side proves itself, not that
  //    they share a runner: sharing one is `strong-sink`, and demanding it here would collapse this
  //    clause into that one and delete the case it exists for.
  //
  // LIVE EFFECT, 119 windows / 6,691 cross-session pairs, 2026-08-24: `strong-sink` 24 and
  // `strong-surface` 35 are UNCHANGED, and `strong-area` adds **3** net-new pairs — every one of
  // them `fix` in web-app agreeing on `ui` or `reporting` across two write buckets with different
  // runners on each side. Three is a claim about three pairs and nothing more: like every clause
  // here it is UNVALIDATED against human labels, and `bench/calibrate-motifs.mjs` is what answers
  // whether those three are right.
  const sameAreas = shared(sa.primaryAreas, sb.primaryAreas);
  const sameRepos = sa.changedRepos.length > 0 && sameSet(sa.changedRepos, sb.changedRepos);
  const bothProven = sa.discriminatingSinks.length > 0 && sb.discriminatingSinks.length > 0;
  let areaWhy = null;
  if (sa.workRole === sb.workRole && sameAreas.length) {
    if (sameRepos && bothProven) {
      return {
        ok: true,
        clause: 'strong-area',
        why: `both ${sa.workRole} on ${sameAreas.join('+')} in ${sa.changedRepos.join('+')}, `
          + `each proved with ${sa.discriminatingSinks.join('/')} and ${sb.discriminatingSinks.join('/')}`,
      };
    }
    areaWhy = sameRepos
      ? `shared primary area ${sameAreas.join('+')} is not identity without a discriminating runner on both sides`
      : `shared primary area ${sameAreas.join('+')}, but changed repos `
        + `${sa.changedRepos.join('+') || '(none)'} / ${sb.changedRepos.join('+') || '(none)'} do not agree`;
  }

  // ---- strong-surface --------------------------------------------------------------------------
  if (sa.workRole === sb.workRole && intersects(sa.surfaceSet, sb.surfaceSet)) {
    const d = sketchDistance(sa.intentSketch, sb.intentSketch);
    if (d <= SKETCH_TAU) {
      return {
        ok: true,
        clause: 'strong-surface',
        why: `both ${sa.workRole} against ${sa.surfaceSet.filter((s) => sb.surfaceSet.includes(s)).join('+')}, `
          + `shape distance ${d.toFixed(2)} <= ${SKETCH_TAU}`,
      };
    }
    return no(withArea(`same role and surface, but shape distance ${d.toFixed(2)} > ${SKETCH_TAU}`, areaWhy));
  }

  return no(withArea(fam || sameFiles.length
    ? 'same area, but no shared discriminating runner and no shared external surface'
    : 'no shared write-area family and no shared external surface', areaWhy));
}


/**
 * Does a CLUSTER carry one procedure identity?
 *
 * Agreement is counted in distinct SESSIONS, never windows — the rule cluster-motif.mjs already
 * enforces for support, for the same reason: fifty-four windows cut out of one session agreeing
 * with each other is one observation.
 *
 * The test is a shared clause across a majority of the cluster's sessions, taking one
 * representative window per session. A cluster whose members match pairwise on different clauses
 * for different reasons is not one procedure; it is a chain, which is the failure single-linkage
 * clustering already demonstrated here.
 */
export function clusterIdentity(members = []) {
  const bySession = new Map();
  for (const m of members) if (!bySession.has(m.sessionId)) bySession.set(m.sessionId, m);
  const reps = [...bySession.values()];
  if (reps.length < 2) {
    return { ok: false, clause: null, agreeingSessions: reps.length, why: 'only one session, so there is nothing to compare' };
  }

  const sigs = reps.map(signatureOf);
  // For each clause, the largest set of sessions that ALL match each other under it — complete
  // agreement, never a chain. Single-linkage chaining is what merged 9 of 11 sessions into one blob
  // at the session grain (see linkage.mjs), and the same mistake is available here for free.
  let best = { clause: null, agreeingSessions: 0, sessions: [], why: null };
  for (const clause of ['strong-sink', 'strong-area', 'strong-surface']) {
    for (let seed = 0; seed < sigs.length; seed++) {
      const set = [seed];
      for (let i = 0; i < sigs.length; i++) {
        if (i === seed) continue;
        if (set.every((j) => signaturesMatch(sigs[j], sigs[i]).clause === clause)) set.push(i);
      }
      if (set.length > best.agreeingSessions) {
        best = {
          clause,
          agreeingSessions: set.length,
          sessions: set.map((i) => sigs[i].sessionId),
          why: set.length > 1 ? signaturesMatch(sigs[set[0]], sigs[set[1]]).why : null,
        };
      }
    }
  }

  // The bar: at least two sessions, and a STRICT majority of them. Half is not enough — a 4-session
  // cluster where 2 agree is half a procedure and half something else, and authoring from it would
  // describe whichever half the sampled windows happened to come from. `ceil(n/2)` admitted exactly
  // that case, which is why the bar is `floor(n/2) + 1`.
  const need = Math.max(2, Math.floor(reps.length / 2) + 1);
  if (best.agreeingSessions < need) {
    return {
      ok: false,
      clause: best.clause,
      agreeingSessions: best.agreeingSessions,
      sessionCount: reps.length,
      why: `only ${best.agreeingSessions}/${reps.length} sessions share one clause, needs ${need}`,
    };
  }
  return { ...best, ok: true, sessionCount: reps.length };
}
