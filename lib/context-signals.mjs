/**
 * context-signals.mjs — signals derived from CAPTURED SESSIONS, with no dependency on the context
 * MCP.
 *
 * History: this file once read `context_resolve` / `context_read_item` calls out of the capture
 * log to recover task facets and offered doc pointers. That coupling is gone. Facets now come from
 * the session transcript itself (lib/session-facets.mjs) — stronger evidence, and available for
 * EVERY session rather than only the ones that happened to call the MCP. The MCP remains the
 * doc-pointer service agents call during real work; meta-skills simply no longer reads those calls.
 *
 * Removed with that cut: `detectDeadDocs` (its only signal was MCP fetch calls — catalog hygiene,
 * not skill authoring) and the `sourceDocs` seed that skill-gap candidates used to carry (the
 * MCP-offered pointers an author drafted from).
 *
 * `detectSkillGaps` has moved too, and changed shape on the way: it lives in `unserved-work.mjs`
 * as `detectUnservedWork`, which decides a VERDICT per row rather than reporting every bucket that
 * crossed a threshold as a skill gap. What stays here are the two primitives that survived —
 * observed skill usage and dead-skill detection — and `skillsUsedInSession` is what the new
 * detector reads to decide whether a task was served at all.
 *
 * Skill usage here is OBSERVED, not self-reported: it comes from actual `Skill` tool calls and
 * `openskills read` Bash commands in a session, never from a field the agent filled in.
 */

import { REPO_ROOT } from './paths.mjs';
import { listSkills } from './skill-locator.mjs';
import { partitionRealSessions } from './session-provenance.mjs';

const DEAD_WINDOW_DAYS = 90;

const OPENSKILLS_READ_RE = /openskills\s+read\s+([a-z0-9][a-z0-9-]*)/gi;
// An INSTALLED skill read straight off disk — how Kiro and Codex (and sometimes Claude) load one
// without the Skill tool. Codex installs into `.agents/skills`, and keeps its built-in skills under
// `.codex/skills/.system`. Only provider install dirs count: reading the canonical
// `.ai-shared/skills/<name>/` copy is someone EDITING the skill, not using it.
const INSTALLED_SKILL_MD_RE = /(?:^|[\s/'"])\.(?:claude|kiro|cursor|codex|agents)\/skills\/(?:\.system\/)?([a-z0-9][a-z0-9-]*)\/SKILL\.md\b/gi;

/**
 * The skill calls in ONE step: `[{ skill, via }]`, where `via` says how it was loaded —
 * `skill-tool` (Claude's Skill tool), `openskills` (`openskills read <name>`), or `read-skill-md`
 * (an installed SKILL.md read directly). Shared by the usage counts and the usage history, so the
 * two can never disagree about what counts as a use.
 */
export function skillCallsInStep(step) {
  const out = [];
  if (step?.tool_name === 'Skill' && typeof step.tool_input?.skill === 'string') {
    out.push({ skill: step.tool_input.skill, via: 'skill-tool' });
  }
  const command = step?.tool_input?.command;
  if (typeof command === 'string') {
    OPENSKILLS_READ_RE.lastIndex = 0;
    let m;
    while ((m = OPENSKILLS_READ_RE.exec(command)) !== null) out.push({ skill: m[1], via: 'openskills' });
    INSTALLED_SKILL_MD_RE.lastIndex = 0;
    while ((m = INSTALLED_SKILL_MD_RE.exec(command)) !== null) out.push({ skill: m[1], via: 'read-skill-md' });
  }
  const path = step?.tool_input?.file_path;
  if (typeof path === 'string') {
    INSTALLED_SKILL_MD_RE.lastIndex = 0;
    const m = INSTALLED_SKILL_MD_RE.exec(` ${path}`);
    if (m) out.push({ skill: m[1], via: 'read-skill-md' });
  }
  return out;
}

/** Skills OBSERVED in use during a session: `Skill` tool calls plus `npx openskills read <name>`
 *  Bash commands. This is the ground truth the old self-reported `skillsLoaded` never was. */
export function skillsUsedInSession(session) {
  const used = new Set();
  for (const step of session?.steps || []) for (const c of skillCallsInStep(step)) used.add(c.skill);
  return used;
}

/** Dead-skill candidates: canonical skills never observed in use within the window. Observed
 *  usage, so it carries no advisory caveat — but it only sees machines running the capture hooks. */
export function detectDeadSkills(sessions) {
  const cutoff = Date.now() - DEAD_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const used = new Set();
  // A skill loaded only by its own evaluation is not a skill in use.
  for (const session of partitionRealSessions(sessions).real) {
    if (new Date(session.finalizedAt).getTime() < cutoff) continue;
    for (const name of skillsUsedInSession(session)) used.add(name);
  }

  return listSkills()
    .map((s) => s.name)
    .filter((name) => !used.has(name))
    .map((name) => ({
      name,
      caveat: 'seen in recorded sessions only. Projects the hub doesn\'t record do not show up',
    }));
}

export { REPO_ROOT };
