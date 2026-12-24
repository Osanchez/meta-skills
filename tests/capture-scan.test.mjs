/**
 * The scanner, the job around it and the hooks. Every session here is invented and written to a temp
 * folder in the format its agent uses, so the real adapters read it.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CAPTURE_INDEX_PATH, captureStatusReport, scanSessions } from '../lib/capture/scan.mjs';
import { CAPTURE_FOLDERS_PATH, setRecording } from '../lib/capture/folders.mjs';
import { ADAPTERS, getAdapter } from '../lib/capture/registry.mjs';
import { getConfig } from '../lib/config.mjs';
import { SUPPORT_ROOT } from '../lib/roots.mjs';
import { METASKILLS_ROOT, sessionSpoolPath, STATE_DIR } from '../lib/paths.mjs';
import { labelSession } from '../lib/outcome.mjs';
import { ingestOnStart, runJob, updateSchedule } from '../lib/scheduler.mjs';
import { appendStepToSession, finalizeSession, HUB_RUN_MARK, idleSweep, markSessionEnd, turnSeal } from '../lib/session.mjs';
import { deleteSession, getSession, listSessions, saveSession } from '../lib/session-store/index.mjs';

const NOW = Date.now();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CWD = '/work/demo';
const SECRET_CWD = '/work/hidden-client';
const locations = [{ key: 'demo', origin: 'added', override: null, path: CWD }];

let home;
beforeEach(async (t) => {
  home = mkdtempSync(join(tmpdir(), 'capture-scan-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const s of await listSessions()) await deleteSession(s.sessionId);
  rmSync(join(STATE_DIR, 'capture'), { recursive: true, force: true });
  rmSync(join(STATE_DIR, 'sessions'), { recursive: true, force: true });
});

const scan = (opts = {}) => scanSessions({ home, now: NOW, locations, ...opts });
const withCapture = (over) => { const c = structuredClone(getConfig()); Object.assign(c.capture, over(c.capture)); return c; };
const scanLimits = (limits) => withCapture((c) => ({ scan: { ...c.scan, ...limits } }));
const codes = () => Object.values(JSON.parse(readFileSync(CAPTURE_INDEX_PATH, 'utf8')).files).map((e) => e.d).sort();

/** Adapters that count what is opened. */
function counted({ delay = 0 } = {}) {
  const opened = [];
  const adapters = ADAPTERS.map((a) => (a.scan ? a : {
    ...a,
    async header(path) { opened.push(path); if (delay) await new Promise((r) => setTimeout(r, delay)); return a.header(path); },
    events(path, opts) { opened.push(path); return a.events(path, opts); },
  }));
  return { opened, adapters };
}

function put(path, rows, ago = 2 * HOUR) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  utimesSync(path, new Date(NOW - ago), new Date(NOW - ago));
  return path;
}

/** A Claude session: a prompt, then one shell call per command. `ago` is when its file last changed. */
function claudeRows(id, { cwd = CWD, ago = 2 * HOUR, started = ago + 10 * MIN, prompt = 'please do it', commands = ['echo one'], out = 'ok', agentId = null } = {}) {
  let at = NOW - started;
  const row = (type, content, over) => ({ type, uuid: `${id}-${at}`, sessionId: id, cwd, version: '9.9.9', timestamp: new Date(at += 1000).toISOString(), message: { role: type, content }, ...over });
  const rows = [row('user', prompt)];
  commands.forEach((command, i) => {
    rows.push(row('assistant', [{ type: 'tool_use', id: `${id}-t${i}`, name: 'Bash', input: { command } }]));
    rows.push(row('user', [{ type: 'tool_result', tool_use_id: `${id}-t${i}`, content: out }], { toolUseResult: { stdout: out, stderr: '', ...(agentId && i === 0 ? { agentId } : {}) } }));
  });
  return rows;
}
const claudePath = (id) => join(home, '.claude', 'projects', '-p', `${id}.jsonl`);
const claude = (id, opts = {}) => put(claudePath(id), claudeRows(id, opts), opts.ago);
const claudeChild = (parent, agentId, opts = {}) => put(join(home, '.claude', 'projects', '-p', parent, 'subagents', `agent-${agentId}.jsonl`), claudeRows(`${parent}-${agentId}`, opts), opts.ago);

function codex(id, { cwd = CWD, ago = 2 * HOUR, prompt = 'please', parent = null, launches = null, old = false } = {}) {
  const t0 = NOW - ago - 10 * MIN;
  const row = (n, type, payload) => ({ timestamp: new Date(t0 + n).toISOString(), ordinal: n, type, payload });
  const item = (n, body) => row(n, 'event_msg', { type: 'item_completed', thread_id: id, turn_id: 'U', started_at_ms: t0 + n, item: { id: `${id}-i${n}`, ...body } });
  const rows = [
    row(1, 'session_meta', { id, timestamp: new Date(t0).toISOString(), cwd, cli_version: '0.180.0', ...(parent ? { thread_source: 'subagent', parent_thread_id: parent } : {}) }),
    ...(old ? [row(2, 'response_item', { type: 'function_call', name: 'shell' })] : [
      item(2, { type: 'UserMessage', content: [{ type: 'text', text: prompt }] }),
      item(3, { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'echo hi'], cwd: `file://${cwd}`, exit_code: 0, aggregated_output: 'hi' }),
      ...(launches ? [item(4, { type: 'SubAgentActivity', kind: 'started', agent_thread_id: launches })] : []),
    ]),
  ];
  return put(join(home, '.codex', 'sessions', '2026', '09', '01', `rollout-2026-09-01T10-00-00-${id}.jsonl`), rows, ago);
}

/** The same session as the hooks would record it. */
function hooked(id) {
  appendStepToSession({ session_id: id, cwd: CWD, tool_name: 'Bash', tool_input: { command: 'echo hook' }, tool_response: { stdout: 'hook', stderr: '' }, tool_use_id: 'h1' });
  turnSeal({ session_id: id, prompt_id: 'p' });
  markSessionEnd({ session_id: id, reason: 'clear' });
}

test('sessions of every agent in a recording folder are recorded, and a second run opens no file', async () => {
  claude('c1');
  codex('x1');
  claude('c2', { cwd: SECRET_CWD });
  const first = await scan();
  assert.deepEqual(first.recorded, { claude: 1, codex: 1 });
  assert.deepEqual((await listSessions()).map((s) => s.sessionId).sort(), ['c1', 'codex-x1']);
  assert.equal((await getSession('c1')).repoName, 'demo');
  assert.equal(statSync(CAPTURE_INDEX_PATH).mode & 0o777, 0o600);

  const { opened, adapters } = counted();
  const second = await scan({ adapters });
  assert.deepEqual(opened, []);
  assert.deepEqual(second.recorded, {});
});

test('nothing about a session that matched no folder is indexed, logged or returned', async () => {
  const id = 'hidden-session-id';
  claude(id, { cwd: SECRET_CWD, prompt: 'hidden words', commands: ['hidden command'] });
  codex('hidden-codex-id', { cwd: SECRET_CWD, prompt: 'hidden words' });
  claudeChild(id, 'hiddenagent', { cwd: CWD }); // follows its parent, whatever its own directory
  claude('mine');
  const lines = [];
  const result = await scan({ log: (l) => lines.push(l) });
  assert.deepEqual((await listSessions()).map((s) => s.sessionId), ['mine']);
  const report = await captureStatusReport({ home, locations });
  const written = readdirSync(STATE_DIR, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), 'latin1')).join('\n');
  for (const text of [written, lines.join('\n'), JSON.stringify(result), JSON.stringify(report)]) assert.doesNotMatch(text, /hidden/);
  const unmatched = Object.values(JSON.parse(readFileSync(CAPTURE_INDEX_PATH, 'utf8')).files).filter((e) => e.d === 'unmatched');
  assert.equal(unmatched.length, 3);
  for (const e of unmatched) assert.deepEqual(Object.keys(e).sort(), ['at', 'd', 'fp', 'h', 'rv']);
  assert.equal(report.totals.unmatched, 3);
});

test('an unmatched Kiro session is not stored, and a matching one is', async () => {
  const results = (id, builtIn) => ({ version: 'v1', kind: 'ToolResults', data: { results: { [id]: { tool: { kind: { BuiltIn: builtIn } }, result: { Success: { items: [{ Json: { stdout: 'ok', stderr: '' } }] } } } } } });
  const kiro = (uuid, cwd) => put(join(home, '.kiro', 'sessions', 'cli', `${uuid}.jsonl`), [
    results(`${uuid}-m`, { Mcp: { serverName: 's', toolName: 't', params: { workspaceUri: `file://${cwd}` } } }),
    results(`${uuid}-e`, { ExecuteCmd: { command: 'ls', working_dir: '.' } }),
  ]);
  kiro('hidden-kiro', SECRET_CWD);
  kiro('mine', CWD);
  const lines = [];
  const r = await scan({ log: (l) => lines.push(l) });
  assert.deepEqual((await listSessions()).map((s) => s.sessionId), ['kiro-mine']);
  assert.deepEqual(r.recorded, { kiro: 1 });
  assert.doesNotMatch(lines.join('\n') + JSON.stringify(r), /hidden/);
});

test('one session seen by the hooks and the scanner is one record, the scanner\'s, in either order', async () => {
  // Hook first.
  hooked('both');
  assert.equal((await finalizeSession('both', { trigger: 'SessionEnd' })).finalized, true);
  await saveSession({ ...await getSession('both'), title: 'A title', ticket: 'ABC-1', contextResolvedAt: '2026-01-01T00:00:00Z' });
  await labelSession('both', { explicitFeedback: 'up' });
  claude('both');
  await scan();
  const record = await getSession('both');
  assert.equal(record.capture.by, 'scan');
  assert.deepEqual([record.title, record.ticket, record.contextResolvedAt], ['A title', 'ABC-1', '2026-01-01T00:00:00Z']);
  assert.equal(record.outcomeSignals.explicitFeedback, 'up', 'what a person said about it is kept');

  // Scanner first.
  hooked('both');
  assert.deepEqual(await idleSweep(), [{ sessionId: 'both', finalized: false, reason: 'superseded-by-scan' }]);
  assert.equal(existsSync(sessionSpoolPath('both')), false);
  assert.equal((await getSession('both')).capture.by, 'scan');
  assert.equal((await listSessions()).length, 1);
});

test('a session that grew replaces its record', async () => {
  claude('grows');
  await scan();
  claude('grows', { commands: ['echo one', 'echo two'], ago: HOUR });
  assert.deepEqual((await scan()).recorded, { claude: 1 });
  assert.deepEqual((await listSessions()).map((s) => [s.sessionId, s.steps.length]), [['grows', 2]]);
});

test('a session still being written waits, unless it has been running for over a day', async () => {
  claude('fresh', { ago: MIN });
  const path = claude('long', { ago: MIN, started: 25 * HOUR });
  const first = await scan();
  assert.deepEqual(first.codes, { waiting: 1, recorded: 1 });
  assert.equal(await getSession('fresh'), null);
  assert.ok(await getSession('long'));

  // It keeps growing: not again within a day, then again after one.
  const touch = (at) => { appendFileSync(path, '\n'); utimesSync(path, new Date(at), new Date(at)); };
  touch(NOW + HOUR);
  assert.equal((await scan({ now: NOW + HOUR + MIN })).codes.waiting, 1);
  const [demo] = (await captureStatusReport({ home, locations })).folders;
  assert.equal(demo.harnesses[0].recorded, 2, 'what is stored still counts while the file waits');
  touch(NOW + 25 * HOUR);
  assert.deepEqual((await scan({ now: NOW + 25 * HOUR + MIN })).recorded, { claude: 1 });

  // The one that went quiet was recorded by then.
  assert.ok(await getSession('fresh'));
});

test('a run stops at its time budget, newest first, and the next one continues', async () => {
  claude('newer', { ago: 2 * HOUR });
  claude('older', { ago: 3 * HOUR });
  const first = await scan({ budgetMs: 25, adapters: counted({ delay: 60 }).adapters });
  assert.equal(first.partial, true);
  assert.deepEqual((await listSessions()).map((s) => s.sessionId), ['newer']);
  const second = await scan();
  assert.equal(second.partial, false);
  assert.equal((await listSessions()).length, 2);
});

test('a folder added later re-decides the unmatched files only, even when that run is cut short', async () => {
  claude('here');
  claude('there', { cwd: '/work/later' });
  await scan();
  const both = [...locations, { key: 'later', origin: 'added', override: null, path: '/work/later' }];
  await scan({ locations: both, budgetMs: -1 });
  const { opened, adapters } = counted();
  await scan({ locations: both, adapters });
  assert.ok(opened.length && opened.every((p) => p === claudePath('there')));
  assert.equal((await getSession('there')).capture.folder, 'later');
});

test('old files are left alone, until the limit is raised', async () => {
  claude('ancient', { ago: 31 * DAY });
  const { opened, adapters } = counted();
  await scan({ adapters });
  assert.deepEqual(codes(), ['too-old']);
  assert.deepEqual(opened, []);
  await scan({ config: scanLimits({ firstRunDays: 60 }) });
  assert.ok(await getSession('ancient'));
});

test('an old Codex format is final; a file that cannot be read is tried again', async () => {
  codex('old', { old: true });
  claude('broken');
  const adapters = ADAPTERS.map((a) => (a.id === 'claude' ? { ...a, async header() { throw new Error('/secret/path'); } } : a));
  const lines = [];
  const r = await scan({ adapters, log: (l) => lines.push(l) });
  assert.deepEqual(r.codes, { 'unsupported-format': 1, unreadable: 1 });
  assert.doesNotMatch(lines.join('\n') + readFileSync(CAPTURE_INDEX_PATH, 'utf8'), /secret/);
  assert.deepEqual((await scan()).codes, { recorded: 1 });
});

test('the hub\'s own runs and temporary folders are never recorded, nor are their subagents', async () => {
  claude('state', { cwd: join(STATE_DIR, 'agent-runs', 'r1') });
  claude('helper', { cwd: '/work/demo/MetaSkillsHelper/runs/r1' });
  claude('temp', { cwd: '/private/tmp/skilltest-1' });
  claude('marked', { prompt: `${HUB_RUN_MARK}\ndo it` });
  codex('marked', { prompt: `${HUB_RUN_MARK}\ndo it`, launches: 'kid' }); // its header holds no prompt
  codex('kid', { parent: 'marked' });
  await scan({ locations: [...locations, { key: 'hub', origin: 'added', override: null, path: METASKILLS_ROOT }] });
  assert.deepEqual(await listSessions(), []);
  assert.deepEqual(codes(), ['hub-run', 'hub-run', 'hub-run', 'hub-run', 'hub-run', 'temporary']);
});

test('a subagent is linked to the step that launched it, whichever file is recorded first or again', async () => {
  claude('dad', { commands: ['echo a', 'echo b'], agentId: 'k', ago: 2 * HOUR });
  claudeChild('dad', 'k', { ago: MIN });
  await scan();
  assert.equal(await getSession('dad-agent-k'), null);
  claudeChild('dad', 'k', { ago: HOUR });
  const link = async () => { const r = await getSession('dad-agent-k'); return [r.parentSessionId, r.parentAnchorToolUseId]; };
  const r = await scan();
  assert.equal(r.subagents, 1);
  assert.deepEqual(r.changed.sort(), ['dad', 'dad-agent-k']);
  assert.deepEqual(await link(), ['dad', 'dad-t0'], 'recorded after its parent');

  codex('kid', { parent: 'root', ago: HOUR });
  codex('root', { launches: 'kid', ago: 2 * HOUR });
  await scan();
  assert.equal((await getSession('codex-kid')).parentAnchorToolUseId, 'root-i3', 'recorded before its parent');
});

test('over the limits, the oldest scanned sessions go with their subagents, and stay gone', async () => {
  hooked('by-hook');
  await idleSweep();
  claude('oldest', { ago: 5 * HOUR, agentId: 'k' });
  claudeChild('oldest', 'k', { ago: HOUR });
  claude('middle', { ago: 4 * HOUR });
  claude('newest', { ago: 3 * HOUR });
  const r = await scan({ config: withCapture(() => ({ retention: { maxFinalizedSessions: 2 } })) });
  assert.equal(r.evicted, 2);
  const ids = async () => (await listSessions()).map((s) => s.sessionId).sort();
  assert.deepEqual(await ids(), ['by-hook', 'middle', 'newest']);
  assert.deepEqual(codes(), ['evicted', 'evicted', 'recorded', 'recorded']);

  const { opened, adapters } = counted();
  await scan({ adapters });
  assert.deepEqual(opened, []);

  const bytes = (await getSession('newest')).capture.bytes;
  await scan({ config: scanLimits({ maxStoredMb: (bytes * 1.5) / 1024 / 1024 }) });
  assert.deepEqual(await ids(), ['by-hook', 'newest']);

  claude('oldest', { ago: 2 * HOUR });
  await scan();
  assert.ok((await ids()).includes('oldest'), 'a file that changed is read again');
});

test('nothing is read when the folder settings are unusable or no folder records', async () => {
  claude('c1');
  const { opened, adapters } = counted();
  setRecording('demo', false, { locations });
  assert.equal((await scan({ adapters })).error, null);
  writeFileSync(CAPTURE_FOLDERS_PATH, '{ "record": {');
  assert.equal((await scan({ adapters })).error, 'settings-unreadable');
  assert.deepEqual(opened, []);
  assert.deepEqual(await listSessions(), []);
});

test('an id that could name another file is refused', async () => {
  put(join(home, '.codex', 'sessions', '2026', '09', '01', 'rollout-x.jsonl'), [{ timestamp: new Date(NOW - DAY).toISOString(), ordinal: 1, type: 'session_meta', payload: { id: 'a/../../b', cwd: CWD } }]);
  await scan();
  assert.deepEqual(await listSessions(), []);
  assert.deepEqual(codes(), ['unsupported-format']);
});

test('the status report counts by folder and agent', async () => {
  claude('c1');
  claude('c2', { ago: MIN });
  claude('c3', { cwd: SECRET_CWD });
  codex('x1', { old: true });
  mkdirSync(join(home, '.cursor'));
  await scan();
  const report = await captureStatusReport({ home, locations });
  assert.deepEqual(report.harnesses.map((h) => [h.id, h.state]), [['claude', 'ready'], ['codex', 'ready'], ['kiro', 'absent'], ['cursor', 'pending']]);
  const [folder] = report.folders;
  assert.equal(folder.key, 'demo');
  assert.deepEqual(folder.harnesses.map(({ id, found, recorded, waiting, errors }) => ({ id, found, recorded, waiting, errors })), [
    { id: 'claude', found: 2, recorded: 1, waiting: 1, errors: {} },
    { id: 'codex', found: 1, recorded: 0, waiting: 0, errors: { 'unsupported-format': 1 } },
  ]);
  assert.ok(folder.harnesses[0].lastSessionAt);
  assert.equal(report.lastScan.recorded, 1);
});

/** Register /work/demo in the suite's own library, for code that reads the real settings. */
function register(t) {
  const file = join(SUPPORT_ROOT, '.ai-shared', 'personal', 'repos.added.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ repos: [{ key: 'demo', path: CWD }] }));
  t.after(() => rmSync(file, { force: true }));
}

test('the job scans, sweeps, and labels a session by the tests its subagent ran', async (t) => {
  register(t);
  process.env.METASKILLS_HARNESS_HOME = home;
  t.after(() => { delete process.env.METASKILLS_HARNESS_HOME; });
  claude('dad', { agentId: 'k' });
  claudeChild('dad', 'k', { commands: ['npm test'], out: '3 passed' });
  hooked('hook-only');
  const run = await runJob('capture-ingest');
  assert.equal(run.status, 'success');
  assert.deepEqual([run.result.processed, run.result.captured, run.result.subagents], [2, { claude: 2 }, 1]);
  assert.equal((await getSession('dad')).outcome, 'success');
  assert.equal((await getSession('dad')).steps.length, 1, 'the stored record keeps its own steps');

  const { pipelineSummary } = await import('../lib/pipeline-summary.mjs');
  const { stages: [captured] } = await pipelineSummary();
  assert.equal(captured.value, 2);
  assert.match(captured.sub, /2 from Claude Code/);
});

test('the hub collects once at start, only when a folder records and the job is on', async (t) => {
  assert.equal(await ingestOnStart(), null, 'no folder records');
  register(t);
  updateSchedule('capture-ingest', { enabled: false });
  assert.equal(await ingestOnStart(), null, 'switched off');
  updateSchedule('capture-ingest', { enabled: true });
  const run = await ingestOnStart();
  assert.deepEqual([run.status, run.trigger], ['success', 'startup']);
});

const hook = (name, payload, env = {}) => {
  const r = spawnSync(process.execPath, [join(METASKILLS_ROOT, 'hooks', `capture-${name}.mjs`)], { input: JSON.stringify(payload), env: { ...process.env, NODE_OPTIONS: '', ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0);
};
const step = (over) => ({ hook_event_name: 'PostToolUse', session_id: 'h', cwd: CWD, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a', stderr: '' }, tool_use_id: 't', ...over });

test('a hook writes a spool only for a session in a recording folder', (t) => {
  register(t);
  const spool = sessionSpoolPath('h');
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 'h', cwd: CWD, prompt: 'hello' };
  hook('step', step({ cwd: SECRET_CWD }));
  hook('prompt', { ...prompt, cwd: SECRET_CWD });
  hook('seal', { hook_event_name: 'Stop', session_id: 'h', cwd: SECRET_CWD });
  hook('seal', { hook_event_name: 'SessionEnd', session_id: 'h', cwd: SECRET_CWD });
  hook('step', step(), { METASKILLS_HUB_RUN: '1' });
  hook('step', step(), { METASKILLS_EVAL_RUN: '1' });
  hook('step', step({ cwd: join(STATE_DIR, 'agent-runs', 'r') }));
  hook('prompt', { ...prompt, prompt: `${HUB_RUN_MARK}\nhello` });
  // Started elsewhere, or in a hub run, and only now in the folder.
  hook('step', step({ transcript_path: claude('h', { cwd: SECRET_CWD }) }));
  hook('step', step({ transcript_path: claude('h', { prompt: HUB_RUN_MARK }) }));
  assert.equal(existsSync(spool), false);

  const transcript = claude('h');
  hook('prompt', { ...prompt, transcript_path: transcript });
  hook('step', step({ transcript_path: transcript }));
  hook('step', step({ transcript_path: transcript, cwd: SECRET_CWD }));
  const types = readFileSync(spool, 'utf8').trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepEqual(types, ['meta', 'prompt-boundary', 'prompt', 'step']);
});

test('the hooks write nothing but the spool: none of them opens the session store', (t) => {
  register(t);
  const state = join(home, 'state');
  const env = { METASKILLS_STATE_DIR: state };
  hook('step', step(), env);
  hook('seal', { hook_event_name: 'Stop', session_id: 'h' }, env);
  hook('seal', { hook_event_name: 'SessionEnd', session_id: 'h', reason: 'clear' }, env);
  assert.deepEqual(readdirSync(state, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name), ['h.ndjson']);
  const last = JSON.parse(readFileSync(join(state, 'sessions', 'h.ndjson'), 'utf8').trim().split('\n').at(-1));
  assert.deepEqual([last.type, last.reason], ['session-end', 'clear']);
});
