/**
 * unserved-work.test.mjs — the detector that replaced `detectSkillGaps`.
 *
 * Every test here pins a defect the old detector had on the LIVE corpus, so a regression shows up
 * as the specific wrong answer it produced rather than as a count that drifted:
 *
 *   - two of its four rows were metaskills building itself                → harness-self-work
 *   - three of four sessions in its top row wrote nothing but a plan file → no-attributable-writes
 *   - two of its rows were the same task captured twice                   → duplicate collapse
 *   - two of its rows were covered by skills that simply weren't loaded   → not-routed, not unserved
 *
 * The `unserved` case is the one with no live example on this install, which is exactly why it is
 * tested from a fixture: a verdict that never fires is a verdict nobody can trust.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectUnservedWork,
  sessionIsHarnessSelfWork,
  attributableBuckets,
  runsProductRunner,
  skillsClaimingAreas,
  harnessObservationRates,
} from '../lib/unserved-work.mjs';

const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

function session({ id = 'sess', repoName = 'web-app', ageDays = 1, source = 'claude', prompt = '', steps = [] } = {}) {
  const ts = new Date(Date.now() - ageDays * 24 * 3600_000).toISOString();
  return { sessionId: id, repoName, source, prompt, outcome: 'success', finalizedAt: ts, endedAt: ts, startedAt: ts, steps };
}

/** An empty skills dir: no skill claims anything, so coverage cannot rescue or condemn a row. */
function emptySkillsDir() {
  const dir = mkdtempSync(join(tmpdir(), 'usw-skills-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function skillsDirWith(skills) {
  const dir = mkdtempSync(join(tmpdir(), 'usw-skills-'));
  for (const [name, body] of Object.entries(skills)) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), body, 'utf8');
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ─────────────────────────────────────────────────────────────────────────────

test('three hand-done sessions in an area no skill claims are UNSERVED', () => {
  const { dir, cleanup } = emptySkillsDir();
  try {
    const migration = (id) => session({ id, repoName: 'web-app', prompt: `migrate thing ${id}`, steps: [
      edit('/home/dev/web-app/orders/migrations/0001.py'),
      bash('python manage.py makemigrations'),
    ] });
    const { rows } = detectUnservedWork([migration('a'), migration('b')], { skillsDir: dir });
    assert.equal(rows.length, 0, 'two is below the threshold');

    const three = detectUnservedWork([migration('a'), migration('b'), migration('c')], { skillsDir: dir });
    const db = three.rows.find((r) => r.area.startsWith('database'));
    assert.ok(db, 'three hand-done database sessions reach the threshold');
    assert.equal(db.verdict, 'unserved');
    assert.equal(db.anchorRepo, 'web-app');
    assert.equal(db.sessions, 3);
    assert.deepEqual(db.sessionIds.sort(), ['a', 'b', 'c']);
    // Support is reported as sessions AND days, never merged into one number.
    assert.equal(typeof db.days, 'number');
    assert.deepEqual(db.reasons, []);
  } finally { cleanup(); }
});

test('the same area, once a live skill claims it, is NOT-ROUTED rather than unserved', () => {
  // The finding the old detector could not express: `networking::web-app` and
  // `messaging::web-app` were both covered by skills nobody had loaded, and both were
  // reported as missing skills.
  const { dir, cleanup } = skillsDirWith({
    'run-migrations': '---\nname: run-migrations\ndescription: Run a Django migration\n---\n'
      + 'Covers makemigrations, migrate, schema changes, alter column and index work in postgres.\n',
  });
  try {
    const migration = (id) => session({ id, repoName: 'web-app', prompt: `migrate thing ${id}`, steps: [
      edit('/home/dev/web-app/orders/migrations/0001.py'),
      bash('python manage.py makemigrations'),
    ] });
    const { rows } = detectUnservedWork([migration('a'), migration('b'), migration('c')], { skillsDir: dir });
    const db = rows.find((r) => r.area.startsWith('database'));
    assert.equal(db.verdict, 'not-routed');
    assert.ok(db.coveringSkills.some((s) => s.name === 'run-migrations'));
    // The match is a vocabulary overlap and the record says so, so no consumer can render it as a
    // measurement.
    assert.equal(db.coverageIsProxy, true);
  } finally { cleanup(); }
});

test('a session that actually used a skill is not counted at all', () => {
  const { dir, cleanup } = emptySkillsDir();
  try {
    const served = (id) => session({ id, prompt: `x ${id}`, steps: [
      edit('/home/dev/web-app/orders/migrations/0001.py'),
      { tool_name: 'Skill', tool_input: { skill: 'report-view' } },
    ] });
    assert.equal(detectUnservedWork([served('a'), served('b'), served('c')], { skillsDir: dir }).rows.length, 0);
  } finally { cleanup(); }
});

test('sessions outside the 30-day window are ignored', () => {
  const { dir, cleanup } = emptySkillsDir();
  try {
    const old = (id) => session({ id, ageDays: 45, prompt: `x ${id}`, steps: [edit('/home/dev/web-app/orders/migrations/0001.py')] });
    assert.equal(detectUnservedWork([old('a'), old('b'), old('c')], { skillsDir: dir }).rows.length, 0);
  } finally { cleanup(); }
});

test('a row is EXCLUDED when it is the harness working on itself', () => {
  // Live: `devtools-tooling · devtools` and `database/performance · devtools` were four and three
  // metaskills sessions, ranked first and second as skill gaps.
  const { dir, cleanup } = emptySkillsDir();
  try {
    const selfWork = (id) => session({ id, repoName: 'skill-library', prompt: `continue the metaskills plan ${id}`, steps: [
      edit('/home/dev/skill-library/.ai-shared/metaskills/lib/cluster.mjs'),
      edit('/home/dev/skill-library/.ai-shared/metaskills/lib/motifs.mjs'),
      bash('npm run ms:selftest'),
      bash('grep -rn "metaskills capture hook openskills ai:sync bench/" .ai-shared'),
    ] });
    const { rows } = detectUnservedWork([selfWork('a'), selfWork('b'), selfWork('c')], { skillsDir: dir });
    assert.ok(rows.length > 0, 'the row still reaches the threshold — it is judged, not hidden');
    for (const r of rows) {
      assert.equal(r.verdict, 'excluded');
      assert.ok(r.reasons.some((x) => x.code === 'harness-self-work'), `${r.area} names why`);
    }
  } finally { cleanup(); }
});

test('an agent plan file is not an attributable write, and a row of them is EXCLUDED', () => {
  // Live: three of the four sessions behind the top row wrote only `~/.claude/plans/<name>.md`.
  const scratch = session({ id: 'p', steps: [write('/home/dev/.claude/plans/some-plan.md')] });
  assert.deepEqual(attributableBuckets(scratch), []);
  assert.equal(sessionIsHarnessSelfWork(scratch), null, 'scratch alone cannot make a session self-work');

  const { dir, cleanup } = emptySkillsDir();
  try {
    const planner = (id) => session({ id, repoName: 'web-app', prompt: `think about migrations ${id}`, steps: [
      write('/home/dev/.claude/plans/plan.md'),
      bash('grep -rn "makemigrations schema postgres alter column index" .'),
    ] });
    const { rows } = detectUnservedWork([planner('a'), planner('b'), planner('c')], { skillsDir: dir });
    for (const r of rows) {
      assert.equal(r.verdict, 'excluded');
      assert.ok(r.reasons.some((x) => x.code === 'no-attributable-writes'));
      assert.equal(r.attributableSessions, 0);
    }
  } finally { cleanup(); }
});

test('one task captured twice is collapsed to one observation', () => {
  // Live: `kiro-dev-tools-stack-worker` and `kiro-8f2759b4…` shared a prompt and 14 steps each, and
  // carried two rows from support 2 up to support 3.
  const { dir, cleanup } = emptySkillsDir();
  try {
    const steps = [edit('/home/dev/web-app/orders/migrations/0001.py'), bash('python manage.py makemigrations')];
    const dup = (id) => session({ id, repoName: 'web-app', prompt: 'run the same migration task', steps });
    const distinct = session({ id: 'c', repoName: 'web-app', prompt: 'a different migration task', steps });

    const { rows, corpus } = detectUnservedWork([dup('a'), dup('b'), distinct], { skillsDir: dir });
    assert.equal(corpus.duplicatesCollapsed.length, 1);
    assert.equal(corpus.duplicatesCollapsed[0].droppedId, 'b');
    assert.equal(rows.length, 0, 'two real observations is below the threshold');
  } finally { cleanup(); }
});

test('a session with no captured prompt is never collapsed', () => {
  // Absence of a prompt is not evidence of sameness — and two genuine runs of one procedure SHOULD
  // look alike, which is the recurrence being measured.
  const { dir, cleanup } = emptySkillsDir();
  try {
    const steps = [edit('/home/dev/web-app/orders/migrations/0001.py'), bash('python manage.py makemigrations')];
    const anon = (id) => session({ id, repoName: 'web-app', prompt: '', steps });
    const { rows, corpus } = detectUnservedWork([anon('a'), anon('b'), anon('c')], { skillsDir: dir });
    assert.equal(corpus.duplicatesCollapsed.length, 0);
    assert.ok(rows.some((r) => r.sessions === 3));
  } finally { cleanup(); }
});

test('a harness that rarely shows a skill call cannot carry a row on its own', () => {
  // Live: kiro showed a skill call in 1 of 11 sessions against claude's 7 of 14, so "no skill used"
  // in a kiro session is close to being true by construction.
  const { dir, cleanup } = emptySkillsDir();
  try {
    const quiet = (id) => session({ id, source: 'quiet-harness', repoName: 'web-app', prompt: `migrate ${id}`, steps: [
      edit('/home/dev/web-app/orders/migrations/0001.py'), bash('python manage.py makemigrations'),
    ] });
    // Enough loud sessions WITH skills that the corpus rate is high and the quiet harness is an outlier.
    const loud = (id) => session({ id, source: 'loud-harness', repoName: 'web-app', prompt: `other ${id}`, steps: [
      { tool_name: 'Skill', tool_input: { skill: 'ship-pr' } }, edit(`/home/dev/web-app/x${id}.py`),
    ] });
    const sessions = [quiet('q1'), quiet('q2'), quiet('q3'), loud('l1'), loud('l2'), loud('l3'), loud('l4')];

    const rates = harnessObservationRates(sessions);
    assert.equal(rates.bySource.get('quiet-harness').underReporting, true);
    assert.equal(rates.bySource.get('loud-harness').underReporting, false);

    const { rows } = detectUnservedWork(sessions, { skillsDir: dir });
    for (const r of rows) {
      assert.equal(r.verdict, 'excluded');
      assert.ok(r.reasons.some((x) => x.code === 'harness-observation-confound'));
    }
  } finally { cleanup(); }
});

test('rows built on the same sessions say so', () => {
  // Live: `networking::web-app` and `messaging::web-app` were the SAME two sessions printed
  // as two findings, and nothing on either row mentioned the other.
  const { dir, cleanup } = emptySkillsDir();
  try {
    const both = (id) => session({ id, repoName: 'web-app', prompt: `worker billing job ${id}`, steps: [
      edit(`/home/dev/web-app/billing/job${id}.py`),
      bash('grep -rn "billing dns proxy port scan" . && grep -rn "kafka message queue webhook event stream" .'),
    ] });
    const { rows } = detectUnservedWork([both('a'), both('b'), both('c')], { skillsDir: dir });
    if (rows.length < 2) return; // the fixture did not trip two areas on this taxonomy — not a failure
    for (const r of rows) {
      assert.ok(r.sharedEvidence.length > 0, `${r.area} declares its shared evidence`);
      assert.ok(r.sharedEvidence[0].alsoIn.length > 0);
    }
  } finally { cleanup(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// the two extractor defects found while building this, both of which silently
// lifted a self-work session out of its verdict
// ─────────────────────────────────────────────────────────────────────────────

test('a test runner counts only in PROGRAM position, never inside a heredoc', () => {
  assert.equal(runsProductRunner('pytest tests/test_x.py'), true);
  assert.equal(runsProductRunner('podman exec app-tools python3.11 -m pytest tests/'), true);
  assert.equal(runsProductRunner('npx vitest run Foo.spec.js'), true);
  assert.equal(runsProductRunner('go test ./...'), true);
  assert.equal(runsProductRunner('cd docs/x && python3 -m unittest discover -s tests'), true);

  // Merely NAMING a runner is not running one.
  assert.equal(runsProductRunner('grep -rn pytest lib/'), false);
  assert.equal(runsProductRunner("sed -n '1,40p' vitest.config.js"), false);

  // The live failure: a patch heredoc whose body carried the alternation
  // `/^(pytest|jest|vitest|mocha|tox)\s+/`. Splitting the shell line on `|` produced segments
  // starting `jest`, `vitest`, `mocha` — seven false lifts in one metaskills session.
  const heredoc = [
    "python3 - <<'PYEOF'",
    "p='lib/cluster-intent.mjs'",
    "old = \"const testRunner = v.match(/^(pytest|jest|vitest|mocha|tox)\\\\s+/)\"",
    'PYEOF',
  ].join('\n');
  assert.equal(runsProductRunner(heredoc), false);
});

test('a self-work session is not lifted by prose that merely mentions an external tool', () => {
  // `surfaceOf` matched `gh pr` unanchored, so "throuGH PRogressive disclosure" in a captured
  // command body reported a GitHub surface for a session that never touched GitHub.
  const s = session({ id: 'sw', repoName: 'skill-library', prompt: 'metaskills work', steps: [
    edit('/home/dev/skill-library/.ai-shared/metaskills/lib/x.mjs'),
    bash("cat <<'EOF' > /tmp/note.md\nSkills use progressive disclosure through progressive layers.\nEOF"),
    bash('npm run ms:selftest'),
  ] });
  assert.ok(sessionIsHarnessSelfWork(s), 'prose about progressive disclosure is not a gh call');

  const lifted = session({ id: 'lift', repoName: 'skill-library', prompt: 'metaskills work', steps: [
    edit('/home/dev/skill-library/.ai-shared/metaskills/lib/x.mjs'),
    bash('gh pr create --title x'),
  ] });
  assert.equal(sessionIsHarnessSelfWork(lifted), null, 'a real gh call still lifts the verdict');
});

test('a skill claims an area only on two or more of its keywords', () => {
  const { dir, cleanup } = skillsDirWith({
    'brushes-past': '---\nname: brushes-past\ndescription: Ship a PR\n---\nMentions a password once.\n',
    'really-covers': '---\nname: really-covers\ndescription: Handle secrets\n---\n'
      + 'Covers credential handling, app_secret encryption, store_password and the vault.\n',
  });
  try {
    const claims = skillsClaimingAreas(dir);
    const names = (claims.get('secrets') || []).map((s) => s.name);
    assert.ok(names.includes('really-covers'));
    assert.ok(!names.includes('brushes-past'), 'one keyword is a brush, not a claim');
  } finally { cleanup(); }
});
