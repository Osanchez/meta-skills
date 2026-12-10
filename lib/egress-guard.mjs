/**
 * egress-guard.mjs — the last line of defense before any byte reaches a model.
 *
 * redact.mjs's verify pass already re-checks its own output against the same rule table.
 * This module is deliberately a SECOND, independently-implemented technique — a keyword-
 * proximity + Shannon-entropy scan for high-randomness tokens — so a bug in the rule table
 * doesn't silently clear both checks at once. It runs the rule-table check too (cheap, and a
 * real independent-layers design doesn't skip the known-good check just because it also adds
 * a new one), but the entropy scan is what catches shapes the regexes don't anticipate.
 */

import { verifyNoCredentials } from './redact.mjs';

export class EgressBlockedError extends Error {
  constructor(reasons) {
    super(`egress blocked: ${reasons.join(', ')}`);
    this.name = 'EgressBlockedError';
    this.reasons = reasons;
  }
}

/**
 * A secret-shaped keyword, matched as a WORD rather than a substring.
 *
 * The naive substring version matched `auth` inside "authoring" — so every authoring candidate
 * blocked itself: its cluster id reads `authoring::dev-tools::Bash+Edit+Skill+Write`, where
 * "authoring" supplied the keyword and the `+`-joined tool list supplied a 21-character
 * high-entropy token. It also matched `key` in "keyboard" and `pwd` in `$(pwd)`.
 *
 * The boundary is deliberately "not adjacent to another LETTER" rather than `\b`: `\b` would fail on
 * `GH_TOKEN`, because `_` is a word character, and that is exactly the shape worth catching.
 */
const SECRET_KEYWORD_RE = /(?:^|[^A-Za-z])(key|token|secret|password|passwd|pwd|credential|creds|auth|authn|authz|authorization|bearer)(?![A-Za-z])/i;
const HIGH_ENTROPY_TOKEN_RE = /[A-Za-z0-9+/_=.-]{20,}/g;

/**
 * An ALL-CAPS identifier containing at least one underscore — i.e. an environment variable NAME,
 * not a value. These are excluded from the entropy scan because a run of them scores above the
 * entropy threshold (`METASKILLS_STORAGE_BACKEND` is 3.93 bits/char) and any session that merely
 * LISTS env var names near the word "token" was blocked from egress entirely. That is not
 * hypothetical: it blocked every authoring attempt on a session that printed env var names.
 *
 * The underscore requirement is what keeps this safe. Real credentials are mixed-case or contain
 * non-identifier characters, and the shapes that are all-caps WITHOUT underscores — an AWS access
 * key id like AKIAIOSFODNN7EXAMPLE — still fall through to the entropy check. `KEY=value`
 * assignments remain covered independently by the rule table in redact-rules.mjs.
 */
/**
 * A filesystem path, URL fragment, or filename. The leading `\/*` matters: a redacted request line
 * leaves `//api.example.test/v1` sitting next to the word "Bearer", which is high-entropy and would
 * otherwise be flagged as a secret in text that has already been scrubbed.
 *
 * A filesystem path or filename. These are excluded from the entropy scan because in captured shell
 * sessions almost every long `[A-Za-z0-9+/_=.-]{20,}` run IS a path, and the "secret keyword" near it
 * is routinely innocent: `cd $(pwd); python -m pytest tests/…/test_x.py` matches on the shell builtin
 * `pwd`, and a directory listing containing `super_secret.json` matches on `secret` inside a
 * filename. Both blocked real authoring runs outright.
 *
 * The shapes this must NOT exclude, and does not: a GitHub PAT (`ghp_…`, no slash, no extension), an
 * AWS access key id (`AKIA…`), a JWT (dot-separated but its final segment is far longer than an
 * extension), and base64 (contains `+` or `=`, which are not path characters here).
 */
const PATH_LIKE_RE = /^\/*(?:[\w.-]+\/)+[\w.-]*$|^[\w-]+(?:\.[\w-]+)*\.[a-z]{1,5}$/i;

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

/**
 * Three shapes that are ordinary WEB-DEVELOPMENT vocabulary and can never be a credential.
 *
 * Measured: the first authoring attempt on a web-app frontend cluster was refused with
 * `entropy-near-keyword:6`, and all six findings were these — a CamelCase identifier run after
 * `from '@/stores/auth'; import`, `application/vnd.github+json` after
 * `Authorization: token $TOKEN" -H "Accept:`, and the PrimeVue CSS classes `.p-autocomplete-token`
 * and `.p-autocomplete-input-token`, where the word `token` is part of the class name itself. The
 * words `auth` and `token` are unavoidable in this codebase, so every frontend session would have
 * been unauthorable.
 *
 * These are exclusions of BENIGN FORMS, not a relaxation of the entropy bar — the threshold, the
 * long-hex rule, the keyword window and the redact-rules table are all untouched. Each shape is
 * chosen so that no real credential can wear it:
 *
 *  - `CAMEL_WORDS_RE` requires two or more Capitalized runs of ≥2 lowercase letters and NO digits.
 *    Generated secrets are not sequences of English-shaped words.
 *  - `MEDIA_TYPE_RE` is `type/subtype` in lower case with only `.+-` — an RFC 6838 media type.
 *    A `/` already rules out a PAT or an AWS key id; the lower-case-only rule rules out base64.
 *  - `KEBAB_IDENT_RE` is a CSS SELECTOR SEGMENT: an optional lower-case element name followed by one
 *    or more `.class` / `#id` parts, each kebab-case. It requires at least one `.` or `#`, which is
 *    what keeps a hex digest, a UUID and a bare random token out of it — those have no selector
 *    punctuation and stay fully in scope, as does anything with an upper-case letter, `+`, `/` or
 *    `=`. Widened from a single leading `.` after a real miss: the first fix still tripped on
 *    `ul.p-autocomplete-multiple-container`, an element-plus-class selector.
 */
const CAMEL_WORDS_RE = /^(?:[A-Z][a-z]{2,}){2,}$/;
const MEDIA_TYPE_RE = /^[a-z]+\/[a-z0-9]+(?:[.+-][a-z0-9]+)*$/;
const KEBAB_IDENT_RE = /^(?:[a-z][a-z0-9]*)?(?:[.#][a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)+$/;

/**
 * Four more shapes, all CODE IDENTIFIERS, added after the auto-draft pipeline stalled on them.
 *
 * Measured 2026-09-17: every auto-drafted candidate since 2026-08-29 had failed with
 * `entropy-near-keyword`, and the offending tokens were Django vocabulary from web-app sessions —
 * `probev2_auth_protocol`, `privacy_protocol_password`, `models.PositiveIntegerField`,
 * `"billing_ledger"."priv_key"`, `on_delete=models.CASCADE` after
 * `verbose_name=_("Passphrase")`. The keyword beside each one IS the field's name; the value had
 * already been redacted, and the rule table was clean on every prompt. Because the scheduler keyed
 * "already drafted" on the failed candidate, each cluster was refused once and never retried, so
 * the library silently stopped growing.
 *
 *  - `SNAKE_IDENT_RE`  lower-case snake_case, two or more segments, each a run of letters with at
 *    most TWO trailing digits (`probev2` yes, `a1b2c3d4` no). A generated secret is digit-dense.
 *  - `DOTTED_IDENT_RE` a dotted attribute chain with NO digits anywhere (`models.PROTECT`,
 *    `tests.factories.seed_password`). A JWT is dotted but its segments carry digits.
 *  - `KWARG_DOTTED_RE` `name=` followed by such a chain of at least two segments. `key=<value>` is
 *    NOT covered here — that stays with `rule:keyword-value-assignment` and the entropy bar.
 *  - `PATH_EQUALS_RE`  a slash path ending in a file extension then `=`: what the redactor leaves
 *    after `path=[REDACTED:…]`. Base64 has no `.py`-shaped tail before its padding.
 */
const SNAKE_IDENT_RE = /^[a-z]{2,}[0-9]{0,2}(?:_[a-z]{1,}[0-9]{0,2})+$/;
/** lowerCamelCase with no digits — `leaseRowsForKey` beside `:key=`. Same argument as
 *  CAMEL_WORDS_RE: a generated secret is not a run of English-shaped words. */
const LOWER_CAMEL_RE = /^[a-z]{2,}(?:[A-Z][a-z]{2,})+$/;
const DOTTED_IDENT_RE = /^[A-Za-z_]+(?:\.[A-Za-z_]+)+$/;
const KWARG_DOTTED_RE = /^[a-z][a-z0-9_]*=[A-Za-z_]+(?:\.[A-Za-z_]+)+$/;
const PATH_EQUALS_RE = /^\/*(?:[\w.-]+\/)+[\w-]+\.[a-z]{1,5}=$/;

/** Benign by shape — see the block comments above. Never widened without a test proving a real
 *  credential of the same length still trips the guard. */
function isBenignDevToken(token) {
  return CAMEL_WORDS_RE.test(token) || MEDIA_TYPE_RE.test(token) || KEBAB_IDENT_RE.test(token)
    || SNAKE_IDENT_RE.test(token) || LOWER_CAMEL_RE.test(token) || DOTTED_IDENT_RE.test(token)
    || KWARG_DOTTED_RE.test(token) || PATH_EQUALS_RE.test(token);
}
const KEYWORD_PROXIMITY_WINDOW = 40;
const ENTROPY_THRESHOLD_BITS_PER_CHAR = 3.5;

/**
 * A long single-case hex run — an API key, session id, or raw digest.
 *
 * This exists because the entropy threshold cannot see them. Hex draws from 16 symbols, so its
 * theoretical maximum is 4.0 bits/char, and a finite sample scatters below that: measured over
 * 20,000 random 48-char tokens from `randomBytes(24).toString('hex')`, **0.93% fall under the 3.5
 * threshold** and were passed as safe. That is not a rounding error on a security check — roughly
 * one real secret in a hundred walked through the guard.
 *
 * Shape is the right test here rather than randomness: at 32+ characters of pure hex next to a
 * secret keyword, there is no benign reading. Deliberately requires a SINGLE case, so it matches
 * machine-generated hex and not prose or mixed-case identifiers, and 32+ so it does not fire on a
 * short colour code or a truncated id.
 */
const LONG_HEX_RE = /^(?:[0-9a-f]{32,}|[0-9A-F]{32,})$/;

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Find long, high-randomness tokens that appear near a secret-shaped keyword — a broader
 *  catch-all than the exact `KEY=value` regex in redact-rules.mjs (e.g. unusual separators,
 *  multi-line YAML, quoting the rule table doesn't anticipate). Returns match count only. */
export function findHighEntropySecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return { found: false, count: 0 };
  // Session data reaches here JSON-serialized, so newlines are the two characters \ and n. Without
  // normalizing them the "n" glues onto the next word and a clean identifier arrives as
  // `nMETASKILLS_STORAGE_BACKEND`, defeating any shape-based exclusion below.
  const normalized = text.replace(/\\[nrt]/g, ' ');
  let count = 0;
  for (const match of normalized.matchAll(HIGH_ENTROPY_TOKEN_RE)) {
    const token = match[0];
    if (ENV_VAR_NAME_RE.test(token)) continue;
    if (PATH_LIKE_RE.test(token)) continue;
    if (isBenignDevToken(token)) continue;
    // Shape OR randomness. A long hex run is a secret by construction and must not have to clear an
    // entropy bar it can only just reach — see LONG_HEX_RE for the measured miss rate that forced
    // this. Everything else still has to look random.
    if (!LONG_HEX_RE.test(token) && shannonEntropy(token) < ENTROPY_THRESHOLD_BITS_PER_CHAR) continue;
    const start = Math.max(0, match.index - KEYWORD_PROXIMITY_WINDOW);
    const context = normalized.slice(start, match.index);
    if (SECRET_KEYWORD_RE.test(context)) count += 1;
  }
  return { found: count > 0, count };
}

/**
 * Throws EgressBlockedError if `text` (about to be sent to a model in full — commands, diffs,
 * and procedures egress by design) still contains a credential-shaped or high-entropy-near-
 * keyword string. Call this immediately before every model request is sent.
 */
export function assertEgressSafe(text) {
  const reasons = [];

  const ruleCheck = verifyNoCredentials(text);
  if (!ruleCheck.clean) reasons.push(...ruleCheck.findings.map((id) => `rule:${id}`));

  const entropyCheck = findHighEntropySecrets(text);
  if (entropyCheck.found) reasons.push(`entropy-near-keyword:${entropyCheck.count}`);

  if (reasons.length > 0) throw new EgressBlockedError(reasons);
}

/** Non-throwing variant for callers that want a verdict rather than an exception (e.g. UI
 *  preview / a dry-run check before authoring). */
export function checkEgressSafe(text) {
  try {
    assertEgressSafe(text);
    return { safe: true, reasons: [] };
  } catch (err) {
    if (err instanceof EgressBlockedError) return { safe: false, reasons: err.reasons };
    throw err;
  }
}
