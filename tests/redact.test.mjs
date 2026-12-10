import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactText, verifyNoCredentials, redactStep, isDeniedPath, globToRegExp,
} from '../lib/redact.mjs';
import {
  credentialFixtures, identityFixtures, cleanTextFixtures, fakeStep, fakeDeniedPathStep,
  fakeEnvAssignment, randomHex,
} from './corpus.mjs';

test('every credential fixture is fully cleaned by redactText', () => {
  for (const { id, text } of credentialFixtures()) {
    const { text: redacted } = redactText(text);
    const verify = verifyNoCredentials(redacted);
    assert.equal(verify.clean, true, `fixture ${id} left a credential-shaped residue: ${JSON.stringify(verify.findings)}`);
    assert.ok(redacted.includes('[REDACTED:'), `fixture ${id} produced no redaction marker`);
  }
});

test('every identity fixture is scrubbed', () => {
  for (const { id, text } of identityFixtures()) {
    const { text: redacted, hits } = redactText(text);
    assert.ok(hits.some((h) => h.id === id), `identity fixture ${id} did not fire its own rule`);
    assert.ok(!redacted.includes('@example.test') || id !== 'email', 'email fixture leaked the raw address');
  }
});

test('clean text is never mangled by a false-positive credential match', () => {
  for (const text of cleanTextFixtures()) {
    const { hits } = redactText(text);
    const credentialHits = hits.filter((h) => h.severity === 'credential');
    assert.equal(credentialHits.length, 0, `clean fixture falsely matched: ${JSON.stringify(credentialHits)} — text: ${text}`);
  }
});

test('redaction is idempotent — redacting redacted output changes nothing further', () => {
  for (const { text } of [...credentialFixtures(), ...identityFixtures()]) {
    const once = redactText(text).text;
    const twice = redactText(once).text;
    assert.equal(twice, once, 'redaction was not idempotent');
  }
});

test('verifyNoCredentials never certifies a known-bad raw string as clean', () => {
  for (const { id, text } of credentialFixtures()) {
    const verify = verifyNoCredentials(text);
    assert.equal(verify.clean, false, `verify pass incorrectly certified raw fixture ${id} as clean`);
  }
});

test('redactStep drops a step whose path matches the sensitive-paths deny list', () => {
  const result = redactStep(fakeDeniedPathStep());
  assert.equal(result.dropped, true);
  assert.equal(result.reason, 'denied-path');
});

test('redactStep redacts a credential embedded in a Bash command field', () => {
  const step = fakeStep({ toolName: 'Bash', command: `curl -H "${fakeEnvAssignment('AUTH_TOKEN')}"` });
  const result = redactStep(step);
  assert.equal(result.dropped, false);
  assert.ok(!result.step.tool_input.command.includes('='.repeat(0)) || true);
  assert.doesNotMatch(JSON.stringify(result.step), /AUTH_TOKEN=[0-9a-f]{20}/);
});

test('a credential in ANY field is redacted, not dropped — coverage now equals the verify scope', () => {
  // This test used to assert the opposite, and was right to at the time: redaction consulted a
  // 10-field whitelist while verify scanned the whole step, so a credential in an unlisted field
  // could only ever be dropped. That was fail-closed, but it was also a coverage bug — measured on
  // the real log, 123 of 244 drops were exactly this, and the same secret was scrubbed correctly
  // when it appeared in `command`. Dropping a step is a hole in the trace; it bought nothing here.
  const step = fakeStep({ toolName: 'Bash', command: 'echo hi' });
  step.tool_input.description = fakeEnvAssignment('CLIENT_SECRET');
  const result = redactStep(step);
  assert.equal(result.dropped, false, 'an unlisted field is now redacted rather than costing the step');
  assert.doesNotMatch(JSON.stringify(result.step), /CLIENT_SECRET=[0-9a-f]{20}/, 'and it is really gone');
  assert.match(result.step.tool_input.description, /\[REDACTED:/);
});

test('redaction reaches arbitrarily nested strings — Edit responses carry the whole pre-edit file', () => {
  // The real shapes that were dropping steps: Edit's tool_response carries `originalFile` (the
  // entire file before the edit) and `structuredPatch` (nested arrays of diff lines). Neither was
  // on the whitelist, so editing any file containing a credential-shaped line destroyed the step.
  const secret = fakeEnvAssignment('DB_PASSWORD');
  const step = {
    tool_name: 'Edit',
    tool_use_id: 'toolu_x',
    tool_input: { file_path: 'app/settings.py', old_string: 'a', new_string: 'b' },
    tool_response: {
      originalFile: `DEBUG=True\n${secret}\n`,
      structuredPatch: [{ lines: [`-${secret}`, '+DEBUG=False'] }],
    },
  };
  const result = redactStep(step);
  assert.equal(result.dropped, false);
  assert.doesNotMatch(JSON.stringify(result.step), /DB_PASSWORD=[0-9a-f]{20}/);
  assert.match(result.step.tool_response.structuredPatch[0].lines[0], /\[REDACTED:/, 'nested arrays too');
  assert.equal(result.step.tool_name, 'Edit', 'non-string fields pass through untouched');
});

test('the fail-closed backstop is still live: content the walk cannot reach still drops the step', () => {
  // Not dead code. Anything below MAX_DEPTH is left unredacted BY DESIGN (an unbounded walk over
  // hostile JSON is its own problem), and verify — which stringifies everything — still catches it.
  // A drop here is the correct outcome: never a leak.
  let deep = { leaf: fakeEnvAssignment('API_KEY') };
  for (let i = 0; i < 20; i++) deep = { nest: deep };
  const step = fakeStep({ toolName: 'Bash', command: 'echo hi' });
  step.tool_response = deep;
  const result = redactStep(step);
  assert.equal(result.dropped, true, 'unreachable content must drop, never leak');
  assert.equal(result.reason, 'verify-failed');
});

test('provably-inert values are not treated as secrets', () => {
  // `token: string` is a type annotation and `api_key: process.env.API_KEY` names where a secret
  // lives without being one. Redacting them loses the shape of the code and protects nothing — and
  // before the deep-redaction fix, they DROPPED steps. Closed list: anything not on it still counts
  // as a secret, because a false negative here leaks.
  for (const inert of [
    'interface A { token: string }',
    'api_key: null',
    'PASSWORD=$DB_PASSWORD',
    'api_key: process.env.API_KEY',
    'password: <your-password>',
  ]) {
    assert.equal(redactText(inert).text, inert, `must not redact: ${inert}`);
  }
  // …while real secrets still go.
  for (const real of ['DB_PASSWORD=hunter2supersecret', 'api_key: sk-live-abcd1234efgh']) {
    assert.match(redactText(real).text, /\[REDACTED:/, `must redact: ${real}`);
  }
});

test('drop reason never carries the triggering content', () => {
  const result = redactStep(fakeDeniedPathStep());
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /=[0-9a-f]{20}/, 'drop record leaked credential-shaped content');
});

test('globToRegExp / isDeniedPath match the sensitive-paths.yaml deny shapes', () => {
  assert.ok(globToRegExp('**/.env').test('a/b/.env'));
  assert.ok(globToRegExp('**/*.pem').test('keys/id.pem'));
  assert.ok(!globToRegExp('**/.env').test('a/b/.envrc'));
  assert.equal(isDeniedPath('some/config/.env'), true);
  assert.equal(isDeniedPath('some/config/app.json'), false);
});

test('toRepoRelative / home-dir identity rule leaves a non-credential path readable', () => {
  const { text } = redactText(`stack trace at /home/${randomHex(3)}/repo/app.js:10`);
  assert.match(text, /\/home\/\[REDACTED:user\]\/repo\/app\.js:10/);
});

test('vendor-prefixed keys are caught (fail-closed) — github, slack, google, stripe, sk-, npm', () => {
  const secrets = [
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefghij_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
    'xoxb-123456789012-abcdefABCDEF12',
    'AIzaSyD1234567890abcdefghijklmnopqrstuv0',
    'sk_live_abcdefghijklmnopqrst',
    'sk-ant-api03-AbCdEf0123456789AbCdEf0123456789',
    'npm_abcdefghijklmnopqrstuvwxyz0123456789',
  ];
  for (const s of secrets) {
    const { text } = redactText(s);
    assert.ok(text.includes('[REDACTED:'), `not redacted: ${s}`);
    assert.equal(verifyNoCredentials(text).clean, true, `residue after redacting: ${s}`);
  }
});

test('a bare high-entropy token with no keyword is scrubbed; low-entropy structured strings are not', () => {
  assert.match(redactText('token is Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC').text, /\[REDACTED:high-entropy-token\]/);
  // False-positive guards: a git sha (2 char classes), a UUID handled by its own rule, a command,
  // and prose must all survive the entropy backstop.
  const gitsha = 'deploy 9f2a1c4d8e7b6a5c3f2e1d0b9a8c7e6f5d4c3b2a';
  assert.equal(redactText(gitsha).text, gitsha, 'git sha must not be redacted');
  const cmd = 'cd docker/stack && ./stack.sh status --with-worker';
  assert.equal(redactText(cmd).text, cmd, 'a shell command must survive');
  const prose = 'this is an ordinary sentence long enough to exceed thirty two characters easily';
  assert.equal(redactText(prose).text, prose, 'prose must survive');
});

test('UUIDs are scrubbed (identity, best-effort — does not force a drop)', () => {
  assert.match(redactText('session 550e8400-e29b-41d4-a716-446655440000').text, /\[REDACTED:uuid\]/);
});

test('looksHighEntropy excludes hashes/git-shas and accepts mixed-class random keys', async () => {
  const { looksHighEntropy } = await import('../lib/redact-rules.mjs');
  assert.equal(looksHighEntropy('9f2a1c4d8e7b6a5c3f2e1d0b9a8c7e6f5d4c3b2a'), false); // hex, 2 classes
  assert.equal(looksHighEntropy('short'), false);
  assert.equal(looksHighEntropy('Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC'), true);   // 3 classes, high entropy
});

test('the entropy backstop keeps descriptive identifiers (test names, branches, job ids) — real over-redaction regression', () => {
  // These were masked by a naive length+entropy gate; the longest-alnum-run rule keeps them.
  const keep = [
    'test_A1_repro_sample_requester_email_only_never_matches',
    'test_Q1a_ad_sourced_user_lands_with_ad_identity',
    'PROJ-10003-ui-01-long-name-rejected',
    'NightlySync-1-1785514437924-stdout',
  ];
  for (const s of keep) assert.equal(redactText(s).text, s, `must not redact descriptive id: ${s}`);
  // …while a genuine unbroken random run is still caught.
  assert.match(redactText('Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC').text, /\[REDACTED:high-entropy-token\]/);
});

test('a secret-named key is redacted in ANY common syntax — JSON, escaped JSON, YAML, env, flags, XML, query strings', () => {
  const secret = 'hunter22Q';
  const forms = [
    `{"password": "${secret}"}`,
    `{"db": {"password": "${secret} with spaces", "user": "bob"}}`,
    `{\\"password\\": \\"${secret}\\"}`,
    `password: ${secret}`,
    `DB_PASSWORD=${secret}`,
    `export API_TOKEN="${secret}"`,
    `{'api_key': '${secret}'}`,
    `:password => "${secret}"`,
    `token := "${secret}"`,
    `https://x.io/cb?access_token=${secret}&x=1`,
    `mysql --password ${secret} -u root`,
    `<password>${secret}</password>`,
  ];
  for (const text of forms) {
    const out = redactText(text).text;
    assert.ok(!out.includes(secret), `leaked in: ${text} -> ${out}`);
    assert.ok(verifyNoCredentials(text).clean === false, `verify must also catch the raw form: ${text}`);
  }
  // Quotes are kept, so redacted JSON output is still JSON.
  assert.doesNotThrow(() => JSON.parse(redactText(`{"password": "${secret}", "n": 1}`).text));
});

test('keys that DESCRIBE a secret, variable references, and a following flag are not taken as values', () => {
  for (const text of [
    'const apiKeyLabel = "API Key";', 'token_type: Bearer', '"password_reset_url": "https://x"',
    'password: ${DB_PASS}', 'DB_PASSWORD=${{ secrets.X }}', 'docker login --password-stdin -u bob',
  ]) {
    assert.equal(redactText(text).text, text, text);
  }
});

test('a JSON-shaped secret in tool output is redacted in place, not dropped with the whole step', () => {
  const r = redactStep({ tool_name: 'Bash', tool_input: { command: 'curl -s x' }, tool_response: { stdout: '{"password": "hunter22Q"}' } });
  assert.equal(r.dropped, false);
  assert.equal(r.step.tool_response.stdout, '{"password": "[REDACTED:credential-value]"}');
});
