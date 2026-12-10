/**
 * rejections.test.mjs — a rejection's reason decides what happens to later drafts.
 *
 * The risk this guards against was named by the owner: a draft rejected for being too specific must
 * never stop a broader, useful skill from being drafted. So only three reasons block, only near
 * copies, only for a while, only the unattended path, and — until turned on — only in report-only.
 * Everything else steers the next draft through its prompt.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  REJECT_REASONS, buildRejection, listRejections, matchRejections, rejectionFeedbackSection, rejectionPolicy, DEFAULTS,
} from '../lib/rejections.mjs';
import { preAuthorGates } from '../lib/pre-author-gates.mjs';
import { createCandidate, transition, getCandidate } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir } from '../lib/paths.mjs';
import { createApp } from '../web/server.mjs';
import { randomHex } from './corpus.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-09-29T12:00:00Z');

function rejected({ id = `r-${randomHex(3)}`, reasonCode, at = new Date(NOW - DAY).toISOString(), lifted = null, clusterId = 'c1', support = 2,
  skillName = 'verify-web-app-branch', description = 'Verify a web-app branch before push: pytest billing, lint, migrations' } = {}) {
  return {
    id, status: 'rejected', skillName, clusterId, updatedAt: at,
    rejection: reasonCode ? { reasonCode, note: 'n', at, skillName, description, clusterId, supportAtRejection: support, lifted } : undefined,
  };
}

// A small, fixed background corpus, so overlap scores do not depend on the live library.
const BACKGROUND = ['deploy a stack', 'write django tests', 'open a pull request', 'register a worker', 'create a report view']
  .map((d, i) => ({ name: `__lib__${i}`, description: d, tokens: 1 }));

test('only duplicate / not-worth-a-skill / unsafe block; "other" needs a note', () => {
  assert.deepEqual(REJECT_REASONS.filter((r) => r.blocks).map((r) => r.id).sort(), ['duplicate', 'not-worth-a-skill', 'unsafe']);
  assert.equal(REJECT_REASONS.find((r) => r.id === 'too-narrow').blocks, false);
  assert.throws(() => buildRejection({ reasonCode: 'nope' }, { skillName: 's' }), /unknown rejection reason/);
  assert.throws(() => buildRejection({ reasonCode: 'other', note: '  ' }, { skillName: 's' }), /needs a note/);
  const r = buildRejection({ reasonCode: 'too-narrow', note: ' only covers one repo ' },
    { skillName: 's', clusterId: 'c', preAuthor: { support: 3 } }, { description: 'd' });
  assert.deepEqual([r.reasonCode, r.note, r.skillName, r.description, r.clusterId, r.supportAtRejection, r.lifted],
    ['too-narrow', 'only covers one repo', 's', 'd', 'c', 3, null]);
});

test('a block ends when lifted or after the window; a legacy rejection has no effect', () => {
  const rows = listRejections({
    now: NOW,
    policy: DEFAULTS,
    candidates: [
      rejected({ id: 'dup', reasonCode: 'duplicate' }),
      rejected({ id: 'lifted', reasonCode: 'duplicate', lifted: { at: 'x' } }),
      rejected({ id: 'old', reasonCode: 'unsafe', at: new Date(NOW - 91 * DAY).toISOString() }),
      rejected({ id: 'narrow', reasonCode: 'too-narrow' }),
      rejected({ id: 'legacy' }),
      { id: 'live', status: 'awaiting_review', skillName: 'x' },
    ],
  });
  const by = Object.fromEntries(rows.map((r) => [r.candidateId, r]));
  assert.equal(by.live, undefined, 'only rejected candidates are listed');
  assert.equal(by.dup.blocksNearCopies, true);
  assert.equal(by.lifted.blocksNearCopies, false);
  assert.equal(by.old.blocksNearCopies, false, 'past the 90-day window');
  assert.equal(by.narrow.blocksNearCopies, false);
  assert.equal(by.narrow.givesFeedback, true);
  assert.equal(by.legacy.reasonCode, 'unspecified');
  assert.equal(by.legacy.blocksNearCopies || by.legacy.givesFeedback, false);
});

test('"too narrow" never blocks — even the same cluster — it only feeds the next draft', () => {
  const rejections = listRejections({ now: NOW, candidates: [rejected({ reasonCode: 'too-narrow' })] });
  const m = matchRejections({ skillName: 'x', description: 'anything', clusterId: 'c1', support: 2 }, { rejections, background: BACKGROUND });
  assert.equal(m.blocking.length, 0);
  assert.equal(m.feedback.length, 1);
  assert.equal(m.feedback[0].sameCluster, true);
});

test('a blocking reason catches a near copy, not a merely related skill, and reopens on recurrence', () => {
  const rejections = listRejections({ now: NOW, candidates: [rejected({ reasonCode: 'not-worth-a-skill', clusterId: 'old' })] });
  const near = matchRejections(
    { skillName: 'verify-web-app-branch', description: 'Verify a web-app branch before push: pytest billing, lint, migrations', clusterId: 'new', support: 2 },
    { rejections, background: BACKGROUND },
  );
  assert.equal(near.blocking.length, 1, 'a near-copy under a new cluster id is caught');
  const related = matchRejections(
    { skillName: 'write-django-tests', description: 'write django tests for a new endpoint with factories', clusterId: 'other', support: 2 },
    { rejections, background: BACKGROUND },
  );
  assert.equal(related.blocking.length, 0, 'related work is not suppressed');
  const recurred = matchRejections(
    { skillName: 'verify-web-app-branch', description: 'Verify a web-app branch before push: pytest billing, lint, migrations', clusterId: 'new', support: 4 },
    { rejections, background: BACKGROUND },
  );
  assert.equal(recurred.blocking.length, 0, 'twice the sessions it had when rejected re-opens the question');
});

test('the gate is report-only by default, blocks only the unattended path when on', () => {
  const rejections = listRejections({ now: NOW, candidates: [rejected({ reasonCode: 'duplicate', clusterId: 'cX' })] });
  const cluster = { clusterId: 'cX', members: [] };
  const run = (opts) => preAuthorGates(cluster, 'x', { findOverlaps: () => ({ nearest: null, comparedAgainst: 0 }), rejections, ...opts })
    .checks.find((c) => c.id === 'rejected-before');
  assert.equal(run({ unattended: true }).severity, 'warn', 'report-only by default');
  assert.equal(run({ unattended: true, rejectionMemory: { blocking: true } }).severity, 'block');
  assert.equal(run({ rejectionMemory: { blocking: true } }).severity, 'warn', 'a person drafting gets a warning, never a refusal');
  const r = preAuthorGates(cluster, 'x', { findOverlaps: () => ({ nearest: null, comparedAgainst: 0 }), rejections, unattended: true });
  assert.equal(r.priorRejections.blocking[0].reasonCode, 'duplicate');
});

test('the prompt section carries the reason and note, never the rejected body', () => {
  const s = rejectionFeedbackSection([{ skillName: 'old-name', reasonCode: 'too-narrow', reasonLabel: 'Too narrow — generalize it', note: 'only one repo', description: 'Checks one repo' }]);
  assert.match(s, /old-name/);
  assert.match(s, /only one repo/);
  assert.match(s, /GENERAL procedure/);
  assert.match(s, /Do not reuse the rejected name/);
  assert.equal(rejectionFeedbackSection([]), '');
});

test('policy is read from clustering.preAuthor.rejectionMemory, over the defaults', () => {
  assert.deepEqual(rejectionPolicy({}), DEFAULTS);
  const p = rejectionPolicy({ clustering: { preAuthor: { rejectionMemory: { _note: 'x', blocking: true, days: 30 } } } });
  assert.equal(p.blocking, true);
  assert.equal(p.days, 30);
  assert.equal(p._note, undefined);
});

test('reject route: a reason is required and recorded; the old shape still works; lift ends a block', async (t) => {
  const skillName = `ms-rej-${randomHex(4)}`;
  const mk = () => {
    let c = createCandidate({ skillName, clusterId: `rej-${randomHex(3)}`, clusterKind: 'authoring' });
    writeStagedSkill(c.id, skillName, [{ path: 'SKILL.md', content: `---\nname: ${skillName}\ndescription: Checks a thing carefully\n---\nbody\n` }]);
    c = transition(c.id, 'authoring');
    c = transition(c.id, 'gated', { gateResult: { overallPass: true, rows: [] } });
    return transition(c.id, 'awaiting_review');
  };
  const a = mk();
  const b = mk();
  const { server } = createApp();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    for (const c of [a, b]) { rmSync(candidatePath(c.id), { force: true }); rmSync(join(stagingSkillDir(c.id, skillName), '..'), { recursive: true, force: true }); }
  });
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal((await post(`/api/candidates/${a.id}/reject`, { reasonCode: 'bogus' })).status, 400);
  assert.equal((await post(`/api/candidates/${a.id}/reject`, { reasonCode: 'duplicate', note: 'same as ship-pr' })).status, 200);
  const recA = getCandidate(a.id);
  assert.equal(recA.status, 'rejected');
  assert.equal(recA.rejection.reasonCode, 'duplicate');
  assert.equal(recA.rejection.description, 'Checks a thing carefully', 'the description is snapshotted at rejection');

  assert.equal((await post(`/api/candidates/${b.id}/reject`, { reason: 'old free-text reason' })).status, 200);
  assert.equal(getCandidate(b.id).rejection.reasonCode, 'other');

  const list = await (await fetch(`${base}/api/rejections`)).json();
  assert.ok(list.reasons.length >= 6);
  assert.equal(list.rejections.find((r) => r.candidateId === a.id).blocksNearCopies, true);

  assert.equal((await post(`/api/rejections/${a.id}/lift`, {})).status, 200);
  const after = await (await fetch(`${base}/api/rejections`)).json();
  assert.equal(after.rejections.find((r) => r.candidateId === a.id).blocksNearCopies, false);
  assert.equal(getCandidate(a.id).status, 'rejected', 'lifting ends the effect, never the record');
});
