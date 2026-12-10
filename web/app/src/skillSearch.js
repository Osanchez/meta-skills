/**
 * skillSearch.js — the search schema for anything that is, or names, a skill.
 *
 * Every page that lists skills (the library, evaluation rows, the dashboard's quality panel, review
 * candidates) searches the same fields with the same names, so `repo:web-app installed:none` means
 * the same thing wherever it is typed. Rows that carry only a skill NAME are joined to the catalog
 * (/api/skills/meta + /api/installs/skills) by `useSkillCatalog`.
 */
import { useApi } from './useApi.js';
import { api } from './api.js';
import { INSTALL_HARNESS_META } from './harness.js';

/**
 * One shape for a skill, whatever page it came from. `row` may be a /api/skills list row, a
 * /api/skills/meta row, or `{ name }` alone; `installs` is that skill's /api/installs/skills entry.
 */
export function skillRecord(row = {}, installs = null) {
  const inst = installs ?? null;
  const harnesses = inst?.installed ?? [];
  const repoInstalls = inst?.repos ?? {};
  return {
    name: row.name,
    description: row.description ?? null,
    owner: row.owner ?? null,
    contributors: row.contributors ?? row.ownership?.contributors ?? [],
    category: row.category ?? row.health?.category ?? null,
    tags: row.tags ?? [],
    // No tag (only third-party skills) means the same as `all`: any repo.
    repos: (() => { const r = row.repos ?? inst?.declaredRepos ?? []; return r.length ? r : ['all']; })(),
    source: row.source?.kind ?? null,
    installed: inst ? [...harnesses, ...Object.keys(repoInstalls)] : null,
    installedHarnesses: harnesses,
    outdated: inst?.outdated ?? [],
    score: row.score?.score ?? (typeof row.score === 'number' ? row.score : null),
    used: row.usage?.sessions ?? null,
    rev: row.revision ?? null,
    blocked: Boolean(row.score?.safetyBlocked),
  };
}

const HARNESS_WORDS = Object.values(INSTALL_HARNESS_META).flatMap((m) => [m.id, m.short.toLowerCase(), m.label.toLowerCase()]);

/** Words for a harness id, so installed:claude, installed:claude-code and installed:"claude code" all work. */
function harnessWords(ids) {
  return ids.flatMap((id) => {
    const m = INSTALL_HARNESS_META[id];
    return m ? [m.id, m.short, m.label] : [id];
  });
}

function flags(r) {
  const out = [];
  if (r.installed && r.installed.length) out.push('installed');
  if (r.installed && !r.installed.length) out.push('not-installed', 'uninstalled');
  if (r.outdated.length) out.push('outdated');
  out.push(r.repos.includes('all') ? 'general' : 'scoped');
  if (r.source === 'github') out.push('external');
  if (r.blocked) out.push('blocked');
  return out;
}

/**
 * The fields. `getRecord` turns a page's row into a skill record — identity for the library, a
 * catalog join for pages whose rows only name a skill. `extra` adds that page's own fields.
 */
export function skillSchema(getRecord = (x) => x, extra = {}) {
  const f = (get) => (item) => get(getRecord(item));
  return {
    fields: {
      name: { get: f((r) => r.name), help: 'skill name' },
      desc: { get: f((r) => r.description), help: 'description', aliases: ['description'] },
      tag: { get: f((r) => r.tags), help: 'metadata tags', aliases: ['tags'] },
      category: { get: f((r) => r.category), help: 'category, e.g. database', aliases: ['cat'] },
      repo: {
        get: f((r) => r.repos),
        help: 'repos the skill works in (metadata.skillport.repos). repo:all finds skills not tied to one repo',
        aliases: ['repos', 'supports'],
      },
      owner: { get: f((r) => [r.owner, ...r.contributors]), help: 'owner or contributor', aliases: ['author'] },
      source: { get: f((r) => (r.source === 'metaskill' ? ['metaskill', 'meta skill'] : r.source)), help: 'where it came from: github, metaskill or manual' },
      installed: {
        get: f((r) => (r.installed ? [...harnessWords(r.installedHarnesses), ...r.installed.filter((x) => !HARNESS_WORDS.includes(x))] : [])),
        help: `where it is installed: a harness (${Object.values(INSTALL_HARNESS_META).map((m) => m.short.toLowerCase()).join(', ')}) or a repo. installed:none finds skills installed nowhere`,
        aliases: ['in', 'harness'],
      },
      outdated: { get: f((r) => harnessWords(r.outdated)), help: 'installed copies waiting for an update' },
      is: {
        get: f(flags),
        help: 'installed, not-installed, outdated, general, scoped, external, blocked',
        text: false,
      },
      score: { get: f((r) => r.score), help: 'combined score 0-100, e.g. score:<70', numeric: true },
      used: { get: f((r) => r.used), help: 'how many real sessions loaded it, e.g. used:0', numeric: true },
      rev: { get: f((r) => r.rev), help: 'how many revisions it has', numeric: true },
      ...extra,
    },
    text: ['name', 'desc', 'tag', 'category', 'repo', 'owner', ...Object.entries(extra).filter(([, d]) => !d.numeric && d.text !== false).map(([k]) => k)],
    examples: ['repo:web-app', 'tag:report -is:installed', 'installed:kiro,codex', 'repo:all score:>=70', 'owner:"Sam Rivera" used:0'],
  };
}

/**
 * The skill catalog, keyed by name: metadata and where each skill is installed. Either half may be
 * missing (null) when its endpoint fails; the search then simply has fewer fields to match.
 */
export function useSkillCatalog() {
  const meta = useApi(() => api.skillsMeta().catch(() => null), []);
  const installs = useApi(() => api.skillInstalls().catch(() => null), []);
  const byName = new Map();
  for (const s of meta.data?.skills ?? []) byName.set(s.name, skillRecord(s, installs.data?.skills?.[s.name] ?? null));
  return { byName, loading: meta.loading || installs.loading };
}
