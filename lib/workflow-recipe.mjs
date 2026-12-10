/**
 * workflow-recipe.mjs — read and check Kiro workflow recipes (`.ai-shared/workflows/*.workflow.*`).
 *
 * A recipe is a JSON or YAML file: a root of { name, description?, inputs?, modelId?, effortLevel?,
 * steps[] } and a tree of nodes — step, sequence, repeat, parallel, watch. Kiro's own
 * `validate_workflow` is the authority on a recipe. Parsing, validation and file listing are the
 * sync pipeline's (scripts/ai/workflows-lib.mjs), so the hub and `npm run ai:sync` cannot disagree
 * about a recipe; this module only shapes what the hub draws. Errors are reported beside the parsed
 * tree, never instead of it, so a recipe with one bad node still renders.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { REPO_ROOT } from './paths.mjs';
import {
  WORKFLOWS_SRC, WORKFLOW_SUFFIXES, NODE_TYPES, MAX_STEPS, MAX_DEPTH,
  workflowStem, parseWorkflowText, validateWorkflow, listWorkflowFiles,
} from '../tooling/workflows-lib.mjs';

export { NODE_TYPES, MAX_STEPS, MAX_DEPTH };
export const WORKFLOWS_DIR = WORKFLOWS_SRC;
export const RECIPE_SUFFIXES = WORKFLOW_SUFFIXES;
export const recipeStem = workflowStem;
const MAX_RECIPE_BYTES = 256 * 1024;

/** Every `{{ref}}` in a string, trimmed. */
export function outputRefs(text) {
  return [...String(text ?? '').matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1]);
}

/** A parallel's branches may be node lists or single nodes; either way, a list of node lists. */
export function branchLists(branches) {
  if (!Array.isArray(branches)) return [];
  return branches.map((b) => (Array.isArray(b) ? b : [b]));
}

/** Children of a node, as one or more ordered lists. */
export function childLists(node) {
  if (!node || typeof node !== 'object') return [];
  if (node.type === 'sequence' || node.type === 'repeat') return [Array.isArray(node.steps) ? node.steps : []];
  if (node.type === 'parallel') return branchLists(node.branches);
  return [];
}

/** What the list view counts: steps, nodes, depth, steps per agent, and the models named. */
function treeStats(recipe) {
  const stats = { steps: 0, nodes: 0, agents: {}, models: new Set(), depth: 0 };
  if (!recipe || typeof recipe !== 'object') return { ...stats, models: [] };
  if (typeof recipe.modelId === 'string') stats.models.add(recipe.modelId);
  const walk = (list, depth) => {
    for (const node of Array.isArray(list) ? list : []) {
      if (!node || typeof node !== 'object' || !NODE_TYPES.includes(node.type)) continue;
      stats.nodes++;
      stats.depth = Math.max(stats.depth, depth);
      if (node.type === 'step') {
        stats.steps++;
        if (typeof node.agent === 'string') stats.agents[node.agent] = (stats.agents[node.agent] || 0) + 1;
        if (typeof node.modelId === 'string') stats.models.add(node.modelId);
      }
      for (const children of childLists(node)) walk(children, depth + 1);
    }
  };
  walk(recipe.steps, 1);
  return { ...stats, models: [...stats.models] };
}

/** The pipeline's checks plus the counts the hub draws. `stem`, when given, must equal the name. */
export function validateRecipe(recipe, { stem } = {}) {
  const { errors, warnings } = validateWorkflow(recipe, { stem });
  return { errors, warnings, stats: treeStats(recipe) };
}

/** Parse one recipe file. Never throws: a parse failure is an error entry with `recipe: null`. */
export function readRecipe(absPath) {
  const file = absPath.split('/').pop();
  const format = file.endsWith('.json') ? 'json' : 'yaml';
  let raw = '';
  try {
    const { size } = statSync(absPath);
    if (size > MAX_RECIPE_BYTES) return { file, format, raw: '', recipe: null, errors: [`recipe is ${size} bytes; limit ${MAX_RECIPE_BYTES}`], warnings: [], stats: null };
    raw = readFileSync(absPath, 'utf8');
  } catch (err) {
    return { file, format, raw: '', recipe: null, errors: [`cannot read: ${err.message}`], warnings: [], stats: null };
  }
  let recipe;
  try {
    recipe = parseWorkflowText(raw, file);
  } catch (err) {
    return { file, format, raw, recipe: null, errors: [`${format.toUpperCase()} parse error: ${err.message}`], warnings: [], stats: null };
  }
  return { file, format, raw, recipe, ...validateRecipe(recipe, { stem: workflowStem(file) }) };
}

/**
 * Every recipe under `dir`, keyed by stem. When two files share a stem the JSON one wins, as Kiro
 * resolves it, and the other is reported as a conflict on the winner.
 */
export async function listRecipes(dir = WORKFLOWS_DIR) {
  if (!existsSync(dir)) return [];
  const { files, conflicts } = await listWorkflowFiles(dir);
  return files.map((file) => {
    const stem = workflowStem(file);
    const losers = conflicts.filter((c) => c.stem === stem).map((c) => c.ignored);
    const parsed = readRecipe(join(dir, file));
    if (losers.length) parsed.warnings = [...parsed.warnings, `same stem as ${losers.join(', ')} — ${file} wins`];
    return { stem, conflicts: losers, ...parsed };
  });
}

/** The compact row the list view draws. */
export function recipeSummary(entry) {
  const r = entry.recipe || {};
  return {
    name: entry.stem,
    title: r.name ?? entry.stem,
    description: r.description ?? null,
    file: entry.file,
    format: entry.format,
    inputs: r.inputs && typeof r.inputs === 'object' ? r.inputs : {},
    modelId: r.modelId ?? null,
    effortLevel: r.effortLevel ?? null,
    steps: entry.stats?.steps ?? 0,
    nodes: entry.stats?.nodes ?? 0,
    depth: entry.stats?.depth ?? 0,
    agents: entry.stats?.agents ?? {},
    models: entry.stats?.models ?? [],
    errorCount: entry.errors.length,
    warningCount: entry.warnings.length,
    conflicts: entry.conflicts ?? [],
  };
}

/**
 * Which repos carry a projected copy of `file` under `.kiro/workflows/`, and whether it matches the
 * source byte for byte. `repos` is [{ name, path }]; dev-tools itself is checked as `devtools`.
 */
export function projectionStatus(file, sourceRaw, repos = []) {
  const targets = [{ name: basename(REPO_ROOT), path: REPO_ROOT }, ...repos.filter((r) => r.path !== REPO_ROOT)];
  return targets.map(({ name, path }) => {
    const abs = join(path, '.kiro', 'workflows', file);
    if (!existsSync(abs)) return { repo: name, projected: false, inSync: false, path: relative(REPO_ROOT, abs) || abs };
    let same = false;
    try { same = readFileSync(abs, 'utf8') === sourceRaw; } catch { /* unreadable reads as out of sync */ }
    return { repo: name, projected: true, inSync: same, path: abs };
  });
}
