/**
 * redact-rules.mjs — the redaction rule TABLE, as data.
 *
 * Scope is deliberately narrow: secrets, passwords, keys, tokens, and identity/PII. Source code,
 * commands, and diffs are NOT redacted — they are the procedure the authoring loop learns from,
 * and the only hard rule is that secrets/passwords/keys are never sent to a model.
 *
 * Two severities:
 *   - "credential": a match here is a fail-closed signal. redact.mjs's verify pass re-scans
 *     the REDACTED output for these specifically; a leftover match means the step is dropped,
 *     not emitted half-scrubbed.
 *   - "identity": best-effort PII scrubbing (absolute paths, emails). A leftover match here is
 *     logged but does not by itself force a drop — these are lower-stakes than a live credential.
 *
 * Order matters: more specific/structural patterns (private key blocks, JWTs, URL-embedded
 * creds, vendor-prefixed keys) run before the broad keyword=value catch-all and the entropy
 * backstop, so the catch-alls don't fight over text a more precise rule already consumed.
 *
 * The full catalog — every rule, what it catches, and the deliberate false-positive exclusions
 * (git shas, hashes, commands) — is documented in docs/secret-detection.md.
 */

/** @typedef {{id: string, severity: 'credential'|'identity', description: string, pattern: RegExp, replace: (m: string, ...groups: string[]) => string}} RedactRule */

/** @type {RedactRule[]} */
/**
 * Values that match the keyword rule's shape but are provably not secrets.
 *
 * The rule fires on `<keyword><=|:><value>`, which also describes a type annotation
 * (`token: string`), a null default (`api_key: null`), and an indirection that deliberately holds
 * no secret (`PASSWORD=$DB_PASSWORD`, `api_key: process.env.API_KEY`, `token: ${{ secrets.X }}`).
 * Redacting those loses real signal — the shape of the code — while protecting nothing, and before
 * the deep-redaction fix they were dropping whole steps.
 *
 * Deliberately a CLOSED list of provably-inert forms, not a heuristic: anything not on it is still
 * treated as a secret. A false negative here would leak, so the list only contains values that
 * cannot themselves be a credential.
 */
/**
 * Every pattern here must take LINEAR time, whatever it is given: capture runs inside the web process,
 * and one crafted 262,144-character output once took minutes. In practice that means a match starts at
 * a fixed word, or only at the first character of a run; what follows the start is bounded, or is read
 * once with nothing after it that can fail. `(?=(x*))\1` reads `x*` without ever giving any back.
 * tests/redact.test.mjs times the known worst inputs.
 */
/** A key that names a secret, as a regex source: a secret word and the rest of its identifier. What
 *  comes before the word stays in the text. Uses two capture groups; `n` is the number of the first. */
const SECRET_WORDS = 'TOKEN|SECRET|PASSWORD|PASSWD|PWD|PASSPHRASE|API[_-]?KEY|APIKEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|AUTH[_-]?KEY|CREDENTIALS?';
const secretKey = (n) => `((?:${SECRET_WORDS})(?=([A-Za-z0-9_.-]{0,128}))\\${n + 1})${NOT_METADATA_KEY}`;
// A key that DESCRIBES a secret without holding one: apiKeyLabel, password_reset_url, token_type,
// SECRET_NAME, tokenExpiry. Matched as a suffix of the key, case-insensitively. Needed because a
// quoted value may now contain spaces (a real password can), which made `apiKeyLabel = "API Key"` —
// a UI string — read as a secret.
// Also: plural `tokens` (a COUNT — input_tokens, max_tokens), `timeout`, `at` (tokenExpiresAt),
// `set` (password_set), and a file name (AWS-CREDENTIALS-README.md in `file:line:` grep output).
const NOT_METADATA_KEY = '(?<!(?:label|name|text|title|placeholder|hint|desc|description|header|field|type|kind|id|url|uri|path|file|dir|env|var|length|len|count|expiry|expires|expiration|ttl|format|prefix|suffix|mask|regex|pattern|policy|required|enabled|tokens|timeout|at|set|\\.(?:md|txt|py|js|mjs|ts|json|ya?ml|sh|log|cfg|ini|toml|env)))';
/** A token COUNT, not a token: max_tokens: 16000, "input_tokens": 1234. Plural key, digits only. */
const isTokenCount = (key, value) => /tokens$/i.test(String(key)) && /^\d+$/.test(String(value));

const SECRET_KEY_WHOLE = new RegExp(`(?:${SECRET_WORDS})[A-Za-z0-9_.-]{0,128}${NOT_METADATA_KEY}$`, 'i');
const AUTH_HEADER = /^(?:proxy-)?authorization$/i;

/**
 * Does this object KEY name a secret? Used by redactDeep for structured data, where the key and its
 * value are separate JSON fields — `{"token": "…"}` as a tool input. Text rules see one string at a
 * time, so they never saw that pair; the verify pass (which scans the whole step as JSON) did, and
 * dropped the step. Measured: 60 of 62 steps a rescrub would drop were this shape.
 */
export function isSecretKey(key) {
  const k = String(key).slice(-256);
  return /^[A-Za-z0-9_.-]*$/.test(k) && (SECRET_KEY_WHOLE.test(k) || AUTH_HEADER.test(k));
}

/** A value under a secret key that is provably not the secret itself (see NON_SECRET_VALUE). */
export function isInertSecretValue(key, value) {
  const v = String(value ?? '');
  return !v || /^\[REDACTED:[a-z-]+\]$/.test(v) || NON_SECRET_VALUE.test(v) || isTokenCount(key, v);
}

// A flag must END in the secret word (--password, --api-key, --with-token): --token-file and
// --password-file take a PATH.
const SECRET_FLAG = `[A-Za-z0-9-]*(?:token|secret|password|passwd|passphrase|api-?key|access-?key|client-?secret|auth-?key|(?<=-)pass)`;
const SECRET_FLAG_WHOLE = new RegExp(`^--?${SECRET_FLAG}$`, 'i');
/** Is this whole string a flag whose value is the next argument? */
export const isSecretFlag = (arg) => arg.length <= 128 && SECRET_FLAG_WHOLE.test(arg);
const SECRET_ELEMENT = `[A-Za-z0-9_:-]{0,64}(?:password|passwd|passphrase|secret|token|apikey|api_key|api-key|accesskey|access_key)[A-Za-z0-9_:-]{0,64}`;

const NON_SECRET_VALUE = new RegExp([
  // Type names and language literals.
  '^(?:string|str|number|int|integer|float|bool|boolean|any|object|dict|list|array|text|uuid|bytes)$',
  '^(?:null|nil|none|undefined|true|false|empty|0)$',
  // Indirection: the value NAMES where a secret lives, it is not the secret.
  '^\\$[A-Za-z_][A-Za-z0-9_]*$',                       // $VAR
  '^\\$\\{[^}]*\\}$',                                  // ${VAR}
  '^\\$\\{\\{[^}]*\\}\\}$',                            // ${{ secrets.X }}
  '^%[A-Za-z_][A-Za-z0-9_]*%$',                        // %VAR%
  '^-(?:\\$[A-Za-z_][A-Za-z0-9_]*|\\[REDACTED:credential-value)$', // the default in ${KEY:-$VAR}, or a masked one
  '^(?:process\\.env|os\\.environ|import\\.meta\\.env)[.\\[][A-Za-z0-9_.\\]\\[\'"-]*$',
  '^(?:env|config|settings|secrets|process)\\.[A-Za-z0-9_.]+$',
  // Explicit placeholders a human wrote to mean "put a value here".
  '^<[^>]*>$',
  '^(?:x{3,}|\\*{3,}|\\.{3,}|-{3,}|_{3,})$',
  '^(?:your|my|the)[-_](?:token|secret|password|key)$',
].join('|'), 'i');

/** A value that is already gone: our own marker standing alone, or the note left where record.mjs cut the
 *  text. A marker with more text attached still hides half a value. */
const CUT_NOTE = ' \\[cut: |…(?:[\\\\\'"\\r\\n]|$)';
const DONE = `(?:\\[REDACTED:[a-z-]+\\](?:[\\\\'"\\r\\n]|${CUT_NOTE}|$)|${CUT_NOTE})`;
/**
 * A quoted value, whole: escaped quotes inside it do not end it, and with no closing quote it runs to
 * the end of the line. `boundary` is for a key with no quote of its own: there the next quote may be the
 * END of a string (`"secrets:"], ...`), so a value cannot start with punctuation.
 * The group `q` holds an escaped opening quote (`\"`, as inside serialized JSON), which only the same
 * number of backslashes closes.
 */
const quoted = (q, boundary) => {
  const start = boundary ? `(?!${DONE})(?!(?!\\[REDACTED:)[\\]\\[{},)\\\\])` : `(?!${DONE})`;
  const open = `${start}(?![ \\t]*(?:$|[\\r\\n])|[ \\t]+[^\\w\\s]|['"\\\\;,)\\]}])`;
  return `(?:"${start}(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])+"|'${start}(?:[^'\\\\\\r\\n]|\\\\[^\\r\\n])+'`
    + `|(?<${q}>\\\\{1,31}['"])${start}(?!\\\\)(?:(?!(?<!\\\\)\\k<${q}>)[^\\r\\n])+(?<!\\\\)\\k<${q}>`
    + `|\\\\{0,31}['"]${open}[^\\r\\n]{3,})`;
};
/**
 * A bare value stops at a closing bracket (f(token=abc)), except a whole ${VAR} reference, which must be
 * taken entire so the inert-value check can recognise it. It also stops at a BACKSLASH and never starts
 * with `{` or `[`: the verify pass scans a step as JSON, where a newline is the two characters `\n`, so
 * `x = None` + newline read as the value `None\n` and `"credential": {` as the value `{\n` — measured,
 * most of the steps a rescrub would drop. A marker with text attached is a value too.
 */
const BARE = '(?!\\\\{0,7}[\'"])(?:\\$\\{\\{[^}\\n]{0,256}\\}\\}|\\$\\{[^}\\s]{0,256}\\}|(?:\\[REDACTED:[a-z-]+\\]|(?![{\\[]))[^\\s\'",;&<>)}\\]\\\\]{3,})';
// `$'x'` and `$"x"` are quoted strings in a shell, not references.
const ASSIGN = '\\s*(?:=>|:=|=|:)\\s*(?:\\$(?=[\'"]))?';

/** Replace a value, keeping its quotes so that redacted JSON stays JSON. Null when it is no secret. */
function maskValue(value, key = '') {
  const open = /^\\{0,31}['"]/.exec(value)?.[0] ?? '';
  const closed = open !== '' && value.length > open.length && value.endsWith(open);
  const inner = value.slice(open.length, closed ? -open.length : undefined);
  if (NON_SECRET_VALUE.test(inner) || isTokenCount(key, inner)) return null;
  return `${open}[REDACTED:credential-value]${closed ? open : ''}`;
}

/** The replacement for a rule whose first group is the context and whose second is the value. */
function maskSecond(m, before, value) {
  const masked = maskValue(value);
  return masked === null ? m : `${before}${masked}`;
}

/** Quotes and separators as JSON unicode escapes, HTML entities, or percent codes (encoded up to four times). */
const ENCODED_QUOTE = '(?:\\\\{1,31}u00(?:22|27)|&(?:quot|apos|#0?3[49]|#x2[27]);|%(?:25){0,3}2[27])';
const ENCODED_SEPARATOR = '(?:%(?:25){0,3}3[AD]|\\\\{1,31}u003[ad]|&#(?:61|x3d);)';

/** Between two lines of a key: line ends (real or escaped), quoting, diff marks and line numbers, but
 *  never the dashes of a marker line. */
const PEM_GAP = '(?:(?!-----)[\\s>|:,\'"\\\\\\u2192-]|\\d{1,6}(?=[\\t:|\\u2192-])){1,40}';
const PEM_HEADER = '(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset): ?[^\\r\\n\\\\]{1,120}';
const PEM_NAME = '[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----';

/** Where a vendor's key may start: not inside a word, or right after an escape sequence, which ends in
 *  a letter or digit (`\n`, `\u001b`, `%20`) but is no part of the key. */
const START = '(?:(?<![A-Za-z0-9])|(?<=\\\\[abfnrtv])|(?<=\\\\u[0-9A-Fa-f]{4}|\\\\x[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2})|(?<=\\[[0-9;]{0,12}[mK]))';
/** `glued` lists the forms long and exact enough to be a key even right after a word (`Keysk-ant-…`). */
const vendor = (body, glued) => new RegExp(`(?:${START}(?:${body})${glued ? `|(?:${glued})` : ''})(?![A-Za-z0-9])`, 'g');

export const CREDENTIAL_RULES = [
  {
    id: 'private-key-block',
    severity: 'credential',
    description: 'PEM or PGP private key block. With one of its two marker lines missing (a truncated ' +
      'file, `head`, `tail`), the lines of key material next to the other one.',
    pattern: new RegExp(
      `-----BEGIN${PEM_NAME}(?:(?:(?!-----BEGIN)[\\s\\S]){0,65536}?-----END${PEM_NAME}`
      + `|(?:(?=(${PEM_GAP}(?:${PEM_HEADER}|[A-Za-z0-9+/=]{16,})))\\1)+(?:${PEM_GAP}[A-Za-z0-9+/=]{1,15}(?![^\\s\\\\'"])){0,2})`
      // Only from the first line of a run of key-like lines, so a long run is read once.
      + `|(?<![A-Za-z0-9+/=]|[A-Za-z0-9+/=]{16}[\\s>|:,'"\\\\\\u2192\\d-]{1,40})(?:(?=([A-Za-z0-9+/=]{16,}${PEM_GAP}))\\2)+(?:[A-Za-z0-9+/=]{1,15}${PEM_GAP}){0,2}-----END${PEM_NAME}`,
      'g',
    ),
    replace: () => '[REDACTED:private-key-block]',
  },
  {
    id: 'jwt',
    severity: 'credential',
    description: 'JWT-shaped token (header.payload.signature, header starts with eyJ)',
    pattern: new RegExp(
      // After `_` or `-` a header is bounded; at the start of a run it is not, since a run has one start.
      `(?:(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}|${START}eyJ[A-Za-z0-9_-]{5,1024}|eyJ[A-Za-z0-9_-]{5,256}(?=\\.eyJ))\\.[A-Za-z0-9_-]{5,}\\.[A-Za-z0-9_-]{5,}`,
      'g',
    ),
    replace: () => '[REDACTED:jwt]',
  },
  {
    id: 'aws-access-key-id',
    severity: 'credential',
    description: 'AWS access key id shape',
    pattern: vendor('(?:AKIA|ASIA)[0-9A-Z]{16}', '(?<=[a-z])(?:AKIA|ASIA)[0-9A-Z]{16}'),
    replace: () => '[REDACTED:aws-access-key-id]',
  },
  {
    id: 'github-token',
    severity: 'credential',
    description: 'GitHub token — personal-access / OAuth / server / refresh (ghp_/gho_/ghu_/ghs_/ghr_) or fine-grained (github_pat_)',
    pattern: vendor('gh[posru]_[A-Za-z0-9_.-]{36,}|github_pat_[A-Za-z0-9_]{22,}', 'gh[posru]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}'),
    replace: () => '[REDACTED:github-token]',
  },
  {
    id: 'slack-token',
    severity: 'credential',
    description: 'Slack token (xoxb-/xoxp-/xoxa-/xoxr-/xoxs-/xoxe-/xapp-) or legacy',
    pattern: vendor('(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}', 'xox[abeoprs]-[0-9]{8,}-[A-Za-z0-9-]{10,}'),
    replace: () => '[REDACTED:slack-token]',
  },
  {
    id: 'google-api-key',
    severity: 'credential',
    description: 'Google API key (AIza + 35 chars, or the newer AQ. form), OAuth client secret (GOCSPX-) or access token (ya29.)',
    pattern: vendor('AIza[0-9A-Za-z_-]{35}|AQ\\.[0-9A-Za-z_-]{30,}|GOCSPX-[0-9A-Za-z_-]{20,}|ya29\\.[0-9A-Za-z_-]{20,}', 'AIza[0-9A-Za-z_-]{35}|AQ\\.Ab[0-9A-Za-z_-]{40,}|GOCSPX-[0-9A-Za-z_-]{20,}'),
    replace: () => '[REDACTED:google-api-key]',
  },
  {
    id: 'stripe-key',
    severity: 'credential',
    description: 'Stripe secret/restricted key (sk_live_/sk_test_/rk_live_/rk_test_)',
    pattern: vendor('[sr]k_(?:live|test|prod)_[A-Za-z0-9]{10,}', '[sr]k_(?:live|test|prod)_[A-Za-z0-9]{24,}'),
    replace: () => '[REDACTED:stripe-key]',
  },
  {
    id: 'sk-api-key',
    severity: 'credential',
    description: 'AI service key: OpenAI, Anthropic and OpenRouter (sk-, sk-proj-, sk-ant-, sk-or-), ElevenLabs (sk_), ' +
      'Tripo (tsk_), Hugging Face (hf_, api_org_)',
    pattern: vendor('sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|sk_[A-Za-z0-9]{32,}|tsk_[A-Za-z0-9_-]{20,}|(?:hf|api_org)_[A-Za-z0-9]{30,}',
      'sk-or-v1-[a-f0-9]{64}|sk-(?:ant|proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|sk-[A-Za-z0-9]{40,}|sk_[a-f0-9]{48}|tsk_[A-Za-z0-9_-]{40,}|hf_[A-Za-z0-9]{34}'),
    replace: () => '[REDACTED:api-key]',
  },
  {
    id: 'npm-token',
    severity: 'credential',
    description: 'npm access token (npm_ + 36 chars)',
    pattern: vendor('npm_[A-Za-z0-9]{36}', 'npm_[A-Za-z0-9]{36}'),
    replace: () => '[REDACTED:npm-token]',
  },
  {
    id: 'vendor-token-other',
    severity: 'credential',
    description: 'GitLab personal access token (glpat-), DigitalOcean token (dop_v1_)',
    pattern: vendor('glpat-[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{64}', 'glpat-[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{64}'),
    replace: () => '[REDACTED:vendor-token]',
  },
  {
    id: 'url-embedded-credentials',
    severity: 'credential',
    description: 'userinfo credentials embedded in a URL (scheme://user:pass@host). Negative ' +
      'lookahead guards against re-matching our own placeholder: "[REDACTED:url-user]:' +
      '[REDACTED:url-pass]@" still has a colon before "@", i.e. the exact shape this rule looks for.',
    pattern: /\b([a-z][a-z0-9+.-]{0,30}:\/\/)(?!\[REDACTED:)([^/\s:@]{0,256}):([^/\s@]{1,2048}(?:@[^/\s@"',]{1,256}){0,4})@/gi,
    replace: (_m, scheme) => `${scheme}[REDACTED:url-user]:[REDACTED:url-pass]@`,
  },
  {
    id: 'bearer-token',
    severity: 'credential',
    description: 'Bearer value, or an Authorization header with a Bearer, Basic or Token value',
    pattern: /\b(Bearer|Authorization(?:\\{0,31}['"])?\s*[:=]\s*(?:\\{0,31}['"])?(?:Bearer|Basic|Token))\s+[A-Za-z0-9\-_.=+/~]{8,}/gi,
    replace: (_m, prefix) => `${prefix} [REDACTED:bearer-token]`,
  },

  // Places where a secret has no name of its own beside it. Each is [id, what it catches, what comes
  // before the value, the value, flags]; the value alone is replaced.
  ...[
    [
      'user-password-argument', 'curl -u name:password, --user "name:pass word"',
      String.raw`(?<![\w-])(?:-u\s{0,8}|--(?:proxy-)?user[ =])\\{0,31}['"]?(?!\d+:\d+(?!\S))[^\s:'"$\\/]{1,128}:`,
      String.raw`(?!\[REDACTED:|\$|\/)(?:(?<="[^\s:'"]{1,128}:)(?:[^"\r\n\\]|\\[^"\r\n])+|(?<='[^\s:'"]{1,128}:)[^'\r\n]+|[^\s'"\\]{3,})`, 'g',
    ],
    [
      'password-argument', 'a password given to a known command by a short flag: docker login -p, sshpass -p, mysql -p, redis-cli -a, gh secret set --body',
      String.raw`\b(?:(?:docker|podman|nerdctl|helm|oc)\s+(?:registry\s+)?login\b[^\r\n]{0,256}?\s-p[ =]?|sshpass\s+-p\s{0,8}|(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\r\n]{0,256}?\s-p(?=\S)|redis-cli\b[^\r\n]{0,256}?\s-a\s{1,8}|secret\s+set\b[^\r\n]{0,256}?\s(?:--body|-b)[ =])`,
      `${quoted('q', false)}|(?!\\[REDACTED:|\\$)[^\\s'"\\\\]{3,}`, 'g',
    ],
    [
      'authorization-value', 'an Authorization header with any other scheme, or none',
      String.raw`\bAuthorization(?:\\{0,31}['"])?\s*[:=]\s*(?:\\{0,31}['"])?(?:(?:Key|Api-?Key|Negotiate|Digest|AWS4-HMAC-SHA256)\s+(?=[^\s$\x60{<]{8})|(?=[A-Za-z0-9_=+/~-]{20})(?=[A-Za-z_=+/~-]{0,64}\d))`,
      // The parts of a Digest value are quoted themselves, so only the line end closes it.
      String.raw`(?!\[REDACTED:)(?:(?<=Digest\s{1,8})[^\r\n]+|[^\r\n'"\\]+)`, 'gi',
    ],
    [
      'cookie-header', 'the value of a Cookie or Set-Cookie header',
      String.raw`\b(?:Set-)?Cookie(?:\\{0,31}['"])?\s*:\s*(?:\\{0,31}['"])?(?=[\w.-]{1,128}=)`, String.raw`[^\r\n'"\\]+`, 'gi',
    ],
    [
      'auth-field', '_auth in .npmrc, "auth" in a docker config, "pass" in JSON',
      String.raw`(?:(?<![A-Za-z0-9])_auth\s{0,8}=\s{0,8}|\\{0,31}['"](?:_?auth|pass)\\{0,31}['"]\s{0,8}:\s{0,8}\\{0,31}['"])`, String.raw`(?!\[REDACTED:|\$)[^\s'"\\]{6,}`, 'g',
    ],
    [
      'auth-pair', 'the second of two literals given as credentials: auth=("name", "x"), HTTPBasicAuth("name", "x")',
      String.raw`\b(?:auth\s{0,8}[=:]\s{0,8}[(\[]|(?:HTTP)?(?:Basic|Digest)Auth\(|set_?basic_?auth\()\s{0,8}(?:\\{0,31}['"][^'"\r\n]{0,128}['"]|[\w.]{1,64})\s{0,8},\s{0,8}`,
      quoted('q', false), 'gi',
    ],
    [
      'env-key-value', 'an upper-case name ending in _KEY, _PAT, _PASS, _AUTH or _DSN, with a value that holds a digit',
      String.raw`(?<![A-Za-z0-9_])(?!PUBLIC|PRIMARY|FOREIGN|CACHE|SORT|PARTITION)[A-Z][A-Z0-9_]{0,64}(?:(?<!PUBLIC|PRIMARY|FOREIGN|CACHE|SORT|PARTITION)_KEY|_PAT|_PASS|_AUTH|_DSN)(?:=|(?:\\{0,31}['"])?\s{0,8}:\s{1,8}|\\{0,31}['"]:)(?=\\{0,31}['"]?[^\s'"][^'"\r\n]{0,64}\d)`,
      `${quoted('q', false)}|(?!\\[REDACTED:)[^\\s'"$\\\\<{][^\\s'"\\\\]{7,}`, 'g',
    ],
    [
      'space-separated-value', 'netrc, Dockerfile ENV, `config set`',
      String.raw`\blogin\s+\S{1,256}\s+password\s+|^[ \t]{0,64}ENV\s+[A-Z0-9_]{0,64}(?:TOKEN|SECRET|PASSWORD|API_?KEY)[A-Z0-9_]{0,64}\s+|\bconfig(?:ure)?\s+set\s+[^\s=]{0,200}(?:[Tt]oken|[Ss]ecret|[Pp]assword|api_?[Kk]ey|access_key|_auth)\s+`,
      `${quoted('q', false)}|(?!\\[REDACTED:|\\$)[^\\s'"\\\\]{3,}`, 'gm',
    ],
    [
      'pgpass-line', 'a .pgpass line: host:port:database:user:password',
      String.raw`^(?![^\s:]{0,253}\.[a-z]{1,4}:)[^\s:#]{1,253}:(?:\d{4,5}|\*):(?!\d+:)[^\s:]{1,64}:[^\s:]{1,64}:`, String.raw`(?!\[REDACTED:)\S{3,}(?=\r?$)`, 'gm',
    ],
    [
      'url-user-token', 'a token as the user of a URL',
      String.raw`\b[a-z][a-z0-9+.-]{0,30}://`, String.raw`(?!\[REDACTED:)[^/\s:@'"$\{\[<]{20,2048}(?=@)`, 'gi',
    ],
    [
      'signed-url', 'the signature of a signed URL, a Slack webhook',
      String.raw`[?&](?:X-Amz-Signature|X-Goog-Signature|sig|signature)=|hooks\.slack\.com/services/`, String.raw`(?!\[REDACTED:)[A-Za-z0-9%/_+=-]{16,}`, 'gi',
    ],
  ].map(([id, description, before, value, flags]) => ({
    id,
    severity: 'credential',
    description,
    pattern: new RegExp(`(${before})(${value})`, flags),
    replace: maskSecond,
  })),
  {
    id: 'encoded-assignment',
    severity: 'credential',
    description: 'a name and its value with the quotes or the separator encoded: \\u0022password\\u0022:\\u0022x\\u0022, ' +
      '&quot;password&quot;:&quot;x&quot;, password%3Dx%26',
    pattern: new RegExp(
      `(${secretKey(2)}(?:(?:${ENCODED_QUOTE})?\\s{0,8}(?:[:=]|${ENCODED_SEPARATOR})\\s{0,8}${ENCODED_QUOTE}))(?!\\[REDACTED:credential-value\\])((?:(?!${ENCODED_QUOTE})[^\\r\\n]){1,8192})`
      + `|(${secretKey(6)}(?:${ENCODED_QUOTE})?${ENCODED_SEPARATOR})(?!\\[REDACTED:credential-value\\]|${ENCODED_QUOTE})((?:(?!%(?:25){0,3}26)[^\\s&'"\\\\]){3,8192})`,
      'gi',
    ),
    replace: (m, head, _key, _rest, value, bareHead, _bareKey, _bareRest, bare) => (
      NON_SECRET_VALUE.test(value ?? bare) ? m : `${head ?? bareHead}[REDACTED:credential-value]`
    ),
  },
  {
    id: 'secret-in-code',
    severity: 'credential',
    description: 'a literal for a secret name in code: typed (`apiKey: string = "x"`), indexed (`env["API_KEY"] = "x"`), a call argument, or a fallback',
    pattern: new RegExp(
      `(${secretKey(2)}(?:\\??\\s{0,8}:\\s{0,8}[A-Za-z_][\\w.<>\\[\\]| ]{0,64}?=\\s{0,8}|\\\\{0,31}['"]\\s{0,8}\\]\\s{0,8}(?:=|\\|\\||\\?\\?)\\s{0,8}|\\s{0,8}[:=]\\s{0,8}[\\w.\\[\\]'"()]{1,128}\\s{0,8}(?:\\|\\||\\?\\?|\\bor\\b)\\s{0,8}|\\s{0,8}[:=]\\s{0,8}(?:SecretStr|SecretString)\\(\\s{0,8})`
      + `|(?:set|get|append|add|put)[A-Za-z]{0,24}\\(\\s{0,8}\\\\{0,31}['"][A-Za-z0-9_.-]{0,64}?${secretKey(4)}\\\\{0,31}['"]\\s{0,8},\\s{0,8})(${quoted('q', true)})`, 'gi'),
    replace: (m, head, _key, _rest, _argKey, _argRest, value) => maskSecond(m, head, value),
  },
  {
    id: 'shell-default',
    severity: 'credential',
    description: 'the default inside ${API_KEY:-x}',
    pattern: new RegExp(`(\\$\\{[A-Za-z0-9_]{0,64}(?:${SECRET_WORDS})[A-Za-z0-9_]{0,64}:?[-=])(?!\\[REDACTED:|[$\\\\])([^}\\r\\n]{3,})`, 'gi'),
    replace: maskSecond,
  },
  {
    id: 'yaml-block-value',
    severity: 'credential',
    description: 'a YAML block scalar (`password: |`) under a secret name, every line of it',
    pattern: new RegExp(`(${secretKey(2)}['"]?\\s{0,8}:[ \\t]{0,8}[|>][-+0-9]{0,2}[ \\t]{0,8}\\r?\\n)([ \\t]{1,64})(?![ \\t]|\\[REDACTED:)[^\\r\\n]+(?:\\r?\\n(?:\\4[^\\r\\n]+|[ \\t]{0,64}(?=\\r?\\n)))*`, 'gi'),
    replace: (m, head, _a, _b, indent) => `${head}${indent}[REDACTED:credential-value]`,
  },
  {
    id: 'env-line-value',
    severity: 'credential',
    description: 'a whole KEY=value line whose upper-case key names a secret, as in an env file. Nothing ' +
      'but the line end closes such a value, so `;`, `&` or `)` inside it is part of it.',
    pattern: new RegExp(
      `^((?:(?:[^\\s:=]{1,200}[:-])?\\d{1,7}[:-])?[ \\t<>+-]{0,64}(?:export[ \\t]+)?[A-Z0-9_]{0,64}(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH_?KEY|CREDENTIALS?)[A-Z0-9_]{0,64}`
      + `${NOT_METADATA_KEY.toUpperCase()}=)(?!\\[REDACTED:[a-z-]+\\]…?\\r?$)(?!['"$])(\\S{3,})(?=\\r?$)`,
      'gm',
    ),
    replace: (m, head, value) => {
      const masked = /^\d+$/.test(value) ? null : maskValue(value);
      return masked === null ? m : `${head}${masked}`;
    },
  },
  {
    id: 'keyword-value-assignment',
    severity: 'credential',
    description:
      'a value assigned to a key that names a secret (password, token, api key, …), in ANY common ' +
      'syntax: env/shell (KEY=v), YAML/TOML (key: v), JSON and Python dicts ("key": "v", also ' +
      'backslash-escaped as it appears inside serialized JSON), Ruby/PHP (key => v), Go (key := v), ' +
      'URL query strings (?key=v&). A quoted value may contain spaces and runs to its closing quote; ' +
      'the original quotes are KEPT so redacted JSON output stays valid JSON. The old form required ' +
      'the separator immediately after the key, so a closing quote on the key ("password": "x") hid ' +
      'every JSON-shaped secret from both redaction and verify. The value has a negative lookahead ' +
      'against our own "[REDACTED:" marker: without it, a more specific rule (e.g. aws-access-key-id) ' +
      'redacts only the value while leaving the keyword in place, and this rule would re-match its ' +
      'own placeholder as a fresh value — a self-inflicted false positive on the verify pass.',
    // After a quoted key the next quote always opens a value; after a bare one it may end a string.
    pattern: new RegExp(
      `${secretKey(1)}(?:(\\\\{0,31}['"]${ASSIGN})(${quoted('a', false)}|${BARE})|(${ASSIGN})(${quoted('b', true)}|${BARE}))`,
      'gi',
    ),
    // Returns the match UNCHANGED for provably-inert values, so the same decision is made by
    // redaction and by the verify pass — they share this rule object, so they cannot disagree.
    replace: (m, key, _rest, quotedMid, quotedValue, _a, mid, value) => {
      const masked = maskValue(quotedValue ?? value, key);
      return masked === null ? m : `${key}${quotedMid ?? mid}${masked}`;
    },
  },

  {
    id: 'secret-name-value-pair',
    severity: 'credential',
    description: 'a name and its value as two fields, as in a container or CI environment list: ' +
      '{"name": "DB_PASSWORD", "value": "x"}, or the same in YAML.',
    pattern: new RegExp(
      `(\\b(?:name|key|header)(?:\\\\{0,31}['"])?\\s{0,32}:\\s{0,32}(?:\\\\{0,31}['"])?(?=[A-Za-z0-9_.-]{0,64}(?:${SECRET_WORDS}))(?=([A-Za-z0-9_.-]{1,192}))\\2${NOT_METADATA_KEY}`
      + `(?:\\\\{0,31}['"])?\\s{0,32},?\\s{0,256}(?:\\\\{0,31}['"])?value(?:\\\\{0,31}['"])?\\s{0,32}:\\s{0,32})(${quoted('q', false)}|${BARE})`,
      'gi',
    ),
    replace: (m, head, _name, value) => {
      const masked = maskValue(value);
      return masked === null ? m : `${head}${masked}`;
    },
  },

  {
    id: 'secret-flag-value',
    severity: 'credential',
    description:
      'a command-line flag that names a secret, followed by its value as the NEXT argument ' +
      '(--password hunter2, --api-key "x"). The = form (--token=x) is keyword-value-assignment. ' +
      'A following flag (-u) is never taken as the value.',
    pattern: new RegExp(
      // A flag starts an argument (start of text or after whitespace/quote), never mid-token — CSS
      // `.p-autocomplete-token {` is not a flag — and its value never starts with a brace/bracket
      // or runs through a backslash (JSON escapes, see BARE). In a list the value is the next string.
      `(?<![\\w.\\-])(--?${SECRET_FLAG}(?:\\s+(?:\\\\\\r?\\n\\s*)?|\\\\{0,31}['"]\\s{0,32},\\s{0,32}(?=\\\\{0,31}['"])))(?!(?:\\\\{0,31}['"])?-)`
      + `(${quoted('q', true)}|(?:\\[REDACTED:[a-z-]+\\]|(?![{\\[]))[^\\s'"\\\\]{3,})`,
      'gi',
    ),
    replace: (m, flag, value) => {
      const masked = maskValue(value);
      return masked === null ? m : `${flag}${masked}`;
    },
  },

  {
    id: 'secret-xml-element',
    severity: 'credential',
    description: 'an XML/HTML element named for a secret: <password>hunter2</password>, <apiKey>…</apiKey>. ' +
      'With no closing tag, the rest of the line, up to 8,192 characters.',
    pattern: new RegExp(
      `<(${SECRET_ELEMENT})((?:\\s[^<>]{0,256})?>(?:<!\\[CDATA\\[)?)(?!\\[REDACTED:[a-z-]+\\]<)([^<]+)(?=<\\\\?/\\1>)`
      // Not a type (`Array<Token>`), nor a placeholder (`login <token>`), which ends its line or string.
      + `|(?<![\\w$]|:credential-value\\])<(${SECRET_ELEMENT})((?:\\s[^<>]{0,256})?(?<![/=])>(?:<!\\[CDATA\\[)?)(?!\\[REDACTED:credential-value\\]|\\s*(?:$|[\\\\"'\`<]))([^\\r\\n]{1,8192})`,
      'gi',
    ),
    replace: (m, tag, open, value, openTag, openEnd, rest) => (
      NON_SECRET_VALUE.test((value ?? rest).trim()) ? m : `<${tag ?? openTag}${open ?? openEnd}[REDACTED:credential-value]`
    ),
  },
];

/** The rules that know a key by its own shape, with no name beside it. */
const KEY_SHAPE_IDS = ['jwt', 'aws-access-key-id', 'github-token', 'slack-token', 'google-api-key', 'stripe-key', 'sk-api-key', 'npm-token', 'vendor-token-other'];
export const KEY_SHAPE_RULES = CREDENTIAL_RULES.filter((r) => KEY_SHAPE_IDS.includes(r.id));

/** Shannon entropy in bits/char — how unpredictable a string is. Random keys sit high (~4.5+),
 *  English prose and repetitive ids sit low. */
function shannonEntropy(s) {
  const freq = Object.create(null);
  for (const ch of s) freq[ch] = (freq[ch] || 0) + 1;
  let e = 0;
  for (const ch in freq) { const p = freq[ch] / s.length; e -= p * Math.log2(p); }
  return e;
}

/**
 * A conservative "this looks like a random secret" test for a bare token with no keyword or known
 * prefix. Deliberately narrow to avoid eating legitimate signal (commands, hashes, descriptive ids).
 *
 * The discriminator is the longest UNBROKEN alphanumeric run: a real key is one long random run
 * (`Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC`), whereas a descriptive identifier is many short runs joined
 * by separators (`test_A1_repro_sample_requester_email…`, `PROJ-10003-ui-01-long-name-rejected`,
 * `NightlySync-1-1785514437924-stdout`). Evaluating the CORE run, not the separator-laden whole:
 *   - longest `[A-Za-z0-9]` run ≥ 24
 *   - that run mixes UPPER + lower + digit (excludes hex hashes, git shas, UUIDs, all-caps consts)
 *   - high Shannon entropy on the run
 * IDENTITY severity: a hit is scrubbed best-effort but never forces a session drop, since — unlike
 * the precise credential rules — this can still misfire on e.g. a long base64 blob.
 */
export function looksHighEntropy(token) {
  if (token.includes('REDACTED')) return false;
  const run = (token.match(/[A-Za-z0-9]+/g) || []).reduce((a, b) => (b.length > a.length ? b : a), '');
  if (run.length < 24) return false;
  const classes = (/[A-Z]/.test(run) ? 1 : 0) + (/[a-z]/.test(run) ? 1 : 0) + (/[0-9]/.test(run) ? 1 : 0);
  if (classes < 3) return false;
  return shannonEntropy(run) >= 3.5;
}

/** @type {RedactRule[]} */
export const IDENTITY_RULES = [
  {
    id: 'uuid',
    severity: 'identity',
    description: 'RFC-4122 UUID — sometimes a session/resource token; scrubbed best-effort',
    pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi,
    replace: () => '[REDACTED:uuid]',
  },
  {
    id: 'email',
    severity: 'identity',
    description: 'email address',
    pattern: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g,
    replace: () => '[REDACTED:email]',
  },
  {
    id: 'home-dir-absolute-path',
    severity: 'identity',
    description: 'absolute home-directory path (/home/<user>/... or /Users/<user>/...) — ' +
      'the username segment is the leak, so it is scrubbed but the rest of the path is kept',
    pattern: /\/(?:home|Users)\/([A-Za-z0-9_.-]+)\//g,
    replace: () => '/home/[REDACTED:user]/',
  },
  {
    id: 'high-entropy-token',
    severity: 'identity',
    description: 'a bare high-entropy alnum string (no keyword, no known prefix) that looks like a ' +
      'random secret — the catch-all backstop for keys the precise rules miss. Runs LAST so ' +
      'specific rules consume their text first; only fires when looksHighEntropy() agrees.',
    pattern: /\b[A-Za-z0-9_-]{32,}\b/g,
    replace: (m) => (looksHighEntropy(m) ? '[REDACTED:high-entropy-token]' : m),
  },
];

export const ALL_RULES = [...CREDENTIAL_RULES, ...IDENTITY_RULES];

export function rulesBySeverity(severity) {
  return ALL_RULES.filter((r) => r.severity === severity);
}
