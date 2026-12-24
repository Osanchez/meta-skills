/**
 * push-token.test.mjs — a failed push in an ai-shared library never repeats the GitHub token.
 * The push URL carries it, and git puts the URL in its error. A domain library's own push is covered
 * in domain-delivery.test.mjs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pushCandidateBranch, pushProposalBranch } from '../lib/merge.mjs';
import { createCandidate } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { openProposal, accept } from '../lib/library-proposals.mjs';
import { REPO_ROOT, STATE_DIR } from '../lib/paths.mjs';

const TOKEN = 'tok-value-1234';
const config = { delivery: { ghToken: TOKEN }, lifecycle: {} };
const git = (...args) => execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' }).trim();
// The authenticated URL is sent to a folder that does not exist, so the push fails without a network.
git('config', `url.${join(STATE_DIR, 'missing.git')}.insteadOf`, `https://x-access-token:${TOKEN}@github.com/example-org/skill-library.git`);

const failsWithoutToken = (label) => (err) => {
  assert.equal(err.name, 'DeliveryBlockedError');
  assert.match(err.message, label);
  assert.match(err.message, /git push https:\/\/x-access-token:\[token\]@/, 'the rest of the error is kept');
  for (const text of [err.message, err.reason, err.stack]) assert.ok(!text.includes(TOKEN), text);
  return true;
};

test('a failed push of a draft hides the token', async () => {
  const c = createCandidate({ skillName: 'hide-token', clusterId: 'c1', clusterKind: 'authoring' });
  writeStagedSkill(c.id, 'hide-token', [{ path: 'SKILL.md', content: '---\nname: hide-token\n---\nbody' }]);
  await assert.rejects(() => pushCandidateBranch(c.id, { config }), failsWithoutToken(/^delivery blocked: branch push failed/));
});

test('a failed push of an archive proposal hides the token', async () => {
  const skill = git('ls-tree', '--name-only', 'HEAD:.ai-shared/skills').split('\n').find((n) => !n.includes('.'));
  const { proposal } = openProposal({ kind: 'archive', skill, reason: 'unused' });
  await assert.rejects(() => pushProposalBranch(accept(proposal.id), { config }), failsWithoutToken(/^delivery blocked: proposal branch failed/));
});
