/**
 * redact.mjs — apply the rule table, then VERIFY the output before trusting it.
 *
 * Fail-closed contract: redactStep() never returns partially-scrubbed content it isn't
 * confident in. If the verify pass still finds a credential-shaped string in the redacted
 * output, the step is dropped wholesale and only the drop *reason* is recorded — never the
 * content that triggered it.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CREDENTIAL_RULES, IDENTITY_RULES, KEY_SHAPE_RULES, ALL_RULES, isSecretKey, isSecretFlag, isInertSecretValue, looksHighEntropy,
} from './redact-rules.mjs';
import { APP_ROOT, REPO_ROOT, SENSITIVE_PATHS_YAML } from './paths.mjs';
import { parseSimpleYaml } from '../tooling/config.mjs';

/** The list every new library starts with, used when the configured library has none of its own. */
const SHIPPED_PATHS_YAML = join(APP_ROOT, 'templates', 'library', '.ai-shared', 'context', 'sensitive-paths.yaml');

let denyGlobsCache = null;
let denyPatternsCache = null;

/** The deny list in one file, or null when there is no readable list in it. */
export function readDenyGlobs(path) {
  try {
    const { deny } = parseSimpleYaml(readFileSync(path, 'utf8'));
    return Array.isArray(deny) ? deny : null;
  } catch { return null; }
}

/** Deny globs from .ai-shared/context/sensitive-paths.yaml — reused as the drop list for any
 *  tool_input path that names a file we must never even attempt to redact and store. A library without
 *  the list gets the shipped one: no list must never mean that every path is allowed. */
export function loadDenyGlobs() {
  denyGlobsCache ??= readDenyGlobs(SENSITIVE_PATHS_YAML) ?? readDenyGlobs(SHIPPED_PATHS_YAML);
  if (!denyGlobsCache) throw new Error('no sensitive-paths list could be read');
  return denyGlobsCache;
}

/** Minimal glob match sufficient for the "**\/name" / "**\/*.ext" / "**\/dir/**" shapes used
 *  in sensitive-paths.yaml. Not a general-purpose glob engine. A leading "**\/" also matches no folder
 *  at all (a relative `.env`), and case is ignored, as it is by the file systems of macOS and Windows. */
export function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/^\*\*\//, '\x00ANYDIR\x00')
    .replace(/\*\*/g, '\x00DOUBLESTAR\x00')
    .replace(/\*/g, '[^/]*')
    .replace(/\x00DOUBLESTAR\x00/g, '.*')
    .replace('\x00ANYDIR\x00', '(?:.*/)?');
  return new RegExp(`^${escaped}$`, 'i');
}

export function isDeniedPath(path) {
  if (!path) return false;
  denyPatternsCache ??= loadDenyGlobs().map(globToRegExp);
  const normalized = String(path).replace(/\\/g, '/');
  return denyPatternsCache.some((re) => re.test(normalized));
}

/** Input fields that name a file, whatever the tool calls them. */
const PATH_FIELD = /^(?:(?:file|notebook|absolute|relative|source|target)_?)?paths?$|^files?$|^file_?names?$|^uris?$/i;

/** Does any path field of a tool's input, one path or a list of them, name a denied file? */
function namesDeniedPath(value, isPath = false, depth = 0) {
  if (typeof value === 'string') return isPath && isDeniedPath(value);
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.some((v) => namesDeniedPath(v, isPath, depth + 1));
  return Object.entries(value).some(([k, v]) => namesDeniedPath(v, PATH_FIELD.test(k), depth + 1));
}

/** Terminal escape sequences, NULs (UTF-16 read as text), and zero-width or direction characters. A
 *  person never sees them, but one inside a key or its name hides it from every rule. */
const INVISIBLE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]{0,2048}(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|[\x00\x1b\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
const stripInvisible = (text) => text.replace(INVISIBLE, '');

/** Apply every rule once, in table order, to a single string. Returns the redacted text and
 *  which rule ids fired (counts only — never the matched substrings). */
export function redactText(text, rules = ALL_RULES) {
  if (typeof text !== 'string' || text.length === 0) return { text, hits: [] };
  let out = text;
  const hits = [];
  const apply = (rule) => {
    let count = 0;
    out = out.replace(rule.pattern, (...args) => {
      count += 1;
      return rule.replace(...args);
    });
    if (count > 0) hits.push({ id: rule.id, severity: rule.severity, count });
  };
  // Without the colour code between them, a key would read as the end of the word before it.
  if (stripInvisible(text) !== text) rules.filter((r) => KEY_SHAPE_RULES.includes(r)).forEach(apply);
  out = stripInvisible(out);
  rules.forEach(apply);
  return { text: out, hits };
}

/** The fail-closed check: re-scan already-redacted text for credential-shaped leftovers.
 *  Uses only CREDENTIAL_RULES — identity rules are best-effort and don't gate a drop. */
export function verifyNoCredentials(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return { clean: true, findings: [] };
  const visible = stripInvisible(raw);
  const findings = [];
  const passes = CREDENTIAL_RULES.map((rule) => [rule, visible]);
  if (visible !== raw) passes.push(...KEY_SHAPE_RULES.map((rule) => [rule, raw]));
  for (const [rule, text] of passes) {
    // A finding is a match redaction would CHANGE. A bare `pattern.test()` also fired on the values
    // a rule deliberately keeps (`"tokenConfigured": false`, `password: $DB_PASS`, a token count),
    // so verify disagreed with redaction and dropped whole steps over values nobody would redact.
    // Measured: that and JSON escapes were nearly every verify-failed step in the store.
    //
    // rule.pattern is a shared, module-level /g-flagged RegExp; a stale lastIndex from a prior
    // call would make this start mid-string and miss an earlier match. Reset before every use —
    // this function must never be stateful across calls.
    rule.pattern.lastIndex = 0;
    let m;
    while ((m = rule.pattern.exec(text)) !== null) {
      if (m[0].length === 0) { rule.pattern.lastIndex += 1; continue; }
      if (rule.replace(...m, m.index, text) !== m[0]) { findings.push(rule.id); break; }
    }
    rule.pattern.lastIndex = 0;
  }
  return { clean: findings.length === 0, findings: [...new Set(findings)] };
}

// `task` is the context_resolve argument — free-form text a developer's prompt flows into, so it
// gets the same treatment as a Bash command rather than being stored verbatim.
//
// KEPT ONLY AS DOCUMENTATION of the fields that carry free text. Redaction no longer consults a
// whitelist — see redactDeep below for why a whitelist was unsafe here.
const TOOL_INPUT_TEXT_FIELDS = ['command', 'file_path', 'path', 'content', 'new_string', 'old_string', 'notebook_path', 'task'];
const TOOL_RESPONSE_TEXT_FIELDS = ['stdout', 'stderr'];

/** Recursion bound. Captured steps are shallow; anything deeper is malformed or hostile, and an
 *  unbounded walk over attacker-shaped JSON is its own problem. Content below the cut is left
 *  UNREDACTED, which the verify pass then catches — the step drops rather than leaking. */
const MAX_DEPTH = 12;

const MASKED = '[REDACTED:credential-value]';
const SECRET_HIT = Object.freeze({ id: 'keyword-value-assignment', severity: 'credential', count: 1 });
const NAME_FIELD = /^(?:name|key|header|variable)$/i;
const VALUE_FIELD = /^(?:value|val|content|default)$/i;
/** Names the text rules treat as secret only together with a value. */
const PAIR_KEY = /^(?:_?auth|pass|(?:set-)?cookie)$|_(?:KEY|PAT|PASS|AUTH|DSN)$/i;
/** Under a secret-named key, what a schema or a form says ABOUT the secret: {password: {type: 'string'}}. */
const DESCRIBES = /^(?:type|format|title|label|name|description|placeholder|required)$/i;

/** An object key with identity data removed. Two keys that become the same both stay. */
function safeKey(key, out, suffixes) {
  const base = redactText(key, IDENTITY_RULES).text;
  if (!Object.hasOwn(out, base)) return base;
  let n = suffixes.get(base) ?? 1;
  let next;
  do { n += 1; next = `${base} (${n})`; } while (Object.hasOwn(out, next));
  suffixes.set(base, n);
  return next;
}

/**
 * Redact every string anywhere in a value, at any depth.
 *
 * Why not a field whitelist: redaction used to scrub 10 named fields while `verifyNoCredentials`
 * scanned `JSON.stringify(wholeStep)`. Anything credential-shaped in an unlisted field could never
 * be redacted, so verify found it every time and the whole step was dropped. Measured on the real
 * log: 123 of 244 drops were `verify-failed`, 117 of those on one rule — and the fields doing it
 * are ordinary, high-traffic ones the whitelist simply never named (Edit's response carries
 * `originalFile`, the entire pre-edit file, plus `structuredPatch`; Write's carries `content`).
 * The same secret was redacted correctly in `command` and destroyed the step from `originalFile`.
 *
 * Dropping is a real cost — a dropped step is a hole in the trace the pipeline learns from — and it
 * bought nothing here: the content was equally scrubbed either way, one path just never tried.
 * Redacting everything makes coverage equal to what verify checks, which is the only relation
 * between the two that is safe.
 *
 * A KEY gets the identity rules only: an email address or a home folder in a key is rewritten, while a
 * credential there is left for the verify pass, which drops the step.
 *
 * `secret` marks everything below a secret-named key: `{password: {value: 'x'}}` and `{tokens_secret:
 * ['x']}` hold the secret as surely as `{password: 'x'}` does.
 */
export function redactDeep(value, depth = 0, secret = false) {
  if (secret && (typeof value === 'string' || typeof value === 'number') && !isInertSecretValue('', value)) {
    return { value: MASKED, hits: [SECRET_HIT] };
  }
  if (typeof value === 'string') {
    const { text, hits } = redactText(value);
    return { value: text, hits };
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') {
    return { value, hits: [] };
  }
  const hits = [];
  if (Array.isArray(value)) {
    const out = value.map((v, i) => {
      // ['--password', 'x']: the flag names the string after it, unless that is another flag.
      const flagged = typeof value[i - 1] === 'string' && isSecretFlag(value[i - 1]) && !String(v).startsWith('-');
      const r = redactDeep(v, depth + 1, secret || flagged);
      hits.push(...r.hits);
      return r.value;
    });
    return { value: out, hits };
  }
  const out = {};
  const entries = Object.entries(value);
  // {name: 'DB_PASSWORD', value: 'x'}: one field names the secret, the other holds it.
  const named = entries.some(([k, v]) => NAME_FIELD.test(k) && typeof v === 'string' && isSecretKey(v));
  const suffixes = new Map();
  for (const [k, v] of entries) {
    const key = safeKey(k, out, suffixes);
    // A value under a secret-named KEY is the secret, whatever it looks like: replaced in place.
    if ((typeof v === 'string' || typeof v === 'number') && isSecretKey(k) && !isInertSecretValue(k, v)) {
      out[key] = MASKED;
      hits.push(SECRET_HIT);
      continue;
    }
    const below = v !== null && typeof v === 'object' && isSecretKey(k);
    const r = redactDeep(v, depth + 1, below || (secret && !DESCRIBES.test(k)) || (named && VALUE_FIELD.test(k)));
    hits.push(...r.hits);
    // Some names make a value a secret only in part of its forms (`pass`, `auth`, `OPENAI_KEY`). The check
    // reads the pair as JSON, so ask it the same way here: masked now, or the whole step is dropped later.
    const pairDirty = typeof r.value === 'string' && PAIR_KEY.test(k) && !verifyNoCredentials(JSON.stringify({ [k]: r.value })).clean;
    if (pairDirty) hits.push(SECRET_HIT);
    out[key] = pairDirty ? MASKED : r.value;
  }
  return { value: out, hits };
}

/**
 * Redact one captured PostToolUse-shaped step. Returns either:
 *   { dropped: false, step: <redacted step>, hits: [...] }
 *   { dropped: true, reason: 'denied-path'|'verify-failed', ruleIds?: string[] }
 * Never returns partially-redacted content alongside a drop.
 */
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** `toolu_…`, `call_…`: a provider's id says what it is. A bare random string might be anything. */
const ID_PREFIX = /^[a-z]{2,16}[_-]/;

export function redactStep(step) {
  if (namesDeniedPath(step?.tool_input)) {
    return { dropped: true, reason: 'denied-path' };
  }

  // Every string in the step, not a named subset — see redactDeep. `tool_name`/`tool_use_id` and
  // other identifiers pass through untouched because no rule matches them.
  const { value: redactedStep, hits } = redactDeep(step);

  // The tool-use id is minted by the model provider, never typed by a person, and it is the ONLY key
  // that joins a captured step back to its transcript turn (transcript-turns.mjs). Kiro-over-Bedrock
  // ids (`toolu_bdrk_01…`) read as a high-entropy token, so every Kiro step captured from 2026-09-03
  // on was stored as `[REDACTED:high-entropy-token]`: 18 of 40 Kiro sessions lost their prompts and
  // their agent text to it. Restored verbatim when it has an id's shape. The verify below still
  // scans it: an id is not credential-shaped, and if one ever were, the step should drop. A random
  // string with no prefix is replaced by its hash, which still tells one step from another.
  const id = step?.tool_use_id;
  if (typeof id === 'string' && TOOL_USE_ID.test(id)) {
    redactedStep.tool_use_id = looksHighEntropy(id) && !ID_PREFIX.test(id)
      ? `id-${createHash('sha256').update(id).digest('hex').slice(0, 16)}` : id;
  }

  const verify = verifyNoCredentials(JSON.stringify(redactedStep));
  if (!verify.clean) {
    return { dropped: true, reason: 'verify-failed', ruleIds: verify.findings };
  }

  return { dropped: false, step: redactedStep, hits };
}

/** Rewrite an absolute path under REPO_ROOT to a repo-relative one; leaves other absolute
 *  paths for the identity rule (home-dir scrub) to handle. */
export function toRepoRelative(absolutePath) {
  if (typeof absolutePath !== 'string') return absolutePath;
  if (absolutePath.startsWith(REPO_ROOT)) {
    const rel = absolutePath.slice(REPO_ROOT.length).replace(/^\/+/, '');
    return rel || '.';
  }
  return absolutePath;
}

export { join };
