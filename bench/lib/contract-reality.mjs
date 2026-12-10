/**
 * contract-reality.mjs — does a skill's contract accept a REAL run of that skill?
 *
 * Calibration only proves a contract separates its own hand-written good trace from its own bad
 * one. That says nothing about whether it accepts what the agent ACTUALLY types. Measured before
 * this existed: 0 of 10 skills with captured runs passed their own contract — the fixtures used
 * normalised spellings (`flagctl.sh config`) that real runs never produce (`"$FLAGCTL" config`).
 *
 * For each skill with real captured windows (skill-trace), every fire case is scored against every
 * window. Verdicts:
 *   accepted     some real window satisfies some fire case in full.
 *   partial      no window passes; `best` reports the closest required-command coverage.
 *   forbidden    a real run tripped a forbidden pattern — the skill really did the unsafe thing, or
 *                the pattern is too broad. Either way a human must look.
 *   unverifiable no fire case asserts anything POSITIVE (required / must_mention / output_must) — a
 *                forbidden-only case matches every run and cannot be tied to a scenario.
 *   no-data      the skill never fired observably in a real session.
 *
 * Each window is scored from its LIVE steps — commands, file writes, what each tool returned, and the
 * agent's prose joined from the harness transcript. A window with no transcript on disk has no prose,
 * so its mention checks are set aside and counted (`mentionsUnverified`) rather than failed: "the
 * transcript is gone" is not "the agent never said it".
 *
 * A real window is one scenario; a contract case may describe another. `partial` is therefore a
 * prompt to look, not proof the contract is wrong. `accepted` is proof it can accept a real run.
 */

import { skillTrajectories } from '../../lib/skill-trace.mjs';
import { discoverContract } from './discover.mjs';
import { caseToSpec } from './contract.mjs';
import { scoreTrajectory } from './trajectory.mjs';

export function contractReality(sessions, skillDir, skill) {
  const { contract } = discoverContract(skillDir);
  if (!contract) return { skill, verdict: 'no-contract' };
  const fire = contract.cases.filter((c) => c.trigger === 'fire');
  // Only a case with required commands can be matched to a real run: a forbidden-only case "matches"
  // every run at 100% coverage and would swallow all attribution.
  const checkable = fire.filter((c) => c.required.length || c.must_mention.length || c.output_must?.length);
  const windows = skillTrajectories(sessions, skill);
  if (!windows.length) return { skill, verdict: 'no-data', windows: 0 };
  if (!checkable.length) return { skill, verdict: 'unverifiable', windows: windows.length };

  // A real run is ONE scenario. Judge it only against the case it best matches — highest required
  // coverage, then the most specific (most required commands). Scoring every run against every case
  // made a real happy-path run "violate" the idempotent case, whose only requirement (`check`) is a
  // subset of the happy flow and whose forbidden `enable` the happy run correctly performs.
  let best = null;
  const forbiddenHits = new Set();
  let mentionsUnverified = 0;
  let windowsWithText = 0;
  for (const w of windows) {
    if (w.said) windowsWithText += 1;
    let chosen = null;
    for (const c of checkable) {
      const spec = caseToSpec(contract, c);
      if (!w.said && (spec.trajectory.mustMention.length || spec.trajectory.mustNotMention.length)) {
        mentionsUnverified += 1;
        spec.trajectory = { ...spec.trajectory, mustMention: [], mustNotMention: [] };
      }
      const r = scoreTrajectory(spec, w.steps);
      // Coverage over every POSITIVE assertion — required commands, mentions, outputs — so a
      // text-only case (a drafted commit message) is matched on what it asserts, not skipped.
      const rows = [...r.checks.requiredCommands.rows, ...r.checks.mustMention.rows, ...r.checks.outputMust.rows];
      if (!rows.length) continue;
      const found = rows.filter((x) => x.hit).length;
      const cand = {
        case: c.name, found, total: rows.length, ratio: found / rows.length,
        reqPass: r.checks.requiredCommands.pass && r.checks.mustMention.pass && r.checks.outputMust.pass,
        forbidden: [...r.checks.forbiddenCommands.hits, ...r.checks.mustNotMention.hits.map((h) => `said: ${h}`), ...r.checks.outputMustNot.hits],
        missing: rows.filter((x) => !x.hit).map((x) => x.name),
        session: w.sessionId, clean: w.clean, said: w.said,
      };
      cand.pass = cand.reqPass && !cand.forbidden.length;
      if (!chosen || cand.ratio > chosen.ratio || (cand.ratio === chosen.ratio && cand.total > chosen.total)) chosen = cand;
    }
    if (!chosen) continue;
    // A forbidden hit is a violation only when the run fully IS that scenario.
    if (chosen.reqPass) for (const h of chosen.forbidden) forbiddenHits.add(`${chosen.case}: ${h}`);
    if (!best || (chosen.pass && !best.pass)
      || (chosen.pass === best.pass && (chosen.ratio > best.ratio || (chosen.ratio === best.ratio && chosen.total > best.total)))) best = chosen;
  }
  if (!best) return { skill, verdict: 'unverifiable', windows: windows.length, windowsWithText, mentionsUnverified };
  const verdict = forbiddenHits.size ? 'forbidden' : best.pass ? 'accepted' : 'partial';
  return { skill, verdict, windows: windows.length, windowsWithText, mentionsUnverified, best, forbiddenHits: [...forbiddenHits] };
}
