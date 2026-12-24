import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, utimesSync, readFileSync } from 'node:fs';
import { appendStepToSession, recordPromptForSession, turnSeal, finalizeSession, idleSweep, markSessionEnd } from '../lib/session.mjs';
import { sessionSpoolPath, sessionFinalizedPath } from '../lib/paths.mjs';
import { getSession } from '../lib/session-store/index.mjs';
import { randomHex } from './corpus.mjs';

function cleanup(sessionId) {
  rmSync(sessionSpoolPath(sessionId), { force: true });
  rmSync(sessionFinalizedPath(sessionId), { force: true });
}

test('appendStepToSession + turnSeal write a well-formed spool, redacting a credential in place', (t) => {
  const sessionId = `test-sess-${randomHex(4)}`;
  t.after(() => cleanup(sessionId));

  appendStepToSession({
    session_id: sessionId, cwd: '/home/someone/dev-tools', hook_event_name: 'PostToolUse',
    tool_name: 'Bash', tool_input: { command: 'export API_TOKEN=deadbeefdeadbeefdeadbeefdeadbeef12' },
    tool_response: { stdout: '', stderr: '' }, tool_use_id: 't1',
  });
  turnSeal({ session_id: sessionId, hook_event_name: 'Stop', prompt_id: 'p1' });

  assert.ok(existsSync(sessionSpoolPath(sessionId)));
  const raw = readFileSync(sessionSpoolPath(sessionId), 'utf8');
  assert.doesNotMatch(raw, /deadbeefdeadbeefdeadbeefdeadbeef12/, 'the credential must be redacted, not just present raw');
  assert.match(raw, /API_TOKEN=\[REDACTED/);
  assert.match(raw, /"type":"turn-seal"/);
});

test('finalizeSession moves a spool into the session-store and removes the spool; idempotent on a second call', async (t) => {
  const sessionId = `test-sess-${randomHex(4)}`;
  t.after(() => cleanup(sessionId));

  appendStepToSession({
    session_id: sessionId, cwd: '/home/someone/dev-tools', hook_event_name: 'PostToolUse',
    tool_name: 'Bash', tool_input: { command: 'echo hello' },
    tool_response: { stdout: 'hello', stderr: '' }, tool_use_id: 't1',
  });
  turnSeal({ session_id: sessionId, hook_event_name: 'Stop', prompt_id: 'p1' });

  const result = await finalizeSession(sessionId, { trigger: 'SessionEnd' });
  assert.equal(result.finalized, true);
  assert.equal(existsSync(sessionSpoolPath(sessionId)), false, 'the spool must be removed after finalizing');

  const stored = await getSession(sessionId);
  assert.equal(stored.repoName, 'dev-tools');
  assert.equal(stored.trigger, 'SessionEnd');
  assert.equal(stored.stepCount, 1);
  assert.equal(stored.turnCount, 1);
  assert.equal(stored.outcome, 'unknown');

  const second = await finalizeSession(sessionId, { trigger: 'SessionEnd' });
  assert.equal(second.finalized, false);
  assert.equal(second.reason, 'already-finalized');
});

test('finalizeSession with no spool and no prior finalize returns no-spool, not a crash', async () => {
  const result = await finalizeSession(`nonexistent-${randomHex(4)}`, { trigger: 'SessionEnd' });
  assert.equal(result.finalized, false);
  assert.equal(result.reason, 'no-spool');
});

test('idleSweep finalizes only spools past the idle cutoff that have a turn-seal', async (t) => {
  const idleSessionId = `test-sess-idle-${randomHex(4)}`;
  const freshSessionId = `test-sess-fresh-${randomHex(4)}`;
  const noSealSessionId = `test-sess-noseal-${randomHex(4)}`;
  t.after(() => { cleanup(idleSessionId); cleanup(freshSessionId); cleanup(noSealSessionId); });

  for (const sessionId of [idleSessionId, freshSessionId, noSealSessionId]) {
    appendStepToSession({
      session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'echo hi' }, tool_response: { stdout: 'hi', stderr: '' }, tool_use_id: 't1',
    });
  }
  turnSeal({ session_id: idleSessionId, hook_event_name: 'Stop', prompt_id: 'p1' });
  turnSeal({ session_id: freshSessionId, hook_event_name: 'Stop', prompt_id: 'p1' });
  // noSealSessionId deliberately gets no turn-seal — an in-progress session, must be left alone.

  const oldTime = new Date(Date.now() - 120 * 60 * 1000);
  utimesSync(sessionSpoolPath(idleSessionId), oldTime, oldTime);
  utimesSync(sessionSpoolPath(noSealSessionId), oldTime, oldTime);
  // freshSessionId keeps its just-written (recent) mtime.

  const results = await idleSweep({ idleMinutes: 30 });
  const byId = Object.fromEntries(results.map((r) => [r.sessionId, r]));

  assert.equal(byId[idleSessionId]?.finalized, true, 'old + sealed session must be finalized');
  assert.equal(byId[freshSessionId], undefined, 'recently-touched session must be left alone');
  assert.equal(byId[noSealSessionId], undefined, 'old but unsealed (in-progress) session must be left alone');

  assert.equal(existsSync(sessionSpoolPath(freshSessionId)), true);
  assert.equal(existsSync(sessionSpoolPath(noSealSessionId)), true);
});

test('a session with every step dropped (all credentials) finalizes to no-steps and leaves no finalized record', async (t) => {
  const sessionId = `test-sess-alldropped-${randomHex(4)}`;
  t.after(() => cleanup(sessionId));

  appendStepToSession({
    session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: 'Read',
    tool_input: { file_path: 'config/.env' }, tool_response: {}, tool_use_id: 't1',
  });
  turnSeal({ session_id: sessionId, hook_event_name: 'Stop', prompt_id: 'p1' });

  const result = await finalizeSession(sessionId, { trigger: 'SessionEnd' });
  assert.equal(result.finalized, false);
  assert.equal(result.reason, 'no-steps');
  assert.equal(await getSession(sessionId), null);
});

test('recordPromptForSession stores the redacted prompt; finalize surfaces it on the record', async (t) => {
  const sessionId = `test-sess-${randomHex(4)}`;
  t.after(() => cleanup(sessionId));

  // Prompt arrives first (UserPromptSubmit fires before any tool call).
  recordPromptForSession({
    session_id: sessionId, hook_event_name: 'UserPromptSubmit',
    cwd: '/home/someone/dev-tools', prompt: 'Work on PROJ-10003; my key is AKIAIOSFODNN7EXAMPLE',
  });
  appendStepToSession({
    session_id: sessionId, cwd: '/home/someone/dev-tools', hook_event_name: 'PostToolUse',
    tool_name: 'Bash', tool_input: { command: 'echo hi' }, tool_response: { stdout: 'hi', stderr: '' }, tool_use_id: 't1',
  });
  await finalizeSession(sessionId, { trigger: 'SessionEnd' });

  const rec = await getSession(sessionId);
  assert.equal(typeof rec.prompt, 'string');
  assert.match(rec.prompt, /PROJ-10003/, 'the ticket in the prompt is preserved');
  assert.doesNotMatch(rec.prompt, /AKIAIOSFODNN7EXAMPLE/, 'a secret in the prompt is redacted');
  // repoName still resolves even though the prompt (not a step) created the spool first.
  assert.equal(rec.repoName, 'dev-tools');
  // The moment the human typed rides onto the record — timestamps only, the boundary motifs.mjs
  // cuts on. One prompt, one boundary.
  assert.equal(rec.promptBoundaries.length, 1);
  assert.doesNotMatch(JSON.stringify(rec.promptBoundaries), /PROJ-10003/, 'boundaries carry no prompt content');
});

test('recordPromptForSession keeps only the first prompt TEXT but a boundary for every prompt', async (t) => {
  const sessionId = `test-sess-${randomHex(4)}`;
  t.after(() => cleanup(sessionId));

  recordPromptForSession({ session_id: sessionId, hook_event_name: 'UserPromptSubmit', cwd: '/x/repo', prompt: 'first prompt' });
  const second = recordPromptForSession({ session_id: sessionId, hook_event_name: 'UserPromptSubmit', cwd: '/x/repo', prompt: 'second prompt' });
  assert.equal(second.recorded, false);

  const raw = readFileSync(sessionSpoolPath(sessionId), 'utf8');
  assert.match(raw, /first prompt/);
  assert.doesNotMatch(raw, /second prompt/);
  // The second prompt's TEXT is dropped; the fact that a human typed at that instant is not.
  // A `Stop` seal cannot stand in for this — Stop also fires when machinery re-invokes the agent.
  assert.equal((raw.match(/"type":"prompt-boundary"/g) || []).length, 2);

  appendStepToSession({
    session_id: sessionId, cwd: '/x/repo', hook_event_name: 'PostToolUse',
    tool_name: 'Bash', tool_input: { command: 'echo hi' }, tool_response: { stdout: 'hi', stderr: '' }, tool_use_id: 't1',
  });
  await finalizeSession(sessionId, { trigger: 'SessionEnd' });
  const rec = await getSession(sessionId);
  assert.equal(rec.promptBoundaries.length, 2, 'both human turns reach the finalized record');
});

test('the sweep finalizes a session that ended at once, but not one that was resumed since', async (t) => {
  const ended = `test-sess-ended-${randomHex(4)}`;
  const resumed = `test-sess-resumed-${randomHex(4)}`;
  t.after(() => { cleanup(ended); cleanup(resumed); });
  const step = (id) => appendStepToSession({
    session_id: id, cwd: '/x/repo', tool_name: 'Bash', tool_input: { command: 'echo hi' }, tool_response: { stdout: 'hi', stderr: '' }, tool_use_id: 't1',
  });
  for (const id of [ended, resumed]) { step(id); markSessionEnd({ session_id: id, reason: 'logout' }); }
  step(resumed);

  const byId = Object.fromEntries((await idleSweep({ idleMinutes: 30 })).map((r) => [r.sessionId, r]));
  assert.equal(byId[ended]?.finalized, true);
  const record = await getSession(ended);
  assert.deepEqual([record.trigger, record.endReason], ['SessionEnd', 'logout']);
  assert.equal(byId[resumed], undefined);
  assert.equal(existsSync(sessionSpoolPath(resumed)), true);
});

test('sealing or ending a session with no spool writes nothing', () => {
  const sessionId = `test-sess-none-${randomHex(4)}`;
  assert.equal(turnSeal({ session_id: sessionId }).sealed, false);
  assert.equal(markSessionEnd({ session_id: sessionId }).marked, false);
  assert.equal(existsSync(sessionSpoolPath(sessionId)), false);
});
