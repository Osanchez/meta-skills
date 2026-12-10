/**
 * corpus.mjs — programmatically-built redaction test fixtures.
 *
 * NOTHING here is a committed secret literal: every credential-shaped string is assembled at
 * runtime from randomBytes() and string concatenation, so `scripts/scan-gitleaks-all.sh`
 * (which scans the repo's committed source text, not test output) never sees a contiguous
 * match. Splitting structural markers like "-----BEGIN...PRIVATE KEY-----" across a `+`/
 * template-literal boundary is the standard mitigation for exactly this situation: a fixture
 * that must LOOK like a secret at test time without ever being one in the source file.
 */

import { randomBytes } from 'node:crypto';

export function randomHex(n) {
  return randomBytes(n).toString('hex');
}

/** A random lower-case WORD for fixture skill names. Only g–z, so it can never read as the hex id a
 *  skill name is not allowed to contain (scripts/ai/skill-name.mjs). */
export function randomWord(n = 8) {
  return [...randomBytes(n)].map((b) => 'ghijklmnopqrstuvwxyz'[b % 20]).join('');
}

function base64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/** One fresh JWT-shaped string per call — never a fixed literal. */
export function fakeJwt() {
  const header = base64url({ alg: 'HS256', typ: 'JWT' });
  const payload = base64url({ sub: `test-${randomHex(4)}`, iat: 1 });
  const signature = randomHex(16);
  return `${header}.${payload}.${signature}`;
}

export function fakeAwsAccessKeyId() {
  const prefix = ['AK', 'IA'].join(''); // avoid a static 4-char literal that reads as the real prefix
  return prefix + randomHex(8).toUpperCase().slice(0, 16).padEnd(16, 'X');
}

export function fakePrivateKeyBlock() {
  const begin = ['-----BEGIN', ' RSA PRIVATE KEY-----'].join('');
  const end = ['-----END', ' RSA PRIVATE KEY-----'].join('');
  const body = Array.from({ length: 4 }, () => randomHex(32)).join('\n');
  return `${begin}\n${body}\n${end}`;
}

export function fakeUrlWithCredentials() {
  return `https://svc-${randomHex(3)}:${randomHex(12)}@internal.example.test/db`;
}

export function fakeBearerToken() {
  return `Authorization: Bearer ${randomHex(20)}`;
}

export function fakeEnvAssignment(keyword = 'API_TOKEN') {
  return `${keyword}=${randomHex(20)}`;
}

export function fakeEmail() {
  return `user-${randomHex(3)}@example.test`;
}

export function fakeAbsoluteHomePath() {
  return `/home/testuser${randomHex(2)}/repo/src/index.mjs`;
}

/** One fixture per credential-shaped rule, each embedded in a realistic surrounding sentence
 *  so the property tests exercise extraction from context, not bare strings. */
export function credentialFixtures() {
  return [
    { id: 'jwt', text: `curl -H "Authorization: Bearer ${fakeJwt()}" https://api.example.test/v1` },
    { id: 'aws-access-key-id', text: `export AWS_ACCESS_KEY_ID=${fakeAwsAccessKeyId()}` },
    { id: 'private-key-block', text: `cat id_rsa <<'EOF'\n${fakePrivateKeyBlock()}\nEOF` },
    { id: 'url-embedded-credentials', text: `psql "${fakeUrlWithCredentials()}" -c 'select 1'` },
    { id: 'bearer-token', text: fakeBearerToken() },
    { id: 'keyword-value-assignment', text: fakeEnvAssignment('PGPASSWORD') },
    { id: 'keyword-value-assignment-token', text: `--token=${randomHex(24)}` },
  ];
}

export function identityFixtures() {
  return [
    { id: 'email', text: `Contact ${fakeEmail()} for access.` },
    { id: 'home-dir-absolute-path', text: `Traceback at ${fakeAbsoluteHomePath()}:42` },
  ];
}

/** Benign text that mentions secret-adjacent WORDS without containing an actual secret shape —
 *  stresses the false-positive rate of both the keyword regex and the entropy heuristic. */
export function cleanTextFixtures() {
  return [
    'the cache key is derived from the request path, not a credential',
    'refactor: rename getAuthToken() to fetchSessionToken() for clarity',
    'git commit -m "PROJ-12345: fix token refresh race condition"',
    'the password reset flow now sends a templated email',
    'const apiKeyLabel = "API Key"; // just a UI string, not a value',
    `readFileSync('${['.', '/', 'ai', '-shared/context/sensitive-paths.yaml'].join('')}')`,
  ];
}

/** A PostToolUse-shaped step, matching the empirically-confirmed hook payload shape
 *  (session_id, tool_name, tool_input, tool_response, tool_use_id, duration_ms). */
export function fakeStep({ toolName = 'Bash', command, filePath, stdout = '', stderr = '' } = {}) {
  const tool_input = toolName === 'Bash' ? { command: command ?? 'echo hi' } : { file_path: filePath, content: command ?? '' };
  return {
    session_id: `sess-${randomHex(4)}`,
    hook_event_name: 'PostToolUse',
    tool_name: toolName,
    tool_use_id: `toolu_${randomHex(8)}`,
    tool_input,
    tool_response: { stdout, stderr, interrupted: false },
    duration_ms: 100,
  };
}

export function fakeDeniedPathStep() {
  return fakeStep({ toolName: 'Read', filePath: 'config/.env', command: fakeEnvAssignment() });
}
