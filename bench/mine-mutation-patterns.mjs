#!/usr/bin/env node
/**
 * mine-mutation-patterns.mjs — recurring PRODUCT-domain mutation patterns, as candidate records.
 *
 *   node bench/mine-mutation-patterns.mjs            # human-readable report
 *   node bench/mine-mutation-patterns.mjs --json p   # also write candidate JSON records to p
 *
 * ADVISORY tooling. The miner STATES EVIDENCE — distinct sessions, distinct days, windows,
 * cross-session mutation cosine (the transfer number), masked cosine (a coherence diagnostic
 * that inflates by construction), and the order-prerequisite flag per member window. It never
 * decides eligibility: `governance.eligibleForAutoDraft` is computed false with blockingReasons
 * unless `auto-draft-policy.mjs` and the pre-author gates — the only authority — say otherwise,
 * and this script does not consult them precisely so nobody can mistake its output for theirs.
 *
 * Self-work is excluded the way the 2026-08-27 live scan proved necessary: the one "third
 * session" that scan found for the fix-propagation pattern was `mut:dom:.ai-shared:tests` —
 * the harness working on itself, wearing the pattern's clothes.
 */
import { writeFileSync } from 'node:fs';
import { loadFinalizedSessions } from '../lib/cluster.mjs';
import { segmentCorpus } from '../lib/motifs.mjs';
import { partitionRealSessions } from '../lib/session-provenance.mjs';
import {
  mutationFeatures, buildMutationVectors, mutationCosine, maskedCosine, orderPrerequisites,
} from '../lib/mutation-similarity.mjs';

const SELF = /\.ai-shared|metaskills|dom:bench|dom:scripts|(^|:)ms:|(^|:)ai:|setup-isolated-state|selftest/;
const NOISE_EXEC = /^exec:(grep|sed|ls|cat|rm|cp|mv|sh|bash|kill|jobs|timeout|pip<NUM>|pip3?)$/;

export function mineCandidates(sessions) {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const seg = segmentCorpus(sessions);
  const windows = [];
  for (const m of seg.motifs) {
    const s = byId.get(m.sessionId);
    if (!s || m.startStep == null) continue;
    const steps = s.steps.slice(m.startStep, m.endStep + 1);
    windows.push({ m, outcome: s.outcome, steps, feats: mutationFeatures(steps) });
  }
  const { vectors } = buildMutationVectors(windows.map((w) => ({ motifId: w.m.motifId, steps: w.steps })));

  const usable = (t) => (t.startsWith('mut:dom:') || t.startsWith('layer:') || t.startsWith('repo:') || t.startsWith('script:') || t.startsWith('run:') || t.startsWith('exec:'))
    && !SELF.test(t) && !NOISE_EXEC.test(t);
  const bySig = new Map();
  for (const w of windows) {
    const toks = [...new Set(w.feats.filter(usable))].sort();
    // A combo must be ANCHORED by a real mutation — runner+runner agreement is boilerplate.
    if (!toks.some((t) => t.startsWith('mut:dom:'))) continue;
    for (let i = 0; i < toks.length; i++) {
      for (let j = i + 1; j < toks.length; j++) {
        const anchored = (t) => t.startsWith('mut:dom:') || t.startsWith('layer:') || t.startsWith('repo:');
        if (!anchored(toks[i]) && !anchored(toks[j])) continue;
        const key = `${toks[i]} + ${toks[j]}`;
        if (SELF.test(key)) continue;
        if (!bySig.has(key)) bySig.set(key, new Map());
        const m2 = bySig.get(key);
        m2.set(w.m.sessionId, (m2.get(w.m.sessionId) || []).concat([w]));
      }
    }
  }

  // Raw pair-combos first; identical physical events then MERGE into one phenomenon.
  const raw = [];
  for (const [key, perSession] of bySig) {
    if (perSession.size < 2) continue;
    const members = [...perSession.values()].flat();
    raw.push({ key, members, ids: new Set(members.map((w) => w.m.motifId)) });
  }

  // Window-overlap merge: Jaccard >= 0.7 on member-window sets, COMPLETE linkage against every
  // spelling already in the group. Two deliberate choices, both from this repo's own measured
  // history: Jaccard rather than the overlap coefficient, because a 2-window specific procedure
  // is a SUBSET of the 17-window house rule it exemplifies — overlap would absorb it and erase
  // exactly the distinction the classification exists to make; and complete linkage, because
  // single linkage is the documented blob-maker (it chained 9 of 11 sessions at session grain).
  const jaccard = (a, b) => {
    let inter = 0;
    for (const x of a) if (b.has(x)) inter += 1;
    return inter / (a.size + b.size - inter);
  };
  const groups = [];
  for (const r of raw.sort((a, b) => b.ids.size - a.ids.size)) {
    const home = groups.find((g) => g.every((m) => jaccard(m.ids, r.ids) >= 0.7));
    if (home) home.push(r); else groups.push([r]);
  }

  const candidates = groups.map((group) => {
    const spellings = group.map((r) => r.key).sort();
    const byId = new Map();
    for (const r of group) for (const w of r.members) byId.set(w.m.motifId, w);
    const members = [...byId.values()];
    const perSession = new Map();
    for (const w of members) perSession.set(w.m.sessionId, (perSession.get(w.m.sessionId) || []).concat([w]));
    const days = [...new Set(members.map((w) => w.m.day).filter(Boolean))];
    const grps = [...perSession.values()];
    const cross = []; const coherence = [];
    for (let i = 0; i < grps.length; i++) {
      for (let j = i + 1; j < grps.length; j++) {
        for (const a of grps[i]) for (const b of grps[j]) {
          cross.push(mutationCosine(vectors.get(a.m.motifId), vectors.get(b.m.motifId)));
          coherence.push(maskedCosine(vectors.get(a.m.motifId), vectors.get(b.m.motifId)));
        }
      }
    }
    const mean = (xs) => (xs.length ? xs.reduce((p, c) => p + c, 0) / xs.length : 0);
    const support = { distinctSessions: perSession.size, distinctDays: days.length, windows: members.length };

    // The multi-faceted definition: every token across the spellings, sorted into what it names.
    const tokens = [...new Set(spellings.flatMap((k) => k.split(' + ')))];
    const definition = {
      specific: tokens.filter((t) => t.startsWith('mut:dom:')),
      abstract: tokens.filter((t) => t.startsWith('layer:') || t.startsWith('repo:')),
      actions: tokens.filter((t) => t.startsWith('run:') || t.startsWith('script:') || t.startsWith('exec:')),
    };
    // Specific when a MODULE token holds the phenomenon together; a phenomenon surviving solely
    // on abstract layer/repo agreement is a global house rule — a broader claim, never a
    // stronger one. The cosine is REPORTED beside it, not used as a hidden threshold: no number
    // has been validated for that job.
    const classification = definition.specific.length ? 'specific-procedure' : 'global-house-rule';
    const memberRepos = [...new Set(members.flatMap((w) => w.feats.filter((t) => t.startsWith('repo:'))))];
    const scope = memberRepos.length > 1 ? `cross-repo (${memberRepos.map((r) => r.slice(5)).join(', ')})`
      : memberRepos.length === 1 ? `repo-scoped (${memberRepos[0].slice(5)})` : 'unscoped';
    const dominant = definition.specific[0]
      ? spellings.find((k) => k.includes(definition.specific[0]))
      : spellings[0];
    const blocking = [];
    if (support.distinctSessions < 3) blocking.push(`support: ${support.distinctSessions} distinct sessions < 3`);
    if (support.distinctDays < 2) blocking.push(`distinct-days: ${support.distinctDays} < 2`);
    blocking.push('eligibility is decided by auto-draft-policy.mjs and the pre-author gates, not by this miner');
    return {
      candidateId: dominant.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 64),
      kind: 'engineering-consistency-rule',
      status: 'draft',
      pattern: dominant,
      patterns: spellings,
      definition,
      classification,
      scope,
      provenance: {
        minedBy: 'bench/mine-mutation-patterns.mjs (advisory)',
        windows: members.map((w) => ({ id: w.m.motifId, day: w.m.day, outcome: w.outcome,
          orderCheck: orderPrerequisites(w.steps) })),
        support,
      },
      confidence: {
        crossSessionMeanCosine: Number(mean(cross).toFixed(3)),
        maskedCoherence: Number(mean(coherence).toFixed(3)),
        note: 'crossSessionMeanCosine is the transfer number; maskedCoherence inflates by construction and is not comparable to it',
      },
      governance: { tier: 'draft', humanApprovalRequired: true, eligibleForAutoDraft: false, blockingReasons: blocking },
    };
  });
  candidates.sort((a, b) => b.provenance.support.distinctSessions - a.provenance.support.distinctSessions
    || b.confidence.crossSessionMeanCosine - a.confidence.crossSessionMeanCosine);
  return { candidates, rawCombos: raw.length, windowsScanned: windows.length, refused: seg.refused.length };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const all = await loadFinalizedSessions();
  const { real, excluded } = partitionRealSessions(all);
  const { candidates, rawCombos, windowsScanned, refused } = mineCandidates(real);
  console.log(`corpus: ${all.length} sessions · ${excluded.length} eval runs excluded · ${real.length} real → `
    + `${windowsScanned} windows (${refused} refused)`);
  console.log(`raw pair-combos at >=2 distinct sessions: ${rawCombos} → merged phenomena: ${candidates.length}`);
  if (!candidates.length) console.log('NONE — that is a reading of the corpus, not a failure of the run.');
  for (const c of candidates) {
    const s = c.provenance.support;
    console.log(`\n[${s.distinctSessions} sessions · ${s.distinctDays} days · ${s.windows} windows · `
      + `cross-cos ${c.confidence.crossSessionMeanCosine} · coherence ${c.confidence.maskedCoherence}] ${c.pattern}`);
    console.log(`    ${c.classification} · ${c.scope} · ${c.patterns.length} spelling(s)`);
    for (const w of c.provenance.windows) {
      console.log(`    ${w.id}  day=${w.day} outcome=${w.outcome} orderCheck=${w.orderCheck.ok === null ? 'n/a' : w.orderCheck.ok}`);
    }
    console.log(`    blocking: ${c.governance.blockingReasons[0]}`);
  }
  const showIdx = process.argv.indexOf('--show');
  if (showIdx > 0 && process.argv[showIdx + 1]) {
    const needle = process.argv[showIdx + 1];
    const hit = candidates.find((c) => c.patterns.some((p) => p.includes(needle)) || c.candidateId.includes(needle));
    console.log(`\n--show ${needle}:`);
    console.log(hit ? JSON.stringify(hit, null, 2) : 'no phenomenon matches');
  }
  const jsonIdx = process.argv.indexOf('--json');
  if (jsonIdx > 0 && process.argv[jsonIdx + 1]) {
    writeFileSync(process.argv[jsonIdx + 1], JSON.stringify(candidates, null, 2));
    console.log(`\ncandidate records written: ${process.argv[jsonIdx + 1]}`);
  }
}
