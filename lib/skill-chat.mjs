/**
 * skill-chat.mjs — a conversation with the configured authoring harness, about ONE staged skill.
 *
 * The gap it fills: auto-fix is a single shot against a fixed checklist, and manual editing assumes
 * you already know what to write. Neither helps with "I know roughly what this skill should do,
 * talk me through it." This is that path — and it reuses whatever harness Settings already selects,
 * so a conversation runs on the same engine as authoring rather than introducing a second one.
 *
 * Design decisions worth stating, because each rules out an easier version:
 *
 *   STATELESS. The server keeps no session. The client sends the transcript back each turn, which
 *   is the same posture as the rest of this system — no conversation to lose, expire, or leak
 *   between reviewers, and a restart costs nothing.
 *
 *   THE TRANSCRIPT IS ONE USER MESSAGE. `buildPrompt` (llm-json.mjs) flattens roles and labels
 *   only assistant turns, so a multi-turn array would render user turns bare and ambiguous. Rather
 *   than change a function authoring depends on, the transcript is formatted explicitly here.
 *
 *   FILES ARE PROPOSED, NEVER WRITTEN. The model returns file contents; applying them is a separate,
 *   explicit act by the reviewer. A chat that silently rewrote the draft would put model output into
 *   a package under review with nobody having chosen it — the same reason auto-fix writes only to
 *   staging and re-measures rather than claiming success.
 *
 *   CHANGED 2026-09-25, at the owner's request: the review page merged Files and chat into one
 *   workspace where the agent's files land in the staged draft as soon as a turn ends, and the
 *   editor fills in live while it writes. What replaces the Apply step is UNDO — every turn is
 *   snapshotted first (lib/chat-undo.mjs) — plus the same limits as before: staging only, the path
 *   allowlist, gates re-run on every write, nothing reaches the library without approval.
 *   This module still only RETURNS files; the route does the writing, so the turn stays testable.
 */

import { getConfig } from './config.mjs';
import { getCandidate } from './candidates.mjs';
import { stagingSkillDir } from './paths.mjs';
import { listStagedTree } from './staging.mjs';
import { readText } from './store.mjs';
import { enrichRows } from './remediation.mjs';
import { loadCreatingSkillsGuideExcerpt, skillHomeText, declarationsSection, domainLibrarySection } from './prompt.mjs';
import { parseAuthorResponse, escapeControlCharsInStrings } from './author.mjs';
import { join } from 'node:path';
import { SKILL_CHAT_SCHEMA, INTAKE_SCHEMA } from './schemas/skill-chat.mjs';

/** Keep the prompt bounded. A long conversation is re-sent every turn, so an unbounded transcript
 *  grows cost quadratically — and the oldest turns are the least relevant to the next edit. */
export const MAX_TURNS = 20;
const MAX_FILE_CHARS = 12000;

function truncate(text, max) {
  const t = String(text ?? '');
  return t.length <= max ? t : `${t.slice(0, max)}\n… [truncated, ${t.length - max} more characters]`;
}

/** What the agent is told about the skill it is helping with: the brief, the current files, and
 *  exactly which checks are failing. Without the failures it gives generic advice about a draft
 *  whose specific problems are already known. */
export function buildChatContext(candidate) {
  const dir = stagingSkillDir(candidate.id, candidate.skillName);
  const { files } = listStagedTree(candidate.id, candidate.skillName);
  const skillMd = readText(join(dir, 'SKILL.md'), '');
  const failed = enrichRows(candidate.gateResult?.rows ?? []).filter((r) => r.pass === false);

  return [
    `## The skill: ${candidate.skillName}`,
    candidate.brief
      ? `\nIt was described by a person, not distilled from observed work. What they asked for:\n`
        + `${candidate.brief.purpose}\n`
        + (candidate.brief.failureMode ? `Failure it prevents: ${candidate.brief.failureMode}\n` : '')
        + (candidate.brief.testing ? `How it should be tested: ${candidate.brief.testing}\n` : '')
      : '\nIt was distilled from a cluster of real sessions.',
    `\n## Files currently in the staged package\n\n${files.length ? files.map((f) => `- ${f}`).join('\n') : '(none)'}`,
    `\n## Current SKILL.md\n\n${truncate(skillMd, MAX_FILE_CHARS) || '(empty)'}`,
    failed.length
      ? `\n## Checks currently FAILING\n\n${failed.map((r) => {
        const bits = [`- ${r.label}`];
        if (r.findings?.length) bits.push(`  found: ${r.findings.join('; ')}`);
        if (r.expected) bits.push(`  expected: ${r.expected}`);
        if (r.fix) bits.push(`  fix: ${r.fix}`);
        return bits.join('\n');
      }).join('\n')}`
      : '\n## Checks\n\nNothing is currently failing.',
  ].join('\n');
}

const LIBRARY_RULES = domainLibrarySection();

const SYSTEM = `You are helping an engineer write ONE skill, in conversation. A skill is a
procedural runbook an AI agent loads to do a specific job.

Be concise and concrete. Ask a question when the answer would change what you write; otherwise
propose something and say what you assumed.

You may propose file contents. Only these paths are writable:
  SKILL.md
  references/<name>  scripts/<name>  templates/<name>  assets/<name>   (one level each)
  tests/<anything>                                                     (any depth)

Rules you must not break:
- Never propose a path outside that list, an absolute path, or one containing "..".
- Never reference .claude/skills/, .cursor/ or .kiro/ — the canonical source is ${skillHomeText()}.
- Never include an absolute home directory path.
- Do not weaken or delete content purely to make a check pass. If a check looks wrong, say so.
- A skill needs a real test under tests/ to be approvable. A test full of placeholders does not
  count — the gate detects and rejects it.
${LIBRARY_RULES ? `\n${LIBRARY_RULES}\n\n${declarationsSection()}\n` : ''}
Reply with a single JSON object and nothing else, "reply" FIRST:
{"reply": "<your message to the engineer>", "files": [{"path": "...", "content": "..."}]}
Include "files" ONLY when you are changing files this turn; omit it otherwise. Every file you return
is WRITTEN to the staged draft as soon as your turn ends (the engineer can undo the turn), so return
only files you mean to change, each with its COMPLETE new content — never a fragment or a diff.`;

/** Format the transcript for a harness that flattens roles. Explicit labels, because the shared
 *  flattener labels only assistant turns and a bare user turn is ambiguous mid-conversation. */
function renderTranscript(history, message) {
  const turns = history.slice(-MAX_TURNS).map((m) => (
    m.role === 'assistant' ? `ASSISTANT: ${m.content}` : `ENGINEER: ${m.content}`
  ));
  turns.push(`ENGINEER: ${message}`);
  return turns.join('\n\n');
}

export function buildChatMessages({ candidate, history = [], message, guideExcerpt }) {
  return [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: `${buildChatContext(candidate)}\n\n`
        + `${guideExcerpt ? `## Authoring conventions\n\n${guideExcerpt}\n\n` : ''}`
        + `## Conversation so far\n\n${renderTranscript(history, message)}`,
    },
  ];
}

/**
 * One conversational turn. Returns `{ reply, files }` where `files` is a PROPOSAL — nothing is
 * written here. `opts.chatCompletion` is injectable so tests exercise the real flow without a model.
 */
export async function skillChatTurn(candidateId, { history = [], message }, opts = {}) {
  const config = opts.config ?? getConfig();
  const candidate = getCandidate(candidateId);
  if (!candidate) throw new Error(`candidate not found: ${candidateId}`);
  if (!message || !String(message).trim()) throw new Error('message is required');

  const { resolveProvider } = await import('./author.mjs');
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'chat'));

  const messages = buildChatMessages({
    candidate, history, message: String(message).trim(),
    guideExcerpt: loadCreatingSkillsGuideExcerpt(1500),
  });

  const response = await chatFn({ messages, responseFormat: { type: 'json_schema', schema: SKILL_CHAT_SCHEMA } }, { config, candidateId, onProgress: opts.onProgress, job: 'chat' });
  const raw = response?.choices?.[0]?.message?.content ?? response?.content ?? '';
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);

  // A conversational reply legitimately has no files, so parseAuthorResponse (which REQUIRES a
  // non-empty files[]) is only used when files are actually present — otherwise a perfectly good
  // answer would be rejected for not proposing an edit.
  let parsed;
  try {
    // The same raw-newline repair authoring uses: file contents are markdown, and a model that
    // writes a literal newline inside a JSON string would otherwise lose the whole turn.
    const json = (await import('./llm-json.mjs')).extractJsonObject(text);
    try { parsed = JSON.parse(json); } catch { parsed = JSON.parse(escapeControlCharsInStrings(json)); }
  } catch {
    // Not JSON: treat the whole response as the reply rather than failing the turn. Losing a useful
    // answer to a formatting slip is worse than showing it unstructured.
    return { reply: text.trim(), files: [], structured: false };
  }

  const files = Array.isArray(parsed.files) ? parsed.files : [];
  if (files.length) {
    parseAuthorResponse(JSON.stringify({ files })); // shape-check only; throws on malformed
    const now = getCandidate(candidateId);
    if (now?.status !== candidate.status) throw new Error(`the draft is "${now?.status ?? 'gone'}" now, so the files were not written`);
  }
  return { reply: String(parsed.reply ?? '').trim() || '(no message)', files, structured: true };
}

// ─────────────────────────── intake: the conversation BEFORE a skill exists ───────────────────────

const INTAKE_SYSTEM = `You are interviewing an engineer to define ONE new skill before it is
written. A skill is a procedural runbook an AI agent loads to do a specific job.

Your job is to ask, not to assume. Ask ONE focused question at a time. Keep replies short.

You need four things before the skill can be drafted:
1. name        — lower-case letters, digits and hyphens, 2-61 chars. Specific, not a category.
2. purpose     — what the skill does and when an agent should reach for it. This becomes the
                 description a router matches against, so vagueness here makes it unroutable.
3. failureMode — what goes wrong WITHOUT it. A skill with no named failure is unfocused and tends
                 to regress; the quality rubric scores this directly.
4. testing     — how a test would tell a right answer from a wrong one. Without this the skill can
                 never be measured, and an unmeasured skill cannot be approved.

Infer what you reasonably can from what the engineer says rather than interrogating them for all
four. If they give you a good description up front, propose the rest and ask them to confirm.

NEVER re-ask something they have already answered. When they have covered a field, state back what
you understood and ask whether anything ELSE applies — "so the failure is X; is that the only way
this goes wrong, or are there other implications?". A confirmation invites the additions a fresh
question misses: there is usually more than one failure mode, and re-asking reads as not listening.

If an existing skill already covers this ground, SAY SO and name it — two skills describing the same
job degrade routing for both. Suggest sharpening the scope or editing the existing one instead.

Reply with a single JSON object and nothing else:
{"reply": "<your message>", "proposal": {"skillName":"...","purpose":"...","failureMode":"...","testing":"..."}}
Include "proposal" ONLY once you have all four and the engineer has not objected — it puts a
Create button in front of them. Omit it on every other turn.`;

export async function intakeChatTurn({ history = [], message }, opts = {}) {
  const config = opts.config ?? getConfig();
  if (!message || !String(message).trim()) throw new Error('message is required');

  const { resolveProvider } = await import('./author.mjs');
  const chatFn = opts.chatCompletion ?? (await resolveProvider(config, 'chat'));

  // The existing library, so an overlap is caught while it is still cheap to change course rather
  // than the duplicate gate reporting it after a draft has been authored and gated.
  const known = opts.existingSkills ?? (await import('./library-eval.mjs')).listSkillNames();
  const messages = [
    { role: 'system', content: INTAKE_SYSTEM },
    {
      role: 'user',
      content: `## Skills that already exist\n\n${known.length ? known.join(', ') : '(none)'}\n\n`
        + `## Conversation so far\n\n${renderTranscript(history, String(message).trim())}`,
    },
  ];

  const response = await chatFn({ messages, responseFormat: { type: 'json_schema', schema: INTAKE_SCHEMA } }, { config, job: 'chat' });
  const raw = response?.choices?.[0]?.message?.content ?? response?.content ?? '';
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);

  let parsed;
  try {
    parsed = JSON.parse((await import('./llm-json.mjs')).extractJsonObject(text));
  } catch {
    return { reply: text.trim(), proposal: null, structured: false };
  }

  // A proposal is only offered when it is COMPLETE and its name is legal. A half-filled one would
  // put a Create button in front of the engineer that the create endpoint would then reject.
  const p = parsed.proposal;
  const valid = p && /^[a-z0-9][a-z0-9-]{1,60}$/.test(String(p.skillName ?? ''))
    && String(p.purpose ?? '').trim().length >= 20;
  return {
    reply: String(parsed.reply ?? '').trim() || '(no message)',
    proposal: valid ? {
      skillName: String(p.skillName).trim(),
      purpose: String(p.purpose).trim(),
      failureMode: String(p.failureMode ?? '').trim(),
      testing: String(p.testing ?? '').trim(),
    } : null,
    structured: true,
  };
}
