/**
 * workspace-agent.test.mjs — the review workspace, where the agent writes the draft directly.
 *
 * The chat used to propose files behind an explicit Apply. Now a turn's files are written when it
 * ends (owner's decision, 2026-09-25), and what keeps that safe is pinned here: every write is
 * snapshotted first and the turn can be undone exactly — changed files restored, created files
 * removed — and the page can decode the reply and the files as they stream.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCandidate, transition } from '../lib/candidates.mjs';
import { writeStagedSkill } from '../lib/staging.mjs';
import { candidatePath, stagingSkillDir } from '../lib/paths.mjs';
import { snapshotStaged, restoreSnapshot } from '../lib/chat-undo.mjs';
import { parseStreamingReply } from '../web/app/src/replyText.js';
import { createApp } from '../web/server.mjs';
import { patchConfigOverride, resetConfigCache } from '../lib/config.mjs';
import { CONFIG_OVERRIDE_PATH } from '../lib/paths.mjs';
import { randomHex } from './corpus.mjs';

const SKILL = '---\nname: NAME\ndescription: d\n---\n## Procedure\n1. x\n';

function staged(t) {
  const skillName = `ms-ws-${randomHex(4)}`;
  let c = createCandidate({ skillName, clusterId: `ws-${randomHex(3)}`, clusterKind: 'authoring' });
  writeStagedSkill(c.id, skillName, [{ path: 'SKILL.md', content: SKILL.replace('NAME', skillName) }]);
  c = transition(c.id, 'authoring');
  c = transition(c.id, 'gated', { gateResult: { overallPass: true, structureScore: 95, rows: [] } });
  c = transition(c.id, 'awaiting_review');
  t.after(() => {
    rmSync(candidatePath(c.id), { force: true });
    rmSync(join(stagingSkillDir(c.id, skillName), '..'), { recursive: true, force: true });
  });
  return c;
}

// ─── undo ────────────────────────────────────────────────────────────────────

test('undo restores a changed file and removes a created one', (t) => {
  const c = staged(t);
  const dir = stagingSkillDir(c.id, c.skillName);
  const original = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const undoId = snapshotStaged(c.id, c.skillName, ['SKILL.md', 'tests/new.example.md']);
  writeStagedSkill(c.id, c.skillName, [{ path: 'SKILL.md', content: 'rewritten' }, { path: 'tests/new.example.md', content: 'x' }]);

  const r = restoreSnapshot(c.id, c.skillName, undoId);
  assert.deepEqual(r, { restored: ['SKILL.md'], removed: ['tests/new.example.md'] });
  assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), original);
  assert.equal(existsSync(join(dir, 'tests/new.example.md')), false);
  assert.throws(() => restoreSnapshot(c.id, c.skillName, undoId), /no longer available/, 'an undo step is used once');
  assert.throws(() => restoreSnapshot(c.id, c.skillName, '../../etc'), /invalid undo id/);
});

// ─── live decoding ───────────────────────────────────────────────────────────

test('parseStreamingReply decodes the reply and each file as they arrive', () => {
  const full = JSON.stringify({ reply: 'Added a "test".', files: [{ path: 'SKILL.md', content: 'a\nb' }, { path: 'tests/t.md', content: 'q\\z' }] });
  const cut = full.slice(0, full.indexOf('q\\\\z') + 2); // mid-way through the second file, after a backslash escape starts
  const p = parseStreamingReply(cut);
  assert.equal(p.reply, 'Added a "test".');
  assert.equal(p.replyDone, true);
  assert.deepEqual(p.files.map((f) => [f.path, f.done]), [['SKILL.md', true], ['tests/t.md', false]]);
  assert.equal(p.files[0].content, 'a\nb');
  assert.equal(p.files[1].content, 'q', 'a half-received escape is left out, not guessed');

  const early = parseStreamingReply('{"reply": "Wri');
  assert.equal(early.reply, 'Wri');
  assert.equal(early.replyDone, false);
  assert.deepEqual(early.files, []);
  assert.equal(parseStreamingReply('{"reply":"x","files":[{"path":"a.md","content":"raw\nline"').files[0].content, 'raw\nline', 'a raw newline is shown as a newline');
});

// ─── the route, end to end with a stub CLI ───────────────────────────────────

async function eventsUntil(base, path, stopAt, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const res = await fetch(`${base}${path}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let buf = '';
  const events = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += Buffer.from(value).toString('utf8');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = block.match(/^event: (.*)$/m)?.[1];
        const data = block.match(/^data: (.*)$/m)?.[1];
        if (ev) events.push({ event: ev, data: JSON.parse(data) });
        if (stopAt.includes(ev)) { ctrl.abort(); return events; }
      }
    }
  } catch { /* aborted */ } finally { clearTimeout(timer); }
  return events;
}

test('a turn writes its files to the draft, streams, re-gates, and can be undone', async (t) => {
  const c = staged(t);
  const reply = JSON.stringify({ reply: 'Wrote the test.', files: [{ path: 'tests/w.example.md', content: 'hello' }] });
  const stream = [
    { type: 'system', subtype: 'init', model: 'stub' },
    { type: 'stream_event', event: { delta: { type: 'text_delta', text: reply.slice(0, 20) } } },
    { type: 'stream_event', event: { delta: { type: 'text_delta', text: reply.slice(20) } } },
    { type: 'result', subtype: 'success', result: reply, is_error: false, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const binDir = mkdtempSync(join(tmpdir(), 'ms-ws-cli-'));
  const bin = join(binDir, 'claude');
  writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${stream}\nEOF\n`);
  chmodSync(bin, 0o755);
  const prevBin = process.env.METASKILLS_CLAUDE_BIN;
  process.env.METASKILLS_CLAUDE_BIN = bin;
  // This test drives the Claude Code CLI path with a stub binary; the default provider is now `api`.
  patchConfigOverride({ 'authoring.provider': 'claude-code' });
  const { server } = createApp();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close(); rmSync(binDir, { recursive: true, force: true });
    rmSync(CONFIG_OVERRIDE_PATH, { force: true }); resetConfigCache();
    if (prevBin === undefined) delete process.env.METASKILLS_CLAUDE_BIN; else process.env.METASKILLS_CLAUDE_BIN = prevBin;
  });

  const post = await fetch(`${base}/api/candidates/${c.id}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ history: [], message: 'write the test' }),
  });
  assert.equal(post.status, 202);
  // Connecting AFTER the run started still yields the whole turn — the replay.
  const events = await eventsUntil(base, `/api/candidates/${c.id}/chat/stream`, ['turn', 'failed']);
  const turn = events.find((e) => e.event === 'turn');
  assert.ok(turn, `expected a turn, got ${JSON.stringify(events.map((e) => [e.event, e.data?.error]))}`);
  assert.ok(events.some((e) => e.event === 'progress' && e.data.kind === 'text'), 'the reply streamed');
  assert.deepEqual(turn.data.files, [{ path: 'tests/w.example.md', created: true }]);
  assert.equal(typeof turn.data.gates?.failing, 'number', 'the gates re-ran');
  const dir = stagingSkillDir(c.id, c.skillName);
  assert.equal(readFileSync(join(dir, 'tests/w.example.md'), 'utf8'), 'hello', 'written without an Apply step');

  const undo = await fetch(`${base}/api/candidates/${c.id}/chat/undo`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ undoId: turn.data.undoId }),
  });
  assert.equal(undo.status, 200);
  assert.equal(existsSync(join(dir, 'tests/w.example.md')), false, 'undo removed the file the turn created');
});
