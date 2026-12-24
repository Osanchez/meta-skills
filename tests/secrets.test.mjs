import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, rmSync, statSync, mkdirSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeSecrets, loadManagedSecrets, patchSecrets, SecretWriteError, ENV_PATH } from '../lib/secrets.mjs';
import { getConfig, resetConfigCache } from '../lib/config.mjs';
import { summarizeUsage } from '../lib/usage.mjs';

/** METASKILLS_ENV_FILE points .env into the sandbox, so these writes never reach real credentials.
 *  The process.env save/restore still matters: that is genuinely shared across tests in a file. */
function isolateEnv(t) {
  const backup = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8') : null;
  const priorG = process.env.GH_TOKEN;
  const priorA = process.env.ANTHROPIC_API_KEY;
  t.after(() => {
    if (backup === null) rmSync(ENV_PATH, { force: true });
    else writeFileSync(ENV_PATH, backup, { mode: 0o600 });
    if (priorG === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = priorG;
    if (priorA === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = priorA;
    resetConfigCache();
  });
}

test('a saved token takes effect immediately, with no restart', (t) => {
  isolateEnv(t);
  patchSecrets({ GH_TOKEN: 'tok-abcd1234' });

  assert.equal(process.env.GH_TOKEN, 'tok-abcd1234', 'live in this process');
  assert.equal(getConfig().delivery.ghToken, 'tok-abcd1234', 'and the config cache was dropped');
  assert.match(readFileSync(ENV_PATH, 'utf8'), /^GH_TOKEN=tok-abcd1234$/m, 'and persisted for restarts');
});

test('describeSecrets never returns the value — only presence, last4 and length', (t) => {
  isolateEnv(t);
  patchSecrets({ GH_TOKEN: 'supersecretvalue9999' });

  const described = describeSecrets();
  const serialized = JSON.stringify(described);
  assert.equal(described.GH_TOKEN.configured, true);
  assert.equal(described.GH_TOKEN.last4, '9999');
  assert.equal(described.GH_TOKEN.length, 20);
  assert.equal(serialized.includes('supersecretvalue9999'), false, 'the secret must not be serializable to a client');
});

test('writing one secret preserves comments and unmanaged keys in .env', (t) => {
  isolateEnv(t);
  writeFileSync(ENV_PATH, '# a comment\nMETASKILLS_PORT=8095\nGH_TOKEN=old\n', { mode: 0o600 });

  patchSecrets({ GH_TOKEN: 'new-value' });

  const text = readFileSync(ENV_PATH, 'utf8');
  assert.match(text, /^# a comment$/m, 'comment survived');
  assert.match(text, /^METASKILLS_PORT=8095$/m, 'unmanaged key survived');
  assert.match(text, /^GH_TOKEN=new-value$/m, 'managed key replaced in place');
  assert.equal(/GH_TOKEN=old/.test(text), false, 'old value gone');
});

test('clearing a secret removes the line and unsets it live', (t) => {
  isolateEnv(t);
  patchSecrets({ GH_TOKEN: 'ghp_example' });
  assert.equal(process.env.GH_TOKEN, 'ghp_example');

  patchSecrets({ GH_TOKEN: null });

  assert.equal(process.env.GH_TOKEN, undefined);
  assert.equal(/GH_TOKEN=/.test(readFileSync(ENV_PATH, 'utf8')), false);
  assert.equal(describeSecrets().GH_TOKEN.configured, false);
});

test('a newline in a value is rejected — it would inject extra env vars', (t) => {
  isolateEnv(t);
  assert.throws(() => patchSecrets({ GH_TOKEN: 'good\nEVIL=1' }), SecretWriteError);
  assert.throws(() => patchSecrets({ GH_TOKEN: 'trailing ' }), SecretWriteError);
  assert.throws(() => patchSecrets({ NOT_MANAGED: 'x' }), SecretWriteError);
  assert.throws(() => patchSecrets({}), SecretWriteError);
});

test('.env is written 0600', (t) => {
  isolateEnv(t);
  patchSecrets({ GH_TOKEN: 'perm-check' });
  assert.equal(statSync(ENV_PATH).mode & 0o777, 0o600);
});

test('GH_TOKEN and ANTHROPIC_API_KEY are the managed secrets, and neither carries an invented expiry', (t) => {
  isolateEnv(t);
  patchSecrets({ GH_TOKEN: 'ghp_plain' });
  const d = describeSecrets();
  assert.deepEqual(Object.keys(d), ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']);
  assert.equal('expiresAt' in d.GH_TOKEN, false);
  assert.equal(d.ANTHROPIC_API_KEY.label, 'Anthropic API key');
});

test('ANTHROPIC_API_KEY set and clear: writes .env 0600, updates process.env, never described with its value', (t) => {
  isolateEnv(t);
  const fake = 'sk-ant-api03-TESTONLY0000';
  const d = patchSecrets({ ANTHROPIC_API_KEY: fake });
  assert.equal(process.env.ANTHROPIC_API_KEY, fake);
  assert.match(readFileSync(ENV_PATH, 'utf8'), /^ANTHROPIC_API_KEY=sk-ant-api03-TESTONLY0000$/m);
  assert.equal(statSync(ENV_PATH).mode & 0o777, 0o600);
  assert.equal(d.ANTHROPIC_API_KEY.configured, true);
  assert.equal(d.ANTHROPIC_API_KEY.last4, '0000');
  assert.equal(JSON.stringify(d).includes(fake), false);
  assert.equal(JSON.stringify(describeSecrets()).includes(fake), false);

  patchSecrets({ ANTHROPIC_API_KEY: null });
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(/ANTHROPIC_API_KEY=/.test(readFileSync(ENV_PATH, 'utf8')), false);
  assert.equal(describeSecrets().ANTHROPIC_API_KEY.configured, false);
});

test('a Claude Code login token (sk-ant-oat...) is refused and nothing is written', (t) => {
  isolateEnv(t);
  rmSync(ENV_PATH, { force: true });
  delete process.env.ANTHROPIC_API_KEY;
  assert.throws(() => patchSecrets({ ANTHROPIC_API_KEY: 'sk-ant-oat01-TESTONLY0000' }),
    (e) => e instanceof SecretWriteError && /login token/i.test(e.message) && !e.message.includes('TESTONLY'));
  assert.equal(existsSync(ENV_PATH), false, 'no .env written');
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
});

// ---- loading saved keys at server start ----

test('loadManagedSecrets: in a container the file wins, elsewhere it only fills blanks', (t) => {
  isolateEnv(t);
  writeFileSync(ENV_PATH, 'GH_TOKEN=from-file\nGEMINI_API_KEY=also-file\nOPENROUTER_API_KEY=\nOTHER=x\n', { mode: 0o600 });
  const start = { GH_TOKEN: 'from-env', GEMINI_API_KEY: ' ', OPENROUTER_API_KEY: 'kept' };

  const host = { ...start };
  assert.deepEqual(loadManagedSecrets({ env: host }).loaded, ['GEMINI_API_KEY']);
  assert.deepEqual(host, { GH_TOKEN: 'from-env', GEMINI_API_KEY: 'also-file', OPENROUTER_API_KEY: 'kept' });

  const container = { ...start, METASKILLS_IN_CONTAINER: '1' };
  loadManagedSecrets({ env: container });
  assert.equal(container.GH_TOKEN, 'from-file');
  assert.equal('OPENROUTER_API_KEY' in container, false, 'a blank line means the key was cleared');
  assert.equal('OTHER' in container, false, 'only managed keys are read');

  const off = { ...start, METASKILLS_IN_CONTAINER: '0' };
  loadManagedSecrets({ env: off });
  assert.equal(off.GH_TOKEN, 'from-env');
});

test('in a container a cleared key stays cleared after a restart with the original environment', (t) => {
  isolateEnv(t);
  const prior = process.env.METASKILLS_IN_CONTAINER;
  t.after(() => {
    if (prior === undefined) delete process.env.METASKILLS_IN_CONTAINER; else process.env.METASKILLS_IN_CONTAINER = prior;
  });
  process.env.METASKILLS_IN_CONTAINER = '1';
  const restart = () => {
    process.env.GH_TOKEN = 'from-creation';
    resetConfigCache();
    getConfig();
    loadManagedSecrets();
  };

  // With no line for the key, and then with repeated ones.
  for (const [before, after] of [['PORT=1\n', 'PORT=1\n\nGH_TOKEN=\n'], ['GH_TOKEN=one\nPORT=1\nGH_TOKEN=two\n', 'GH_TOKEN=\nPORT=1\n']]) {
    writeFileSync(ENV_PATH, before, { mode: 0o600 });
    restart();
    assert.ok(process.env.GH_TOKEN, 'set until it is cleared');
    assert.equal(patchSecrets({ GH_TOKEN: null }).GH_TOKEN.configured, false);
    assert.equal(readFileSync(ENV_PATH, 'utf8'), after);
    restart();
    assert.equal('GH_TOKEN' in process.env, false);
    assert.equal(describeSecrets().GH_TOKEN.configured, false);
    assert.notEqual(getConfig().delivery.ghToken, 'from-creation', 'the config cache was dropped too');
  }

  patchSecrets({ GH_TOKEN: 'again' });
  restart();
  assert.equal(process.env.GH_TOKEN, 'again', 'a new key replaces the blank line');
});

test('loadManagedSecrets updates process.env and the cached config', (t) => {
  isolateEnv(t);
  delete process.env.GH_TOKEN;
  resetConfigCache();
  getConfig();
  writeFileSync(ENV_PATH, 'GH_TOKEN=tok-loaded\n', { mode: 0o600 });
  loadManagedSecrets();
  assert.equal(process.env.GH_TOKEN, 'tok-loaded');
  assert.equal(getConfig().delivery.ghToken, 'tok-loaded');
});

test('loadManagedSecrets reads the file as Docker does: quotes, comments, export, the last line', (t) => {
  isolateEnv(t);
  writeFileSync(ENV_PATH, [
    '# GH_TOKEN=commented-out', 'GH_TOKEN=first', 'export GH_TOKEN="last"  # note',
    'GEMINI_API_KEY=a=b # note', 'OPENROUTER_API_KEY= # nothing here', '',
  ].join('\r\n'), { mode: 0o600 });
  const env = {};
  loadManagedSecrets({ env });
  assert.deepEqual(env, { GH_TOKEN: 'last', GEMINI_API_KEY: 'a=b' });
});

test('loadManagedSecrets ignores a login token, survives an unreadable file, and reports no value', (t) => {
  isolateEnv(t);
  t.after(() => rmSync(ENV_PATH, { recursive: true, force: true }));
  writeFileSync(ENV_PATH, 'ANTHROPIC_API_KEY=sk-ant-oat01-TESTONLY\nGH_TOKEN=TESTONLY\n', { mode: 0o600 });
  const env = {};
  const r = loadManagedSecrets({ env });
  assert.deepEqual(r, { loaded: ['GH_TOKEN'], ignored: ['ANTHROPIC_API_KEY'], error: null });
  assert.equal(env.ANTHROPIC_API_KEY, undefined);

  rmSync(ENV_PATH);
  assert.deepEqual(loadManagedSecrets({ env: {} }), { loaded: [], ignored: [], error: null }, 'no file is normal');
  mkdirSync(ENV_PATH);
  assert.equal(loadManagedSecrets({ env: {} }).error, 'EISDIR');
  rmSync(ENV_PATH, { recursive: true });
});

test('saving or clearing a key removes repeated lines, so an old value cannot return at a restart', (t) => {
  isolateEnv(t);
  writeFileSync(ENV_PATH, 'GH_TOKEN=one\nPORT=1\nGH_TOKEN=two\n', { mode: 0o600 });
  patchSecrets({ GH_TOKEN: 'new' });
  assert.equal(readFileSync(ENV_PATH, 'utf8'), 'GH_TOKEN=new\nPORT=1\n');
  writeFileSync(ENV_PATH, 'GH_TOKEN=one\nPORT=1\nGH_TOKEN=two\n', { mode: 0o600 });
  patchSecrets({ GH_TOKEN: null });
  assert.equal(readFileSync(ENV_PATH, 'utf8'), 'PORT=1\n');
});

test('every value that is accepted reads back unchanged after a restart; the rest are refused by name only', (t) => {
  isolateEnv(t);
  const refused = [' ', '\t', '\n', '\r', '\u00a0', '"', "'", '`', '\\', '#', '\0', '\x1b', '\x7f'];
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  const accepted = [...ascii.filter((c) => !refused.includes(c)), '\u00e9', '\u{1f511}'];
  assert.equal(accepted.length, 95 - 6 + 2);
  const roundTrip = (value) => {
    patchSecrets({ GH_TOKEN: value });
    const env = {};
    assert.deepEqual(loadManagedSecrets({ env }).ignored, []);
    assert.equal(env.GH_TOKEN, value);
  };
  for (const c of accepted) for (const value of [c, `${c}mid`, `mid${c}dle`, `mid${c}`]) roundTrip(value);
  roundTrip(accepted.join(''));

  const before = readFileSync(ENV_PATH, 'utf8');
  for (const c of refused) {
    for (const value of [`${c}TESTONLY`, `TEST${c}ONLY`, `TESTONLY${c}`]) {
      assert.throws(() => patchSecrets({ GH_TOKEN: value }),
        (e) => e instanceof SecretWriteError && e.message.includes('GH_TOKEN') && !/TEST|ONLY/.test(e.message), JSON.stringify(value));
    }
  }
  assert.equal(readFileSync(ENV_PATH, 'utf8'), before, 'nothing written');
});

test('every cli verb uses the saved keys: a replaced key is replaced and a cleared one is gone', (t) => {
  isolateEnv(t);
  writeFileSync(ENV_PATH, 'GH_TOKEN=TESTONLYnew\nGEMINI_API_KEY=\nOPENROUTER_API_KEY=TESTONLY bad\n', { mode: 0o600 });
  // Reports what the verb's process ends up with, without printing a value.
  const probe = `data:text/javascript,${encodeURIComponent("process.on('exit', () => console.log('probe', "
    + "process.env.GH_TOKEN === 'TESTONLYnew', 'GEMINI_API_KEY' in process.env));")}`;
  const r = spawnSync(process.execPath, ['--import', probe, fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'library:path'], {
    encoding: 'utf8',
    env: { ...process.env, METASKILLS_IN_CONTAINER: '1', GH_TOKEN: 'TESTONLYold', GEMINI_API_KEY: 'TESTONLYcleared' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^probe true false$/m);
  assert.match(r.stderr, /ignored the saved OPENROUTER_API_KEY/);
  assert.equal((r.stdout + r.stderr).includes('TESTONLY'), false, 'names only');
});

// ---- usage meter ----

test('summarizeUsage totals the current month and splits by model', () => {
  const now = '2026-08-19T12:00:00.000Z';
  const dir = mkdtempSync(join(tmpdir(), 'ms-usage-'));
  const path = join(dir, 'usage.jsonl');
  writeFileSync(path, [
    JSON.stringify({ ts: '2026-08-18T10:00:00.000Z', model: 'sonnet', usage: { prompt_tokens: 100, completion_tokens: 50 } }),
    JSON.stringify({ ts: '2026-08-19T10:00:00.000Z', model: 'sonnet', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }),
    JSON.stringify({ ts: '2026-07-01T10:00:00.000Z', model: 'sonnet', usage: { total_tokens: 9999 } }), // last month
    JSON.stringify({ ts: '2026-08-19T11:00:00.000Z', model: 'haiku', usage: { total_tokens: 7 } }),
  ].join('\n') + '\n');

  const u = summarizeUsage({ now, path, config: { authoring: { monthlyTokenBudget: 0 } } });
  assert.equal(u.month, '2026-08');
  assert.equal(u.calls, 3, 'last month is excluded');
  assert.equal(u.inputTokens, 110);
  assert.equal(u.outputTokens, 55);
  assert.equal(u.totalTokens, 172, '150 (derived) + 15 + 7');
  assert.equal(u.percentOfBudget, null, 'no budget means no invented percentage');
  assert.deepEqual(u.byModel.map((m) => m.model), ['sonnet', 'haiku']);
  rmSync(dir, { recursive: true, force: true });
});

test('summarizeUsage fills the meter against a budget and flags going over', () => {
  const now = '2026-08-19T12:00:00.000Z';
  const dir = mkdtempSync(join(tmpdir(), 'ms-usage-'));
  const path = join(dir, 'budget.jsonl');
  writeFileSync(path, JSON.stringify({ ts: '2026-08-19T10:00:00.000Z', model: 'm', usage: { total_tokens: 90 } }) + '\n');

  const under = summarizeUsage({ now, path, config: { authoring: { monthlyTokenBudget: 100 } } });
  assert.equal(under.percentOfBudget, 90);
  assert.equal(under.overBudget, false);

  const over = summarizeUsage({ now, path, config: { authoring: { monthlyTokenBudget: 50 } } });
  assert.equal(over.percentOfBudget, 100, 'clamped at 100 so the bar cannot overflow');
  assert.equal(over.overBudget, true);
  rmSync(dir, { recursive: true, force: true });
});

test('summarizeUsage tolerates a missing log and malformed entries', () => {
  const u = summarizeUsage({ now: '2026-08-19T12:00:00.000Z', path: '/nonexistent/x.jsonl', config: { authoring: {} } });
  assert.equal(u.calls, 0);
  assert.equal(u.totalTokens, 0);
  assert.deepEqual(u.byModel, []);
});

test('summarizeUsage derives cost from configured rates, and reports unknown when unpriced', () => {
  const now = '2026-08-19T12:00:00.000Z';
  const dir = mkdtempSync(join(tmpdir(), 'ms-cost-'));
  const path = join(dir, 'cost.jsonl');
  writeFileSync(path, [
    JSON.stringify({ ts: '2026-08-19T10:00:00.000Z', model: 'priced', usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }),
    JSON.stringify({ ts: '2026-08-19T10:05:00.000Z', model: 'unpriced', usage: { total_tokens: 50 } }),
  ].join('\n') + '\n');

  const config = { authoring: { rates: { priced: { inputPer1M: 3, outputPer1M: 15 } } } };
  const u = summarizeUsage({ now, path, config });

  assert.equal(u.estimatedCostUsd, 18, '1M input at $3 + 1M output at $15');
  assert.equal(u.pricedCalls, 1);
  assert.equal(u.unpricedCalls, 1, 'a model with no rate is counted, not silently priced at 0');
  rmSync(dir, { recursive: true, force: true });
});

test('summarizeUsage reports cost as unknown (null) rather than 0 when nothing is priced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-cost-'));
  const path = join(dir, 'none.jsonl');
  writeFileSync(path, JSON.stringify({ ts: '2026-08-19T10:00:00.000Z', model: 'x', usage: { total_tokens: 100 } }) + '\n');

  const u = summarizeUsage({ now: '2026-08-19T12:00:00.000Z', path, config: { authoring: {} } });

  assert.equal(u.estimatedCostUsd, null, 'unpriced is unknown, not free — 0 would understate spend');
  assert.equal(u.unpricedCalls, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('summarizeUsage surfaces calls that did not finish cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-trunc-'));
  const path = join(dir, 'trunc.jsonl');
  writeFileSync(path, [
    JSON.stringify({ ts: '2026-08-19T10:00:00.000Z', model: 'm', usage: { total_tokens: 10 }, finishReason: 'stop' }),
    JSON.stringify({ ts: '2026-08-19T10:01:00.000Z', model: 'm', usage: { total_tokens: 10 }, finishReason: 'length', requestId: 'req-1' }),
  ].join('\n') + '\n');

  const u = summarizeUsage({ now: '2026-08-19T12:00:00.000Z', path, config: { authoring: {} } });

  assert.equal(u.truncatedCalls.length, 1, 'only the non-stop one');
  assert.equal(u.truncatedCalls[0].finishReason, 'length');
  assert.equal(u.truncatedCalls[0].requestId, 'req-1');
  rmSync(dir, { recursive: true, force: true });
});

test('summarizeUsage keeps the resolved upstream model per alias', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-resolved-'));
  const path = join(dir, 'r.jsonl');
  const arn = 'arn:aws:bedrock:us-east-1:0:application-inference-profile/abc';
  writeFileSync(path, JSON.stringify({
    ts: '2026-08-19T10:00:00.000Z', model: 'alias', resolvedModel: arn, usage: { total_tokens: 5 },
  }) + '\n');

  const u = summarizeUsage({ now: '2026-08-19T12:00:00.000Z', path, config: { authoring: {} } });

  assert.equal(u.byModel[0].model, 'alias');
  assert.equal(u.byModel[0].resolvedModel, arn, 'the gateway resolves an alias to a Bedrock profile ARN');
  rmSync(dir, { recursive: true, force: true });
});

test('GEMINI_API_KEY and OPENROUTER_API_KEY are managed: write-only, 0600, warn on a odd shape, never refuse', (t) => {
  isolateEnv(t);
  const priorG = process.env.GEMINI_API_KEY; const priorO = process.env.OPENROUTER_API_KEY;
  t.after(() => {
    if (priorG === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = priorG;
    if (priorO === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = priorO;
  });
  const d0 = describeSecrets();
  assert.equal(d0.GEMINI_API_KEY.label, 'Gemini API key');
  assert.equal(d0.OPENROUTER_API_KEY.label, 'OpenRouter API key');
  assert.match(d0.GEMINI_API_KEY.help, /AI Studio/);

  const good = 'AIzaGOODSECRET1234'; const goodO = 'sk-or-v1-GOODSECRET5678';
  let r = patchSecrets({ GEMINI_API_KEY: good, OPENROUTER_API_KEY: goodO });
  assert.equal(r.GEMINI_API_KEY.configured, true);
  assert.equal(r.GEMINI_API_KEY.last4, '1234');
  assert.equal(r.GEMINI_API_KEY.warning, null);
  assert.equal(r.OPENROUTER_API_KEY.warning, null);
  assert.equal(process.env.GEMINI_API_KEY, good);
  assert.equal((statSync(ENV_PATH).mode & 0o777), 0o600);
  const file = readFileSync(ENV_PATH, 'utf8');
  assert.match(file, /^GEMINI_API_KEY=AIzaGOODSECRET1234$/m);
  const wire = JSON.stringify(r) + JSON.stringify(describeSecrets());
  assert.equal(wire.includes('GOODSECRET'), false, 'no value in any response');

  // a mismatched prefix is saved, with a warning that does not echo the value
  r = patchSecrets({ GEMINI_API_KEY: 'wrongshapeSECRETX', OPENROUTER_API_KEY: 'sk-ant-api03-notopenrouter' });
  assert.match(r.GEMINI_API_KEY.warning, /AIza/);
  assert.match(r.OPENROUTER_API_KEY.warning, /sk-or-/);
  assert.equal(process.env.GEMINI_API_KEY, 'wrongshapeSECRETX');
  assert.equal(JSON.stringify(r).includes('SECRETX'), false);
  assert.equal(JSON.stringify(r).includes('notopenrouter'), false);

  // the Anthropic oat refusal is unchanged; clearing works
  assert.throws(() => patchSecrets({ ANTHROPIC_API_KEY: 'sk-ant-oat01-x' }), SecretWriteError);
  r = patchSecrets({ GEMINI_API_KEY: null, OPENROUTER_API_KEY: null });
  assert.equal(r.GEMINI_API_KEY.configured, false);
  assert.equal(r.GEMINI_API_KEY.warning, null);
  assert.equal(process.env.GEMINI_API_KEY, undefined);
});
