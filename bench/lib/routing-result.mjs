/**
 * routing-result.mjs — read back library routing runs (bench/run-routing.mjs), per harness.
 *
 * Each prompt is read from the NEWEST session that ran it, so a run limited to a few skills
 * refreshes those prompts without hiding older results for the rest. Harnesses are never pooled:
 * Claude routes from autoloaded descriptions, Kiro from its own skill resources.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, BENCH_RESULTS_DIR } from '../../lib/paths.mjs';
import { wilson } from '../../lib/stats.mjs';

export const ROUTING_ROOT = join(BENCH_RESULTS_DIR, '_routing');

function readSession(dir) {
  return readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => {
    try { return JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { return null; }
  }).filter((r) => r && r.agentRan !== false);
}

const rate = (k, n) => (n ? k / n : null);

/** @returns {null | Record<harness, { prompts, skills, library, sessions }>} */
export function readRoutingResult({ root = ROUTING_ROOT } = {}) {
  if (!existsSync(root)) return null;
  const out = {};
  for (const harness of readdirSync(root).sort()) {
    const hdir = join(root, harness);
    const sessions = readdirSync(hdir).sort().reverse(); // evalIds sort by time
    const byPrompt = new Map();
    for (const evalId of sessions) {
      const rows = readSession(join(hdir, evalId));
      const ids = new Set(rows.map((r) => r.id));
      for (const id of ids) if (!byPrompt.has(id)) byPrompt.set(id, rows.filter((r) => r.id === id));
    }
    if (!byPrompt.size) continue;

    const prompts = [...byPrompt.values()].map((rows) => {
      const measured = rows.filter((r) => r.correct != null);
      const confused = {};
      for (const r of rows) for (const o of r.confusedWith || []) confused[o] = (confused[o] || 0) + 1;
      return {
        id: rows[0].id, skill: rows[0].skill, prompt: rows[0].prompt, expected: rows[0].expected,
        runs: rows.length, measured: measured.length, correct: measured.filter((r) => r.correct).length,
        loaded: [...new Set(rows.flatMap((r) => r.loaded || []))].sort(), confusedWith: confused, evalId: rows[0].evalId,
      };
    }).sort((a, b) => a.id.localeCompare(b.id));

    const skills = {};
    for (const p of prompts) {
      const s = (skills[p.skill] ??= { skill: p.skill, fire: { k: 0, n: 0 }, noFire: { wrong: 0, n: 0 }, confusedWith: {} });
      if (p.expected === 'fire') { s.fire.k += p.correct; s.fire.n += p.measured; }
      else { s.noFire.wrong += p.measured - p.correct; s.noFire.n += p.measured; }
      for (const [o, c] of Object.entries(p.confusedWith)) s.confusedWith[o] = (s.confusedWith[o] || 0) + c;
    }
    for (const s of Object.values(skills)) {
      s.fireRate = rate(s.fire.k, s.fire.n);
      s.falseFireRate = rate(s.noFire.wrong, s.noFire.n);
    }

    const fire = prompts.filter((p) => p.expected === 'fire');
    const noFire = prompts.filter((p) => p.expected === 'no-fire');
    const sum = (list, f) => list.reduce((a, p) => a + f(p), 0);
    const allK = sum(prompts, (p) => p.correct);
    const allN = sum(prompts, (p) => p.measured);
    const confusions = [];
    for (const s of Object.values(skills)) for (const [to, count] of Object.entries(s.confusedWith)) confusions.push({ from: s.skill, to, count });
    confusions.sort((a, b) => b.count - a.count);
    out[harness] = {
      prompts,
      skills: Object.values(skills).sort((a, b) => a.skill.localeCompare(b.skill)),
      library: {
        accuracy: rate(allK, allN), accuracyInterval: wilson(allK, allN),
        fireRate: rate(sum(fire, (p) => p.correct), sum(fire, (p) => p.measured)),
        falseFireRate: rate(sum(noFire, (p) => p.measured - p.correct), sum(noFire, (p) => p.measured)),
        promptsMeasured: prompts.filter((p) => p.measured).length,
        skillsCovered: Object.keys(skills).length,
        topConfusions: confusions.slice(0, 10),
      },
      sessions: sessions.length,
    };
  }
  return Object.keys(out).length ? out : null;
}
