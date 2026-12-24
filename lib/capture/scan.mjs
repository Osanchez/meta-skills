/**
 * scan.mjs — find every agent's sessions on this machine and record the ones that belong to a
 * registered folder, each once.
 *
 * `<STATE_DIR>/capture/index.json` remembers what was decided for each file, so an unchanged file is
 * never opened again. A file is known there by the hash of its path. For a session that matched no
 * folder the entry holds only its fingerprint and the decision: never a path, an id or a folder. The
 * same goes for everything logged or returned here, which is counts and codes.
 *
 * A session's id is the same however it was captured, so saving replaces whatever was stored before.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { getConfig } from '../config.mjs';
import { sessionSpoolPath, STATE_DIR } from '../paths.mjs';
import { startsHubRun } from '../session.mjs';
import { deleteSession, getSession, listSessions, saveSession } from '../session-store/index.mjs';
import { readJson, removeFile, writeJsonAtomic } from '../store.mjs';
import { loggableId } from './admit.mjs';
import { allowedRoots, captureFolders, foldersHash, matchFolder, TEMP_ROOTS } from './folders.mjs';
import { buildRecord, RECORDER_VERSION } from './record.mjs';
import { ADAPTERS } from './registry.mjs';

export const CAPTURE_INDEX_PATH = join(STATE_DIR, 'capture', 'index.json');

const INDEX_VERSION = 1;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** No new file is started after this: the job's lock counts as abandoned after 10 minutes. */
const BUDGET_MS = 4 * 60 * 1000;
const SAVE_INDEX_MS = 5000;

/** Tried again on every run. Every other code stands until the file changes. */
const RETRIED = new Set(['waiting', 'unreadable', 'store-failed']);
const FAILURES = new Set(['unreadable', 'store-failed', 'unsupported-format', 'verify-failed']);

/** Looked up from outside the transcript or given by a person, so a new recording cannot recreate them. */
const KEPT_FIELDS = ['title', 'description', 'ticket', 'prNumber', 'prUrl', 'contextResolvedAt'];

export const harnessHome = (env = process.env) => env.METASKILLS_HARNESS_HOME?.trim() || homedir();

const positive = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback);

function settingsOf(config) {
  const capture = config.capture ?? {};
  const scan = capture.scan ?? {};
  return {
    matcher: capture.matcher,
    limits: scan,
    idleMs: positive(capture.idleSweepMinutes, 30) * 60 * 1000,
    firstRunMs: positive(scan.firstRunDays, 30) * DAY,
    maxBytes: positive(scan.maxStoredMb, 100) * 1024 * 1024,
    maxSessions: positive(capture.retention?.maxFinalizedSessions, 2000),
  };
}

const keyOf = (path) => createHash('sha256').update(path).digest('hex');
const fingerprint = (file) => `${file.size}:${Math.round(file.mtimeMs)}`;

/** An id names a file in the spool and in one store, and it comes from a file somebody else wrote. */
const usableId = (id) => typeof id === 'string' && /^\w[\w.-]*$/.test(id) && loggableId(id) !== null;

function readIndex(path) {
  const index = readJson(path);
  return index?.v === INDEX_VERSION && index.files && typeof index.files === 'object'
    ? index : { v: INDEX_VERSION, foldersHash: null, lastScan: null, files: {} };
}

/** Decides which folder a session belongs to, following a subagent to the session that started it. */
function decider({ folders, denyRoots, filesOf }) {
  const headers = new Map();
  const decisions = new Map();

  const headerOf = async (file) => {
    if (!headers.has(file.path)) headers.set(file.path, await file.adapter.header(file.path));
    return headers.get(file.path);
  };

  /** The file of session `id`, by the raw id every agent puts in the file name. */
  const fileOf = async (adapter, id) => {
    const raw = id.startsWith(`${adapter.id}-`) ? id.slice(adapter.id.length + 1) : id;
    for (const file of filesOf(adapter)) {
      if (basename(file.path, '.jsonl').endsWith(raw) && (await headerOf(file)).sessionId === id) return file;
    }
    return null;
  };

  /** The start of the first prompt; the header holds it only when it was read anyway. */
  const openingOf = async (file, header) => {
    if (header.opening) return header.opening;
    try {
      for await (const ev of file.adapter.events(file.path, { end: file.size, header })) if (ev.k === 'turn') return ev.text;
    } catch (err) {
      if (err?.code !== 'unsupported-format') throw err;
    }
    return null;
  };

  const decide = async (file, above = []) => {
    if (decisions.has(file.path)) return decisions.get(file.path);
    const header = await headerOf(file);
    let decision;
    if (header.undecided) {
      decision = { code: 'unmatched', folder: null };
    } else {
      const parentFile = header.parentId ? await fileOf(file.adapter, header.parentId) : null;
      const parent = parentFile && !above.includes(parentFile.path) && parentFile.path !== file.path
        ? await decide(parentFile, [...above, file.path]) : null;
      decision = matchFolder(header.cwd, folders, { denyRoots, parent });
      // Asked last, and only of a session that would be recorded: it can mean reading past the header.
      if (decision.code === 'match' && startsHubRun(parent ? header.opening : await openingOf(file, header))) {
        decision = { code: 'hub-run', folder: null };
      }
    }
    decisions.set(file.path, decision);
    return decision;
  };
  return { headerOf, decide };
}

/** Build the record of one matched session: `{ record, children }` or `{ code }`. */
async function build(file, header, folder, { folders, settings }) {
  let unsupported = false;
  // buildRecord calls every error `unreadable`, which is retried; an old format never gets better.
  async function* events() {
    try {
      yield* file.adapter.events(file.path, { end: file.size, header });
    } catch (err) {
      if (err?.code !== 'unsupported-format') throw err;
      unsupported = true;
    }
  }
  const { record, reason, children } = await buildRecord({
    header,
    events: events(),
    folder,
    allowedRoots: allowedRoots(folders, header.cwd),
    limits: settings.limits,
    matcher: settings.matcher,
    harness: file.adapter.id,
    sourceFp: fingerprint(file),
  });
  if (unsupported) return { code: 'unsupported-format' };
  return record ? { record, children } : { code: reason };
}

/** Save over what is stored under the same id, keeping what the transcript cannot tell. */
async function store(record) {
  const existing = await getSession(record.sessionId);
  for (const field of KEPT_FIELDS) if (existing?.[field] !== undefined) record[field] = existing[field];
  const explicitFeedback = existing?.outcomeSignals?.explicitFeedback;
  // No `inSession`: that marks the verdict as still to be worked out.
  if (explicitFeedback) record.outcomeSignals = { explicitFeedback };
  record.capture.bytes = Buffer.byteLength(JSON.stringify(record));
  await saveSession(record);
}

/**
 * Remove the oldest scanned sessions, each with its subagents, until both limits hold. Returns their
 * ids. Only scanned sessions count and only they are removed: they can be read again from the agent's
 * own files, and a hook or Kiro record may be the only copy.
 */
async function evict({ maxBytes, maxSessions }) {
  const scanned = (await listSessions({ withSteps: false })).filter((s) => s.capture?.by === 'scan');
  const byId = new Map(scanned.map((s) => [s.sessionId, s]));
  const rootOf = (session) => {
    const seen = new Set();
    let at = session;
    while (byId.has(at.parentSessionId) && !seen.has(at.sessionId)) {
      seen.add(at.sessionId);
      at = byId.get(at.parentSessionId);
    }
    return at;
  };
  const groups = new Map();
  let bytes = 0;
  for (const s of scanned) {
    const root = rootOf(s);
    if (!groups.has(root.sessionId)) groups.set(root.sessionId, { ids: [], bytes: 0, endedAt: root.endedAt, counted: root.parentSessionId ? 0 : 1 });
    const group = groups.get(root.sessionId);
    group.ids.push(s.sessionId);
    group.bytes += s.capture.bytes || 0;
    bytes += s.capture.bytes || 0;
  }
  let count = [...groups.values()].reduce((n, g) => n + g.counted, 0);

  const gone = new Set();
  for (const group of [...groups.values()].sort((a, b) => String(a.endedAt).localeCompare(String(b.endedAt)))) {
    if (bytes <= maxBytes && count <= maxSessions) break;
    if (bytes <= maxBytes && !group.counted) continue; // a subagent alone does not bring the count down
    for (const id of group.ids) {
      await deleteSession(id);
      removeFile(sessionSpoolPath(id)); // or the sweep would bring it back as a hook record
      gone.add(id);
    }
    bytes -= group.bytes;
    count -= group.counted;
  }
  return gone;
}

/**
 * One scan. Returns
 *   { error, recorded: { <agent>: n }, subagents, linked, evicted, codes: { <code>: n }, partial, changed }
 * where `codes` counts what this run decided, and `changed` lists the recorded sessions whose outcome
 * must be worked out again. Nothing in it, or logged, comes from a session that was not recorded.
 *
 * `error` is 'settings-unreadable' when the folder settings cannot be used; nothing is read then.
 * `adapters`, `denyRoots`, `locations` and `statePath` are there for the tests.
 */
export async function scanSessions({
  home = harnessHome(), now = Date.now(), budgetMs = BUDGET_MS, log = () => {}, config = getConfig(),
  adapters = ADAPTERS, denyRoots = TEMP_ROOTS, ...folderOptions
} = {}) {
  const began = performance.now();
  const elapsed = () => performance.now() - began;
  const settings = settingsOf(config);
  const summary = { error: null, recorded: {}, subagents: 0, linked: 0, evicted: 0, codes: {}, partial: false, changed: [] };

  let folders;
  try { folders = captureFolders({ ...folderOptions, denyRoots, update: true }); } catch { folders = null; }
  if (!folders || folders.some((f) => f.error)) {
    log('scan: the recording settings cannot be read, so nothing was recorded (settings-unreadable)');
    return { ...summary, error: 'settings-unreadable' };
  }
  if (!folders.some((f) => f.record)) {
    log('scan: no folder is set to record');
    return summary;
  }

  const index = readIndex(CAPTURE_INDEX_PATH);
  const entries = index.files;
  const hash = foldersHash(folders);
  if (index.foldersHash !== hash) {
    // Forgotten at once rather than as each is reached, so a run cut short leaves none behind.
    for (const [key, e] of Object.entries(entries)) if (e.d === 'unmatched') delete entries[key];
    index.foldersHash = hash;
  }
  let savedAt = 0;
  const saveIndex = () => { writeJsonAtomic(CAPTURE_INDEX_PATH, index, { mode: 0o600 }); savedAt = elapsed(); };

  const ready = adapters.filter((a) => a.status === 'ready');
  const listed = new Map(); // key -> file
  const filesByAdapter = new Map();
  for (const adapter of ready.filter((a) => !a.scan)) {
    let files = [];
    try { files = await adapter.files(home); } catch { /* reported by its presence */ }
    files = files.map((f) => ({ ...f, adapter, key: keyOf(f.path) })).sort((a, b) => b.mtimeMs - a.mtimeMs);
    filesByAdapter.set(adapter, files);
    for (const f of files) listed.set(f.key, f);
    // A folder that cannot be listed says nothing about its files, so nothing is forgotten then.
    if (await adapter.presence(home) !== 'found') continue;
    for (const [key, e] of Object.entries(entries)) if (e.h === adapter.id && !e.s && !listed.has(key)) delete entries[key];
  }

  const holder = new Map(); // session id -> key of the file its record was made from
  const launchedBy = new Map(); // subagent id -> { parent, anchor }
  const noteLaunches = (e) => {
    for (const [child, anchor] of Object.entries(e.kids ?? {})) if (child !== e.s) launchedBy.set(child, { parent: e.s, anchor });
  };
  for (const [key, e] of Object.entries(entries)) if (e.s) { holder.set(e.s, key); noteLaunches(e); }

  const changed = new Set();
  const { headerOf, decide } = decider({ folders, denyRoots, filesOf: (adapter) => filesByAdapter.get(adapter) });

  const tooOld = (file) => file.mtimeMs < now - settings.firstRunMs;
  const needsWork = (file) => {
    const e = entries[file.key];
    if (!e || e.fp !== fingerprint(file) || RETRIED.has(e.d)) return true;
    if (e.d === 'evicted') return false;
    return e.d === 'too-old' ? !tooOld(file) : e.rv !== RECORDER_VERSION;
  };

  /** The index entry for one file. Throws when the file cannot be read. */
  const visit = async (file) => {
    const before = entries[file.key];
    if (tooOld(file) && !before?.s) return { d: 'too-old' };

    const { code, folder } = await decide(file);
    if (code !== 'match') return { d: code };
    const header = await headerOf(file);
    const id = header.sessionId;
    // From here on the session belongs to a recording folder. What an earlier run stored still stands.
    const kept = { folder: folder.key, ...(header.parentId ? { sub: true } : {}) };
    if (before?.s) for (const k of ['s', 'rec', 'last', 'bytes', 'kids']) kept[k] = before[k];
    if (!usableId(id) || (header.parentId && !usableId(header.parentId))) return { ...kept, d: 'unsupported-format' };

    if (now - file.mtimeMs < settings.idleMs) {
      const startedAt = typeof header.startedAt === 'number' ? header.startedAt : Date.parse(header.startedAt);
      const longRunning = now - startedAt > DAY && !(now - before?.rec < DAY);
      if (!longRunning) return { ...kept, d: 'waiting' };
    }

    // The same session can sit in two files, when it was resumed from another directory. The newer wins.
    const other = holder.get(id);
    if (other && other !== file.key) {
      if (listed.get(other)?.mtimeMs >= file.mtimeMs) return { folder: folder.key, d: 'recorded' };
      delete entries[other]?.s;
    }

    const built = await build(file, header, folder, { folders, settings });
    if (built.code) return { ...kept, d: built.code };
    const { record, children } = built;
    const launch = launchedBy.get(id);
    if (launch) Object.assign(record, { parentSessionId: launch.parent, parentAnchorToolUseId: launch.anchor });
    const kids = Object.fromEntries(children.filter((c) => usableId(c.childId)).map((c) => [c.childId, c.anchorToolUseId]));
    const entry = { ...kept, d: 'recorded', s: id, rec: now, last: record.endedAt, kids };
    try {
      await store(record);
      noteLaunches(entry);
      for (const [childId, anchor] of Object.entries(kids)) {
        const child = childId === id ? null : await getSession(childId);
        if (child?.capture?.by !== 'scan' || (child.parentSessionId === id && child.parentAnchorToolUseId === anchor)) continue;
        await saveSession({ ...child, parentSessionId: id, parentAnchorToolUseId: anchor });
        summary.linked += 1;
      }
    } catch {
      return { ...kept, d: 'store-failed' };
    }
    entry.bytes = record.capture.bytes;
    holder.set(id, file.key);
    changed.add(id);
    if (record.parentSessionId) {
      changed.add(record.parentSessionId);
      summary.subagents += 1;
    } else {
      summary.recorded[file.adapter.id] = (summary.recorded[file.adapter.id] || 0) + 1;
    }
    return entry;
  };

  const todo = [...listed.values()].filter(needsWork).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of todo) {
    if (elapsed() > budgetMs) { summary.partial = true; break; }
    let entry;
    // Any error may quote the file or name its path, so only the code is kept.
    try { entry = await visit(file); } catch { entry = { d: 'unreadable' }; }
    entries[file.key] = { h: file.adapter.id, fp: fingerprint(file), rv: RECORDER_VERSION, at: now, ...entry };
    summary.codes[entry.d] = (summary.codes[entry.d] || 0) + 1;
    if (elapsed() - savedAt > SAVE_INDEX_MS) saveIndex();
  }

  for (const adapter of ready.filter((a) => a.scan)) {
    try {
      // Its log lines name sessions before their folder is known, so none is passed on.
      const r = await adapter.scan({ home, accept: (cwd) => matchFolder(cwd, folders, { denyRoots }).folder });
      if (r.imported) summary.recorded[adapter.id] = r.imported;
      summary.linked += r.linked ?? 0;
    } catch {
      summary.codes.unreadable = (summary.codes.unreadable || 0) + 1;
    }
  }

  try {
    const gone = await evict(settings);
    summary.evicted = gone.size;
    for (const [key, e] of Object.entries(entries)) {
      if (!gone.has(e.s)) continue;
      if (!listed.has(key)) { delete entries[key]; continue; }
      entries[key] = { h: e.h, fp: e.fp, rv: e.rv, at: now, folder: e.folder, ...(e.sub ? { sub: true } : {}), d: 'evicted' };
    }
    for (const id of gone) changed.delete(id);
  } catch {
    summary.codes['store-failed'] = (summary.codes['store-failed'] || 0) + 1;
  }

  summary.changed = [...changed];
  const recorded = Object.values(summary.recorded).reduce((a, b) => a + b, 0);
  index.lastScan = { at: new Date(now).toISOString(), ms: Math.round(elapsed()), recorded, partial: summary.partial };
  saveIndex();

  const labels = Object.entries(summary.recorded).map(([id, n]) => `${n} ${adapters.find((a) => a.id === id).label}`);
  log(`scan: ${recorded} session(s) recorded${labels.length ? ` (${labels.join(', ')})` : ''}, ${summary.subagents} subagent session(s)`);
  const { recorded: _, ...rest } = summary.codes;
  if (Object.keys(rest).length) log(`scan: not recorded: ${Object.entries(rest).map(([code, n]) => `${n} ${code}`).join(', ')}`);
  if (summary.evicted) log(`scan: removed ${summary.evicted} of the oldest recorded session(s) to stay within the limits`);
  if (summary.partial) log('scan: stopped at the time limit; the next run continues');
  return summary;
}

const STATES = { found: 'ready', absent: 'absent', unreadable: 'unreadable' };

/**
 * What the settings page shows. Reads only the index, the folder settings and, for an agent with its
 * own importer, the session list; no agent file is opened. An agent's `state` is 'ready', 'absent',
 * 'unreadable', or 'pending' when it is on this machine but the hub cannot read it yet.
 */
export async function captureStatusReport({ home = harnessHome(), adapters = ADAPTERS, denyRoots = TEMP_ROOTS, ...folderOptions } = {}) {
  const index = readIndex(CAPTURE_INDEX_PATH);
  const entries = Object.values(index.files);
  const harnesses = [];
  for (const a of adapters) {
    const presence = await a.presence(home);
    harnesses.push({ id: a.id, label: a.label, state: a.status === 'pending' && presence === 'found' ? 'pending' : STATES[presence] });
  }
  const imported = adapters.filter((a) => a.scan);
  const sessions = imported.length ? await listSessions({ withSteps: false }) : [];

  const latest = (dates) => dates.filter(Boolean).sort().at(-1) ?? null;
  const folders = captureFolders({ ...folderOptions, denyRoots }).map((folder) => ({
    ...folder,
    harnesses: adapters.map(({ id, label, scan }) => {
      if (scan) {
        // Its records name only the last part of the folder, so work in a subfolder is not counted.
        const own = sessions.filter((s) => s.source === id && !s.parentSessionId && folder.path && s.repoName === basename(folder.path));
        return { id, label, found: own.length, recorded: own.length, waiting: 0, errors: {}, lastSessionAt: latest(own.map((s) => s.endedAt)) };
      }
      const own = entries.filter((e) => e.h === id && e.folder === folder.key && !e.sub);
      const errors = {};
      for (const e of own) if (FAILURES.has(e.d)) errors[e.d] = (errors[e.d] || 0) + 1;
      return {
        id,
        label,
        found: own.length,
        recorded: own.filter((e) => e.s).length,
        waiting: own.filter((e) => e.d === 'waiting').length,
        errors,
        lastSessionAt: latest(own.map((e) => e.last)),
      };
    }).filter((h) => h.found > 0),
  }));

  const totals = {};
  for (const e of entries) totals[e.d] = (totals[e.d] || 0) + 1;
  return { folders, harnesses, totals, lastScan: index.lastScan };
}
