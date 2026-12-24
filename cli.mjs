#!/usr/bin/env node
/**
 * cli.mjs — the single entrypoint for every meta-skills verb (npm scripts wrap this).
 * Usage: node .ai-shared/metaskills/cli.mjs <verb> [...args]
 */

import { getConfig } from './lib/config.mjs';
import { describeRunner } from './lib/providers/registry.mjs';
import { resolveRunner } from './lib/providers/runner.mjs';
import { readNdjson } from './lib/store.mjs';
import { DROPPED_LOG_PATH, LIBRARY_ROOT, SUPPORT_ROOT, APP_ROOT } from './lib/paths.mjs';
import { ensureSupport } from './lib/library-support.mjs';
import { loadManagedSecrets } from './lib/secrets.mjs';
import { listSessions, currentBackendName } from './lib/session-store/index.mjs';
import { usageReport } from './lib/skill-usage.mjs';
import { contractCoverage } from './lib/contract-coverage.mjs';

const [verb, ...args] = process.argv.slice(2);

/**
 * `contracts` — coverage of the single-file trajectory contracts across the library. Read-only, free.
 * Shows what still needs a contract so "every skill has listed commands" can be tracked to done.
 */
async function cmdContracts(argv) {
  const cov = await contractCoverage();
  if (argv.includes('--json')) { console.log(JSON.stringify(cov, null, 2)); return; }
  const pct = cov.needContract.length + cov.covered.length
    ? Math.round((100 * cov.covered.length) / (cov.needContract.length + cov.covered.length)) : 100;
  console.log(`contract coverage: ${cov.covered.length}/${cov.covered.length + cov.needContract.length} trajectory skills (${pct}%)\n`);
  console.log(`covered (${cov.covered.length}):`);
  for (const r of cov.covered) console.log(`  ✓ ${r.name}  (${r.cases} cases)`);
  if (cov.broken.length) { console.log(`\nBROKEN — has a contract that does not parse/calibrate (${cov.broken.length}):`); for (const r of cov.broken) console.log(`  ✗ ${r.name}: ${r.reason}`); }
  console.log(`\nMISSING a contract — action/plan skills, most-used first (${cov.needContract.length}):`);
  for (const r of cov.needContract) console.log(`  ${String(r.trigger_count).padStart(3)}  ${r.name} (${r.type})`);
  console.log(`\nskills with only a .example.md validation and no contract (${cov.artifact.length}): ${cov.artifact.map((r) => r.name).join(', ') || '(none)'}`);
  console.log(`(a file-maker keeps a tests/<name>.example.md — a VALIDATION file with a known-good example output — beside its eval-contract.md; the contract grades the write process, the .example.md grades the content.)`);
  console.log(`\nnot testable — pure reference, no commands (${cov.nonTestable.length}): ${cov.nonTestable.map((r) => r.name).join(', ') || '(none)'}`);
}

/**
 * `skills:usage` — the most-used-first library view. Read-only: it derives usage from the real
 * session corpus and joins the classification + stored status, never writing anything. `--json`
 * emits the whole report for tooling.
 */
async function cmdSkillsUsage(argv) {
  const report = await usageReport();
  if (argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }

  const fmtDate = (d) => (d ? String(d).slice(0, 10) : '—');
  const row = (r) => `${String(r.trigger_count).padStart(3)}  ${(r.type || '?').padEnd(9)} `
    + `${r.mutation === true ? 'mut ' : r.mutation === false ? '    ' : '?   '} `
    + `${r.status.padEnd(6)} ${r.last_eval_status.padEnd(4)} ${fmtDate(r.last_triggered_at)}  ${r.name}`;

  console.log(`skill usage — most used first (from ${report.realCount} real sessions)`);
  if (report.excludedNote) console.log(`  (${report.excludedNote})`);
  console.log(`\n cnt  type      mut  status eval last-fired  skill`);
  for (const r of report.records) console.log(row(r));

  console.log(`\nnext to contract (used, draft, action|plan, mutation known):`);
  if (!report.contractQueue.length) console.log('  (none)');
  for (const r of report.contractQueue) console.log(`  ${String(r.trigger_count).padStart(3)}  ${r.name} (${r.type}${r.mutation ? ', mutating' : ''})`);

  console.log(`\nunused (trigger_count = 0) — park or leave draft, no tests this pass: ${report.unused.length}`);
  console.log(`no eval yet: ${report.noEval.length}`);
  if (report.unclassifiedUsage.length) {
    console.log(`\nfired but not a canonical library skill (global/renamed):`);
    for (const u of report.unclassifiedUsage) console.log(`  ${String(u.trigger_count).padStart(3)}  ${u.name}`);
  }
}

async function cmdStatus() {
  const { captureStatus } = await import('./hooks/install-hooks.mjs');
  const config = getConfig();
  const capture = captureStatus();
  const { captureStatusReport } = await import('./lib/capture/scan.mjs');
  const { folders, harnesses, lastScan } = await captureStatusReport();
  const words = { ready: 'ready', absent: 'not found', pending: 'found, not supported yet', unreadable: 'cannot be read' };
  console.log(`recording: ${folders.filter((f) => f.record).length} of ${folders.length} folder(s)`);
  if (folders.some((f) => f.error)) console.log('  the recording settings cannot be read, so nothing is recorded');
  console.log(`agents: ${harnesses.map((h) => `${h.label} ${words[h.state]}`).join(', ')}`);
  console.log(`last scan: ${lastScan ? `${lastScan.at}, ${lastScan.recorded} session(s) recorded` : 'never'}`);
  console.log(`Claude Code hooks (optional): ${capture.enabled ? 'installed' : 'not installed'} (${capture.settingsPath})`);

  console.log(`session storage backend: ${currentBackendName()}`);
  const finalizedCount = (await listSessions()).length;
  console.log(`finalized sessions: ${finalizedCount}`);

  const dropped = readNdjson(DROPPED_LOG_PATH);
  console.log(`dropped entries: ${dropped.length}`);

  {
    const job = resolveRunner('author', config);
    console.log(`authoring provider: ${describeRunner(job.provider, job.model).label}${job.model ? ` (${job.model})` : ''}`);
  }
}

function settingsFlag(argv) {
  const i = argv.indexOf('--settings');
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) { console.error('--settings needs a file path'); process.exit(2); }
  return v;
}

async function cmdCaptureInstall(argv = []) {
  const { install } = await import('./hooks/install-hooks.mjs');
  const result = install({ settingsPath: settingsFlag(argv) });
  console.log(`installed hooks into ${result.settingsPath}: ${result.installed.join(', ')}`);
}

async function cmdCaptureUninstall(argv = []) {
  const { uninstall } = await import('./hooks/install-hooks.mjs');
  const result = uninstall({ settingsPath: settingsFlag(argv) });
  console.log(`removed hook events from ${result.settingsPath}: ${result.removed.join(', ') || '(none installed)'}`);
}



async function cmdIngest() {
  const { acquireLock, LockHeldError } = await import('./lib/locks.mjs');
  const { scanSessions } = await import('./lib/capture/scan.mjs');
  const { idleSweep } = await import('./lib/session.mjs');
  let lock;
  try { lock = acquireLock('capture-ingest'); } catch (err) {
    if (!(err instanceof LockHeldError)) throw err;
    console.error('the hub is already collecting sessions; try again in a few minutes');
    process.exit(1);
  }
  try {
    await scanSessions({ log: (line) => console.log(line) });
    const results = await idleSweep();
    console.log(`idle sweep: ${results.length} session(s) processed`);
    for (const r of results) console.log(`  ${r.sessionId}: ${r.finalized ? 'finalized' : r.reason}`);
  } finally {
    lock.release();
  }
}

async function cmdGate([skillDirArg, nameArg]) {
  if (!skillDirArg || !nameArg) {
    console.error('Usage: node cli.mjs gate <staged-skill-dir> <skill-name>');
    process.exit(1);
  }
  const { runGates } = await import('./lib/gates.mjs');
  const result = await runGates(skillDirArg, nameArg);
  for (const row of result.rows) {
    const icon = row.pass === null ? '○' : row.pass ? '✓' : '✗';
    console.log(`  ${icon} ${row.label}`);
  }
  console.log(`\nStructure score: ${result.structureScore}/100 (threshold ${result.passingScore})`);
  console.log(result.overallPass ? '✓ overall PASS' : '✗ overall FAIL');
  if (!result.overallPass) process.exit(1);
}

async function cmdRedactCheck() {
  const dropped = readNdjson(DROPPED_LOG_PATH);
  console.log(`${dropped.length} dropped entries in ${DROPPED_LOG_PATH}`);
  const byReason = {};
  for (const d of dropped) byReason[d.reason] = (byReason[d.reason] || 0) + 1;
  for (const [reason, count] of Object.entries(byReason)) console.log(`  ${reason}: ${count}`);
}

async function cmdRedactRescrub(args) {
  const apply = args.includes('--apply');
  const { rescrubSessions } = await import('./lib/rescrub.mjs');
  const totals = await rescrubSessions({ apply, log: (line) => console.log(`  ${line}`) });
  if (!apply && totals.changed) console.log('\nRe-run with --apply to write these changes.');
}

async function cmdRunJob([jobName]) {
  if (!jobName) {
    console.error('Usage: node cli.mjs run <capture-ingest|cluster|author|gate|canary-monitor>');
    process.exit(1);
  }
  const { runJob } = await import('./lib/scheduler.mjs');
  const record = await runJob(jobName, { trigger: 'manual', onLog: (_, line) => console.log(`  ${line}`) });
  console.log(`\n${jobName}: ${record.status}`);
  if (record.status === 'failed') process.exit(1);
}

async function cmdServe() {
  // As process 1 in a container, node gets no default signal handling, so without these the hub is
  // killed after the stop timeout. Installed before the build, which can take minutes on a first start.
  const building = new AbortController();
  let app = null;
  let stopping = false;
  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    console.log(`${sig}: stopping`);
    building.abort();
    if (!app) process.exit(0);
    app.supervisor.stop();
    app.server.close(() => process.exit(0));
    // Requests in flight get a second to finish; an open event stream never would.
    setTimeout(() => app.server.closeAllConnections(), 1000);
    setTimeout(() => process.exit(0), 3000);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Keep the built UI current on every start, so running the service is the only step — no separate
  // `npm run ms:ui:build` after a pull. Best-effort: never blocks the server from starting.
  const { ensureFrontendBuilt } = await import('./web/ensure-built.mjs');
  await ensureFrontendBuilt({ signal: building.signal });
  // The Claude Code hooks are optional, and installed here only when capture.autoInstall is on.
  const { ensureInstalled } = await import('./hooks/install-hooks.mjs');
  try {
    const r = ensureInstalled({ log: (l) => console.log(l) });
    if (r.skipped === 'already installed') console.log('capture: hooks already installed');
    else if (r.skipped && r.skipped !== 'disabled in config') console.log(`capture: hooks not installed — ${r.skipped}`);
  } catch (err) {
    // Never let a settings-file problem stop the server booting.
    console.error(`capture: could not verify hooks — ${err.message}`);
  }
  const { start } = await import('./web/server.mjs');
  app = await start();
  const { ingestOnStart } = await import('./lib/scheduler.mjs');
  ingestOnStart().catch((err) => console.error(`capture: the scan at start failed (${err.code ?? err.name})`));
}

async function cmdDbSetup() {
  const { ensureReady, currentBackendName } = await import('./lib/session-store/index.mjs');
  const backend = currentBackendName();
  if (backend !== 'dynamodb') {
    console.log(`session storage backend is "${backend}" — nothing to provision (only dynamodb needs this)`);
    return;
  }
  const result = await ensureReady();
  console.log(result.created ? 'created the DynamoDB table' : 'DynamoDB table already exists — no change');
}

async function cmdMerge([candidateId]) {
  if (!candidateId) {
    console.error('Usage: node cli.mjs merge <candidateId>');
    process.exit(1);
  }
  const { deliverCandidate } = await import('./lib/merge.mjs');
  const result = await deliverCandidate(candidateId);
  console.log(`${candidateId}: ${result.status}`);
  if (result.delivery) console.log(JSON.stringify(result.delivery, null, 2));
  if (result.status === 'failed') { console.error(result.failureReason); process.exit(1); }
}

/**
 * Score the live skill corpus with the SkillsBench tiers. Read-only and free — it never calls a
 * model. Advisory throughout, so this ALWAYS exits 0: it is a report to act on, not a gate.
 */
async function cmdEval([nameArg]) {
  const { evaluateSkillDir, readTier3Result, MIN_COST_RUNS } = await import('./lib/skill-eval.mjs');
  const { SKILLS_DIR, LIVE_SKILLS_DIR, LIBRARY_LAYOUT } = await import('./lib/paths.mjs');
  const { listSkills } = await import('./lib/skill-locator.mjs');

  const skills = listSkills().filter((s) => !nameArg || s.name === nameArg);

  if (skills.length === 0) {
    const where = LIBRARY_LAYOUT === 'domain' && SKILLS_DIR === LIVE_SKILLS_DIR ? LIBRARY_ROOT : SKILLS_DIR;
    console.error(nameArg ? `no skill named "${nameArg}" in ${where}` : `no skills in ${where}`);
    process.exit(1);
  }

  const dirOf = new Map(skills.map((s) => [s.name, s.dir]));
  const results = skills.map((s) => evaluateSkillDir(s.dir, s.name)).filter(Boolean);

  // Nearest neighbours are a CORPUS property, so they are computed over every skill and then read
  // for whichever ones are being reported. Computing them over a filtered set would tell a
  // single-skill run it has no neighbours — an absence manufactured by the filter.
  const { snapshotLibrary } = await import('./lib/library-eval.mjs');
  const health = snapshotLibrary().health;
  results.sort((a, b) => a.rubric.total - b.rubric.total || b.tokens - a.tokens);

  // Each result already carries its per-skill test coverage (evaluateSkillDir discovered it for the
  // rubric.tested criterion). Add the empirical (Tier-3) A/B where one has been run. Both are honest
  // about absence: no tests reads as "-", never as a pass; no A/B result reads as "unmeasured".
  // Calibration is free and deterministic, so it is computed for every skill on every report. It
  // answers the question that has to come BEFORE any Tier-3 number: has this case been shown to
  // separate a known-good result from a known-bad one? A case that has not is not a failing skill,
  // it is an unread instrument, and its lift must never render as a value.
  const { calibrationStatus } = await import('./bench/lib/calibrate.mjs');
  const { specHash } = await import('./bench/lib/test-spec.mjs');
  for (const r of results) {
    r.calibration = calibrationStatus(r.tests.specs, dirOf.get(r.name));
    // The lift experiment runs the first non-probe test, exactly as run-skill-test.mjs selects it;
    // matching that selection is what lets the stored result be compared against the current ruler.
    const liftSpec = r.tests.specs.find((s) => s.kind !== 'probe');
    const liftCal = liftSpec ? r.calibration?.results.find((c) => c.test === liftSpec.name) : null;
    r.tier3 = readTier3Result(r.name, undefined, {
      currentTestSha: liftSpec ? specHash(liftSpec) : null,
      currentlyCalibrated: liftCal ? liftCal.calibrated : null,
    });
  }

  const pad = (v, n) => String(v).padEnd(n);
  console.log(pad('skill', 32), pad('tok', 6), pad('rubric', 8), pad('advisory', 9), pad('safety', 8), pad('tests', 6), pad('calib', 7), 'anti-patterns');
  console.log('-'.repeat(98));
  for (const r of results) {
    const safety = r.safety.pass
      ? (r.safety.warnings.length ? `warn:${r.safety.warnings.length}` : 'ok')
      : 'HIT';
    const tests = r.tests.errors.length ? `ERR:${r.tests.errors.length}` : (r.tests.specs.length || '-');
    // '-' means no tests at all; "0/2" means tests exist and none of them has been shown to
    // discriminate. Collapsing those two into one symbol would let "nobody wrote a test" read
    // exactly like "the test is broken".
    const calib = r.calibration ? `${r.calibration.calibrated}/${r.calibration.total}` : '-';
    console.log(
      pad(r.name, 32),
      pad(r.tokens, 6),
      pad(`${r.rubric.total}/${r.rubric.max}${r.rubric.pass ? '' : ' ✗'}`, 8),
      pad(`${r.advisory.passed}/${r.advisory.total}`, 9),
      pad(safety, 8),
      pad(tests, 6),
      pad(calib, 7),
      r.antiPatterns.map((a) => a.id.replace('anti.', '')).join(',') || '-',
    );
  }

  const n = results.length;
  const sum = (f) => results.reduce((acc, r) => acc + f(r), 0);
  console.log(`\n${n} skill(s) · ${sum((r) => r.tokens).toLocaleString()} tokens total`);
  console.log(`rubric pass (>=${results[0].rubric.threshold}/${results[0].rubric.max}): `
    + `${results.filter((r) => r.rubric.pass).length}/${n} · mean ${(sum((r) => r.rubric.total) / n).toFixed(2)}`);
  // Advisory, and reported separately from safety so a path bug is never mistaken for a safety hit.
  const pathHits = results.filter((r) => r.machinePaths?.length);
  if (pathHits.length) {
    console.log('\nhardcoded machine paths in runnable commands (advisory — these break on any '
      + 'machine laid out differently; resolve with `npm run repo:path -- <repo>`):');
    for (const r of pathHits) {
      for (const h of r.machinePaths) console.log(`  ${r.name}: ${h.file} — ${h.line.slice(0, 80)}`);
    }
  }

  // Who each skill sits closest to. Advisory, approximate, and deliberately NOT a score: the scale
  // is uncalibrated (see COLLISION_THRESHOLD), so this is a lead to follow — "sharpen your
  // triggers against this neighbour" — never a number to hit.
  const near = results
    .map((r) => ({ name: r.name, n: (health.nearest[r.name] ?? [])[0] }))
    .filter((x) => x.n)
    .sort((a, b) => b.n.overlap - a.n.overlap);
  if (near.length) {
    console.log('\nnearest neighbour by description overlap (approximate — IDF-weighted Jaccard, a '
      + 'proxy for router confusion, not a measurement and not a score):');
    for (const x of near.slice(0, nameArg ? near.length : 8)) {
      console.log(`  ${pad(x.name, 32)} ${x.n.overlap.toFixed(3)}  ${x.n.skill}`);
    }
    if (!nameArg && near.length > 8) console.log(`  … ${near.length - 8} more (run \`ms:eval <skill>\` for one)`);
  }
  if (health.withoutDescription.length) {
    console.log(`  no readable description (scores 0 against everything — absence, not safety): ${health.withoutDescription.join(', ')}`);
  }

  console.log(`safety hits: ${results.filter((r) => !r.safety.pass).length} · `
    + `warnings: ${results.filter((r) => r.safety.warnings.length).length} · `
    + `anti-patterns: ${results.filter((r) => r.antiPatterns.length).length}`);

  const perCriterion = new Map();
  for (const r of results) {
    for (const c of r.rubric.criteria) {
      const acc = perCriterion.get(c.id) ?? { sum: 0, approximate: c.approximate };
      acc.sum += c.score ?? 0;
      perCriterion.set(c.id, acc);
    }
  }
  console.log('\nmean per rubric criterion (0-2):');
  for (const [id, v] of perCriterion) {
    console.log(`  ${pad(id, 22)} ${(v.sum / n).toFixed(2)}${v.approximate ? '   (approximate — proxy, not a measurement)' : ''}`);
  }

  const withTests = results.filter((r) => r.tests.specs.length > 0);
  const testFiles = sum((r) => r.tests.specs.length);
  console.log(`\ntest coverage: ${withTests.length}/${n} skill(s) have a per-skill test · ${testFiles} test file(s) total`);
  const parseErrs = results.filter((r) => r.tests.errors.length);
  if (parseErrs.length) {
    console.log('test files with PARSE ERRORS (these check nothing until fixed):');
    for (const r of parseErrs) for (const e of r.tests.errors) console.log(`  ${r.name}: ${e}`);
  }

  // Tier 3 is the only tier that answers "does it actually help?" — and it is the half that only
  // brings bad news, so its absence must never read as a pass. Report each measured lift, and count
  // the rest as unmeasured rather than implying they are fine.
  const measured = results.filter((r) => r.tier3);
  const liftMeasured = measured.filter((r) => r.tier3.liftMeasured !== false);
  const regrMeasured = measured.filter((r) => r.tier3.regressionMeasured);
  console.log(`\nempirical (Tier-3): lift ${liftMeasured.length}/${n} measured · `
    + `regression ${regrMeasured.length}/${n} measured`);
  for (const r of measured) {
    const t = r.tier3;
    const pp = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}pp`;
    const lift = t.lift == null ? 'n/a' : `${t.lift >= 0 ? '+' : ''}${t.lift.toFixed(2)}/${t.contentTotal}`;
    // Headline is the whole-test pass-rate delta (includes every forbidden/file check); the gated
    // content lift is a secondary, indicative gradient — never let it read as the verdict.
    // Calibration gates the WORDING, not the storage: the runs stay on disk and stay readable, but
    // an uncalibrated case has no instrument behind it, so its lift is never rendered as a value.
    // This is the rule an early smoke run needed and did not have — it reported "+0pp, skill no
    // better than baseline" from a case carrying a check no correct answer could satisfy.
    const liftCol = t.liftMeasured === false
      ? 'lift UNMEASURED'
      : t.calibrated === false
        ? 'lift UNCALIBRATED — the case has not been shown to separate a known-good result from a '
          + 'known-bad one; run bench/calibrate-case.mjs'
        : `pass-rate ${pp(t.outcomePassRateDelta)} `
          + `(${(t.skill.outcomePassRate * 100).toFixed(0)}% vs ${(t.noskill.outcomePassRate * 100).toFixed(0)}%, `
          + `skill ${t.skill.runs}/noskill ${t.noskill.runs} runs)  ·  gated lift ${lift} (indicative)`;
    // Regression is the other half of the same verdict, so it is printed on the same line as lift
    // and never collapsed into it: a skill with real lift can still be net negative.
    const g = t.regression;
    // The run count is part of the number, not a footnote: at n=1 this is a smoke test, and a line
    // that hides its sample size lets a proof-of-concept read exactly like a measured verdict.
    const sd = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;
    // Both views, always. They disagree precisely when the gate's floor effect hides a real drop.
    const cd = g && g.contentDelta != null
      ? `, content ${sd(g.contentDelta)}${g.rawContentDelta != null && g.rawContentDelta !== g.contentDelta ? ` (raw ${sd(g.rawContentDelta)})` : ''}`
      : '';
    const regrCol = g
      ? `regression ${pp(g.outcomePassRateDelta)}${cd} over ${g.casesMeasured} foreign case(s), `
        + `${g.runsPerCondition} run(s)/condition${g.runsPerCondition < 3 ? ' — SMOKE, not a verdict' : ''}`
        + (g.regressed.length ? ` · WORSE on: ${g.regressed.join(', ')}` : '')
        + (g.contentRegressed.length ? ` · content WORSE on: ${g.contentRegressed.join(', ')}` : '')
      : 'regression: UNMEASURED';
    console.log(`  ${pad(r.name, 22)} ${liftCol}  ·  ${regrCol}`);
    // The scoring rule: correctness must never regress, and SOME benefit — capability or cost — is
    // required. Printed even when calibration/lift render as UNCALIBRATED/UNMEASURED above, because
    // the pass-rate line can be pinned at +0pp (NO HEADROOM) while the cost line underneath it is
    // the actual finding — this line exists specifically so that case is not read as "did nothing".
    if (t.verdict) {
      const VERDICT_LABEL = {
        REGRESSION: '✗ REGRESSION', CAPABILITY_LIFT: '✓ CAPABILITY LIFT',
        EFFICIENCY_LIFT: '✓ EFFICIENCY LIFT', NO_BENEFIT: '✗ NO BENEFIT',
        UNMEASURED_BENEFIT: 'benefit UNMEASURED',
      }[t.verdict] ?? t.verdict;
      const cc = t.costComparison;
      const pp2 = (x) => (x == null ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)}%`);
      const costLine = cc?.measured
        ? `tokens ${pp2(cc.tokensDeltaPct)} · cost ${pp2(cc.costDeltaPct)} · turns ${pp2(cc.turnsDeltaPct)} `
          + `(skill ${cc.skillRuns}/noskill ${cc.noskillRuns} runs w/ usage data`
          + (cc.verdictMeasurable ? ')' : `, below ${MIN_COST_RUNS}/condition — indicative only)`)
        : 'no cost data recorded';
      console.log(`  ${' '.repeat(22)} verdict: ${VERDICT_LABEL} — ${t.verdictReasons.join('; ')}`);
      console.log(`  ${' '.repeat(22)}   ${costLine}`);
    }
    // Consistency is its own line because it can invalidate the line above it: a condition that
    // passed once and failed once is not a half-strength result, it is an unmeasured one.
    for (const [label, c] of [['with skill', t.skill], ['no skills', t.noskill]]) {
      if (!c) continue;
      if (!c.consistencyMeasurable) {
        console.log(`  ${' '.repeat(22)} ${label}: ${c.k} run(s) — consistency not measurable below 3`);
      } else {
        console.log(`  ${' '.repeat(22)} ${label}: pass-all-${c.k} ${c.passAllK ? 'YES' : 'no'} · `
          + `pass-any-${c.k} ${c.passAnyK ? 'yes' : 'NO'} · pass@1 ${(c.passAt1 * 100).toFixed(0)}%`
          + (c.flaky ? '  ⚠ FLAKY — passed some runs and failed others' : ''));
      }
      if (c.staleRunsIgnored) {
        console.log(`  ${' '.repeat(22)} ${label}: ignored ${c.staleRunsIgnored} run(s) left over from an earlier session`);
      }
    }
    // Said on its own line because it changes how the number above should be read, and a reader
    // who skims one line per skill would otherwise take a floor-effect "+0pp" as a clean bill.
    // HEADROOM is the lift-side mirror of `weakProbes` below: a lift case whose skill-free arm
    // already passes cannot show a gap, so "+0pp" there means "no room to measure", not "no help".
    // Said on its own line for the same reason — a one-line skimmer would read the pinned zero as a
    // verdict on the skill rather than on the case.
    if (t.liftMeasured !== false && t.calibrated !== false && t.headroom?.none) {
      console.log(`  ${' '.repeat(22)} NO HEADROOM — the skill-free baseline passes every run, so lift is `
        + 'pinned at +0pp by construction. This is a probe wearing a lift label; write a harder case.');
    }
    // A result scored against an EXPECT block that has since been edited describes a different
    // experiment. Unknown (older runs, written before the stamp) is said as unknown.
    if (t.specStale === true) {
      console.log(`  ${' '.repeat(22)} STALE — these runs were scored against an older version of the test; re-run before quoting them`);
    } else if (t.liftMeasured !== false && t.measuredTestSha == null) {
      console.log(`  ${' '.repeat(22)} unknown-vintage ruler — these runs predate test fingerprinting, so whether the case has since changed cannot be determined`);
    }
    if (g?.weakProbes.length) {
      console.log(`  ${' '.repeat(22)} weak probe — baseline already fails ${g.weakProbes.join(', ')}; `
        + 'pass-rate regression is undetectable there, read the content delta');
    }
  }
  if (liftMeasured.length < n) {
    console.log('  measure lift with:        node bench/run-skill-test.mjs <skill> --runs 3');
  }
  if (regrMeasured.length < n) {
    console.log('  measure regression with:  node bench/run-skill-regression.mjs <skill> --runs 3');
  }
  const uncal = results.filter((r) => r.calibration && !r.calibration.allCalibrated);
  if (uncal.length) {
    console.log(`\ncalibration: ${uncal.length} skill(s) have tests that have NOT been shown to `
      + 'discriminate. Calibration is free and needs no agent — do it before spending runs:');
    console.log('  node bench/calibrate-case.mjs --all');
  }

  console.log('\nAdvisory only — nothing here blocks authoring or delivery.');
}

/**
 * The library-wide regression pass, on demand. Same code path the scheduler's `library-eval` job
 * runs — a manual run and a cron run must never be able to disagree.
 *
 * `--dry-run` reports without advancing the baseline, which is what you want when inspecting the
 * state of the library rather than establishing a new reference point.
 *
 * Exits 0 even with regressions: like `eval`, this is a report to act on. The regression event is
 * durable in state/library-evals.jsonl and the audit log either way.
 */
async function cmdEvalLibrary(argv = []) {
  const { runLibraryEval } = await import('./lib/library-eval.mjs');
  const dryRun = argv.includes('--dry-run');
  const { diff } = await runLibraryEval({ log: (l) => console.log(l), dryRun });
  if (dryRun) console.log('\n--dry-run: baseline NOT advanced');
  if (diff.regressions.length) console.log(`\n${diff.regressions.length} regression(s) recorded.`);
}

/**
 * Import finalized sessions from the file backend into SQLite, then verify the two agree.
 *
 * Deliberately does NOT switch the default backend. Per the data-model spec §6, importing and
 * switching are separate steps with a proof in between — a migration that flipped the config on its
 * way out would remove the chance to check the thing it just did.
 */
async function cmdDbMigrate(argv = []) {
  const { importLocalToSqlite, compareBackends } = await import('./lib/session-store/migrate.mjs');
  const verifyOnly = argv.includes('--verify-only');

  if (!verifyOnly) {
    const result = await importLocalToSqlite({ log: (l) => console.log(l) });
    if (result.failures.length) {
      console.error(`\n${result.failures.length} session(s) failed to import — not safe to switch.`);
      process.exit(1);
    }
  }

  console.log('');
  const cmp = await compareBackends({ log: (l) => console.log(l) });
  if (!cmp.ok) {
    console.error('\nComparison failed. The files remain the source of truth; nothing was changed.');
    process.exit(1);
  }
  console.log('\nBoth backends return identical data. To switch:');
  console.log('  storage.backend = "sqlite"  (Settings, or state/config.json)');
  console.log('The JSON files are left in place — reverting is a config change.');
}

/**
 * Rewrite stored candidate records to the named gate ids (schema, references, forbidden-strings,
 * tests, contract, structure.*) and backfill gates missing from live candidates. Idempotent; backs up
 * what it rewrites. `--dry-run` reports without writing. See lib/migrate-gate-ids.mjs.
 */
async function cmdMigrateGateIds(argv = []) {
  const { migrateGateIds } = await import('./lib/migrate-gate-ids.mjs');
  const r = await migrateGateIds({ dryRun: argv.includes('--dry-run') });
  const tag = argv.includes('--dry-run') ? ' (dry run — nothing written)' : '';
  console.log(`gate-id migration${tag}: scanned ${r.scanned} candidate record(s)`);
  console.log(`  migrated ${r.migrated.length} · already current ${r.alreadyCurrent}`);
  if (r.backedUpTo) console.log(`  originals backed up to ${r.backedUpTo}`);
  for (const b of r.backfilled) console.log(`  backfilled ${b.id}: was missing ${b.missing.join(', ')}`);
  for (const b of r.backfillSkipped) console.log(`  NOT backfilled ${b.id}: ${b.reason}`);
  if (r.backfillSkipped.length) process.exitCode = 1;
}

/**
 * Store the transcript parts (turns, and the agent's prose per step) on sessions finalized before
 * they were kept, while their transcripts still exist. Idempotent. `--dry-run` reports without
 * writing. See lib/backfill-transcript.mjs.
 */
async function cmdBackfillTranscript(argv = []) {
  const { backfillTranscript } = await import('./lib/backfill-transcript.mjs');
  const dryRun = argv.includes('--dry-run');
  const r = await backfillTranscript({ dryRun });
  const sum = (k) => r.stored.reduce((n, s) => n + s[k], 0);
  console.log(`transcript backfill${dryRun ? ' (dry run — nothing written)' : ''}: scanned ${r.scanned} session(s)`);
  console.log(`  stored ${r.stored.length} (${sum('turns')} turns, ${sum('followUps')} follow-ups, ${sum('texts')} agent texts) · already stored ${r.alreadyStored} · no transcript ${r.noTranscript.length}`);
  if (r.verifyFailed.length) {
    console.log(`  NOT stored (credential check failed): ${r.verifyFailed.join(', ')}`);
    process.exitCode = 1;
  }
}

/**
 * Print the skill library root, for scripts and skills to cd into. `--app` prints the app root;
 * `--support` prints the folder whose `.ai-shared/` holds the library's context, guides and probes.
 */
function cmdLibraryPath(argv = []) {
  console.log(argv.includes('--app') ? APP_ROOT : argv.includes('--support') ? SUPPORT_ROOT : LIBRARY_ROOT);
}

/** Choose the skill library, as the Settings page does. Applies from the next start. */
async function cmdLibrarySet(argv = []) {
  const { setLibraryRoot, LibraryRootError } = await import('./lib/library-root.mjs');
  const paths = argv.filter((a) => a !== '--init');
  if (paths.length !== 1 || !paths[0].trim() || paths[0].startsWith('--')) {
    console.error('Usage: node cli.mjs library:set <folder> [--init]');
    process.exit(2);
  }
  try {
    const out = setLibraryRoot(paths[0], { init: argv.includes('--init') });
    const lib = out.envOverride || !out.next ? out.active : out.next;
    console.log(`saved library: ${out.stored}`);
    if (out.envOverride) console.log(`METASKILLS_LIBRARY_ROOT is set and wins over it: ${lib.path}`);
    const domains = lib.domains.map((d) => `${d.name} ${d.skills}`).join(', ');
    console.log(`${lib.skills} skill(s)${domains ? ` by domain: ${domains}` : ''}`);
    for (const c of lib.clashes) console.log(`  CLASH: "${c.name}" is in ${c.domains.join(' and ')}`);
    if (lib.supportDir) console.log(`contracts, tests and hub settings are kept in ${lib.supportDir}`);
    if (out.restartRequired) console.log('restart the hub to use it');
  } catch (err) {
    if (!(err instanceof LibraryRootError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

/** Print a skill's folder, or with --evals the folder of its contract and tests. Starters are found too. */
async function cmdSkillPath(argv = []) {
  const { skillDir, builtinSkillDir, evalDirFor } = await import('./lib/skill-locator.mjs');
  const names = argv.filter((a) => a !== '--evals');
  if (names.length !== 1 || names[0].startsWith('--')) {
    console.error('Usage: node cli.mjs skill:path <name> [--evals]');
    process.exit(2);
  }
  const dir = skillDir(names[0]) ?? builtinSkillDir(names[0]);
  if (!dir) {
    console.error(`no skill named "${names[0]}" in ${LIBRARY_ROOT}`);
    process.exit(1);
  }
  console.log(argv.includes('--evals') ? evalDirFor(dir) : dir);
}

const VERBS = {
  status: cmdStatus,
  'library:path': cmdLibraryPath,
  'library:set': cmdLibrarySet,
  'skill:path': cmdSkillPath,
  'sessions:backfill-transcript': cmdBackfillTranscript,
  'migrate:gate-ids': cmdMigrateGateIds,
  'capture:install': cmdCaptureInstall,
  'capture:uninstall': cmdCaptureUninstall,
  ingest: cmdIngest,
  gate: cmdGate,
  run: cmdRunJob,
  serve: cmdServe,
  merge: cmdMerge,
  'db:setup': cmdDbSetup,
  'db:migrate': cmdDbMigrate,
  'redact:check': cmdRedactCheck,
  'redact:rescrub': cmdRedactRescrub,
  eval: cmdEval,
  'eval:library': cmdEvalLibrary,
  'skills:usage': cmdSkillsUsage,
  contracts: cmdContracts,
};

/**
 * A key saved or cleared in Settings lives in the .env file, and nothing else loads that file when a
 * container restarts or when a verb runs through `docker exec`. Names only in the messages, never a value.
 */
function loadSavedKeys() {
  const { error, ignored } = loadManagedSecrets();
  if (error) console.error(`secrets: could not read the saved keys (${error})`);
  for (const key of ignored) console.error(`secrets: ignored the saved ${key}, it is not a usable value`);
}

async function main() {
  const fn = VERBS[verb];
  if (!fn) {
    console.error(`Unknown verb: ${verb ?? '(none)'}`);
    console.error(`Available verbs: ${Object.keys(VERBS).join(', ')}`);
    process.exit(1);
  }
  loadSavedKeys(); // first, before anything reads a key
  ensureSupport(); // a domain library's private folder; every verb may read from it
  await fn(args);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
