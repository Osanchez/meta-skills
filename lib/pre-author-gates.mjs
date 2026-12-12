/**
 * pre-author-gates.mjs — the deterministic checks that run BEFORE the paid author call.
 *
 * The pipeline already had gates. All of them ran AFTER the model wrote a skill: structural
 * linting, the Gate-4 rubric, overlap detection on the finished draft. That ordering has a cost
 * nobody was paying attention to — every rejected draft was a model call that was billed, a staging
 * directory that had to be cleaned up, and a row in the review queue a human had to read and
 * dismiss. Post-gates catch bad SKILL.md files; they cannot catch a bad CANDIDATE, because by the
 * time they run the candidate has already been turned into prose.
 *
 * So these run first, on the CLUSTER, and they answer one question: is there a procedure here worth
 * paying a model to write up? Every check is cheap, deterministic and reversible, and every refusal
 * names what would have to change.
 *
 * Nothing here is a quality judgement about the eventual skill — that is what the post-gates and
 * the human reviewer are for. These are precision filters on the INPUT, which is the half of the
 * loop that had none.
 *
 * **Override is always available and never silent.** A human who disagrees passes an explicit
 * reason; the candidate records it, and the audit log gets a row. What is not available is
 * authoring past a failed gate by accident.
 */

import { basename } from 'node:path';
import { LIBRARY_ROOT, APP_ROOT } from './roots.mjs';
import { INTENTS } from './intents.mjs';
import { jaccard, profileSession } from './cluster-intent.mjs';
import { ticketKeys } from './motifs.mjs';
import { findOverlaps } from './skill-overlap.mjs';
import { assessBlob, blobStrategy } from './blob-guard.mjs';
import { matchRejections, rejectionPolicy, DEFAULTS as REJECTION_DEFAULTS } from './rejections.mjs';

/** Distinct sessions a cluster needs before "it recurred" is a statement about the world. */
export const MIN_SUPPORT = 2;
/** Distinct DAYS. Three windows out of one afternoon is one day of evidence, not three. */
export const MIN_DISTINCT_DAYS = 2;
/**
 * Whether the distinct-days rule runs at all. OFF by default: sessions from one day are accepted as
 * evidence. Turn it on (clustering.preAuthor.requireDistinctDays) to restore the graded rule below.
 */
export const REQUIRE_DISTINCT_DAYS = false;
/**
 * Support at which a single-day cluster becomes a hard BLOCK rather than a warning.
 *
 * The day rule started as an unconditional block and, measured across 62 live clusters, it refused
 * exactly ONE — the PR-review cluster, which is the most transferable thing in the corpus. The
 * tally that pass was `support: 44, not-plumbing: 18, not-a-blob: 5, distinct-days: 1`, so the rule
 * was not carrying the precision; it was costing the one good candidate. Many sessions crammed into
 * one day is still the strongest blob signal there is, so it stays blocking THERE and drops to a
 * warning for a two-session pair.
 */
export const HARD_BLOCK_DAYS_AT_SUPPORT = 3;
/**
 * Mean pairwise prompt-term overlap across the cluster's distinct sessions, below which the
 * members are not describing the same job.
 *
 * This is the "project blob" guard, and it points the way it does deliberately: a cluster whose
 * sessions have nothing in common in what the human ASKED for, but that grouped anyway, has been
 * formed on a generic shape — `explore → reproduce` in one repo — rather than on a procedure.
 * Measured on the live corpus this is the single largest motif cluster (4 sessions, 9 windows,
 * `no-writes :: node <script>`), and it is exactly the thing that must not be authored.
 */
export const MIN_PROMPT_COHESION = 0.10;
/**
 * The same guard, measured the other way: |A ∩ B| / min(|A|, |B|).
 *
 * Jaccard divides by the UNION, so it punishes length asymmetry, and captured prompts are wildly
 * asymmetric — one session opens with a 66-term context handoff and the next says `lets review
 * PROJ-10001`, two terms. Measured on a genuine pair of PR reviews that this gate refused: they
 * share `review`, Jaccard **0.0149** (blocked at a 0.10 bar) against an overlap coefficient of
 * **0.500**. One person wrote a paragraph and one wrote four words, and the guard concluded they
 * had asked for different things.
 *
 * Either measure clearing its own bar passes. Jaccard stays because it is the stricter test when
 * the two prompts ARE comparable in length, and dropping it would let a long prompt that happens to
 * contain a short one's two words through.
 */
export const MIN_PROMPT_OVERLAP = 0.30;

/** Severity of a failed check. `block` stops authoring; `warn` is recorded and shown. */
const BLOCK = 'block';
const WARN = 'warn';
// Neither BLOCK nor WARN: the cluster clears, and the result says where to send it instead.
const REDIRECT = 'redirect';

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/**
 * One member per DISTINCT SESSION — the cluster reduced to independent evidence.
 *
 * Every gate below reasons over this, not over the raw member list. Fifty-four windows cut out of
 * one session are one observation; counting them as fifty-four is how a support number stops
 * meaning anything.
 */
function independentMembers(members) {
  const bySession = new Map();
  for (const m of members) if (!bySession.has(m.sessionId)) bySession.set(m.sessionId, m);
  return [...bySession.values()];
}

/**
 * A stand-in description built from the cluster's own facets, so the novelty check can run before
 * any prose exists.
 *
 * **This is a proxy, and it is labelled as one everywhere it surfaces.** It is built from what the
 * work touched — repo, write directory, verification sink, integration surface, procedure shape and
 * the terms the human used — which is enough to catch "you already have a skill for this", and is
 * not enough to be quoted as the skill's description.
 */
export function proxyDescription(cluster, members) {
  const terms = [...new Set(members.flatMap((m) => [...(m.terms || [])]))].slice(0, 40);
  return [
    cluster.repoName,
    cluster.writeBucket && cluster.writeBucket !== 'no-writes' ? `writes under ${cluster.writeBucket}` : '',
    (cluster.verificationSink || []).join(' '),
    (cluster.integrationSurface || []).join(' '),
    cluster.procedure || '',
    terms.join(' '),
  ].filter(Boolean).join(' ');
}

/**
 * The tree this pipeline lives in. A cluster that only writes HERE is the harness working on itself.
 *
 * Paths are compared after `shortPath` has stripped the home prefix, so they arrive as
 * `dev-tools/.ai-shared/metaskills` or, for a session whose cwd was already the repo, as
 * `.ai-shared/metaskills`. Both spellings are handled by dropping a leading `dev-tools/`.
 */
// `scripts` is matched bare, not just `scripts/ai`: the largest remaining harness cluster escaped
// on a single `dev-tools/scripts` bucket while its other eleven were all in this tree. The
// anchor is what keeps it safe — a product repo's own scripts arrive as `web-app/scripts/…` and
// never match.
// The repo names that count as "this harness": the library repo and the hub's own checkout.
export const HARNESS_REPO_NAMES = [...new Set([basename(LIBRARY_ROOT), basename(APP_ROOT)])];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SELF_ALT = HARNESS_REPO_NAMES.map(escapeRe).join('|');
const SELF_PREFIX = new RegExp(`^(?:${SELF_ALT})\\/`);
export const HARNESS_TREE = new RegExp(`^(?:\\.ai-shared(?:\\/|$)|scripts(?:\\/|$)|bench(?:\\/|$)|\\.claude(?:\\/|$)|\\.cursor(?:\\/|$)|\\.kiro(?:\\/|$)|\\.github(?:\\/|$)|(?:${SELF_ALT})$)`);

/** The runners that only ever prove THIS repo's own tooling. */
const HARNESS_SINKS = new Set([
  'npm run ms:selftest', 'npm run ai:selftest', 'npm run ai:check', 'npm run ai:sync',
  'npm run ms:calibrate', 'node <script>',
]);

/** Systems outside this repo. Reaching one is the clearest evidence the work was not self-directed. */
export const EXTERNAL_SURFACES = new Set(['github', 'jira', 'confluence']);

/**
 * Runners that belong to a PRODUCT repo rather than to this one.
 *
 * A positive allowlist, not "anything the harness list does not mention". The first version used
 * the negative form and immediately let the largest harness cluster through on `ruff` and
 * `npm run ms:ui:build` — both of which this repo runs on itself. "Not on my list" is not evidence
 * of anything; "ran the product's test suite" is.
 */
export const PRODUCT_RUNNERS = /(^|\s)(pytest|unittest|vitest|jest|mocha|tox|go test|cargo test|manage\.py test)(\s|$)/i;

export function inHarnessTree(bucket) {
  return HARNESS_TREE.test(String(bucket || '').replace(SELF_PREFIX, ''));
}

/**
 * Is this cluster the harness working on itself?
 *
 * Measured on the live corpus: of nine clusters that passed every other gate, seven were
 * "edit something under `.ai-shared/` or `scripts/ai`, run this repo's own selftest, commit". They
 * clear `not-plumbing` easily — they really do change code and prove it — and they clear
 * `not-a-blob` at cohesion 0.14 because the prompts genuinely are about the same project. They are
 * simply not transferable: a skill distilled from them describes this repo's build loop, which
 * every session in this repo already has in front of it.
 *
 * Two structural signals, not three. The brief for this rule also required plan/continue-metaskills
 * PROMPT language, and that is dropped deliberately: prompts are absent on a large share of
 * captured sessions (four of the nine passing clusters had at least one member with no prompt at
 * all), so requiring it would make the rule fire on whether the capture hook happened to catch a
 * first message. The write surface and the sink say the same thing and are always present.
 *
 * The escape hatch is what keeps this from refusing real work done in this repo: a cluster that
 * reached an EXTERNAL system, or proved itself with a runner that belongs to a product repo rather
 * than to this one, is doing something transferable regardless of where its edits landed.
 */
function harnessSelfWork(cluster, members) {
  const buckets = [...new Set(members.flatMap((m) => m.writeBuckets || [m.writeBucket]).filter(Boolean))]
    .filter((b) => b !== 'no-writes');
  const sinks = cluster.verificationSink || [];
  const surfaces = cluster.integrationSurface || [];

  // The escape hatch is measured PER SESSION, not over the cluster's union — and that is a fix, not
  // a tightening for its own sake.
  //
  // `cluster.verificationSink` is the union across every member, so ONE member that ran pytest once
  // lifted the ban for the whole cluster while the other four were pure `.ai-shared` edits proved
  // with `ms:selftest`. The bug was invisible while `podman exec <c> python3.11 -m pytest` produced
  // an empty sink (measured: pytest appeared in 1 of 121 windows); repairing that verb detection
  // took it to 23 windows and immediately admitted two harness clusters this gate exists to refuse.
  // A union that lets one member speak for four is the same error `independentMembers` was written
  // to prevent for support.
  const lifting = independentMembers(members).filter((m) => (m.integrationSurface || []).some((x) => EXTERNAL_SURFACES.has(x))
    || (m.verificationSink || []).some((x) => PRODUCT_RUNNERS.test(x)));
  const needLift = Math.max(1, Math.floor(independentMembers(members).length / 2) + 1);
  if (lifting.length >= needLift) return null;

  // No writes at all is the plumbing case, which `not-plumbing` already owns. This rule is about
  // work that really did change something — in this tree.
  if (!buckets.length) return null;
  if (!buckets.every(inHarnessTree)) return null;

  return {
    buckets,
    sinks,
    detail: `every write lands in this repo's own tooling (${buckets.join(', ')}), and the only `
      + `check that ran is one of this repo's own (${sinks.join(', ') || 'none at all'}). This is the harness `
      + 'working on itself. A skill made from it would describe the build loop every session in this '
      + 'repo already follows. This clears if the work reaches an outside system (github, jira, confluence) '
      + "or is checked with a product repo's test runner (pytest, vitest, go test, and so on).",
  };
}

/** Is this member's window a procedure with structure, or a shape? */
function isStructured(m) {
  if (m.changed && m.verified) return true;                       // made a change and proved it
  if (m.handedOff && (m.intentRuns || 0) >= 4) return true;       // drove an external system through several steps
  if (m.verified && m.recovered) return true;                     // broke, diagnosed, re-proved — the most valuable shape
  return false;
}

/** Subgoal steps that are neither exploring nor handing over — the load-bearing part of a path. */
function substantiveSubgoals(m) {
  const path = m.subgoalPath || [];
  return new Set(path.filter((s) => s !== 'explore' && s !== 'deliver'));
}

/**
 * Run every pre-author check against a cluster.
 *
 * @param cluster    a motif cluster (cluster-motif.mjs), a procedure cluster (cluster-intent.mjs)
 *                   or a shape-key group whose members have been profiled. Needs `members` carrying
 *                   the per-window/session facets, plus `repoName`/`writeBucket`.
 * @param skillName  the name authoring would use — the novelty check needs it.
 * @param opts.minSupport / minDistinctDays / minPromptCohesion  policy, from config.
 * @param opts.findOverlaps  injectable for tests.
 * @returns { pass, blocking[], warnings[], checks[], support, daySupport, proxyDescription,
 *            proxyDescriptionIsProxy }
 */
export function preAuthorGates(cluster, skillName, opts = {}) {
  const {
    minSupport = MIN_SUPPORT,
    requireDistinctDays = REQUIRE_DISTINCT_DAYS,
    minDistinctDays = MIN_DISTINCT_DAYS,
    minPromptCohesion = MIN_PROMPT_COHESION,
    minPromptOverlap = MIN_PROMPT_OVERLAP,
    hardBlockDaysAtSupport = HARD_BLOCK_DAYS_AT_SUPPORT,
    refuseHarnessSelfWork = true,
    findOverlaps: overlapFn = findOverlaps,
    deadEnd = {},
    reviseInPlace = false,
    reviseMinOverlap = 0.6,
  } = opts;
  const deadEndOn = deadEnd.enabled !== false;
  const maxFailedShare = deadEnd.maxFailedShare ?? 0.5;
  // `opts.blobStrategy` may be a NAME from config (via preAuthorPolicy) — resolve it here so the
  // gate never re-reads config per cluster.
  if (typeof opts.blobStrategy === 'string') {
    opts = { ...opts, blobStrategy: blobStrategy({ clustering: { preAuthor: { blobStrategy: opts.blobStrategy } } }) };
  }

  const members = independentMembers(cluster.members || []);
  const checks = [];
  const add = (id, pass, severity, detail) => checks.push({ id, pass, severity, detail });

  // ---- 1. Support ---------------------------------------------------------------------------
  const support = cluster.support ?? members.length;
  add('support', support >= minSupport, BLOCK,
    support >= minSupport
      ? `${support} distinct session${support === 1 ? '' : 's'}`
      : `${support} distinct session${support === 1 ? '' : 's'}, needs ${minSupport}. Work seen once is `
        + 'one story, and a skill written from it just retells that session');

  // ---- 2. Recurrence is across DAYS, not within one -------------------------------------------
  const days = new Set(members.map((m) => m.day).filter(Boolean));
  const daySupport = cluster.daySupport ?? days.size;
  // Only meaningful once support itself passes; a single session trivially has a single day, and
  // reporting that as a second independent failure is noise.
  if (requireDistinctDays && support >= minSupport) {
    const enoughDays = daySupport >= minDistinctDays;
    // Blocking only once several sessions pile into one day; a warning below that. See
    // HARD_BLOCK_DAYS_AT_SUPPORT for the measurement this policy came from.
    const severity = support >= hardBlockDaysAtSupport ? BLOCK : WARN;
    add('distinct-days', enoughDays, severity,
      enoughDays
        ? `${daySupport} distinct days`
        : `all ${support} sessions fall on ${daySupport || 'an unknown number of'} day(s). Several sessions `
          + 'in one afternoon count as one piece of evidence, so this does not show the work comes back'
          + (severity === WARN
            ? `. Allowed below ${hardBlockDaysAtSupport} sessions, and noted on the draft: the same work `
              + 'twice in one sitting is thin evidence, but it does not rule the draft out'
            : ''));
  }

  // ---- 3. Deterministic eligibility ------------------------------------------------------------
  const ineligible = members.filter((m) => m.eligible === false);
  add('eligibility', ineligible.length === 0, BLOCK,
    ineligible.length === 0
      ? 'every session passes the eligibility check'
      : `${ineligible.length} session(s) fail the eligibility check: ${[...new Set(ineligible.flatMap((m) => m.ineligibleReasons || []))].join('; ')}`);

  // ---- 4. Plumbing / trivial -------------------------------------------------------------------
  const structured = members.filter(isStructured);
  const subgoalKinds = new Set(members.flatMap((m) => [...substantiveSubgoals(m)]));
  const structuralPass = structured.length * 2 >= members.length && subgoalKinds.size >= 1;
  add('not-plumbing', structuralPass, BLOCK,
    structuralPass
      ? `${structured.length}/${members.length} members close a loop (make a change and check it, drive an outside `
        + `system, or recover from an error). Steps besides explore/deliver: ${[...subgoalKinds].sort().join(', ')}`
      : `only ${structured.length}/${members.length} members do more than look around and hand off. `
        + 'Basic steps the model already takes on its own do not add up to a procedure worth a skill');

  // ---- 5. Blob guard ---------------------------------------------------------------------------
  //
  // Delegated to blob-guard.mjs, where the cohesion measure is a NAMED STRATEGY selected by
  // `clustering.preAuthor.blobStrategy` and switchable from the Settings page. The inline absolute
  // bars this replaces live on there as the `absolute` strategy — known-miscalibrated for per-turn
  // prompts, kept as the baseline. An UNMEASURABLE verdict (pass: null) does not pass: "not
  // measured" rendering as "measured and fine" is the standing failure this repo refuses.
  let blob = null;
  if (members.length > 1) {
    blob = assessBlob(members, {
      config: opts.config,
      strategy: opts.blobStrategy,
      windowPool: opts.windowPool,
      minPromptCohesion,
      minPromptOverlap,
    });
    // Three-valued, per the cohesion research (docs/cohesion-research.md): no measure tested
    // separates the classes, so a two-valued gate over a non-separating score is guaranteed to
    // refuse real work — and did. UNMEASURED (pass: null) is a WARNING: recorded, visible,
    // never a block and never a pass. The vitest cluster's honest verdict was "no textual
    // evidence", not "these asked for different things".
    const severity = blob.pass === null ? WARN : BLOCK;
    add('not-a-blob', blob.pass === true, severity,
      `[${blob.strategy}] ${blob.detail}`
      + (blob.pass === false
        ? '. These sessions asked for different things and were grouped only because their steps look alike'
        : ''));
  }
  const cohesion = blob?.measured?.jaccard ?? blob?.measured?.observed ?? null;
  const overlapCoef = blob?.measured?.overlap ?? blob?.measured?.observed ?? null;

  // ---- 5a. Nothing was ever proven ---------------------------------------------------------------
  //
  // The poison hole this closes: a cluster with no verification sink at all needed only `support` to
  // pass. `not-plumbing` accepts a member on `handedOff && intentRuns >= 4` — read some files, post
  // a comment — so a cluster that never ran a test, a build or a linter could reach the author call
  // on recurrence alone. Measured before this gate: 57 of 111 windows had no sink, and EIGHT
  // no-sink clusters were blocked only by `support`, meaning each was one repeat away from being
  // authored on zero evidence that anything works. A skill written from that has no verification
  // gate, which the steering names as the thing that makes skills regress.
  const sinks = cluster.verificationSink || [];
  const membersWithSink = members.filter((m) => (m.verificationSink || []).length).length;
  add('no-verification-sink', sinks.length > 0, BLOCK,
    sinks.length
      ? `proved with ${sinks.join(', ')} (${membersWithSink}/${members.length} sessions ran one)`
      : 'nothing in this cluster ever ran a test, a build or a linter, so there is no prove step to '
        + 'turn into a "check your work" step. Skills without one are the kind most likely to make agents '
        + 'worse. Work that only hands off stays undraftable until some session checks it.');

  // ---- 5a2. Final conclusive run ---------------------------------------------------------------
  // A skill taught from sessions whose last real check failed teaches a dead end. Members carry
  // `finalRun` (profileSession / motif window). No verdicts at all is UNMEASURED: WARN, never a pass.
  if (deadEndOn) {
    const verdicts = members.map((m) => m.finalRun).filter((v) => v === 'success' || v === 'failure');
    const failed = verdicts.filter((v) => v === 'failure').length;
    if (!verdicts.length) {
      add('final-run', false, WARN,
        'no session in this cluster ended on a conclusive test run, so this is UNMEASURED. Read it as '
        + '"not known whether the work ended green", never as "ended green"');
    } else {
      const bad = failed / verdicts.length >= maxFailedShare;
      add('final-run', !bad, BLOCK,
        bad
          ? `${failed}/${verdicts.length} sessions with a verdict ended with failing checks (limit ${maxFailedShare}); `
            + 'a skill from them would teach a dead end'
          : `${verdicts.length - failed}/${verdicts.length} sessions with a verdict ended green`);
    }
  }

  // ---- 5b. Harness self-work --------------------------------------------------------------------
  if (refuseHarnessSelfWork) {
    const selfWork = harnessSelfWork(cluster, members);
    add('not-harness-selfwork', !selfWork, BLOCK,
      selfWork ? selfWork.detail : 'the work reaches outside this repo\'s own tooling');
  }

  // ---- 6. Novelty ------------------------------------------------------------------------------
  const description = proxyDescription(cluster, members);
  let overlap = null;
  try {
    overlap = overlapFn(skillName, description, { threshold: 0.6, includeQueued: true });
  } catch (err) {
    overlap = { error: err.message, nearest: null, isDuplicate: false, comparedAgainst: 0 };
  }
  const nearest = overlap?.nearest;
  let reviseTarget = null;
  if (overlap?.error) {
    add('novelty', false, WARN, `the overlap check failed to run: ${overlap.error}. UNMEASURED, not passed`);
  } else if (!overlap?.comparedAgainst) {
    // pass:false, deliberately. `warnings` is built from FAILED warn-severity checks, so recording
    // this as a pass hid it from every reader that renders warnings — an unmeasured novelty check
    // rendering as nothing at all is exactly "not measured" displayed as "measured and fine". It
    // does not BLOCK, because an empty corpus is not the cluster's fault; it is simply visible.
    add('novelty', false, WARN,
      'nothing to compare against, so this is UNMEASURED. Read it as "no skills to compare with", never as "not a duplicate"');
  } else if (overlap.isDuplicate && reviseInPlace && nearest && !nearest.pending
    && nearest.relationship?.kind !== 'split' && Number(nearest.overlap) >= reviseMinOverlap) {
    // A LIVE skill already covers this: draft a revision of it instead of refusing. A pending
    // draft never redirects (two drafts in flight must not merge silently).
    reviseTarget = { skill: nearest.skill, overlap: nearest.overlap };
    add('novelty', false, REDIRECT,
      `already covered by live skill "${nearest.skill}" (${nearest.overlap}); drafting a revision of it instead of a new skill`);
  } else {
    add('novelty', !overlap.isDuplicate, BLOCK,
      overlap.isDuplicate
        ? `already covered by "${nearest?.skill}" (${nearest?.overlap}${nearest?.pending ? ', a pending draft' : ''})`
        : `nearest existing skill is "${nearest?.skill}" at ${nearest?.overlap}. This compares a stand-in `
          + 'description built from the cluster\'s traits, since no skill has been written yet');
  }

  // ---- 6b. Rejected before ---------------------------------------------------------------------
  //
  // A near-copy of a draft a reviewer rejected for a reason that means "not this procedure"
  // (duplicate, not worth a skill, unsafe). REPORT-ONLY until `clustering.preAuthor.rejectionMemory.blocking` is on,
  // and even then it blocks only the UNATTENDED path: a person drafting from the Clusters tab sees a
  // warning, never a refusal. "Too narrow" and the other steer-don't-stop reasons never land here —
  // they feed the next draft's prompt instead (priorRejections below). See lib/rejections.mjs.
  let priorRejections = { blocking: [], feedback: [] };
  try {
    const rp = { ...REJECTION_DEFAULTS, ...(opts.rejectionMemory ?? {}) };
    priorRejections = (opts.matchRejections ?? matchRejections)(
      { skillName, description, clusterId: cluster.clusterId ?? null, support },
      { policy: rp, rejections: opts.rejections },
    );
    const hit = priorRejections.blocking[0];
    if (hit) {
      const enforce = rp.blocking === true && opts.unattended === true;
      add('rejected-before', false, enforce ? BLOCK : WARN,
        `${hit.sameCluster ? 'same cluster as' : `similar (${hit.overlap}) to`} "${hit.skillName}", rejected `
        + `${String(hit.at).slice(0, 10)} as "${hit.reasonLabel}"${hit.note ? `: ${hit.note}` : ''}`
        + (enforce ? '' : rp.blocking === true
          ? '. A person is drafting this, so it only warns'
          : '. Logged only for now: this would be refused once rejection blocking is turned on'));
    }
  } catch (err) {
    add('rejected-before', false, WARN, `the rejection check failed to run: ${err.message}. UNMEASURED, not passed`);
  }

  // ---- 7. Preferred support (advisory) ---------------------------------------------------------
  if (cluster.preferredSupport && support < cluster.preferredSupport) {
    add('preferred-support', false, WARN,
      `${support} sessions is below the ${cluster.preferredSupport} needed for drafting to be offered by `
      + 'default. It is allowed, but it is a judgement call, and the draft records it');
  }

  const blocking = checks.filter((c) => !c.pass && c.severity === BLOCK);
  const warnings = checks.filter((c) => !c.pass && c.severity === WARN);
  return {
    pass: blocking.length === 0,
    blocking,
    warnings,
    checks,
    support,
    daySupport,
    promptCohesion: cohesion,
    promptOverlap: overlapCoef,
    // Labelled at every level so it cannot be lifted out of context and read as a description.
    proxyDescription: description,
    proxyDescriptionIsProxy: true,
    // Earlier rejections of similar work, kept on the candidate so authoring can pass the reviewer's
    // reason to the model. Trimmed to what the prompt uses — never a rejected draft's body.
    priorRejections: {
      blocking: priorRejections.blocking.map(slimRejection),
      feedback: priorRejections.feedback.map(slimRejection),
    },
    reviseTarget,
    evaluatedAt: new Date().toISOString(),
  };
}

function slimRejection(r) {
  return {
    candidateId: r.candidateId, skillName: r.skillName, description: r.description, reasonCode: r.reasonCode,
    reasonLabel: r.reasonLabel, note: r.note, at: r.at, overlap: r.overlap, sameCluster: r.sameCluster,
  };
}

/**
 * The one-line summary a refusal is reported with — and the shape an override has to fill.
 * A caller that wants to author anyway must supply `reason`; there is no boolean force.
 */
export function overrideRecord(result, reason, by = 'human') {
  const text = String(reason || '').trim();
  if (text.length < 12) {
    throw new Error('Overriding a pre-author check needs a written reason (at least 12 characters), '
      + 'so the override leaves a record someone can question later.');
  }
  return {
    overridden: true,
    reason: text,
    by,
    at: new Date().toISOString(),
    blockedBy: result.blocking.map((c) => c.id),
  };
}

export { INTENTS, BLOCK, WARN, REDIRECT };

/** Policy from config, so the thresholds are one edit on the Settings tab rather than a code change. */
export function preAuthorPolicy(config) {
  const p = config?.clustering?.preAuthor || {};
  return {
    minSupport: p.minSupport ?? MIN_SUPPORT,
    requireDistinctDays: p.requireDistinctDays ?? REQUIRE_DISTINCT_DAYS,
    minDistinctDays: p.minDistinctDays ?? MIN_DISTINCT_DAYS,
    minPromptCohesion: p.minPromptCohesion ?? MIN_PROMPT_COHESION,
    minPromptOverlap: p.minPromptOverlap ?? MIN_PROMPT_OVERLAP,
    hardBlockDaysAtSupport: p.hardBlockDaysAtSupport ?? HARD_BLOCK_DAYS_AT_SUPPORT,
    refuseHarnessSelfWork: p.refuseHarnessSelfWork ?? true,
    blobStrategy: p.blobStrategy,
    rejectionMemory: rejectionPolicy(config),
    deadEnd: { enabled: p.deadEnd?.enabled ?? true, maxFailedShare: p.deadEnd?.maxFailedShare ?? 0.5 },
    reviseInPlace: config?.clustering?.reviseInPlace?.enabled ?? true,
    reviseMinOverlap: config?.clustering?.reviseInPlace?.minOverlap ?? 0.6,
  };
}

export class PreAuthorGateError extends Error {
  constructor(message, result) {
    super(message);
    this.name = 'PreAuthorGateError';
    this.result = result;
  }
}

/**
 * The categories these gates do NOT apply to, and why. Recorded on the candidate rather than
 * silently skipped: "exempt" and "passed" must never be indistinguishable on a record.
 *
 *  - `brief`: a person described the skill. There is no cluster to measure, and the weaker claim
 *    that makes is already carried by `candidate.brief` everywhere downstream.
 *  - `heal`: the input is a recurring FAILURE against a skill that already exists. "Is there a new
 *    procedure here" is the wrong question — the skill is already in the library.
 */
export function preAuthorExemption(candidate) {
  if (candidate?.brief) return 'brief';
  if (candidate?.clusterKind === 'heal') return 'heal';
  if (candidate?.clusterKind === 'consolidate') return 'consolidate';
  return null;
}

/**
 * Throw unless this candidate is cleared to make the paid author call.
 *
 * Called from authorCandidate itself, not only from the routes that create candidates, so that
 * every entry path — the scheduler, the Clusters tab, a hand-rolled CLI call — goes through it.
 * A gate that only one caller honours is a suggestion.
 */
export function requirePreAuthorClearance(candidate) {
  const exempt = preAuthorExemption(candidate);
  if (exempt) return { cleared: true, exempt };
  const pre = candidate?.preAuthor;
  if (!pre) {
    throw new PreAuthorGateError(
      `candidate ${candidate?.id} has no pre-author check result, because it was created by a path that `
      + 'skips the gates. Drafting is refused so no model call is paid for on an unchecked '
      + 'cluster. Create it again through a path that runs preAuthorGates().', null);
  }
  if (pre.pass) return { cleared: true, exempt: null };
  if (candidate.preAuthorOverride?.reason) return { cleared: true, exempt: null, overridden: true };
  throw new PreAuthorGateError(
    `pre-author gates blocked ${candidate.id}: ${pre.blocking.map((b) => `${b.id} — ${b.detail}`).join(' | ')}`,
    pre);
}

/**
 * Adapt a shape-key group (lib/cluster.mjs) into the member shape these gates read.
 *
 * The shape-key detector groups whole SESSIONS, so each member is a whole day of work and the
 * `not-plumbing` and `not-a-blob` checks are being asked a coarser question than they are at motif
 * grain. That is a real limitation of the older detector, not of the gates — and it is why the gate
 * result records `grain: 'session'`, so a reader can tell which question was answered.
 */
export function sessionClusterView(group, sessions) {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const members = (group.sessionIds || [])
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((s) => ({
      ...profileSession(s),
      day: String(s.startedAt || s.finalizedAt || '').slice(0, 10) || null,
      tickets: ticketKeys(s.prompt),
    }));
  const days = new Set(members.map((m) => m.day).filter(Boolean));
  return {
    clusterId: group.clusterId,
    grain: 'session',
    repoName: group.repoName || members[0]?.repoName || 'unknown-repo',
    writeBucket: members[0]?.writeBucket || 'no-writes',
    verificationSink: [...new Set(members.flatMap((m) => m.verificationSink))].sort(),
    integrationSurface: [...new Set(members.flatMap((m) => m.integrationSurface))].sort(),
    procedure: members[0]?.subgoalPath?.filter((x, i) => x !== members[0].subgoalPath[i - 1]).join(' → ') || '',
    support: new Set(members.map((m) => m.sessionId)).size,
    daySupport: days.size,
    members,
  };
}
