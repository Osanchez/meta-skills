// Thin fetch wrapper over the existing metaskills REST API. Same endpoints the vanilla app used.
async function req(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => null);
  // The whole body rides along, not just `error`. A pre-author 422 carries the gate result that
  // explains the refusal; dropping it left the UI with a wall of text and no way to render which
  // checks blocked, which is how an override stops being a decision and becomes a reflex.
  if (!res.ok) throw Object.assign(new Error(body?.error || `HTTP ${res.status}`), { status: res.status, body });
  return body;
}

/** Sent on `window` when what is recorded may have changed, so the header light asks again. */
export const CAPTURE_CHANGED = 'metaskills:capture';

export const api = {
  health: () => req('/api/health'),
  metricsSummary: (w = '30d') => req(`/api/metrics/summary?window=${w}`),
  metricsClassification: (w = '30d') => req(`/api/metrics/classification?window=${w}`),
  metricsSkills: () => req('/api/metrics/skills'),
  metricsDead: (kind = 'all') => req(`/api/metrics/dead?kind=${kind}`),
  metricsUnserved: (id) => req(`/api/metrics/unserved/${encodeURIComponent(id)}`),

  // The dashboard's widget arrangement. Server-side rather than localStorage: the hub is a service
  // one person reaches from more than one browser, and a per-browser layout would silently diverge.
  dashboardLayout: () => req('/api/dashboard/layout'),
  saveDashboardLayout: (body) => req('/api/dashboard/layout', { method: 'PUT', body: JSON.stringify(body) }),
  resetDashboardLayout: () => req('/api/dashboard/layout', { method: 'DELETE' }),
  // How each data table is arranged (columns, widths, sort). Server-side for the same reason.
  tableLayouts: () => req('/api/table-layouts'),
  saveTableLayout: (id, body) => req(`/api/table-layouts/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  resetTableLayout: (id) => req(`/api/table-layouts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  skills: () => req('/api/skills'),
  skill: (name) => req(`/api/skills/${encodeURIComponent(name)}`),
  skillExternal: (name, fresh = false) => req(`/api/skills/${encodeURIComponent(name)}/external${fresh ? '?fresh=1' : ''}`),
  updateExternalSkill: (name, force = false) =>
    req(`/api/skills/${encodeURIComponent(name)}/external/update`, { method: 'POST', body: JSON.stringify({ force }) }),
  contractReality: (name) => req(`/api/skills/${encodeURIComponent(name)}/contract/reality`),
  skillFile: (name, path) => req(`/api/skills/${encodeURIComponent(name)}/file?path=${encodeURIComponent(path)}`),
  mods: () => req('/api/mods'),
  mod: (name) => req(`/api/mods/${encodeURIComponent(name)}`),
  modFile: (name, path) => req(`/api/mods/${encodeURIComponent(name)}/file?path=${encodeURIComponent(path)}`),
  workflows: () => req('/api/workflows'),
  mcps: () => req('/api/mcps'),
  mcp: (name) => req(`/api/mcps/${encodeURIComponent(name)}`),
  workflow: (name) => req(`/api/workflows/${encodeURIComponent(name)}`),
  // Per-machine installs. `kind` is skill | mod | workflow; `targets` is 'all' or a list of ids
  // (harness ids for skills and mods, repo keys for workflows).
  skillInstalls: () => req('/api/installs/skills'),
  // Searchable metadata for every skill, without the gate pass /api/skills runs.
  skillsMeta: () => req('/api/skills/meta'),
  installStatus: (kind, name) => req(`/api/installs/${kind}/${encodeURIComponent(name)}`),
  exportHarnesses: () => req('/api/exports/harnesses'),
  /**
   * Download a skill packaged for one harness. Not JSON on success, so not `req`: the file comes back
   * as a blob and is saved through a temporary link. A refused export (422) keeps the checker's
   * problem list on the thrown error so the menu can show why.
   */
  downloadSkillExport: async (name, harness, format = 'tar.gz') => {
    const res = await fetch(`/api/exports/skill/${encodeURIComponent(name)}?harness=${encodeURIComponent(harness)}&format=${encodeURIComponent(format)}`);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      const err = new Error(body?.error || `HTTP ${res.status}`);
      err.problems = body?.problems ?? [];
      throw err;
    }
    const file = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || `${name}-${harness}.${format}`;
    let warnings = [];
    try { warnings = JSON.parse(decodeURIComponent(res.headers.get('X-Export-Warnings') || '%5B%5D')); } catch { /* none */ }
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: file });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { file, warnings };
  },
  applyInstall: (kind, name, action, targets) =>
    req(`/api/installs/${kind}/${encodeURIComponent(name)}`, { method: 'POST', body: JSON.stringify({ action, targets }) }),
  updateInstalls: () => req('/api/installs/update', { method: 'POST', body: '{}' }),
  // Where each repo lives on this machine (Settings). A registry repo is moved or reset; one you
  // added is added or removed.
  repos: () => req('/api/repos'),
  browseRepoDirs: (path = '') => req(`/api/repos/browse?path=${encodeURIComponent(path)}`),
  setRepoPath: (key, path) => req(`/api/repos/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ path }) }),
  resetRepoPath: (key) => req(`/api/repos/${encodeURIComponent(key)}?mode=reset`, { method: 'DELETE' }),
  addRepo: (key, path) => req('/api/repos', { method: 'POST', body: JSON.stringify({ key, path }) }),
  removeRepo: (key) => req(`/api/repos/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  // Which folders record sessions, what was found in them, and a scan now ({ runId } to follow with run()).
  capture: () => req('/api/capture'),
  setRecording: (key, record) => req(`/api/capture/folders/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ record }) }),
  captureScan: () => req('/api/capture/scan', { method: 'POST' }),
  // `scope: 'active'` drops terminal history (failed / rejected / superseded / merged) — what a
  // review QUEUE should show. Omit it to get everything, which is what the history view asks for.
  candidates: (status, scope) => {
    const q = new URLSearchParams();
    if (status) q.set('status', status);
    if (scope) q.set('scope', scope);
    const qs = q.toString();
    return req(`/api/candidates${qs ? `?${qs}` : ''}`);
  },
  candidate: (id) => req(`/api/candidates/${id}`),
  // fresh: ask each CLI again for its models and effort levels instead of using the cached lists.
  // The provider registry: labels, key presence, model lists, per-job defaults. Never a key value.
  providers: () => req('/api/providers'),
  // The helper on this Mac: is it running, and is each program installed and signed in.
  localRunner: () => req('/api/local-runner'),
  settings: (fresh = false) => req(`/api/settings${fresh ? '?fresh=1' : ''}`),
  versions: (fresh = false) => req(`/api/versions${fresh ? '?fresh=1' : ''}`),
  libraryRoot: () => req('/api/library-root'),
  setLibraryRoot: (root, { init = false } = {}) => req('/api/library-root', { method: 'PUT', body: JSON.stringify({ root, init }) }),
  usage: (w = '30d', period = 'month', provider = 'all') =>
    req(`/api/usage?window=${w}&period=${encodeURIComponent(period)}&provider=${encodeURIComponent(provider)}`),
  schedules: () => req('/api/schedules'),
  pipelineSummary: () => req('/api/pipeline/summary'),
  sessions: (limit = 40) => req(`/api/sessions?limit=${limit}`),
  evals: (limit = 50, skill = null) => req(`/api/evals?limit=${limit}${skill ? `&skill=${encodeURIComponent(skill)}` : ''}`),
  evalSession: (id) => req(`/api/evals/${encodeURIComponent(id)}`),
  clusters: () => req('/api/clusters'),
  procedureClusters: () => req('/api/clusters/procedures'),
  motifClusters: () => req('/api/clusters/motifs'),
  // `override` is `{ reason }` or nothing. There is deliberately no boolean force on either author
  // route — the server records the written reason in the audit log and refuses a bare flag.
  authorCluster: (clusterId, skillName, override = null) =>
    req('/api/clusters/author', { method: 'POST', body: JSON.stringify({ clusterId, skillName, ...(override ? { override } : {}) }) }),
  authorMotifCluster: (clusterId, skillName, override = null) =>
    req('/api/clusters/motifs/author', { method: 'POST', body: JSON.stringify({ clusterId, skillName, ...(override ? { override } : {}) }) }),
  skillUsageHistory: (name) => req(`/api/skills/${encodeURIComponent(name)}/usage-history`),
  caseDraft: (name, session, step, as) =>
    req(`/api/skills/${encodeURIComponent(name)}/case-draft?session=${encodeURIComponent(session)}&step=${step}&as=${as}`),
  // `save: false` only checks; nothing is written unless the whole contract calibrates.
  contractCase: (name, block, save) =>
    req(`/api/skills/${encodeURIComponent(name)}/contract/case`, { method: 'POST', body: JSON.stringify({ block, save }) }),
  routing: () => req('/api/routing'),
  // Same two-step confirm as runTier3: without `confirmed` it only returns the plan.
  runRouting: ({ runs = 1, skills = null, confirmed = false } = {}) =>
    req('/api/routing/run', { method: 'POST', body: JSON.stringify({ runs, skills, confirmed }) }),
  claimNext: () => req('/api/claims/next'),
  claimAnswer: (itemId, answer, note) => req('/api/claims/answer', { method: 'POST', body: JSON.stringify({ itemId, answer, note }) }),
  probes: () => req('/api/probes'),
  probe: (name) => req(`/api/probes/${encodeURIComponent(name)}`),
  probeSave: (name, content, mode) =>
    req('/api/probes', { method: 'POST', body: JSON.stringify({ name, content, mode }) }),
  probeDelete: (name) => req(`/api/probes/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  probeDraft: (payload) => req('/api/probes/draft', { method: 'POST', body: JSON.stringify(payload) }),
  libraryEvals: (limit = 50) => req(`/api/library-evals?limit=${limit}`),
  skillOverlap: (name) => req(`/api/library-evals/overlap/${encodeURIComponent(name)}`),
  skillScoreHistory: (name) => req(`/api/library-evals/score/${encodeURIComponent(name)}`),

  // ── the session atlas: what kind of work sessions do, clustered and named ──
  atlas: () => req('/api/atlas'),
  // The paid step (model summaries) and the free step (embed + cluster locally) are separate
  // calls on purpose — a single "rebuild" button that sometimes bills is how spend stops being
  // a decision. dryRun previews counts and costs nothing.
  atlasSummarise: (dryRun = false) =>
    req('/api/atlas/summarise', { method: 'POST', body: JSON.stringify({ dryRun }) }),
  atlasBuild: () => req('/api/atlas/build', { method: 'POST', body: JSON.stringify({}) }),
  // The committed atlas.config.json — domains for the similarity view, value groups per facet
  // view. PUT replaces the whole document; the server validates before writing.
  atlasSuggestDomains: () => req('/api/atlas/suggest-domains', { method: 'POST', body: JSON.stringify({}) }),
  atlasScoreDomains: (domains, floor) =>
    req('/api/atlas/score-domains', { method: 'POST', body: JSON.stringify({ domains, floor }) }),
  atlasConfig: () => req('/api/atlas/config'),
  saveAtlasConfig: (config) => req('/api/atlas/config', { method: 'PUT', body: JSON.stringify(config) }),

  // ── mutations ──
  draftTest: (name, body = {}) => req(`/api/skills/${encodeURIComponent(name)}/draft-test`, { method: 'POST', body: JSON.stringify(body) }),
  applyTest: (name, files) => req(`/api/skills/${encodeURIComponent(name)}/apply-test`, { method: 'POST', body: JSON.stringify({ files }) }),
  updateSettings: (patch) => req('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  updateSecrets: (patch) => req('/api/secrets', { method: 'PATCH', body: JSON.stringify(patch) }),
  updateSchedule: (job, patch) => req(`/api/schedules/${job}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  runNow: (job) => req(`/api/schedules/${job}/run`, { method: 'POST' }),
  runLog: (runId) => fetch(`/api/runs/${runId}/log`).then((r) => (r.ok ? r.text() : null)).catch(() => null),
  // The run RECORD, not its log: { status: 'running' | 'success' | 'failed', startedAt, endedAt }.
  // Polled while a Tier-3 run is in flight so the UI can show live status instead of predicting
  // how long the run will take.
  run: (runId) => fetch(`/api/runs/${runId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  // Library proposals (archive / consolidate). Accepting never removes anything by itself: archive
  // opens a branch that moves the skill, consolidate creates a draft. `days` omitted = server default.
  proposals: (scope) => req(`/api/proposals${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`),
  acceptProposal: (id) => req(`/api/proposals/${encodeURIComponent(id)}/accept`, { method: 'POST', body: JSON.stringify({}) }),
  dismissProposal: (id, days) => req(`/api/proposals/${encodeURIComponent(id)}/dismiss`, { method: 'POST', body: JSON.stringify(days ? { days } : {}) }),
  // `reviewHash` came with the draft the person read. The server refuses with a 409 when the draft is another one by now.
  approve: (id, reviewHash) => req(`/api/candidates/${id}/approve`, { method: 'POST', body: JSON.stringify({ reviewHash }) }),
  // Accepted only when the agent test is the one check still open; the reason is recorded.
  approveWithoutAgentTest: (id, reason, reviewHash) =>
    req(`/api/candidates/${id}/approve`, { method: 'POST', body: JSON.stringify({ withoutAgentTest: true, reason, reviewHash }) }),
  // Where a new skill goes in a domain library. `catalogRow: null` goes back to the default README row.
  setPlacement: (id, patch) => req(`/api/candidates/${id}/placement`, { method: 'PATCH', body: JSON.stringify(patch) }),
  // `reasonCode` is one of the fixed reasons from /api/rejections; it decides what happens to later
  // drafts of similar work. `note` is optional except for "other".
  reject: (id, reasonCode, note) => req(`/api/candidates/${id}/reject`, { method: 'POST', body: JSON.stringify({ reasonCode, note }) }),
  rejections: () => req('/api/rejections'),
  liftRejection: (id) => req(`/api/rejections/${id}/lift`, { method: 'POST' }),
  reRunGates: (id) => req(`/api/candidates/${id}/gates`, { method: 'POST' }),
  createSkill: (body) => req('/api/skills/create', { method: 'POST', body: JSON.stringify(body) }),
  candidateFiles: (id) => req(`/api/candidates/${id}/files`),
  candidateFile: (id, path, which) => req(`/api/candidates/${id}/file?path=${encodeURIComponent(path)}${which ? `&which=${which}` : ''}`),
  saveCandidateFile: (id, path, content) =>
    req(`/api/candidates/${id}/file?path=${encodeURIComponent(path)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
  skillIntake: (history, message) => req('/api/skills/intake', { method: 'POST', body: JSON.stringify({ history, message }) }),
  skillChat: (id, history, message) => req(`/api/candidates/${id}/chat`, { method: 'POST', body: JSON.stringify({ history, message }) }),
  chatUndo: (id, undoId) => req(`/api/candidates/${id}/chat/undo`, { method: 'POST', body: JSON.stringify({ undoId }) }),
  scaffoldTest: (id) => req(`/api/candidates/${id}/scaffold-test`, { method: 'POST' }),
  createCandidateDir: (id, path) => req(`/api/candidates/${id}/dir`, { method: 'POST', body: JSON.stringify({ path }) }),
  deleteCandidatePath: (id, path) => req(`/api/candidates/${id}/path?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  autofix: (id) => req(`/api/candidates/${id}/autofix`, { method: 'POST' }),
  autofixPrompt: (id) => req(`/api/candidates/${id}/autofix/prompt`),
  openPr: (id) => req(`/api/candidates/${id}/pr`, { method: 'POST' }),
  // Tier-3 costs real tokens/dollars — always a two-step POST: the first (no `confirmed`) returns
  // `{ confirmed: false, warning }` and spends nothing; only passing `confirmed: true` starts it.
  // Free, deterministic re-runs of a SINGLE check against what is on disk right now. Nothing here
  // can spend — every check behind these is a file read. Tier 3 is deliberately not among them.
  skillChecks: (name) => req(`/api/skills/${encodeURIComponent(name)}/checks`),
  runSkillCheck: (name, checkId) =>
    req(`/api/skills/${encodeURIComponent(name)}/checks/${encodeURIComponent(checkId)}/run`, { method: 'POST' }),
  runSkillCheckGroup: (name, group) =>
    req(`/api/skills/${encodeURIComponent(name)}/checks/group/${encodeURIComponent(group)}/run`, { method: 'POST' }),
  // `confirmUnpriced` is the user's separate yes to a run whose model has no known price.
  runTier3: (name, kind, { runs = 1, harness, confirmed = false, confirmUnpriced = false } = {}) =>
    req(`/api/skills/${encodeURIComponent(name)}/tier3/${kind}/run`, { method: 'POST', body: JSON.stringify({ runs, harness, confirmed, ...(confirmUnpriced ? { confirmUnpriced: true } : {}) }) }),
  // Tier-3 tests on a STAGED candidate, before approval. kind: 'test' (the lift run approval reads) or 'contract'.
  runCandidateTier3: (id, kind, { runs = 1, confirmed = false, confirmUnpriced = false } = {}) =>
    req(`/api/candidates/${encodeURIComponent(id)}/tier3/${kind}/run`, { method: 'POST', body: JSON.stringify({ runs, confirmed, ...(confirmUnpriced ? { confirmUnpriced: true } : {}) }) }),
  // The measurement queue. Nothing here ADDS an entry — a run is submitted through runTier3 above,
  // which enqueues it and starts the loop. `/api/eval-queue/add` still exists for API callers; the
  // UI having its own door onto it is what made queueing look like a separate kind of measurement.
  // Start shares Tier-3's two-step confirm and is only used to resume leftovers under a new cap.
  evalQueue: () => req('/api/eval-queue'),
  evalQueueStart: ({ confirmed = false } = {}) =>
    req('/api/eval-queue/start', { method: 'POST', body: JSON.stringify({ confirmed }) }),
  evalQueueCancel: () => req('/api/eval-queue/cancel', { method: 'POST' }),
  evalQueueRemove: (id) => req(`/api/eval-queue/entry/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
