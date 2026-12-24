/**
 * outcome.mjs — label a finalized session success | failure | unknown.
 *
 * Honest about what's cheap vs lossy (per the design spec's phasing):
 *   - in-session text-pattern heuristic on captured test/CI commands: CHEAP, always available,
 *     but a heuristic — Claude's `tool_response` for Bash has no exit-code field (confirmed
 *     empirically during this build), so this reads stdout/stderr for pass/fail markers first.
 *     Agents that do record an `exit_code` (Codex) get it as a fallback when the text is
 *     inconclusive. See classifyTestStep.
 *   - explicit 👍/👎: CHEAP once a caller exists to record it (not built yet — no UI/CLI
 *     surface asks for feedback on a specific skill invocation yet).
 *   - gh PR merged/closed reconcile: RETIRED 2026-09-24 — it queried the launch repo only, so
 *     PRs elsewhere read as "not found", and it checked the first PR mentioned rather than the
 *     one the session opened. See combineOutcome.
 * Transcript-based correction detection is implemented in lib/corrections.mjs and deliberately does
 * NOT change this label (see combineOutcome), so canary failure rates keep their meaning.
 * Still deferred: revert detection.
 */

import { getSession, saveSession } from './session-store/index.mjs';

const TEST_COMMAND_RE = /\b(npm test|npm run test|npm run ms:selftest|yarn test|pytest|python[0-9.]*\s+-m\s+unittest|jest|mocha|go test|node --test)\b/;

/**
 * The WHOLE command is one test run: `VAR=value` assignments, an optional runner prefix, the test
 * command, its arguments, an optional trailing `2>&1`. Only then is the exit code the test run's own.
 * `npm test | tail` exits 0 when tests fail, `cd x && npm test` can fail on the `cd`, and
 * `rg "npm test"` runs no tests. An unknown outcome is better than a wrong one.
 */
const SINGLE_TEST_RUN_RE = new RegExp(
  String.raw`^[ \t]*(?:[A-Za-z_]\w*=(?:"[^"|;&\n]*"|'[^'|;&\n]*'|[^\s"'|;&]*)[ \t]+)*`
  + String.raw`(?:(?:npx(?:[ \t]+(?:-y|--yes))?|bunx|pnpm[ \t]+exec|yarn|uv[ \t]+run|poetry[ \t]+run|python[0-9.]*[ \t]+-m)[ \t]+)?`
  + String.raw`(?:${TEST_COMMAND_RE.source})(?=\s|$)[^|;&\n]*(?:2>&1[ \t]*)?$`,
);

/**
 * Verdicts are read from STRUCTURED summary output, in confidence order, never from loose words.
 *
 * The previous version matched a word list — FAIL|FAILED|failing|AssertionError|Error:|✗ — anywhere
 * in the output, and that mislabels constantly because test OUTPUT contains test NAMES. A real
 * session here was marked `failure` on the strength of:
 *
 *   # Subtest: inSessionOutcome detects a failing test command from output markers
 *   ok 13 - inSessionOutcome detects a failing test command from output markers
 *
 * — a PASSING test whose name contains "failing". Meanwhile a pytest run that printed nothing but
 * progress dots was labelled `unknown`, because no word in the list appeared at all.
 *
 * So: count-based signals first (`# fail 0`, `3 passed`), then framework-structured per-test markers
 * (pytest's `FAILED [ 42%]`), then TAP's `not ok`. If none of those appear, the answer is `unknown` —
 * which is a real answer here, since an unlabelled session is simply excluded from clustering rather
 * than treated as a failure.
 */
const NODE_TAP_FAIL_COUNT_RE = /^#\s*fail\s+(\d+)\s*$/m;
// pytest/jest say "N failed / N passed"; mocha says "N failing / N passing". The required DIGIT is
// what keeps these safe from test names — "detects a failing test" has no count in front of it.
const COUNT_FAILED_RE = /\b(\d+)\s+(?:failed|failing)\b/i;
const COUNT_PASSED_RE = /\b(\d+)\s+(?:passed|passing)\b/i;
// pytest prints "<test id> FAILED [ 94%]" / "ERROR [ 94%]" per test — structural, not a name.
const PYTEST_FAILED_RE = /\b(?:FAILED|ERROR)\s+\[/;
const TAP_NOT_OK_RE = /^not ok\b/m;
const EXPLICIT_ALL_PASSED_RE = /\bAll tests passed\b/i;
// unittest prints "FAILED (failures=2, errors=1)" or "Ran 5 tests in 0.1s\n\nOK" -- structural, not test names.
const UNITTEST_FAILED_RE = /^FAILED \((?:failures|errors)=\d+/m;
const UNITTEST_OK_RE = /^Ran \d+ tests? in [\d.]+s\s*\n+OK\b/m;

/** @returns {'success'|'failure'|null} null = ran a test command but said nothing conclusive. */
export function classifyTestOutput(output) {
  if (typeof output !== 'string' || output.length === 0) return null;

  // 1. node --test's own summary is exact: "# fail 0" is a pass, "# fail 3" is not.
  const nodeFail = output.match(NODE_TAP_FAIL_COUNT_RE);
  if (nodeFail) return Number(nodeFail[1]) > 0 ? 'failure' : 'success';

  // 2. Counted summaries (pytest, jest). A non-zero failure count wins over any passes.
  const failed = output.match(COUNT_FAILED_RE);
  if (failed && Number(failed[1]) > 0) return 'failure';
  const passed = output.match(COUNT_PASSED_RE);
  if (passed && Number(passed[1]) > 0) return 'success';

  // 3. Framework-structured per-test failure lines.
  if (PYTEST_FAILED_RE.test(output)) return 'failure';
  if (UNITTEST_FAILED_RE.test(output)) return 'failure';
  if (UNITTEST_OK_RE.test(output)) return 'success';
  if (TAP_NOT_OK_RE.test(output)) return 'failure';

  // 4. An explicit all-clear sentence.
  if (EXPLICIT_ALL_PASSED_RE.test(output)) return 'success';

  return null;
}

function classifyTestStep(step) {
  const cmd = step?.tool_input?.command || '';
  if (!TEST_COMMAND_RE.test(cmd)) return null;
  const verdict = classifyTestOutput(`${step.tool_response?.stdout || ''}\n${step.tool_response?.stderr || ''}`);
  if (verdict) return verdict;
  const code = step.tool_response?.exit_code;
  if (typeof code !== 'number' || !SINGLE_TEST_RUN_RE.test(cmd)) return null;
  return code === 0 ? 'success' : 'failure';
}

/**
 * Last conclusive test verdict inside a span of steps (inclusive indices; defaults to every step).
 * Shares classifyTestStep with inSessionOutcome, so there is one definition of "conclusive".
 * @returns {'success'|'failure'|null} null = no conclusive run in the span.
 */
export function finalConclusiveRun(steps, from = 0, to = Infinity) {
  const list = Array.isArray(steps) ? steps : [];
  const lo = Math.max(0, Number.isFinite(from) ? from : 0);
  const hi = Math.min(list.length - 1, Number.isFinite(to) ? to : list.length - 1);
  for (let i = hi; i >= lo; i--) {
    const v = classifyTestStep(list[i]);
    if (v) return v;
  }
  return null;
}

/**
 * Cheap, always-available signal: did the session END with its tests green?
 *
 * The LAST conclusive test run wins, not "any failure anywhere". Development is
 * run -> fail -> fix -> pass, so "any failure" labels a perfectly successful session as a failure:
 * one real session here had 34 passing runs and 7 failing ones and came out `failure`. Since
 * clustering only draws authoring candidates from `outcome === 'success'`, that rule alone was enough
 * to starve the pipeline of every candidate it might have proposed.
 *
 * Steps are captured in order, so the final verdict is the state the developer left things in.
 */
export function inSessionOutcome(session) {
  const classified = (session.steps || []).map(classifyTestStep).filter(Boolean);
  return classified.length ? classified[classified.length - 1] : 'unknown';
}

/**
 * Combine every available signal. Explicit feedback (when present) wins outright — it's the
 * one signal a human gave on purpose. `unknown` from every source stays `unknown` — it is not
 * itself evidence of anything.
 *
 * There is no PR signal any more. It asked `gh` whether a PR the session mentioned had merged,
 * with no repo, so any PR outside the launch repo resolved to "not found" — and it read the first
 * PR mentioned, not the one the session opened. The label no longer gates clustering either
 * (every real session is clustered); it only feeds heal candidates and the canary.
 */
export function combineOutcome({ explicitFeedback, inSession }) {
  if (explicitFeedback === 'up') return 'success';
  if (explicitFeedback === 'down') return 'failure';
  if (inSession && inSession !== 'unknown') return inSession;
  return 'unknown';
}

/**
 * Compute and persist the outcome for one finalized session.
 *
 * `steps` replaces the stored steps for the verdict only: the caller passes a parent's steps with its
 * subagents folded in, so tests a subagent ran count. The stored record keeps its own steps.
 */
export async function labelSession(sessionId, { explicitFeedback, steps } = {}) {
  const session = await getSession(sessionId);
  if (!session) return { labeled: false, reason: 'not-found' };

  const inSession = inSessionOutcome(steps ? { steps } : session);
  const outcome = combineOutcome({ explicitFeedback, inSession });

  await saveSession({ ...session, outcome, outcomeSignals: { inSession, explicitFeedback: explicitFeedback ?? null } });
  return { labeled: true, outcome };
}
