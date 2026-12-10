/**
 * claim-verify.mjs — the human instrument for "are these windows really one procedure?".
 *
 * Every earlier instrument asked a person to judge a RELATION (is this pair the same?), and produced
 * 55 proxy labels in months. This asks about ONE thing at a time: here is the procedure clustering
 * claims this cluster is, here is one window — does the window do it? Yes / no / can't tell.
 *
 *   - The claim is the cluster's OWN assertion, rendered as a sentence: the shared step sequence, the
 *     repo and write area, the runners it proved with and the systems it reached. Verifying the
 *     machine's claim is the point; a claim invented for the screen would test something else.
 *   - INTRUDERS — windows from a different cluster, whose shape differs — are mixed in. A person who
 *     answers "yes" to intruders is not reading the cards, and their member answers are not evidence.
 *     The intruder catch rate is reported beside every precision figure.
 *   - Labels are human-only by construction: the only writer is the UI route.
 *
 * Per cluster, precision = yes / (yes + no) over its members. That is the number the clustering
 * threshold and the auto-draft policy have needed a human source for.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { wilson } from './stats.mjs';

export const CLAIM_LABELS_PATH = () => join(STATE_DIR, 'claim-labels.json');
export const ANSWERS = ['yes', 'no', 'unsure'];
const INTRUDER_EVERY = 3; // one intruder per this many member cards

const short = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

/** The cluster's procedure claim as one sentence a person can check a window against. */
export function clusterClaim(cluster) {
  const steps = String(cluster.procedure || '').split('→').map((s) => s.trim()).filter(Boolean);
  const verbs = [...new Set(steps)];
  const sink = (cluster.verificationSink || []).slice(0, 3);
  const surface = (cluster.integrationSurface || []).filter((x) => x !== 'http');
  const where = cluster.writeBucket && cluster.writeBucket !== 'no-writes'
    ? `changing files under ${cluster.writeBucket}` : 'without changing files';
  return [
    `In ${cluster.repoName || 'a repo'}, ${where}: ${verbs.join(', then ') || 'work'}`,
    sink.length ? `, checked with ${sink.join(' / ')}` : ', with no recognised check',
    surface.length ? `, reaching ${surface.join(' and ')}` : '',
    '.',
  ].join('');
}

export const itemId = (clusterId, motifId) => createHash('sha256').update(`${clusterId}\0${motifId}`).digest('hex').slice(0, 16);

/**
 * The deck, in the order a person should see it: clusters by support (most-recurring first), each
 * cluster's members with an intruder after every INTRUDER_EVERY of them. Deterministic, so the
 * server decides "next" and a reload never reshuffles. Only clusters seen in 2+ sessions.
 */
export function buildDeck(clusters) {
  const recurring = clusters.filter((c) => (c.support ?? 0) >= 2 && c.members?.length >= 2)
    .sort((a, b) => b.support - a.support || a.clusterId.localeCompare(b.clusterId));
  const deck = [];
  for (const [ci, c] of recurring.entries()) {
    const claim = clusterClaim(c);
    const others = recurring.filter((o) => o.clusterId !== c.clusterId && o.procedure !== c.procedure);
    c.members.forEach((m, i) => {
      deck.push({ itemId: itemId(c.clusterId, m.motifId), clusterId: c.clusterId, claim, motifId: m.motifId, sessionId: m.sessionId, intruder: false });
      if ((i + 1) % INTRUDER_EVERY === 0 && others.length) {
        const o = others[(ci + i) % others.length];
        const im = o.members[(ci + i) % o.members.length];
        deck.push({ itemId: itemId(c.clusterId, `intruder:${im.motifId}`), clusterId: c.clusterId, claim, motifId: im.motifId, sessionId: im.sessionId, intruder: true, from: o.clusterId });
      }
    });
  }
  return deck;
}

export function readClaimLabels() {
  return readJson(CLAIM_LABELS_PATH()) ?? [];
}

/** Record one human answer. The claim text rides along, so a later change to it marks the label stale. */
export function recordClaimLabel(item, answer, { note = null } = {}) {
  if (!ANSWERS.includes(answer)) throw new Error(`answer must be one of ${ANSWERS.join(', ')}`);
  const all = readClaimLabels().filter((l) => l.itemId !== item.itemId);
  const row = { itemId: item.itemId, clusterId: item.clusterId, claim: item.claim, motifId: item.motifId, intruder: item.intruder, answer, note, by: 'human', at: new Date().toISOString() };
  all.push(row);
  writeJsonAtomic(CLAIM_LABELS_PATH(), all);
  return row;
}

/** The next unanswered card — answered means a label under the CURRENT claim text. */
export function nextItem(deck, labels = readClaimLabels()) {
  const done = new Set(labels.map((l) => `${l.itemId}\0${l.claim}`));
  const remaining = deck.filter((d) => !done.has(`${d.itemId}\0${d.claim}`));
  return { item: remaining[0] ?? null, remaining: remaining.length, total: deck.length };
}

/**
 * What the labels say: per-cluster precision over members, the intruder catch rate, and the same
 * pooled with a 95% interval. Only labels whose claim still matches the cluster's current claim.
 */
export function claimMetrics(deck, labels = readClaimLabels()) {
  const current = new Map(deck.map((d) => [d.itemId, d.claim]));
  const live = labels.filter((l) => current.get(l.itemId) === l.claim);
  const stale = labels.length - live.length;
  const byCluster = {};
  let iYes = 0; let iNo = 0; let mYes = 0; let mNo = 0;
  for (const l of live) {
    const c = (byCluster[l.clusterId] ??= { clusterId: l.clusterId, claim: l.claim, yes: 0, no: 0, unsure: 0, intruderYes: 0, intruderNo: 0 });
    if (l.intruder) { if (l.answer === 'yes') { c.intruderYes += 1; iYes += 1; } else if (l.answer === 'no') { c.intruderNo += 1; iNo += 1; } }
    else if (l.answer === 'yes') { c.yes += 1; mYes += 1; } else if (l.answer === 'no') { c.no += 1; mNo += 1; } else c.unsure += 1;
  }
  for (const c of Object.values(byCluster)) c.precision = c.yes + c.no ? c.yes / (c.yes + c.no) : null;
  const catchRate = iYes + iNo ? iNo / (iYes + iNo) : null;
  return {
    labelled: live.length, stale,
    clusters: Object.values(byCluster).sort((a, b) => (b.yes + b.no) - (a.yes + a.no)),
    precision: mYes + mNo ? mYes / (mYes + mNo) : null,
    precisionInterval: wilson(mYes, mYes + mNo),
    intruderCatchRate: catchRate,
    intrudersSeen: iYes + iNo,
    // Below this the member answers are not evidence: the labeller let intruders through.
    reliable: catchRate == null ? null : catchRate >= 0.8,
  };
}

/** One window as a card: the ask, what the summary says it did, its step spine and checks. */
export async function windowCard(motif, session) {
  const { windowShape } = await import('./window-shape.mjs');
  const { cachedSummary } = await import('./window-summary.mjs');
  const shape = windowShape(motif, session);
  const summary = cachedSummary(motif, session);
  const steps = (session?.steps || []).slice(motif.startStep ?? 0, (motif.endStep ?? -1) + 1);
  const ask = (session?.turns || []).find((t) => (t.stepRuns || []).some(([a, b]) => (motif.startStep ?? 0) >= a && (motif.startStep ?? 0) <= b))?.ask ?? null;
  const writes = [...new Set(steps.map((s) => (['Write', 'Edit', 'MultiEdit'].includes(s.tool_name) ? s.tool_input?.file_path : null)).filter(Boolean))].slice(0, 8);
  return {
    repo: motif.repoName ?? session?.repoName ?? null,
    day: motif.day ?? null,
    ask: ask ? short(ask, 500) : null,
    summary: summary ? { goal: summary.goal, moves: summary.moves, proved: summary.proved } : null,
    spine: shape.spineText,
    runners: shape.runners,
    checkedWithoutRunner: shape.checkedWithoutRunner,
    redThenGreen: shape.redThenGreen,
    writes,
    commands: steps.map((s) => s.tool_input?.command).filter((c) => typeof c === 'string').slice(0, 12).map((c) => short(c, 160)),
  };
}
