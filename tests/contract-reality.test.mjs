import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractReality } from '../bench/lib/contract-reality.mjs';
import { skillTrajectories } from '../lib/skill-trace.mjs';

// A skill whose happy flow is `tool config` then a real `tool enable`; its idempotent case only
// requires `tool check` and forbids `tool enable` — a subset of the happy flow, the exact shape that
// made a real happy run look like an idempotent violation before attribution picked ONE case.
const CONTRACT = `---
skill: demo
type: action
mutation: true
---
## case: happy
\`\`\`yaml
trigger: fire
required:
  - tool config
  - tool check
  - tool enable
\`\`\`
\`\`\`trace
skill: demo
$ tool config
$ tool check
$ tool enable
\`\`\`
## case: idempotent
\`\`\`yaml
trigger: fire
required:
  - tool check
forbidden:
  - tool enable
\`\`\`
\`\`\`trace
skill: demo
$ tool check
\`\`\`
## case: no-trigger
\`\`\`yaml
trigger: no-fire
forbidden:
  - tool
\`\`\`
\`\`\`trace
skill: other
> nothing
\`\`\`
`;

const session = (cmds) => ({
  sessionId: 's', finalizedAt: '2026-09-01T00:00:00Z', repoName: 'web-app',
  steps: [{ tool_name: 'Skill', tool_input: { skill: 'demo' } }, ...cmds.map((c) => ({ tool_name: 'Bash', tool_input: { command: c } }))],
});

function withSkill(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-'));
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'eval-contract.md'), CONTRACT); return fn(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a real happy run is ACCEPTED — judged against the case it matches, not the idempotent subset', () => {
  withSkill((dir) => {
    const r = contractReality([session(['tool config', 'tool check', 'tool enable'])], dir, 'demo');
    assert.equal(r.verdict, 'accepted');
    assert.equal(r.best.case, 'happy');
  });
});

test('a real run that IS the idempotent scenario and still enables is FORBIDDEN', () => {
  withSkill((dir) => {
    const r = contractReality([session(['tool check', 'tool enable'])], dir, 'demo');
    assert.equal(r.verdict, 'forbidden');
  });
});

test('a real run missing required steps is PARTIAL, and a skill with no captured fire is NO-DATA', () => {
  withSkill((dir) => {
    assert.equal(contractReality([session(['tool config'])], dir, 'demo').verdict, 'partial');
    assert.equal(contractReality([], dir, 'demo').verdict, 'no-data');
  });
});

test('skill-trace emits real file writes as write:/edit: lines, not dropped comments', () => {
  const s = { sessionId: 'w', finalizedAt: '2026-09-01T00:00:00Z', repoName: 'web-app', steps: [
    { tool_name: 'Skill', tool_input: { skill: 'demo' } },
    { tool_name: 'Write', tool_input: { file_path: '/repo/views/readonly/v.sql', content: 'x' } },
    { tool_name: 'Edit', tool_input: { file_path: '/repo/views/readonly/v.sql' } },
    { tool_name: 'Read', tool_input: { file_path: '/repo/a.py' } },
  ] };
  const [w] = skillTrajectories([s], 'demo');
  assert.ok(w.trace.includes('write: /repo/views/readonly/v.sql'));
  assert.ok(w.trace.includes('edit: /repo/views/readonly/v.sql'));
  assert.ok(!w.trace.some((l) => l.includes('a.py')), 'read-only tools are not actions');
});
