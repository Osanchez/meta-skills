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

## Credential rules (fail-closed)

| id | catches | example → |
|---|---|---|
| `private-key-block` | PEM private key blocks | `-----BEGIN … PRIVATE KEY----- … -----END …-----` → `[REDACTED:private-key-block]` |
| `jwt` | JWT (`eyJ` header.payload.signature) | `eyJhbGci….eyJzdWIi….sig` → `[REDACTED:jwt]` |
| `aws-access-key-id` | AWS key id | `AKIAIOSFODNN7EXAMPLE` → `[REDACTED:aws-access-key-id]` |
| `github-token` | PAT/OAuth/server/refresh + fine-grained | `ghp_…`, `github_pat_…` → `[REDACTED:github-token]` |
| `slack-token` | Slack tokens | `xoxb-…` → `[REDACTED:slack-token]` |
| `google-api-key` | Google API key | `AIza…(35)` → `[REDACTED:google-api-key]` |
| `stripe-key` | Stripe secret/restricted | `sk_live_…`, `rk_test_…` → `[REDACTED:stripe-key]` |
| `sk-api-key` | OpenAI / Anthropic style | `sk-…`, `sk-ant-…`, `sk-proj-…` → `[REDACTED:api-key]` |
| `npm-token` | npm access token | `npm_…(36)` → `[REDACTED:npm-token]` |
| `url-embedded-credentials` | `scheme://user:pass@host` | → `scheme://[REDACTED:url-user]:[REDACTED:url-pass]@` |
| `bearer-token` | `Authorization: Bearer …` | → `Bearer [REDACTED:bearer-token]` |
| `keyword-value-assignment` | `keyword=value`/`keyword: value` where the keyword names a secret (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `ACCESS_KEY`, `CLIENT_SECRET`, …) | `API_TOKEN=s3cr3t` → `API_TOKEN=[REDACTED:credential-value]` |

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
