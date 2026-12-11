/**
 * kiro-cli.test.mjs — the Kiro authoring provider.
 *
 * Stub binary only; no real calls (they cost credits). The assertions that carry risk are about
 * scraping a HUMAN-FACING terminal UI without corrupting the answer, and about never inventing a
 * cost figure Kiro does not publish.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  stripAnsi, parseCredits, resolveKiroBinary, chatCompletion, KiroCliError,
} from '../lib/kiro-cli.mjs';
import { EgressBlockedError } from '../lib/egress-guard.mjs';
import { LLM_USAGE_LOG_PATH } from '../lib/paths.mjs';

const E = String.fromCharCode(27);

/** A fake `kiro-cli` that writes the reply on stdout and the credits footer on STDERR — which is
 *  where the real CLI puts it, established by running it with the streams separated. */
function stubCli(t, { reply, credits = '0.04', status = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ms-kiro-'));
  const argvLog = join(dir, 'argv.txt');
  const bin = join(dir, 'kiro-cli');
  writeFileSync(bin, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > ${argvLog}`,
    `printf '%s\\n' '${reply.replace(/'/g, "'\\''")}'`,
    credits ? `printf ' > Credits: ${credits} - Time: 2s\\n' >&2` : '',
    `exit ${status}`,
  ].join('\n'));
  chmodSync(bin, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { bin, argv: () => readFileSync(argvLog, 'utf8').split('\n') };
}

test('stripAnsi removes escape sequences without eating the payload', () => {
  // The regression this pins: a bracket-matching OSC pattern would delete everything after the
  // first `]`, so any answer containing a JSON array would be silently truncated mid-object.
  const sample = `${E}[38;5;10m{"tags": ["a","b"], "ok": true}${E}[0m`;
  const clean = stripAnsi(sample);
  assert.equal(clean, '{"tags": ["a","b"], "ok": true}');
  assert.doesNotMatch(clean, //, 'no escape bytes survive');
  assert.equal(stripAnsi(null), '');
});

test('parseCredits reads the footer, and reports ABSENCE as null rather than zero', () => {
  assert.equal(parseCredits(' > Credits: 0.04 - Time: 2s'), 0.04);
  assert.equal(parseCredits(`${E}[38;5;8m Credits: 1.5 `), 1.5);
  // The footer is a UI affordance, not a documented contract. If it disappears, spend is UNKNOWN —
  // a 0 would render as "this call was free", which is a claim we cannot make.
  assert.equal(parseCredits('no footer here'), null);
  assert.equal(parseCredits(''), null);
});

test('resolveKiroBinary honours an override and never returns the IDE binary name', () => {
  assert.equal(resolveKiroBinary({ METASKILLS_KIRO_BIN: '/custom/kiro-cli' }), '/custom/kiro-cli');
  // `kiro` is the IDE (VS Code-style flags, no agent mode); `kiro-cli` is the agent. Conflating them
  // produces a baffling failure, so the fallback must never be bare `kiro`.
  assert.match(resolveKiroBinary({}), /kiro-cli$/);
});

test('the egress guard fires before the CLI is ever invoked', async () => {
  await assert.rejects(
    () => chatCompletion({
      messages: [{ role: 'user', content: `the rotated secret for this integration is ghp_${'a'.repeat(36)} do not log it` }],
    }, { config: {}, binary: '/nonexistent-never-reached' }),
    EgressBlockedError,
  );
});

test('credits come from stderr and land in the usage log; cost and tokens stay null', async (t) => {
  const { bin } = stubCli(t, { reply: '{"skillName":"x"}', credits: '0.10' });
  const r = await chatCompletion(
    { messages: [{ role: 'user', content: 'draft' }], responseFormat: { type: 'json_object' } },
    { config: { authoring: {} }, binary: bin, candidateId: 'k1' },
  );
  assert.equal(r.choices[0].message.content, '{"skillName":"x"}');
  assert.equal(r._provider, 'kiro-cli');
  assert.equal(r._creditsUsed, 0.10, 'read from STDERR, not stdout');
  assert.equal(r.usage, undefined, 'no fabricated token counts');

  const rows = readFileSync(LLM_USAGE_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows.reverse().find((x) => x.candidateId === 'k1');
  assert.equal(row.provider, 'kiro-cli');
  assert.equal(row.creditsUsed, 0.10);
  // Kiro publishes no $/credit rate and its session store records zeros for tokens. Both must be
  // null so the spend meter counts this as UNPRICED rather than as free.
  assert.equal(row.costUsdReported, null);
  assert.equal(row.usage, null);
});

test('a JSON array in the reply survives the scrape intact', async (t) => {
  // The realistic authoring payload, and the shape the truncation bug would have destroyed.
  const reply = `${E}[38;5;10m{"skillName":"x","tags":["a","b"],"ok":true}${E}[0m`;
  const { bin } = stubCli(t, { reply });
  const r = await chatCompletion(
    { messages: [{ role: 'user', content: 'draft' }], responseFormat: { type: 'json_object' } },
    { config: {}, binary: bin },
  );
  const parsed = JSON.parse(r.choices[0].message.content);
  assert.deepEqual(parsed.tags, ['a', 'b']);
  assert.equal(parsed.ok, true);
});

test('no tool is trusted — authoring must not be able to edit the repo it describes', async (t) => {
  const { bin, argv } = stubCli(t, { reply: '{"a":1}' });
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: {}, binary: bin });
  const args = argv();
  assert.ok(args.includes('--trust-tools='), 'empty --trust-tools= trusts nothing');
  assert.ok(args.includes('--no-interactive'), 'nobody is present to approve a tool use');
  assert.equal(args.includes('--trust-all-tools'), false, 'never trust-all here');
  assert.ok(args.includes('never'), 'wrapping off, or long lines corrupt the JSON');
});

test('a non-zero exit is surfaced, not treated as an empty answer', async (t) => {
  const { bin } = stubCli(t, { reply: 'boom', status: 3 });
  await assert.rejects(
    () => chatCompletion({ messages: [{ role: 'user', content: 'hi' }] }, { config: {}, binary: bin }),
    KiroCliError,
  );
});

test('a missing binary explains that kiro-cli is not kiro', async () => {
  await assert.rejects(
    () => chatCompletion({ messages: [{ role: 'user', content: 'hi' }] },
      { config: {}, binary: join(tmpdir(), 'definitely-not-kiro-xyz') }),
    (err) => err instanceof KiroCliError
      && /kiro-cli, not kiro/.test(err.message)
      && /METASKILLS_KIRO_BIN/.test(err.message),
  );
});

test('repoDirs trust fs_read ONLY — read access never becomes write access', async (t) => {
  const { bin, argv } = stubCli(t, { reply: '{"a":1}' });
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] },
    { config: {}, binary: bin, repoDirs: [{ name: 'web-app', path: '/r/web-app' }] });
  const args = argv();
  assert.ok(args.includes('--trust-tools=fs_read'), 'fs_read trusted for repo access');
  assert.equal(args.some((a) => a.includes('fs_write')), false, 'fs_write is never trusted');
  assert.equal(args.includes('--trust-all-tools'), false, 'never trust-all');
  // The prompt names the repo so fs_read knows where to look.
  assert.ok(args.some((a) => a.includes('/r/web-app')), 'repo path is in the prompt');
});

test('a json_schema request takes the same JSON path as json_object', async (t) => {
  const { bin, argv } = stubCli(t, { reply: 'Here:\n{"a":1}\nthanks' });
  const res = await chatCompletion(
    { messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_schema', schema: { type: 'object' } } },
    { config: {}, binary: bin });
  assert.equal(res.choices[0].message.content, '{"a":1}', 'the object is extracted from the prose');
  assert.ok(argv().join('\n').includes('Reply with a single JSON object'), 'the JSON instruction is in the prompt');
});
