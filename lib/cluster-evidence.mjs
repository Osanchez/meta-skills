/**
 * cluster-evidence.mjs — what a cluster's sessions ACTUALLY DID, in a form a human can read
 * before naming a skill.
 *
 * The clustering key (cluster.mjs `shapeKey`) is `repo::tool+tool+tool`. That is a deliberately
 * coarse proxy for "recurring work of the same kind" — it is NOT a task match, and it is not a
 * description of anything. Shown on its own it asks a reviewer to name a skill from
 * `dev-tools::Bash+Edit+Write`, which is unanswerable: the authoring model is handed the full
 * transcripts (prompt.mjs `formatSessions`), while the person deciding what to call the result saw
 * a tool list. This module closes that asymmetry with the same evidence, summarized.
 *
 * Everything here is DERIVED FROM THE TRANSCRIPT and deterministic — no model call, no cost, no
 * inference beyond counting. The two facts that carry the most naming signal are the commit
 * subjects (descriptive by convention) and the recurring command verbs, because a procedure IS
 * its sequence of commands.
 *
 * It also makes the proxy's failure mode visible rather than hiding it: sessions grouped by tool
 * set can be entirely unrelated work, so `sharedAreas` reports the feature areas common to EVERY
 * session, and an empty one is surfaced as a caveat instead of being quietly omitted.
 */

import { classifySession } from '../classification/classify.mjs';
import { sessionBlurb } from './session-blurb.mjs';
import { skillsUsedInSession } from './context-signals.mjs';

/** Tools whose first argument is a real subcommand worth keeping — `npm run ms:eval` and
 *  `gh pr create` are procedures; `npm` and `gh` alone are not. */
const MULTI_WORD_TOOLS = new Set([
  'npm', 'npx', 'yarn', 'pnpm', 'git', 'gh', 'docker', 'podman', 'kubectl', 'systemctl', 'go',
  'cargo', 'poetry', 'pip', 'apt', 'brew', 'aws', 'jira',
]);

/** Wrappers that are never the point of the command — the verb is whatever they run. */
const PREFIX_PROGRAMS = new Set(['sudo', 'timeout', 'env', 'nohup', 'time', 'nice', 'stdbuf', 'command']);

/**
 * Ubiquitous file-poking. Present in every session regardless of what it was doing, so it always
 * wins on raw count and pushes the commands that actually identify the procedure
 * (`npm run ai:selftest`, `podman exec …`, `python jira_tool.py`) off the end of a top-N list.
 * Held back from that list rather than deleted — the count is reported so nothing vanishes
 * silently.
 */
const NAVIGATION_PROGRAMS = new Set([
  'grep', 'rg', 'ag', 'ls', 'cat', 'sed', 'awk', 'find', 'head', 'tail', 'wc', 'cut', 'sort',
  'uniq', 'tree', 'file', 'stat', 'less', 'more', 'basename', 'dirname', 'realpath', 'pwd', 'which',
]);

/** Shell noise that describes no procedure — dropped so the top-commands list is signal only. */
const IGNORED_PROGRAMS = new Set([
  'cd', 'echo', 'export', 'true', 'false', 'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done',
  'while', 'case', 'esac', 'source', '.', 'set', 'unset', 'exit', 'printf', 'sleep', 'return',
]);

const WORD = /^[A-Za-z][A-Za-z0-9:._-]*$/;
const SCRIPT_ARG = /\.(py|sh|bash|mjs|cjs|js|ts|rb|pl|go)$/;
const HEREDOC_OPEN = /^<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/;

/**
 * Split a shell command into its top-level commands.
 *
 * Quote- and heredoc-aware on purpose. These transcripts are one-liners like
 * `cmd && echo "===" && cmd2` (so splitting only at the head loses most of what ran) that also
 * embed whole scripts: `python3 - <<'PY' … PY`, `node -e "…"`. A naive split on newlines reads
 * those script bodies as commands and reports `import`, `const` and `SELECT` as things the
 * session ran — presenting the transcript's own contents back as evidence of a procedure. So
 * heredoc bodies are skipped entirely, and quoted text never splits.
 *
 * Only the FIRST stage of a pipeline is kept: `grep x | head` is a grep, not a head.
 */
export function splitTopLevel(command) {
  const segments = [];
  let buf = '';
  let quote = null;
  let discard = false;          // inside the tail of a pipeline
  let i = 0;
  const push = () => { if (buf.trim()) segments.push(buf.trim()); buf = ''; };
  const take = (text) => { if (!discard) buf += text; };
  const separate = () => { push(); discard = false; };

  while (i < command.length) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) { take(command.slice(i, i + 2)); i += 2; continue; }
      if (ch === quote) quote = null;
      take(ch); i += 1; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; take(ch); i += 1; continue; }
    if (ch === '\\' && command[i + 1] === '\n') { take(' '); i += 2; continue; }

    const here = HEREDOC_OPEN.exec(command.slice(i));
    if (here) {
      const tag = here[2];
      i += here[0].length;
      const nl = command.indexOf('\n', i);
      if (nl === -1) { take(command.slice(i)); break; }
      take(` ${command.slice(i, nl)}`);            // anything else on the opener's own line
      const rest = command.slice(nl + 1);
      const close = new RegExp(`^[ \t]*${tag}[ \t]*$`, 'm').exec(rest);
      i = close ? nl + 1 + close.index + close[0].length : command.length;
      continue;
    }

    if (ch === '\n' || ch === ';') { separate(); i += 1; continue; }
    if (ch === '&' && command[i + 1] === '&') { separate(); i += 2; continue; }
    if (ch === '|' && command[i + 1] === '|') { separate(); i += 2; continue; }
    if (ch === '|') { push(); discard = true; i += 1; continue; }
    take(ch); i += 1;
  }
  push();
  return segments;
}

/** The verb of one already-split segment — `git diff`, `npx openskills read`, `pytest`. */
function segmentVerb(segment) {
  // Leading VAR=value assignments belong to the command that follows them.
  let tokens = segment.trim().replace(/^[({\s]+/, '').split(/\s+/)
    .filter((t) => t && !/^[A-Z_][A-Z0-9_]*=/.test(t));
  // Unwrap wrappers (`sudo`, `timeout 60`, …) until the real program is in front.
  let guard = 0;
  while (tokens.length && PREFIX_PROGRAMS.has(tokens[0].replace(/^.*\//, '')) && guard++ < 4) {
    tokens = tokens.slice(1).filter((t, idx) => !(idx === 0 && /^[\d.]+[smhd]?$/.test(t)));
  }
  const program = (tokens[0] || '').replace(/^.*\//, '');   // /usr/bin/git -> git
  if (!program || !WORD.test(program) || IGNORED_PROGRAMS.has(program)) return null;

  // `python -m <module>`: the MODULE is the verb.
  //
  // Measured, this is why the sink was empty for most web-app test runs. The container fix below
  // recovers the inner command, but the inner command in this workspace is
  // `python3.11 -m pytest tests/…`, whose verb came back as `python3.11` — the interpreter, which
  // every python invocation shares — so `verificationSink` saw no runner and the window read as
  // "nothing was ever proven". Across 121 live windows the sink named `pytest` exactly ONCE, in a
  // workspace whose documented way to run pytest is `podman exec app-tools … -m pytest`.
  if (/^python3?(\.\d+)?$/.test(program)) {
    const m = tokens.indexOf('-m');
    if (m >= 0 && tokens[m + 1] && WORD.test(tokens[m + 1])) return tokens[m + 1];
  }

  // `bash -lc "<command>"` / `sh -c "<command>"`: the verb is inside the quoted string.
  //
  // The other spelling the corpus uses, and for the same reason — a container exec that has to cd
  // first is written `podman exec <c> bash -lc 'cd /usr/src/app && python3.11 -m pytest …'`.
  // Its verb was `bash`, so an entire class of real verification disappeared behind a shell.
  if (/^(?:ba|z|k)?sh$/.test(program)) {
    const flag = tokens.findIndex((t) => /^-[a-z]*c$/.test(t));
    if (flag >= 0) {
      const inner = segment.slice(segment.indexOf(tokens[flag]) + tokens[flag].length)
        .trim().replace(/^["']|["']$/g, '');
      // The last segment of the inner command: `cd /x && pytest tests/` is a pytest run, and the
      // `cd` in front of it is plumbing this module already knows to discard.
      const verbs = inner ? splitTopLevel(inner).map(segmentVerb).filter(Boolean) : [];
      const real = verbs.filter((verbText) => !/^cd\b/.test(verbText));
      if (real.length) return real[real.length - 1];
    }
  }

  // A container exec: the CONTAINER NAME is a parameter, the command inside it is the verb.
  //
  // Truncating at three tokens made the verb `podman exec app-tools` — so `podman exec
  // app-tools pytest` and `podman exec web-app-dev python manage.py migrate` were
  // "the same command", while the same pytest run in a differently-named container was a different
  // one. That is the container-as-key version of the mistake verificationSink already documents for
  // test FILES, and it costs more here: this repo's own rules say the way to run pytest is
  // `podman exec app-tools pytest`, so real web-app sessions were losing their strongest
  // clustering facet to a name that differs per machine and per replica.
  //
  // The `podman exec ` prefix is KEPT, not dropped: reaching into a container is itself part of the
  // procedure, and `integrationSurface` reads exactly that prefix to record the container surface.
  if ((program === 'podman' || program === 'docker') && /^(exec|run)$/.test(tokens[1] || '')) {
    // Everything after the CONTAINER NAME, with its flags intact.
    //
    // This used to recurse into a flag-FILTERED token list, which threw away the very flags that
    // carry the inner command: `-m` in `python3.11 -m pytest`, `-lc` in `bash -lc "…"`. So the two
    // spellings this workspace actually uses both came back as the interpreter — `podman exec
    // python3.11`, `podman exec bash` — and the runner never reached the verification sink.
    const after = tokens.slice(2);
    const nameAt = after.findIndex((t) => !t.startsWith('-'));
    const innerTokens = nameAt >= 0 ? after.slice(nameAt + 1) : [];
    const inner = innerTokens.length ? segmentVerb(innerTokens.join(' ')) : null;
    const containerName = nameAt >= 0 ? after[nameAt] : null;
    return inner
      ? `${program} ${tokens[1]} ${inner}`
      : `${program} ${tokens[1]}${containerName ? ` ${containerName}` : ''}`;
  }

  const parts = [program];
  if (MULTI_WORD_TOOLS.has(program)) {
    for (const token of tokens.slice(1)) {
      if (parts.length >= 3) break;
      if (token.startsWith('-')) continue;        // a flag is not a subcommand
      if (!WORD.test(token)) break;               // a path, glob or quoted arg ends the verb
      parts.push(token);
    }
    return parts.join(' ');
  }
  // For everything else the next token is DATA, not a subcommand: keeping it would split `grep`
  // across one entry per search term and bury the count that matters. The exception is a script
  // name — `python3 manage.py`, `bash worker-build.sh` — where the script IS the verb.
  const arg = tokens.slice(1).find((t) => !t.startsWith('-'));
  const script = arg && SCRIPT_ARG.test(arg) ? arg.replace(/^.*\//, '') : null;
  return script ? `${program} ${script}` : program;
}

/** Every command verb a shell one-liner actually ran. */
export function commandVerbs(command) {
  if (typeof command !== 'string' || !command.trim()) return [];
  return splitTopLevel(command).map(segmentVerb).filter(Boolean);
}

/** Repo-relative-ish display: strip an absolute home prefix so a card never shows one. Applied to
 *  free text as well as to paths, because a commit subject can embed one. */
function shortPath(path) {
  return String(path)
    .replace(/\/(?:home|Users)\/[^/\s"']+\//g, '')
    .replace(/^\/+/, '');
}

function rank(counts, sessionCounts) {
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count, sessions: sessionCounts.get(value)?.size ?? 0 }))
    .sort((a, b) => b.sessions - a.sessions || b.count - a.count || a.value.localeCompare(b.value));
}

function tally(entries) {
  const counts = new Map();
  const bySession = new Map();
  const add = (value, sessionId) => {
    counts.set(value, (counts.get(value) || 0) + 1);
    if (!bySession.has(value)) bySession.set(value, new Set());
    bySession.get(value).add(sessionId);
  };
  for (const [value, sessionId] of entries) add(value, sessionId);
  return rank(counts, bySession);
}

function areaLabel(fa) {
  return fa.subArea ? `${fa.area}/${fa.subArea}` : fa.area;
}

/**
 * The task in the person's own words — the first prompt of the session, captured by the
 * UserPromptSubmit hook (redacted at capture, and dropped rather than stored if a credential-shaped
 * residue survived, so it is absent for some sessions).
 *
 * This outranks the Jira title for naming a skill, and the difference is not academic: one clustered
 * session carries the title "Workers randomly switch to '!' showing Incorrect Worker Version"
 * — the BUG — while its prompt was "run the pre-push-reviewer checklist against the PROJ-10001 branch
 * diff before it is pushed" — the PROCEDURE. The skill authored from it was named
 * `verify-web-app-branch`, after the prompt.
 */
function promptLine(session) {
  const text = typeof session?.prompt === 'string' ? session.prompt.trim() : '';
  if (!text) return null;
  const first = text.split('\n').map((l) => l.trim()).find(Boolean);
  if (!first) return null;
  return first.length > 200 ? `${first.slice(0, 200)}…` : first;
}

/** One session, reduced to the facts that help name a skill. */
function summarizeSession(session) {
  const classification = classifySession(session);
  const { blurb, tickets, commits } = sessionBlurb(session, classification);
  const steps = session.steps || [];
  return {
    sessionId: session.sessionId,
    prompt: session.prompt || null,
    promptLine: promptLine(session),
    source: session.source || 'claude',
    title: session.title || null,
    ticket: session.ticket || (tickets[0] ?? null),
    tickets,
    prNumber: session.prNumber || null,
    prUrl: session.prUrl || null,
    blurb,
    commits,
    workType: classification.workType?.type || 'unknown',
    areas: (classification.featureAreas || []).map(areaLabel),
    repos: [classification.repos?.anchor, ...(classification.repos?.related || [])].filter(Boolean),
    skillsUsed: [...skillsUsedInSession(session)].sort(),
    stepCount: session.stepCount ?? steps.length,
    startedAt: session.startedAt || null,
    finalizedAt: session.finalizedAt || null,
  };
}

const TOP_N = 8;

/**
 * Evidence for one authoring group.
 *
 * @param group   a `detectAuthoringGroups` entry (sessionIds is the join key)
 * @param byId    Map<sessionId, session> over the finalized sessions
 */
export function clusterEvidence(group, byId) {
  const sessions = (group.sessionIds || []).map((id) => byId.get(id)).filter(Boolean);
  const rows = sessions.map(summarizeSession);

  const commandEntries = [];
  const fileEntries = [];
  for (const session of sessions) {
    for (const step of session.steps || []) {
      for (const verb of commandVerbs(step.tool_input?.command)) {
        commandEntries.push([verb, session.sessionId]);
      }
      const path = step.tool_input?.file_path ?? step.tool_input?.path;
      // Reads are how a session finds its way around; writes are what it CHANGED. Only the second
      // says what the procedure produces, so the file list is edits only.
      // Kiro's tool names are normalized to this same vocabulary by lib/kiro/adapter.mjs, so one
      // list covers both harnesses.
      if (path && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(step.tool_name)) {
        fileEntries.push([shortPath(path), session.sessionId]);
      }
    }
  }

  const allCommands = tally(commandEntries);
  const isNavigation = (verb) => NAVIGATION_PROGRAMS.has(verb.split(' ')[0]);
  const commands = allCommands.filter((c) => !isNavigation(c.value));
  const navigation = allCommands.filter((c) => isNavigation(c.value));
  const files = tally(fileEntries);
  const workTypes = tally(rows.map((r) => [r.workType, r.sessionId]));
  const areas = tally(rows.flatMap((r) => r.areas.map((a) => [a, r.sessionId])));
  // Common to EVERY session, not merely present somewhere — the difference between "these are the
  // same kind of work" and "one of them once touched billing".
  const sharedAreas = areas.filter((a) => a.sessions === rows.length).map((a) => a.value);
  // Commit subjects are extracted from real `git commit` invocations, and the heredoc forms
  // occasionally yield a line that is not a subject at all — including one containing an absolute
  // home path. The same rule as topFiles applies: a card never prints a developer's home directory.
  const commits = [...new Set(rows.flatMap((r) => r.commits))].map(shortPath);
  const tickets = [...new Set(rows.flatMap((r) => r.tickets))];

  return {
    sessions: rows,
    workTypes,
    areas: areas.slice(0, TOP_N),
    sharedAreas,
    tickets,
    commits,
    skillsUsed: [...new Set(rows.flatMap((r) => r.skillsUsed))].sort(),
    topCommands: commands.slice(0, TOP_N),
    distinctCommands: commands.length,
    // Reported, never merely dropped: a reader can see that the omitted commands are navigation.
    navigationCommands: navigation.length,
    topFiles: files.slice(0, TOP_N),
    distinctFiles: files.length,
    totalSteps: rows.reduce((n, r) => n + (r.stepCount || 0), 0),
    // Stated, not silently absent: a prompt is dropped when redaction cannot verify it clean, so a
    // list of two tasks over a three-session cluster must not read as the whole story.
    promptsMissing: rows.filter((r) => !r.promptLine).length,
    headline: headlineFor(group, rows, workTypes, sharedAreas),
  };
}

/**
 * A one-line answer to "what work is this?".
 *
 * For a single session the blurb already is that answer (commit subjects, or the file/area shape
 * when there were no commits). For several, it states the dominant work type and what they have in
 * common — INCLUDING when that is nothing, because a tool-set group of unrelated tasks is a real
 * outcome of this proxy and the reviewer has to be told, not left to assume coherence.
 */
function headlineFor(group, rows, workTypes, sharedAreas) {
  if (rows.length === 0) return 'No captured sessions remain for this cluster.';
  if (rows.length === 1) {
    // Prompt first — see promptLine(). The ticket title describes the bug that occasioned the work;
    // the prompt describes the work, which is what a skill is named after.
    const one = rows[0];
    if (one.promptLine) return one.promptLine;
    return one.title ? `${one.ticket ? `${one.ticket} · ` : ''}${one.title}` : one.blurb;
  }
  const dominant = workTypes[0];
  const kind = dominant && dominant.sessions === rows.length ? `${dominant.value} ` : '';
  const where = group.repoName || 'unknown-repo';
  const shared = sharedAreas.length
    ? `all touching ${sharedAreas.slice(0, 3).join(', ')}`
    : 'with no feature area common to all of them';
  return `${rows.length} ${kind}sessions in ${where}, ${shared}`;
}
