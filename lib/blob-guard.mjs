/**
 * blob-guard.mjs — is this cluster ONE procedure, or a blob that grouped on generic shape?
 *
 * A STRATEGY REGISTRY, selected by `clustering.preAuthor.blobStrategy` and switchable from the
 * Settings page. Every verdict names the strategy that produced it, so comparing strategies on the
 * same corpus is a measurement rather than an argument.
 *
 * The strategies implement the top recommendations of docs/cohesion-research.md (2026-08-24), a
 * literature survey run after the original gate broke. Two of its findings shape everything here:
 *
 *  1. **The signal was the boilerplate.** Scored against 55 blind-labelled pairs, discrimination
 *     IMPROVES as high-document-frequency process vocabulary is removed and collapses as it is
 *     kept — because "both windows say `npm selftest test run`" predicts `same` only because the
 *     corpus is one project. That is precisely the project-blob signal this gate exists to refuse
 *     (Goeman & Bühlmann 2007's competitive-null contamination, live). So every content-based
 *     strategy runs behind a corpus document-frequency stoplist.
 *  2. **No measure separates the classes** — best AUC 0.845 with fully overlapping ranges. A
 *     two-valued gate over a non-separating score is guaranteed to refuse real work, and did. So
 *     verdicts here are THREE-valued: coherent / incoherent / unmeasurable, and the gate maps
 *     unmeasurable to a WARNING, never a block. "Not measured" must not render as "measured and
 *     fine" — and equally must not render as "measured and bad".
 *
 * Every strategy receives one member per DISTINCT SESSION (the caller reduces) and returns
 * `{ pass: true|false|null, detail, measured }`. `pass: null` is UNMEASURED.
 */

import { jaccard } from './cluster-intent.mjs';

// ─── shared plumbing ───────────────────────────────────────────────────────────────────────────

/**
 * The document for one member: its SUMMARY terms, falling back to prompt terms only when no
 * summary exists. Measured (research §2.3): scoring the summary instead of the prompt∪summary
 * union moves AUC 0.757 → 0.832 — the unbounded prompt bag (up to 498 terms against the summary's
 * 55) drowns the signal. The fallback is stated in the verdict, not silent.
 */
function docOf(member) {
  if (member.summaryTerms?.size) return { terms: member.summaryTerms, source: 'summary' };
  if (member.terms?.size) return { terms: member.terms, source: 'prompt' };
  return { terms: new Set(), source: 'none' };
}

/**
 * Corpus document frequency, and the boilerplate cut.
 *
 * `content(A)` keeps only terms appearing in at most ceil(10% · N) of the pool's windows. The 10%
 * cut is where the non-confounded signal peaked in the research's sweep (AUC 0.675, vs 0.597 at 8%
 * and 0.621 at 15%); it is a policy constant with its measurement attached, the same way
 * SIMILARITY_THRESHOLD carries its own. Corpus-relative BY DESIGN — the stoplist moves as the
 * corpus does — so verdicts record N and the cut, letting a reader re-derive the call.
 */
function dfIndex(windowPool) {
  const df = new Map();
  const docs = [];
  for (const w of windowPool) {
    const d = docOf(w).terms;
    docs.push(d);
    for (const t of d) df.set(t, (df.get(t) || 0) + 1);
  }
  const n = docs.length;
  return { df, n, cut: Math.ceil(0.10 * n), vocabulary: df.size };
}

const contentOf = (terms, index) => {
  const out = new Set();
  for (const t of terms) if ((index.df.get(t) || 0) <= index.cut) out.add(t);
  return out;
};

function mean(xs) { return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null; }

/** log Γ — Lanczos approximation, enough digits for hypergeometric tails at this scale. */
function lgamma(x) {
  const g = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = 0.99999999999980993;
  const t = x + 7.5;
  for (let i = 0; i < g.length; i++) a += g[i] / (x + i + 1);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
const lchoose = (n, k) => (k < 0 || k > n ? -Infinity : lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1));

/** P(X >= k), X ~ Hypergeometric(V, |A|, |B|): the chance two random vocabularies of these sizes
 *  share at least k terms. Summed in log space; exact, closed-form, microseconds. */
function hypergeomTail(k, V, a, b) {
  if (k <= 0) return 1;
  let p = 0;
  const hi = Math.min(a, b);
  const denom = lchoose(V, b);
  for (let x = k; x <= hi; x++) {
    p += Math.exp(lchoose(a, x) + lchoose(V - a, b - x) - denom);
  }
  return Math.min(1, p);
}

// ─── Strategies ────────────────────────────────────────────────────────────────────────────────

/**
 * Rec. 1 — containment over content vocabulary, min-aggregated, three-valued. THE DEFAULT.
 *
 * Per pair: the content sets' overlap coefficient — Tversky (α,β)=(1,0) oriented so the longer
 * side's residue is free (Tversky 1977; Broder 1997), which is what the literature prescribes for
 * |A| ≫ |B|. Aggregated with MIN over pairs (complete linkage): the conservative choice for an
 * admission test, and the one that catches chaining — A–B and B–C strong with A–C weak is a
 * bridge, not a procedure. min/mean/max are all reported because at n=2 they are one number, and
 * showing that beats dressing one pairwise score up as an average.
 *
 * Measured AUC on the labelled pairs: 0.832 (vs 0.757 for the same statistic over prompt∪summary).
 */
function containment(members, opts) {
  const { windowPool = null, minContainment = 0 } = opts;
  if (!windowPool?.length) {
    return { pass: null, detail: 'containment needs the pool of all windows to tell common words from specific ones. UNMEASURED, not passed', measured: {} };
  }
  const index = dfIndex(windowPool);
  const docs = members.map((m) => ({ m, ...docOf(m) }));
  const empty = docs.filter((d) => !contentOf(d.terms, index).size);
  if (empty.length) {
    return {
      pass: null,
      detail: `${empty.length} of ${members.length} member(s) have no specific words left once common `
        + `words are removed (df <= ${index.cut} of ${index.n} windows), so the text gives no evidence either way. `
        + 'UNMEASURED: short summaries and different procedures look the same here, so this is not '
        + 'a verdict.',
      measured: { n: index.n, dfCut: index.cut },
    };
  }

  const scores = [];
  let sharedByAll = null;
  for (let i = 0; i < docs.length; i++) {
    const a = contentOf(docs[i].terms, index);
    sharedByAll = sharedByAll === null ? new Set(a) : new Set([...sharedByAll].filter((t) => a.has(t)));
    for (let j = i + 1; j < docs.length; j++) {
      const b = contentOf(docs[j].terms, index);
      let inter = 0; for (const t of a) if (b.has(t)) inter += 1;
      scores.push(inter / Math.min(a.size, b.size));
    }
  }
  const lo = Math.min(...scores); const hi = Math.max(...scores); const mid = mean(scores);
  const sources = [...new Set(docs.map((d) => d.source))].join('+');
  const sharedList = [...(sharedByAll || [])].slice(0, 6)
    .map((t) => `${t} (df ${index.df.get(t) || 0}/${index.n})`).join(', ');
  const pass = lo > minContainment || (minContainment === 0 && lo > 0);

  return {
    pass,
    detail: pass
      ? `all ${members.length} session(s) share specific words${sharedList ? `: ${sharedList}` : ' pairwise'} `
        + `· containment min/mean/max ${lo.toFixed(2)}/${mid.toFixed(2)}/${hi.toFixed(2)} over ${scores.length} pair(s)`
        + `${scores.length === 1 ? ' (with 2 sessions those three are the same number)' : ''} · scored on ${sources} terms, with common words (df > ${index.cut}/${index.n}) removed`
      : `one pair shares no specific word, though both sides have some `
        + `· containment min/mean/max ${lo.toFixed(2)}/${mid.toFixed(2)}/${hi.toFixed(2)} `
        + `· the words they do share are boilerplate (df > ${index.cut}/${index.n}) that shows up across the tooling and says nothing about a procedure`,
    measured: { min: lo, mean: mid, max: hi, pairs: scores.length, dfCut: index.cut, n: index.n, sources },
  };
}

/**
 * Rec. 2 — Fisher-exact surprise: is sharing this many content terms more than chance?
 *
 * Per pair, p = P(X >= |A∩B|) under Hypergeometric(V, |A|, |B|) — Dunning 1993's small-count
 * argument, in the Fisher form Sheridan & al. argue for SMALL collections, which N≈119 is. The
 * best single measure the research tested: AUC 0.845. Runs behind the same df stoplist (without it,
 * LLR over-trusts frequent generic pairs — the mirror image of PMI's rarity bias).
 *
 * The verdict uses the WORST pair (max p, complete-linkage analogy — the aggregation is ours, the
 * literature only defines the pairwise statistic, and the detail says so). p is reported, never
 * hidden behind the boolean: at these sizes the p-distribution is highly discrete.
 */
function fisherSurprise(members, opts) {
  const { windowPool = null, alphaCoherent = 0.05, alphaIncoherent = 0.5 } = opts;
  if (!windowPool?.length) {
    return { pass: null, detail: 'fisher-surprise needs the pool of all windows to count words. UNMEASURED, not passed', measured: {} };
  }
  const index = dfIndex(windowPool);
  const docs = members.map((m) => contentOf(docOf(m).terms, index));
  if (docs.some((d) => !d.size)) {
    return {
      pass: null,
      detail: `a member has no specific words left once common words are removed (df <= ${index.cut}/${index.n}). UNMEASURED, not passed`,
      measured: { n: index.n, dfCut: index.cut },
    };
  }
  let worst = { p: 0, k: null, a: 0, b: 0 };
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      let k = 0; for (const t of docs[i]) if (docs[j].has(t)) k += 1;
      const p = hypergeomTail(k, Math.max(index.vocabulary, docs[i].size + docs[j].size), docs[i].size, docs[j].size);
      if (p > worst.p) worst = { p, k, a: docs[i].size, b: docs[j].size };
    }
  }
  const surprise = worst.p > 0 ? -Math.log10(worst.p) : Infinity;
  if (worst.p <= alphaCoherent) {
    return {
      pass: true,
      detail: `every pair shares more specific words than chance would give. Worst pair: `
        + `${worst.k} shared of |A|=${worst.a}, |B|=${worst.b} from a ${index.vocabulary}-term corpus vocabulary `
        + `(p = ${worst.p.toExponential(2)}, surprise ${surprise.toFixed(1)})`,
      measured: { worstP: worst.p, surprise, vocabulary: index.vocabulary, dfCut: index.cut },
    };
  }
  if (worst.p > alphaIncoherent) {
    return {
      pass: false,
      detail: `this little overlap is what chance gives. Worst pair: ${worst.k} shared specific `
        + `word(s) of |A|=${worst.a}, |B|=${worst.b} (p = ${worst.p.toFixed(2)}). That is no sign of a shared procedure.`,
      measured: { worstP: worst.p, surprise, vocabulary: index.vocabulary, dfCut: index.cut },
    };
  }
  return {
    pass: null,
    detail: `the shared words are neither clearly more than chance nor clearly chance. The worst pair's `
      + `p = ${worst.p.toFixed(3)} is between ${alphaCoherent} and ${alphaIncoherent}, so this is not evidence either way. `
      + 'With this few sessions p-values move in big steps, and a hard cutoff would invent a verdict.',
    measured: { worstP: worst.p, surprise, vocabulary: index.vocabulary, dfCut: index.cut },
  };
}

/**
 * Rec. 3 — the null-model percentile, DEMOTED to a reporting-first strategy and rebuilt to the
 * literature's form.
 *
 * Documented failure, measured at cluster grain: it ranked the harness-self-work blob at the
 * 100th percentile of its null — the members "cohere" on `npm selftest test run`, boilerplate the
 * whole corpus shares — while ranking a genuine vitest cluster 42nd. A percentile is a monotone
 * rank transform of its score (it cannot change AUC: 0.755 vs 0.757 measured) and inherits every
 * defect the score has. Its remaining value is INTERPRETABILITY: "higher than 96% of random
 * same-size groups from your own corpus" is a sentence a reviewer can argue with.
 *
 * Rebuilt per the survey: the pairwise null is ENUMERATED exactly over every cross-session pair in
 * the pool (no seed, no sampling error — 7,021 pairs in milliseconds), and the p-value uses
 * (r+1)/(B+1) (Phipson & Smyth 2010), which can never report an exact zero. The pool is NOT
 * stratified by repo/session composition, and the verdict says so — the competitive null is
 * calibrated by its pool, and this pool is 13 sessions in essentially one repo.
 */
function nullPercentile(members, opts) {
  const { windowPool = null, nullPercentileBar = 60 } = opts;
  const overlap = (a, b) => {
    if (!a?.size || !b?.size) return null;
    let i = 0; for (const t of a) if (b.has(t)) i += 1;
    return i / Math.min(a.size, b.size);
  };
  const docs = members.map((m) => docOf(m).terms);
  const obsScores = [];
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const v = overlap(docs[i], docs[j]);
      if (v !== null) obsScores.push(v);
    }
  }
  if (!obsScores.length) {
    return { pass: null, detail: 'no pair has any words to compare. Cohesion UNMEASURED, not passed', measured: {} };
  }
  if (!windowPool || windowPool.length < members.length * 3) {
    return {
      pass: null,
      detail: `null-percentile needs a bigger pool of windows (have ${windowPool?.length ?? 0}). UNMEASURED, not passed`,
      measured: {},
    };
  }
  const observed = Math.min(...obsScores);
  // The EXACT pairwise null: every cross-session pair in the pool, enumerated.
  const nulls = [];
  for (let i = 0; i < windowPool.length; i++) {
    for (let j = i + 1; j < windowPool.length; j++) {
      if (windowPool[i].sessionId === windowPool[j].sessionId) continue;
      const v = overlap(docOf(windowPool[i]).terms, docOf(windowPool[j]).terms);
      if (v !== null) nulls.push(v);
    }
  }
  if (nulls.length < 30) {
    return { pass: null, detail: 'cannot build the comparison set: too few pool pairs have any words', measured: {} };
  }
  const r = nulls.filter((v) => v >= observed).length;
  const p = (r + 1) / (nulls.length + 1);
  const percentile = 100 * (1 - p);
  const pass = percentile >= nullPercentileBar;
  return {
    pass,
    detail: `the weakest pair's overlap (${observed.toFixed(3)}) beats ${percentile.toFixed(0)}% of the `
      + `${nulls.length} pairs from different sessions in the corpus (every pair counted, p = ${p.toFixed(4)}; bar ${nullPercentileBar}th). `
      + 'Caveats: the pool is not balanced by repo (13 sessions, nearly all one repo), and a percentile '
      + 'has every flaw of the score under it. When measured, it ranked a blob of boilerplate at the '
      + '100th percentile. Prefer containment or fisher-surprise for the verdict.',
    measured: { observed, percentile, p, nullPairs: nulls.length },
  };
}

/** The original absolute bars — KNOWN-MISCALIBRATED for per-turn prompts, kept as the baseline
 *  alternatives are compared against. */
function absolute(members, opts) {
  const { minPromptCohesion = 0.10, minPromptOverlap = 0.30 } = opts;
  const js = []; const os = [];
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      const a = members[i].terms; const b = members[j].terms;
      if (!a?.size || !b?.size) continue;
      js.push(jaccard(a, b));
      let shared = 0; for (const t of a) if (b.has(t)) shared += 1;
      os.push(shared / Math.min(a.size, b.size));
    }
  }
  const j = mean(js); const o = mean(os);
  if (j === null) {
    return { pass: null, detail: 'no prompts were recorded for these sessions. Cohesion UNMEASURED, not passed', measured: {} };
  }
  const pass = j >= minPromptCohesion || o >= minPromptOverlap;
  return {
    pass,
    detail: `prompt cohesion jaccard ${j.toFixed(3)} · overlap ${o.toFixed(3)}`
      + (pass ? '' : `, below both bars (jaccard ${minPromptCohesion} / overlap ${minPromptOverlap})`
        + '. Caution: these bars were tuned on the first prompt of each session and fit later prompts poorly'),
    measured: { jaccard: j, overlap: o },
  };
}

// ─── Registry ─────────────────────────────────────────────────────────────────────────────────

export const BLOB_STRATEGIES = {
  containment: {
    fn: containment,
    label: 'Content containment (research rec. 1)',
    description: 'Overlap of SUMMARY vocabulary after removing corpus boilerplate (df > 10% of '
      + 'windows), min-aggregated, three-valued. AUC 0.832 on the labelled pairs. Blocks only when '
      + 'members have content vocabulary and share none; terse summaries are UNMEASURED, not guilty.',
  },
  'fisher-surprise': {
    fn: fisherSurprise,
    label: 'Fisher-exact surprise (research rec. 2)',
    description: 'Is the shared content vocabulary more than chance would produce at these sizes? '
      + 'Hypergeometric tail per pair, worst pair decides. Best single measure tested (AUC 0.845). '
      + 'Answers the one-shared-word case with a p-value instead of a guess.',
  },
  'null-percentile': {
    fn: nullPercentile,
    label: 'Null-model percentile (research rec. 3 — reporting scale)',
    description: 'Cohesion vs every cross-session pair in the corpus, exactly enumerated. '
      + 'DOCUMENTED FAILURE: ranks boilerplate blobs at the top because the corpus IS the '
      + 'boilerplate; kept for its interpretable percentile, not for verdicts.',
  },
  absolute: {
    fn: absolute,
    label: 'Absolute bars (legacy)',
    description: 'The original fixed thresholds (jaccard 0.10 / overlap 0.30). KNOWN-MISCALIBRATED '
      + 'for per-turn prompts — kept as the baseline alternatives are compared against.',
  },
};

export const DEFAULT_BLOB_STRATEGY = 'containment';

export function blobStrategy(config) {
  const name = config?.clustering?.preAuthor?.blobStrategy ?? DEFAULT_BLOB_STRATEGY;
  if (!BLOB_STRATEGIES[name]) {
    return { name: DEFAULT_BLOB_STRATEGY, ...BLOB_STRATEGIES[DEFAULT_BLOB_STRATEGY], misconfigured: name };
  }
  return { name, ...BLOB_STRATEGIES[name] };
}

/**
 * Run the configured strategy over one cluster's independent members.
 *
 * The shared-ticket rescue outranks every strategy: members sharing a ticket key were demonstrably
 * asked about the same thing, whatever any vocabulary measure says.
 */
export function assessBlob(members, opts = {}) {
  const strategy = opts.strategy ?? blobStrategy(opts.config);
  if (members.length < 2) {
    return { strategy: strategy.name, pass: null, detail: 'a single member has nothing to compare with', measured: {} };
  }
  const sharedTickets = members
    .map((m) => new Set(m.tickets || []))
    .reduce((acc, s) => new Set([...acc].filter((t) => s.has(t))));
  if (sharedTickets.size > 0) {
    return {
      strategy: strategy.name,
      pass: true,
      detail: `shared ticket ${[...sharedTickets].join(', ')}, so the members were asked about the same thing`,
      measured: { sharedTickets: [...sharedTickets] },
    };
  }
  const verdict = strategy.fn(members, opts);
  return {
    strategy: strategy.name,
    ...verdict,
    ...(strategy.misconfigured
      ? { detail: `(the configured strategy "${strategy.misconfigured}" is unknown, so ${strategy.name} was used) ${verdict.detail}` }
      : {}),
  };
}
