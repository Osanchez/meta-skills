/**
 * classify.mjs — classify one agent session on three orthogonal axes.
 *
 * Returns { repos, workType, featureAreas } where:
 *   repos        = { anchor, related[] }              WHERE
 *   workType     = { type, confidence, signals[] }    WHAT KIND
 *   featureAreas = [{ area, subArea|null, hits }]      WHICH subsystem(s)
 *
 * Each axis reads DIFFERENT evidence, which is the whole reason they are separate:
 *   - repos + featureAreas are vocabulary matches over the transcript text (paths + commands).
 *   - workType is NOT a vocabulary match. It is the SHAPE of the session — the ratio of reads to
 *     writes, whether files were created or only edited, whether tests ran, whether the tools were
 *     ops tools. A "question" looks nothing like a "bug fix" in keywords, but their shapes differ
 *     sharply. That is why work-type has its own detector rather than another keyword list.
 *
 * Reuses the shared repo detection (session-facets.mjs) so the WHERE axis cannot disagree with the
 * rest of the pipeline. The taxonomy lives in session-taxonomy.yaml, not here.
 */

import { readFileSync, existsSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseSimpleYaml } from '../tooling/config.mjs';
import { deriveRepos, sessionEvidenceText } from '../lib/session-facets.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TAXONOMY_PATH = join(HERE, 'session-taxonomy.yaml');

/** parseSimpleYaml leaves inline `[a, b]` lists as raw strings; split honouring quotes. */
function flowList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).replace(/^["']|["']$/g, '').toLowerCase());
  if (typeof value !== 'string') return [];
  const inner = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  const out = [];
  let buf = '';
  let quote = null;
  let quoted = false;
  for (const ch of inner) {
    if (quote) { if (ch === quote) quote = null; else buf += ch; continue; }
    if (ch === '"' || ch === "'") { if (!buf.trim()) buf = ''; quote = ch; quoted = true; continue; }
    if (ch === ',') { const v = quoted ? buf : buf.trim(); if (v) out.push(v.toLowerCase()); buf = ''; quoted = false; continue; }
    buf += ch;
  }
  const last = quoted ? buf : buf.trim();
  if (last) out.push(last.toLowerCase());
  return out;
}

let _tax = null;
export function loadSessionTaxonomy(path = TAXONOMY_PATH) {
  if (_tax && path === TAXONOMY_PATH) return _tax;
  const raw = existsSync(path) ? parseSimpleYaml(readFileSync(path, 'utf8')) : {};
  const featureAreas = {};
  for (const [area, data] of Object.entries(raw.featureAreas || {})) {
    const subAreas = {};
    for (const [sub, kws] of Object.entries(data?.subAreas || {})) subAreas[sub] = flowList(kws);
    featureAreas[area] = { keywords: flowList(data?.keywords), subAreas };
  }
  const workTypes = {};
  for (const [name, data] of Object.entries(raw.workTypes || {})) {
    workTypes[name] = { description: data?.description || '', hints: flowList(data?.hints) };
  }
  const rules = raw.workTypeRules || {};
  const tax = {
    featureAreas,
    workTypes,
    rules: {
      investigationMaxWriteRatio: Number(rules.investigationMaxWriteRatio) || 0.15,
      testFileMajority: Number(rules.testFileMajority) || 0.5,
      docsFileMajority: Number(rules.docsFileMajority) || 0.6,
      featureNewFileMajority: Number(rules.featureNewFileMajority) || 0.5,
    },
  };
  if (path === TAXONOMY_PATH) _tax = tax;
  return tax;
}

/** For tests: drop the memoised taxonomy. */
export function __resetSessionTaxonomy() { _tax = null; }

// A keyword hit that respects word edges for a single alphanumeric token, so `api` does not match
// inside `capitalize`. Multi-word / punctuated keywords match literally. Same rule as session-facets.
function keywordHit(text, keyword) {
  if (/^[a-z0-9]+$/.test(keyword)) {
    return new RegExp(`(?:^|[^a-z0-9])${keyword}(?:s|es|ing|ed)?(?![a-z0-9])`, 'i').test(text);
  }
  return text.includes(keyword);
}

const TEST_FILE_RE = /(?:\.test\.|\.spec\.|(?:^|\/)test_|_test\.|(?:^|\/)tests?\/)/i;

function stepFiles(session) {
  const files = [];
  for (const step of session?.steps || []) {
    const fp = step?.tool_input?.file_path ?? step?.tool_input?.path;
    if (typeof fp === 'string' && fp) files.push({ path: fp, tool: step.tool_name });
  }
  return files;
}

/**
 * WHAT KIND of work — from the session's shape. Ordered rules, first match wins. Returns a
 * confidence and the concrete signals behind it, so a low-confidence guess is visible as one.
 */
export function classifyWorkType(session, tax = loadSessionTaxonomy()) {
  const steps = session?.steps || [];
  const text = sessionEvidenceText(session);
  const files = stepFiles(session);
  const writes = files.filter((f) => f.tool === 'Edit' || f.tool === 'Write' || f.tool === 'NotebookEdit');
  const writeRatio = steps.length ? writes.length / steps.length : 0;

  const hasHint = (type) => (tax.workTypes[type]?.hints || []).some((h) => keywordHit(text, h));
  const decide = (type, confidence, ...signals) => ({ type, confidence, signals });

  const testFiles = writes.filter((f) => TEST_FILE_RE.test(f.path));
  const editsSource = writes.some((f) => /\.(py|go|ts|tsx|vue|mjs|js|sql)$/.test(f.path));

  // 1. Ops FIRST, before the no-writes rule: an ops session (systemctl/docker/compose) frequently
  //    writes no files at all, so if investigation claimed the no-writes case first, ops could
  //    never be reached. Ops = ops tooling present, and no source code was changed.
  if (hasHint('ops') && !editsSource && testFiles.length === 0) {
    return decide('ops', writes.length === 0 ? 0.7 : 0.55, 'ops tooling, no source edits');
  }

  // 2. Almost no writes -> understanding, not changing.
  if (writes.length === 0) return decide('investigation', 0.9, 'no file writes');
  if (writeRatio <= tax.rules.investigationMaxWriteRatio && !hasHint('test')) {
    return decide('investigation', 0.6, `writes are only ${Math.round(writeRatio * 100)}% of steps`);
  }

  // 3. Predominantly test files, or test commands with edits.
  if (writes.length && testFiles.length / writes.length >= tax.rules.testFileMajority) {
    return decide('test', 0.85, `${testFiles.length}/${writes.length} written files are tests`);
  }

  // 4. Docs-dominant.
  const mdFiles = writes.filter((f) => extname(f.path).toLowerCase() === '.md');
  if (writes.length && mdFiles.length / writes.length >= tax.rules.docsFileMajority) {
    return decide('docs', 0.8, `${mdFiles.length}/${writes.length} written files are markdown`);
  }

  // 5. Refactor, only when the transcript says so — otherwise indistinguishable from a change.
  if (hasHint('refactor')) return decide('refactor', 0.5, 'refactor/rename/cleanup language present');

  // 6. Feature vs bugfix, by whether files were CREATED (Write) or only MODIFIED (Edit).
  // Write ~ a new file; Edit ~ a change to an existing one (Edit requires a prior Read).
  const created = writes.filter((f) => f.tool === 'Write').length;
  const newRatio = writes.length ? created / writes.length : 0;
  if (newRatio >= tax.rules.featureNewFileMajority) {
    return decide('feature', 0.6, `${created}/${writes.length} writes create new files`);
  }
  // A failing-then-passing test in the outcome signals is the classic bug-fix fingerprint.
  const fixedATest = session?.outcome === 'success'
    && (session?.steps || []).some((s) => /\b(fix|bug|broken|regression|fail)/i.test(s?.tool_input?.command || ''));
  return decide('bugfix', fixedATest ? 0.55 : 0.4, 'edits to existing files' + (fixedATest ? ', fix/bug language present' : ''));
}

/** WHICH subsystems — area (+ optional subArea) matches over the transcript, ranked by hit count. */
export function classifyFeatureAreas(session, tax = loadSessionTaxonomy(), { max = 4 } = {}) {
  const text = sessionEvidenceText(session);
  const results = [];
  for (const [area, data] of Object.entries(tax.featureAreas)) {
    const areaHits = data.keywords.filter((kw) => keywordHit(text, kw));
    // A subArea can match on its own strong signal even if the parent's generic keywords did not.
    let bestSub = null;
    let bestSubHits = [];
    for (const [sub, kws] of Object.entries(data.subAreas)) {
      const hits = kws.filter((kw) => keywordHit(text, kw));
      if (hits.length > bestSubHits.length) { bestSub = sub; bestSubHits = hits; }
    }
    const totalHits = areaHits.length + bestSubHits.length;
    if (totalHits === 0) continue;
    results.push({ area, subArea: bestSub, hits: totalHits, matched: [...areaHits, ...bestSubHits] });
  }
  return results.sort((a, b) => b.hits - a.hits).slice(0, max);
}

/** The full three-axis classification for one session. */
export function classifySession(session) {
  const tax = loadSessionTaxonomy();
  const { anchorRepo, relatedRepos } = deriveRepos(session);
  return {
    repos: { anchor: anchorRepo, related: relatedRepos },
    workType: classifyWorkType(session, tax),
    featureAreas: classifyFeatureAreas(session, tax),
  };
}
