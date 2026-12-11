import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandVerbs, splitTopLevel, clusterEvidence } from '../lib/cluster-evidence.mjs';

function session({ id, repoName = 'dev-tools', commands = [], writes = [], skills = [], prompt = null, title = null }) {
  const ts = new Date().toISOString();
  const steps = [
    ...commands.map((command, i) => ({ ts, tool_name: 'Bash', tool_use_id: `b${i}`, tool_input: { command }, tool_response: {} })),
    ...writes.map((file_path, i) => ({ ts, tool_name: 'Write', tool_use_id: `w${i}`, tool_input: { file_path }, tool_response: {} })),
    ...skills.map((skill, i) => ({ ts, tool_name: 'Skill', tool_use_id: `s${i}`, tool_input: { skill }, tool_response: {} })),
  ];
  const record = { sessionId: id, repoName, outcome: 'success', startedAt: ts, finalizedAt: ts, stepCount: steps.length, steps };
  if (prompt) record.prompt = prompt;
  if (title) record.title = title;
  return record;
}

function group(sessions, repoName = 'dev-tools') {
  return {
    clusterId: `authoring::${repoName}::Bash`,
    shapeKey: `${repoName}::Bash`,
    repoName,
    sessionIds: sessions.map((s) => s.sessionId),
    occurrences: sessions.length,
  };
}

function evidenceFor(sessions, repoName) {
  return clusterEvidence(group(sessions, repoName), new Map(sessions.map((s) => [s.sessionId, s])));
}

test('commandVerbs keeps every stage of a compound command, not just the head', () => {
  const verbs = commandVerbs('git status --short && npm run ai:selftest; ruff check billing/');
  assert.deepEqual(verbs, ['git status', 'npm run ai:selftest', 'ruff']);
});

test('commandVerbs drops the tail of a pipeline — `grep x | head` is a grep, not a head', () => {
  assert.deepEqual(commandVerbs('grep -rn foo . | head -40 | wc -l'), ['grep']);
});

/**
 * The defect this file exists to prevent: a naive newline split reads an embedded script's SOURCE
 * as commands the session ran, so a card reported `import`, `const` and `SELECT` as the procedure —
 * the transcript's own contents handed back as evidence about it.
 */
test('commandVerbs never reads a heredoc or -e script body as commands', () => {
  const heredoc = [
    "python3 - <<'PY'",
    'import json',
    'with open("x") as f:',
    '    print(json.load(f))',
    'PY',
    'ls -la /tmp',
  ].join('\n');
  assert.deepEqual(commandVerbs(heredoc), ['python3', 'ls']);
  assert.deepEqual(commandVerbs('node -e "const t = 1;\nconsole.log(t)"'), ['node']);
  assert.deepEqual(commandVerbs('psql -c "SELECT 1; SELECT 2" && git log'), ['psql', 'git log']);
});

test('commandVerbs unwraps wrappers and keeps a script name as the verb', () => {
  // The CONTAINER NAME is a parameter, not part of the verb: it differs per machine and per replica,
  // so keying on it made the same command in `app-tools` and `web-app-dev` look like
  // two different jobs. The `podman exec` prefix is kept — reaching into a container is part of the
  // procedure, and integrationSurface reads exactly that prefix.
  assert.deepEqual(commandVerbs('timeout 60 podman exec web-app-dev python manage.py migrate'),
    ['podman exec python manage.py']);
  assert.deepEqual(commandVerbs('sudo systemctl --user restart metaskills'), ['systemctl restart metaskills']);
  assert.deepEqual(commandVerbs('bash bench/run-eval.sh --skill report-view'), ['bash run-eval.sh']);
  // The argument of a search tool is DATA — folding it into the verb would split one grep across
  // one entry per search term and bury the count that matters.
  assert.deepEqual(commandVerbs('grep -rn createView web-app/'), ['grep']);
});

test('splitTopLevel leaves quoted separators alone', () => {
  assert.deepEqual(splitTopLevel('git commit -m "fix a; b && c"'), ['git commit -m "fix a; b && c"']);
});

test('clusterEvidence holds navigation commands back from the top list and COUNTS them', () => {
  const s = session({
    id: 'ev-nav',
    commands: ['grep -rn x .', 'ls -la', 'cat README.md', 'sed -n 1,5p f', 'npm run ms:calibrate'],
  });
  const ev = evidenceFor([s]);
  assert.deepEqual(ev.topCommands.map((c) => c.value), ['npm run ms:calibrate'],
    'only the command that identifies the procedure is listed');
  assert.equal(ev.navigationCommands, 4, 'the omitted ones are reported, never silently dropped');
  assert.equal(ev.distinctCommands, 1);
});

test('clusterEvidence reports only the feature areas common to EVERY session as shared', () => {
  // One session works on billing + database, the other only on billing. "Shared" must mean all.
  const a = session({ id: 'ev-a', commands: ['podman exec web-app-dev python manage.py migrate'], writes: ['web-app/billing/views.py'] });
  const b = session({ id: 'ev-b', commands: ['curl -s http://localhost/api/1.0/billing/'], writes: ['web-app/billing/billing_common.py'] });
  const ev = evidenceFor([a, b]);
  for (const area of ev.sharedAreas) {
    const row = ev.areas.find((x) => x.value === area);
    assert.equal(row.sessions, 2, `${area} is claimed shared, so it must appear in both sessions`);
  }
});

/**
 * The grouping key is (repo, tool set) — a proxy for "same kind of work", not a task match. When
 * the sessions in a group have nothing in common, the headline has to SAY so; a summary that reads
 * as coherent invites a reviewer to name one skill after two unrelated procedures.
 */
test('the headline of a multi-session cluster states when the sessions share no feature area', () => {
  const a = session({ id: 'ev-x', commands: ['echo hi'] });
  const b = session({ id: 'ev-y', commands: ['echo there'] });
  const ev = evidenceFor([a, b]);
  assert.equal(ev.sharedAreas.length, 0);
  assert.match(ev.headline, /no feature area common to all/);
});

test('clusterEvidence carries per-session rows, commits and observed skills', () => {
  const s = session({
    id: 'ev-rows',
    commands: ['git commit -m "PROJ-12345: add the thing"', 'git push'],
    writes: ['/home/someone/dev-tools/.ai-shared/metaskills/lib/cluster.mjs'],
    skills: ['jira-tech-spec'],
  });
  const ev = evidenceFor([s]);
  assert.equal(ev.sessions.length, 1);
  assert.equal(ev.sessions[0].sessionId, 'ev-rows');
  assert.deepEqual(ev.commits, ['PROJ-12345: add the thing']);
  assert.deepEqual(ev.tickets, ['PROJ-12345']);
  assert.deepEqual(ev.skillsUsed, ['jira-tech-spec']);
  assert.equal(ev.totalSteps, 4);
  // An absolute home path must never reach the card.
  assert.deepEqual(ev.topFiles.map((f) => f.value), ['dev-tools/.ai-shared/metaskills/lib/cluster.mjs']);
});

test('clusterEvidence lists only files a session CHANGED, not the ones it read', () => {
  const ts = new Date().toISOString();
  const s = session({ id: 'ev-reads', writes: ['a/written.py'] });
  s.steps.push({ ts, tool_name: 'Read', tool_use_id: 'r0', tool_input: { file_path: 'a/read-only.py' }, tool_response: {} });
  s.stepCount = s.steps.length;
  const ev = evidenceFor([s]);
  assert.deepEqual(ev.topFiles.map((f) => f.value), ['a/written.py']);
});

/**
 * The prompt is the task in the person's own words, and it outranks the Jira title: the title names
 * the BUG that occasioned the session, the prompt names the PROCEDURE — which is what the skill is.
 * A real clustered session shows the difference exactly (title: "Workers randomly switch
 * to '!'"; prompt: "run the pre-push-reviewer checklist…"; skill authored: verify-web-app-branch).
 */
test('the headline of a single-session cluster prefers the prompt over the ticket title', () => {
  const s = session({
    id: 'ev-prompt',
    title: "Workers randomly switch to '!' showing Incorrect Worker Version",
    prompt: 'Run the pre-push-reviewer checklist against the PROJ-10001 branch diff before it is pushed.\n\nTICKET: …',
    commands: ['git diff origin/integration'],
  });
  const ev = evidenceFor([s]);
  assert.match(ev.headline, /^Run the pre-push-reviewer checklist/);
  assert.doesNotMatch(ev.headline, /randomly switch/, 'the bug title is not the procedure');
  assert.equal(ev.sessions[0].promptLine, 'Run the pre-push-reviewer checklist against the PROJ-10001 branch diff before it is pushed.',
    'only the first line, so a long handoff prompt does not become the headline');
  assert.equal(ev.promptsMissing, 0);
});

test('a session whose prompt was never captured is COUNTED, not silently absent', () => {
  // Redaction drops a prompt it cannot verify clean, so a cluster can legitimately have fewer
  // prompts than sessions. Reading two tasks over three sessions as the whole story is the failure.
  const withPrompt = session({ id: 'ev-p1', prompt: 'add a report view for widget color types', commands: ['psql -c "SELECT 1"'] });
  const without = session({ id: 'ev-p2', commands: ['psql -c "SELECT 2"'] });
  const ev = evidenceFor([withPrompt, without]);
  assert.equal(ev.promptsMissing, 1);
  assert.equal(ev.sessions.filter((r) => r.promptLine).length, 1);
});

test('the headline falls back to the ticket title, then the blurb, when no prompt was captured', () => {
  const titled = session({ id: 'ev-t', title: 'Validate the export file name', commands: ['git commit -m "PROJ-10003: trim the name"'] });
  assert.match(evidenceFor([titled]).headline, /Validate the export file name/);
  const bare = session({ id: 'ev-b', commands: ['podman exec web-app-dev python manage.py migrate'] });
  assert.ok(evidenceFor([bare]).headline.length > 0);
});

test('python -m unittest is read as the unittest verb in every spelling', () => {
  for (const c of ['python -m unittest', 'python3 -m unittest discover -s tests', 'python3.11 -m unittest tests.test_x']) {
    assert.deepEqual(commandVerbs(c), ['unittest'], c);
  }
  assert.deepEqual(commandVerbs('cd docs/benchmark/xl/fixture/service && python3 -m unittest discover -s tests'), ['unittest']);
});
