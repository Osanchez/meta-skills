# Cluster cohesion for the `not-a-blob` gate — literature survey and measurement

Research only. Nothing in the source repo was modified. Every number attributed to
"measured" below was produced read-only from `state/` by scripts in this
scratchpad (`eval-measures.mjs`, `eval-null.mjs`, `eval-ops.mjs`, `eval-exact.mjs`,
`eval-boiler.mjs`, `eval-clusters.mjs`, `eval-final.mjs`).

---

## 0. Two things the brief did not know, and they change the answer

### 0.1 There IS a labelled evaluation set

`state/motif-labels.json` holds **55 labelled motif pairs** — 15 `same`,
15 `related`, 25 `unrelated`, provenance `model:claude-opus-5(blind)`, facet fingerprint
`writeDirs+verificationSink+integrationSurface+transitions+terms@v1`. The steering note saying
"0 labelled motif pairs as of 2026-08-23" is one day stale. This is model-labelled, not human gold,
but it is enough to score any candidate measure at pair grain — and `bench/calibrate-motifs.mjs`
already exists to consume it. **No replacement for the current gate should ship without being run
against these 55 pairs first.**

Two leakage caveats, from `bench/calibrate-motifs.mjs:72` (`evidence()`), which shows the labeller
(a) the **session prompt verbatim** and (b) the first 14 step command lines:

- a measure over **prompt terms** is scored partly against its own input;
- a measure over **summary terms** is confounded through the commands — the summary says "ran
  `npm run ms:selftest`" *because* the step line said it, and the labeller read that step line.

Every AUC below is therefore an upper bound, not an unbiased estimate. Say so wherever it is quoted.

### 0.2 On this corpus, cohesion is anti-correlated with what the gate wants

The single most important measurement. Scoring the 10 live multi-session clusters in
`state/clusters/snapshot-motif-2026-08-24T01-17-50-035Z-00001.json`:

- the cluster that **every** lexical cohesion measure ranks **highest** is the n=4
  `.ai-shared/metaskills :: node <script>+npm run ai…` harness-self-work blob, at the **100th
  percentile** of a size-matched null. Its shared-by-all vocabulary is
  `npm(33) selftest(35) test(43) run(53) ran(68)` — five process boilerplate tokens and nothing else;
- the `npx vitest run` cluster — the family the steering names as the one promote-worthy candidate —
  ranks **last**, mean-pairwise summary Jaccard **0.027**, **42nd percentile**.

So the failure the brief describes ("legitimate clusters score 0.007–0.060") is not a threshold that
drifted. It is a measure that, on this corpus, orders the clusters roughly backwards. Recalibrating
the threshold — to an absolute number, a percentile, or anything else monotone in the same score —
cannot fix an ordering problem. That constrains the recommendations more than any constraint in the
brief.

---

## 1. Survey table

Cost is per whole-corpus pass (119 windows, ~9–10 multi-session clusters), against the ~2 s budget.
"Measured" figures are AUC(same vs unrelated) on the 55 labelled pairs.

| # | Technique | Source | Maps to this problem as | Small-n (2..6) suitability | Cost | Verdict |
|---|---|---|---|---|---|---|
| **Set-similarity coefficients** |
| 1 | Jaccard | Jaccard 1901 | current gate, `MIN_PROMPT_COHESION` | Defined at n=2; union denominator punishes the measured 16:1 length asymmetry | negligible | **Measured 0.757** (prompt∪summary), **0.839** (summary only). Keep as the *stricter of two*, not as the only test |
| 2 | Sørensen–Dice | Dice 1945; Sørensen 1948 | drop-in for #1 | monotone in Jaccard ⇒ identical ranking | negligible | **Measured 0.757 — identical AUC to Jaccard by construction.** No reason to switch |
| 3 | Overlap / Szymkiewicz–Simpson | — | current gate, `MIN_PROMPT_OVERLAP` | invariant to asymmetry, which is why it was added | negligible | **Measured 0.704 — WORSE than Jaccard here.** A 2-term prompt sharing one generic word scores 1.00. Retain only as the rescue leg it already is |
| 4 | **Tversky index** | Tversky 1977, *Psych. Review* 84(4):327–352 | the general family #1–#3 are α,β special cases of; his own argument is that similarity between a *variant* and a *prototype* is legitimately **asymmetric** — exactly the 2-word-prompt vs 66-term-handoff shape | good; one dial instead of two coefficients | negligible | **Recommended (see Rec. 1).** `S = \|A∩B\| / (\|A∩B\| + α\|A\B\| + β\|B\A\|)` |
| 5 | Containment / resemblance | Broder 1997, *Compression & Complexity of Sequences* | independent re-derivation of Tversky(1,0) for "one document is much shorter than the other" | good | negligible | Same as #4; cite for the engineering precedent |
| 6 | Soft cardinality | Jiménez, Becerra, Gelbukh 2012, *SEM/SemEval | `\|A\|'` generalized by intra-set similarity; α-dial continuously between Dice and overlap | designed for short text | O(k²) per doc, trivial | **Fails the constraints in spirit.** α, bias and p were hill-climbed against labelled STS data (α ranged 0.32–0.88 across their 8 sets). With no labels the only honest setting is the no-effect default, which reduces it to Dice |
| 7 | Character n-grams | Cavnar & Trenkle 1994; Kondrak 2005, SPIRE | fuzzy term matching | poor at the 2-word end — too few characters for a stable profile | cheap | Not worth it; terms are already normalized and stemming-free matching is not the failure mode |
| 8 | Word Mover's Distance | Kusner et al. 2015 | — | — | — | **Fails constraint 1** — needs embeddings |
| **Term weighting** |
| 9 | IDF / TF-IDF | Spärck Jones 1972, *J. Documentation* 28(1) | weight shared terms by rarity | measured: 1 term with df ≥ N/2, so the negative-IDF hazard is nearly absent; but at N=119 df is a small integer and IDF is **coarsely quantized** (Lee 2007, arXiv:0705.1161) | negligible | **Measured: it does not help.** idf-Jaccard 0.763 vs Jaccard 0.757 on prompt∪summary; **0.827 vs 0.839 on summary only — worse.** See §3, the confound |
| 10 | BM25 | Robertson & Walker 1994, SIGIR; Robertson & Zaragoza 2009, *FnT IR* 3(4) | saturating TF + length norm | terms appear 0 or 1 times in a 35-term summary, so TF saturation is a no-op | negligible | **Fails on value, not cost.** Adds `k1`,`b` knobs with no data to tune them. Use the Lucene `log(1+x)` IDF form if IDF is used at all |
| 11 | Generalized/weighted Jaccard (Ruzicka) | — | IDF into a Jaccard shape | fine | negligible | Subsumed by #9's verdict |
| **Significance of shared vocabulary** |
| 12 | **Log-likelihood ratio** | **Dunning 1993, *Computational Linguistics* 19(1):61–74** | surprise of a shared term, from counts alone. Dunning names *this* asymmetry as the motivating case: "n1 < n2 and k1/n1 > k2/n2 is exactly the case of most interest". Validated on a **31,777-word** corpus — the only measure surveyed whose validation is at *this* scale | **best in the survey.** Explicitly replaces χ²/normal approximations *because* they break at small counts (99.6% of his bigrams fell outside χ²'s applicability) | closed form | **Recommended (Rec. 2)** |
| 13 | **Hypergeometric / Fisher exact on shared vocabulary** | Sheridan & Onsjö, arXiv:2002.11844; Sheridan, Ahmed & Farooque, *The American Statistician* (arXiv:2507.15742) | `P(X ≥ k)`, `X ~ Hypergeom(V, \|A\|, \|B\|)` — the *analytic* form of the size-matched permutation null | exact; no asymptotics; the 2507 paper argues it specifically for **small collections** where IDF approximations become unreliable | closed form, ~µs | **Measured AUC 0.845 — best single measure tested.** Recommended (Rec. 2) |
| **Null models / permutation** |
| 14 | **Permutation percentile vs random same-size groups** (the prototype) | Davison & Hinkley 1997; **Phipson & Smyth 2010**, *SAGMB* 9(1):39 | the prototype under evaluation | works at any n | 4,000 draws × 10 clusters ≈ ms | **Measured, and the news is mixed — see Rec. 3.** Unconditioned it adds *nothing* (0.755 vs 0.757); size-matched it adds +0.06 (0.819); on summary-only bags it adds nothing again (0.837 vs 0.839) |
| 15 | Competitive vs self-contained null | **Goeman & Bühlmann 2007**, *Bioinformatics* 23(8):980–987; CAMERA (Wu & Smyth 2012, *NAR*); GSEA-InContext | "a random group of the same size from the corpus" is the **competitive null**, and its calibration depends on the pool's composition | — | — | **This is the named failure of the prototype.** With 13 sessions almost all in one repo, the pool is contaminated; measured consequence in §4 |
| 16 | Gap statistic | Tibshirani, Walther, Hastie 2001, *JRSS-B* 63(2):411–423 | choose *k* for the whole dataset | wrong question; uniform-bounding-box null is meaningless for sparse binary bags | B×recluster, B=500 recommended | **Fails on question and null shape** |
| 17 | SigClust | Liu, Hayes, Nobel, Marron 2008, *JASA* 103(483) | is this one Gaussian or two | HDLSS-shaped, but assumes continuous multivariate normal | eigen-decomposition + MC | **Fails constraint 1–2**: no Gaussian covariance exists for binary word-presence vectors |
| 18 | Clusterwise stability (bootstrap) | **Hennig 2007**, *CSDA* 52:258–271; Ben-Hur, Elisseeff & Guyon 2002, PSB; von Luxburg 2010 | resample, recluster, mean Jaccard of the cluster against its best match; ≥ 0.85 = highly stable | conceptually the **best-fitting** classical technique — per-cluster, resampling, bounded, seed-deterministic | published form reclusters the whole corpus per resample × ~100 | **Best inspiration, not directly implementable in budget.** Hennig's own caveat is load-bearing: *stability is not validity* — inflexible methods produce stable garbage |
| 19 | Hopkins statistic | Banerjee & Dave 2004, IEEE FUZZ | clustering *tendency* of a dataset | wrong decision point (pre-clustering), and "uniform over bag-of-words space" is undefined | cheap | **Fails on question** |
| **Cluster validity indices** |
| 20 | Silhouette | Rousseeuw 1987, *JCAM* 20:53–65 | per-member cohesion vs separation | **at n=2, `a(i)` is a single raw distance, not an average** — zero internal degrees of freedom; singleton = 0 by convention, not computation | O(n²) | Descriptive only; attaches no null. Usable as one displayed input, never as the verdict |
| 21 | Dunn index | Dunn 1974, *J. Cybernetics* 4(1) | min-separation / max-diameter | driven entirely by extremal pairs; the most outlier-sensitive of the four | O(n²) | **Fails on noise sensitivity at n=2..6** |
| 22 | Davies–Bouldin | Davies & Bouldin 1979, *IEEE PAMI* 1(2) | partition-level separation | same n=2 degeneracy; partition-level by design | cheap | Wrong shape |
| 23 | Calinski–Harabasz | Caliński & Harabasz 1974, *Comm. Statistics* 3(1) | pseudo-F over a partition | **undefined at k = n (division by zero)**; partition-level | cheap | Wrong tool |
| 24 | Comparative evidence on the above | Milligan & Cooper 1985, *Psychometrika* 50:159–179; Arbelaitz et al. 2013, *Pattern Recognition* 46(1); **Liu et al. 2010, ICDM** | — | Liu et al.'s result is the useful one: **every classical index fails at least one of five basic properties**; only S_Dbw passed all five | — | Do not import a classical index as the verdict |
| **Topic coherence** |
| 25 | UMass coherence | **Mimno, Wallach, Talley, Leenders, McCallum 2011, EMNLP** | `Σ log[(D(v_m,v_l)+1)/D(v_l)]` — the one measure in the literature that is **self-referential by design**, no external corpus | architecturally the exact fit for "no network at gate time" | counting only | **Measured AUC 0.523 — a coin flip.** Independently corroborated: Aletras & Stevenson 2013 measured its human correlation at **−0.39 / +0.34 / −0.40** across three corpora, the worst of everything they tested, diagnosis "sensitive to the size of the collection". **Two independent refutations. Drop it.** |
| 26 | UCI / PMI coherence | Newman, Lau, Grieser, Baldwin 2010, NAACL | mean PMI over word pairs, **Wikipedia sliding window** | — | — | **Fails constraint 1.** Its published performance is inseparable from a 1-billion-word reference corpus |
| 27 | NPMI | Bouma 2009, GSCL; Aletras & Stevenson 2013, IWCS; Lau, Newman, Baldwin 2014, EACL | `PMI(x,y) / −ln p(x,y)`, bounded [−1,1] — attractive for a human-readable scale | validated only against large external corpora | O(\|A\|·\|B\|) per pair | **Measured 0.752 (cross-mean), 0.803 (best-match mean)** — competitive, but see §4: Hoyle et al. 2021 show NPMI *rewards rarity* (ρ ≈ −0.29 against annotator term familiarity), the opposite of the safety property wanted here |
| 28 | C_V | Röder, Both, Hinneburg 2015, WSDM | indirect confirmation over NPMI context vectors | **110-word sliding window** — larger than an entire 35-term summary; degenerates to document co-occurrence | moderate | **Fails on window scale.** Plus Hoyle et al. 2021: same esoteric-favouring bias as NPMI, 20–35% false discovery rate vs human judgement |
| 29 | PMI^k (PMI², PMI³) | Daille 1994; **Role & Nadif 2011, KDIR** | corrects PMI's rare-pair bias: `PMI²= log[p(a,b)²/(p(a)p(b))]` | Role & Nadif prove **NPMI does *not* reliably correct the bias while PMI² does** (worked example: NPMI still ranks the rare pair higher) | closed form | Worth knowing; but it trades toward generality, which on this corpus means trading toward the boilerplate — the wrong direction (§3) |
| 30 | Coherence at small/short-text scale | **Doogan & Buntine 2021, NAACL**; **Hoyle et al. 2021, NeurIPS** | — | — | — | **The field's own verdict against #25–#28 in this regime.** Doogan & Buntine: coherence measures built for classical LDA-scale corpora "may be incompatible" with short-text/specialised/small collections |
| **Aggregation and inference** |
| 31 | mean vs min vs max pairwise | = average / complete / single linkage | how to reduce C(n,2) pair scores to one number | **at n=2 all three are the same single number** — a "mean" with no spread. Single linkage chains; complete linkage is the conservative choice for an *admission* test | negligible | **Switch the gate from mean to min, and report all three.** See Rec. 1 |
| 32 | Post-selection / selective inference | **Gao, Bien & Witten 2022, *JASA* 119(545):332–342**; Chen & Witten 2023, *JMLR* 24(152) | the cluster was formed by maximizing similarity, then tested for high similarity — the literature calls this **double dipping** | their finding: a classical test here has "extremely inflated Type I error", **and it persists even with two independent datasets** | conditioning is nontrivial | **Cannot be implemented under these constraints** (Gaussian/Euclidean only). Design-discipline value: quantified for this system in §4 |
| 33 | Monte Carlo p-values | Davison & Hinkley 1997; **Phipson & Smyth 2010** | `p = (r+1)/(B+1)`; naive `r/B` is biased down by ~1/B and can report 0, which is never right | resolution floor is `1/(B+1)` | — | **Use `(r+1)/(B+1)`.** Governs the B choice in Rec. 3 |
| 34 | Multiple testing at ~9 clusters | Benjamini & Hochberg 1995, *JRSS-B* 57(1); Holm 1979, *Scand. J. Statistics* 6(2) | 9–10 clusters tested per pass | at m ≈ 9 the two are close; Holm needs no independence assumption, which matters because the clusters share one finite corpus for their nulls | trivial | **BH for a screening gate** (this gate feeds human review); Holm if the verdict ever becomes unreviewable |
| 35 | MST / graph coherence | Phan, Sun, Tay, Han, Li 2019, *IEEE TKDE* (MINTREE) | coherence as connectivity through strong edges rather than all-pairs density | attractive: does not demand every pair be dense, only connectable | trivial at ≤ 60 terms | Interesting, **unvalidated for word-list coherence** — no human-correlation study exists. Would be inventing a measure and self-validating it, which this repo's own rules refuse |

---

## 2. Measurements

### 2.1 Corpus shape

| quantity | value |
|---|---|
| eligible motif windows | 119 |
| distinct real successful sessions | 13 |
| cached window summaries | 252 |
| vocabulary over summary terms | 1,820 |
| summary-term bag size min / med / max | 12 / 35 / 55 |
| prompt ∪ summary bag size min / med / max | 12 / 57 / **498** |
| bag-size asymmetry within a labelled pair, p50 / p90 / max | 1.57 / 13.0 / **16.1** |
| terms with df ≥ N/2 | 1 |
| all-pairs exact null over 119 docs | 7,021 pairs, built in **6 ms** |

The 498-term bag is the whole problem in one number. The summary side is bounded to ~55 by the
summariser's own prompt; the prompt side is unbounded. Jaccard over the union is dominated by
whichever member pasted the most text. This is the textbook Jaccard failure mode for `|A| ≫ |B|`
(Broder 1997), not an implementation bug.

### 2.2 Pair-grain AUC, bag = prompt ∪ summary terms

| measure | AUC(same\|unrel) | AUC(same+rel\|unrel) |
|---|---|---|
| jaccard (current) | 0.757 | 0.753 |
| overlap coefficient (current) | 0.704 | 0.660 |
| dice | 0.757 | 0.753 |
| idf-weighted overlap | 0.725 | 0.669 |
| idf-weighted jaccard | 0.763 | 0.755 |
| idf cosine | 0.800 | 0.739 |
| NPMI cross-mean (UCI-style) | 0.752 | 0.683 |
| NPMI best-match mean | 0.803 | 0.747 |
| **UMass cross-mean** | **0.523** | 0.617 |
| **`motifSimilarity()` — the clusterer's own metric** | **0.672** | 0.604 |
| Fisher/hypergeometric on shared vocabulary (summary only) | **0.845** | 0.824 |
| raw shared-term count (summary only) | **0.863** | 0.853 |

Three immediate consequences:

1. **No measure separates the classes.** Best AUC 0.86, and the ranges overlap completely
   (Jaccard: `same` min 0.019 vs `unrelated` max 0.089). **There is no absolute threshold, in any
   metric tested, that admits the `same` pairs and refuses the `unrelated` ones.** Whatever ships
   must be a screen with a stated error rate, not a separator.
2. **Every text measure beats the clusterer's own similarity (0.672).** The double-dipping worry
   is therefore real but *partial* — text is genuinely additional signal, not a restatement of what
   formed the cluster. Bound it, don't dismiss it: `summaryTerms` (0.20) and `terms` (0.14) are 34%
   of `window-facets.mjs`'s similarity weight.
3. UMass at 0.523 is a coin flip, independently matching Aletras & Stevenson's −0.39/+0.34/−0.40.

### 2.3 The text source matters more than the metric

| text source | n pairs | jaccard | overlap | size-matched null pct |
|---|---|---|---|---|
| prompt ∪ summary | 55 | 0.757 | 0.704 | 0.819 |
| **summary only** | 54 | **0.832** | **0.811** | 0.839 |
| prompt only | 51 | 0.783 | 0.775 | 0.798 |

**Unioning the prompt into the summary destroys signal (0.832 → 0.757).** The cheapest available
improvement in this entire report requires no new statistics at all.

### 2.4 What the null model actually buys

| variant | AUC(same\|unrel) |
|---|---|
| raw jaccard (prompt∪summary) | 0.757 |
| null percentile, **unconditioned** pool | 0.755 |
| null percentile, **size-matched** pool | **0.819** |
| raw jaccard (**summary only**) | 0.839 |
| null percentile, size-matched (**summary only**) | 0.837 |

- **An unconditioned null is a monotone rank transform of the score.** A monotone transform cannot
  change AUC, and did not (0.755 vs 0.757). It buys a *scale* — "88th percentile" instead of
  "0.063" — which is interpretability, not power.
- **Size-matching is where the +0.06 comes from, and only while the inputs are asymmetric.** On
  summary-only bags, already length-comparable, it is worth nothing (0.837 vs 0.839).

**The null model and the summary-only fix are substitutes, not complements.**

Operating points, prompt∪summary:

| gate | threshold | `same` kept | `unrelated` refused |
|---|---|---|---|
| raw jaccard (current shape) | 0.05 | 8/15 (53%) | 19/25 (76%) |
| size-matched null percentile | 0.60 | 12/15 (80%) | 19/25 (76%) |

**Monte-Carlo noise at the prototype's sample count is material.** With B = 400, one pair scored
0.875 / 0.905 / 0.873 / 0.893 / 0.905 across five seeds — spread **0.032**, straddling any
two-decimal threshold. Avoidable entirely: at N = 119 the null can be **enumerated exactly** (all
7,021 pairs, **6 ms**), so there is no RNG, no seed and no sampling error.

---

## 3. The finding that changes the recommendation: the signal IS the boilerplate

The summariser writes in a fixed register. The 20 most common summary terms:

    ran:68 run:53 edited:49 verified:43 test:43 not:38 selftest:35 npm:33 node:29 fix:27
    checked:27 via:26 against:26 wrote:25 before:24 metaskills:23 added:23 ticket-ref:23
    --test:22 skill:22

The terms actually shared by `same` pairs are mostly those — and so are the terms shared by the
`unrelated` pairs that share the most:

    same:      npm(33) run(53) selftest(35) · test(43) wrote(25) edited(49) metaskills(23) node(29) --test(22)
    unrelated: edited(49) ran(68) sync(15) npm(33) run(53) selftest(35) · ran(68) npm(33) run(53)

Suppress boilerplate by document frequency and the discrimination collapses:

| stoplist (drop df above) | vocab kept | AUC(shared count) | `same` with ≥1 shared | `unrelated` with ≥1 shared |
|---|---|---|---|---|
| df > 10 (8% of corpus) | 1768/1820 | 0.597 | 5/15 | 4/25 |
| df > 12 (10%) | 1784/1820 | **0.675** | 8/15 | 4/25 |
| df > 18 (15%) | 1798/1820 | 0.621 | 8/15 | 8/25 |
| df > 24 (20%) | 1806/1820 | 0.749 | 12/15 | 10/25 |
| df > 36 (30%) | 1814/1820 | **0.859** | 15/15 | 15/25 |
| no stoplist | 1820/1820 | 0.863 | — | — |

**The relationship is monotone: the more process boilerplate you keep, the better the measure
scores.** That is the definition of a confound. On this corpus "both summaries say `selftest`"
predicts the `same` label because the corpus is overwhelmingly one project — and that is precisely
the *project-blob* signal the gate exists to refuse.

The honest, non-confounded signal (df ≤ 12) is **AUC 0.675**: `same` pairs share ≥1 content term
8/15 of the time, `unrelated` 4/25. Real, thin, and nothing like a separator.

This is why IDF weighting *lowers* AUC here (0.827 vs 0.839): IDF is doing the right thing and
being punished for it by a contaminated label set.

---

## 4. Cluster-grain verdicts on the live snapshot

10 clusters with ≥ 2 distinct sessions. `null%` = exact size-matched percentile of mean pairwise
summary-term Jaccard against 4,000 size-n random groups.

| n | promptJac | promptOvl | sumJac | null% | bucket |
|---|---|---|---|---|---|
| 4 | 0.098 | 0.245 | 0.133 | **100%** | `.ai-shared/metaskills :: node <script>+npm run ai…` |
| 2 | 0.046 | 0.316 | 0.107 | 96% | `tmp :: no-verify :: jira` |
| 3 | 0.105 | 0.186 | 0.100 | 99% | `no-writes :: node <script>+ai:selftest+ms:selftest` |
| 3 | 0.068 | 0.145 | 0.082 | 97% | `.ai-shared/metaskills :: npm run ai:check…` |
| 2 | 0.063 | 0.161 | 0.060 | 81% | `.ai-shared/metaskills :: node <script>` |
| 2 | 0.036 | 0.129 | 0.047 | 69% | `docker/stack :: no-verify :: container+http` |
| 2 | 0.041 | 0.105 | 0.032 | 51% | `web-app/orders :: no-verify :: container+http+jira` |
| 3 | 0.036 | 0.093 | 0.031 | 40% | `no-writes :: node <script>+ai:selftest+ms:selftest` |
| 2 | 0.028 | 0.057 | 0.029 | 45% | `no-writes :: no-verify :: container` |
| 2 | 0.031 | 0.075 | 0.027 | **42%** | `no-writes :: npx vitest run :: container` |

The prototype's "known blob at the 18th percentile" is presumably one of the two
`no-writes :: node <script>` clusters (40th and 45th here). **The other blob family — harness
self-work — sits at the 99th–100th.** A percentile gate admits it at any threshold that admits
anything. And the `npx vitest` cluster sits last at the 42nd.

(Caveat: this snapshot is 01:17 on 2026-08-24 and the vitest cluster's bucket reads
`dev-tools :: no-writes :: npx vitest run :: container`, not byte-identical to the "web-app
frontend verification, jira+github+container" cluster the steering describes. It is the closest
thing in the snapshot; the exact cluster may post-date it.)

**This is the competitive-null contamination Goeman & Bühlmann (2007) describe, live.** The pool is
13 sessions almost entirely in one repo, so a random same-size group already shares the metaskills
vocabulary; a cluster built from that vocabulary is not distinguishable from the pool, and a cluster
built from an under-represented pocket (`vitest`, `orders`) looks artificially insignificant.
CAMERA (Wu & Smyth 2012) and GSEA-InContext document the same "background contamination" effect and
its fix direction — stratify or condition the resampling pool — which is exactly what a size-matched
pool does for *length* and does *not* do for *project*.

### The same clusters, content terms only (df ≤ 18); "core" = shared by **every** member

| n | core | bucket |
|---|---|---|
| 2 | `posted(10) jira(10) ticket(10) comment(8)` | `tmp :: no-verify :: jira` |
| 2 | `add(18) eval(11)` | `.ai-shared/metaskills :: node <script>` |
| 3 | `harness(8)` | `no-writes :: node <script>+ai:selftest…` |
| 2 | `jira(10)` | `web-app/orders :: container+http+jira` |
| 3 | **(none)** | `no-writes :: node <script>+ai:selftest…` |
| 4 | **(none)** | `.ai-shared/metaskills :: node <script>+npm run ai…` ← **the blob** |
| 3 | **(none)** | `.ai-shared/metaskills :: npm run ai:check…` |
| 2 | **(none)** | `no-writes :: no-verify :: container` |
| 2 | **(none)** | `docker/stack :: no-verify :: container+http` |
| 2 | **(none)** | `no-writes :: npx vitest run :: container` |

**This ordering is the one a human would defend.** The Jira cluster reads as one procedure and its
core says so in words a reader recognises: `posted jira ticket comment`. The n=4 harness blob has
nothing. And the `vitest` cluster also has nothing — which is the honest verdict "**there is no
textual evidence either way**", not "these asked for different things".

---

## 5. Top 3 recommendations

### Rec. 1 — Fix the input and the verdict shape before touching the statistic

**Rank 1 because it is the only change measured to move the ordering rather than the scale.**

Three changes, none of them new mathematics.

**(a) Score the summary, not the union.** For each member, the document is:

```
doc(m) = m.summaryTerms.size ? m.summaryTerms : m.terms      // NOT the union
```

Measured: AUC 0.832 vs 0.757 for the union. `window-summaries.json` is already cached, so this is
free at gate time and satisfies constraint 1 (no LLM call — the summary already exists).

**(b) Suppress process boilerplate by corpus document frequency.** Over all 119 windows:

```
df(t)     = number of windows whose doc contains t
content(A) = { t ∈ A : df(t) ≤ ceil(0.10 · N) }         // N = 119 ⇒ df ≤ 12
```

The 10% cut is where the non-confounded signal peaks (AUC 0.675 vs 0.597 at 8% and 0.621 at 15%).
State it as a policy constant with the measurement attached, the way `SIMILARITY_THRESHOLD` is.

**(c) Score with Tversky, aggregate with complete linkage, and return three states.**

```
S(A,B)      = |content(A) ∩ content(B)|
             ──────────────────────────────────────────────
             |A∩B| + α·|A\B| + β·|B\A|      with (α,β) = (1, 0) oriented so that
                                            β multiplies the LONGER side's residue
```

`(α, β) = (1, 0)` is Broder containment / Tversky's asymmetric case, which is what the literature
prescribes for `|A| ≫ |B|` (Tversky 1977 on variant-vs-prototype; Broder 1997 on excerpt-vs-document).
Keep the existing Jaccard leg as the stricter test when lengths *are* comparable — the current
two-legged design is right, it was being fed the wrong text.

Aggregate over the C(n,2) pairs as **min, and report min / mean / max together**:

- min = complete linkage, the conservative choice for an *admission* test, and the one that catches
  chaining: `{A,B,C}` where A–B and B–C are strong but A–C is not is a bridge, not a procedure;
- at n = 2, min = mean = max by construction, and displaying all three makes that visible rather
  than dressing one pairwise score up as an average.

**Verdict is three-valued, not two:**

| state | condition | action |
|---|---|---|
| `coherent` | every pair shares ≥ 1 content term **and** min-pairwise S ≥ threshold | pass |
| `incoherent` | some pair shares content terms whose weight is below the bar while both members *have* content vocabulary | **block** |
| `unmeasurable` | any member's `content()` set is empty, or no member has a summary | **warn, do not block** — record `UNMEASURED` |

The third state is what the repo's own rules already demand ("Report the gap, never fill it with a
guess"; "'Not measured' must never render as 'measured and fine'") and it is what saves the `vitest`
cluster: its members genuinely share no content term, and the honest statement is "no textual
evidence", not "these asked for different things". Note the current code already gets this right for
one case — `cohesion === null` renders as "UNMEASURED, not passed" — and this generalises that
branch rather than inventing it.

**Human-readable "why", which falls straight out of (b):**

> `not-a-blob: PASS — all 2 sessions share posted, jira, ticket, comment (each in ≤ 8% of windows).
>  Cohesion min/mean/max 0.31/0.31/0.31 over 1 pair; n=2, so those three are one number.`

> `not-a-blob: BLOCK — no content term is shared by all 4 sessions. The only shared vocabulary is
>  npm, run, ran, selftest, test, which appear in 28–57% of every window in the corpus and describe
>  the harness, not a procedure.`

**Failure modes.** (i) The DF stoplist is corpus-relative, so it moves as the corpus grows — pin the
`N` and the cut in the gate result so a verdict can be re-derived. (ii) At 119 documents df is a
small integer, so a term sitting at df 12 vs 13 flips category on one window; report the term's df
alongside it, as above, so a reader can see how close the call was. (iii) It cannot distinguish "no
shared content vocabulary because they are different procedures" from "…because both summaries were
terse" — which is exactly why the third state exists. (iv) Complete linkage is the aggregation most
sensitive to a single noisy pair, which is the price of not chaining; reporting mean and max
alongside min is the literature's own answer.

---

### Rec. 2 — Weight the shared terms by surprise, not by count: Dunning LLR / Fisher exact

**Rank 2. It is the principled version of the counting rule in Rec. 1 and it is the answer to the
brief's "one shared content word" question.**

For a pair, with `V` the corpus vocabulary, `|A|`, `|B|` the content-set sizes and `k = |A∩B|`:

```
p  = P(X ≥ k),   X ~ Hypergeometric(population = V, successes = |A|, draws = |B|)
   = Σ_{x=k}^{min(|A|,|B|)}  C(|A|,x)·C(V−|A|, |B|−x) / C(V,|B|)

score(A,B) = −log10 p                       (Sheridan & Onsjö 2020: −log p behaves like IDF)
```

Compute in log-space with a Lanczos `lgamma`; ~30 lines, no dependencies, microseconds. Dunning's
LLR is the equivalent statistic on the 2×2 table and is the citation to reach for if per-*term*
weights are wanted rather than a per-*pair* p-value:

```
−2 log λ = 2[ logL(p₁,k₁,n₁) + logL(p₂,k₂,n₂) − logL(p,k₁,n₁) − logL(p,k₂,n₂) ],
logL(p,n,k) = k·log p + (n−k)·log(1−p),  p₁=k₁/n₁, p₂=k₂/n₂, p=(k₁+k₂)/(n₁+n₂)
```

**Why it fits.** Dunning 1993 is the only measure in this survey validated at *this* corpus scale
(31,777 words), and it exists precisely because χ²/normal approximations break at small counts — in
his own experiment 99.6% of bigrams fell outside χ²'s applicability, producing a false-positive
cascade of hapax pairs all tied at the maximum. Sheridan, Ahmed & Farooque (*The American
Statistician*, 2025) argue the Fisher form specifically for **small collections** where IDF
approximations become unreliable, which is N = 119 exactly. It is deterministic, closed-form and
needs only counts the pipeline already has.

**Measured: AUC 0.845 on the 55 pairs — the best single measure tested.**

**Failure modes.** (i) It is a *pairwise* statistic; neither paper tells you how to aggregate to a
bag-level verdict — use the same min-over-pairs as Rec. 1 and say it is an analogy, not a
prescription. (ii) At N=119 with df frequently 1–3 the p-value distribution is **highly discrete**,
so use `−log p` as a continuous weight, never as a hard α cutoff. (iii) The hypergeometric null
assumes terms are drawn uniformly from `V`, which Zipf says they are not — it therefore
*over*-states the surprise of a shared common word. Combining it with Rec. 1's DF stoplist is what
keeps that honest. (iv) Mirror-image of PMI's bias: LLR can over-trust *frequent generic* pairs
(`run`+`test`) unless the stoplist runs first.

**Human-readable "why":**

> `not-a-blob: BLOCK — the 4 sessions share 0 content terms out of vocabularies of 31–47 terms.
>  Sharing that few is what you would expect by chance (p = 1.00). No surprise, no procedure.`

> `not-a-blob: UNMEASURABLE — these 2 sessions share exactly 1 content term (review, in 12% of
>  windows) between a 2-term and a 66-term ask. One shared term at those sizes happens by chance
>  7 times in 100 (p = 0.071); that is not evidence either way.`

---

### Rec. 3 — Keep the null model, but only as a size-matched, exactly-enumerated *reporting scale*

**Rank 3, and demoted from the prototype's framing on measured grounds.** It is worth keeping. It
is not worth trusting as the verdict.

What the measurements establish:

- **Unconditioned, it adds nothing** — 0.755 vs 0.757, because a percentile over a fixed corpus is a
  monotone rank transform and cannot change discrimination;
- **Size-matched, it adds +0.06 — but only while the inputs are length-asymmetric.** On the
  summary-only bags of Rec. 1 it is worth 0.837 vs 0.839, i.e. nothing;
- **It ranks the harness blob at the 100th percentile and the vitest cluster at the 42nd** (§4).

So its remaining, real value is **interpretability**: "this cluster's cohesion is higher than 96% of
random same-size groups drawn from your own corpus" is a sentence a reviewer can argue with, in a
way that "0.107" is not. Ship it as a *displayed* statistic beside the Rec. 1 verdict, not as the
thing that blocks.

**How the literature says to do it properly:**

1. **Do not sample — enumerate.** At N = 119 the pairwise null is all 7,021 pairs, built in **6 ms**.
   That removes the seed, removes the sampling error (measured spread 0.032 across five seeds at
   B = 400), and satisfies "deterministic" without qualification. Sampling is only needed for the
   n ≥ 3 group-level null, where C(119,3) = 273,819 and C(119,6) ≈ 3.7 × 10⁹; there, sample.
2. **Use `p = (r + 1)/(B + 1)`, never `r/B`** (Phipson & Smyth 2010, *SAGMB* 9(1):39). The naive
   estimator is biased down by ~1/B and can report p = 0, which is never correct.
3. **Choose B from the resolution you need, not from habit.** The smallest representable p-value is
   `1/(B+1)`. Against a BH-corrected threshold near 0.05/9 ≈ 0.0056 you need `1/(B+1) ≲ 0.0056`
   just to *represent* a significant result — B ≳ 200 to represent, and **B ≈ 2,000** for the
   estimate itself to be stable (MC SE of a percentile near 0.6 is `√(0.6·0.4/2000) ≈ 0.011`, vs
   0.024 at B = 400). B = 2,000 × 10 clusters is still milliseconds here. The gap statistic's own
   R implementation calls B = 100 "ridiculously low" and recommends **B = 500** as the floor for
   precise results; that is the same order.
4. **Percentile choice.** Do not pick 76th or 85th from the prototype run. Pick the operating point
   from the labelled pairs and *publish both error rates*: measured, `≥ 0.60` keeps 12/15 `same` and
   refuses 19/25 `unrelated`; `≥ 0.85` keeps 8/15 and refuses 22/25. There is no threshold that does
   both, and the gate's documentation should say which error it prefers to make.
5. **Multiple testing at ~9 clusters: Benjamini–Hochberg** (1995). Sort ascending, find the largest
   `k` with `p₍ₖ₎ ≤ (k/m)·α`, reject all below. BH is right *because this is a screening gate that
   feeds human review* — Holm/FWER is the choice only if a verdict ever becomes unreviewable. At
   m = 9 the two barely differ; make the choice explicit rather than defaulting.
6. **Stratify the pool, or state that you did not.** The competitive null (Goeman & Bühlmann 2007)
   is calibrated by its pool's composition, and §4 shows this pool is contaminated: 13 sessions in
   essentially one repo. Stratifying random draws to match the candidate's repo/session composition
   is the transferable fix (CAMERA's contribution); doing nothing is defensible only if the verdict
   carries the caveat.
7. **Do not let candidate selection leak into the null.** The draws must be uniform from the corpus,
   never themselves selected for high similarity. This is the one thing that keeps the comparison
   valid in the selective-inference sense (§6) given that no implementable correction exists.

**Failure modes.** Documented above and measured: contaminated pool, monotone-transform illusion,
seed noise, and the fact that a percentile makes a bad ordering *look* rigorous. A percentile is a
presentation of a score; it inherits every defect the score has.

---

## 6. What each of the top 3 says about the two known cases

### Case A — a blob: members share almost no vocabulary but identical structure

Live instances: the n = 4 `.ai-shared/metaskills :: node <script>+npm run ai…` harness cluster and
the two n = 3 `no-writes :: node <script>` clusters.

| | verdict | reason it would print |
|---|---|---|
| **Rec. 1** | **BLOCK** | 0 content terms shared by all 4; the only shared vocabulary is `npm run ran selftest test`, each in 28–57% of every window in the corpus |
| **Rec. 2** | **BLOCK** | k = 0 shared content terms ⇒ p = 1.00, zero bits of surprise |
| **Rec. 3** | **PASS — and this is its documented failure.** | mean pairwise summary Jaccard 0.133 = **100th percentile** of size-matched random groups. The percentile is high *because* the boilerplate is what random groups from this corpus also share, and this cluster shares more of it |

Rec. 3 gets Case A **wrong** on the live corpus. That, more than any AUC, is why it is ranked third.

### Case B — a legitimate pair: `lets review PROJ-10001` vs a 66-term context handoff

After `normalizeIdentifiers`, the short ask is 2 terms, the long one 66, they share `review`.
`|A∩B| = 1`, `|A∪B| = 67` ⇒ Jaccard 0.0149, overlap 0.500 — matching the numbers recorded in
`pre-author-gates.mjs`. Measured `review`: df = 30 of 252 summary docs (11.9%), idf 2.099.

| | verdict | reason it would print |
|---|---|---|
| **Rec. 1** | **`unmeasurable` (warn), or PASS at a 15% cut** | `review` sits at df 11.9% — just above a 10% stoplist and just below a 15% one. At 10% its content set is empty ⇒ `unmeasurable`, warn not block. At 15% it survives, containment = 1.00 ⇒ PASS, "the shorter ask contains nothing but `review`, and the longer one contains it". **Report the df so the reader sees it was a 1-percentage-point call.** |
| **Rec. 2** | **`unmeasurable`** | `P(X ≥ 1)` with `V = 1820`, `|A| = 2`, `|B| = 66` is `1 − (1754·1753)/(1820·1819) = 0.071`. One shared term at those sizes happens 7 times in 100 by chance. Not significant; also not evidence of a blob |
| **Rec. 3** | **PASS, on the right mechanism for a suspect reason** | size-matching is exactly what rescues this pair — its whole contribution is cancelling the 33:1 length ratio, which is why it is worth +0.06 AUC on the union bags. But the pool near `|A| = 2` is thin (measured band floors at 342 pairs, vs a median of 6,578), so the percentile is estimated from an unusually small stratum and should be reported with its pool size |

**None of the three certifies Case B.** Two say "not enough evidence" and one says "yes, but from a
thin stratum". Given one shared word between a two-word ask and a paragraph, that is the correct
epistemic state, and it is the strongest argument for the three-valued verdict in Rec. 1: the
current gate's real bug is not that it refused Case B, it is that it refused it *as a blob* when the
honest answer was *unmeasured*.

---

## 7. What the literature argues against, for techniques we might naively pick

1. **"Just drop Jaccard and use the overlap coefficient."** The Soft Cardinality authors' own
   caution applies: with a 2-content-word ask, one generic shared word gives overlap 1.00. And
   measured here, overlap is **worse** than Jaccard (0.704 vs 0.757). The two-legged design in the
   current code is right; the input is wrong.

2. **"Weight by IDF and it will work."** Lee 2007 (arXiv:0705.1161) re-derives the +0.5 smoothing
   precisely because `n/N` is unreliable at low `n`; at N = 119 df is a small integer and IDF is
   coarsely quantised (n=1→4.78, n=2→4.09, n=40→n=41 barely moves). BM25's IDF goes **negative**
   above df > N/2 — measured, only 1 term does that here, but use the Lucene `log(1+x)` form anyway.
   And measured: idf-Jaccard **lowers** AUC on summary bags (0.827 vs 0.839), because on this corpus
   IDF strips out the confound the labels are correlated with.

3. **"Use BM25 — it's the modern default."** Its real contribution beyond IDF is saturating TF and
   length normalisation. Terms appear 0 or 1 times in a 35-term summary. It imports `k1` and `b` as
   knobs with no data to tune them, which this repo's own rules would flag.

4. **"UMass coherence is self-referential, which is exactly our constraint."** It is — and it is the
   most strongly refuted option in the survey. Aletras & Stevenson 2013 measured its human
   correlation at **−0.39 / +0.34 / −0.40** across three corpora, the worst of everything they
   tested, diagnosis "sensitive to the size of the collection". Hoyle et al. 2021 found C_UMass and
   C_UCI "show low correlations". Measured here independently: **AUC 0.523**, a coin flip.

5. **"Use NPMI or C_V — they're the field standard."** Hoyle et al. 2021 (NeurIPS) show both
   **reward rarity and esotericism**, correlating *negatively* with annotator term familiarity
   (ρ ≈ −0.29), and declare one model better than another 20–35% of the time when humans see no
   difference. Rewarding rare coincidental tokens is the exact wrong bias for a gate whose job is to
   catch grab-bags assembled from sparse short texts. C_V additionally uses a **110-word window**,
   larger than an entire summary. Doogan & Buntine 2021 (NAACL) argue these measures "may be
   incompatible" with short-text and small collections generally. Role & Nadif 2011 further show
   NPMI does *not* reliably correct PMI's rare-pair bias (PMI² does).

6. **"Silhouette / Dunn / Davies–Bouldin / Calinski–Harabasz are the standard cluster-validity
   indices."** All four are **partition-level** tools for choosing *k*, not per-cluster admission
   tests, and none attaches a null. At n = 2 silhouette's `a(i)` is a **single raw distance**, not
   an average — zero internal degrees of freedom. CH is **undefined at k = n**. Dunn is driven by
   extremal pairs and is the most outlier-sensitive of the four. Liu et al. 2010 (ICDM) tested 11
   indices on five properties and found **every classical index fails at least one**.

7. **"Use the gap statistic / SigClust / Hopkins — they're proper significance tests."** Gap answers
   "how many clusters does the dataset have" and generates its null uniformly over a bounding box,
   which is meaningless in sparse binary bag-of-words space; at B = 500 with reclustering it is also
   the one option that could plausibly threaten the 2 s budget. SigClust assumes continuous
   multivariate-normal data and needs eigenvalue-thresholded covariance estimation — no such
   covariance exists for word-presence indicators, and getting the thresholding subtly wrong is
   exactly the silent-plausible-wrong bug class `skill-evaluation.md` catalogues. Hopkins is a
   *pre*-clustering tendency diagnostic — wrong decision point.

8. **"Take the mean of the pairwise scores."** That is average linkage, and for an *admission* test
   the conservative choice is complete linkage (min): `{A,B,C}` with strong A–B and B–C but weak A–C
   is chaining, and a mean hides it. Worse, **at n = 2 the mean is one observation** — `mean`,
   `min` and `max` are literally the same number, with no information about spread. The current
   `mean(cohesions)` presents a single pairwise score as an average.

9. **"Calibrate the threshold on the clusters we have."** The cluster was formed by maximising
   similarity; testing whether its similarity is high is **double dipping**. Gao, Bien & Witten
   2022 (*JASA*) show classical tests here have "extremely inflated Type I error" — and that this
   **persists even when two independent datasets are used**, so "split the data" is not a fix. None
   of their machinery is implementable here (Gaussian/Euclidean only). The damage is *bounded*
   rather than eliminated by one measured fact: `motifSimilarity()` scores AUC 0.672 on these pairs
   while text alone scores 0.757, so text is genuinely additional signal — but `summaryTerms` (0.20)
   and `terms` (0.14) are 34% of the clustering weight, so it is partly circular and must be
   labelled as such.

10. **"The permutation percentile is a principled significance test, so it is trustworthy."** It is
    a *competitive* null (Goeman & Bühlmann 2007), whose calibration depends entirely on the pool's
    composition — and this pool is 13 sessions in essentially one repo. Measured consequence: the
    harness blob lands at the **100th percentile**. CAMERA and GSEA-InContext document this as
    "background contamination" and show it inflates false discovery when the pool has internal
    correlation structure. Additionally, an **unconditioned** percentile is a monotone transform of
    the underlying score and provably cannot improve discrimination — measured at 0.755 vs 0.757.

11. **"Bootstrap the cluster and check it is stable" (Hennig 2007 / clusterboot).** Conceptually the
    best-fitting classical technique — per-cluster, resampling, bounded, seed-deterministic, with a
    published ≥ 0.85 rule of thumb. But the published method reclusters the **whole corpus** per
    resample × ~100, which does not fit the budget as specified; a lighter surrogate would be
    *inspired by* Hennig, not an implementation of him, and should be described that way. Hennig's
    own caveat is the load-bearing one: **stability is not validity** — inflexible methods produce
    stable garbage. Von Luxburg 2010 adds that stability selection is fooled by degenerate solutions.

12. **"Build a term co-occurrence graph and measure its density/modularity."** Attractive (Phan et
    al. 2019's MINTREE argues connectivity beats all-pairs density for exactly this sparsity), but
    there is **no human-correlation validation** for word-list coherence anywhere in this literature.
    Adopting it means inventing a measure and self-validating it — which this repo's own first
    non-negotiable forbids.

---

## 8. If only three things are done

1. **Stop unioning the prompt into the summary** (AUC 0.757 → 0.832, free, no new statistics).
2. **Make `not-a-blob` three-valued** — `coherent` / `incoherent` / `unmeasurable` — and only block
   on `incoherent`. The measured reality is that no threshold separates the classes; a two-valued
   gate over a non-separating score is guaranteed to refuse real work, and it already has.
3. **Score any replacement against the 55 labelled pairs in `state/motif-labels.json` before it
   ships**, report AUC *and* both operating-point error rates, and record the two leakage caveats
   from §0.1. `bench/calibrate-motifs.mjs` already exists for this.

And one thing not to do: do not report a cohesion number for a cluster whose members share no
content vocabulary. On this corpus that is 6 of the 10 live multi-session clusters, and for every
one of them the honest word is `unmeasured`.

---

## 9. Sources consulted

**Set similarity and short text**
- Tversky, A. (1977). Features of Similarity. *Psychological Review* 84(4):327–352. https://pages.ucsd.edu/~scoulson/203/tversky-features.pdf
- Broder, A. (1997). On the Resemblance and Containment of Documents. *Compression and Complexity of Sequences*. https://cs.brown.edu/courses/cs253/papers/nearduplicate.pdf
- Jaccard, P. (1901); Dice, L. (1945); Sørensen, T. (1948) — standard coefficients.
- Jiménez, S., Becerra, C., Gelbukh, A. (2012). Soft Cardinality: A Parameterized Similarity Function for Text Comparison. *SEM/SemEval. https://aclanthology.org/S12-1061.pdf
- Metzler, D., Dumais, S., Meek, C. (2007). Similarity Measures for Short Segments of Text. ECIR. http://susandumais.com/ecir07-metzlerdumaismeek-final.pdf
- Yih, W. & Meek, C. (2007). Improving Similarity Measures for Short Segments of Text. AAAI. https://cdn.aaai.org/AAAI/2007/AAAI07-236.pdf
- Sahami, M. & Heilman, T. (2006). A Web-based Kernel Function for Measuring the Similarity of Short Text Snippets. WWW.
- Cavnar, W. & Trenkle, J. (1994). N-Gram-Based Text Categorization. SDAIR-94.
- Kondrak, G. (2005). N-Gram Similarity and Distance. SPIRE. https://webdocs.cs.ualberta.ca/~kondrak/papers/spire05.pdf

**Term weighting**
- Spärck Jones, K. (1972). A Statistical Interpretation of Term Specificity. *J. Documentation* 28(1). https://www.staff.city.ac.uk/~sbrp622/idfpapers/ksj_orig.pdf
- Robertson, S. & Walker, S. (1994). SIGIR '94. https://www.staff.city.ac.uk/~sbrp622/papers/robertson_walker_sigir94.pdf
- Robertson, S. & Zaragoza, H. (2009). The Probabilistic Relevance Framework: BM25 and Beyond. *FnT IR* 3(4).
- Lee, L. (2007). IDF Revisited. arXiv:0705.1161. https://arxiv.org/pdf/0705.1161

**Significance of coincidence**
- Dunning, T. (1993). Accurate Methods for the Statistics of Surprise and Coincidence. *Computational Linguistics* 19(1):61–74. https://aclanthology.org/J93-1003.pdf
- Sheridan, P. & Onsjö, M. (2020). The hypergeometric test performs comparably to TF-IDF. arXiv:2002.11844. https://arxiv.org/pdf/2002.11844
- Sheridan, P., Ahmed, Z., Farooque, A. (2025). A Fisher's Exact Test Justification of the TF-IDF Term-Weighting Scheme. *The American Statistician*. arXiv:2507.15742
- Church, K. & Hanks, P. (1990). Word Association Norms, Mutual Information, and Lexicography. *Computational Linguistics* 16(1). https://aclanthology.org/J90-1003.pdf

**Topic coherence**
- Mimno, D., Wallach, H., Talley, E., Leenders, M., McCallum, A. (2011). Optimizing Semantic Coherence in Topic Models. EMNLP. https://aclanthology.org/D11-1024/
- Newman, D., Lau, J.H., Grieser, K., Baldwin, T. (2010). Automatic Evaluation of Topic Coherence. NAACL. https://aclanthology.org/N10-1012/
- Bouma, G. (2009). Normalized (Pointwise) Mutual Information in Collocation Extraction. GSCL.
- Aletras, N. & Stevenson, M. (2013). Evaluating Topic Coherence Using Distributional Semantics. IWCS. https://aclanthology.org/W13-0102/
- Lau, J.H., Newman, D., Baldwin, T. (2014). Machine Reading Tea Leaves. EACL. https://aclanthology.org/E14-1056/
- Röder, M., Both, A., Hinneburg, A. (2015). Exploring the Space of Topic Coherence Measures. WSDM. https://svn.aksw.org/papers/2015/WSDM_Topic_Evaluation/public.pdf
- Hoyle, A. et al. (2021). Is Automated Topic Model Evaluation Broken? NeurIPS. https://arxiv.org/abs/2107.02173
- Doogan, C. & Buntine, W. (2021). Topic Model or Topic Twaddle? NAACL. https://aclanthology.org/2021.naacl-main.300/
- Role, F. & Nadif, M. (2011). Handling the Impact of Low Frequency Events on Co-occurrence based Measures of Word Similarity. KDIR. https://www.scitepress.org/Papers/2011/36551/36551.pdf
- Daille, B. (1994). PhD thesis, Université Paris 7 (PMI^k family).

**Cluster validity and significance**
- Rousseeuw, P.J. (1987). Silhouettes. *JCAM* 20:53–65. https://wis.kuleuven.be/stat/robust/papers/publications-1987/rousseeuw-silhouettes-jcam-sciencedirectopenarchiv.pdf
- Dunn, J.C. (1974). *J. Cybernetics* 4(1):95–104.
- Davies, D.L. & Bouldin, D.W. (1979). *IEEE PAMI* 1(2):224–227.
- Caliński, T. & Harabasz, J. (1974). *Communications in Statistics* 3(1):1–27.
- Milligan, G. & Cooper, M. (1985). *Psychometrika* 50:159–179.
- Arbelaitz, O. et al. (2013). An extensive comparative study of cluster validity indices. *Pattern Recognition* 46(1):243–256.
- Liu, Y., Li, Z., Xiong, H., Gao, X., Wu, J. (2010). Understanding of Internal Clustering Validation Measures. ICDM. http://datamining.rutgers.edu/publication/internalmeasures.pdf
- Vendramin, L., Campello, R., Hruschka, E. (2010). *Statistical Analysis and Data Mining* 3:209–235.
- Tibshirani, R., Walther, G., Hastie, T. (2001). Estimating the number of clusters via the gap statistic. *JRSS-B* 63(2):411–423. https://hastie.su.domains/Papers/gap.pdf
- Liu, Y., Hayes, D.N., Nobel, A., Marron, J.S. (2008). Statistical Significance of Clustering for HDLSS Data. *JASA* 103(483):1281–1293.
- Hennig, C. (2007). Cluster-wise assessment of cluster stability. *CSDA* 52:258–271. https://www.homepages.ucl.ac.uk/~ucakche/papers/clusta.pdf
- Ben-Hur, A., Elisseeff, A., Guyon, I. (2002). A Stability Based Method for Discovering Structure in Clustered Data. PSB. https://psb.stanford.edu/psb-online/proceedings/psb02/benhur.pdf
- von Luxburg, U. (2010). Clustering Stability: An Overview. *FnT ML* 2(3). arXiv:1007.1075
- Banerjee, A. & Dave, R.N. (2004). Validating Clusters Using the Hopkins Statistic. IEEE FUZZ.
- Powell, B. (2022). An appraisal of cluster validation in high-dimensional spaces. arXiv:2201.05214

**Inference**
- Davison, A.C. & Hinkley, D.V. (1997). *Bootstrap Methods and Their Application.* CUP.
- Phipson, B. & Smyth, G.K. (2010). Permutation p-values should never be zero. *SAGMB* 9(1):39. arXiv:1603.05766
- Benjamini, Y. & Hochberg, Y. (1995). Controlling the False Discovery Rate. *JRSS-B* 57(1):289–300.
- Holm, S. (1979). A Simple Sequentially Rejective Multiple Test Procedure. *Scand. J. Statistics* 6(2):65–70.
- Goeman, J.J. & Bühlmann, P. (2007). Analyzing gene expression data in terms of gene sets: methodological issues. *Bioinformatics* 23(8):980–987.
- Wu, D. & Smyth, G.K. (2012). camera: a competitive gene set test accounting for inter-gene correlation. *NAR*. https://pmc.ncbi.nlm.nih.gov/articles/PMC3458527/
- Gao, L.L., Bien, J., Witten, D. (2022/2024). Selective Inference for Hierarchical Clustering. *JASA* 119(545):332–342. arXiv:2012.02936
- Chen, Y.T. & Witten, D.M. (2023). Selective inference for k-means clustering. *JMLR* 24(152). arXiv:2203.15267
- Goeman, J.J. & Solari, A. (2011). Multiple Testing for Exploratory Research. *Statistical Science* 26(4):584–597.
- Phan, M.C., Sun, A., Tay, Y., Han, J., Li, C. (2019). Pair-Linking for Collective Entity Disambiguation (MINTREE). *IEEE TKDE*. arXiv:1802.01074

**Verification gaps in the sources.** Röder et al. 2015's "C_V ranks best" claim came from secondary
sources (three primary-PDF fetches failed); Milligan & Cooper's minimum per-cluster sample size and
Arbelaitz et al.'s small-cluster/sparse-binary breakdown could not be retrieved; Lau et al. 2014,
Dunn 1974 and Davies–Bouldin 1979 were confirmed via secondary cross-checks rather than primary
text; Goeman & Solari 2011's full text could not be extracted. These are flagged rather than
smoothed over.
