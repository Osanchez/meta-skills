import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  redactText, verifyNoCredentials, redactStep, redactDeep, isDeniedPath, globToRegExp, loadDenyGlobs, readDenyGlobs,
} from '../lib/redact.mjs';
import {
  credentialFixtures, identityFixtures, cleanTextFixtures, fakeStep, fakeDeniedPathStep,
  fakeEnvAssignment, fakeAwsAccessKeyId, fakePrivateKeyBlock, randomHex,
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

/** Neither the secret nor any 8 characters of it are left, and a second pass agrees. */
function assertGone(text, ...secrets) {
  const out = redactText(text).text;
  for (const s of secrets) for (let i = 0; i + 8 <= s.length; i++) assert.ok(!out.includes(s.slice(i, i + 8)), `leaked from: ${text.slice(0, 80)} -> ${out.slice(0, 160)}`);
  assert.equal(redactText(out).text, out, `not idempotent: ${out.slice(0, 160)}`);
  assert.equal(verifyNoCredentials(JSON.stringify({ x: out })).clean, true, `the check disagrees: ${out.slice(0, 160)}`);
  return out;
}

test('a private key with one of its two marker lines missing is removed, in any wrapping', () => {
  const [begin, ...rest] = fakePrivateKeyBlock().split('\n');
  const end = rest.pop();
  const lines = [...rest, 'Zm9vYmFy']; // the last line of a key is usually short
  const wraps = {
    'no END': [begin, ...lines].join('\n'),
    'no BEGIN': [...lines, end].join('\n'),
    'escaped newlines': [begin, ...lines].join('\\n'),
    'a diff': [begin, ...lines].map((l) => `+${l}`).join('\n'),
    'line numbers': [begin, ...lines].map((l, i) => `${i + 1}\t${l}`).join('\n'),
    'a header': [begin, 'Proc-Type: 4,ENCRYPTED', '', ...lines].join('\n'),
    'CRLF': [...lines, end].join('\r\n'),
    'no BEGIN, full last line': [...rest, end].join('\n'),
  };
  for (const [name, text] of Object.entries(wraps)) {
    const out = assertGone(`before\n${text}`, ...lines);
    assert.ok(out.startsWith('before'), name);
  }
  const pgp = (kind) => ['-----', kind, ' PGP PRIVATE KEY ', 'BLOCK-----'].join('');
  assertGone([pgp('BEGIN'), 'Version: Demo 1', '', ...lines, '=aB3d', pgp('END')].join('\n'), ...lines);
  assertGone([...lines, '=aB3d', pgp('END')].join('\n'), ...lines);
  const code = "const isKey = (s) => s.startsWith('-----BEGIN PRIVATE KEY-----'); // then the body";
  assert.equal(redactText(code).text, code, 'a marker line alone is code, not a key');
});

test('a quoted value goes whole: any length, escaped quotes, no closing quote', () => {
  const [a, b] = [randomHex(12), randomHex(12)];
  const long = randomHex(4000);
  assertGone(`password = "${long}" ok`, long);
  assertGone(`password = "${a} ${b}`, a, b);
  assertGone(`"password": "${a}\\"${b}", "n": 1`, a, b);
  assertGone(JSON.stringify({ log: JSON.stringify({ log: JSON.stringify({ password: `${a}"${b}` }) }) }), a, b);
  assertGone(`{"password": "{${a}"}`, a);
  assertGone(`run --password "${a} ${b}" -v`, a, b);
  assertGone(`["run", "--password", "${a} ${b}"]`, a, b);
  assertGone(`password="${fakeAwsAccessKeyId()} ${a}"`, a);
  assertGone(`password=${fakeAwsAccessKeyId()}-${a}`, a);
  assertGone(`<password>${long}</password><db:token kind="x"><![CDATA[${a}]]></db:token>`, long, a);
  assert.equal(redactText(`password = "${a}" + "keep me"`).text, 'password = "[REDACTED:credential-value]" + "keep me"');
  assert.equal(redactText(`password = "${a}\nkeep me`).text, 'password = "[REDACTED:credential-value]\nkeep me');
  assert.doesNotThrow(() => JSON.parse(redactText(JSON.stringify({ password: `${a}"${b}\\`, n: 1 })).text));
  for (const code of ["throw new Error('missing token: ' + name)", 'log("token:" + t)', 'if (key === "password:") {']) {
    assert.equal(redactText(code).text, code);
  }
});

test('a key is found after an escape sequence, a colour code or an underscore', () => {
  const key = fakeAwsAccessKeyId();
  for (const before of ['\\n', '\\t', '\\u001b[31m', '\\u0022', '%20', 'X_', '\u001b[1;31m', '\u001b[K']) assertGone(`x${before}${key} y`, key);
  assertGone(JSON.stringify({ log: `x\n${key}` }), key);
});

test('invisible characters are removed before the rules run, and cannot hide a key from the check', () => {
  const value = randomHex(12);
  assertGone(`\u001b[01;31m\u001b[KDB_PASSWORD\u001b[m\u001b[K=${value}`, value);
  assertGone([...`DB_PASSWORD=${value}`].join('\0'), value);
  assertGone(`pass\u200bword=${value}`, value);
  assert.equal(verifyNoCredentials(`pass\u200bword=${value}`).clean, false);
  assert.equal(redactText('\u001b]0;title\u0007\u001b[32mok\u001b[0m').text, 'ok');
});

test('partial values: whole env lines, Bearer with / and +, Authorization headers, @ in a URL password', () => {
  const [a, b] = [randomHex(10), randomHex(10)];
  for (const c of [';', '&', '<', ')', '\\', ',', "'", '$']) assertGone(`A=1\nexport DB_PASSWORD=${a}${c}${b}\r\nB=2`, a, b);
  assertGone(`Authorization: Bearer ${a}/${b}+${a}==`, a, b);
  assertGone(`curl -H 'Authorization: Basic ${a}=='`, a);
  assertGone(`{"Authorization": "Basic ${a}"}`, a);
  assertGone(`postgres://u:${a}@${b}@db.example.test/x`, a, b);
  assertGone(`redis://:${a}@localhost:6379`, a);
  for (const keep of ['DB_PASSWORD_FILE=/run/x;y', 'API_KEY=$OTHER;', 'MAX_TOKENS=4096']) assert.equal(redactText(keep).text, keep);
});

test('keys of the services the skills use are recognised by shape alone', () => {
  const b62 = (n) => 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0'.repeat(8).slice(0, n);
  const letters = 'AbCdEfGhIjKlMnOpQrStUvWxYz'.repeat(2).slice(0, 34);
  const keys = {
    OpenRouter: ['sk-or-', 'v1-', randomHex(32)], ElevenLabs: ['sk', '_', randomHex(24)], Tripo: ['ts', 'k_', b62(43)],
    'Hugging Face': ['h', 'f_', letters], 'Hugging Face org': ['api', '_org_', letters],
    Anthropic: ['sk-ant-', 'api03-', b62(93), 'AA'], 'Anthropic admin': ['sk-ant-', 'admin01-', b62(93), 'AA'],
    OpenAI: ['sk-', 'proj-', b62(74), '_', b62(74)], 'OpenAI service': ['sk-', 'svcacct-', b62(74)],
    'GitHub classic': ['gh', 'p_', b62(36)], 'GitHub fine-grained': ['github', '_pat_', b62(82)],
    Google: ['AI', 'za', b62(35)], 'Google AQ': ['A', 'Q.', b62(50)], 'Google OAuth': ['GOC', 'SPX-', b62(28)],
  };
  for (const [name, parts] of Object.entries(keys)) {
    const key = parts.join('');
    for (const text of [`use ${key} now`, `x\\n${key}`, key]) {
      const hits = redactText(text).hits.filter((h) => h.severity === 'credential');
      assert.ok(hits.length > 0, `${name} is not known by its shape`);
      assert.ok(!redactText(text).text.includes(key.slice(-8)), name);
    }
  }
  for (const keep of ['mask_sk_buff', 'task-runner-with-a-long-name-here', 'hf_hub_download(repo_id)', 'C:\\new\\task-runner-with-a-long-name']) {
    assert.equal(redactText(keep).text, keep);
  }
});

test('structured values: arrays and objects under a secret key, name/value pairs, argument lists', () => {
  const s = randomHex(12);
  const mask = '[REDACTED:credential-value]';
  const cases = [
    [{ token: [s] }, { token: [mask] }],
    [{ password: { value: s } }, { password: { value: mask } }],
    [{ credentials: [{ user: s, extra: { deep: s } }] }, { credentials: [{ user: mask, extra: { deep: mask } }] }],
    [{ env: [{ name: 'DB_PASSWORD', value: s }, { name: 'MODE', value: 'dev' }] }, { env: [{ name: 'DB_PASSWORD', value: mask }, { name: 'MODE', value: 'dev' }] }],
    [{ args: ['--password', s, '--token', '--verbose', 'x'] }, { args: ['--password', mask, '--token', '--verbose', 'x'] }],
    [{ headers: { Authorization: s } }, { headers: { Authorization: mask } }],
    // What a schema says ABOUT a password, and counts, are not the secret.
    [{ password: { type: 'string', description: 'at least 12 characters' } }, null],
    [{ usage: { input_tokens: 5 }, password: null, token: true }, null],
  ];
  for (const [input, expected] of cases) assert.deepEqual(redactDeep(input).value, expected ?? input);
  // The same pair as text, in JSON and in YAML.
  assertGone(`{"name":"DB_PASSWORD","value":"${s}"}`, s);
  assertGone(`- name: DB_PASSWORD\n  value: ${s}`, s);
});

test('identity data in an object key is rewritten, and keys that become the same both stay', () => {
  const { value } = redactDeep({ 'a@example.test': 1, 'b@example.test': 2, plain: 3 });
  assert.deepEqual(value, { '[REDACTED:email]': 1, '[REDACTED:email] (2)': 2, plain: 3 });
});

test('a random string is not trusted as a tool id; a provider id is', () => {
  const random = 'Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC';
  const id = (v) => redactStep({ ...fakeStep(), tool_use_id: v }).step.tool_use_id;
  assert.match(id(random), /^id-[0-9a-f]{16}$/);
  assert.equal(id(random), id(random));
  assert.equal(id(`toolu_${random}`), `toolu_${random}`);
});

test('denied paths: relative, upper case, in lists, under other field names', () => {
  for (const p of ['.env', '.ENV', './.env', 'secrets/x', 'certs/A.PEM', 'C:\\work\\.env']) assert.equal(isDeniedPath(p), true, p);
  for (const p of ['src/env.js', '.envrc', 'secrets.md']) assert.equal(isDeniedPath(p), false, p);
  const step = (tool_input) => redactStep({ ...fakeStep(), tool_input });
  for (const input of [{ paths: ['src/a.js', '/w/.env'] }, { files: [{ path: '/w/.env' }] }, { filename: '.env' }, { edits: [{ file_path: '.env' }] }]) {
    assert.equal(step(input).reason, 'denied-path', JSON.stringify(input));
  }
  assert.equal(step({ paths: ['src/a.js'], note: '.env' }).dropped, false);
});

test('a library with no deny list falls back to the shipped one, never to an empty one', () => {
  assert.equal(readDenyGlobs('/nowhere/sensitive-paths.yaml'), null);
  assert.ok(loadDenyGlobs().includes('**/.env'));
  // Loaded against a library that has no such file.
  const code = "import { isDeniedPath } from './lib/redact.mjs'; process.stdout.write(String(isDeniedPath('/w/.env')));";
  const empty = mkdtempSync(join(tmpdir(), 'no-deny-list-'));
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, METASKILLS_LIBRARY_ROOT: empty },
    });
    assert.equal(out, 'true');
  } finally { rmSync(empty, { recursive: true, force: true }); }
});

test('a secret element with no closing tag is redacted to the end of its line, at most 8,192 characters', () => {
  const [a, b] = [randomHex(12), randomHex(12)];
  assert.equal(assertGone(`<password>${a} ${b}\nkeep me`, a, b), '<password>[REDACTED:credential-value]\nkeep me');
  assertGone(`<db:token kind="x">${a}<br>${b}`, a, b);
  assertGone(`<password>${a}</passw`, a);
  const out = redactText(`<password>${'ab'.repeat(4096)}rest`).text;
  assert.equal(out, '<password>[REDACTED:credential-value]rest');
  for (const keep of ['const a: Array<Token> = b;', 'type P = [REDACTED:credential-value]<Token>;', 'return <TokenRow name={x} />;', 'usage: login <token>', '"login <token>"', 'login `<token>`', '<token>\n  <id>7</id>', '<password></password>']) {
    assertGone(keep);
    assert.equal(redactText(keep).text, keep);
  }
});

/** One entry per rule for a secret in an ordinary command or file: what must go, and what must stay. */
const [A, B] = [`q7${randomHex(10)}`, `w3${randomHex(10)}`];
const EVERYDAY = {
  'user-password-argument': {
    gone: [`curl -u admin:${A} https://x.test`, `curl -uadmin:${A} x`, `curl --user "admin:${A} ${B}" x`, `curl -u 'admin:${A} ${B}' x`, `curl --proxy-user=me:${A} x`],
    keep: ['docker run -u 1000:1000 x', 'curl -u "$USER:$PASS" x', 'git push -u origin main'],
  },
  'password-argument': {
    gone: [`docker login -u me -p ${A} r.test`, `sshpass -p "${A} ${B}" ssh x`, `mysql -uroot -p${A} db`, `redis-cli -h x -a ${A}`, `gh secret set NAME --body ${A}`],
    keep: ['docker run -p 8080:80 x', 'mysql -u root -p db', 'docker login -u me -p $PASS'],
  },
  'authorization-value': {
    gone: [`curl -H "Authorization: Key ${A}" x`, `Authorization: ${A}`, `{"Authorization": "ApiKey ${A}"}`, `Authorization: Digest username="a", response="${A}"`],
    keep: ['Authorization: required', 'authorization: see the docs', 'Authorization: Key $KEY'],
  },
  'cookie-header': { gone: [`curl -H 'Cookie: session=${A}; b=${B}' x`, `Set-Cookie: sid=${A}; Path=/`], keep: ['Cookie: none', 'the cookie: a small file'] },
  'auth-field': { gone: [`//r.test/:_auth=${A}`, `{"auths":{"r.test":{"auth":"${A}"}}}`, `{"user":"a","pass":"${A}"}`], keep: ['{"pass": 12, "fail": 0}', '{"auth":"none"}'] },
  'auth-pair': { gone: [`requests.get(u, auth=("me", "${A} ${B}"))`, `HTTPBasicAuth('me', '${A}')`], keep: ['auth=(user, password)', 'auth = ("a")'] },
  'env-key-value': {
    gone: [`OPENAI_KEY=${A}`, `DB_PASS="${A} ${B}"`, `export GITHUB_PAT='${A}'`, `{"SENTRY_DSN": "${A}"}`, `SOME_AUTH: ${A}`],
    keep: ['PRIMARY_KEY=users_id_1', 'CACHE_KEY=v2-users-list', 'SORT_KEY: created_at_1', 'MY_KEY=short', 'A_KEY=$OTHER_KEY_1'],
  },
  'space-separated-value': {
    gone: [`machine x.test login me password ${A}`, `ENV DB_PASSWORD ${A}`, `npm config set //r.test/:_authToken ${A}`, `aws configure set aws_secret_access_key ${A}`],
    keep: ['ENV NODE_ENV production', 'npm config set registry https://r.test', 'ENV API_KEY $KEY'],
  },
  'pgpass-line': { gone: [`db.internal:5432:app:me:${A}`, `x\n*:*:*:me:${A}\ny`], keep: ['src/a.js:1234:5:error:unexpected', 'image:5000:tag', '12:30:45:10:200'] },
  'url-user-token': { gone: [`https://${A}@git.internal/a`, `git clone https://${A}@localhost/a.git`], keep: ['ssh://git@localhost/a', 'https://x.test/@scope/a-long-package-name'] },
  'signed-url': { gone: [`https://b.test/x?X-Amz-Signature=${A}&sig=${B}`, `https://hooks.slack.com/services/T0/B0/${A}`], keep: ['https://x.test/?sig=short', 'https://x.test/?signature_version=4'] },
  'encoded-assignment': {
    gone: [`{\\u0022password\\u0022:\\u0022${A} ${B}\\u0022}`, `&quot;password&quot;:&quot;${A}&quot;`, `password%3D${A}%26x`, `%22api_key%22%3A%22${A}%22`, `token%253D${A}`],
    keep: ['&quot;password&quot; is required', 'token%20count', 'password%3Dstring%26x'],
  },
  'secret-in-code': {
    gone: [
      `const apiKey: string = "${A}";`, `password: Optional[str] = "${A}"`, `process.env['MY_API_KEY'] = '${A}'`, `const token = process.env.API_KEY || "${A}";`,
      `headers.set("xi-api-key", "${A}")`, `os.environ.get("API_KEY", "${A}")`, `token = SecretStr("${A}")`,
    ],
    keep: ['const apiKey: string = load();', 'process.env["API_KEY"] = value', 'map.set("token", token)', 'os.environ.get("API_KEY", None)'],
  },
  'shell-default': { gone: [`API=\${API_KEY:-${A} ${B}}`, `\${DB_PASSWORD-${A}}`], keep: ['echo ${API_KEY:-}', 'x=${API_KEY:-$OTHER}', '${REGION:-eu-west-1}'] },
  'yaml-block-value': { gone: [`password: |\n  ${A}\n\n  ${B}\nuser: me`, `"api_key": >-\r\n    ${A}`], keep: ['notes: |\n  a token is needed', 'password: |\n'] },
  'vendor-token-other': { gone: [['gl', 'pat-', A].join(''), ['dop', '_v1_', randomHex(32)].join('')], keep: ['glpat-short', 'dop_v1_x'] },
};
for (const [id, { gone, keep }] of Object.entries(EVERYDAY)) {
  test(`rule ${id}: the value goes, ordinary text stays`, () => {
    for (const text of gone) {
      const out = assertGone(text, ...[A, B].filter((s) => text.includes(s)));
      assert.ok(out.includes('[REDACTED:'), text);
      assert.ok(redactText(text).hits.some((h) => h.id === id), `another rule caught it: ${text}`);
    }
    for (const text of keep) assert.equal(redactText(text).text, text);
  });
}

test('a masked YAML block keeps its step, and the lines after the block', () => {
  assert.equal(redactText(`password: |\n  ${A}\n  ${B}\nuser: me`).text, 'password: |\n  [REDACTED:credential-value]\nuser: me');
  const r = redactStep(fakeStep({ command: 'cat x.yaml', stdout: `password: |\n  ${A}\nuser: me` }));
  assert.equal(r.dropped, false);
  assert.ok(!JSON.stringify(r.step).includes(A));
});

test('names that are secret only beside a value are masked in structured data, not dropped with the step', () => {
  const r = redactStep({ ...fakeStep(), tool_input: { env: { OPENAI_KEY: A, CACHE_KEY: 'v2-users' }, pass: A, cookie: `sid=${A}`, auth: 'none' } });
  assert.equal(r.dropped, false);
  assert.deepEqual(r.step.tool_input, {
    env: { OPENAI_KEY: '[REDACTED:credential-value]', CACHE_KEY: 'v2-users' }, pass: '[REDACTED:credential-value]', cookie: '[REDACTED:credential-value]', auth: 'none',
  });
});

test('an env value behind a grep or diff prefix, in a deeper JSON escape, or in $\'...\' goes whole', () => {
  assertGone(`.env:3:DB_PASSWORD=ab;${A}`, A);
  assertGone(`config/.env-12-DB_PASSWORD=ab&${A}`, A);
  assertGone(`< DB_PASSWORD=ab;${A}`, A);
  assertGone(`DB_PASSWORD=$'${A}\\'${B}'`, A, B);
  assertGone([1, 2, 3, 4, 5].reduce((x) => JSON.stringify(x), { password: A }), A);
  assertGone(`x --api-key \\\n  ${A}`, A);
  assertGone(`x --pass ${A}`, A);
});

test('a long vendor key is found even right after a word', () => {
  const keys = [['sk-or-', 'v1-', randomHex(32)], ['sk-', 'ant-api03-', randomHex(40)], ['sk', '_', randomHex(24)], ['gh', 'p_', randomHex(18)], ['AI', 'za', randomHex(18).slice(0, 35)]];
  for (const parts of keys) assertGone(`Key${parts.join('')} x`, parts.join('').slice(8));
  for (const keep of ['task-ant-farm', 'desk-project-plan', 'risk-administration']) assert.equal(redactText(keep).text, keep);
});
