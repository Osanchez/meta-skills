/**
 * context-signals.test.mjs — the capture-derived signals, MCP-free.
 *
 * This module used to parse MCP `context_resolve` / `context_read_item` calls out of the capture
 * log. That coupling is gone, and skill-gap detection has moved out to `unserved-work.mjs` (with a
 * verdict per row rather than a bare count) — its tests live in `unserved-work.test.mjs`. What is
 * covered here is what remains: observed skill usage, and dead-skill detection.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  skillsUsedInSession,
  detectDeadSkills,
} from '../lib/context-signals.mjs';

const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

function session({ id = 'sess', repoName = 'web-app', ageDays = 1, steps = [] } = {}) {
  const ts = new Date(Date.now() - ageDays * 24 * 3600_000).toISOString();
  return { sessionId: id, repoName, finalizedAt: ts, endedAt: ts, steps };
}

test('skillsUsedInSession observes Skill calls and openskills reads, not a self-reported field', () => {
  const s = session({ steps: [
    { tool_name: 'Skill', tool_input: { skill: 'write-skill-contract' } },
    bash('npx openskills read write-regression-probe'),
    edit('x.py'),
  ] });
  assert.deepEqual([...skillsUsedInSession(s)].sort(), ['write-regression-probe', 'write-skill-contract']);
});

test('detectDeadSkills excludes skills observed in-window and ignores stale sessions', () => {
  const recent = session({ id: 'recent', steps: [{ tool_name: 'Skill', tool_input: { skill: 'write-regression-probe' } }] });
  const stale = session({ id: 'stale', ageDays: 200, steps: [{ tool_name: 'Skill', tool_input: { skill: 'write-skill-contract' } }] });

  const names = detectDeadSkills([recent, stale]).map((s) => s.name);
  assert.ok(!names.includes('write-regression-probe'), 'used inside the 90d window → not dead');
  assert.ok(names.includes('write-skill-contract'), 'last used 200 days ago → still dead');
});
