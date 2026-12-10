/**
 * atlas-config.mjs — the atlas's user-defined structure, in a COMMITTED file.
 *
 * `atlas.config.json` lives beside the code, not under `state/`, on purpose: the top-level
 * domains and the facet groupings are a team's shared vocabulary for its own work, not one
 * machine's runtime state. Checked in, it rides PRs, gets reviewed, and every developer's atlas
 * draws the same top level. (Contrast `state/config.json`: machine-local knobs, gitignored.)
 *
 * Two kinds of structure, used differently:
 *  - `clusters.domains` + `clusters.floor` — the top level of the SIMILARITY view. Each domain is
 *    `{ name, description }`; BOTH are embedded as the seed, because a session is embedded as
 *    "task sentence — subject" and matching a rich sentence against a bare two-word name depresses
 *    every cosine systematically (measured: median best-match 0.494, but five real sessions sat
 *    at 0.16–0.22 against domains they plainly belong near). A bare string is still accepted and
 *    means a description-less domain. These affect how the map is BUILT.
 *  - `clusters.floor` defaults to 0, which means EVERY session is assigned to its nearest domain.
 *    A floor above 0 re-enables the "unassigned" bucket for sessions that clear nothing.
 *  - `<facet>.groups` (repos / worktypes / languages / components) — named buckets of facet
 *    values, e.g. `"product": ["web-app", "go-services"]`. Display-only nesting for the
 *    facet views; they never touch clustering, so editing them never costs a naming call.
 *
 * A value no group claims stays its own bubble — grouping is opt-in per value, and an unclaimed
 * value is visible, never folded into an "other" it did not ask for.
 */

import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { METASKILLS_ROOT } from './paths.mjs';

// Overridable for the test harness (setup-isolated-state.mjs), which must never write the
// repo's committed file while exercising the save path.
export const ATLAS_CONFIG_PATH = process.env.METASKILLS_ATLAS_CONFIG
  || join(METASKILLS_ROOT, 'atlas.config.json');

export const FACET_VIEWS = ['repos', 'worktypes', 'languages', 'components'];
const MAX_DOMAINS = 12;
const MAX_GROUPS = 24;
const MAX_VALUES = 64;
const MAX_NAME = 60;

export function defaultAtlasConfig() {
  return {
    // floor 0 = always assign to the nearest domain. Raise it to re-open the unassigned bucket.
    clusters: { domains: [], floor: 0 },
    repos: { groups: {} },
    worktypes: { groups: {} },
    languages: { groups: {} },
    components: { groups: {} },
  };
}

const cleanName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

/**
 * Validate and normalise a config candidate. Throws with a field-naming message on junk —
 * a saved file that silently dropped half its content would look exactly like a save that worked.
 */
export function normalizeAtlasConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('atlas config must be an object');
  }
  const out = defaultAtlasConfig();

  if (raw.clusters !== undefined) {
    const c = raw.clusters;
    if (!c || typeof c !== 'object') throw new Error('clusters must be an object');
    if (c.domains !== undefined) {
      if (!Array.isArray(c.domains)) throw new Error('clusters.domains must be an array of domains');
      // A domain is { name, description }. A bare string is accepted — it is the same domain with
      // no description — so hand-edited files and older ones keep working.
      out.clusters.domains = c.domains
        .map((d) => (typeof d === 'string'
          ? { name: cleanName(d), description: '' }
          : { name: cleanName(d?.name), description: String(d?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) }))
        .filter((d) => d.name)
        .slice(0, MAX_DOMAINS);
    }
    if (c.floor !== undefined) {
      const f = Number(c.floor);
      if (!Number.isFinite(f) || f < 0 || f > 1) throw new Error('clusters.floor must be a number in [0, 1]');
      out.clusters.floor = f;
    }
  }

  for (const view of FACET_VIEWS) {
    if (raw[view] === undefined) continue;
    const v = raw[view];
    if (!v || typeof v !== 'object') throw new Error(`${view} must be an object`);
    if (v.groups === undefined) continue;
    if (!v.groups || typeof v.groups !== 'object' || Array.isArray(v.groups)) {
      throw new Error(`${view}.groups must be an object of { groupName: [values] }`);
    }
    const groups = {};
    for (const [name, values] of Object.entries(v.groups).slice(0, MAX_GROUPS)) {
      const g = cleanName(name);
      if (!g) continue;
      if (!Array.isArray(values)) throw new Error(`${view}.groups["${name}"] must be an array of values`);
      const cleaned = values.map(cleanName).filter(Boolean).slice(0, MAX_VALUES);
      if (cleaned.length) groups[g] = cleaned;
    }
    out[view].groups = groups;
  }
  return out;
}

/** Load the committed config; a missing or unreadable file reads as the defaults, and the
 *  problem is reported in the return rather than thrown — the atlas must build without it. */
export function loadAtlasConfig(path = ATLAS_CONFIG_PATH) {
  if (!existsSync(path)) return { ...defaultAtlasConfig(), source: 'defaults (no file yet)' };
  try {
    return { ...normalizeAtlasConfig(JSON.parse(readFileSync(path, 'utf8'))), source: 'file' };
  } catch (err) {
    return { ...defaultAtlasConfig(), source: `defaults (file unreadable: ${err.message})` };
  }
}

/** Save with stable key order and pretty printing — the file is meant to be diffed in review. */
export function saveAtlasConfig(candidate, path = ATLAS_CONFIG_PATH) {
  const normalized = normalizeAtlasConfig(candidate);
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}
