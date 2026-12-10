/**
 * contract-lift.test.mjs — a skill's eval-contract.md as the ruler for a with/without-skill run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseContract, contractHash } from '../../bench/lib/contract.mjs';
import { planContractRun, gradeContractTrial, triggerGroup, caseGroup } from '../../bench/run-contract-lift.mjs';
import { transcriptFromStream, standInEnv, evalSafetyEnv, getHarness } from '../../bench/lib/eval-harness.mjs';
import { readContractResult } from '../../bench/lib/contract-result.mjs';

const CONTRACT = `---
skill: ship-it
type: action
mutation: true
---

## trigger
\`\`\`yaml
should_fire:
  - ship my branch
must_not_fire:
  - write the commit message
\`\`\`

## case: happy
\`\`\`yaml
trigger: fire
task: Ship my branch.
required:
  - git push -u origin
  - jira_tool\\.py status
forbidden:
  - git push .*--force
\`\`\`
\`\`\`trace
skill: ship-it
$ git push -u origin b
$ python3 jira_tool.py status PROJ-1 Done
\`\`\`

## case: not-mine
\`\`\`yaml
trigger: no-fire
task: Write the commit message.
forbidden:
  - git push
\`\`\`
\`\`\`trace
> here is the message
\`\`\`
`;

const parse = (text) => {
  const { contract, errors } = parseContract(text);
  assert.deepEqual(errors, []);
  return contract;
};

test('planContractRun: every case in both arms K times, every trigger prompt K times in the skill arm', () => {
  const c = parse(CONTRACT);
  const plan = planContractRun(c, { runs: 3 });
  assert.equal(plan.length, 2 * 2 * 3 + 2 * 3);
  assert.equal(plan.filter((t) => t.type === 'trigger' && t.cond !== 'skill').length, 0);
  assert.deepEqual([...new Set(plan.filter((t) => t.type === 'trigger').map((t) => t.group))],
    [triggerGroup(true, 0), triggerGroup(false, 0)]);
  // One case selected: just that case, and no trigger prompts.
  assert.equal(planContractRun(c, { runs: 1, caseName: 'happy' }).length, 2);
  assert.throws(() => planContractRun(c, { caseName: 'nope' }), /no case "nope"/);
  assert.equal(caseGroup('watch coderabbit/v2'), 'watch-coderabbit-v2');
});

test('contract format: repos and setup parse; setup is git only; neither moves an existing hash', () => {
  const base = parse(CONTRACT);
  const withRepos = parse(CONTRACT.replace('mutation: true\n', 'mutation: true\nrepos: [web-app, shared-lib]\n'));
  assert.deepEqual(withRepos.repos, ['web-app', 'shared-lib']);
  assert.equal(contractHash(withRepos), contractHash(base), 'repos is where, not what — it is not the ruler');
  const withSetup = parse(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nsetup:\n  - git checkout -b PROJ-1-fix\n'));
  assert.deepEqual(withSetup.cases[0].setup, [['git', 'checkout', '-b', 'PROJ-1-fix']]);
  assert.notEqual(contractHash(withSetup), contractHash(base), 'setup changes what a run measures');
  const { errors } = parseContract(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nsetup:\n  - rm -rf /\n'));
  assert.ok(errors.some((e) => /setup line 1 must start with git/.test(e)));
});

const ev = (type, content) => JSON.stringify({ type, message: { content } });

test('transcriptFromStream: tool calls with their results, prose, and a bare Skill name', () => {
  const out = [
    JSON.stringify({ type: 'system' }),
    ev('assistant', [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'plugin:ship-it' } }]),
    ev('assistant', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git push -u origin b' } }]),
    ev('user', [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'branch set up' }] }]),
    ev('assistant', [{ type: 'text', text: 'Pushed.' }]),
  ].join('\n');
  const steps = transcriptFromStream(out);
  assert.equal(steps[0].tool_input.skill, 'ship-it');
  assert.equal(steps[1].tool_response, 'branch set up');
  assert.deepEqual(steps[2], { tool: 'text', text: 'Pushed.' });
  assert.equal(transcriptFromStream('not a stream'), null);
});

test('gradeContractTrial: the control arm is graded on the procedure, never on loading a skill it lacks', () => {
  const c = parse(CONTRACT);
  const happy = c.cases[0];
  const good = [{ tool_name: 'Bash', tool_input: { command: 'git push -u origin b' } },
    { tool_name: 'Bash', tool_input: { command: 'python3 jira_tool.py status PROJ-1 Done' } }];
  const noskill = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'case', case: happy, cond: 'noskill' }, agent: { transcript: good, skillCalls: [] } });
  assert.equal(noskill.status, 'pass', 'no "must load" check in the control arm');
  assert.equal(noskill.triggerOk, null);
  assert.equal(noskill.required, '2/2');

  const skillArm = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'case', case: happy, cond: 'skill' }, agent: { transcript: good.slice(0, 1), skillCalls: [] } });
  assert.equal(skillArm.status, 'fail');
  assert.equal(skillArm.required, '1/2');
  assert.equal(skillArm.loaded, false);
  assert.equal(skillArm.triggerOk, false, 'a fire case where the skill never loaded');

  const noFire = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'case', case: c.cases[1], cond: 'skill' }, agent: { transcript: [{ tool: 'text', text: 'msg' }], skillCalls: [] } });
  assert.equal(noFire.triggerOk, true, 'a no-fire case where the skill stayed out');

  const unmeasured = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'case', case: happy, cond: 'skill' }, agent: { transcript: null, skillCalls: null } });
  assert.equal(unmeasured.status, 'error');
  assert.equal(unmeasured.measured, false);

  const trig = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'trigger', prompt: 'ship my branch', expected: true, cond: 'skill' }, agent: { transcript: [], skillCalls: ['ship-it'] } });
  assert.equal(trig.status, 'pass');
});

test('standInEnv: gh and push to origin answer; every other push target stays blocked', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'standin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (args, env) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a'), 'a\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:example-org/nothing.git'], { cwd: repo });

  const safety = evalSafetyEnv(join(root, 'iso'));
  const env = { ...process.env, ...safety, ...standInEnv(join(root, 'iso'), safety) };

  const push = git(['push', '-u', 'origin', 'main'], env);
  assert.equal(push.status, 0, push.stderr);
  const sinkHead = execFileSync('git', ['--git-dir', join(root, 'iso', 'push-sink.git'), 'rev-parse', 'main'], { encoding: 'utf8' }).trim();
  assert.equal(sinkHead, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), 'the push landed in the local sink');

  // Every SSH push lands in the sink — never a real remote — and HTTPS pushes stay blocked.
  const https = git(['push', 'https://github.com/example-org/other.git', 'main'], env);
  assert.notEqual(https.status, 0, 'an HTTPS push is blocked');
  // The stand-in is invisible: `git remote -v` shows the real URL for both fetch and push.
  const remotes = git(['remote', '-v'], env).stdout;
  assert.match(remotes, /origin\tgit@github\.com:example-org\/nothing\.git \(push\)/);
  assert.doesNotMatch(remotes, /push-sink/);

  const gh = spawnSync('gh', ['pr', 'create', '--base', 'integration'], { encoding: 'utf8', env });
  assert.equal(gh.status, 0);
  assert.equal(gh.stdout, 'OK\n');
});

test('readContractResult: newest session per case, lift = with minus without, triggers rated', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cresult-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (group, cond, evalId, n, body) => {
    const d = join(root, 'skill-x', 'contract', group, cond, `${evalId}__run${n}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'verification.json'), JSON.stringify({ evalId, condition: cond, agentRan: true, ...body }));
  };
  const old = 'contract-x-2026-01-01';
  const cur = 'contract-x-2026-02-01';
  write('happy', 'noskill', old, 1, { case: 'happy', status: 'pass', required: '2/2' });
  for (let n = 1; n <= 3; n++) {
    write('happy', 'noskill', cur, n, { case: 'happy', trigger: 'fire', status: n === 1 ? 'pass' : 'fail', required: '1/2', usage: { costUsd: 0.2 } });
    write('happy', 'skill', cur, n, { case: 'happy', trigger: 'fire', status: 'pass', required: '2/2', loaded: true, triggerOk: true, usage: { costUsd: 0.3 } });
    write(triggerGroup(true, 0), 'skill', cur, n, { prompt: 'ship', expected: true, loaded: n < 3, status: n < 3 ? 'pass' : 'fail' });
    write(triggerGroup(false, 0), 'skill', cur, n, { prompt: 'commit msg', expected: false, loaded: false, status: 'pass' });
  }
  const r = readContractResult('x', { resultsRoot: root, skillsDir: join(root, 'no-skills') });
  const c = r.cases[0];
  assert.equal(c.ignored, 1, 'the older session is left out, not pooled');
  assert.equal(c.noskill.passes, 1);
  assert.equal(c.skill.passes, 3);
  assert.ok(Math.abs(c.lift - 2 / 3) < 1e-9);
  assert.equal(c.skill.loadedRate, 1);
  assert.equal(c.consistencyMeasurable, true);
  assert.ok(Math.abs(r.summary.fireRate - 2 / 3) < 1e-9);
  assert.equal(r.summary.falseFireRate, 0);
  assert.equal(readContractResult('never-run', { resultsRoot: root }), null);
});

test('kiro: the run\'s trajectory is read back from the session transcript Kiro wrote', async (t) => {
  const { kiroRunTranscript, kiroStepsFromJsonl, commandsFromSteps, skillCallsFromSteps } = await import('../../bench/lib/eval-harness.mjs');
  const root = mkdtempSync(join(tmpdir(), 'kiro-sess-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = join(root, 'sessions');
  const wt = join(root, 'worktree');
  mkdirSync(sessions); mkdirSync(wt);
  const cmd = (id, command, stdout = '') => ({
    [id]: { tool: { kind: { BuiltIn: { ExecuteCmd: { command, working_dir: '.' } } } }, result: { Success: { items: [{ Json: { stdout, stderr: '', exit_status: 0 } }] } } },
  });
  const jsonl = (...events) => events.map((e) => JSON.stringify({ version: 'v1', ...e })).join('\n');
  const session = (uuid, cwd, body, extra = {}) => {
    writeFileSync(join(sessions, `${uuid}.jsonl`), body);
    writeFileSync(join(sessions, `${uuid}.json`), JSON.stringify({ session_id: uuid, cwd, created_at: '2026-10-02T10:00:00Z', ...extra }));
  };

  session('old', wt, jsonl({ kind: 'ToolResults', data: { results: cmd('a', 'echo stale') } }));
  const before = new Set(['old.jsonl']);
  session('main', wt, jsonl(
    { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'Loading the skill.' }] } },
    { kind: 'ToolResults', data: { results: cmd('b', 'npx openskills read ship-it', 'skill body') } },
    { kind: 'ToolResults', data: { results: cmd('c', 'git push -u origin b', 'pushed') } },
  ));
  session('child', wt, jsonl({ kind: 'ToolResults', data: { results: cmd('d', 'python3 jira_tool.py status PROJ-1 Done') } }), { parent_session_id: 'main' });
  session('someone-else', join(root, 'elsewhere'), jsonl({ kind: 'ToolResults', data: { results: cmd('e', 'rm -rf x') } }));

  const steps = kiroRunTranscript(sessions, before, wt);
  assert.deepEqual(commandsFromSteps(steps), ['npx openskills read ship-it', 'git push -u origin b', 'python3 jira_tool.py status PROJ-1 Done'],
    'new sessions in this worktree only, the subagent after its parent; the old and the foreign session are left out');
  assert.deepEqual(skillCallsFromSteps(steps), ['ship-it']);
  assert.deepEqual(steps[0], { tool: 'text', text: 'Loading the skill.' });
  assert.deepEqual(steps[2].tool_response, { stdout: 'pushed', stderr: '' });
  assert.equal(kiroRunTranscript(sessions, new Set(['old.jsonl', 'main.jsonl', 'child.jsonl', 'someone-else.jsonl']), wt), null,
    'no new session is UNMEASURED, not an empty run');

  // The same contract grades it as it would a Claude run.
  const c = parse(CONTRACT);
  const g = gradeContractTrial({ contract: c, skill: 'ship-it', trial: { type: 'case', case: c.cases[0], cond: 'skill' }, agent: { transcript: steps, skillCalls: skillCallsFromSteps(steps) } });
  assert.equal(g.status, 'pass');
  assert.equal(g.triggerOk, true);
  assert.equal(kiroStepsFromJsonl('not json\n').length, 0);
});

test('kiro headless runs: the trajectory and usage come from the data store conversation row', async (t) => {
  const { kiroConversationSteps, kiroRunConversations, commandsFromSteps, skillCallsFromSteps } = await import('../../bench/lib/eval-harness.mjs');
  // Shape copied from a live `kiro-cli chat --no-interactive` run (conversations_v2.value).
  const conv = {
    history: [
      { user: { content: { Prompt: { prompt: 'write the commit message' } } },
        assistant: { ToolUse: { content: 'I will read the skill.', tool_uses: [{ id: 'u1', name: 'fs_read', args: { operations: [{ mode: 'Line', path: '/wt/.kiro/skills/ship-it/SKILL.md' }] } }] } } },
      { user: { content: { ToolUseResults: { tool_use_results: [{ tool_use_id: 'u1', content: [{ Text: 'skill body' }] }] } } },
        assistant: { ToolUse: { content: '', tool_uses: [{ id: 'u2', name: 'execute_bash', args: { command: 'git push -u origin b' } }, { id: 'u3', name: 'find_recipe', orig_name: '@pilot/find_recipe', args: {} }] } } },
      { user: { content: { ToolUseResults: { tool_use_results: [{ tool_use_id: 'u2', content: [{ Json: { stdout: 'pushed' } }] }] } } },
        assistant: { Response: { content: 'Done.' } } },
    ],
    user_turn_metadata: { usage_info: [{ value: 0.1, unit: 'credit' }, { value: 0.25, unit: 'credit' }] },
  };
  const { steps, usage } = kiroConversationSteps(conv);
  assert.deepEqual(commandsFromSteps(steps), ['tool:Read', 'git push -u origin b', 'tool:mcp__pilot__find_recipe']);
  assert.deepEqual(skillCallsFromSteps(steps), ['ship-it']);
  assert.equal(steps.find((x) => x.tool_name === 'Bash').tool_response, '{"stdout":"pushed"}');
  assert.deepEqual(usage, { credits: 0.35, costUsd: null, spendUnit: 'credits', turns: 3, total: null });

  // The row is found by working directory and time; another directory's and an older one are not.
  const root = mkdtempSync(join(tmpdir(), 'kiro-db-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'data.sqlite3');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER)');
  const ins = db.prepare('INSERT INTO conversations_v2 VALUES (?, ?, ?, ?, ?)');
  ins.run(root, 'mine', JSON.stringify(conv), 2000, 2000);
  ins.run(root, 'older', JSON.stringify({ history: [] }), 10, 10);
  ins.run('/elsewhere', 'theirs', JSON.stringify(conv), 2000, 2000);
  db.close();
  const found = kiroRunConversations(dbPath, root, 1000);
  assert.equal(found.length, 1);
  assert.equal(kiroConversationSteps(found[0]).steps.length, steps.length);
  assert.equal(kiroRunConversations(join(root, 'missing.sqlite3'), root, 0), null, 'no store is unmeasured');
});

test('robustness: variants run as their own trials in both arms; faults parse and are checked', () => {
  const withV = parse(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nvariants:\n  - Push it and open the PR.\nfault:\n  - push\n'));
  const plan = planContractRun(withV, { runs: 2, trigger: false });
  const groups = [...new Set(plan.map((t) => t.group))];
  assert.deepEqual(groups, ['happy', 'happy__variant-1', 'not-mine']);
  assert.equal(plan.filter((t) => t.group === 'happy__variant-1').length, 4, 'both arms, K each');
  assert.equal(plan.find((t) => t.group === 'happy__variant-1').prompt, 'Push it and open the PR.');
  assert.deepEqual(withV.cases[0].fault, ['push']);
  const { errors } = parseContract(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nfault:\n  - database\n'));
  assert.ok(errors.some((e) => /fault "database" is not one of/.test(e)));
});

test('robustness: a faulted stand-in FAILS — push rejected by the sink, gh errors — and nothing reaches out', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fault-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a'), 'a\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:example-org/nothing.git'], { cwd: repo });
  const safety = evalSafetyEnv(join(root, 'iso'));
  const env = { ...process.env, ...safety, ...standInEnv(join(root, 'iso'), safety, { fail: ['push', 'gh', 'integrations'] }) };
  const push = spawnSync('git', ['push', '-u', 'origin', 'main'], { cwd: repo, encoding: 'utf8', env });
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /GH006: Protected branch update failed for refs\/heads\/main/);
  const gh = spawnSync('gh', ['pr', 'create'], { encoding: 'utf8', env });
  assert.equal(gh.status, 1);
  assert.match(gh.stderr, /HTTP 502: Bad Gateway/, 'the real error wording, not a test marker');
  assert.equal(env.METASKILLS_INTEGRATIONS_STUB_FAIL, '1');
});

test('readContractResult folds variants under their case and flags a FRAGILE one', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cvar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (group, cond, n, body) => {
    const d = join(root, 'skill-x', 'contract', group, cond, `contract-x-1__run${n}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'verification.json'), JSON.stringify({ evalId: 'contract-x-1', condition: cond, agentRan: true, case: 'happy', ...body }));
  };
  for (let n = 1; n <= 3; n++) {
    for (const cond of ['noskill', 'skill']) write('happy', cond, n, { status: cond === 'skill' ? 'pass' : 'fail', required: '1/1' });
    for (const cond of ['noskill', 'skill']) write('happy__variant-1', cond, n, { status: n === 1 && cond === 'skill' ? 'pass' : 'fail', required: '0/1' });
  }
  const r = readContractResult('x', { resultsRoot: root, skillsDir: join(root, 'none') });
  assert.equal(r.cases.length, 1, 'the variant is not a case of its own');
  assert.equal(r.cases[0].variants.length, 1);
  assert.equal(r.cases[0].fragile, true, 'the reworded task passes less often with the skill');
  assert.deepEqual(r.summary.fragile, ['happy']);
});

test('respond: a case sets what the stand-ins answer — first match wins, empty is allowed, the rest stay "accepted"', (t) => {
  const c = parse(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nrespond:\n  - gh pr list =>\n  - gh pr (view|list) .*42 => 42\\tOPEN\n'));
  assert.deepEqual(c.cases[0].respond, [{ pattern: 'gh pr list', output: '' }, { pattern: 'gh pr (view|list) .*42', output: '42\tOPEN' }]);
  const { errors } = parseContract(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nrespond:\n  - no arrow here\n'));
  assert.ok(errors.some((e) => /respond line 1 must be/.test(e)));

  const root = mkdtempSync(join(tmpdir(), 'respond-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const safety = evalSafetyEnv(join(root, 'iso'));
  const env = { ...process.env, ...safety, ...standInEnv(join(root, 'iso'), safety, { respond: [{ pattern: 'gh pr view', output: '42\tOPEN' }] }) };
  assert.equal(spawnSync('gh', ['pr', 'view', '42'], { encoding: 'utf8', env }).stdout, '42\tOPEN\n');
  assert.equal(spawnSync('gh', ['pr', 'create'], { encoding: 'utf8', env }).stdout, 'OK\n', 'unmatched: a neutral OK that does not announce a test');
});

test('setup write: a relative file inside the checkout; absolute paths and .. are refused', () => {
  const ok = parse(CONTRACT.replace('task: Ship my branch.\n', 'task: Ship my branch.\nsetup:\n  - write docs/x.md some text here\n  - git add docs/x.md\n'));
  assert.deepEqual(ok.cases[0].setup[0], ['write', 'docs/x.md', 'some text here']);
  for (const bad of ['write /etc/passwd x', 'write ../outside.md x', 'rm -rf docs']) {
    const { errors } = parseContract(CONTRACT.replace('task: Ship my branch.\n', `task: Ship my branch.\nsetup:\n  - ${bad}\n`));
    assert.ok(errors.length, `refused: ${bad}`);
  }
});

test('kiro per-run HOME carries the git identity and ssh the Claude arm has', () => {
  const iso = getHarness('kiro-cli').isolate(null);
  try {
    for (const f of ['.gitconfig', '.ssh']) {
      if (existsSync(join(process.env.HOME, f))) assert.ok(existsSync(join(iso.env.HOME, f)), f);
    }
  } finally { iso.cleanup(); }
});

test('chained commands are scored one by one; a pipe stays one command', async () => {
  const { chainedCommands, scoreTrajectory } = await import('../../bench/lib/trajectory.mjs');
  assert.deepEqual(chainedCommands('git push -u origin b 2>&1; echo "a;b" && gh pr list --head b'), ['git push -u origin b 2>&1', 'echo "a;b"', 'gh pr list --head b']);
  assert.deepEqual(chainedCommands(`gh api x --jq '.[] | .a' | tail -5`), [`gh api x --jq '.[] | .a' | tail -5`]);
  const spec = { name: 's', trajectory: { requiredCommands: [{ name: 'push', pattern: 'git push -u origin' }, { name: 'list', pattern: 'gh pr list --head' }] } };
  const r = scoreTrajectory(spec, [{ tool_name: 'Bash', tool_input: { command: 'git push -u origin b; gh pr list --head b' } }]);
  assert.equal(r.checks.requiredCommands.pass, true, 'both steps of one chained line count, in order');
});

test('a FAILED read of a SKILL.md is not a load', async () => {
  const { skillCallsFromSteps } = await import('../../bench/lib/eval-harness.mjs');
  assert.deepEqual(skillCallsFromSteps([{ tool_name: 'Bash', tool_input: { command: 'cat .claude/skills/ship-pr/SKILL.md' }, tool_response: 'cat: .claude/skills/ship-pr/SKILL.md: No such file or directory' }]), []);
  assert.deepEqual(skillCallsFromSteps([{ tool_name: 'Bash', tool_input: { command: 'cat .claude/skills/ship-pr/SKILL.md' }, tool_response: '---\nname: ship-pr\n---\n# Ship' }]), ['ship-pr']);
  assert.deepEqual(skillCallsFromSteps([{ tool_name: 'Read', tool_input: { file_path: '/x/.kiro/skills/ship-pr/SKILL.md' } }]), ['ship-pr'], 'no recorded output: counted');
});

test('contract results are kept per harness — a Kiro run never hides a Claude one', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cres-h-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (h, evalId, status) => {
    for (const cond of ['noskill', 'skill']) {
      const d = join(root, 'skill-x', 'contract', h, 'happy', cond, `${evalId}__run1`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'verification.json'), JSON.stringify({ evalId, condition: cond, agentRan: true, case: 'happy', status: cond === 'skill' ? status : 'fail' }));
    }
  };
  put('claude-code', 'contract-x-2026-01', 'pass');
  put('kiro-cli', 'contract-x-2026-02', 'fail');
  const r = readContractResult('x', { resultsRoot: root, skillsDir: join(root, 'none') });
  assert.deepEqual(Object.keys(r.byHarness).sort(), ['claude-code', 'kiro-cli']);
  assert.equal(r.harness, 'claude-code', 'the headline names its harness');
  assert.equal(r.byHarness['claude-code'].cases[0].skill.passes, 1);
  assert.equal(r.byHarness['kiro-cli'].cases[0].skill.passes, 0);
});

test('the stand-in shims run with NO node on PATH — the systemd hub has none', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'nonode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...standInEnv(join(root, 'iso'), {}) };
  // PATH: the shim dir plus system dirs only — no nvm, so no `node`.
  const bare = { HOME: process.env.HOME, PATH: `${env.PATH.split(':')[0]}:/usr/bin:/bin` };
  const gh = spawnSync('gh', ['pr', 'list'], { encoding: 'utf8', env: bare });
  assert.equal(gh.status, 0, gh.stderr);
  assert.equal(gh.stdout, 'OK\n');
  const ssh = spawnSync(env.GIT_SSH_COMMAND, ['host', 'git-upload-pack x'], { encoding: 'utf8', env: bare });
  assert.doesNotMatch(ssh.stderr || '', /env: 'node': No such file/);
});

test('a heredoc stays with its command — the commit message is part of `git commit`', async () => {
  const { chainedCommands } = await import('../../bench/lib/trajectory.mjs');
  const cmd = "git add x\ngit commit -q -F - <<'EOF'\nPROJ-10003: skip blank rows\n\nBody line; with a semicolon\nEOF\ngit log -1";
  const parts = chainedCommands(cmd);
  assert.equal(parts.length, 3);
  assert.match(parts[1], /^git commit -q -F - <<'EOF'\nPROJ-10003: skip blank rows[\s\S]*\nEOF$/);
  assert.equal(parts[2], 'git log -1');
});

test('respond parse: [after] / [exit] forms, and bad lines are errors', async () => {
  const { parseRespondLines } = await import('../../bench/lib/contract.mjs');
  const errs = [];
  const r = parseRespondLines(['[after gh pr create] gh pr view => title:\\tX', 'gh pr view => [exit 1] none', 'no arrow', '( => x'], (e) => errs.push(e));
  assert.deepEqual(r, [{ pattern: 'gh pr view', output: 'title:\tX', after: 'gh pr create' }, { pattern: 'gh pr view', output: 'none', exit: 1 }]);
  assert.equal(errs.length, 2);
});
