import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as P from '../lib/library-proposals.mjs';

const arch = (skill) => ({ kind: 'archive', skill, reason: 'stale' });

test('open, accept, deliver, merge', () => {
  const { created, proposal } = P.openProposal(arch('t-one'));
  assert.ok(created);
  assert.equal(P.accept(proposal.id).status, 'accepted');
  assert.equal(P.markDelivered(proposal.id, { pr: 1 }).status, 'delivered');
  const m = P.markMerged(proposal.id);
  assert.equal(m.status, 'merged');
  assert.deepEqual(m.history.map((h) => h.status), ['open', 'accepted', 'delivered', 'merged']);
});

test('invalid transitions throw', () => {
  const { proposal } = P.openProposal(arch('t-two'));
  assert.throws(() => P.markMerged(proposal.id), P.InvalidProposalTransitionError);
  P.withdraw(proposal.id, 'x');
  assert.throws(() => P.accept(proposal.id), P.InvalidProposalTransitionError);
});

test('no duplicate while open or in flight', () => {
  const a = P.openProposal(arch('t-three'));
  const b = P.openProposal(arch('t-three'));
  assert.equal(b.created, false);
  assert.equal(b.proposal.id, a.proposal.id);
  P.accept(a.proposal.id);
  assert.equal(P.openProposal(arch('t-three')).created, false);
});

test('dismiss snoozes, then a new proposal may open', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const a = P.openProposal(arch('t-four'), { now });
  const d = P.dismiss(a.proposal.id, { snoozeDays: 10, now });
  assert.ok(d.dismissedUntil.startsWith('2026-01-11'));
  assert.equal(P.openProposal(arch('t-four'), { now: new Date('2026-01-05T00:00:00Z') }).created, false);
  assert.equal(P.openProposal(arch('t-four'), { now: new Date('2026-01-12T00:00:00Z') }).created, true);
});

test('withdrawRevived withdraws only non-stale open archive proposals', () => {
  const a = P.openProposal(arch('t-five')).proposal;
  const b = P.openProposal(arch('t-six')).proposal;
  const out = P.withdrawRevived({ 't-five': 'active', 't-six': 'stale' });
  assert.deepEqual(out.map((p) => p.id), [a.id]);
  assert.equal(P.readProposal(b.id).status, 'open');
});

test('consolidate dedups on the same set regardless of order', () => {
  const a = P.openProposal({ kind: 'consolidate', target: 't-c', absorbs: ['x', 'y'] });
  const b = P.openProposal({ kind: 'consolidate', target: 't-c', absorbs: ['y', 'x'] });
  assert.equal(b.created, false);
  assert.equal(a.proposal.id, b.proposal.id);
  assert.throws(() => P.openProposal({ kind: 'consolidate', target: 't-c', absorbs: [] }));
});

test('archiveMove moves, writes ARCHIVED.json, never deletes, refuses unaccepted', () => {
  const root = mkdtempSync(join(tmpdir(), 'lib-arch-'));
  mkdirSync(join(root, '.ai-shared/skills/moveme'), { recursive: true });
  writeFileSync(join(root, '.ai-shared/skills/moveme/SKILL.md'), 'body');
  const { proposal } = P.openProposal(arch('moveme'));
  assert.throws(() => P.archiveMove(proposal, { libraryRoot: root }), /not accepted/);
  const acc = P.accept(proposal.id);
  const r = P.archiveMove(acc, { libraryRoot: root });
  assert.ok(!existsSync(join(root, '.ai-shared/skills/moveme')));
  assert.equal(readFileSync(join(root, '.ai-shared/archive/skills/moveme/SKILL.md'), 'utf8'), 'body');
  assert.equal(r.meta.proposalId, acc.id);
  assert.equal(r.meta.absorbed_into, null);
  assert.throws(() => P.archiveMove({ ...acc, skill: '../x' }, { libraryRoot: root }), /unsafe/);
});
