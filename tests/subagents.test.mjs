/**
 * subagents.test.mjs — a subagent session is read as part of the session that launched it.
 *
 * Found on a real Kiro session: a pre-push-reviewer subagent was imported as its own 8-step
 * session, clustered and labelled on its own ("inconclusive"), while the 463-step parent that
 * launched it carried no trace of it. Two layers are pinned here: the pure fold (lib/subagents.mjs)
 * and the import pass that stamps the parent link from Kiro's sidecar + the parent transcript.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { foldSubagents } from '../lib/subagents.mjs';
import { subagentLaunches, parentSessionUuid } from '../lib/kiro/adapter.mjs';
import { importKiroSessions, kiroSessionId } from '../lib/kiro/import.mjs';
import { getSession, listSessions } from '../lib/session-store/index.mjs';

const step = (id) => ({ type: 'step', tool_name: 'Bash', tool_use_id: id, tool_input: { command: id } });

// ─── the fold ────────────────────────────────────────────────────────────────

test('a child is spliced in after its anchor step and disappears as a session of its own', () => {
  const parent = {
    sessionId: 'p', steps: [step('p0'), step('p1'), step('p2')],
    turns: [{ turn: 1, stepRuns: [[0, 2]], stepStart: 0, stepEnd: 2 }],
  };
  const child = { sessionId: 'c', parentSessionId: 'p', parentAnchorToolUseId: 'p1', steps: [step('c0'), step('c1')] };
  const other = { sessionId: 'o', steps: [step('o0')] };

  const out = foldSubagents([parent, child, other]);
  assert.deepEqual(out.map((s) => s.sessionId), ['p', 'o'], 'the child is not listed on its own');
  const p = out[0];
  assert.deepEqual(p.steps.map((s) => s.tool_use_id), ['p0', 'p1', 'c0', 'c1', 'p2']);
  assert.deepEqual(p.steps.map((s) => s.subagentOf ?? null), [null, null, 'c', 'c', null]);
  assert.equal(p.stepCount, 5);
  assert.deepEqual(p.subagentSessionIds, ['c']);
  // The user did not type the child's steps: the parent's turn keeps its own steps, split around them.
  assert.deepEqual(p.turns[0].stepRuns, [[0, 1], [4, 4]]);
  assert.equal(p.turns[0].stepEnd, 4);
});

test('the fold never mutates the stored records', () => {
  const parent = { sessionId: 'p', steps: [step('p0')] };
  const child = { sessionId: 'c', parentSessionId: 'p', parentAnchorToolUseId: 'p0', steps: [step('c0')] };
  foldSubagents([parent, child]);
  assert.equal(parent.steps.length, 1);
  assert.equal(parent.subagentSessionIds, undefined);
});

test('a null anchor goes first, a stale anchor goes last', () => {
  const parent = { sessionId: 'p', steps: [step('p0'), step('p1')] };
  const first = foldSubagents([parent, { sessionId: 'c', parentSessionId: 'p', parentAnchorToolUseId: null, steps: [step('c0')] }]);
  assert.deepEqual(first[0].steps.map((s) => s.tool_use_id), ['c0', 'p0', 'p1']);
  const last = foldSubagents([parent, { sessionId: 'c', parentSessionId: 'p', parentAnchorToolUseId: 'gone', steps: [step('c0')] }]);
  assert.deepEqual(last[0].steps.map((s) => s.tool_use_id), ['p0', 'p1', 'c0']);
});

test('nested subagents fold all the way up; an orphan whose parent is absent stays listed', () => {
  const parent = { sessionId: 'p', steps: [step('p0')] };
  const child = { sessionId: 'c', parentSessionId: 'p', parentAnchorToolUseId: 'p0', steps: [step('c0')] };
  const grandchild = { sessionId: 'g', parentSessionId: 'c', parentAnchorToolUseId: 'c0', steps: [step('g0')] };
  const orphan = { sessionId: 'x', parentSessionId: 'not-captured', steps: [step('x0')] };
  const out = foldSubagents([grandchild, parent, orphan, child]);
  assert.deepEqual(out.map((s) => s.sessionId).sort(), ['p', 'x']);
  const p = out.find((s) => s.sessionId === 'p');
  assert.deepEqual(p.steps.map((s) => s.tool_use_id), ['p0', 'c0', 'g0']);
  assert.deepEqual(p.subagentSessionIds, ['c', 'g']);
});

test('a link cycle cannot hang the fold', () => {
  const a = { sessionId: 'a', parentSessionId: 'b', steps: [step('a0')] };
  const b = { sessionId: 'b', parentSessionId: 'a', steps: [step('b0')] };
  assert.doesNotThrow(() => foldSubagents([a, b]));
});

// ─── the Kiro link ───────────────────────────────────────────────────────────

const prompt = (text) => JSON.stringify({ version: 'v1', kind: 'Prompt', data: { content: [{ kind: 'text', data: text }] } });
const shell = (id, command) => JSON.stringify({
  version: 'v1', kind: 'ToolResults',
  data: { results: { [id]: { tool: { kind: { BuiltIn: { ExecuteCmd: { command } } } }, result: { Success: { items: [{ Json: { stdout: 'ok' } }] } } } } },
});
const launch = (id, task) => JSON.stringify({
  version: 'v1', kind: 'ToolResults',
  data: { results: { [id]: { tool: { kind: { BuiltIn: { AgentCrew: { task, mode: 'blocking' } } } }, result: { Success: { items: [{ Text: 'PASS' }] } } } } },
});

test('subagentLaunches reports each launch with the last folded step before it', () => {
  const text = [prompt('fix it'), launch('t0', 'early'), shell('t1', 'ls'), shell('t2', 'git diff'), launch('t3', 'review the diff')].join('\n');
  assert.deepEqual(subagentLaunches(text), [
    { task: 'early', afterToolUseId: null },
    { task: 'review the diff', afterToolUseId: 't2' },
  ]);
});

test('a multi-stage launch yields one rendered prompt per child; a launch with no result still counts', () => {
  // Real shape: one AgentCrew started three repo-explorers, each with its own prompt built from a
  // stage template. Matching the child against `task` alone left all of them unanchored.
  const crew = {
    task: 'find affected files',
    stages: [
      { name: 'a', prompt_template: 'You are explorer A. Context: {task}' },
      { name: 'b', prompt_template: 'You are explorer B. Context: {task}' },
    ],
  };
  const staged = JSON.stringify({ version: 'v1', kind: 'ToolResults', data: { results: { t1: { tool: { kind: { BuiltIn: { AgentCrew: crew } } }, result: {} } } } });
  const interrupted = JSON.stringify({ version: 'v1', kind: 'AssistantMessage', data: { content: [{ kind: 'toolUse', data: { toolUseId: 't2', name: 'subagent', input: { task: 'review' } } }] } });
  assert.deepEqual(subagentLaunches([shell('t0', 'ls'), staged, interrupted].join('\n')), [
    { task: 'You are explorer A. Context: find affected files', afterToolUseId: 't0' },
    { task: 'You are explorer B. Context: find affected files', afterToolUseId: 't0' },
    { task: 'review', afterToolUseId: 't0' },
  ]);
});

test('parentSessionUuid reads parent_session_id and ignores session_created_reason', () => {
  // On a real install every sidecar says "subagent", top-level sessions included.
  assert.equal(parentSessionUuid(JSON.stringify({ session_created_reason: 'subagent' })), null);
  assert.equal(parentSessionUuid(JSON.stringify({ parent_session_id: 'abc', session_created_reason: 'subagent' })), 'abc');
  assert.equal(parentSessionUuid('not json'), null);
});

test('the import sweep links a Kiro subagent to its parent, and the read model folds them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-kiro-sub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parentUuid = `parent-${process.pid}-${Date.now()}`;
  const childUuid = `child-${process.pid}-${Date.now()}`;
  const task = 'Review the current git diff before push. Return PASS or BLOCK.';

  writeFileSync(join(dir, `${parentUuid}.jsonl`), [prompt('fix the ticket'), shell('pa', 'git status'), launch('pl', task), shell('pb', 'git push')].join('\n'));
  writeFileSync(join(dir, `${parentUuid}.json`), JSON.stringify({ session_id: parentUuid, session_created_reason: 'subagent' }));
  writeFileSync(join(dir, `${childUuid}.jsonl`), [prompt(task), shell('ca', 'git diff'), shell('cb', 'ruff check')].join('\n'));
  writeFileSync(join(dir, `${childUuid}.json`), JSON.stringify({ session_id: childUuid, parent_session_id: parentUuid, created_at: '2026-09-11T17:05:52Z' }));

  const res = await importKiroSessions({ dir });
  assert.equal(res.imported, 2);
  assert.equal(res.linked, 1);

  const child = await getSession(kiroSessionId(childUuid));
  assert.equal(child.parentSessionId, kiroSessionId(parentUuid));
  assert.equal(child.parentAnchorToolUseId, 'pa', 'anchored after the step the parent ran just before launching');

  // A second sweep writes nothing: the stored link already matches.
  assert.equal((await importKiroSessions({ dir })).linked, 0);

  const { loadFinalizedSessions } = await import('../lib/cluster.mjs');
  const all = await loadFinalizedSessions();
  assert.ok(!all.some((s) => s.sessionId === kiroSessionId(childUuid)), 'the child is not a session of its own');
  const parent = all.find((s) => s.sessionId === kiroSessionId(parentUuid));
  assert.deepEqual(parent.steps.map((s) => s.tool_input.command), ['git status', 'git diff', 'ruff check', 'git push']);

  // The STORE still holds both records unchanged — the fold is a read model only.
  const stored = (await listSessions()).find((s) => s.sessionId === kiroSessionId(parentUuid));
  assert.equal(stored.steps.length, 2);
});
