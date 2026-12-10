/**
 * calibrate-motifs.mjs — does the motif clusterer's threshold actually separate procedures, on
 * pairs it was not tuned against?
 *
 *   node bench/calibrate-motifs.mjs                 # report: label-set status + train/hold-out
 *   node bench/calibrate-motifs.mjs pairs [--n 20]  # pairs worth labelling, most informative first
 *                                    [--show-scores] # reveal the metric's own view (see below)
 *                                    [--any-split]   # include pairs that would be discarded as leaks
 *                                    [--disagreement] # only pairs where identity and score disagree
 *                                    [--evaluable]   # only pairs that can exercise the identity rule
 *   node bench/calibrate-motifs.mjs show <motifId>  # the raw window a motif was cut from
 *   node bench/calibrate-motifs.mjs label <a> <b> <same|related|unrelated> [--by <who>] [note...]
 *
 * The listing is BLIND by default. Its first version printed the similarity score and the facet
 * summary — the metric's own inputs — beside every pair, so a labeller was reading the answer off
 * the instrument being tested and the label set could only ever agree with it. Blind mode shows the
 * window's prompt and tool calls instead: evidence the metric does not see. `--show-scores` is for
 * reading a label set back afterwards, not for labelling.
 *
 * The session-level threshold in cluster-intent.mjs was chosen from seven pairs on one install,
 * with a facet added after watching the metric fail on one of them. That is a tuning artifact and
 * it is documented as one. This tool exists so the motif-level threshold is not the same thing
 * again: the split is by SESSION (two windows from one session are not independent evidence), the
 * facet set is fingerprinted on every label, and with no labels it prints UNLABELLED rather than a
 * number.
 *
 * Free and deterministic — no agent, no model, no worktree.
 */

import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { segmentCorpus } from '../lib/motifs.mjs';
import { partitionRealSessions } from '../lib/session-provenance.mjs';
import { motifSimilarity } from '../lib/cluster-motif.mjs';
import { buildMutationVectors, mutationCosine, maskedCosine } from '../lib/mutation-similarity.mjs';
import { signatureOf, signaturesMatch } from '../lib/procedure-signature.mjs';
import { buildWorklist } from '../lib/motif-worklist.mjs';
import { SIMILARITY_THRESHOLD, STABLE_BAND } from '../lib/cluster-intent.mjs';
import {
  loadLabels, recordLabel, partitionLabels, scoreAgainstLabels, labelSetStatus, splitOf, LABELS,
  isProxyLabeller,
} from '../lib/motif-labels.mjs';

async function corpus() {
  const { real } = partitionRealSessions(await loadFinalizedSessions());
  const sessions = real;
  const seg = segmentCorpus(sessions);
  return {
    index: new Map(seg.motifs.map((m) => [m.motifId, m])),
    sessions: new Map(sessions.map((s) => [s.sessionId, s])),
  };
}

async function motifIndex() {
  return (await corpus()).index;
}

const MAX_EVIDENCE_STEPS = 14;
const MAX_CMD_CHARS = 150;

/** One step, as a labeller needs to read it: what was run, not what it printed. */
function stepLine(st) {
  const raw = st.tool_input?.command || st.tool_input?.file_path || st.tool_input?.pattern
    || JSON.stringify(st.tool_input || {});
  const cmd = String(raw).replace(/\s+/g, ' ').trim();
  return `      [${st.tool_name}] ${cmd.length > MAX_CMD_CHARS ? `${cmd.slice(0, MAX_CMD_CHARS)}…` : cmd}`;
}

/**
 * The evidence for one motif, deliberately WITHOUT any facet the similarity function reads.
 * A labeller who is shown `writeBucket · verificationSink · subgoalPath` is being shown the
 * metric's own feature vector, and can only reproduce it.
 */
function evidence(motif, session, { steps: nSteps = MAX_EVIDENCE_STEPS } = {}) {
  const all = (session?.steps || []).slice(motif.startStep ?? 0, (motif.endStep ?? -1) + 1);
  const shown = all.slice(0, nSteps).map(stepLine);
  const prompt = String(session?.prompt || '').replace(/\s+/g, ' ').trim();
  return `    session prompt: ${prompt ? `"${prompt.slice(0, 220)}"` : '(none captured)'}\n`
    + `    window: steps ${motif.startStep}–${motif.endStep} of session, ${all.length} step(s)`
    + `${all.length > nSteps ? `, first ${nSteps} shown` : ''}\n`
    + shown.join('\n');
}

function pct(x) {
  return x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`;
}

function describe(m) {
  return `${m.repoName} · ${m.writeBucket} · ${m.verificationSink.join('+') || 'no-verify'}`
    + `${m.integrationSurface.length ? ` · ${m.integrationSurface.join('+')}` : ''} · `
    + `${m.subgoalPath.filter((s, i) => s !== m.subgoalPath[i - 1]).join('→')}`;
}

/**
 * Pairs worth a human's attention.
 *
 * Two rules, both learned from the first version of this listing being unusable:
 *
 *  1. **Diversify.** Sorting purely by distance-from-threshold returned the SAME motif paired
 *     against four different partners, all scoring 0.270, because one window sat exactly on the
 *     line against half the corpus. A labeller would have spent the whole session on one window.
 *     Each motif appears at most once as the left-hand side and at most twice in total.
 *  2. **Stratify.** Near-threshold pairs are where a label changes the clustering, but a set made
 *     only of those cannot tell "the threshold is in the right place" from "the metric is noise
 *     everywhere". A confident-high and a confident-low band are included so the label set can show
 *     the metric is ordered at all.
 *
 * Cross-session only: a same-session pair straddles nothing, and `partitionLabels` would discard it
 * as a leak. Labelling one is effort thrown away.
 *
 * SAME-SPLIT only, for the same reason and measured: the first round of 24 labels lost THIRTEEN to
 * `partitionLabels`, because a pair whose two sessions land on opposite sides of the train/hold-out
 * line is discarded as a leak. The listing was offering them anyway, so more than half the
 * labelling went nowhere. `--any-split` restores the old behaviour; the count dropped is printed
 * either way, because a listing that silently narrows is indistinguishable from a small corpus.
 */
const NEAR_BAND = 0.05;
const CONFIDENT_MARGIN = 0.15;

function stratify(rows) {
  const near = rows.filter((r) => r.distance <= NEAR_BAND)
    .sort((a, b) => a.distance - b.distance);
  const high = rows.filter((r) => r.score >= SIMILARITY_THRESHOLD + CONFIDENT_MARGIN)
    .sort((a, b) => b.score - a.score);
  const low = rows.filter((r) => r.score <= SIMILARITY_THRESHOLD - CONFIDENT_MARGIN)
    .sort((a, b) => a.score - b.score);
  return { near, high, low };
}

/**
 * Greedy pick honouring the diversity caps, in the order the strata are offered.
 *
 * `maxPerMotif` is RELAXED by the caller when the pool is small — see pickWithRelaxation. The cap
 * exists so a labeller does not spend a session on one window that happens to sit on the line
 * against half the corpus; on a 28-pair pool drawn from twenty windows it was instead throwing away
 * 22 of them, which is the opposite failure.
 */
function pickDiverse(strata, { maxPerMotif = 2, oncePerLeft = true } = {}) {
  const usedAsA = new Set();
  const seen = new Map();
  const out = [];
  for (const [name, rows, quota] of strata) {
    let taken = 0;
    for (const r of rows) {
      if (taken >= quota) break;
      if (oncePerLeft && usedAsA.has(r.a.motifId)) continue;
      if ((seen.get(r.a.motifId) || 0) >= maxPerMotif
        || (seen.get(r.b.motifId) || 0) >= maxPerMotif) continue;
      usedAsA.add(r.a.motifId);
      seen.set(r.a.motifId, (seen.get(r.a.motifId) || 0) + 1);
      seen.set(r.b.motifId, (seen.get(r.b.motifId) || 0) + 1);
      out.push({ ...r, band: name });
      taken += 1;
    }
    if (taken < quota) {
      console.log(`  (only ${taken} of ${quota} ${name} pairs available under the diversity caps)`);
    }
  }
  return out;
}

/**
 * Take up to `n` pairs, loosening the diversity caps only as far as the pool requires.
 *
 * Reported every time it loosens. A listing that quietly relaxed its own sampling rule would make
 * "the pool is small" and "the caps are tight" indistinguishable, and those call for different
 * responses: one means stop and report the cap, the other means ask for more pairs.
 */
function pickWithRelaxation(strata, n) {
  const attempts = [
    { maxPerMotif: 2, oncePerLeft: true, label: null },
    { maxPerMotif: 3, oncePerLeft: false, label: 'each window may appear up to 3 times' },
    { maxPerMotif: 5, oncePerLeft: false, label: 'each window may appear up to 5 times' },
    { maxPerMotif: Infinity, oncePerLeft: false, label: 'diversity caps OFF — the pool is too small for them' },
  ];
  let best = [];
  for (const a of attempts) {
    const picked = pickDiverse(strata, a);
    if (picked.length > best.length) best = picked;
    if (best.length >= n) {
      if (a.label) console.log(`  (diversity caps relaxed: ${a.label})`);
      return best.slice(0, n);
    }
  }
  console.log(`  (only ${best.length} pair(s) available even with the diversity caps off — this is `
    + 'the pool, not the sampler. If that is short of the target, report the cap rather than padding.)');
  return best;
}

function printPair(r, { showScores, sessions }) {
  const head = showScores
    ? `[${r.band}] score ${r.score.toFixed(3)}  ${splitOf(r.a.sessionId)}/${splitOf(r.b.sessionId)}`
    : `${splitOf(r.a.sessionId)}/${splitOf(r.b.sessionId)}`;
  console.log(head);
  if (showScores) {
    console.log(`  A ${r.a.motifId}  ${describe(r.a)}`);
    console.log(`  B ${r.b.motifId}  ${describe(r.b)}`);
  } else {
    console.log(`  A ${r.a.motifId}`);
    console.log(evidence(r.a, sessions.get(r.a.sessionId)));
    console.log(`  B ${r.b.motifId}`);
    console.log(evidence(r.b, sessions.get(r.b.sessionId)));
  }
  console.log(`  → node bench/calibrate-motifs.mjs label ${r.a.motifId} ${r.b.motifId} <${LABELS.join('|')}> --by <who>\n`);
}

async function showMotif(motifId) {
  const { index, sessions } = await corpus();
  const m = index.get(motifId);
  if (!m) {
    console.log(`no eligible motif ${motifId} in the current segmentation.`);
    console.log('It may have been cut differently by a boundary-rule change, or its session may be');
    console.log('filtered out as an eval run. Either way it is not evidence right now.');
    return;
  }
  console.log(`${m.motifId}  (${m.repoName}, ${m.day || 'undated'})`);
  console.log(evidence(m, sessions.get(m.sessionId), { steps: 200 }));
}

async function listPairs(n, {
  showScores = false, anySplit = false, disagreement = false, evaluableOnly = false,
} = {}) {
  const { index, sessions } = await corpus();
  const motifs = [...index.values()];

  // WHICH PAIRS ARE ADMISSIBLE is `buildWorklist`, shared with the other label-reading CLIs. HOW THEY ARE
  // SAMPLED — the strata and the diversity caps below — is this listing's own business. Two
  // implementations of the first would drift, and the direction of drift is toward offering the
  // easy pairs: harness self-work that cannot exercise the identity rule and returns a confident 0%.
  const { rows: admissible, counts, total } = buildWorklist({
    motifs, sessions, disagreement, evaluableOnly, anySplit, limit: Infinity,
  });
  let rows = admissible;

  console.log(`${counts.crossSession} unlabelled-or-not cross-session pair(s) considered · `
    + `${counts.alreadyLabelled} already labelled · ${counts.straddlingSplit} straddle the `
    + `train/hold-out split${anySplit ? ' (LISTED ANYWAY)' : ' and would be DISCARDED as a leak'}`);
  if (evaluableOnly) {
    console.log(`  ${counts.notEvaluable} cannot exercise the identity rule and `
      + `${counts.bothSelfWork} are harness self-work on both sides — both excluded. A pair needs a `
      + 'discriminating runner or an external surface on BOTH sides to test identity at all.');
  }
  if (disagreement) {
    console.log(`  ${counts.agreeing} pair(s) where identity and the score AGREE are excluded — the `
      + 'disputes are where a label changes what the auto-draft policy decides.');
  }
  console.log(`${total} pair(s) available to label\n`);

  const { near, high, low } = stratify(rows);
  if (!disagreement) {
    console.log(`  ${near.length} within ${NEAR_BAND} of the threshold (${SIMILARITY_THRESHOLD}) · `
      + `${high.length} confidently above · ${low.length} confidently below\n`);
  }

  // In disagreement mode the score bands are beside the point: every pair in the pool is already
  // one where identity and the score contradict each other, and quota-ing them by how far the score
  // sits from a threshold it does not respect just discards pairs.
  const strata = disagreement
    ? [['disagreement', rows.slice().sort((a, b) => a.distance - b.distance), n]]
    : [
      ['near', near, Math.max(1, Math.round(n * 0.6))],
      ['high', high, Math.max(1, Math.round((n - Math.round(n * 0.6)) / 2))],
      ['low', low, Math.max(1, Math.round((n - Math.round(n * 0.6)) / 2))],
    ];
  const picked = pickWithRelaxation(strata, n);
  console.log('');
  if (!showScores) {
    console.log('BLIND — scores and facets hidden on purpose. Judge from the prompt and the calls:');
    console.log('is B the same PROCEDURE as A, merely related (same area, different job), or unrelated?\n');
  }
  for (const r of picked) printPair(r, { showScores, sessions });
  const appearances = new Map();
  for (const r of picked) {
    for (const id of [r.a.motifId, r.b.motifId]) appearances.set(id, (appearances.get(id) || 0) + 1);
  }
  const most = Math.max(0, ...appearances.values());
  console.log(`${picked.length} pair(s) listed, drawn from ${appearances.size} window(s); `
    + `no window appears more than ${most} time(s).`);
}

async function report() {
  const { index, sessions } = await corpus();
  const store = loadLabels();
  const status = labelSetStatus(store);

  console.log(`corpus: ${index.size} eligible motifs`);
  console.log(`labels: ${status.status.toUpperCase()} — ${status.pairs} pair(s)`
    + `${status.byLabel ? ` (${Object.entries(status.byLabel).map(([k, v]) => `${v} ${k}`).join(', ')})` : ''}`);
  if (status.byProvenance) {
    console.log(`  by: ${Object.entries(status.byProvenance).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  }
  if (status.note) console.log(`  ! ${status.note}`);

  if (status.status === 'unlabelled') {
    console.log('\nUNLABELLED — the motif threshold has no evidence at this grain.');
    console.log(`It is INHERITED from the session-level separation (${SIMILARITY_THRESHOLD}, stable across `
      + `[${STABLE_BAND.join(', ')}]), and nothing has shown that transfers to procedure windows.`);
    console.log('Run `node bench/calibrate-motifs.mjs pairs` and label the pairs it lists.');
    console.log('No precision figure is reported, because none exists.');
    return;
  }

  const resolve = (id) => index.get(id) || null;
  const { train, holdout, leaked, stale } = partitionLabels(store.pairs, resolve);
  const scoreOf = (p) => motifSimilarity(index.get(p.a), index.get(p.b));

  console.log(`\nsplit by session: ${train.length} train · ${holdout.length} hold-out`
    + `${leaked.length ? ` · ${leaked.length} DISCARDED (pair straddles the split — labelling it would leak)` : ''}`
    + `${stale.length ? ` · ${stale.length} stale (motif no longer exists at these boundary rules)` : ''}`);

  if (train.length) {
    console.log('\ntrain — threshold sweep (precision on "same procedure"):');
    for (let t = 0.15; t <= 0.45001; t += 0.01) {
      const r = scoreAgainstLabels(train, scoreOf, t);
      console.log(`  ${t.toFixed(2)}  precision ${pct(r.precision).padStart(6)}  recall ${pct(r.recall).padStart(6)}`
        + `  f1 ${pct(r.f1).padStart(6)}  (tp ${r.tp} fp ${r.fp} fn ${r.fn})`);
    }
  }

  if (!holdout.length) {
    console.log('\nHOLD-OUT: EMPTY — no labelled pair fell entirely inside the hold-out sessions.');
    console.log('A threshold read off the train sweep alone is a tuning artifact, exactly like the');
    console.log('session-level one. Label more pairs; `pairs` prints which split each falls in.');
    return;
  }

  // ── identity vs score, on the same labels ────────────────────────────────────────────────────
  //
  // The rule auto-draft actually uses is `identity`, not `score >= t`. Both are scored here against
  // the same labels so neither can be quoted for the other.
  //
  // The EVALUABLE count is printed first and is not decoration: identity keys on a discriminating
  // runner or an external surface, and a pair with neither on both sides cannot exercise it at all.
  // Measured on the first 54 proxy labels, only 8 of 41 resolvable pairs could — every `same` label
  // was harness self-work whose only runners are `repo-selftest` and `script`, which every session
  // in this repo runs. A 0% on that set would mean "untestable here", never "does not work".
  const all = [...train, ...holdout];
  const identityOf = (p) => signaturesMatch(index.get(p.a), index.get(p.b));
  const canFire = (p) => {
    const a = signatureOf(index.get(p.a)); const b = signatureOf(index.get(p.b));
    return (a.discriminatingSinks.length && b.discriminatingSinks.length)
      || (a.surfaceSet.length && b.surfaceSet.length);
  };
  const evaluable = all.filter(canFire);
  console.log(`\nidentity (procedure-signature.mjs) vs score, over all ${all.length} resolvable labelled pair(s):`);
  console.log(`  identity-EVALUABLE pairs: ${evaluable.length}/${all.length} — a pair needs a discriminating`);
  console.log('  runner or an external surface on BOTH sides for the rule to be able to fire at all.');
  if (!evaluable.length) {
    console.log('  NO pair can exercise identity. Nothing below measures it; label pairs that can.');
  }
  const rules = [
    ['score >= 0.27 (frozen)', (p) => scoreOf(p) >= SIMILARITY_THRESHOLD],
    ['score >= 0.42', (p) => scoreOf(p) >= 0.42],
    ['score >= 0.50', (p) => scoreOf(p) >= 0.50],
    ['identity', (p) => identityOf(p).ok],
    ['identity AND score >= 0.27', (p) => identityOf(p).ok && scoreOf(p) >= SIMILARITY_THRESHOLD],
  ];
  for (const [name, predicate] of rules) {
    const r = scoreAgainstLabels(all, (p) => (predicate(p) ? 1 : 0), 1);
    console.log(`  ${name.padEnd(26)} precision ${pct(r.precision).padStart(6)}  recall ${pct(r.recall).padStart(6)}`
      + `  (tp ${r.tp} fp ${r.fp} fn ${r.fn} tn ${r.tn})`);
  }
  const clauses = {};
  for (const p of all) {
    const m = identityOf(p);
    if (m.ok) clauses[`${m.clause}/${p.label}`] = (clauses[`${m.clause}/${p.label}`] || 0) + 1;
  }
  console.log(`  identity hits by clause/label: ${Object.entries(clauses).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}`);

  // The same rules on the EVALUABLE subset only — the honest denominator for identity. A rate over
  // pairs the rule structurally cannot fire on measures the label set, not the rule.
  if (evaluable.length) {
    const sameInEvaluable = evaluable.filter((p) => p.label === 'same').length;
    console.log(`\n  on the ${evaluable.length} identity-EVALUABLE pair(s) (${sameInEvaluable} labelled same):`);
    for (const [name, predicate] of rules) {
      const r = scoreAgainstLabels(evaluable, (p) => (predicate(p) ? 1 : 0), 1);
      console.log(`    ${name.padEnd(26)} precision ${pct(r.precision).padStart(6)}  recall ${pct(r.recall).padStart(6)}`
        + `  (tp ${r.tp} fp ${r.fp} fn ${r.fn} tn ${r.tn})`);
    }
    if (evaluable.length < 10 || sameInEvaluable < 3) {
      console.log('    ! too small to be a rate. These are observations, not a precision, and the');
      console.log("    ! auto-draft go line is not met by them. `pairs --disagreement` lists pairs worth labelling.");
    }
  }

  // ADVISORY third instrument: mutation-phase TF-IDF cosine. Reported, never gated on.
  // See mutation-similarity.mjs for what it reads and the measurements behind it.
  {
    const windows = [];
    for (const m of index.values()) {
      const s = sessions.get(m.sessionId);
      if (s && m.startStep != null) windows.push({ motifId: m.motifId, steps: s.steps.slice(m.startStep, m.endStep + 1) });
    }
    // Three variants, re-scored every labelling round: base (no layer tokens), base+layer
    // grammar, and intersection-masked cosine. The masked line is a COHERENCE diagnostic and is
    // expected NOT to discriminate — masking removes exactly the disagreeing evidence — so it is
    // reported to keep that expectation measured, never to be adopted as a score.
    const layered = buildMutationVectors(windows).vectors;
    const base = buildMutationVectors(windows, { tokenFilter: (t) => !t.startsWith('layer:') && !t.startsWith('repo:') }).vectors;
    const samePairs = all.filter((p) => p.label === 'same');
    const notPairs = all.filter((p) => p.label !== 'same');
    if (samePairs.length && notPairs.length) {
      const auc = (score) => {
        let wins = 0; let ties = 0;
        for (const s of samePairs) for (const nn of notPairs) {
          const a = score(s); const b = score(nn);
          if (a > b) wins += 1; else if (a === b) ties += 1;
        }
        return (wins + ties / 2) / (samePairs.length * notPairs.length);
      };
      console.log(`\nADVISORY — mutation-phase TF-IDF cosine (mutation-similarity.mjs), gates NOTHING:`);
      console.log(`  AUC same-vs-not over all ${all.length} resolvable pair(s):`);
      console.log(`    base (mutation cosine)        ${auc((p) => mutationCosine(base.get(p.a), base.get(p.b))).toFixed(3)}`);
      console.log(`    base + layer/repo grammar     ${auc((p) => mutationCosine(layered.get(p.a), layered.get(p.b))).toFixed(3)}`);
      console.log(`    masked cosine (coherence)     ${auc((p) => maskedCosine(base.get(p.a), base.get(p.b))).toFixed(3)}  ! diagnostic — inflates every pair, expected NOT to discriminate`);
      console.log('  It scores what a window CHANGED AND RAN and ignores what it read — the discovery');
      console.log('  phase measured BELOW chance (AUC 0.449) on this label set. No threshold exists for');
      console.log('  this instrument; it is re-scored here every labelling round so human labels can');
      console.log('  decide whether it earns a place in the blend.');
    }
  }

  const h = scoreAgainstLabels(holdout, scoreOf, SIMILARITY_THRESHOLD);
  console.log(`\nHOLD-OUT at the frozen threshold ${SIMILARITY_THRESHOLD} (n=${h.n}):`);
  console.log(`  precision ${pct(h.precision)}   recall ${pct(h.recall)}   f1 ${pct(h.f1)}`);
  console.log(`  tp ${h.tp}  fp ${h.fp}  fn ${h.fn}  tn ${h.tn}`);
  if (h.n < 10) {
    console.log(`  ! n=${h.n} is too small to be a rate. Report it as an observation, not a precision.`);
  }
  if (status.proxyLabelled) {
    const proxyHoldout = holdout.filter((p) => isProxyLabeller(p.by)).length;
    if (proxyHoldout) {
      console.log(`  ! ${proxyHoldout} of these ${h.n} hold-out label(s) are PROXY labels, not human ones.`);
      console.log('    This figure is PROVISIONAL: it says the metric agrees with a model that read the');
      console.log('    same windows, not that the threshold matches human judgement. Confirm them with');
      console.log('    `label ... --by human` before quoting it as the motif calibration.');
    }
  }
}

function takeFlag(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return { value: null, rest: argv };
  return { value: argv[i + 1], rest: [...argv.slice(0, i), ...argv.slice(i + 2)] };
}

const [cmd, ...argv] = process.argv.slice(2);
if (cmd === 'label') {
  const { value: by, rest } = takeFlag(argv, '--by');
  const [a, b, label, ...note] = rest;
  recordLabel({ a, b, label, by: by || 'human', note: note.join(' ') });
  console.log(`labelled ${a} ~ ${b} as ${label} (by: ${by || 'human'})`);
  if (isProxyLabeller(by)) {
    console.log('  ! recorded as a PROXY label — it is not the human judgement the hold-out tests for.');
  }
} else if (cmd === 'show') {
  await showMotif(argv[0]);
} else if (cmd === 'pairs') {
  const { value: nRaw, rest } = takeFlag(argv, '--n');
  await listPairs(nRaw ? Number(nRaw) : 20, {
    showScores: rest.includes('--show-scores'),
    anySplit: rest.includes('--any-split'),
    disagreement: rest.includes('--disagreement'),
    evaluableOnly: rest.includes('--evaluable'),
  });
} else {
  await report();
}
