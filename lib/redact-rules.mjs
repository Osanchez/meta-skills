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
/** A key that names a secret, as a regex source: the secret word anywhere inside an identifier. */
const SECRET_WORDS = 'TOKEN|SECRET|PASSWORD|PASSWD|PWD|PASSPHRASE|API[_-]?KEY|APIKEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|AUTH[_-]?KEY|CREDENTIALS?';
const SECRET_KEY = `[A-Za-z0-9_.-]*(?:${SECRET_WORDS})[A-Za-z0-9_.-]*`;
// A key that DESCRIBES a secret without holding one: apiKeyLabel, password_reset_url, token_type,
// SECRET_NAME, tokenExpiry. Matched as a suffix of the key, case-insensitively. Needed because a
// quoted value may now contain spaces (a real password can), which made `apiKeyLabel = "API Key"` —
// a UI string — read as a secret.
// Also: plural `tokens` (a COUNT — input_tokens, max_tokens), `timeout`, `at` (tokenExpiresAt),
// `set` (password_set), and a file name (AWS-CREDENTIALS-README.md in `file:line:` grep output).
const NOT_METADATA_KEY = '(?<!(?:label|name|text|title|placeholder|hint|desc|description|header|field|type|kind|id|url|uri|path|file|dir|env|var|length|len|count|expiry|expires|expiration|ttl|format|prefix|suffix|mask|regex|pattern|policy|required|enabled|tokens|timeout|at|set|\\.(?:md|txt|py|js|mjs|ts|json|ya?ml|sh|log|cfg|ini|toml|env)))';
/** A token COUNT, not a token: max_tokens: 16000, "input_tokens": 1234. Plural key, digits only. */
const isTokenCount = (key, value) => /tokens$/i.test(String(key)) && /^\d+$/.test(String(value));

const SECRET_KEY_WHOLE = new RegExp(`^(?:${SECRET_KEY})${NOT_METADATA_KEY}$`, 'i');

/**
 * Does this object KEY name a secret? Used by redactDeep for structured data, where the key and its
 * value are separate JSON fields — `{"token": "…"}` as a tool input. Text rules see one string at a
 * time, so they never saw that pair; the verify pass (which scans the whole step as JSON) did, and
 * dropped the step. Measured: 60 of 62 steps a rescrub would drop were this shape.
 */
export function isSecretKey(key) {
  return SECRET_KEY_WHOLE.test(String(key));
}

/** A value under a secret key that is provably not the secret itself (see NON_SECRET_VALUE). */
export function isInertSecretValue(key, value) {
  const v = String(value ?? '');
  return !v || v.startsWith('[REDACTED:') || NON_SECRET_VALUE.test(v) || isTokenCount(key, v);
}

// A flag must END in the secret word (--password, --api-key, --with-token): --token-file and
// --password-file take a PATH.
const SECRET_FLAG = `[A-Za-z0-9-]*(?:token|secret|password|passwd|passphrase|api-?key|access-?key|client-?secret|auth-?key)`;
const SECRET_ELEMENT = `[A-Za-z0-9_:-]*(?:password|passwd|passphrase|secret|token|apikey|api_key|api-key|accesskey|access_key)[A-Za-z0-9_:-]*`;

const NON_SECRET_VALUE = new RegExp([
  // Type names and language literals.
  '^(?:string|str|number|int|integer|float|bool|boolean|any|object|dict|list|array|text|uuid|bytes)$',
  '^(?:null|nil|none|undefined|true|false|empty|0)$',
  // Indirection: the value NAMES where a secret lives, it is not the secret.
  '^\\$[A-Za-z_][A-Za-z0-9_]*$',                       // $VAR
  '^\\$\\{[^}]*\\}$',                                  // ${VAR}
  '^\\$\\{\\{[^}]*\\}\\}$',                            // ${{ secrets.X }}
  '^%[A-Za-z_][A-Za-z0-9_]*%$',                        // %VAR%
  '^(?:process\\.env|os\\.environ|import\\.meta\\.env)[.\\[][A-Za-z0-9_.\\]\\[\'"-]*$',
  '^(?:env|config|settings|secrets|process)\\.[A-Za-z0-9_.]+$',
  // Explicit placeholders a human wrote to mean "put a value here".
  '^<[^>]*>$',
  '^(?:x{3,}|\\*{3,}|\\.{3,}|-{3,}|_{3,})$',
  '^(?:your|my|the)[-_](?:token|secret|password|key)$',
].join('|'), 'i');

export const CREDENTIAL_RULES = [
  {
    id: 'private-key-block',
    severity: 'credential',
    description: 'PEM-style private key block',
    pattern: /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z]*PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private-key-block]',
  },
  {
    id: 'jwt',
    severity: 'credential',
    description: 'JWT-shaped token (header.payload.signature, header starts with eyJ)',
    pattern: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    replace: () => '[REDACTED:jwt]',
  },
  {
    id: 'aws-access-key-id',
    severity: 'credential',
    description: 'AWS access key id shape',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => '[REDACTED:aws-access-key-id]',
  },
  {
    id: 'github-token',
    severity: 'credential',
    description: 'GitHub token — personal-access / OAuth / server / refresh (ghp_/gho_/ghu_/ghs_/ghr_) or fine-grained (github_pat_)',
    pattern: /\b(?:gh[posru]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replace: () => '[REDACTED:github-token]',
  },
  {
    id: 'slack-token',
    severity: 'credential',
    description: 'Slack token (xoxb-/xoxp-/xoxa-/xoxr-/xoxs-) or legacy',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => '[REDACTED:slack-token]',
  },
  {
    id: 'google-api-key',
    severity: 'credential',
    description: 'Google API key (AIza + 35 chars)',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => '[REDACTED:google-api-key]',
  },
  {
    id: 'stripe-key',
    severity: 'credential',
    description: 'Stripe secret/restricted key (sk_live_/sk_test_/rk_live_/rk_test_)',
    pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
    replace: () => '[REDACTED:stripe-key]',
  },
  {
    id: 'sk-api-key',
    severity: 'credential',
    description: 'OpenAI / Anthropic style secret key (sk-, sk-ant-, sk-proj-)',
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[REDACTED:api-key]',
  },
  {
    id: 'npm-token',
    severity: 'credential',
    description: 'npm access token (npm_ + 36 chars)',
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
    replace: () => '[REDACTED:npm-token]',
  },
  {
    id: 'url-embedded-credentials',
    severity: 'credential',
    description: 'userinfo credentials embedded in a URL (scheme://user:pass@host). Negative ' +
      'lookahead guards against re-matching our own placeholder: "[REDACTED:url-user]:' +
      '[REDACTED:url-pass]@" still has a colon before "@", i.e. the exact shape this rule looks for.',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED:)([^/\s:@]+):([^/\s@]+)@/gi,
    replace: (_m, scheme) => `${scheme}[REDACTED:url-user]:[REDACTED:url-pass]@`,
  },
  {
    id: 'bearer-token',
    severity: 'credential',
    description: 'Bearer / Authorization header value',
    pattern: /\b(Bearer|Authorization:\s*Bearer)\s+[A-Za-z0-9\-_.=]{8,}/gi,
    replace: (_m, prefix) => `${prefix} [REDACTED:bearer-token]`,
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
    pattern: new RegExp(
      `\\b(${SECRET_KEY})${NOT_METADATA_KEY}(\\\\?['"])?(\\s*(?:=>|:=|=|:)\\s*)`
      // A quoted value never starts with punctuation or a backslash: when a string ENDS in
      // "secrets:" the next quote is a string boundary, and what follows is structure (`"],"`,
      // `', x)`), not a value.
      + `(?:(\\\\?['"])(?!\\[REDACTED:)(?![\\]\\[{},)\\\\])((?:(?!\\4)[^\\r\\n]){1,512}?)\\4`
      // A bare value stops at a closing bracket (f(token=abc)), except a whole ${VAR} reference,
      // which must be taken entire so the inert-value check can recognise it. It also stops at a
      // BACKSLASH and never starts with `{` or `[`: the verify pass scans a step as JSON, where a
      // newline is the two characters `\n`, so `x = None` + newline read as the value `None\n` and
      // `"credential": {` as the value `{\n` — measured, most of the steps a rescrub would drop.
      + `|(?!\\\\?['"])(?!\\[REDACTED:)(\\$\\{\\{[^}\\n]*\\}\\}|\\$\\{[^}\\s]*\\}|(?![{\\[])[^\\s'",;&<>)}\\]\\\\]{3,}))`,
      'gi',
    ),
    // Returns the match UNCHANGED for provably-inert values, so the same decision is made by
    // redaction and by the verify pass — they share this rule object, so they cannot disagree.
    replace: (m, key, keyQuote, sep, valueQuote, quoted, bare) => {
      const value = valueQuote ? quoted : bare;
      if (NON_SECRET_VALUE.test(String(value ?? '')) || isTokenCount(key, value)) return m;
      const marker = '[REDACTED:credential-value]';
      return `${key}${keyQuote ?? ''}${sep}${valueQuote ? `${valueQuote}${marker}${valueQuote}` : marker}`;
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
      // or runs through a backslash (JSON escapes, see keyword-value-assignment).
      `(?<![\\w.\\-])(--?${SECRET_FLAG})\\s+(?!-)(?!\\[REDACTED:)(?![{\\[])(['"]?)([^\\s'"\\\\]{3,})\\2`,
      'gi',
    ),
    replace: (m, flag, q, value) => (
      NON_SECRET_VALUE.test(String(value ?? '')) ? m : `${flag} ${q}[REDACTED:credential-value]${q}`
    ),
  },

  {
    id: 'secret-xml-element',
    severity: 'credential',
    description: 'an XML/HTML element named for a secret: <password>hunter2</password>, <apiKey>…</apiKey>.',
    pattern: new RegExp(
      `<(${SECRET_ELEMENT})>(?!\\[REDACTED:)([^<]{1,512})</\\1>`,
      'gi',
    ),
    replace: (m, tag, value) => (
      NON_SECRET_VALUE.test(String(value ?? '').trim()) ? m : `<${tag}>[REDACTED:credential-value]</${tag}>`
    ),
  },
];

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
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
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
