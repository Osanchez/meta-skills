/**
 * session-blurb.mjs — a short natural-language summary of what a captured session was about,
 * reconstructed from the artifacts it produced: ticket references, commit subjects and PR titles
 * (descriptive by convention: `PROJ-NNNNN: <what was done>`), falling back to files-and-area
 * shape when a session made no commits.
 *
 * This is the fallback, NOT the first choice. The session's own first prompt — what the person
 * actually asked for — is captured by the UserPromptSubmit hook and stored as `session.prompt`
 * (absent when redaction could not verify it clean). Prefer that where it exists; the blurb answers
 * the same question from what the session DID rather than what it was asked.
 *
 * Everything here is deterministic and grounded in the transcript — no LLM, no cost, no guessing.
 */

import { ticketKeyRe, TICKET_KEY_SOURCE, PLACEHOLDER_TICKET_RE } from './ticket-key.mjs';

const TICKET_RE = ticketKeyRe('g');

/** Commit subjects a session produced, from `git commit -m "..."` in any of the shapes this
 *  workflow uses: a plain -m string, or the `-m "$(cat <<'EOF' … )"` / `-F -` heredoc forms. */
function commitSubjects(commands) {
  const subjects = [];
  for (const cmd of commands) {
    if (!/\bgit commit\b/.test(cmd)) continue;
    // Heredoc body: the first non-empty line after a <<'TAG' or <<TAG opener.
    const here = cmd.match(/<<-?\s*['"]?\w+['"]?\r?\n([\s\S]*?)(?:\r?\n\s*\w+\s*$|\r?\n[A-Z]+\s*[)"]?)/);
    if (here) {
      const first = here[1].split('\n').map((l) => l.trim()).find(Boolean);
      if (first) { subjects.push(first); continue; }
    }
    // Inline -m "subject" / -m 'subject'
    const inline = cmd.match(/-m\s+(["'])((?:(?!\1).)+)\1/);
    if (inline && !inline[2].includes('$(')) subjects.push(inline[2].trim());
  }
  // Dedupe, keep order.
  return [...new Set(subjects)];
}

function prTitles(commands) {
  const titles = [];
  for (const cmd of commands) {
    const m = cmd.match(/gh pr create[^\n]*?(?:-t|--title)\s+(["'])((?:(?!\1).)+)\1/);
    if (m) titles.push(m[2].trim());
  }
  return [...new Set(titles)];
}

/** @returns { blurb, tickets, commits, prTitles } */
export function sessionBlurb(session, classification = null) {
  const commands = (session?.steps || [])
    .map((s) => s?.tool_input?.command)
    .filter((c) => typeof c === 'string');
  const files = (session?.steps || [])
    .map((s) => s?.tool_input?.file_path ?? s?.tool_input?.path)
    .filter(Boolean);

  const tickets = [...new Set(commands.join('\n').match(TICKET_RE) || [])];
  const commits = commitSubjects(commands);
  const prs = prTitles(commands);
  const repo = classification?.repos?.anchor || session?.repoName || 'a repo';
  const work = classification?.workType?.type || 'work';

  let blurb;
  if (commits.length) {
    // The commit subjects ARE the narrative of what happened. Strip the ticket prefix for
    // readability since the ticket is shown separately.
    const clean = commits.map((c) => c.replace(new RegExp(`^${TICKET_KEY_SOURCE}:\s*`), ''));
    const lead = tickets.length ? `${tickets.join(', ')} · ${repo}` : repo;
    const body = clean.length === 1
      ? clean[0]
      : `${clean.length} commits: ${clean.slice(0, 3).join('; ')}${clean.length > 3 ? '; …' : ''}`;
    blurb = `${lead}: ${body}`;
  } else if (prs.length) {
    blurb = `${tickets[0] ? tickets[0] + ' · ' : ''}${repo}: opened PR "${prs[0]}"`;
  } else {
    // No commits — describe the shape. This is the honest fallback for exploratory sessions.
    const areas = (classification?.featureAreas || []).map((a) => (a.subArea ? `${a.area}/${a.subArea}` : a.area));
    const areaText = areas.length ? ` touching ${areas.slice(0, 3).join(', ')}` : '';
    const scope = files.length ? `across ${new Set(files).size} files` : `over ${commands.length} commands`;
    blurb = `${tickets.length ? tickets.join(', ') + ' · ' : ''}${work} session in ${repo} ${scope}${areaText}`;
  }

  return { blurb, tickets, commits, prTitles: prs };
}
