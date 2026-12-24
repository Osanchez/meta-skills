# Secret detection — the redaction classifier

The catalog of what the capture plane scrubs before any session is stored or sent to a model, and
*why each rule is drawn where it is*. The rules themselves live as data in
[`lib/redact-rules.mjs`](../lib/redact-rules.mjs); this document is the reference to read, extend,
and reason about them.

## Threat model (deliberately modest)

A developer should never paste a live key into an AI session in the first place. This layer is
**defense in depth**, not the primary control — so it favors **high precision over exhaustive
recall**. It is far better to keep a git sha and a shell command intact (the signal the pipeline
learns from) than to shred every random-looking string and both leak nothing *and* teach nothing.
The scope is narrow on purpose: **secrets, keys, tokens, passwords, and identity/PII** — never
source code, commands, or diffs.

## Two severities

| Severity | Meaning | On a leftover match |
|---|---|---|
| **credential** | precise, structural — a real key shape | **fail-closed**: `verifyNoCredentials` re-scans the *redacted* output for these; any leftover **drops the whole step/session**, content never emitted half-scrubbed |
| **identity** | best-effort PII + fuzzy heuristics | scrubbed in place, but a miss does **not** force a drop (lower stakes, and heuristics can misfire) |

`redactText` applies every rule in table order; `verifyNoCredentials` gates only on the credential
rules. Order matters: specific/structural rules run before the broad `keyword=value` catch-all and
before the entropy backstop, so a precise rule consumes its text first.

Both first remove what a reader never sees: terminal colour codes, NULs (UTF-16 read as text) and
zero-width characters. One of those inside a key or its name would hide it from every rule.

Every rule takes linear time. Capture runs inside the web process, so a crafted output must not be able
to stop it: any repeated token, 262,144 characters long, is recorded in under a second. Longer strings
are replaced by `[omitted: N characters]` when a session is scanned.

## Credential rules (fail-closed)

| id | catches | example → |
|---|---|---|
| `private-key-block` | PEM and PGP private key blocks, also with the BEGIN or END line missing, with line numbers, in a diff, or with escaped newlines | `-----BEGIN … PRIVATE KEY----- … -----END …-----` → `[REDACTED:private-key-block]` |
| `jwt` | JWT (`eyJ` header.payload.signature) | `eyJhbGci….eyJzdWIi….sig` → `[REDACTED:jwt]` |
| `aws-access-key-id` | AWS key id | `AKIAIOSFODNN7EXAMPLE` → `[REDACTED:aws-access-key-id]` |
| `github-token` | PAT/OAuth/server/refresh + fine-grained | `ghp_…`, `github_pat_…` → `[REDACTED:github-token]` |
| `slack-token` | Slack tokens | `xoxb-…`, `xapp-…` → `[REDACTED:slack-token]` |
| `google-api-key` | Google API keys, OAuth client secrets and access tokens | `AIza…(35)`, `AQ.…`, `GOCSPX-…`, `ya29.…` → `[REDACTED:google-api-key]` |
| `stripe-key` | Stripe secret/restricted | `sk_live_…`, `rk_test_…` → `[REDACTED:stripe-key]` |
| `sk-api-key` | OpenAI, Anthropic, OpenRouter, ElevenLabs, Tripo, Hugging Face | `sk-…`, `sk-ant-…`, `sk-or-…`, `sk_…(32+)`, `tsk_…`, `hf_…` → `[REDACTED:api-key]` |
| `npm-token` | npm access token | `npm_…(36)` → `[REDACTED:npm-token]` |
| `vendor-token-other` | GitLab and DigitalOcean tokens | `glpat-…`, `dop_v1_…` → `[REDACTED:vendor-token]` |
| `url-embedded-credentials` | `scheme://user:pass@host`, also with no user | → `scheme://[REDACTED:url-user]:[REDACTED:url-pass]@` |
| `bearer-token` | `Bearer …`, and `Authorization:` with `Basic` or `Token` | → `Bearer [REDACTED:bearer-token]` |
| `env-line-value` | a whole `UPPER_KEY=value` line, up to the line end, so `;` or `&` in the value is included | `DB_PASSWORD=a;b` → `DB_PASSWORD=[REDACTED:credential-value]` |
| `keyword-value-assignment` | `keyword=value`/`keyword: value` where the keyword names a secret (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `ACCESS_KEY`, `CLIENT_SECRET`, …) | `API_TOKEN=s3cr3t` → `API_TOKEN=[REDACTED:credential-value]` |
| `secret-name-value-pair` | a name and its value in two fields, in JSON or YAML | `{"name": "DB_PASSWORD", "value": "…"}` |
| `secret-flag-value` | a flag that names a secret, and the next argument | `--password x`, `["--password", "x"]` |
| `secret-xml-element` | an element named for a secret; with no closing tag, the rest of the line, up to 8,192 characters | `<password>x</password>` |
| `user-password-argument` | the password in `-u name:password` and `--user` | `curl -u me:x` |
| `password-argument` | a short password flag of a known command | `docker login -p x`, `sshpass -p x`, `mysql -px`, `redis-cli -a x`, `gh secret set N --body x` |
| `authorization-value` | an `Authorization` header with another scheme, or none | `Authorization: Key x` |
| `cookie-header` | the value of `Cookie` and `Set-Cookie` | `Cookie: sid=x` |
| `auth-field` | `_auth` in `.npmrc`, `"auth"` in a docker config, `"pass"` in JSON | `{"auth": "x"}` |
| `auth-pair` | the second of two literals given as credentials | `auth=("me", "x")` |
| `env-key-value` | an upper-case name ending in `_KEY`, `_PAT`, `_PASS`, `_AUTH` or `_DSN`, when the value holds a digit; not `PUBLIC_`, `PRIMARY_`, `FOREIGN_`, `CACHE_`, `SORT_` or `PARTITION_KEY` | `OPENAI_KEY=x1…` |
| `space-separated-value` | netrc, Dockerfile `ENV`, `config set` | `ENV DB_PASSWORD x` |
| `pgpass-line` | a whole `.pgpass` line | `host:5432:db:me:x` |
| `url-user-token` | a token of 20 or more characters as the user of a URL | `https://x@host/` |
| `signed-url` | the signature of a signed URL, a Slack webhook | `?X-Amz-Signature=x` |
| `encoded-assignment` | a name and value with encoded quotes or separator | `\u0022token\u0022:\u0022x\u0022`, `&quot;token&quot;:&quot;x&quot;`, `token%3Dx` |
| `secret-in-code` | a literal for a secret name: typed, indexed, a call argument or a fallback | `env["API_KEY"] = "x"`, `process.env.API_KEY \|\| "x"` |
| `shell-default` | the default of a shell variable | `${API_KEY:-x}` |
| `yaml-block-value` | a YAML block scalar, every line of it | `password: \|` and the lines below |

A quoted value is replaced whole: escaped quotes do not end it, and without a closing quote it runs to
the end of the line. A vendor key is also found right after an escape sequence (`\n`), a colour code or `_`, and
the long exact forms even right after a word (`Keysk-ant-…`).

Vendor-prefixed rules are the highest-value, lowest-false-positive additions: a real prefix
(`ghp_`, `xoxb-`, `AIza`, `sk-`, `npm_`) plus a length floor is unambiguous. This is the same
prefix-anchored approach public scanners (gitleaks, trufflehog, GitHub secret scanning) rely on.

## Identity rules (best-effort)

| id | catches | notes |
|---|---|---|
| `uuid` | RFC-4122 UUID | sometimes a session/resource token; scrubbed, not dropped |
| `email` | email addresses | PII |
| `home-dir-absolute-path` | `/home/<user>/…`, `/Users/<user>/…` | scrubs the **username** segment only, keeps the rest of the path |
| `high-entropy-token` | a bare random-looking key the precise rules missed | the entropy backstop — see below |

### The entropy backstop

For a bare token with **no keyword and no known prefix**, `looksHighEntropy()` decides. The
discriminator is the **longest unbroken alphanumeric run**: a real key is one long random run
(`Zk9xQ2vB7nL4pR8sT1wY6uH3jD5fG0aC`); a descriptive identifier is many short runs joined by
separators. The check evaluates that core run, not the separator-laden whole:

- longest `[A-Za-z0-9]` run **≥ 24**
- that run mixes **UPPER + lower + digit** (≥ 3 character classes)
- **Shannon entropy ≥ 3.5** bits/char on the run

Together these exclude the things that *look* random but aren't secrets and are worth keeping —

- **git shas / hex hashes** — lowercase hex only (2 classes) → kept
- **UUIDs** — lowercase hex + hyphens → handled by the `uuid` rule, not this one
- **descriptive identifiers** — `test_A1_repro_sample_requester_email…`, `PROJ-10003-ui-01-long-name-rejected`, `NightlySync-1-1785514437924-stdout`: many short runs, longest < 24 → kept (this is exactly the signal the pipeline learns from)
- **shell commands, paths, prose** → kept

It is **identity** severity: a hit is scrubbed, but because the heuristic can still misfire (e.g. a
long base64 blob in a command), a miss never forces a session drop. The precise credential rules do
the fail-closed work; this is only a backstop.

## Structured data

A tool's input is JSON, so names and values can be separate fields. Everything below a secret-named key
is replaced, whether it is a string, a list or an object, except what describes it (`type`,
`description`, ...). The same goes for `{name, value}` pairs and for the argument after `--password`.
Object keys get the identity rules; a credential in a key drops the step. When a session is scanned, a list
or object keeps its first 2,000 entries and a note says how many were left out.

A step that names a denied file in any path field, alone or in a list, is dropped unread. The list is
`.ai-shared/context/sensitive-paths.yaml` in the skill library, or the shipped one when the library has
none. Case is ignored, and `**/.env` also matches a relative `.env`.

A session id must match `^[\w.:-]{1,200}$`. Any other id is refused, and is not logged.

## Accepted limits

These are stored as they are. Closing them would mean redacting ordinary sentences and links.

- A secret described in prose: `the password is hunter2`.
- A password in the message after the one that names it.
- A URL password with a raw `/` in it, which is not a valid URL (it must be written `%2F`).
- A secret with no known shape and no name beside it, below the entropy backstop's threshold.
- An unquoted env value with spaces in it: only the part before the first space goes.
- An unquoted value that starts with `[` or `{`, and a quoted one joined from parts (`"a" + "b"`, `'a'\''b'`).
- A name and its value in two columns: a markdown table, or separated by a tab.
- A YAML block scalar inside a JSON string, where its line ends are the two characters `\n`.
- An XML element with no closing tag, right after a letter or digit.
- An unquoted value outside an env line ends at a space, a quote, or one of `, ; & < > ) } ]` and `\`.

## What is intentionally NOT redacted

- Source code, shell commands, diffs — the procedure the authoring loop learns from.
- git commit shas, content hashes — not secrets, and useful signal.
- Anything below the entropy floor or with < 3 character classes.

Redacting these would trade a real capability loss for no security gain, since they aren't secrets.

## Adding a detector

1. Prefer a **precise, prefix-anchored `credential` rule** — highest value, near-zero false
   positives, and it gets the fail-closed guarantee for free.
2. Reach for a fuzzy/`identity` heuristic only when there is no stable prefix, and keep it narrow.
3. Add a fixture to `tests/corpus.mjs` (flows through "every credential fixture is fully cleaned")
   and a false-positive assertion to `tests/redact.test.mjs` proving a legitimate lookalike survives.
4. Update the tables above.

**Verify the instrument, both ways:** a new rule must redact a real example *and* leave a known
benign lookalike intact. A detector that fires on everything is as useless as one that fires on
nothing.
