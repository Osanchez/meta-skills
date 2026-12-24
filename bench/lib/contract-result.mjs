/**
 * contract-result.mjs — read back a skill's contract lift runs (bench/run-contract-lift.mjs).
 *
 * Per case: the procedure pass rate in each arm, the difference (the lift), how often the skill
 * loaded in the skill arm, and whether the result still describes the current skill and contract.
 * Per trigger prompt: how often the skill loaded against how often it should have.
 *
 * Each case and prompt is read from its NEWEST run session only. Runs from an older session are
 * counted as ignored, never pooled — a K=3 made of two sessions against two different versions of
 * the skill is not a K=3.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BENCH_RESULTS_DIR } from '../../lib/paths.mjs';
import { LIVE_SKILLS_DIR } from '../../lib/roots.mjs';
import { evalDir } from '../../lib/skill-locator.mjs';
import { discoverContract } from './discover.mjs';
import { contractHash } from './contract.mjs';
import { scoreVerdict, groupOf } from '../../lib/skill-eval.mjs';
import { PROVIDERS } from '../../lib/providers/registry.mjs';
import { diffInterval } from '../../lib/stats.mjs';

const CONSISTENCY_K = 3;

function readRuns(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const f = join(dir, name, 'verification.json');
    if (!existsSync(f)) continue;
    try { out.push(JSON.parse(readFileSync(f, 'utf8'))); } catch { /* a corrupt file is skipped, not scored */ }
  }
  return out;
}

/** The runs of the newest session in a group, across both arms, and how many older ones were left out. */
function newestSession(groupDir, conds, match = null) {
  const all = conds.flatMap((c) => readRuns(join(groupDir, c)).map((r) => ({ ...r, condition: r.condition ?? c })))
    .filter((r) => r.agentRan !== false && (!match || match(r)));
  const evalId = all.map((r) => r.evalId).filter(Boolean).sort().at(-1) ?? null;
  const current = all.filter((r) => r.evalId === evalId);
  return { runs: current, evalId, ignored: all.length - current.length };
}

function arm(runs) {
  const measured = runs.filter((r) => r.measured !== false && r.status !== 'error');
  if (!runs.length) return null;
  const passes = measured.filter((r) => r.status === 'pass').length;
  const req = measured.map((r) => String(r.required || '').split('/').map(Number)).filter(([a, b]) => b > 0);
  const costs = runs.map((r) => r.usage?.costUsd).filter((c) => typeof c === 'number');
  const usageRows = runs.filter((r) => r.usage);
  const mean = (key) => {
    const v = usageRows.map((r) => r.usage[key]).filter((x) => typeof x === 'number');
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const loaded = runs.map((r) => r.loaded).filter((x) => x != null);
  const trig = runs.map((r) => r.triggerOk).filter((x) => x != null);
  return {
    runs: runs.length,
    unmeasured: runs.length - measured.length,
    passes,
    passRate: measured.length ? passes / measured.length : null,
    passAllK: measured.length >= CONSISTENCY_K ? passes === measured.length : null,
    requiredMean: req.length ? req.reduce((a, [f, t]) => a + f / t, 0) / req.length : null,
    loadedRate: loaded.length ? loaded.filter(Boolean).length / loaded.length : null,
    triggerOkRate: trig.length ? trig.filter(Boolean).length / trig.length : null,
    meanCostUsd: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
    // The shape scoreVerdict reads, so a contract case gets the same verdict rule as a lift test.
    usage: usageRows.length ? { n: usageRows.length, avgCostUsd: mean('costUsd'), avgCredits: mean('credits'), avgTurns: mean('turns'), avgTokens: mean('total') } : null,
    lastFinalText: [...runs].reverse().find((r) => r.status !== 'pass' && r.finalText)?.finalText ?? null,
    lastPrompt: runs.find((r) => r.prompt)?.prompt ?? null,
    // The judge's pass rate over the runs it graded (advisory; see lib/judge.mjs).
    judgePassRate: (() => {
      const j = runs.map((r) => r.judge).filter((x) => x && typeof x.pass === 'boolean');
      return j.length ? j.filter((x) => x.pass).length / j.length : null;
    })(),
    judgeCalibration: runs.find((r) => r.judge?.calibration)?.judge.calibration ?? null,
  };
}

/**
 * @returns {null | { cases, triggers, summary, current: { contractSha } }}
 *   null when the skill has never had a contract lift run.
 */
/** The retired fixed dirs, still read for history. They are never the headline. */
const LEGACY_DIRS = ['claude-code', 'kiro-cli'];
/** Results dirs for registry providers: `contract/<provider>/` (`api` is the pre-rename name of anthropic). */
const REGISTRY_DIRS = [...Object.keys(PROVIDERS), 'api'];
const KNOWN_DIRS = [...REGISTRY_DIRS, ...LEGACY_DIRS];

/** Every (provider, model, loopVersion) group that has a run under a results dir. The dir name stands
 *  in for the harness stamp on a run that carries none. */
function groupsIn(root, dirName) {
  const keys = new Map();
  for (const group of readdirSync(root)) {
    for (const cond of ['noskill', 'skill']) {
      for (const r of readRuns(join(root, group, cond))) {
        if (r.agentRan === false) continue;
        const g = groupOf({ ...r, harness: r.harness ?? dirName });
        keys.set(g.key, g);
      }
    }
  }
  return keys;
}

/**
 * Per group, never pooled: `{ ...headline, byHarness: { '<provider>|<model>|<loopVersion>': r, 'claude-code': r, ... } }`.
 * A registry provider's runs live under `contract/<provider>/` and are split by (provider, model,
 * loopVersion); the legacy `claude-code` / `kiro-cli` dirs and a pre-split layout are read for history
 * under their own keys. The headline is the first registry group (newest evalId first) and says which
 * (`harness`, `group`). Legacy and unknown groups are never the headline while a registry group
 * exists; with none, the headline falls back to claude-code, then kiro-cli, then unknown, with
 * `headlineIsLegacy: true`.
 */
export function readContractResult(skill, opts = {}) {
  const resultsRoot = opts.resultsRoot ?? BENCH_RESULTS_DIR;
  const root = join(resultsRoot, `skill-${skill}`, 'contract');
  if (!existsSync(root)) return null;
  const byHarness = {};
  for (const h of LEGACY_DIRS) {
    const r = readContractRoot(skill, join(root, h), opts);
    if (r) byHarness[h] = { ...r, harness: h, group: groupOf({ harness: h }) };
  }
  for (const dirName of REGISTRY_DIRS) {
    const dir = join(root, dirName);
    if (!existsSync(dir)) continue;
    for (const [key, g] of [...groupsIn(dir, dirName)].sort(([a], [b]) => a.localeCompare(b))) {
      const r = readContractRoot(skill, dir, opts, [], (run) => groupOf({ ...run, harness: run.harness ?? dirName }).key === key);
      if (r) byHarness[key] = { ...r, harness: g.provider, group: g };
    }
  }
  // A layout from before results were split by harness: read as one, labelled unknown.
  const legacy = readdirSync(root).some((d) => !KNOWN_DIRS.includes(d)) ? readContractRoot(skill, root, opts, KNOWN_DIRS) : null;
  if (legacy) byHarness.unknown = { ...legacy, harness: null, group: groupOf({}) };
  const newest = (r) => [...r.cases.map((c) => c.evalId), ...r.triggers.map((t) => t.evalId)].filter(Boolean).sort().at(-1) ?? '';
  const registryKeys = Object.keys(byHarness).filter((k) => byHarness[k].group?.headlineEligible)
    .sort((a, b) => newest(byHarness[b]).localeCompare(newest(byHarness[a])) || a.localeCompare(b));
  const headlineIsLegacy = registryKeys.length === 0;
  const headline = headlineIsLegacy
    ? (byHarness['claude-code'] ?? byHarness['kiro-cli'] ?? byHarness.unknown ?? null)
    : byHarness[registryKeys[0]];
  return headline ? { ...headline, headlineIsLegacy, byHarness } : null;
}

function readContractRoot(skill, root, { skillsDir = LIVE_SKILLS_DIR, skillSha = null } = {}, skipDirs = [], match = null) {
  if (!existsSync(root)) return null;
  const { contract } = discoverContract(evalDir(skill, skillsDir));
  const currentContractSha = contract ? contractHash(contract) : null;

  const cases = [];
  const triggers = [];
  for (const group of readdirSync(root).sort()) {
    if (skipDirs.includes(group)) continue;
    const dir = join(root, group);
    if (group.startsWith('_trigger__')) {
      const { runs, evalId, ignored } = newestSession(dir, ['skill'], match);
      if (!runs.length) continue;
      const first = runs[0];
      const loads = runs.filter((r) => r.loaded === true).length;
      const measured = runs.filter((r) => r.loaded != null).length;
      triggers.push({
        group, prompt: first.prompt, expected: first.expected, runs: runs.length, measured, loads,
        okRate: measured ? runs.filter((r) => r.status === 'pass').length / measured : null,
        evalId, ignored,
      });
      continue;
    }
    const { runs, evalId, ignored } = newestSession(dir, ['noskill', 'skill'], match);
    if (!runs.length) continue;
    const noskill = arm(runs.filter((r) => r.condition === 'noskill'));
    const withSkill = arm(runs.filter((r) => r.condition === 'skill'));
    const first = runs[0];
    const contractSha = first.contractSha ?? null;
    cases.push({
      case: first.case ?? group, group, trigger: first.trigger ?? null, evalId, ignored,
      noskill, skill: withSkill,
      lift: noskill?.passRate != null && withSkill?.passRate != null ? withSkill.passRate - noskill.passRate : null,
      liftInterval: noskill && withSkill ? diffInterval(noskill.passes, noskill.runs - noskill.unmeasured, withSkill.passes, withSkill.runs - withSkill.unmeasured) : null,
      judgeLift: noskill?.judgePassRate != null && withSkill?.judgePassRate != null ? withSkill.judgePassRate - noskill.judgePassRate : null,
      // The lift test's verdict rule, applied to the procedure: correctness first, then spend/turns.
      verdict: noskill?.passRate != null && withSkill?.passRate != null
        ? scoreVerdict({ outcomePassRate: noskill.passRate, usage: noskill.usage }, { outcomePassRate: withSkill.passRate, usage: withSkill.usage }).verdict
        : null,
      requiredLift: noskill?.requiredMean != null && withSkill?.requiredMean != null ? withSkill.requiredMean - noskill.requiredMean : null,
      // STALE when the ruler or the skill changed after the run; unknown (null) when either is not known.
      contractStale: contractSha && currentContractSha ? contractSha !== currentContractSha : null,
      skillStale: first.skillSha && skillSha ? first.skillSha !== skillSha : null,
      calibrated: first.calibrated ?? null,
      consistencyMeasurable: Math.min(noskill?.runs ?? 0, withSkill?.runs ?? 0) >= CONSISTENCY_K,
    });
  }
  // Wordings of one task (`variants:`) fold under their case. A case is FRAGILE when some wording
  // passes less often WITH the skill than the original wording does.
  const base = cases.filter((c) => !c.group.includes('__variant-'));
  for (const b of base) {
    b.variants = cases.filter((c) => c.group.startsWith(`${b.group}__variant-`));
    const rates = b.variants.map((v) => v.skill?.passRate).filter((x) => x != null);
    b.fragile = b.skill?.passRate != null && rates.some((r) => r < b.skill.passRate);
  }
  cases.length = 0;
  cases.push(...base);
  if (!cases.length && !triggers.length) return null;

  const lifts = cases.map((c) => c.lift).filter((x) => x != null);
  const should = triggers.filter((t) => t.expected === true && t.measured);
  const mustNot = triggers.filter((t) => t.expected === false && t.measured);
  const rate = (list, pick) => {
    const n = list.reduce((a, t) => a + t.measured, 0);
    return n ? list.reduce((a, t) => a + pick(t), 0) / n : null;
  };
  return {
    cases,
    triggers,
    summary: {
      casesMeasured: lifts.length,
      casesTotal: contract?.cases.length ?? null,
      meanLift: lifts.length ? lifts.reduce((a, b) => a + b, 0) / lifts.length : null,
      // Loaded when it should — of every should_fire run. And loaded when it must not.
      fireRate: rate(should, (t) => t.loads),
      falseFireRate: rate(mustNot, (t) => t.loads),
      stale: cases.some((c) => c.contractStale || c.skillStale),
      fragile: cases.filter((c) => c.fragile).map((c) => c.case),
      withVariants: cases.filter((c) => c.variants.length).length,
      consistencyMeasurable: cases.length > 0 && cases.every((c) => c.consistencyMeasurable),
    },
    current: { contractSha: currentContractSha },
  };
}
