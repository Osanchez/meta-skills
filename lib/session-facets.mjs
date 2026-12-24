/**
 * session-facets.mjs — derive a session's task facets, languages and repos from its OWN transcript,
 * with no dependency on the context MCP.
 *
 * Why this exists: the MCP infers these from a free-text task STRING the agent typed. A captured
 * session carries something stronger — the actual files it edited and commands it ran. That is
 * ground truth, not a self-report, and it exists for EVERY session, including the ones that never
 * called the MCP. So this is not a lossy reimplementation of the MCP; for facets/languages/repos it
 * is a better signal on a wider population.
 *
 * What it deliberately does NOT reproduce: the MCP's OFFERED doc pointers. Those are the MCP's
 * answer to "which spec docs are relevant" — a catalog cascade, not anything a transcript records.
 * Meta-skills no longer consumes them at all; the MCP remains the doc-pointer service agents call
 * during real work, but this pipeline reads none of those calls.
 *
 * The taxonomy keywords and repo detect-lists are the SAME source files the MCP reads
 * (spec-taxonomy.yaml, repos.yaml), so the two cannot classify the same vocabulary differently.
 */

import { readFileSync, existsSync } from 'node:fs';
import { extname } from 'node:path';
import { parseSimpleYaml } from '../tooling/config.mjs';
import { SUPPORT_ROOT } from './paths.mjs';

const TAXONOMY_PATH = `${SUPPORT_ROOT}/.ai-shared/context/spec-taxonomy.yaml`;
const REPOS_PATH = `${SUPPORT_ROOT}/.ai-shared/context/repos.yaml`;

/** parseSimpleYaml leaves an inline `[a, b, "c d"]` list as a raw string; split it the way the
 *  MCP's _to_string_array does, honouring quoted entries so `"tcp "` keeps its trailing space. */
export function parseFlowList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).replace(/^["']|["']$/g, ''));
  if (typeof value !== 'string') return [];
  const inner = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  const out = [];
  let buf = '';
  let quote = null;
  let quoted = false;   // a value that was quoted keeps its exact spacing (e.g. "tcp ")
  for (const ch of inner) {
    if (quote) { if (ch === quote) quote = null; else buf += ch; continue; }
    if (ch === '"' || ch === "'") { if (!buf.trim()) buf = ''; quote = ch; quoted = true; continue; }
    if (ch === ',') { const v = quoted ? buf : buf.trim(); if (v) out.push(v); buf = ''; quoted = false; continue; }
    buf += ch;
  }
  const last = quoted ? buf : buf.trim();
  if (last) out.push(last);
  return out;
}

/**
 * Substring match, but respecting word edges for alphanumeric keywords, so `api` does not fire
 * inside `capitalize` and `ui` does not fire inside `build`. A keyword that itself contains a
 * space or punctuation (e.g. "tcp ", "add job", "models.py") is matched literally — a boundary
 * regex would mis-handle its internal punctuation. This is the single biggest precision lever when
 * matching a taxonomy of short words against a large evidence string.
 */
function keywordHit(text, keyword) {
  if (/^[a-z0-9]+$/.test(keyword)) {
    // Start boundary is REQUIRED (kills `api` inside `capitalize`). The end allows a common
    // inflection — `migration` matches `migrations`, `endpoint` matches `endpoints` — because a
    // transcript uses plurals and gerunds where a taxonomy lists the base word. Without this the
    // matcher was so strict it found almost nothing.
    return new RegExp(`(?:^|[^a-z0-9])${keyword}(?:s|es|ing|ed)?(?![a-z0-9])`, 'i').test(text);
  }
  return text.includes(keyword);
}

let _taxonomy = null;
export function loadTaxonomy(path = TAXONOMY_PATH) {
  if (_taxonomy) return _taxonomy;
  const raw = existsSync(path) ? parseSimpleYaml(readFileSync(path, 'utf8')) : {};
  const componentTypes = {};
  for (const [name, data] of Object.entries(raw.componentTypes || {})) {
    componentTypes[name] = parseFlowList(data?.keywords).map((k) => k.toLowerCase());
  }
  _taxonomy = {
    componentTypes,
    languages: parseFlowList(raw.languages).map((l) => l.toLowerCase()),
  };
  return _taxonomy;
}

let _repos = null;
function loadRepos(path = REPOS_PATH) {
  if (_repos) return _repos;
  const raw = existsSync(path) ? parseSimpleYaml(readFileSync(path, 'utf8')) : { repos: {} };
  _repos = Object.entries(raw.repos || {}).map(([name, cfg]) => ({
    name,
    detect: parseFlowList(cfg?.detect).map((d) => d.toLowerCase()),
  }));
  return _repos;
}

/** For tests: drop the memoised taxonomy/repos so a fixture path takes effect. */
export function __resetFacetCaches() { _taxonomy = null; _repos = null; }

// File extension -> language. Extensions are unambiguous ground truth; the taxonomy's name-match
// (below) only adds a language a transcript MENTIONS but never opened a file in.
const EXT_TO_LANG = {
  '.py': 'python', '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript',
  '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.vue': 'typescript',
  '.go': 'go', '.sql': 'sql', '.sh': 'bash', '.bash': 'bash', '.yaml': 'yaml', '.yml': 'yaml',
  '.proto': 'proto',
};

/** Every file path a session touched, from Edit/Write/Read/NotebookEdit steps. */
function touchedFiles(session) {
  const files = [];
  for (const step of session?.steps || []) {
    const fp = step?.tool_input?.file_path ?? step?.tool_input?.path;
    if (typeof fp === 'string' && fp) files.push(fp);
  }
  return files;
}

/** The transcript rendered to one lowercase evidence string: file paths plus shell commands.
 *  This is what the taxonomy keywords are matched against — the standalone analogue of the MCP's
 *  task string, but built from what the session DID rather than what it was told to do. */
export function sessionEvidenceText(session) {
  const parts = [];
  for (const step of session?.steps || []) {
    const fp = step?.tool_input?.file_path ?? step?.tool_input?.path;
    if (typeof fp === 'string') parts.push(fp);
    const cmd = step?.tool_input?.command;
    if (typeof cmd === 'string') parts.push(cmd);
    if (step?.tool_name === 'Skill' && typeof step.tool_input?.skill === 'string') parts.push(step.tool_input.skill);
  }
  return parts.join('\n').toLowerCase();
}

export function deriveLanguages(session, tax = loadTaxonomy()) {
  const langs = new Set();
  for (const file of touchedFiles(session)) {
    const lang = EXT_TO_LANG[extname(file).toLowerCase()];
    if (lang) langs.add(lang);
  }
  // A language the session clearly worked in but whose files the extension map missed (e.g. a
  // Dockerfile has no extension) — pick it up if the taxonomy name appears in the evidence.
  const text = sessionEvidenceText(session);
  for (const lang of tax.languages) if (keywordHit(text, lang)) langs.add(lang);
  return [...langs].sort();
}

export function deriveComponentTypes(session, tax = loadTaxonomy()) {
  const text = sessionEvidenceText(session);
  const hits = [];
  for (const [name, keywords] of Object.entries(tax.componentTypes)) {
    if (keywords.some((kw) => keywordHit(text, kw))) hits.push(name);
  }
  // Cap at the taxonomy's own max (5) so a broad session does not smear across every type; keep the
  // first matches, which are the taxonomy's declared order (most general first).
  return hits.slice(0, 5);
}

/** Coarse layer, mirroring the MCP's own heuristic but reading the evidence text. */
export function deriveLayer(session) {
  const t = sessionEvidenceText(session);
  const frontend = /(?:vue|react|frontend|spa|\.tsx?|\.vue|form|widget|component|pinia)/.test(t);
  const backend = /(?:migrations?|schema|django|postgres|\.sql|celery|\bapi\b|endpoints?|models?\.py|manage\.py)/.test(t);
  if (frontend && backend) return 'shared';
  if (frontend) return 'frontend';
  if (backend) return 'backend';
  return null;
}

/** Anchor + related repos, from the session's own repoName and the paths/commands it touched,
 *  matched against the SAME detect keywords the MCP uses. */
/**
 * Resolve any repo name to its canonical repos.yaml KEY. A session's `repoName` is whatever the
 * checkout directory was called (`dev-tools`), while the registry key is the short form
 * (`devtools`) — so the anchor and the detect-matched related repos used to appear under two
 * different names for the same repo. The detect keywords already list the aliases, so an exact key
 * match wins, else the key whose detect list contains the name. An unknown name is returned as-is
 * rather than dropped, so nothing is lost.
 */
export function canonicalRepoName(name, repos = loadRepos()) {
  if (!name) return name;
  const lower = name.toLowerCase();
  const exact = repos.find((r) => r.name.toLowerCase() === lower);
  if (exact) return exact.name;
  const byAlias = repos.find((r) => r.detect.includes(lower));
  return byAlias ? byAlias.name : name;
}

/**
 * Is this token a repo the registry knows — by canonical name or by any detect alias?
 *
 * `canonicalRepoName` cannot answer this: it returns its argument unchanged both when the argument
 * IS already a canonical name and when nothing matches at all, so "did it resolve?" and "is it a
 * repo?" are different questions and only this one is safe to branch on.
 */
export function isKnownRepo(name, repos = loadRepos()) {
  if (!name) return false;
  const lower = String(name).toLowerCase();
  return repos.some((r) => r.name.toLowerCase() === lower || r.detect.includes(lower));
}

export function deriveRepos(session, repos = loadRepos()) {
  const text = sessionEvidenceText(session);
  const matched = repos.filter((r) => r.detect.some((kw) => keywordHit(text, kw))).map((r) => r.name);
  // Anchor comes from the session's own repoName; normalise it to the registry key so it lines up
  // with the (already-canonical) matched related repos.
  const anchor = canonicalRepoName(session?.repoName, repos) || matched[0] || 'unknown';
  const related = matched.filter((n) => n !== anchor);
  return { anchorRepo: anchor, relatedRepos: related };
}

/**
 * The full derived facet set for one session — the standalone replacement for the fields the
 * pipeline previously read only out of MCP calls. `source: 'derived'` marks it so a consumer can
 * tell it apart from an MCP-reported facet set.
 */
export function deriveSessionFacets(session) {
  const tax = loadTaxonomy();
  const { anchorRepo, relatedRepos } = deriveRepos(session);
  return {
    componentTypes: deriveComponentTypes(session, tax),
    languages: deriveLanguages(session, tax),
    layer: deriveLayer(session),
    anchorRepo,
    relatedRepos,
    source: 'derived',
  };
}
