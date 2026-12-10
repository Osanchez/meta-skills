/**
 * redact.mjs — apply the rule table, then VERIFY the output before trusting it.
 *
 * Fail-closed contract: redactStep() never returns partially-scrubbed content it isn't
 * confident in. If the verify pass still finds a credential-shaped string in the redacted
 * output, the step is dropped wholesale and only the drop *reason* is recorded — never the
 * content that triggered it.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { CREDENTIAL_RULES, IDENTITY_RULES, ALL_RULES, isSecretKey, isInertSecretValue } from './redact-rules.mjs';
import { REPO_ROOT, SENSITIVE_PATHS_YAML } from './paths.mjs';
import { parseSimpleYaml } from '../tooling/config.mjs';

let denyGlobsCache = null;

/** Deny globs from .ai-shared/context/sensitive-paths.yaml — reused as the drop list for any
 *  tool_input path that names a file we must never even attempt to redact and store. */
export function loadDenyGlobs() {
  if (denyGlobsCache) return denyGlobsCache;
  if (!existsSync(SENSITIVE_PATHS_YAML)) {
    denyGlobsCache = [];
    return denyGlobsCache;
  }
  const parsed = parseSimpleYaml(readFileSync(SENSITIVE_PATHS_YAML, 'utf8'));
  denyGlobsCache = Array.isArray(parsed.deny) ? parsed.deny : [];
  return denyGlobsCache;
}

/** Minimal glob match sufficient for the "**\/name" / "**\/*.ext" / "**\/dir/**" shapes used
 *  in sensitive-paths.yaml. Not a general-purpose glob engine. */
export function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\x00DOUBLESTAR\x00')
    .replace(/\*/g, '[^/]*')
    .replace(/\x00DOUBLESTAR\x00/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function isDeniedPath(path) {
  if (!path) return false;
  const globs = loadDenyGlobs();
  const normalized = String(path).replace(/\\/g, '/');
  return globs.some((g) => globToRegExp(g).test(normalized));
}

/** Apply every rule once, in table order, to a single string. Returns the redacted text and
 *  which rule ids fired (counts only — never the matched substrings). */
export function redactText(text, rules = ALL_RULES) {
  if (typeof text !== 'string' || text.length === 0) return { text, hits: [] };
  let out = text;
  const hits = [];
  for (const rule of rules) {
    let count = 0;
    out = out.replace(rule.pattern, (...args) => {
      count += 1;
      return rule.replace(...args);
    });
    if (count > 0) hits.push({ id: rule.id, severity: rule.severity, count });
  }
  return { text: out, hits };
}

/** The fail-closed check: re-scan already-redacted text for credential-shaped leftovers.
 *  Uses only CREDENTIAL_RULES — identity rules are best-effort and don't gate a drop. */
export function verifyNoCredentials(text) {
  if (typeof text !== 'string' || text.length === 0) return { clean: true, findings: [] };
  const findings = [];
  for (const rule of CREDENTIAL_RULES) {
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
  return { clean: findings.length === 0, findings };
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
 * between the two that is safe. Keys are left alone; only string VALUES are rewritten.
 */
export function redactDeep(value, depth = 0) {
  if (typeof value === 'string') {
    const { text, hits } = redactText(value);
    return { value: text, hits };
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') {
    return { value, hits: [] };
  }
  const hits = [];
  if (Array.isArray(value)) {
    const out = value.map((v) => {
      const r = redactDeep(v, depth + 1);
      hits.push(...r.hits);
      return r.value;
    });
    return { value: out, hits };
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    // A value under a secret-named KEY is the secret, whatever it looks like: replaced in place.
    // Only primitives — an object under `credentials` is walked, so its own keys decide.
    if ((typeof v === 'string' || typeof v === 'number') && isSecretKey(k) && !isInertSecretValue(k, v)) {
      out[k] = '[REDACTED:credential-value]';
      hits.push({ id: 'keyword-value-assignment', severity: 'credential', count: 1 });
      continue;
    }
    const r = redactDeep(v, depth + 1);
    hits.push(...r.hits);
    out[k] = r.value;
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

export function redactStep(step) {
  const path = step?.tool_input?.file_path || step?.tool_input?.path || step?.tool_input?.notebook_path;
  if (isDeniedPath(path)) {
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
  // scans it: an id is not credential-shaped, and if one ever were, the step should drop.
  const id = step?.tool_use_id;
  if (typeof id === 'string' && TOOL_USE_ID.test(id)) redactedStep.tool_use_id = id;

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
