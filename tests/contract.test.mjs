import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AI_SHARED_DIR, APP_ROOT } from '../lib/paths.mjs';
import { parseContract, calibrateContract, contractHash, caseToSpec, starterContract, isScaffoldContract } from '../bench/lib/contract.mjs';

const GOOD = `---
skill: demo
type: action
mutation: true
---
## trigger
\`\`\`yaml
should_fire:
  - do the thing
must_not_fire:
  - a neighbour task
\`\`\`

## case: happy
\`\`\`yaml
trigger: fire
task: do the thing for X
required:
  - flagctl\\.sh enable
forbidden:
  - flagctl\\.sh enable team-prestaging
\`\`\`
\`\`\`trace
skill: demo
$ flagctl.sh enable team-alpha 123 feat
\`\`\`
\`\`\`counter
skill: demo
$ flagctl.sh enable team-prestaging 123 feat
\`\`\`
`;

test('a well-formed contract parses into skill/type/trigger/cases', () => {
  const { contract, errors } = parseContract(GOOD, { path: 'demo' });
  assert.deepEqual(errors, []);
  assert.equal(contract.skill, 'demo');
  assert.equal(contract.type, 'action');
  assert.equal(contract.mutation, true);
  assert.deepEqual(contract.trigger.should_fire, ['do the thing']);
  assert.equal(contract.cases.length, 1);
  assert.equal(contract.cases[0].required[0], 'flagctl\\.sh enable');
});

test('a fire case maps the skill to mustTrigger; a no-fire case to mustNotTrigger', () => {
  const { contract } = parseContract(GOOD, { path: 'demo' });
  const spec = caseToSpec(contract, contract.cases[0]);
  assert.deepEqual(spec.trajectory.mustTrigger, ['demo']);
  assert.deepEqual(spec.trajectory.mustNotTrigger, []);
});

test('calibrateContract: the trace passes and the counter fails', () => {
  const { contract } = parseContract(GOOD, { path: 'demo' });
  const cal = calibrateContract(contract);
  assert.equal(cal.calibrated, true);
  assert.equal(cal.cases[0].calibrated, true);
  assert.equal(cal.cases[0].negativeChecked, true);
  assert.equal(cal.triggerBoundary.verified, false, 'the prompt boundary is documented, never statically verified');
});

test('a case with assertions but NO trace is rejected — an uncalibrated ruler', () => {
  const noTrace = GOOD.replace(/## case: happy[\s\S]*/, [
    '## case: happy', '```yaml', 'trigger: fire', 'required:', '  - flagctl\\.sh enable', '```', '',
  ].join('\n'));
  const { contract, errors } = parseContract(noTrace, { path: 'demo' });
  assert.equal(contract, null);
  assert.ok(errors.some((e) => /no .*trace/i.test(e)));
});

test('type "artifact" is rejected — a file-maker is "action"; content is the separate .example.md validation', () => {
  const { contract, errors } = parseContract(GOOD.replace('type: action', 'type: artifact'), { path: 'demo' });
  assert.equal(contract, null);
  assert.ok(errors.some((e) => /\.example\.md/.test(e)));
});

test('contractHash is order-sensitive for required commands', () => {
  const { contract } = parseContract(GOOD, { path: 'demo' });
  const swapped = { ...contract, cases: [{ ...contract.cases[0], required: ['b', 'a'] }] };
  const straight = { ...contract, cases: [{ ...contract.cases[0], required: ['a', 'b'] }] };
  assert.notEqual(contractHash(swapped), contractHash(straight));
});

test('an unfilled scaffold is detected — the enforcement gate rejects it, a real contract passes', () => {
  assert.equal(isScaffoldContract(starterContract().replaceAll('<skill-name>', 'demo')), true);
  assert.equal(isScaffoldContract(GOOD), false);
});

test('the starter template parses AND calibrates — it is a working example, not prose', () => {
  const { contract, errors } = parseContract(starterContract(), { path: 'template' });
  assert.deepEqual(errors, []);
  assert.equal(calibrateContract(contract).calibrated, true);
});

test('a text-producing skill may assert must_mention with no command (format contract)', () => {
  const md = `---
skill: writer
type: preference
mutation: false
---
## case: draft
\`\`\`yaml
trigger: fire
task: write the thing
must_mention:
  - PROJ-\\d+:
forbidden:
  - git push
\`\`\`
\`\`\`trace
skill: writer
> PROJ-123: a well-formed subject line
\`\`\`
\`\`\`counter
skill: writer
$ git push -u origin PROJ-123
\`\`\`
`;
  const { contract, errors } = parseContract(md, { path: 'writer' });
  assert.deepEqual(errors, [], 'a must_mention case with no required command is allowed');
  assert.equal(calibrateContract(contract).calibrated, true);
});

test('the committed reference template matches starterContract() — no drift', () => {
  const committed = readFileSync(join(APP_ROOT, 'templates', 'library', '.ai-shared', 'guides', 'skill-contract-template.md'), 'utf8');
  assert.equal(committed, starterContract(), 'regenerate the reference: it must equal starterContract()');
});
