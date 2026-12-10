import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertEgressSafe, checkEgressSafe, findHighEntropySecrets, EgressBlockedError } from '../lib/egress-guard.mjs';
import { redactText } from '../lib/redact.mjs';
import { credentialFixtures, cleanTextFixtures, randomHex } from './corpus.mjs';

test('assertEgressSafe blocks every raw credential fixture', () => {
  for (const { id, text } of credentialFixtures()) {
    assert.throws(() => assertEgressSafe(text), EgressBlockedError, `fixture ${id} was not blocked`);
  }
});

test('assertEgressSafe passes redacted credential fixtures through — redaction + guard compose', () => {
  for (const { id, text } of credentialFixtures()) {
    const redacted = redactText(text).text;
    assert.doesNotThrow(() => assertEgressSafe(redacted), `redacted fixture ${id} was still blocked`);
  }
});

test('assertEgressSafe does not false-positive on clean, secret-adjacent-vocabulary text', () => {
  for (const text of cleanTextFixtures()) {
    const verdict = checkEgressSafe(text);
    assert.equal(verdict.safe, true, `clean text falsely blocked: ${JSON.stringify(verdict.reasons)} — text: ${text}`);
  }
});

test('the entropy heuristic catches a credential shape the strict keyword=value regex misses', () => {
  // Deliberately uses "is:" instead of "=" so redact-rules.mjs's keyword-value-assignment
  // regex (which requires = or : directly after the keyword) still matches here too — the
  // point of this test is a SEPARATE construction the rule table was not written against:
  // a sentence-form disclosure with a long random token, not a machine-shaped assignment.
  //
  // The token is FIXED, not randomHex(24). It used to be random, which made this a probabilistic
  // assertion in a security test: measured over 20,000 samples, 0.93% of random hex tokens scored
  // under the 3.5 bits/char threshold, so this failed roughly 1 run in 107. A test that fails
  // occasionally for reasons unrelated to the change under review teaches people to re-run it, and
  // the day it catches something real it gets re-run too. Fixed input, deterministic verdict.
  const text = `the rotated secret for this integration is 8f2a1c9e4b7d0a635e8c1f4a9b2d7e0c3a6f9b2d — do not log it`;
  const heuristic = findHighEntropySecrets(text);
  assert.equal(heuristic.found, true, 'entropy heuristic failed to catch a near-keyword random token');
  assert.throws(() => assertEgressSafe(text), EgressBlockedError);
});

test('a long hex token near a secret keyword is caught on SHAPE, not on clearing an entropy bar', () => {
  // The gap this closes, pinned with the exact tokens that used to slip through. Hex draws from 16
  // symbols so its ceiling is 4.0 bits/char, and a finite sample scatters below the 3.5 threshold:
  // both of these score UNDER it and were passed as safe before the shape rule existed.
  // Every token here is verified UNDER 3.5 bits/char, so each one genuinely exercises the shape
  // rule. An earlier draft included `0000111122223333...` — that scores 3.585, i.e. entropy already
  // caught it, so it would have sat in this test proving nothing about the rule it names.
  const lowEntropyHex = [
    'aaaaaaaabbbbbbbbccccccccdddddddd',              // 2.000 bits/char
    'e3b0c44298fc1c149afbf4c8996fb924',              // 3.438 — a real MD5-length digest, just under
    'ffffeeeeddddccccbbbbaaaa99998888',              // 3.000
  ];
  for (const token of lowEntropyHex) {
    const text = `the rotated secret for this integration is ${token} — do not log it`;
    assert.equal(findHighEntropySecrets(text).found, true, `${token} must be caught on shape`);
    assert.throws(() => assertEgressSafe(text), EgressBlockedError);
  }
});

test('the hex shape rule does not fire without a nearby secret keyword, or on short hex', () => {
  // The other half: a shape rule that blocks every digest in every diff would make the guard
  // unusable, and an unusable guard gets disabled. Both exclusions are load-bearing.
  const sha = '3a144170f2b8c9d4e5a6b7c8d9e0f1a2b3c4d5e6';
  assert.equal(findHighEntropySecrets(`fixed in commit ${sha} today`).found, false,
    'a git sha with no secret keyword near it is not a secret');
  assert.equal(findHighEntropySecrets('the key is deadbeef1234').found, false,
    'short hex stays below the 32-char shape floor');
});

test('assertEgressSafe reasons never include the triggering secret value', () => {
  for (const { text } of credentialFixtures()) {
    try {
      assertEgressSafe(text);
      assert.fail('expected EgressBlockedError');
    } catch (err) {
      assert.ok(err instanceof EgressBlockedError);
      const serialized = JSON.stringify(err.reasons);
      assert.doesNotMatch(serialized, /[0-9a-f]{16,}/, 'blocked-reason list leaked a hex-shaped secret fragment');
    }
  }
});

test('full bash commands and diff-shaped text egress by default (scope is credentials, not source)', () => {
  const bashCommand = 'git diff --stat HEAD~1 && npm test -- --coverage';
  const diffBody = '--- a/lib/foo.mjs\n+++ b/lib/foo.mjs\n@@ -1,3 +1,4 @@\n+import { readFileSync } from "node:fs";\n';
  assert.equal(checkEgressSafe(bashCommand).safe, true);
  assert.equal(checkEgressSafe(diffBody).safe, true);
});

test('env var NAMES near a secret keyword are not treated as secrets', () => {
  // Regression: a captured session that merely LISTED env var names blocked every authoring
  // attempt. `METASKILLS_STORAGE_BACKEND` scores 3.93 bits/char, above the 3.5 threshold, and sat
  // 40 chars after the word AUTH_TOKEN.
  const listing = 'GH_TOKEN\\nMETASKILLS_AUTH_TOKEN\\nMETASKILLS_STORAGE_BACKEND\\nAWS_REGION';
  assert.equal(findHighEntropySecrets(listing).found, false);
  assert.doesNotThrow(() => assertEgressSafe(listing));
});

test('real credential shapes are STILL caught after that exclusion', () => {
  // The exclusion requires ALL-CAPS *with an underscore*, so these must all still trip.
  const cases = [
    ['github pat', 'GH_TOKEN is ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'],
    ['aws access key id (all caps, NO underscore)', 'aws access key AKIAIOSFODNN7EXAMPLE'],
    ['jwt', 'authorization eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrst'],
    ['base64 secret', 'password: aGVsbG9Xb3JsZFRoaXNJc0FTZWNyZXQxMjM0NQ=='],
  ];
  for (const [label, text] of cases) {
    assert.equal(findHighEntropySecrets(text).found, true, `${label} must still be detected`);
  }
});

test('JSON-escaped newlines do not glue an "n" onto the next identifier', () => {
  // Session data arrives JSON-serialized, so a newline is the two chars \\ and n. Un-normalized,
  // the token arrived as `nMETASKILLS_STORAGE_BACKEND` and defeated the identifier exclusion.
  const serialized = JSON.stringify('METASKILLS_AUTH_TOKEN\nMETASKILLS_STORAGE_BACKEND');
  assert.equal(findHighEntropySecrets(serialized).found, false);
});

test("the pipeline's own vocabulary does not block its own egress", () => {
  // Every authoring candidate blocked itself: the cluster id reads
  // "authoring::dev-tools::Bash+Edit+Skill+Write", where the substring "auth" inside "authoring"
  // supplied the keyword and the +-joined tool list supplied a 21-char high-entropy token.
  const clusterId = 'cluster: authoring::dev-tools::Bash+Edit+Skill+Write';
  assert.equal(findHighEntropySecrets(clusterId).found, false);
  assert.doesNotThrow(() => assertEgressSafe(clusterId));
});

test('file paths in captured shell steps are not treated as secrets', () => {
  // In a real transcript almost every long [A-Za-z0-9+/_=.-]{20,} run is a PATH, and the nearby
  // "keyword" is routinely innocent: the shell builtin `pwd`, or the word "secret" inside a filename.
  for (const text of [
    'cd $(pwd); python -m pytest tests/report-export-file-name/test_apply_effects.py',
    'ls config.json super_secret.json test_client_agent.py',
    'bash -lc "pwd; ls tests/report-export-file-name/"',
    'keyboard shortcuts are in KeyboardShortcutsReference.md',
  ]) {
    assert.equal(findHighEntropySecrets(text).found, false, text.slice(0, 45));
  }
});

test('word-boundary matching still catches the underscore-prefixed shapes that matter', () => {
  // \b would fail on GH_TOKEN (underscore is a word char), so the boundary is "not adjacent to a
  // LETTER" — which keeps GH_TOKEN while rejecting "authoring" and "keyboard".
  assert.equal(findHighEntropySecrets('GH_TOKEN is ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8').found, true);
  assert.equal(findHighEntropySecrets('authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrst').found, true);
  assert.equal(findHighEntropySecrets('aws access key AKIAIOSFODNN7EXAMPLE').found, true);
  assert.equal(findHighEntropySecrets('password: aGVsbG9Xb3JsZFRoaXNJc0FTZWNyZXQxMjM0NQ==').found, true);
});

/**
 * The false positives that blocked the first real authoring attempt.
 *
 * A web-app frontend cluster was refused with `entropy-near-keyword:6`, and every one of the six
 * was ordinary web vocabulary: a CamelCase identifier run after `from '@/stores/auth'; import`,
 * `application/vnd.github+json` after `Authorization: token $TOKEN" -H "Accept:`, and the PrimeVue
 * classes `.p-autocomplete-token` / `.p-autocomplete-input-token`, where `token` IS the class name.
 * `auth` and `token` are unavoidable words in this codebase, so every frontend session was
 * unauthorable — the guard was refusing the work, not a secret.
 */
test('ordinary frontend vocabulary is not a credential', () => {
  const benign = [
    "import { useAuthStore } from '@/stores/auth'; import ReportQueueListView from '@/x'",
    'curl -H "Authorization: token $TOKEN" -H "Accept: application/vnd.github+json" https://api.github.com',
    '1802: .p-autocomplete-token { 1810: .p-autocomplete-input-token {',
  ];
  for (const text of benign) {
    assert.equal(findHighEntropySecrets(text).count, 0, `flagged as a secret: ${text.slice(0, 60)}`);
  }
});

/**
 * The other half, and the one that matters: those exclusions are shape-based, so this pins that no
 * real credential wears one of the shapes. Every row must stay blocked — if a future widening of
 * the benign shapes lets one through, this is what fails.
 */
test('the benign-shape exclusions do not let a real credential through', () => {
  const real = [
    'export GH_TOKEN=ghp_A9fK2mQx7ZpL4vRt6YbN1cWs3EdU8gHj5K',
    'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'api_token: 3f8a9c2e5b1d704e6a2c8f9b3d5e7a1c4b6d8e0f2a4c6e8b',
    'password="Tr0ub4dor&3xKq9mZpLvW2sNfHjYbGcRd"',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
  ];
  for (const text of real) {
    assert.throws(() => assertEgressSafe(text), /egress blocked/, `let through: ${text.slice(0, 40)}`);
  }
});

/**
 * The Django vocabulary that stalled auto-drafting for three weeks (see the SNAKE/DOTTED block in
 * egress-guard.mjs). Each line is a real token from a blocked prompt, with the keyword that sat
 * beside it — the field's own name, next to a value that had already been redacted.
 */
test('code identifiers beside a secret-named FIELD are not a credential', () => {
  const benign = [
    "verbose_name=_(\"Passphrase\"), on_delete=models.CASCADE",
    "verbose_name=_('Probe Version')) probev2_auth_mode = models.PositiveIntegerField",
    "verbose_name=_('Auth Mode')) probev2_auth_protocol = models.PositiveIntegerField",
    "'shelfdesk.password', related_name='privacy_protocol_password'",
    '"billing_ledger"."priv_key", "billing_ledger"."pub_key"',
    'pwd_id, username=username, label=label, tests/app_settings/Secrets/test_cleared_password.py=[REDACTED:credential-value]',
    'password + .probe_version. Seed password via tests.factories.seed_password',
    "IntColBuilder(key='shelfgroup_id'",
    'API_KEY, _format_retention_duration, copy_retention_to_order_details',
    '<LeasesInline v-for="key in visibleLeaseDetailKeys" :key="key" :rows="leaseRowsForKey(key)"',
  ];
  for (const text of benign) {
    assert.equal(findHighEntropySecrets(text).count, 0, `flagged as a secret: ${text.slice(0, 70)}`);
  }
});

test('the identifier shapes do not let a real credential through', () => {
  const real = [
    // digit-dense snake-ish: fails the "at most two trailing digits per segment" rule
    'api_key=a1b2c3d4e5_f6a7b8c9d0_e1f2a3b4c5',
    // a Stripe-style key: mixed case, no dots — no identifier shape fits
    'secret_key = sk_live_4eC39HqLyjWDarjtT1zdp7dc',
    // a JWT is dotted, but its segments carry digits
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    // base64 padding after a slash path is not a file extension
    'token=YWJj/ZGVm/Z2hpamtsbW5vcHFyc3R1dnd4eXo=',
    'export GH_TOKEN=ghp_A9fK2mQx7ZpL4vRt6YbN1cWs3EdU8gHj5K',
    'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
    // camel-ish but digit-bearing: not English-shaped words
    'apiKey: xK9pQ2mZ7vL4rT6yB1nW3sE8dU5gH0jF2aC',
  ];
  for (const text of real) {
    assert.throws(() => assertEgressSafe(text), /egress blocked/, `let through: ${text.slice(0, 50)}`);
  }
});
