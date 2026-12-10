/**
 * queued-duplicates.test.mjs — with no cap on how many skills are drafted, duplicates are what has
 * to be stopped. A candidate that is queued but not drafted yet has no SKILL.md, so the duplicate
 * check compares against the stand-in description its pre-author check stored.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCandidate } from '../lib/candidates.mjs';
import { findOverlaps } from '../lib/skill-overlap.mjs';

const PROXY = 'Reproduce a failing invoice schedule interval floor with pytest in web-app, patch the billing validation, rerun until green';

test('a queued candidate counts as a duplicate for the pre-author check, not for a written draft', () => {
  const name = `queued-dup-${Date.now()}`;
  createCandidate({ skillName: name, clusterId: 'motif::queued-dup', clusterKind: 'authoring', trigger: 'auto-draft', preAuthor: { pass: true, blocking: [], warnings: [], proxyDescription: PROXY } });

  const preAuthor = findOverlaps('another-name', PROXY, { threshold: 0.6, includeQueued: true });
  assert.equal(preAuthor.isDuplicate, true, JSON.stringify(preAuthor.nearest));
  assert.match(preAuthor.nearest.skill, /queued, not drafted yet/);

  const draftCheck = findOverlaps('another-name', PROXY, { threshold: 0.6 });
  assert.ok(!draftCheck.matches.some((m) => /queued/.test(m.skill)), 'written drafts are not compared with stand-in descriptions');
});
