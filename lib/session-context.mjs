/**
 * session-context.mjs — the ground-truth title + description for a captured session.
 *
 * Instead of asking an LLM to summarize, we use the authoritative human-written values:
 *   - title       = the Jira ticket's summary (what the work was ABOUT)
 *   - description = the GitHub PR's description (what the change DID and why)
 *
 * Both are fetched once during capture-ingest and persisted on the session record, so the UI reads
 * stored values and never re-fetches. Best-effort: no ticket, no PR, or an unreachable Jira/GitHub just
 * leaves those fields null and the deterministic sessionBlurb() remains the fallback.
 *
 * Both lookups go through the integration clients in .ai-shared/integrations/ (jira_tool.py,
 * github_tool.py), never the `gh` CLI.
 *
 * Redaction still applies: a PR description could contain a pasted secret, so title and description
 * are run through redactText before they are stored or displayed — the same rule as everywhere else.
 */

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { redactText } from './redact.mjs';
import { REPO_ROOT, INTEGRATIONS_PYTHON, INTEGRATIONS_DIR } from './paths.mjs';
import { ticketKeyRe, TICKET_KEY_SOURCE, PLACEHOLDER_TICKET_RE } from './ticket-key.mjs';

const JIRA_TOOL = join(INTEGRATIONS_DIR, 'jira_tool.py');
const GITHUB_TOOL = join(INTEGRATIONS_DIR, 'github_tool.py');
const TICKET_RE = ticketKeyRe('g');
// PROJ-00000 is the devtools placeholder every metaskills commit carries — it is NOT a real Jira
// ticket. Resolving it would 404 on Jira and match a random unrelated PR on GitHub, attaching bogus
// context to the session. Skip it (and any all-zero variant) so those sessions resolve to null.
const PLACEHOLDER_RE = PLACEHOLDER_TICKET_RE;

function defaultExecGithub(args) {
  return execFileSync(INTEGRATIONS_PYTHON, [GITHUB_TOOL, ...args], { encoding: 'utf8', timeout: 15_000 });
}
function defaultExecJira(ticket) {
  return execFileSync(INTEGRATIONS_PYTHON, [JIRA_TOOL, 'get', ticket], { encoding: 'utf8', timeout: 20_000 });
}

function commandsOf(session) {
  return (session?.steps || []).map((s) => s?.tool_input?.command).filter((c) => typeof c === 'string');
}
export function firstTicket(session) {
  // Scan the tool commands AND the user prompt. Claude capture has no prompt (undefined → ''), so
  // this is a no-op there; Kiro stores the redacted prompt, which often names the ticket or branch
  // ("… on branch PROJ-10003 …") even when no command echoes it — so Kiro sessions can resolve their
  // Jira/GitHub context in cases a command-only scan (all Claude has) would miss.
  const haystack = [session?.prompt || '', ...commandsOf(session)].join('\n');
  const matches = haystack.match(TICKET_RE) || [];
  return matches.find((t) => !PLACEHOLDER_RE.test(t)) || null;
}

/** The Jira ticket summary line — jira_tool.py get prints `  PROJ-NNNNN: <summary>`. */
export function fetchTicketTitle(ticket, { execJira = defaultExecJira } = {}) {
  if (!ticket) return null;
  try {
    const out = execJira(ticket);
    const m = out.match(new RegExp(`^\\s*${ticket}[^:]*:\\s*(.+)$`, 'm'));
    return m ? m[1].trim() : null;
  } catch {
    return null; // no creds / not found / network — fall back
  }
}

/** The PR number, title and (length-capped) body for this session, from GitHub. */
export function fetchPrContext(session, { execGithub = defaultExecGithub } = {}) {
  const ticket = firstTicket(session);
  try {
    // Search the whole org — a session's ticket PR lives in web-app, go-services, etc., not
    // in the repo this process runs from. The search returns the title AND body, so one call gets
    // everything.
    if (!ticket) return null;
    const hits = JSON.parse(execGithub(['search', ticket, '--limit', '1', '--json']));
    if (!Array.isArray(hits) || !hits.length) return null;
    const pr = hits[0];
    const body = (pr.body || '').replace(/\r/g, '').trim().slice(0, 2000);
    if (!pr.title && !body) return null;
    return { number: String(pr.number), title: pr.title || '', body, repo: pr.repository || null, url: pr.html_url || null };
  } catch {
    return null;
  }
}

/**
 * Fetch the ground-truth context for one session. Title prefers the Jira ticket summary (falling
 * back to the PR title), description is the PR body. Both redacted. Returns null fields, never
 * throws.
 */
export function fetchSessionContext(session, { execGithub, execJira } = {}) {
  const ticket = firstTicket(session);
  const pr = fetchPrContext(session, { execGithub });
  const ticketTitle = fetchTicketTitle(ticket, { execJira });

  const rawTitle = ticketTitle || pr?.title || null;
  const title = rawTitle ? redactText(rawTitle).text : null;
  const description = pr?.body ? redactText(pr.body).text : null;

  return {
    ticket: ticket || null,
    prNumber: pr?.number || null,
    url: pr?.url || null,
    title,
    description,
    // true once we've attempted a fetch — even a null result is "resolved", so we don't retry
    // forever on a session that genuinely has no ticket or PR.
    resolved: true,
  };
}
