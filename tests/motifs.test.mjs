import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentSession, segmentCorpus, boundaryAt, ticketKeys,
  MIN_WINDOW_RUNS, MAX_WINDOW_RUNS,
} from '../lib/motifs.mjs';
import { collapseIntents, envelopeFromRuns, sessionEnvelope, eligibility, INTENTS } from '../lib/intents.mjs';
import { commandVerbs } from '../lib/cluster-evidence.mjs';

const deps = { commandVerbs };
const T0 = Date.parse('2026-08-20T09:00:00.000Z');
/** Minutes from the session start — every boundary rule here is a timing rule, so fixtures need a clock. */
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

const bash = (command, ts, stderr = '') => ({ ts, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', stderr } });
const write = (file_path, ts) => ({ ts, tool_name: 'Write', tool_input: { file_path } });
const edit = (file_path, ts) => ({ ts, tool_name: 'Edit', tool_input: { file_path } });
const grep = (ts) => ({ ts, tool_name: 'Grep', tool_input: { path: 'web-app/' } });

function session(sessionId, { repoName = 'web-app', prompt = 'work through the review comments', steps, turnBoundaries, promptBoundaries }) {
  return {
    sessionId, repoName, outcome: 'success', prompt,
    startedAt: steps[0]?.ts || at(0), endedAt: steps[steps.length - 1]?.ts || at(0), finalizedAt: at(999),
    steps,
    ...(turnBoundaries ? { turnBoundaries } : {}),
    ...(promptBoundaries ? { promptBoundaries } : {}),
  };
}

/**
 * One self-contained job: look, change, prove, change again, re-prove, hand over. Offset in minutes
 * so jobs can be spaced.
 *
 * SIX collapsed intent runs, not four, because that is what `MIN_WINDOW_RUNS` now demands. Measured
 * on the live corpus at the old floor of 3, 46 of 190 windows were 3–4 collapsed runs, and a sampled
 * member of a 3-session cluster was literally `sed -n '85,100p' <file>` → `Edit <file>` →
 * `git stash && node --test` — three tool calls that read as explore → patch → deliver and are not a
 * procedure. The median window is 6 runs, so the median was fine and the FLOOR was the problem.
 *
 * The intents ALTERNATE deliberately: runs are collapsed, so repeating one intent lengthens a run
 * rather than adding one. A fixture that greps six times is still one run.
 */
const job = (n, dir, tOff) => [
  bash(`grep -rn thing${n} web-app/`, at(tOff)),
  write(`/home/dev/web-app/${dir}/f${n}.py`, at(tOff + 1)),
  bash('pytest tests/test_views.py', at(tOff + 2)),
  edit(`/home/dev/web-app/${dir}/g${n}.py`, at(tOff + 3)),
  bash('pytest tests/test_views.py', at(tOff + 4)),
  bash('python github_tool.py pr comment 14487', at(tOff + 5)),
];

/**
 * The reason this module exists: the unit being clustered used to be a whole session, and a session
 * is a working day. Two unrelated jobs in one capture have to come back as two candidates, and the
 * cut has to name the rule that made it — a window whose boundary cannot be argued with is a
 * fabricated procedure.
 */
test('two jobs separated by a long idle gap segment into separate windows that name their boundary', () => {
  const r = segmentSession(session('sess-two-jobs', {
    steps: [
      ...job(1, 'billing', 0),
      // The second job, in a different repo area and proved by a different runner. Six runs of its
      // own, because a window under the floor would be absorbed back into the first job and the
      // boundary this test is about would never be visible.
      bash('grep -rn cluster .ai-shared/metaskills/lib/', at(43)),
      write('/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs', at(44)),
      bash('npm run ms:selftest', at(45)),
      edit('/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs', at(46)),
      bash('grep -rn shapeKey .ai-shared/metaskills/lib/', at(47)),
      bash('npm run ms:selftest', at(48)),
    ],
  }));
  assert.equal(r.motifs.length, 2, 'one capture, two jobs — clustering a single blob asks "were these two days similar?"');
  assert.match(r.motifs[0].endReason.join(' '), /handoff|idle-gap:/);
  assert.equal(r.motifs[0].endRun, 6);
  assert.equal(r.motifs[1].startRun, 6);
  // The facets that separate them are per-window, not per-session: the same session, two sinks.
  // `pytest <target>`, not `pytest test_views.py`: the file is the parameter and the runner is the
  // procedure. Keying on the file reproduced the tool-set key's fragmentation by another route.
  assert.deepEqual(r.motifs[0].verificationSink, ['pytest <target>']);
  assert.deepEqual(r.motifs[1].verificationSink, ['npm run ms:selftest']);
});

/**
 * `user-turn` is the only boundary rule that reads a captured FACT rather than inferring from tool
 * shape, and it must come from a moment a HUMAN typed — a `Stop` seal is not one, because Stop
 * also fires when machinery (a task notification, a scheduled wakeup) re-invokes the agent with
 * nobody at the keyboard. Reporting an inferred or agent-made cut as a human-marked one is the
 * failure these fields exist to prevent, so absence has to read as `unavailable`, never as "the
 * user-turn rule ran and found none".
 */
test('user turns cut at full strength; Stop seals are the weaker agent-turn-end signal', () => {
  // Twelve runs so the turn cut leaves SIX on each side: below the window floor both halves would be
  // absorbed straight back into one window and the rule under test would be invisible. The seam
  // itself is deliberately one with NO other signal — same minute-scale timing, no deliver, no
  // passing-verify-then-look — so anything that cuts there came from the captured fact.
  const steps = [
    bash('grep -rn a web-app/', at(0)),
    write('/home/dev/web-app/a/x.py', at(1)),
    bash('pytest tests/t.py', at(2)),
    write('/home/dev/web-app/a/y.py', at(3)),
    bash('pytest tests/t.py', at(4)),
    write('/home/dev/web-app/a/z.py', at(5)),
    bash('pytest tests/t.py', at(6)),
    write('/home/dev/web-app/b/p.py', at(7)),
    bash('pytest tests/u.py', at(8)),
    write('/home/dev/web-app/b/q.py', at(9)),
    bash('pytest tests/u.py', at(10)),
    bash('python github_tool.py pr comment', at(11)),
  ];
  const runs = collapseIntents(steps, deps);
  assert.equal(runs.length, 12, 'the fixture must clear the floor on BOTH sides of the cut');
  assert.equal(boundaryAt(runs, 6, {}).score, 0, 'shape alone sees nothing here — that is the point');

  // A user prompt at the seam: the human's own boundary, full strength.
  const typed = boundaryAt(runs, 6, { promptBoundaryMs: [Date.parse(at(5.5))] });
  assert.equal(typed.score, 1);
  assert.deepEqual(typed.reasons, ['user-turn']);

  // A Stop seal at the same seam, with NO user-turn source for the session: the best proxy
  // available, cutting at the commit tier — never at the strength of a human's own boundary.
  const sealedBlind = boundaryAt(runs, 6, { turnBoundaryMs: [Date.parse(at(5.5))] });
  assert.equal(sealedBlind.score, 0.7);
  assert.deepEqual(sealedBlind.reasons, ['agent-turn-end']);

  // The same seal when user turns ARE observable and none matches: that is machinery re-invoking
  // the agent, not a person typing — below the cut threshold, so it cannot split on its own.
  const sealedSeen = boundaryAt(runs, 6, {
    turnBoundaryMs: [Date.parse(at(5.5))], promptBoundaryMs: [Date.parse(at(0))],
  });
  assert.equal(sealedSeen.score, 0.4);
  assert.deepEqual(sealedSeen.reasons, ['agent-turn-end']);

  const captured = segmentSession(session('sess-turns', { steps, promptBoundaries: [at(5.5)] }));
  assert.equal(captured.userTurnSource, 'captured');
  assert.equal(captured.motifs.length, 2, 'the developer restated the goal — the strongest cut available');
  assert.deepEqual(captured.motifs[0].endReason, ['user-turn']);

  // A seal-only session still cuts (the proxy path for pre-prompt-hook captures)…
  const sealOnly = segmentSession(session('sess-seals', { steps, turnBoundaries: [at(5.5)] }));
  assert.equal(sealOnly.userTurnSource, 'unavailable');
  assert.equal(sealOnly.agentSealCount, 1);
  assert.equal(sealOnly.motifs.length, 2);
  assert.deepEqual(sealOnly.motifs[0].endReason, ['agent-turn-end']);

  // …but the same seal is OUTVOTED once the session carries user turns that say nobody typed there.
  const sealOutvoted = segmentSession(session('sess-seal-outvoted', {
    steps, turnBoundaries: [at(5.5)], promptBoundaries: [at(0)],
  }));
  assert.equal(sealOutvoted.motifs.length, 1, 'an unmatched seal with user turns observable is machinery, not a person');

  const inferred = segmentSession(session('sess-no-turns', { steps }));
  assert.equal(inferred.userTurnSource, 'unavailable');
  assert.equal(inferred.motifs.length, 1, 'without the capture-time fact the same trace is one window');

  const corpus = segmentCorpus([session('a', { steps, promptBoundaries: [at(5.5)] }), session('b', { steps })]);
  assert.match(corpus.turnBoundaryCoverage, /^1\/2 sessions carry user-turn boundaries \(1 captured, 0 transcript-recovered\)$/);
});

/**
 * THE SUBSTANCE RULE. `eligibility()` accepts a session that changed nothing but proved something,
 * because at session grain running the suite is real work. At window grain that same shape is the
 * single most common thing in any transcript — run a command, read the output, run another — and
 * waving it through produced 224 "eligible" motifs of the agent looking around. A window earns the
 * name procedure by leaving a mark somewhere.
 *
 * The look-only fixture is deliberately SEVEN runs. The window floor would refuse it too, and a
 * fixture short enough to trip both rules cannot tell them apart — it would pass whether or not the
 * substance rule existed at all.
 */
test('a window that only ran commands and read output is refused, while the session gate accepts it', () => {
  const lookOnly = session('sess-look', {
    prompt: 'find out why the queue is slow',
    steps: [
      bash('grep -rn queue web-app/', at(0)),
      bash('cat web-app/queue/worker.py', at(1)),
      bash('grep -rn backlog web-app/', at(2)),
      bash("sed -n '1,120p' web-app/queue/tasks.py", at(3)),
      bash('grep -rn retry web-app/', at(4)),
      bash('tail -n 200 web-app/logs/worker.log', at(5)),
      bash('python summarize.py', at(6)),
    ],
  });
  const r = segmentSession(lookOnly);
  assert.equal(r.motifs.length, 1);
  const m = r.motifs[0];
  assert.equal(m.intentRuns, 7, 'the fixture has to be OVER the floor or the floor rule refuses it first');
  assert.equal(m.eligible, false);
  assert.match(m.ineligibleReasons.join(' '), /no change, no handoff, no test\/build runner and no external system/);
  assert.ok(!m.ineligibleReasons.some((reason) => /below the window floor/.test(reason)),
    'this test must pin the SUBSTANCE rule specifically — a refusal on length proves nothing about it');
  assert.deepEqual(m.verificationSink, []);
  assert.deepEqual(m.integrationSurface, []);

  // The same trace at session grain passes — which is what makes the motif gate STRICTER by
  // intent rather than by accident, and what this assertion pins.
  assert.equal(eligibility(sessionEnvelope(lookOnly, deps)).eligible, true);

  const substantial = segmentSession(session('sess-substantial', {
    prompt: 'find out why the queue is slow',
    steps: [
      bash('grep -rn queue web-app/', at(0)),
      write('/home/dev/web-app/queue/worker.py', at(1)),
      bash('pytest tests/test_queue.py', at(2)),
      edit('/home/dev/web-app/queue/tasks.py', at(3)),
      bash('grep -rn retry web-app/', at(4)),
      bash('pytest tests/test_queue.py', at(5)),
    ],
  }));
  assert.equal(substantial.motifs.length, 1);
  assert.equal(substantial.motifs[0].eligible, true, 'a window that wrote a file and ran the suite is a procedure');
  assert.deepEqual(substantial.motifs[0].ineligibleReasons, []);
});

/**
 * The module refuses to invent a cut. A long alternation with no timing gap, no handoff, no closed
 * verify loop and no explore streak carries no boundary evidence at all — chopping it at an
 * arbitrary midpoint would manufacture two procedures nothing in the trace says are procedures, so
 * it comes back whole, flagged, and refused.
 */
test('a long window with no boundary signal anywhere is reported oversized, not split at a guess', () => {
  const steps = [];
  // Identical timestamps kill the idle-gap rule; alternating edit/search keeps the explore streak
  // at one and never produces a passing verify followed by a look.
  for (let i = 0; i < MAX_WINDOW_RUNS + 6; i++) {
    steps.push(i % 2 === 0 ? edit(`/home/dev/web-app/a/f${i}.py`, at(0)) : grep(at(0)));
  }
  const r = segmentSession(session('sess-flat', { steps }));
  assert.equal(r.motifs.length, 1);
  const m = r.motifs[0];
  assert.ok(m.endRun - m.startRun > MAX_WINDOW_RUNS, 'the fixture has to actually be over the size bar');
  assert.equal(m.oversized, true);
  assert.equal(m.eligible, false);
  assert.match(m.ineligibleReasons.join(' '), /no boundary signal inside it/);
});

/**
 * A leftover shorter than `MIN_WINDOW_RUNS` is a fragment, not a procedure — the same
 * `|fragment| = 1` reasoning intents.mjs applies, at window grain and at a higher floor. It is
 * absorbed into a neighbour across the WEAKER seam rather than emitted, so nothing downstream ever
 * clusters a two-run stub as a recurrence.
 */
test('fragments shorter than MIN_WINDOW_RUNS are absorbed into a neighbour, never emitted', () => {
  const r = segmentSession(session('sess-frag', {
    steps: [
      ...job(1, 'billing', 0),
      bash('grep -rn b web-app/', at(45)),                    // a 2-run stub between two real jobs
      write('/home/dev/web-app/b/y.py', at(46)),
      ...job(3, 'orders', 90),
    ],
  }));
  assert.ok(r.motifs.length >= 2, 'the fixture must still produce several windows or this proves nothing');
  for (const m of r.motifs) {
    assert.ok(m.endRun - m.startRun >= MIN_WINDOW_RUNS,
      `${m.motifId} is ${m.endRun - m.startRun} runs — a fragment reached the queue`);
  }
  assert.ok(r.motifs.some((m) => m.absorbed.length > 0), 'the absorption is recorded, not silent');
  assert.equal(r.motifs.reduce((n, m) => n + (m.endRun - m.startRun), 0), r.totalRuns,
    'absorbing must move runs between windows, never drop them');
});

/**
 * COMPOUND COMMANDS ARE RANKED, NOT READ LEFT TO RIGHT.
 *
 * `git stash -q --include-untracked && node --test tests/x.test.mjs` is a test run with a stash in
 * front of it. Under the old rule — "the first verb that is not inspect-only wins" — it typed as
 * `vcs_mutate`: the runner vanished from the verification sink, the subgoal read `deliver`, and the
 * window's boundary fired on a handoff that never happened. Three separate facets wrong from one
 * mis-ranked verb, and every one of them silently.
 *
 * The second half is the same change from the other side: now that proving outranks the git atoms,
 * a genuine `pytest && git commit` types as a test run, so the commit is carried BESIDE the intent
 * as `handoffs` and still ends the window. Ranking must not cost the boundary it outranked.
 */
test('a verify hidden behind a git atom reaches the sink, and a commit hidden behind a verify still ends the window', () => {
  const r = segmentSession(session('sess-stashed-verify', {
    repoName: 'dev-tools',
    prompt: 'get the motif tests passing',
    steps: [
      bash('grep -rn motif .ai-shared/metaskills/lib/', at(0)),
      edit('/home/dev/dev-tools/.ai-shared/metaskills/lib/motifs.mjs', at(1)),
      bash('git stash -q --include-untracked && node --test tests/motifs.test.mjs', at(2)),
      edit('/home/dev/dev-tools/.ai-shared/metaskills/lib/intents.mjs', at(3)),
      bash('grep -rn verifyTargets .ai-shared/metaskills/lib/', at(4)),
      bash('git stash -q --include-untracked && node --test tests/intents.test.mjs', at(5)),
    ],
  }));
  assert.equal(r.motifs.length, 1, 'a stash is setup, not a handoff — it must not cut the window in two');
  const m = r.motifs[0];
  assert.deepEqual(m.verificationSink, ['node <script>'],
    'the only thing this window ran to prove itself was behind the `&&` — an empty sink is the regression');
  assert.equal(m.verified, true);
  assert.equal(m.delivered, false, 'nothing was handed over here; a stash is not a delivery');
  assert.ok(!m.subgoalPath.includes('deliver'),
    `subgoal path ${m.subgoalPath.join('>')} still reads the stash as a handoff`);
  assert.ok(m.subgoalPath.includes('verify'), 'the proving step has to appear in the path at all');

  // The other direction: the ranking puts the verify first, and the commit it outranked is kept as a
  // count so `boundaryAt` can still close the procedure on it.
  const runs = collapseIntents([
    edit('/home/dev/web-app/a/f.py', at(0)),
    bash('pytest tests/t.py && git commit -m "PROJ-10002 fix the thing"', at(1)),
    edit('/home/dev/web-app/a/g.py', at(2)),
  ], deps);
  assert.equal(runs[1].intent, INTENTS.TEST, 'proving outranks the git atom');
  assert.equal(runs[1].handoffs, 1, 'the commit rode along and is counted rather than folded into the intent');
  assert.deepEqual(boundaryAt(runs, 2, {}).reasons, ['commit'],
    'the boundary the commit marks must survive being outranked');

  // The same carrying, on the facet rather than the boundary. Here the handoff legitimately outranks
  // the verify, so the winning verb is the one that proves nothing — and the runner still has to
  // reach the verifications the sink is built from. One `&&` chain can prove AND hand over, and
  // which half won the ranking must not decide whether the window looks verified.
  const both = collapseIntents([
    bash('pytest tests/t.py && python github_tool.py pr comment 14487', at(0)),
  ], deps);
  assert.equal(both[0].intent, INTENTS.DELIVER, 'handing over outranks proving');
  assert.deepEqual(envelopeFromRuns(both).verifications, ['pytest t.py'],
    'a runner that LOST the ranking is still a runner — dropping it is how the sink emptied');
});

test('ticket keys are deduped and upper-cased, whatever case the prompt used', () => {
  assert.deepEqual(ticketKeys('fix proj-10002 and PROJ-10002 and PROJ-1234'), ['PROJ-10002', 'PROJ-1234']);
  assert.deepEqual(ticketKeys(''), []);
  assert.deepEqual(ticketKeys(null), []);
});

/**
 * The floor is 6 at window grain, not the session-grain 3, and this pins the BEHAVIOUR rather than
 * the constant — a fixture that clears either floor proves nothing if someone lowers it back.
 *
 * Why 6: at a floor of 3, 46 of 190 live windows were 3–4 runs, and a sampled member of a
 * 3-session cluster was `sed -n '85,100p' <file>` → `Edit <file>` → `git stash && node --test` —
 * three tool calls that read as `explore → patch → deliver` and are not a procedure.
 */
test('a four-run window is refused by the floor, and the refusal says which floor', () => {
  const day = '2026-08-01';
  const at = (n) => `${day}T${String(9 + n).padStart(2, '0')}:00:00.000Z`;
  const short = {
    sessionId: 'floor-probe',
    repoName: 'web-app',
    outcome: 'success',
    prompt: 'tweak the slug helper',
    steps: [
      { ts: at(0), tool_name: 'Grep', tool_input: { path: 'src' }, tool_response: {} },
      { ts: at(1), tool_name: 'Write', tool_input: { file_path: '/w/web-app/src/slug.py' }, tool_response: {} },
      { ts: at(2), tool_name: 'Bash', tool_input: { command: 'pytest tests/test_slug.py' }, tool_response: { stdout: '', stderr: '' } },
      { ts: at(3), tool_name: 'Edit', tool_input: { file_path: '/w/web-app/src/slug.py' }, tool_response: {} },
    ],
  };
  const r = segmentSession(short);
  assert.equal(r.motifs.length, 1, 'one window, below the floor');
  assert.equal(r.motifs[0].intentRuns, 4);
  assert.equal(r.motifs[0].eligible, false, 'four runs is a burst of work, not a procedure');
  assert.match(r.motifs[0].ineligibleReasons.join(' '), /below the window floor of 6/);
});

/**
 * The semantic facets are attached PER WINDOW, from the window's own steps.
 *
 * `writeDirs` on a motif comes from `envelopeFromRuns`, which reads `tool_input.file_path` on an
 * Edit/Write step and nothing else; `repoName` is `basename(cwd)`, i.e. where the shell sat rather
 * than where the work landed. Measured on the live corpus those two views disagree on 63 of 119
 * windows, and web-app is 23 windows by what was written against 14 by cwd. These tests pin the
 * BEHAVIOUR that closes that gap — the file the window changed, and the repo derived from it.
 */
test('a window that writes under web-app carries the path in writeFiles and the repo in changedRepos', () => {
  const r = segmentSession(session('sess-facets-write', {
    steps: job(1, 'billing', 0),
  }));
  assert.equal(r.motifs.length, 1);
  const m = r.motifs[0];
  assert.ok(m.writeFiles.includes('web-app/billing/f1.py'),
    `writeFiles ${JSON.stringify(m.writeFiles)} lost the file the window actually wrote`);
  assert.ok(m.writeFiles.includes('web-app/billing/g1.py'));
  assert.deepEqual(m.changedRepos, ['web-app'],
    'the repo is derived from what was written, not from the cwd the capture recorded');
  // The read side is populated too, and separately: a file the window only looked at must not
  // arrive as a change.
  assert.ok(m.readFiles.length > 0, 'a window that grepped and ran pytest read something');
  assert.ok(!m.readFiles.includes('web-app/billing/f1.py'),
    'a written file appearing on both sides invents a read that never happened');
});

/**
 * An empty facet is a REAL ANSWER and has to be distinguishable from a facet that was not computed.
 *
 * Measured, 43 of 119 live windows changed nothing at all. `similarity()` drops an absent facet and
 * renormalises the rest, which it can only do if the field is an empty array — `undefined` breaks
 * that, so this test asserts the type as well as the emptiness.
 */
test('a read-only window gets empty writeFiles and empty changedRepos — arrays, never undefined', () => {
  const r = segmentSession(session('sess-facets-readonly', {
    prompt: 'work out where the gatherer reads its config',
    steps: [
      bash('grep -rn billing_common web-app/', at(0)),
      bash("sed -n '1,80p' web-app/billing/billing_common.py", at(1)),
      bash('cat web-app/billing/settings.py', at(2)),
      grep(at(3)),
      bash('ls web-app/billing/', at(4)),
    ],
  }));
  assert.equal(r.motifs.length, 1);
  const m = r.motifs[0];
  for (const field of ['readFiles', 'writeFiles', 'changedRepos', 'primaryAreas', 'incidentalAreas']) {
    assert.ok(Array.isArray(m[field]), `${field} must be an array, got ${typeof m[field]}`);
  }
  assert.deepEqual(m.writeFiles, [], 'nothing was written here');
  assert.deepEqual(m.changedRepos, [],
    'no write means no changed repo — the cwd must not supply one, or two windows that both '
    + 'changed nothing would read as agreeing about a repo');
  assert.ok(m.readFiles.includes('web-app/billing/billing_common.py'),
    'the file is only ever named inside the command string, which is the whole reason this facet exists');
});

test('finalRun is the last conclusive test verdict inside the window, not the session', () => {
  const green = (s) => ({ ...s, tool_response: { stdout: '# fail 0\n', stderr: '' } });
  const red = (s) => ({ ...s, tool_response: { stdout: '# fail 2\n', stderr: '' } });
  const r = segmentSession(session('sess-final-run', {
    steps: [
      ...job(1, 'billing', 0).map((s) => (s.tool_input?.command === 'pytest tests/test_views.py' ? green(s) : s)),
      bash('grep -rn cluster .ai-shared/metaskills/lib/', at(43)),
      write('/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs', at(44)),
      bash('npm run ms:selftest', at(45)),
      edit('/home/dev/dev-tools/.ai-shared/metaskills/lib/cluster.mjs', at(46)),
      bash('grep -rn shapeKey .ai-shared/metaskills/lib/', at(47)),
      red(bash('npm run ms:selftest', at(48))),
    ],
  }));
  assert.equal(r.motifs.length, 2);
  assert.equal(r.motifs[0].finalRun, 'success');
  assert.equal(r.motifs[1].finalRun, 'failure', 'the window ends red even though an earlier window was green');
});
