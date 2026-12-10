/**
 * symbol-kind.mjs — WHAT KIND of thing an edit touched, and what it could not classify.
 *
 * The measured case for existing: `filesWritten` carries the largest weight in the similarity table
 * (0.24) and scores at chance against the labels (AUC 0.477). The most plausible reason is that a
 * file is too coarse — `motifs.mjs` is one path and a dozen unrelated procedures.
 *
 * The measured case for NOT keying on the symbol NAME: of 137 distinct names recovered from 448
 * captured edits, **119 appear exactly once**. A facet keyed on the name matches nothing. This repo
 * has hit that fragmentation twice already (the tool-set key, and the sink keyed on test files), so
 * the unit here is the KIND — low-cardinality by construction.
 *
 * ── GROWTH IS THE DESIGN CONSTRAINT, NOT AN AFTERTHOUGHT ────────────────────────────────────────
 *
 * A static regex table rots the moment the codebase moves. Three mechanisms keep this one honest,
 * and each is a direct answer to a failure this pipeline has already had:
 *
 *  1. RULES ARE DATA (`symbol-kinds.json`). Adding a kind is a reviewable config entry, not a code
 *     change, so the barrier is low enough that it actually happens.
 *  2. THE RESIDUE IS REPORTED, NEVER SWALLOWED. `classifyCorpus` returns every unclassified edit
 *     bucketed by language and repo. A classifier silently answering "unknown" for 60% of its input
 *     looks identical to a complete one — that is the exact shape of the four silent no-ops
 *     documented in skill-evaluation.md.
 *  3. CANDIDATES ARE MINED FROM THE RESIDUE. `proposeKinds` groups leftover edits by recurring
 *     declaration tokens and returns them with support counts, so the next kind is proposed by the
 *     corpus rather than remembered by a person.
 *
 * And two guards, because more coverage is not automatically better:
 *  - A kind matching most of the corpus is BOILERPLATE and carries no information. `devtools-tooling`
 *    sat on 38% of windows and made the `area` facet ANTI-predictive at AUC 0.354; the reporter
 *    flags any kind over `BOILERPLATE_SHARE` rather than leaving it to be noticed.
 *  - A kind matching one edit is the name problem wearing a new label, and is flagged too.
 */

import { readJson } from './store.mjs';
import { AI_SHARED_DIR, METASKILLS_ROOT } from './paths.mjs';
import { join } from 'node:path';

const RULES_PATH = join(METASKILLS_ROOT, 'lib', 'symbol-kinds.json');

/** A kind on more than this share of classified edits tells a reader nothing. */
export const BOILERPLATE_SHARE = 0.35;
/** A candidate kind needs this many DISTINCT SESSIONS before it is worth adding. */
export const MIN_CANDIDATE_SUPPORT = 3;

export function loadKinds(path = RULES_PATH) {
  const raw = readJson(path, null);
  const kinds = raw?.kinds || [];
  return kinds.map((k) => ({
    ...k,
    _parent: k.parent ? new RegExp(k.parent) : null,
    _name: k.name ? new RegExp(k.name) : null,
    _path: k.path ? new RegExp(k.path) : null,
    _body: k.body ? new RegExp(k.body, 'm') : null,
  }));
}

const EXT_LANG = {
  py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'javascript', tsx: 'javascript', go: 'go', vue: 'vue', java: 'java', rb: 'ruby',
  sh: 'shell', bash: 'shell', sql: 'sql', md: 'docs', json: 'config', yaml: 'config', yml: 'config',
};
export const langOf = (path) => EXT_LANG[String(path || '').split('.').pop()?.toLowerCase()] || 'other';

/** The declaration in an edited snippet: its name, and its base type when the snippet shows one. */
export function declarationIn(text) {
  const body = String(text || '');
  const forms = [
    [/^\s*class\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/m, 'class'],
    [/^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$.]*)/m, 'class'],
    [/^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/m, 'class'],
    [/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/m, 'function'],
    [/^\s*def\s+([A-Za-z_]\w*)/m, 'function'],
    [/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/m, 'function'],
    [/^\s*type\s+([A-Za-z_]\w*)\s+struct\b/m, 'struct'],
    [/^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/m, 'function'],
  ];
  for (const [re, form] of forms) {
    const m = re.exec(body);
    if (!m) continue;
    const parents = String(m[2] || '')
      .split(/[,\n]/).map((p) => p.trim().replace(/^.*\./, '').replace(/\s.*$/, ''))
      .filter((p) => /^[A-Za-z_]/.test(p));
    return { name: m[1], form, parents };
  }
  return null;
}

/** The kind for one edit, or null. `null` is a real answer and is counted, never guessed at. */
export function classifyEdit({ path, body } = {}, kinds = loadKinds()) {
  const decl = declarationIn(body);
  const lang = langOf(path);
  for (const k of kinds) {
    if (k.lang && k.lang !== 'any' && k.lang !== lang) continue;
    const hit =
      (k._parent && decl?.parents?.some((p) => k._parent.test(p)))
      || (k._name && decl?.name && k._name.test(decl.name))
      || (k._path && path && k._path.test(path))
      || (k._body && body && k._body.test(body));
    if (hit) return { id: k.id, label: k.label, lang, decl };
  }
  return null;
}

/** Every Edit/Write step in a window, as `{path, body}`. */
export function editsIn(motif, session) {
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  const out = [];
  for (const s of steps) {
    const tool = s.tool_name ?? s.toolName;
    if (tool !== 'Edit' && tool !== 'Write' && tool !== 'MultiEdit') continue;
    const path = s.tool_input?.file_path;
    const body = s.tool_input?.new_string || s.tool_input?.content || '';
    if (path && body) out.push({ path, body });
  }
  return out;
}

/** The distinct kinds a window touched — the facet shape, if this ever earns its place. */
export function windowSymbolKinds(motif, session, kinds = loadKinds()) {
  const seen = new Set();
  for (const e of editsIn(motif, session)) {
    const k = classifyEdit(e, kinds);
    if (k) seen.add(k.id);
  }
  return [...seen].sort();
}

/**
 * Classify a whole corpus and REPORT THE GAPS.
 *
 * The unclassified list is the deliverable, not a side effect: it is the horizontal growth backlog,
 * and it is bucketed by language and repo so a gap reads as a work item rather than a feeling.
 */
export function classifyCorpus(motifs, sessions, kinds = loadKinds()) {
  const byKind = new Map();
  const byLang = new Map();
  const unclassified = [];
  let total = 0;

  for (const m of motifs) {
    const session = sessions.get?.(m.sessionId) ?? sessions[m.sessionId];
    for (const e of editsIn(m, session)) {
      total += 1;
      const lang = langOf(e.path);
      const l = byLang.get(lang) || { lang, total: 0, classified: 0 };
      l.total += 1;
      const k = classifyEdit(e, kinds);
      if (k) {
        l.classified += 1;
        const row = byKind.get(k.id) || { id: k.id, label: k.label, edits: 0, sessions: new Set() };
        row.edits += 1;
        row.sessions.add(m.sessionId);
        byKind.set(k.id, row);
      } else {
        unclassified.push({ ...e, lang, sessionId: m.sessionId, motifId: m.motifId, decl: declarationIn(e.body) });
      }
      byLang.set(lang, l);
    }
  }

  const classified = total - unclassified.length;
  const kindRows = [...byKind.values()].map((r) => ({
    id: r.id,
    label: r.label,
    edits: r.edits,
    sessions: r.sessions.size,
    share: classified ? r.edits / classified : 0,
    // Both flags exist because more coverage is not automatically better.
    boilerplate: classified ? r.edits / classified > BOILERPLATE_SHARE : false,
    singleton: r.edits === 1,
  })).sort((a, b) => b.edits - a.edits);

  return {
    total,
    classified,
    coverage: total ? classified / total : 0,
    kinds: kindRows,
    // HORIZONTAL backlog: which languages this library does not yet see.
    byLang: [...byLang.values()]
      .map((l) => ({ ...l, coverage: l.total ? l.classified / l.total : 0 }))
      .sort((a, b) => b.total - a.total),
    unclassified,
  };
}

/**
 * VERTICAL backlog: recurring shapes in the residue, as candidate kinds.
 *
 * Grouped on the base type where the snippet shows one, and otherwise on a normalised suffix of the
 * declared name (`FooSerializer` and `BarSerializer` → `*Serializer`), because a suffix is how these
 * codebases actually name a type. Support is counted in DISTINCT SESSIONS, never edits: fifty edits
 * in one afternoon is one observation, which is the same rule `supportOf` holds clusters to.
 */
export function proposeKinds(unclassified, { minSupport = MIN_CANDIDATE_SUPPORT } = {}) {
  const groups = new Map();
  const add = (key, why, row) => {
    const g = groups.get(key) || { key, why, edits: 0, sessions: new Set(), langs: new Set(), examples: [] };
    g.edits += 1;
    g.sessions.add(row.sessionId);
    g.langs.add(row.lang);
    if (g.examples.length < 3) g.examples.push(row.decl?.name || row.path.split('/').pop());
    groups.set(key, g);
  };

  for (const row of unclassified) {
    for (const p of row.decl?.parents || []) add(`parent:${p}`, `subclasses ${p}`, row);
    const name = row.decl?.name;
    if (name) {
      const suffix = /([A-Z][a-z]+)$/.exec(name)?.[1];
      if (suffix && suffix.length > 3) add(`suffix:*${suffix}`, `named *${suffix}`, row);
    }
    const dir = row.path.split('/').slice(-2, -1)[0];
    if (dir) add(`dir:${dir}/`, `lives under ${dir}/`, row);
  }

  return [...groups.values()]
    .map((g) => ({ ...g, sessions: g.sessions.size, langs: [...g.langs] }))
    .filter((g) => g.sessions >= minSupport)
    .sort((a, b) => b.sessions - a.sessions || b.edits - a.edits);
}
