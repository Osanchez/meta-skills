/**
 * candidates.mjs — the review-queue state machine.
 *
 * clustered → authoring → gated → awaiting_review → approved → merged
 *
 * There is no 'branched' stage: the branch is committed and pushed during AUTHORING (every attempt,
 * so failures leave history), recorded as `delivery` metadata rather than a lifecycle status. The
 * PR is opened from the review queue once approved.
 * (rejected, failed are terminals reachable from several states — see TRANSITIONS).
 */

import { randomBytes } from 'node:crypto';
import { readJson, writeJsonAtomic, listDir } from './store.mjs';
import { normaliseCandidateGates } from './gate-ids.mjs';
import { checkSkillName } from '../tooling/skill-name.mjs';

/** Every candidate read goes through here, so a record written before the gate rename (or restored
 *  from an old backup) still reads with current gate ids. `migrate-gate-ids` rewrites them on disk. */
function readCandidate(path) {
  const record = readJson(path);
  return record ? normaliseCandidateGates(record).candidate : record;
}
import { candidatePath, stagingSkillDir, CANDIDATES_DIR } from './paths.mjs';
import { isNewSkill } from './staging.mjs';
import { LIBRARY_ROOT, LIBRARY_LAYOUT, LIVE_SKILLS_DIR, domainSkills, storedLastDomain } from './roots.mjs';
import { skillDir } from './skill-locator.mjs';
import { fileHashes, packageHash, stagedHash } from './library-rules.mjs';

export const TRANSITIONS = {
  clustered: ['authoring', 'failed'],
  authoring: ['gated', 'failed'],
  gated: ['authoring', 'awaiting_review', 'failed'],
  // `superseded` is NOT `rejected`. Nobody judged the draft bad — a newer revision of the same skill
  // from the same cluster simply became the current one. Keeping them distinct matters: a reviewer
  // reading the history has to be able to tell "we looked at this and said no" from "this stopped
  // being the thing to look at", and only the first is a verdict on the skill.
  awaiting_review: ['approved', 'rejected', 'gated', 'superseded'],
  // Back to review: a domain library refused the delivery because the skill changed on origin meanwhile.
  approved: ['merged', 'failed', 'awaiting_review'],
  merged: [],
  rejected: [],
  superseded: [],
  failed: [],
};

/**
 * The statuses a person can still DO something about.
 *
 * The review queue listed every candidate ever created — including terminal `failed` records — while
 * calling itself "Review queue" and rendering "No candidates awaiting review" when empty. Failed
 * attempts are worth keeping (their `failureReason` and `gateResult` are how you diagnose why
 * authoring stopped — two egress-blocked attempts are what pinned down that guard's false
 * positives), but they are history, not work.
 */
export const ACTIONABLE_STATUSES = ['clustered', 'authoring', 'gated', 'awaiting_review', 'approved'];

export class InvalidTransitionError extends Error {
  constructor(from, to) {
    super(`invalid candidate transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

/** 'bug_fixed' for a heal cluster; otherwise 'new' if no live skill of this name exists yet,
 *  else 'revised'. Matches the branch-naming convention: feature/<skill>_<kind>_rev<N>. */
export function determineKind(skillName, clusterKind) {
  if (clusterKind === 'heal') return 'bug_fixed';
  // extend / consolidate exist to revise a live skill, whatever the name lookup says.
  if (clusterKind === 'extend' || clusterKind === 'consolidate') return 'revised';
  return isNewSkill(skillName) ? 'new' : 'revised';
}

/** 1 + the highest existing rev for this (skillName, kind) pair; 1 if none exist yet. */
export function computeNextRev(skillName, kind) {
  let maxRev = 0;
  for (const entry of listDir(CANDIDATES_DIR)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = readCandidate(`${CANDIDATES_DIR}/${entry.name}`);
    if (record?.skillName === skillName && record?.kind === kind && record.rev > maxRev) {
      maxRev = record.rev;
    }
  }
  return maxRev + 1;
}

export function branchName(candidate) {
  return `feature/${candidate.skillName}_${candidate.kind}_rev${candidate.rev}`;
}

/** `{ name: hash }` of the live packages a draft is made from: the skill it changes and those it replaces. */
function livePackages(names) {
  const dirs = names.map((name) => [name, skillDir(name, LIVE_SKILLS_DIR)]).filter(([, dir]) => dir);
  return Object.fromEntries(dirs.map(([name, dir]) => [name, packageHash(dir)]));
}

/** The domain a new skill is prefilled with: the last one used, else the only one, else none. */
function defaultDomain() {
  const last = storedLastDomain();
  if (last) return last;
  const domains = new Set(domainSkills(LIBRARY_ROOT).map((s) => s.domain));
  return domains.size === 1 ? [...domains][0] : null;
}

export function createCandidate({ skillName, clusterId, clusterKind, sourceSessionIds = [], trigger = 'auto', thresholdOverridden = false, occurrences = null, brief = null, preAuthor = null, preAuthorOverride = null, motifIds = null, namePending = false, reviseTarget = null, absorbs = null }) {
  const kind = determineKind(skillName, clusterKind);
  const rev = computeNextRev(skillName, kind);
  const id = `${skillName}-${kind}-rev${rev}-${randomBytes(3).toString('hex')}`;

  const record = {
    id,
    skillName,
    kind,
    rev,
    branchName: null, // filled in below (needs id+kind+rev, computed above)
    status: 'clustered',
    clusterId,
    clusterKind,
    sourceSessionIds,
    // How this candidate came to exist. `auto` = a detector found a recurring shape; `manual` = a
    // human authored from a cluster on demand. Recorded because "1 occurrence, threshold 3" is a
    // judgement call, not evidence of recurrence, and the review queue must be able to say so.
    trigger,
    thresholdOverridden,
    occurrences,
    // The human brief this was authored from, when there was one. Its presence is what tells every
    // later reader (and buildInitialMessages) that this skill came from a description rather than
    // from observed work — a weaker claim, and one that must stay visible.
    brief,
    // The PRE-author gate result: what was checked about the CLUSTER before a model was paid to
    // write anything, and — if it was overridden — the written reason a human gave. Null means the
    // candidate came from a path that never ran them, which authorCandidate refuses rather than
    // treating as a pass (see requirePreAuthorClearance).
    preAuthor,
    preAuthorOverride,
    // The procedure windows this was distilled from, when the cluster was a motif cluster. Kept
    // beside sourceSessionIds rather than instead of it: the sessions are what the author prompt
    // reads, the motifs are which SLICE of them the evidence actually came from.
    motifIds,
    // `extend`: the live skill a novelty redirect pointed at, `{ skill, overlap }`.
    // `consolidate`: the skills the umbrella `skillName` replaces; archived on delivery.
    ...(reviseTarget ? { reviseTarget } : {}),
    ...(Array.isArray(absorbs) && absorbs.length ? { absorbs: [...absorbs] } : {}),
    // The library this was made for. Approving it while the hub works on another one is refused.
    libraryRoot: LIBRARY_ROOT,
    // Domain library, new skill: the folder it will go in and its README row (null = the default
    // row), both editable in Review. Every other kind stays in the folder where the skill lives.
    ...(LIBRARY_LAYOUT === 'domain' && kind === 'new' ? { domain: defaultDomain(), catalogRow: null } : {}),
    // What the draft is made from. Delivery refuses when origin has something else by then.
    ...(LIBRARY_LAYOUT === 'domain' && kind !== 'new' ? { livePackages: livePackages([skillName, ...(absorbs ?? [])]) } : {}),
    // An unattended candidate has no real name yet: `skillName` starts as a slug of the cluster id,
    // which is a key, not a name. `namePending` lets authoring replace it with the name the model
    // proposes (lib/author.mjs); `autoName` keeps the slug so the scheduler still recognises the
    // cluster as drafted after the rename.
    ...(namePending ? { namePending: true, autoName: skillName } : {}),
    attempts: 0,
    gateResult: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    history: [{ status: 'clustered', at: new Date().toISOString() }],
  };
  record.branchName = branchName(record);
  writeJsonAtomic(candidatePath(id), record);
  return record;
}

/**
 * Give a `namePending` candidate its real name. The id is NOT changed — it is how every other record
 * (audit, eval log, staging dir) refers to the candidate — only the name, and the branch name
 * derived from it (branches are created at approval, so none exists yet). Refuses a name that is
 * not pending, that fails the naming rule, or that a live skill or another open candidate holds.
 */
export function renameCandidate(id, newName, { skillExists = () => false } = {}) {
  const c = getCandidate(id);
  if (!c) throw new Error(`candidate not found: ${id}`);
  if (!c.namePending) return { renamed: false, reason: 'the name is not pending', candidate: c };
  const { ok, problems } = checkSkillName(newName);
  if (!ok) return { renamed: false, reason: `"${newName}" ${problems.join('; ')}`, candidate: c };
  if (skillExists(newName)) return { renamed: false, reason: `a skill named "${newName}" already exists`, candidate: c };
  const taken = listCandidates().some((o) => o.id !== id && o.skillName === newName && !['failed', 'rejected', 'superseded'].includes(o.status));
  if (taken) return { renamed: false, reason: `another open candidate is already named "${newName}"`, candidate: c };
  // The rev was counted under the slug, so count again: another draft may already use this name's branch.
  const next = { ...c, skillName: newName, rev: computeNextRev(newName, c.kind), namePending: false, namedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  next.branchName = branchName(next);
  writeJsonAtomic(candidatePath(id), next);
  return { renamed: true, candidate: next };
}

export function getCandidate(id) {
  return readCandidate(candidatePath(id));
}

/**
 * Whether a candidate already exists for this EXACT (cluster, skill name) pair.
 *
 * Scoped to both, not clusterId alone. A cluster's session shape does not imply exactly one skill:
 * the same evidence can legitimately justify two different skills (e.g. "fetch a PR's data" and
 * "verify a specific reviewer claim against source" from one PR-review cluster), and a reviewer
 * who rejects a draft's name/framing should be able to try a different name from the same cluster
 * without deleting files by hand. Keying on clusterId alone locked the WHOLE cluster after a single
 * attempt, rejected or not — this is what that guard was actually supposed to prevent: the same
 * name being drafted twice from the same evidence, not a second name being tried at all.
 */
export function candidateExistsFor(clusterId, skillName) {
  return listCandidates().some((c) => c.clusterId === clusterId && c.skillName === skillName);
}

/** Every candidate (any status) authored from this cluster, for a caller that wants to show what
 *  has already been tried rather than just a yes/no. */
export function candidatesForCluster(clusterId) {
  return listCandidates().filter((c) => c.clusterId === clusterId);
}

export function listCandidates(filter = {}) {
  const out = [];
  for (const entry of listDir(CANDIDATES_DIR)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = readCandidate(`${CANDIDATES_DIR}/${entry.name}`);
    if (!record) continue;
    if (filter.status && record.status !== filter.status) continue;
    if (filter.actionable && !ACTIONABLE_STATUSES.includes(record.status)) continue;
    out.push(record);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Retire any OLDER revision of the same skill, from the same cluster, that is still sitting in the
 * review queue.
 *
 * Without this, authoring rev N+1 left rev N in `awaiting_review` forever: it had been authored, it
 * had passed the gates as they stood, and nothing had rejected it — so the queue correctly showed
 * two drafts of one skill and asked a person to adjudicate a draft that was already replaced. That
 * is busywork, and worse, the older one is the one that will be read first.
 *
 * Scoped to the same (skillName, clusterId) pair deliberately. Two skills authored from one cluster
 * under different names are different proposals, not revisions of each other — the same reason
 * `candidateExistsFor` is keyed on both.
 *
 * Nothing is deleted: the record keeps its files, its gate result and its history, and gains
 * `supersededBy` so a reader can follow the chain forward.
 */
export function supersedeOlderRevisions(candidate) {
  const retired = [];
  for (const other of listCandidates({ status: 'awaiting_review' })) {
    if (other.id === candidate.id) continue;
    if (other.skillName !== candidate.skillName) continue;
    if (other.clusterId !== candidate.clusterId) continue;
    if (!(other.rev < candidate.rev)) continue;
    transition(other.id, 'superseded', { supersededBy: candidate.id, supersededAt: new Date().toISOString() });
    retired.push(other.id);
  }
  return retired;
}

/** A gate result without the hash of the files it is about gets the hash of the files as they are now. */
function aboutFiles(record, patch) {
  if (!patch.gateResult || patch.gateResult.stagedHash) return patch;
  return { ...patch, gateResult: { ...patch.gateResult, stagedHash: stagedHash(stagingSkillDir(record.id, record.skillName)) } };
}

/** Merge fields into a candidate WITHOUT going through the status-transition validator or
 *  appending a history entry — for refreshing a non-status field (e.g. gateResult) in place. */
export function updateCandidate(id, patch) {
  const record = getCandidate(id);
  if (!record) throw new Error(`candidate not found: ${id}`);
  const updated = { ...record, ...aboutFiles(record, patch), updatedAt: new Date().toISOString() };
  writeJsonAtomic(candidatePath(id), updated);
  return updated;
}

/** Move a candidate to a new status, validating the transition and appending to its history.
 *  `extra` is shallow-merged into the record (e.g. { gateResult } or { rejectionReason }). */
export function transition(id, toStatus, extra = {}) {
  const record = getCandidate(id);
  if (!record) throw new Error(`candidate not found: ${id}`);
  const allowed = TRANSITIONS[record.status] || [];
  if (!allowed.includes(toStatus)) throw new InvalidTransitionError(record.status, toStatus);

  const updated = {
    ...record,
    ...aboutFiles(record, extra),
    // What was approved, file by file. Delivery publishes these files or nothing.
    ...(toStatus === 'approved' && LIBRARY_LAYOUT === 'domain' ? { approvedFiles: fileHashes(stagingSkillDir(id, record.skillName)) } : {}),
    status: toStatus,
    updatedAt: new Date().toISOString(),
    history: [...record.history, { status: toStatus, at: new Date().toISOString() }],
  };
  writeJsonAtomic(candidatePath(id), updated);

  // Enforced HERE rather than in authorCandidate, for the same reason the pre-author clearance is:
  // every path that puts a candidate in front of a human goes through this function, and a rule
  // only one caller honours is a suggestion. No recursion risk — the retirement transition targets
  // `superseded`, not `awaiting_review`.
  if (toStatus === 'awaiting_review') supersedeOlderRevisions(updated);

  return updated;
}
