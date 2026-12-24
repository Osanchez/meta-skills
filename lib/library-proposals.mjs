/**
 * library-proposals.mjs — store for archive and consolidate proposals.
 *
 * Separate from candidates: nothing is authored, and the candidate approval bar does not fit a
 * removal. A proposal NEVER deletes anything. Approved archiving MOVES the skill directory to the
 * archive dir (restorable); `archiveMove` does that move, and only when a person-approved proposal
 * says so.
 *
 *   open -> accepted -> delivered -> merged | closed   (accepted may also -> closed)
 *   open -> dismissed (snoozed until dismissedUntil)
 *   open -> withdrawn (automatic: the skill fired again or became exempt)
 */

import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { readJson, writeJsonAtomic, listDir } from './store.mjs';
import { STATE_DIR } from './paths.mjs';
import { DEFAULT_POLICY } from './skill-lifecycle.mjs';

export const PROPOSALS_DIR = join(STATE_DIR, 'library-proposals');
export const PROPOSAL_KINDS = ['archive', 'consolidate'];

export const TRANSITIONS = {
  open: ['accepted', 'dismissed', 'withdrawn'],
  accepted: ['delivered', 'closed'],
  delivered: ['merged', 'closed'],
  merged: [],
  closed: [],
  dismissed: [],
  withdrawn: [],
};

/** States in which a proposal still blocks a new one for the same subject. */
const IN_FLIGHT = ['open', 'accepted', 'delivered'];

export class InvalidProposalTransitionError extends Error {
  constructor(from, to) {
    super(`invalid proposal transition: ${from} -> ${to}`);
    this.name = 'InvalidProposalTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function proposalPath(id) {
  return join(PROPOSALS_DIR, `${id}.json`);
}

/** Dedup key: archive -> the skill; consolidate -> target plus the sorted absorbed set. */
export function proposalKey(p) {
  if (p.kind === 'archive') return `archive::${p.skill}`;
  return `consolidate::${p.target}::${[...(p.absorbs ?? [])].sort().join(',')}`;
}

export function readProposal(id) {
  return readJson(proposalPath(id));
}

export function listProposals({ kind = null, status = null } = {}) {
  const out = [];
  for (const e of listDir(PROPOSALS_DIR)) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const r = readJson(join(PROPOSALS_DIR, e.name));
    if (!r) continue;
    if (kind && r.kind !== kind) continue;
    if (status && r.status !== status) continue;
    out.push(r);
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

function save(record) {
  record.updatedAt = new Date().toISOString();
  writeJsonAtomic(proposalPath(record.id), record);
  return record;
}

/** True when a proposal with this key is in flight, or dismissed and still snoozed at `now`. */
export function findBlocking(key, now = new Date()) {
  const t = new Date(now).getTime();
  return listProposals().find((p) => {
    if (proposalKey(p) !== key) return false;
    if (IN_FLIGHT.includes(p.status)) return true;
    return p.status === 'dismissed' && p.dismissedUntil && new Date(p.dismissedUntil).getTime() > t;
  }) ?? null;
}

/**
 * Open a proposal unless an equivalent one is open/in flight/snoozed. Returns { created, proposal }.
 * archive: { kind:'archive', skill, reason, evidence }; consolidate: { kind:'consolidate', target, absorbs, evidence }.
 */
export function openProposal(input, { now = new Date() } = {}) {
  if (!PROPOSAL_KINDS.includes(input?.kind)) throw new Error(`unknown proposal kind: ${input?.kind}`);
  if (input.kind === 'archive' && !input.skill) throw new Error('archive proposal needs a skill');
  if (input.kind === 'consolidate' && (!input.target || !input.absorbs?.length)) {
    throw new Error('consolidate proposal needs a target and absorbs');
  }
  const existing = findBlocking(proposalKey(input), now);
  if (existing) return { created: false, proposal: existing };

  const at = new Date(now).toISOString();
  const subject = input.kind === 'archive' ? input.skill : input.target;
  const record = {
    id: `${input.kind}-${subject}-${randomBytes(3).toString('hex')}`,
    kind: input.kind,
    ...(input.kind === 'archive' ? { skill: input.skill } : { target: input.target, absorbs: [...input.absorbs] }),
    reason: input.reason ?? null,
    evidence: input.evidence ?? null,
    status: 'open',
    dismissedUntil: null,
    createdAt: at,
    updatedAt: at,
    history: [{ status: 'open', at }],
  };
  return { created: true, proposal: save(record) };
}

export function transition(id, to, extra = {}, { now = new Date() } = {}) {
  const record = readProposal(id);
  if (!record) throw new Error(`proposal not found: ${id}`);
  if (!(TRANSITIONS[record.status] ?? []).includes(to)) throw new InvalidProposalTransitionError(record.status, to);
  const at = new Date(now).toISOString();
  Object.assign(record, extra, { status: to });
  record.history.push({ status: to, at, ...(extra.note ? { note: extra.note } : {}) });
  return save(record);
}

export const accept = (id, opts) => transition(id, 'accepted', {}, opts);

export function dismiss(id, { snoozeDays = DEFAULT_POLICY.snoozeDays, now = new Date() } = {}) {
  const until = new Date(new Date(now).getTime() + snoozeDays * 86400000).toISOString();
  return transition(id, 'dismissed', { dismissedUntil: until }, { now });
}

export const withdraw = (id, reason, opts) => transition(id, 'withdrawn', { note: reason ?? null }, opts);
export const markDelivered = (id, delivery, opts) => transition(id, 'delivered', { delivery: delivery ?? null }, opts);
export const markMerged = (id, opts) => transition(id, 'merged', {}, opts);
export const close = (id, reason, opts) => transition(id, 'closed', { note: reason ?? null }, opts);

/**
 * Withdraw every OPEN archive proposal whose skill is no longer stale (fired again, became exempt).
 * `states`: { [skill]: lifecycleResult.state }. A skill missing from `states` is left alone.
 */
export function withdrawRevived(states, opts) {
  const out = [];
  for (const p of listProposals({ kind: 'archive', status: 'open' })) {
    const state = states[p.skill];
    if (state && state !== 'stale') out.push(withdraw(p.id, `skill is now ${state}`, opts));
  }
  return out;
}

/**
 * Move a skill directory into the archive dir (never deletes) and write ARCHIVED.json. Only for an
 * accepted proposal. Both paths stay inside `libraryRoot`; refuses to overwrite an existing archive.
 */
export function archiveMove(proposal, { libraryRoot, skillsDir = '.ai-shared/skills', archiveDir = DEFAULT_POLICY.archiveDir, skill = proposal?.skill, absorbedInto = null, now = new Date() } = {}) {
  if (!proposal || !['accepted', 'delivered'].includes(proposal.status)) throw new Error('proposal is not accepted');
  if (!libraryRoot) throw new Error('libraryRoot required');
  if (!skill || /[\\/]|^\.+$/.test(skill)) throw new Error(`unsafe skill name: ${skill}`);
  const root = resolve(libraryRoot);
  const from = resolve(root, skillsDir, skill);
  const to = resolve(root, archiveDir, skill);
  for (const p of [from, to]) {
    const rel = relative(root, p);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`path escapes library: ${p}`);
  }
  if (!existsSync(from)) throw new Error(`skill not found: ${from}`);
  if (existsSync(to)) throw new Error(`archive target exists: ${to}`);
  mkdirSync(resolve(root, archiveDir), { recursive: true });
  renameSync(from, to);
  const meta = { reason: proposal.reason ?? null, proposalId: proposal.id, at: new Date(now).toISOString(), absorbed_into: absorbedInto };
  writeFileSync(join(to, 'ARCHIVED.json'), JSON.stringify(meta, null, 2) + '\n');
  return { from, to, meta };
}

/**
 * Domain library: keep a full copy of a skill that a branch removes from the repo, in the private
 * support folder at `<archiveDir>/<skill>`: its package, its evals and ARCHIVED.json. The removal is
 * git's job; nothing is moved or deleted here. The copy says `delivered: false` until finishArchive, and
 * until then any delivery may replace it: the skill never left the library. The same proposal may always
 * write its copy again; any other copy that is already there is refused.
 */
export function archiveCopy({ proposalId, reason = null, supportRoot, archiveDir = DEFAULT_POLICY.archiveDir, skill, domain, packageDir, evalsDir, absorbedInto = null, now = new Date() }) {
  if (!proposalId) throw new Error('proposalId required');
  if (!skill || /[\\/]|^\.+$/.test(skill)) throw new Error(`unsafe skill name: ${skill}`);
  const root = resolve(supportRoot);
  const parent = resolve(root, archiveDir);
  const to = join(parent, skill);
  const rel = relative(root, to);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`path escapes the support folder: ${to}`);
  const old = existsSync(to) ? readJson(join(to, 'ARCHIVED.json')) ?? {} : null;
  if (old && old.proposalId !== proposalId && old.delivered !== false) throw new Error(`archive target exists: ${to}`);

  mkdirSync(parent, { recursive: true });
  const tmp = mkdtempSync(join(parent, '.new-'));
  try {
    const filter = (src) => !lstatSync(src).isSymbolicLink();
    cpSync(packageDir, tmp, { recursive: true, filter });
    for (const f of ['eval-contract.md', 'tests']) {
      if (existsSync(join(evalsDir, f))) cpSync(join(evalsDir, f), join(tmp, f), { recursive: true, filter });
    }
    const meta = { reason, proposalId, at: new Date(now).toISOString(), absorbed_into: absorbedInto, domain, delivered: false };
    writeFileSync(join(tmp, 'ARCHIVED.json'), JSON.stringify(meta, null, 2) + '\n');
    rmSync(to, { recursive: true, force: true });
    renameSync(tmp, to);
    return { to, meta };
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
}

/** The branch that removes the skill was delivered, so its private copy is final. */
export function finishArchive(to) {
  const path = join(to, 'ARCHIVED.json');
  writeFileSync(path, JSON.stringify({ ...readJson(path), delivered: true }, null, 2) + '\n');
}

/** Remember a commit made for this proposal, before it is pushed. */
export function noteCommit(id, sha) {
  const record = readProposal(id);
  if (!record) throw new Error(`proposal not found: ${id}`);
  return save({ ...record, builtCommits: [...(record.builtCommits ?? []), sha] });
}

/** Add to what is recorded about a delivery, such as the PR that was opened after it. */
export function updateDelivery(id, patch) {
  const record = readProposal(id);
  if (!record) throw new Error(`proposal not found: ${id}`);
  return save({ ...record, delivery: { ...record.delivery, ...patch } });
}
