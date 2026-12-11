/**
 * session-summary.mjs — one model-written line per SESSION, for the atlas to embed and cluster.
 *
 * This is the categorisation instrument, and it is deliberately a DIFFERENT instrument from
 * window-summary.mjs. The window summariser describes SHAPE ("reproduced, patched, re-ran until
 * green") because its reader judges procedure identity, and subject matter is noise there. The
 * atlas answers the opposite question — *what kind of work do our sessions do, across which parts
 * of the product* — so `task` here is ABOUT-ness on purpose. Neither summary may be quoted as
 * evidence for the other question.
 *
 * Same discipline as the window summariser, same reasons:
 *  - Goes through `resolveProvider`, so `assertEgressSafe` runs on every request body; each
 *    session is additionally checked individually first so one credential-shaped session costs
 *    only itself, not its whole batch.
 *  - Cached on CONTENT (contract + the exact rendered input), never on session id.
 *  - An absent summary reads as `unsummarised` — never an empty string, never a guess.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { getConfig } from './config.mjs';
import { checkEgressSafe } from './egress-guard.mjs';
import { deriveSessionFacets } from './session-facets.mjs';
import { sessionBlurb } from './session-blurb.mjs';
import { buildSessionSummarySchema } from './schemas/session-summary.mjs';

export const SESSION_SUMMARY_CACHE_PATH = join(STATE_DIR, 'session-summaries.json');
export const SESSION_SUMMARY_CONTRACT = 'v1';

/** Sessions per model call. */
export const SESSION_BATCH_SIZE = 8;
const CMD_CHARS = 120;
const EVIDENCE_LINES = 14;

/**
 * The closed work-type vocabulary. Closed on purpose: a free-text type fragments into synonyms
 * ("bugfix" / "fix" / "repair") and the dashboard needs countable categories. Anything the model
 * returns outside this list is stored as `other` with the raw string kept beside it — a wrong
 * guess coerced silently would be fabricated metadata.
 */
export const WORK_TYPES = [
  'implement',   // build a new capability or feature
  'fix',         // repair a defect
  'investigate', // diagnose, reproduce, answer a question — no lasting change intended
  'review',      // review a PR / ticket / diff
  'operate',     // run and manage infrastructure or the local stack
  'configure',   // set up tooling, environments, services
  'document',    // write or update docs/specs
  'author-tooling', // build or change this workspace's own pipeline/tooling
  'other',
];

const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();

/** Representative evidence lines: the files written, then a sample of commands run. */
function evidenceLines(session) {
  const writes = [];
  const commands = [];
  for (const s of session?.steps || []) {
    const fp = s?.tool_input?.file_path ?? s?.tool_input?.path;
    if ((s.tool_name === 'Edit' || s.tool_name === 'Write') && typeof fp === 'string') writes.push(fp);
    const cmd = s?.tool_input?.command;
    if (typeof cmd === 'string') commands.push(cmd);
    if (s.tool_name === 'Skill' && typeof s.tool_input?.skill === 'string') {
      commands.push(`Skill: ${s.tool_input.skill}`);
    }
  }
  const uniqWrites = [...new Set(writes)].slice(0, 6);
  // Sample commands evenly across the session rather than taking the first N — the first N of a
  // working day is "git status" ten ways, and the model would summarise the warm-up.
  const budget = EVIDENCE_LINES - uniqWrites.length;
  const sampled = [];
  if (commands.length && budget > 0) {
    const stride = Math.max(1, Math.floor(commands.length / budget));
    for (let i = 0; i < commands.length && sampled.length < budget; i += stride) sampled.push(commands[i]);
  }
  return [
    ...uniqWrites.map((f) => `  wrote: ${f}`),
    ...sampled.map((c) => {
      const t = clean(c);
      return `  ran: ${t.length > CMD_CHARS ? `${t.slice(0, CMD_CHARS)}…` : t}`;
    }),
  ];
}

/** One session rendered for the model. This exact text is also the cache-key content. */
export function renderSession(session) {
  const facets = deriveSessionFacets(session);
  const skills = [...new Set((session?.steps || [])
    .filter((s) => s.tool_name === 'Skill' && typeof s.tool_input?.skill === 'string')
    .map((s) => s.tool_input.skill))];
  const minutes = session?.startedAt && session?.endedAt
    ? Math.max(1, Math.round((new Date(session.endedAt) - new Date(session.startedAt)) / 60000)) : null;
  return [
    `### ${session.sessionId}`,
    `asked: ${session?.prompt ? `"${clean(session.prompt).slice(0, 300)}"` : '(no prompt captured)'}`,
    session?.title ? `titled: ${clean(session.title).slice(0, 160)}` : null,
    `repo: ${session?.repoName || 'unknown'} · ${session?.stepCount ?? (session?.steps || []).length} steps`
      + `${minutes ? ` · ${minutes} min` : ''} · outcome: ${session?.outcome || 'unknown'}`,
    facets.componentTypes?.length ? `component types: ${facets.componentTypes.join(', ')}` : null,
    skills.length ? `skills invoked: ${skills.join(', ')}` : 'skills invoked: none',
    `artifact summary: ${sessionBlurb(session)?.blurb || '(none)'}`,
    'evidence:',
    ...evidenceLines(session),
  ].filter(Boolean).join('\n');
}

export function sessionFingerprint(session) {
  return createHash('sha256')
    .update(`${SESSION_SUMMARY_CONTRACT}\n${renderSession(session)}`)
    .digest('hex').slice(0, 16);
}

export function loadSessionSummaryCache() {
  const data = readJson(SESSION_SUMMARY_CACHE_PATH, null);
  return data && typeof data === 'object' ? data : {};
}

export function saveSessionSummaryCache(cache) {
  writeJsonAtomic(SESSION_SUMMARY_CACHE_PATH, cache);
  return cache;
}

/** The cached summary for a session, or null. All three fields required — a partial entry is the
 *  old contract wearing the new version number. */
export function cachedSessionSummary(session, cache = loadSessionSummaryCache()) {
  const e = cache[sessionFingerprint(session)];
  return e && e.task && e.subject && e.workType ? e : null;
}

const SYSTEM = `You categorise ENGINEERING SESSIONS for a work-atlas dashboard. Each session is one
captured working period: what was asked, which repo, and a sample of what was written and run.

For each session return three fields:
  task     — ONE sentence: what this session was for, in the engineer's terms. Generic over
             identifiers: never include ticket numbers, PR numbers, branch names or URLs — say
             "a report-export API bug" not "PROJ-1007". This sentence is compared with other
             sessions' sentences to group similar work, so name the KIND of work and the AREA of
             the product it touched.
  subject  — the feature, component or system the work was about, in 2-6 words.
             Good: "report export API", "Okta login setup", "skill evaluation harness".
  workType — exactly one of: ${WORK_TYPES.join(' | ')}.

Rules:
- Judge from the evidence, not just the ask — a session asked one thing may have done another.
- "author-tooling" is for work ON this workspace's own pipeline/tooling (metaskills, .ai-shared,
  bench); product code work is never author-tooling.
- Do not speculate past the evidence. If the evidence is too thin to say, task must say so plainly
  ("brief session, nothing resolved") rather than invent a purpose.
- No preamble, no markdown.

Respond with a JSON object:
{ "<sessionId>": { "task": "...", "subject": "...", "workType": "..." }, ... }
containing exactly one entry per session, keyed by its sessionId.`;

/**
 * Summarise a batch of sessions in one call.
 * @returns Map<sessionId, {task, subject, workType, workTypeRaw?}> with `.dropped` attached.
 */
export async function summariseSessionBatch(sessions, { chatCompletion, config } = {}) {
  if (!sessions.length) return new Map();
  const chatFn = chatCompletion
    ?? (await (await import('./author.mjs')).resolveProvider(config ?? getConfig(), 'summaries'));
  const prompt = sessions.map((s) => renderSession(s)).join('\n\n');
  const res = await chatFn({
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
    responseFormat: { type: 'json_schema', schema: buildSessionSummarySchema(sessions.map((s) => s.sessionId), WORK_TYPES) },
  }, { config: config ?? getConfig(), job: 'summaries' });

  const text = typeof res === 'string'
    ? res
    : (res?.choices?.[0]?.message?.content ?? res?.content ?? res?.text ?? '');
  let parsed;
  try {
    parsed = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
  } catch {
    return Object.assign(new Map(), { dropped: [] });
  }
  const out = new Map();
  const dropped = [];
  for (const s of sessions) {
    const e = parsed?.[s.sessionId];
    if (!e) { dropped.push({ sessionId: s.sessionId, why: 'the model returned no entry for this session' }); continue; }
    if (typeof e.task !== 'string' || !e.task.trim()) {
      dropped.push({ sessionId: s.sessionId, why: 'no task returned' }); continue;
    }
    if (typeof e.subject !== 'string' || !e.subject.trim()) {
      dropped.push({ sessionId: s.sessionId, why: 'task returned but subject missing' }); continue;
    }
    const raw = clean(e.workType).toLowerCase();
    const workType = WORK_TYPES.includes(raw) ? raw : 'other';
    out.set(s.sessionId, {
      task: clean(e.task),
      subject: clean(e.subject),
      workType,
      // An out-of-vocabulary answer is kept visibly, never silently rewritten.
      ...(workType === 'other' && raw && raw !== 'other' ? { workTypeRaw: raw } : {}),
    });
  }
  out.dropped = dropped;
  return out;
}

/**
 * Summarise every session that has no current summary, writing through the cache.
 * `dryRun` renders what WOULD be sent and calls nothing.
 */
export async function summariseSessions(sessions, {
  chatCompletion, config, dryRun = false, batchSize = SESSION_BATCH_SIZE, log = () => {},
} = {}) {
  const cache = loadSessionSummaryCache();
  const uncached = sessions.filter((s) => !cachedSessionSummary(s, cache));

  // Per-session egress check BEFORE batching, so a blocked session costs only itself.
  const blocked = [];
  const todo = [];
  for (const s of uncached) {
    const verdict = checkEgressSafe(renderSession(s));
    if (verdict.safe) todo.push(s);
    else blocked.push({ sessionId: s.sessionId, reasons: verdict.reasons });
  }
  for (const b of blocked) log(`BLOCKED ${b.sessionId}: ${b.reasons.join(', ')} — not sent, not summarised`);

  const batches = [];
  for (let i = 0; i < todo.length; i += batchSize) batches.push(todo.slice(i, i + batchSize));

  if (dryRun) {
    return {
      dryRun: true,
      cached: sessions.length - uncached.length,
      toSummarise: todo.length,
      blocked,
      batches: batches.length,
      samplePrompt: batches[0] ? batches[0].map((s) => renderSession(s)).join('\n\n') : null,
    };
  }

  let written = 0;
  let failed = 0;
  const failures = [];
  for (const [i, batch] of batches.entries()) {
    log(`summarising session batch ${i + 1}/${batches.length} (${batch.length} session(s))`);
    let got;
    try {
      got = await summariseSessionBatch(batch, { chatCompletion, config });
    } catch (err) {
      log(`  batch ${i + 1} failed: ${err.message}`);
      failed += batch.length;
      continue;
    }
    for (const d of got.dropped || []) failures.push(d);
    for (const s of batch) {
      const e = got.get(s.sessionId);
      if (!e) { failed += 1; continue; }
      cache[sessionFingerprint(s)] = { ...e, at: new Date().toISOString() };
      written += 1;
    }
    saveSessionSummaryCache(cache);
  }
  return {
    dryRun: false,
    cached: sessions.length - uncached.length,
    written,
    failed,
    failures,
    blocked,
    batches: batches.length,
  };
}
