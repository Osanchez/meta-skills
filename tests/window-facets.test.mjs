/**
 * window-facets.test.mjs — the assertions that would have caught the bug this module exists to
 * avoid, and that will catch it if someone re-introduces it.
 *
 * The headline test asserts BOTH halves: that `windowFacets` separates two windows of one session,
 * AND that `classifySession` on the parent cannot. Asserting only the first half would still pass
 * if the module quietly went back to session grain on a session whose windows happen to agree.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowFacets } from '../lib/window-facets.mjs';
import { classifySession, classifyFeatureAreas, loadSessionTaxonomy } from '../classification/classify.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const write = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });

const session = (sessionId, steps, extra = {}) => ({
  sessionId, repoName: 'web-app', outcome: 'success', prompt: 'work the ticket', steps, ...extra,
});
/** Only the two fields `windowFacets` reads; a real motif carries them from `motifs.mjs`. */
const win = (startStep, endStep) => ({ motifId: 'w', startStep, endStep });

const areaKey = (fa) => (fa.subArea ? `${fa.area}/${fa.subArea}` : fa.area);

// ── The headline ──────────────────────────────────────────────────────────────────────────────
//
// ONE session, two procedures: invoice reporting in web-app/billing, then a Vue form under
// web-app/appmain/frontend. This is the shape `motifs.mjs` cuts a working day into, and the shape
// its session-level `taskType` flattens.

const twoProcedureSteps = [
  bash('grep -rn dashboard_summary web-app/billing/invoice_report.py'),
  bash("sed -n '1,80p' web-app/billing/invoice_report.py"),
  edit('/home/dev/web-app/billing/invoice_report.py'),
  bash('podman exec app-tools pytest billing/tests/test_invoice_report.py'),
  bash('grep -rn scheduleValidation web-app/appmain/frontend/src/components'),
  edit('/home/dev/web-app/appmain/frontend/src/components/ScheduleForm.vue'),
  bash('npx vitest run src/components/ScheduleForm.spec.js'),
];

test('two windows of one session get DIFFERENT primary areas', () => {
  const s = session('two-procedures', twoProcedureSteps);
  const reporting = windowFacets(win(0, 3), s);
  const ui = windowFacets(win(4, 6), s);

  assert.deepEqual(reporting.primaryAreas, ['reporting']);
  assert.deepEqual(ui.primaryAreas, ['ui']);
  assert.notDeepEqual(reporting.primaryAreas, ui.primaryAreas);
});

test('classifySession on the parent cannot tell those two windows apart', () => {
  const s = session('two-procedures', twoProcedureSteps);
  const sessionAreas = classifySession(s).featureAreas.map(areaKey);

  // One label set for the whole day, carrying BOTH procedures at once. Whichever window you ask
  // about, this is the answer — which is exactly why `motifs.mjs:321` stamping a session-level
  // classification onto every window is not a classification of the window.
  assert.deepEqual([...sessionAreas].sort(), ['reporting', 'ui']);

  const reporting = windowFacets(win(0, 3), s);
  const ui = windowFacets(win(4, 6), s);
  for (const facets of [reporting, ui]) {
    assert.notDeepEqual([...facets.primaryAreas].sort(), [...sessionAreas].sort(),
      'a window facet equal to the session facet is the session-grain bug, not a coincidence');
  }
});

test('workType is read from the window, not inherited from the session', () => {
  // Window 1 changes nothing; window 2 creates files. The session as a whole is neither.
  const steps = [
    bash('grep -rn dashboard_summary web-app/billing/invoice_report.py'),
    bash("sed -n '1,120p' web-app/billing/invoice_report.py"),
    bash('grep -rn dashboard web-app/billing/'),
    write('/home/dev/web-app/billing/report_export.py'),
    write('/home/dev/web-app/billing/report_summary.py'),
    bash('podman exec app-tools pytest billing/'),
  ];
  const s = session('mixed-shape', steps);

  assert.equal(windowFacets(win(0, 2), s).workType, 'investigation');
  assert.equal(windowFacets(win(3, 5), s).workType, 'feature');
  // The single label the pipeline currently copies down. It is one of the two, so one window is
  // always mislabelled by it.
  assert.equal(classifySession(s).workType.type, 'feature');
});

// ── The PRIMARY bar ───────────────────────────────────────────────────────────────────────────

test('an area matched once, or ranked 3rd, is incidental — never primary, never dropped', () => {
  const steps = [
    bash('grep -rn dashboard_summary web-app/billing/invoice_report.py'),        // reporting: 3 hits
    edit('/home/dev/web-app/appmain/frontend/src/components/ScheduleForm.vue'), // ui: 4 hits
    bash('grep -rn credential web-app/billing/vault_lookup.py'),       // secrets: 2 hits, rank 3
    bash('celery -A appserver inspect ping'),                                  // jobs: 1 hit, rank 4
  ];
  const s = session('ranked', steps);
  const facets = windowFacets(win(0, 3), s);

  assert.deepEqual(facets.primaryAreas, ['ui', 'reporting']);
  // `secrets` clears the 2-hit floor and fails only on rank; `jobs` fails on hits. Both bars have
  // to be able to demote on their own, which is why the fixture carries one of each.
  assert.deepEqual(facets.incidentalAreas, ['secrets', 'jobs']);
  for (const area of facets.incidentalAreas) assert.ok(!facets.primaryAreas.includes(area));

  // Nothing the classifier matched is discarded on the way out — the property `context-signals.mjs`
  // keeps for the same reason: a filter that deletes its own input cannot be argued with.
  const matched = classifyFeatureAreas(
    { ...s, steps }, loadSessionTaxonomy(), { max: 99 },
  ).map(areaKey);
  assert.deepEqual([...facets.primaryAreas, ...facets.incidentalAreas], matched);
});

// ── Absence is an answer ──────────────────────────────────────────────────────────────────────

test('a window matching no area returns empty arrays, not null', () => {
  const steps = [
    bash('ls -la /srv/alpha'),
    bash('cat /srv/alpha/notes'),
    bash('wc -l /srv/alpha/notes'),
  ];
  const facets = windowFacets(win(0, 2), session('quiet', steps));

  assert.ok(Array.isArray(facets.primaryAreas));
  assert.ok(Array.isArray(facets.incidentalAreas));
  assert.equal(facets.primaryAreas.length, 0);
  assert.equal(facets.incidentalAreas.length, 0);
  assert.equal(facets.workType, 'investigation');
});

test('a window with no recorded span is `unknown`, not a confident label over no evidence', () => {
  const s = session('no-span', [bash('ls -la /srv/alpha')]);
  // `classifyWorkType` on zero steps answers `investigation` at confidence 0.9 because there are no
  // writes — true of an empty slice, and a statement about nothing.
  const facets = windowFacets({ motifId: 'w', startStep: 0, endStep: null }, s);

  assert.equal(facets.workType, 'unknown');
  assert.deepEqual(facets.primaryAreas, []);
  assert.deepEqual(facets.incidentalAreas, []);
});
