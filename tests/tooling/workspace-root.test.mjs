/**
 * workspace-root.test.mjs — there is no Root folder setting any more: the base folder is the home
 * folder, unless METASKILLS_WORKSPACE_ROOT (tests, sandboxes) says otherwise. The old module
 * exports and the /api/workspace-root route are gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspaceRoot } from '../../tooling/workspace-root.mjs';
import * as mod from '../../tooling/workspace-root.mjs';

test('the base folder is the home folder', () => {
  assert.equal(workspaceRoot({ env: {}, home: '/home/someone' }), '/home/someone');
});

test('METASKILLS_WORKSPACE_ROOT wins, and ~ in it expands to the home folder', () => {
  assert.equal(workspaceRoot({ env: { METASKILLS_WORKSPACE_ROOT: '/srv/sandbox' }, home: '/home/someone' }), '/srv/sandbox');
  assert.equal(workspaceRoot({ env: { METASKILLS_WORKSPACE_ROOT: '~/code' }, home: '/home/someone' }), '/home/someone/code');
});

test('nothing is stored or settable any more', () => {
  for (const gone of ['describeWorkspaceRoot', 'setWorkspaceRoot', 'storedWorkspaceRoot', 'WorkspaceRootError']) {
    assert.equal(gone in mod, false, `${gone} is removed`);
  }
});
