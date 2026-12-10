/**
 * classify.test.mjs — the three-axis session classifier.
 *
 * The axes are orthogonal on purpose, so the tests check each independently: a work-type is
 * detected from session SHAPE (reads vs writes vs test files), a feature area from vocabulary, and
 * the two must not interfere — a bug fix in messaging and a feature in messaging share an area but
 * differ in work-type.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySession, classifyWorkType, classifyFeatureAreas, loadSessionTaxonomy,
} from '../classification/classify.mjs';

const E = (path) => ({ tool_name: 'Edit', tool_input: { file_path: path } });
const W = (path) => ({ tool_name: 'Write', tool_input: { file_path: path } });
const R = (path) => ({ tool_name: 'Read', tool_input: { file_path: path } });
const B = (command) => ({ tool_name: 'Bash', tool_input: { command } });

// ── the taxonomy loads ──────────────────────────────────────────────────────
test('taxonomy: separate components are separate AREAS, database keeps its facets', () => {
  const tax = loadSessionTaxonomy();
  assert.ok(tax.workTypes.feature && tax.workTypes.bugfix && tax.workTypes.investigation);
  // networking, cloud, messaging, data-pipeline are DISTINCT components, so distinct areas.
  for (const a of ['networking', 'cloud', 'messaging', 'data-pipeline', 'database', 'reporting']) {
    assert.ok(tax.featureAreas[a], `${a} is a top-level area`);
  }
  // networking is flat; database keeps schema/performance facets.
  assert.deepEqual(Object.keys(tax.featureAreas.networking.subAreas), []);
  assert.deepEqual(Object.keys(tax.featureAreas.database.subAreas).sort(), ['performance', 'schema']);
});

// ── Axis 2: work type, from shape ───────────────────────────────────────────
test('a read-only session is an investigation', () => {
  const wt = classifyWorkType({ steps: [R('a.py'), B('grep foo'), R('b.py')] });
  assert.equal(wt.type, 'investigation');
  assert.ok(wt.confidence >= 0.8);
});

test('mostly test files written -> test', () => {
  const wt = classifyWorkType({ steps: [W('tests/test_x.py'), W('tests/test_y.py'), B('pytest')] });
  assert.equal(wt.type, 'test');
});

test('ops tooling with no source edits -> ops, even with zero file writes', () => {
  // The ordering trap: ops sessions often write nothing, so this must beat the no-writes rule.
  const wt = classifyWorkType({ steps: [B('systemctl --user restart metaskills'), B('docker compose up -d')] });
  assert.equal(wt.type, 'ops');
});

test('new files created -> feature; edits to existing -> bugfix', () => {
  assert.equal(classifyWorkType({ steps: [W('a/new1.py'), W('a/new2.py')] }).type, 'feature');
  assert.equal(classifyWorkType({ steps: [E('a/existing.py'), B('go test ./...')] }).type, 'bugfix');
});

test('markdown-dominant writing -> docs', () => {
  assert.equal(classifyWorkType({ steps: [W('docs/a.md'), W('docs/b.md')] }).type, 'docs');
});

test('work-type always reports a confidence and its signals', () => {
  const wt = classifyWorkType({ steps: [E('a.py')] });
  assert.equal(typeof wt.confidence, 'number');
  assert.ok(Array.isArray(wt.signals) && wt.signals.length > 0);
});

// ── Axis 3: feature area, from vocabulary, 2-level ──────────────────────────
test('a report view session -> the reporting area, not under database', () => {
  const areas = classifyFeatureAreas({ steps: [
    W('views/readonly/report_x_v1.sql'),
    B('create or replace view reports.report_x_v1 ... dashboard summary'),
  ] });
  assert.ok(areas.some((a) => a.area === 'reporting'), 'reporting is its own top-level area');
});

test('network/protocol work lands in one flat networking area', () => {
  const hasArea = (cmd, area) => classifyFeatureAreas({ steps: [B(cmd)] }).some((a) => a.area === area);
  assert.ok(hasArea('run a port scan against the host', 'networking'));
  assert.ok(hasArea('the dns lookup failed behind the proxy', 'networking'));
  assert.ok(hasArea('tls handshake over the websocket', 'networking'));
  // cloud platform work is a SEPARATE area, not part of networking.
  assert.ok(hasArea('set up a terraform kubernetes cluster on gcp', 'cloud'));
});

test('messaging and data-pipeline are separate areas, not parent/child', () => {
  const areas = (cmd) => classifyFeatureAreas({ steps: [B(cmd)] }).map((a) => a.area);
  assert.ok(areas('publish to the kafka message queue via the webhook').includes('messaging'));
  assert.ok(areas('the batch import drained the payload from the s3 bucket').includes('data-pipeline'));
  // A pure data-pipeline command must NOT be tagged messaging.
  assert.equal(areas('batch import ready queue etl').includes('messaging'), false);
});

test('a database sub-area matches on its own signal (partition -> performance)', () => {
  const areas = classifyFeatureAreas({ steps: [B('EXPLAIN shows the partition query plan for a slow query')] });
  const db = areas.find((a) => a.area === 'database');
  assert.ok(db && db.subArea === 'performance');
});

test('areas are ranked by hit count and capped', () => {
  const areas = classifyFeatureAreas({ steps: [B('dns tls migration rbac celery report vue kafka')] }, undefined, { max: 3 });
  assert.ok(areas.length <= 3);
});

// ── the axes are orthogonal ─────────────────────────────────────────────────
test('same area, different work type: feature vs bugfix in networking', () => {
  const feature = classifySession({ repoName: 'web-app', steps: [W('billing/dns_new.py'), B('dns lookup')] });
  const bug = classifySession({ repoName: 'web-app', steps: [E('billing/dns.py'), B('fix the dns lookup bug')] });
  assert.equal(feature.workType.type, 'feature');
  assert.equal(bug.workType.type, 'bugfix');
  // Both are the same area on axis 3 — the axes do not interfere.
  assert.ok(feature.featureAreas.some((a) => a.area === 'networking'));
  assert.ok(bug.featureAreas.some((a) => a.area === 'networking'));
});

test('classifySession returns all three axes', () => {
  const c = classifySession({ repoName: 'web-app', steps: [E('orders/migrations/0001.py')] });
  assert.ok(c.repos && c.workType && Array.isArray(c.featureAreas));
  assert.equal(c.repos.anchor, 'web-app');
});
