/**
 * window-shape.mjs — what a window DID, as a sequence, for a person who has to judge its procedure.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────────────────────
 *
 * The Calibrate card asked "are these two the same PROCEDURE?" and showed goal, repos, feature
 * area, files, and the opening prompt. Every one of those answers a different question — *what was
 * this about* — and the split was not close. Measured against a live window, of the ~16
 * procedure-bearing fields a motif carries (`subgoalPath`, `verificationSink`, `changed`,
 * `verified`, `delivered`, `handedOff`, `errors`, `longestRun`, `intents`, `skills`, `taskType`,
 * `transitions`, …) exactly ONE reached the card, and it was buried inside `position`.
 *
 * So a labeller was shown the topic and asked about the shape. Two windows that both went
 * *patch → verify(red) → patch → verify(green)* against different subsystems — the same procedure by
 * any reading — looked unrelated, because nothing on the card said either of them had done that.
 *
 * ── THE BLIND RULE, NARROWED ────────────────────────────────────────────────────────────────────
 *
 * These fields were withheld deliberately: `subgoalPath` feeds the `transitions` facet and
 * `intentSketch`; `verificationSink` is a similarity facet by that name. The rule was "the card may
 * carry nothing either instrument reads".
 *
 * That rule conflated the instrument's OUTPUT with its INPUT. Showing a labeller `score 0.43` or
 * `identity: strong-sink` is leakage — they can only reproduce the machine. Showing them *"ran
 * pytest, it failed, patched, ran it again, it passed"* is not leakage, it is the evidence; the
 * metric is SUPPOSED to read the evidence. Taken literally, "show the human only what the machine
 * ignores" guarantees the human and the machine answer different questions, which is precisely the
 * failure this module was written to repair.
 *
 * The narrow rule, which is the one that holds: **no derived comparison key, and no instrument
 * output.** No score, no identity verdict, no `intentSketch` / `sinkFamily` / `bucketFamily` /
 * `surfaceSet`, and no transition profile as numbers — comparing two keys the machine also compares
 * is reproducing the machine. The ordered, human-readable sequence is raw material and is shown.
 *
 * ── WHAT IS RECOMPUTED, AND WHY NOT READ OFF THE MOTIF ──────────────────────────────────────────
 *
 * `motif.subgoalPath` is a flat array of names. It cannot say which verify FAILED, which runner was
 * used, or how long a streak ran — and "verify went red, then green" is the single most telling
 * thing about a fix procedure. The runs are re-collapsed from the window's own steps so each
 * subgoal in the spine carries its own errors, runners and length. Same `collapseIntents` /
 * `segmentSubgoals` the clusterer uses, so the spine a person reads and the path the metric scores
 * are two renderings of one derivation rather than two derivations that will drift.
 */

import { collapseIntents, segmentSubgoals, envelopeFromRuns, isVerificationTarget, INTENTS } from './intents.mjs';
import { commandVerbs } from './cluster-evidence.mjs';
import { verificationSink } from './cluster-intent.mjs';

/** Longest repeating block the cycle compressor will look for. A fix loop is 2 (patch→verify) or
 *  3 (patch→verify→diagnose); beyond 4 a "cycle" is more likely coincidence than structure. */
const MAX_CYCLE = 4;
/** Below this many repeats a block is not a cycle, it is two things that happened to be adjacent. */
const MIN_REPEATS = 2;

/**
 * Compress a subgoal sequence into the shape a reader can take in at a glance.
 *
 * `[patch, explore, verify, diagnose, explore, verify, explore, verify, explore, verify]`
 * becomes `patch → explore → verify → diagnose → (explore → verify) ×3`.
 *
 * Adjacent duplicates collapse first, then repeated blocks. Without this the longest live window
 * renders as a 25-item run-on that reads as noise — and the repetition IS the signal: four
 * explore→verify cycles is an engineer converging on a fix, and it should look like one line.
 */
export function compressPath(path) {
  const flat = [];
  for (const s of path || []) {
    const last = flat[flat.length - 1];
    if (last && last.block.length === 1 && last.block[0] === s) { last.times += 1; continue; }
    flat.push({ block: [s], times: 1 });
  }
  const out = [];
  let i = 0;
  while (i < flat.length) {
    let best = null;
    for (let len = MAX_CYCLE; len >= 2; len--) {
      if (i + len * MIN_REPEATS > flat.length) continue;
      const block = flat.slice(i, i + len);
      const key = (xs) => xs.map((x) => `${x.block.join('>')}*${x.times}`).join('|');
      const k = key(block);
      let times = 1;
      while (key(flat.slice(i + len * times, i + len * (times + 1))) === k) times += 1;
      if (times >= MIN_REPEATS && (!best || times * len > best.times * best.len)) {
        best = { len, times, block };
      }
    }
    if (best) {
      out.push({ block: best.block.flatMap((x) => Array(x.times).fill(x.block[0])), times: best.times });
      i += best.len * best.times;
    } else {
      out.push({ block: Array(flat[i].times).fill(flat[i].block[0]), times: 1 });
      i += 1;
    }
  }
  return out;
}

/** The compressed path as one line. `(a → b) ×3` for a cycle, `a ×4` for a repeated single. */
export function spineText(path) {
  return compressPath(path).map((g) => {
    if (g.times > 1) return `(${[...new Set(g.block)].join(' → ')}) ×${g.times}`;
    if (g.block.length > 1) return `${g.block[0]} ×${g.block.length}`;
    return g.block[0];
  }).join(' → ');
}

/**
 * The runners a set of runs proved things with, through the pipeline's OWN normaliser.
 *
 * The first version of this hand-rolled the normalisation and got it wrong in the direction that
 * matters here: `podman exec app-tools pytest tests/x.py` came back as `x.py` while a bare
 * `pytest tests/x.py` came back as `pytest x.py`, so the two spellings of the one thing this
 * workspace runs most looked like different runners. That is the exact defect the motif facets were
 * repaired for once already — the container NAME is per-machine and per-replica, and keying on the
 * test FILE fragments a cluster by a different route. `verificationSink` already knows all of this;
 * a second implementation of it would drift from the one the metric uses, which is how a reader and
 * a scorer end up disagreeing about what a window proved.
 */
function verificationsOf(runs) {
  return [...new Set((runs || []).flatMap((r) => [
    ...(r.intent === INTENTS.TEST || r.intent === INTENTS.BUILD ? r.targets : (r.targets || []).filter(isVerificationTarget)),
    ...(r.verifyTargets || []),
  ]))];
}

function runnersOf(runs) {
  return verificationSink(verificationsOf(runs)) || [];
}

/**
 * The spine: every subgoal in order, carrying what it ran and whether it failed.
 *
 * `failed` is per SUBGOAL and not per window, because "a verify failed somewhere in here" and "the
 * FIRST verify failed and the last one passed" are different procedures — the second is a fix loop
 * and the first might be an abandoned attempt. The whole reason to recompute rather than read
 * `subgoalPath` is to be able to say which.
 */
export function spineOf(motif, session) {
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  if (!steps.length) return [];
  const runs = collapseIntents(steps, { commandVerbs });
  return segmentSubgoals(runs).map((seg) => {
    const errors = seg.runs.reduce((n, r) => n + (r.errors || 0), 0);
    const runners = runnersOf(seg.runs);
    return {
      subgoal: seg.subgoal,
      calls: seg.runs.reduce((n, r) => n + (r.count || 0), 0),
      failed: errors > 0,
      errors,
      runners,
    };
  });
}

/**
 * Did this window run something, watch it fail, change something, and run it again clean?
 *
 * The signature of reproduce-and-fix, and the one thing a labeller most needs and could never see.
 * Deliberately strict about ORDER — a failed verify AFTER the last clean one is not a fix loop, it
 * is a window that ended broken, and the two must not render the same.
 */
export function redThenGreen(spine) {
  const verifies = (spine || []).filter((s) => s.subgoal === 'verify' || s.subgoal === 'reproduce');
  if (verifies.length < 2) return false;
  const firstFail = verifies.findIndex((v) => v.failed);
  if (firstFail === -1) return false;
  return verifies.slice(firstFail + 1).some((v) => !v.failed) && !verifies[verifies.length - 1].failed;
}

/**
 * Everything about HOW a window went about its work, in one object.
 *
 * `outcome` is the four loop-closing flags together rather than folded into a single verdict: a
 * window that changed and verified but never delivered is a different procedure from one that
 * delivered without verifying, and one word cannot hold that.
 */
export function windowShape(motif, session) {
  const spine = spineOf(motif, session);
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  const env = steps.length ? envelopeFromRuns(collapseIntents(steps, { commandVerbs })) : null;
  const runners = [...new Set(spine.flatMap((s) => s.runners))];
  // A `verify` subgoal with no RECOGNISED runner is a third state, and collapsing it into "nothing
  // was run" put a flat contradiction on the card: the spine said `verify` and the line under it
  // said nothing was run to check this window. Measured before the fix, that hit **46 of 152
  // windows** — a window verified with `curl`, a manual `node` invocation or a container health
  // check reaches VERIFY_INTENTS but never reaches `verificationSink`, which only normalises known
  // test runners. Keeping the three states apart is the same rule as everywhere else here: "not
  // measured" must not render as "measured and fine", and its mirror — a verification the sink
  // cannot NAME is still a verification, and must not render as an absence.
  //
  // Gathered from the verify segments' OWN targets rather than from `verificationsOf`, which is the
  // sink's input and is empty by definition in exactly this case. A `curl` health check collapses to
  // the verb `curl`, which is the honest answer to "what did it check with".
  const verifySegs = segmentSubgoals(steps.length ? collapseIntents(steps, { commandVerbs }) : [])
    .filter((seg) => seg.subgoal === 'verify' || seg.subgoal === 'reproduce');
  const checkedSteps = [...new Set(verifySegs.flatMap((seg) => seg.runs.flatMap((r) => r.targets || [])))];
  const verifiedInSpine = verifySegs.length > 0;
  return {
    spine,
    spineText: spineText(spine.map((s) => s.subgoal)),
    // The runners this window actually proved things with. `null`, never `[]`, when it proved
    // nothing — an empty list reads as "we checked and there were none", which is true, but a
    // reader needs "this window verified nothing" to be loud.
    runners: runners.length ? runners : null,
    // The window ran SOMETHING to check itself, but not through a runner the sink can name. The
    // raw targets ride along so the card can say what it actually did instead of implying it did
    // nothing — they are commands, already visible in the collapsed step list, so nothing new is
    // disclosed.
    checkedWithoutRunner: !runners.length && verifiedInSpine ? checkedSteps.slice(0, 4) : null,
    verifiedInSpine,
    redThenGreen: redThenGreen(spine),
    outcome: {
      changed: Boolean(env?.changed),
      verified: Boolean(env?.verified),
      delivered: Boolean(env?.delivered),
      handedOff: Boolean(env?.handedOff),
    },
    toolCalls: env?.toolCalls ?? 0,
    errors: env?.errors ?? 0,
    longestRun: env?.longestRun ?? 0,
    // A named skill IS the procedure, declared rather than inferred — the one piece of evidence on
    // this card that does not have to be read out of residue.
    skills: motif?.skills?.length ? motif.skills : null,
  };
}
