/**
 * web-score-breakdown.test.mjs — the Tests tab must EXPLAIN the score, not print fractions.
 *
 * What it was: the tab opened with "Structure — Score 100/100" on a skill whose real score
 * is 25, followed by a grid of bare `1/2` fractions with no legend. The one number a reader
 * recognised was the one with the least to do with the score, and nothing said what any of it meant.
 *
 * These are source assertions, not renders — there is no JSX test runner here. They pin the specific
 * regressions found while building it, each of which rendered plausibly and was wrong.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, APP_ROOT } from '../lib/paths.mjs';

const SRC = readFileSync(join(APP_ROOT, 'web/app/src/views/Skills.jsx'), 'utf8');
// The shared breakdown both Skills and Review render through — the per-check rows live here now.
const SHARED = readFileSync(join(APP_ROOT, 'web/app/src/components/GateBreakdown.jsx'), 'utf8');
const REVIEW = readFileSync(join(APP_ROOT, 'web/app/src/views/Review.jsx'), 'utf8');
const REMEDIATION_SRC = readFileSync(join(APP_ROOT, 'lib/remediation.mjs'), 'utf8');

test('the Tests tab leads with the combined score, then gates top to bottom', () => {
  const tab = SRC.slice(SRC.indexOf('function Tests('));
  const breakdown = tab.indexOf('<ScoreBreakdown');
  assert.ok(breakdown > -1, 'the score breakdown is rendered');
  // One GateSection per gate, in pipeline order — the user's ask was "split by the different
  // gates and read top to bottom", replacing a side-by-side grid and a detached legend.
  // ONE vocabulary on the page: each gate is named for what it checks, in order, and a skill passes
  // by clearing all of them. The number is only a position; no "Gate n" and no pipeline codes.
  const order = ['n={1} title="Structure"', 'n={2} title="Quality rubric"', 'n={3} title="Safety scan"', 'n={4} title="Contract"', 'n={5} title="Tests & calibration"', 'n={6} title="Live agent run'];
  assert.ok(!/<GateSection[^>]*\btag=/.test(tab), 'no second-vocabulary tag on any gate header');
  assert.ok(!/title="Structure gate|title="Tier 3|Tests gate\b|Gate \{/.test(tab), 'no pipeline ids or "Gate n" in the gate titles');
  assert.match(tab, /<GatesCleared d=\{d\}/, 'the pass rule is rolled up above the gates');
  let at = breakdown;
  for (const title of order) {
    const i = tab.indexOf(title, at);
    assert.ok(i > -1, `gate section present: ${title}`);
    assert.ok(i > at, `${title} appears after the previous gate — top to bottom, in pipeline order`);
    at = i;
  }
  // The structure score must never again present itself as the headline "Score".
  assert.ok(!/k="Score" v=\{`\$\{d\.structure/.test(tab), 'the structure score must not label its number "Score"');
});

test('check wording has exactly ONE source: lib/remediation.mjs', () => {
  // "✓ Scope 2/2" with nothing behind it teaches a reader nothing — and a web-layer copy of the
  // wording (the deleted src/checkTerms.js) drifts from the check the first time it changes. The
  // routes inject `how`/`fix` from remediation.mjs onto every row; the views render row data only.
  assert.ok(!existsSync(join(APP_ROOT, 'web/app/src/checkTerms.js')),
    'the client-side wording copy stays deleted');
  assert.match(SHARED, /What was checked:/, 'the mechanism is shown, not just the verdict');
  assert.match(SHARED, /To pass:/, 'a failed check says how to pass it');
  // Both pages go through the ONE shared breakdown — how the two viewers drifted apart last time.
  for (const [name, src] of [['Skills.jsx', SRC], ['Review.jsx', REVIEW]]) {
    assert.match(src, /from '\.\.\/components\/GateBreakdown\.jsx'/, `${name} uses the shared breakdown`);
    assert.ok(!/function CheckRow|function GateSection\b/.test(src), `${name} must not re-implement the rows`);
  }
  // Every Structure gate check id and every rubric criterion id has a `how` in the ONE source.
  for (const id of ['structure.desc.length', 'structure.meta.category', 'structure.meta.tags', 'structure.trigger.positive',
    'structure.trigger.negative', 'structure.content.procedural', 'structure.content.constraints', 'structure.content.output',
    'structure.path.absolute', 'structure.meta.lastReviewed', 'structure.assets.extracted',
    'rubric.scope', 'rubric.specificity', 'rubric.actionability', 'rubric.failureMode',
    'rubric.example', 'rubric.budget', 'rubric.tested',
    'schema', 'references', 'tests', 'forbidden-strings']) {
    const entry = REMEDIATION_SRC.indexOf(`'${id}': {`);
    assert.ok(entry > -1, `remediation covers ${id}`);
    assert.ok(/how:/.test(REMEDIATION_SRC.slice(entry, entry + 200)), `${id} says what was actually done`);
  }
  // Proxy checks must SAY they are pattern scans — overstating a proxy as a judgment is the
  // failure this system's steering names.
  assert.match(REMEDIATION_SRC, /'rubric\.specificity': \{\s*how: 'PROXY/, 'proxies are labelled as proxies');
});

test('the check ids the wording covers are the ids the scorers actually emit', async () => {
  // remediation is keyed by id; if a scorer renames one, its explanation silently vanishes from
  // the UI (checkTerm returns null) — this pins the two together, through the real lookup.
  const judge = readFileSync(join(APP_ROOT, 'tooling/judge-skills.mjs'), 'utf8');
  const evalLib = readFileSync(join(APP_ROOT, 'lib/skill-eval.mjs'), 'utf8');
  const { checkTerm } = await import('../lib/remediation.mjs');
  // Every id judge-skills emits resolves through checkTerm's structure.* fallback…
  for (const m of judge.matchAll(/\{ id: '([a-z]+\.[a-zA-Z]+)'/g)) {
    assert.ok(checkTerm(m[1])?.how, `judge id ${m[1]} resolves to wording`);
  }
  // …and every rubric.* entry exists in the rubric that emits it.
  for (const m of REMEDIATION_SRC.matchAll(/^  '(rubric\.[a-zA-Z]+)':/gm)) {
    assert.ok(evalLib.includes(`'${m[1]}'`), `${m[1]} exists in its scorer — a renamed check must rename its wording entry`);
  }
});

test('every fraction on the tab carries a legend', () => {
  // The rubric grid is the one that shipped as bare `2/2` cells.
  assert.match(SHARED, /Each criterion scores .{0,40}0–2/, 'the 0-2 rubric scale is explained inline');
  assert.match(SRC, /\{p\.got\} of \{p\.of\} points/, 'component fractions say what the unit is');
});

test('Structure gate parses a FAILED check — "( 0)" has a space the first regex missed', () => {
  // Live data: passing rows are "✓ (+10) label", failures are "✗ ( 0) label". Without the \s* the
  // sole real failure in the corpus was silently filed under "Met" and its fix note stranded.
  assert.ok(SHARED.includes('function parseBreakdownLine'), 'the breakdown parser is present');
  const re = new RegExp('^([✓✗x×~])\\s*\\(\\s*([+-]?\\d+)\\s*\\)\\s*(.*)$');
  for (const [line, pass, pts] of [
    ['✓ (+10) description ≥ 100 chars', true, 10],
    ['✗ ( 0) output description (## Output, returns, produces, artifacts)', false, 0],
    ['✓ (+5) lastReviewed metadata present', true, 5],
  ]) {
    const g = line.trim().match(re);
    assert.ok(g, `parses: ${line}`);
    assert.equal(g[1] === '✓', pass);
    assert.equal(Number(g[2]), pts);
  }
  // And the source must use the space-tolerant form, not the one that shipped broken.
  assert.match(SHARED, /\\\(\\s\*\(\[\+-\]\?\\d\+\)\\s\*\\\)/, 'parser tolerates whitespace inside the parens');
});

test('a failed check states its worth only when the scorer supplied it', () => {
  // Live structure.checks carry real weights, so a failure reads "0 of 10". The cached-snapshot
  // fallback only has "( 0)" strings where the true weight is unknowable — those rows must say
  // "not earned" rather than invent a number, the exact fabricated-measurement bug class this
  // repo names.
  assert.match(SHARED, /0 of \$\{r\.weight\}/, 'live checks attribute the shortfall');
  assert.match(SHARED, /'not earned'/, 'the label-only fallback refuses to invent a weight');
});

test('a regression-zeroed score explains why its parts do not add up', () => {
  // write-db-tests scores 0 while its components sum to 75. Three earned rows above an unexplained
  // zero is the same unexplained arithmetic this rewrite removed everywhere else.
  assert.match(SRC, /s\.regressed \?/, 'the regressed case is handled');
  assert.match(SRC, /Zeroed by a measured regression/);
  // The bar must not read as three-quarters full on a zeroed score.
  assert.match(SRC, /s\.regressed \? '100%'/, 'the bar reflects the zero, not the raw components');
});

test('safety is shown beside the score and labelled as not scored', () => {
  // It is a release condition, not a component. Two of 36 hits are legitimate documented procedure,
  // so the pattern must be NAMED for a reader to judge it.
  assert.match(SRC, /not scored — a release condition/);
  assert.match(SRC, /safetyPatterns/, 'the specific pattern is shown, not a bare "unsafe"');
});

test('structure is presented as cheap, with LIVE corpus numbers, never hardcoded ones', () => {
  // "34 of 36 skills score full marks here" was literal copy — the moment tests get authored it
  // becomes false while still reading as a measurement. The numbers now come from /api/skills
  // (`corpus`, computed by the same gate pass that scores the corpus) and the sentence degrades
  // to the qualitative claim when stats are absent rather than inventing a number.
  assert.match(SRC, /\$\{d\.corpus\.structureFull\} of \$\{d\.corpus\.total\} skills score full marks/,
    'the copy renders live stats');
  assert.ok(!/\d+ of \d+ skills (score full marks|pass them fully)/.test(SRC),
    'no hardcoded corpus count survives in the copy');
  assert.match(SRC, /d\.corpus \? /, 'absent stats degrade to the qualitative claim');
  const route = readFileSync(join(APP_ROOT, 'web/routes/skills.mjs'), 'utf8');
  assert.match(route, /corpusStats/, 'the route serves the live numbers');
  assert.match(route, /structureScore === 100/, 'structureFull counts full structural marks');
});

test('the skills route reads a block-scalar description — `$` under the m flag ate it', () => {
  // report-view declares `description: |` with six indented lines. The route rendered it as "" —
  // "No description … effectively unroutable" on the Overview tab — while Structure gate scored the very
  // same field at 100+ chars. Two views of one field must not disagree.
  const src = readFileSync(join(APP_ROOT, 'web/routes/skills.mjs'), 'utf8');
  assert.ok(!/\[\\s\\S\]\*\?\)\(\?=/.test(src.slice(src.indexOf('function frontmatterField'), src.indexOf('function fileTree'))),
    'the lazy-up-to-$ pattern is gone');
  assert.match(src, /following INDENTED line/, 'the replacement documents what it captures');
});

test('the app uses web-app\'s font — Inter, self-hosted, no Google Fonts dependency', () => {
  // The previous faces (Plus Jakarta Sans + Space Grotesk) are geometric display fonts whose
  // digits blur into letters in exactly the strings this app is made of ("23/100", "rev 2").
  // Inter is what web-app ships (_common.scss registers the same woff2s) — one product, one face.
  const app = join(APP_ROOT, 'web/app');
  const tw = readFileSync(join(app, 'tailwind.config.js'), 'utf8');
  assert.match(tw, /sans: \['Inter'/, 'body face is Inter');
  assert.ok(!/Space Grotesk|Plus Jakarta/.test(tw), 'the geometric faces are gone');
  const html = readFileSync(join(app, 'index.html'), 'utf8');
  assert.ok(!/fonts\.googleapis\.com/.test(html), 'no external font host — the files ship with the app');
  const css = readFileSync(join(app, 'src/index.css'), 'utf8');
  assert.match(css, /Inter-roman\.var\.woff2/, 'the same variable-font file web-app uses');
  assert.ok(existsSync(join(app, 'src/assets/fonts/inter/Inter-roman.var.woff2')), 'font file present');
});

test('the evaluation harness is chosen in Settings only — no per-run selector anywhere', () => {
  // A harness dropdown on the Tier-3 runner let two harnesses' numbers be produced side by side
  // looking comparable, which they are not (different delivery mechanism, different billing unit,
  // never pooled). Settings is the single place it is chosen; the runner and the queue resolve it
  // server-side from config.
  const src = (f) => readFileSync(join(APP_ROOT, 'web/app/src', f), 'utf8');
  for (const view of ['views/Skills.jsx', 'views/Evals.jsx']) {
    assert.ok(!/HARNESS_OPTIONS|setHarness/.test(src(view)), `${view} offers no harness choice`);
  }
  // ONE per-job provider/model/effort table (including the agent job) — no second evaluation dropdown.
  const settingsView = src('views/Settings.jsx');
  assert.ok(!/Evaluation harness/.test(settingsView), 'no separate evaluation-harness selector');
  assert.match(settingsView, /provider, model and effort for each job/, 'the per-job table covers every job, agent included');
  const tier3 = readFileSync(join(APP_ROOT, 'web/routes/tier3.mjs'), 'utf8');
  assert.match(tier3, /evaluationHarness\(\)/, 'the route resolves the shared harness');
  // The runs input carries a visible label — a bare number box next to a Run button read as nothing.
  assert.match(src('views/Skills.jsx'), /Runs per condition/, 'the K input is labelled');
});

test('overlap is shown in words, never as a bare float', () => {
  // "0.078" is meaningless to anyone not versed in the underlying math. It has a plain reading —
  // roughly the share of the two descriptions' distinctive wording that is the same — so every
  // surface renders describeOverlap()'s words and keeps the raw value in a hover tooltip. The only
  // badge threshold is the duplicate gate's own operating point, never an invented band.
  const src = (f) => readFileSync(join(APP_ROOT, 'web/app/src', f), 'utf8');
  for (const view of ['views/Skills.jsx', 'views/Evals.jsx', 'views/Review.jsx']) {
    assert.match(src(view), /describeOverlap/, `${view} uses the shared plain-language rendering`);
    // A visible bare float: toFixed(3) NOT inside a title/tooltip attribute or template for one.
    for (const m of src(view).matchAll(/^.*overlap\.toFixed\(3\).*$/gmi)) {
      assert.match(m[0], /title=|raw/i, `${view}: raw overlap only appears in a tooltip: ${m[0].trim().slice(0, 80)}`);
    }
  }
  const terms = src('evalTerms.js');
  assert.match(terms, /OVERLAP_FLAG_THRESHOLD = 0\.6/, 'the badge threshold IS the duplicate gate\'s');
  assert.match(terms, /shared wording/, 'the wording is defined once');
});

test('token counts over a million render as millions', () => {
  // The Evals header once showed "73584.1k tokens" — a number nobody can read at a glance.
  const evals = readFileSync(join(APP_ROOT, 'web/app/src/views/Evals.jsx'), 'utf8');
  assert.match(evals, /1e6.*toFixed\(1\)}M/s, 'an M tier exists above k');
});

test('the Tier-3 confirm is a modal with a structured breakdown, defaulting to K=3', () => {
  // One warning sentence became a modal stating what the entered settings MEAN: invocations,
  // conditions, duration, and whether the result clears the K>=3 consistency bar. The default K is
  // 3 — the system's own evidential bar — because defaulting to 1 made every run "indicative only"
  // by default. It states NO predicted cost: see the price-prediction test below.
  const skills = readFileSync(join(APP_ROOT, 'web/app/src/views/Skills.jsx'), 'utf8');
  const modal = readFileSync(join(APP_ROOT, 'web/app/src/components/Tier3Run.jsx'), 'utf8');
  assert.match(modal, /function ConfirmRunModal/);
  assert.match(modal, /belowConsistencyBar/, 'the modal states the K>=3 bar');
  const t3 = skills.slice(skills.indexOf('function Tier3Kind'));
  assert.match(t3, /useState\(3\)/, 'K defaults to 3');
  const route = readFileSync(join(APP_ROOT, 'web/routes/tier3.mjs'), 'utf8');
  assert.match(route, /belowConsistencyBar: runs < 3/);
});

test('list badges are only ones a reader can act on: score, category, rev, safety-if-blocked', () => {
  // Six chips (Gate, Rubric, Safe, tokens, anti, rev) meant nothing without a legend — "Gate 100"
  // on every row read as stale noise beside a real score of 25. Everything they reported still
  // exists, explained, on the Tests tab.
  const strip = readFileSync(join(APP_ROOT, 'web/app/src/components/HealthStrip.jsx'), 'utf8');
  assert.ok(!/Gate \{|Rubric \{|antiPatterns|overBudget/.test(strip), 'the jargon chips are gone');
  assert.match(strip, /safetyBlocked \?/, 'safety appears ONLY when blocking — "Safe" on 34 rows was noise');
  assert.match(strip, /rev \{revision\}/, 'revision survives');
  assert.match(strip, /\{category\}/, 'category survives');
});

/**
 * No surface predicts a price. Ever.
 *
 * The app used to answer "what will this cost?" with a flat $2.25/trial — a mean of a handful of
 * one model's runs, rendered for whichever model and harness the reader had actually configured,
 * in three places: the queue's Est. column and start dialog, and the Tests-tab run modal. A number
 * formatted like a measurement, sourced from a guess about a model this code cannot see.
 *
 * The rule now: dollars appear only where a harness reported them for a run that already happened.
 * This test greps for the shapes a prediction takes, because the constant is easy to delete and
 * easy to reintroduce — the next one will not arrive named EST_USD_PER_TRIAL.
 */
test('no code path predicts a dollar cost before a run', () => {
  const roots = [
    'lib/eval-queue.mjs', 'web/routes/eval-queue.mjs', 'web/routes/tier3.mjs',
    'web/app/src/components/MeasurementQueue.jsx', 'web/app/src/views/Skills.jsx',
  ];
  const banned = [
    [/\bEST_USD_PER_TRIAL\b/, 'the flat per-trial price constant'],
    [/\bestimateUsd\s*\(/, 'the price estimator'],
    [/\bestTotalUsd\b/, 'a predicted total'],
    [/\bestUsdPerTrial\b/, 'a predicted per-trial price'],
    [/\btotalEstimateUsd\b/, 'a predicted queue total'],
    [/\bestPerTrialUsd\b/, 'a per-trial price served to the client'],
  ];
  const problems = [];
  for (const rel of roots) {
    const src = readFileSync(join(APP_ROOT, rel), 'utf8')
      // Prose ABOUT the removed behaviour is how the reason survives; only live code is banned.
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const [re, what] of banned) {
      if (re.test(src)) problems.push(`${rel}: ${what} is back`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

/**
 * A run in flight reports itself, rather than being predicted.
 *
 * The old flow set "started — real spend is happening now", waited exactly 3 seconds, read the log
 * ONCE, and settled on "finished" or "still running" for good. A Tier-3 run takes minutes, so the
 * 3-second check almost always said "still running" and then nothing ever changed it: a run that
 * finished in four minutes and one that died at twenty looked identical. The only moving number on
 * screen was a predicted duration (~3.2 min/trial) that described neither.
 */
test('a Tier-3 run shows live status, and no duration is predicted', () => {
  const skills = readFileSync(join(APP_ROOT, 'web/app/src/views/Skills.jsx'), 'utf8');
  const route = readFileSync(join(APP_ROOT, 'web/routes/tier3.mjs'), 'utf8');

  // The prediction is gone from both ends.
  assert.ok(!/EST_MIN_PER_TRIAL|estMinutes/.test(route), 'the server predicts no duration');
  assert.ok(!/estMinutes/.test(skills), 'and the modal renders none');

  // What replaced it: live status polled from the shared queue. It used to be a per-run poller on
  // `api.run(runId)`; a run's whole life is queue state now — queued, running, done — and a second
  // source for it would be a second thing that can disagree with the Dashboard. Comments are
  // stripped first: prose ABOUT the removed one-shot check is how the reason survives, and the
  // first version of this test failed on its own explanation.
  const t3 = skills.slice(skills.indexOf('function Tier3Kind'))
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(t3, /entry\.status/, 'the entry\'s live status is what is rendered');
  assert.match(t3, /QUEUE_ENTRY_TONE/, 'and it is rendered as a status, not a sentence');

  // The poll moved up one level, into the shared useEvalQueue hook, so the gate HEADER can read the
  // same queue and say "running now" while the section is folded. Tier3Runner is handed the queue
  // rather than fetching its own — still one read, still the one the Dashboard reads.
  const hook = readFileSync(join(APP_ROOT, 'web/app/src/hooks/useEvalQueue.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(hook, /api\.evalQueue\(\)/, 'status comes from the queue the Dashboard also reads');
  assert.match(hook, /setInterval\(reload/, 'polled while work is in flight');
  assert.match(hook, /if \(!busy\) return undefined;/, 'and it stops when nothing is running');
  const tests = skills.slice(skills.indexOf('function Tests('), skills.indexOf('function Tier3Kind'))
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(tests, /useEvalQueue\(\)/, 'the tab holds the one queue read');
  const runner = skills.slice(skills.indexOf('function Tier3Runner'))
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/api\.evalQueue\(\)/.test(runner), 'and the runner card does not open a second one');
  // A run in flight shows its STEP, not just the word `running`: the panel reads the run record's
  // progress (written by tier3-runner from the bench script's step stream).
  assert.match(t3, /<RunProgress /, 'the running entry renders the live step panel');

  // The one-shot check is what made a finished run indistinguishable from a stuck one.
  assert.ok(!/still running/.test(t3), 'the one-shot 3s check is gone');
  assert.ok(!/setTimeout\(/.test(t3), 'and so is the fixed delay it was built on');
});
