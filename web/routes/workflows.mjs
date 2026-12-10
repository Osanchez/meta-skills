/**
 * routes/workflows.mjs — browse the canonical Kiro workflow recipes (`.ai-shared/workflows/`).
 *
 * READ-ONLY. Recipes reach Kiro by projection into each repo's `.kiro/workflows/`; the detail view
 * says which repos hold a copy and whether it still matches the source.
 */

import { WORKFLOWS_DIR, listRecipes, recipeSummary, projectionStatus } from '../../lib/workflow-recipe.mjs';
import { resolveConfiguredRepos } from '../../tooling/repo-path.mjs';
import { sendJson, HttpError } from '../http-util.mjs';

function configuredRepos() {
  try { return resolveConfiguredRepos().available; } catch { return []; }
}

/** `workflowsDir`/`repos` are test seams; production passes nothing. */
export function registerWorkflowRoutes(router, { workflowsDir = WORKFLOWS_DIR, repos = configuredRepos } = {}) {
  router.get('/api/workflows', async (req, res) => {
    const entries = await listRecipes(workflowsDir);
    sendJson(res, 200, { workflows: entries.map(recipeSummary), dir: '.ai-shared/workflows' });
  });

  router.get('/api/workflows/:name', async (req, res, { params }) => {
    const entry = (await listRecipes(workflowsDir)).find((e) => e.stem === params.name);
    if (!entry) throw new HttpError(404, `no such workflow: ${params.name}`);
    sendJson(res, 200, {
      ...recipeSummary(entry),
      recipe: entry.recipe,
      raw: entry.raw,
      errors: entry.errors,
      warnings: entry.warnings,
      projections: projectionStatus(entry.file, entry.raw, repos()),
    });
  });
}
