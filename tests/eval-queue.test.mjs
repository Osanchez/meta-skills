/**
 * eval-queue.test.mjs — the queue's load-bearing properties, exercised without an agent: a restart
 * resumes without re-running anything, nothing can start it unconfirmed, nothing STOPS it but a
 * human, and no price is ever fabricated. Every runFn/chargeFn here is a stub — what is under test
 * is the orchestration, which is exactly the part a real $18 run would obscure.
 *
 * The budget-cap tests that used to anchor this file are gone with the cap. Two of them are kept in
 * inverted form, because "there is no cap" is a claim that needs a test as much as the cap did: a
 * confirmed start takes no dollar figure, and the loop runs every queued entry however much it
 * spends. A guard that is removed and not pinned tends to grow back.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import {
  loadQueue, addEntries, removeEntry, cancelQueue, startQueue, spentUsd,
  invocationsFor, pendingWork,
} from '../lib/eval-queue.mjs';
import { EVAL_QUEUE_PATH } from '../lib/paths.mjs';
import { readJson, writeJsonAtomic } from '../lib/store.mjs';

beforeEach(() => {
  rmSync(EVAL_QUEUE_PATH, { force: true });
});

const okRun = async ({ skill }) => ({ runId: `r-${skill}`, status: 'success' });
const flatCharge = (usd) => async (entry) => ({
  evalIds: [`eval-${entry.skill}`], actualCostUsd: usd, chargeUsd: usd, chargeBasis: 'actual (from the eval log)',
});

/**
 * The queue plans in INVOCATIONS, not dollars.
 *
 * It used to export `estimateUsd(runs)` = a flat $2.25/trial, a mean of a handful of one model's
 * runs, returned for whichever model and harness was actually configured. The count of agent calls
 * is a fact about what the queue will do; the price was a prediction this code had no basis for.
 */
test('an entry plans in agent invocations, and no dollar figure is predicted', () => {
  assert.equal(invocationsFor(3), 6, 'K trials in each of two conditions');
  addEntries({ skills: ['s1'], runs: 3 });
  const [entry] = loadQueue().entries;
  assert.equal(entry.invocations, 6);
  assert.equal('estimateUsd' in entry, false, 'no price is recorded at enqueue time');
  assert.equal(entry.chargeUsd, null, 'and none is charged before the run happens');
});

/**
 * An unpriced run must not read as a cheap one. `pendingWork` is what `capCoverage` became: the
 * cap-shaped half of it ("can a dollar limit see these runs") went with the cap, and the half a
 * reader of cost figures still needs — how much of this batch will report no dollars at all —
 * stayed.
 */
test('pendingWork says how much of the queued batch will report a price', () => {
  addEntries({ skills: ['priced'], runs: 2, harness: 'claude-code' });
  addEntries({ skills: ['credits'], runs: 1, harness: 'kiro-cli' });
  const c = pendingWork(loadQueue());
  assert.equal(c.pending, 2);
  assert.equal(c.invocations, 6, '2x2 + 1x2');
  assert.equal(c.pricedRuns, 1);
  assert.equal(c.unpricedRuns, 1);
  assert.deepEqual(c.unpricedHarnesses, ['kiro-cli']);
  assert.equal(c.anyPriced, true, 'at least one run reports dollars');
});

test('a batch of only credit-billing runs reports that NOTHING in it will be priced', () => {
  addEntries({ skills: ['a', 'b'], runs: 1, harness: 'kiro-cli' });
  const c = pendingWork(loadQueue());
  assert.equal(c.pricedRuns, 0);
  assert.equal(c.anyPriced, false, 'every cost surface for this batch reads unpriced');
});

test('refuses to start unconfirmed, or with nothing queued', async () => {
  await assert.rejects(() => startQueue({}), /refusing to start unconfirmed/);
  rmSync(EVAL_QUEUE_PATH, { force: true });
  await assert.rejects(() => startQueue({ confirmed: true }), /nothing queued/);
});

/**
 * THE CAP IS GONE, and that is pinned rather than merely un-tested.
 *
 * `confirmed: true` alone starts the loop — no dollar figure is accepted or required — and the loop
 * drains every queued entry no matter what they cost. The old test asserted the opposite (three
 * $4.50 runs stopping a $10 cap), so its inverse is the honest replacement: the same three runs, no
 * cap, and a fourth that runs where it used to be blocked. A removed guard that nothing asserts
 * about tends to grow back the next time someone reads the old comments.
 */
test('a confirmed start needs no budget, and nothing stops the loop on spend', async () => {
  addEntries({ skills: ['s1', 's2', 's3'], runs: 1 });
  const ran = [];
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => { ran.push(skill); return { status: 'success', runId: `r-${skill}` }; },
    chargeFn: flatCharge(4.5),
  });
  assert.deepEqual(ran, ['s1', 's2', 's3']);
  assert.equal(spentUsd(q), 13.5, 'spend is measured and reported, never enforced');
  assert.equal(q.status, 'done');
  assert.equal('budgetUsd' in q, false, 'the queue carries no cap to be under');

  // Under the old cap this fourth entry was refused as `budget-exhausted`. It runs.
  addEntries({ skills: ['s4'], runs: 1 });
  const q2 = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => { ran.push(skill); return { status: 'success' }; },
    chargeFn: flatCharge(4.5),
  });
  assert.deepEqual(ran, ['s1', 's2', 's3', 's4'], 'prior spend blocks nothing');
  assert.equal(q2.status, 'done');
  assert.equal(spentUsd(q2), 18);
});

test('cancelQueue is the only stop, and it takes effect between entries', async () => {
  addEntries({ skills: ['s1', 's2', 's3'], runs: 1 });
  const ran = [];
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => {
      ran.push(skill);
      // Requested DURING the first run: the in-flight child is never killed, so s1 finishes and
      // the loop stops before s2 rather than mid-run.
      if (skill === 's1') cancelQueue();
      return { status: 'success' };
    },
    chargeFn: flatCharge(1),
  });
  assert.deepEqual(ran, ['s1'], 'the running entry finished; the next never started');
  assert.equal(q.status, 'cancelled');
  assert.equal(q.entries[1].status, 'queued', 'the unstarted entry stays queued, not failed');
});

test('resume never re-runs a finished entry, and prior spend stays in the accounting', async () => {
  addEntries({ skills: ['s1', 's2'] });
  await startQueue({ confirmed: true, runFn: okRun, chargeFn: flatCharge(5) });
  assert.equal(loadQueue().status, 'done');

  addEntries({ skills: ['s3'] });
  const ran = [];
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => { ran.push(skill); return { status: 'success' }; },
    chargeFn: flatCharge(5),
  });
  assert.deepEqual(ran, ['s3'], 'only the new entry ran');
  assert.equal(spentUsd(q), 15, 'earlier costs persist into the resumed accounting');
});

test('a daemon restart mid-run reconciles to paused/interrupted — never to done, never auto-resumes', () => {
  // Simulate what a dead process leaves on disk: queue running, one entry mid-flight.
  writeJsonAtomic(EVAL_QUEUE_PATH, {
    status: 'running', startedAt: '2026-08-23T00:00:00Z', endedAt: null,
    entries: [
      { id: 'q-1', skill: 's1', kind: 'lift', runs: 1, status: 'done', estimateUsd: 4.5, chargeUsd: 4.5 },
      { id: 'q-2', skill: 's2', kind: 'lift', runs: 1, status: 'running', estimateUsd: 4.5, chargeUsd: null },
      { id: 'q-3', skill: 's3', kind: 'lift', runs: 1, status: 'queued', estimateUsd: 4.5, chargeUsd: null },
    ],
  });
  const q = loadQueue();
  assert.equal(q.status, 'paused', 'a found-running queue pauses — a human must restart it');
  assert.equal(q.entries[1].status, 'interrupted', 'the in-flight entry is interrupted, not done');
  assert.match(q.entries[1].error, /eval log/, 'points at where a partial result would be');
  assert.equal(q.entries[2].status, 'queued', 'pending work is preserved');
  // And the reconciliation persisted — a second load sees the same truth, not a fresh reconcile.
  assert.equal(readJson(EVAL_QUEUE_PATH).status, 'paused');
});

test('a failed run is charged (never rides free) and the loop continues past it', async () => {
  addEntries({ skills: ['bad', 'good'] });
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => (skill === 'bad' ? { status: 'failed', error: 'exit code 1' } : { status: 'success' }),
    chargeFn: flatCharge(3),
  });
  assert.equal(q.entries[0].status, 'failed');
  assert.equal(q.entries[0].error, 'exit code 1');
  assert.equal(q.entries[0].chargeUsd, 3, 'a failed run still spent money and is charged');
  assert.equal(q.entries[1].status, 'done');
  assert.equal(q.status, 'done');
});

test('a charge lookup failure is UNPRICED — not zero, and never a fabricated number', async () => {
  // It used to charge the flat estimate here, on the argument that "unpriceable is not free". That
  // is sound about safety and wrong about truth: it put an invented dollar figure in a column whose
  // other rows were measurements. Unknown cost now reads as unknown, and it is excluded from every
  // per-run average rather than averaged in as a $0.
  addEntries({ skills: ['s1'], runs: 2 });
  const q = await startQueue({
    confirmed: true, runFn: okRun,
    chargeFn: async () => { throw new Error('log unreadable'); },
  });
  assert.equal(q.entries[0].chargeUsd, null);
  assert.match(q.entries[0].chargeBasis, /unpriced — cost lookup failed/);
  assert.equal(q.entries[0].actualCostUsd, null, 'no actual is ever fabricated');
});

test('a locked/skipped run is not charged — no money was spent', async () => {
  addEntries({ skills: ['s1'] });
  const q = await startQueue({
    confirmed: true,
    runFn: async () => ({ skipped: true, reason: 'locked' }),
    chargeFn: flatCharge(99),
  });
  assert.equal(q.entries[0].status, 'skipped');
  assert.equal(q.entries[0].chargeUsd, null);
  assert.equal(spentUsd(q), 0);
});

/**
 * The queue is the ONE path now, so work arrives while it is draining — that is the normal case,
 * not a corner. It used to iterate a snapshot of `q.entries` captured at start, which both missed
 * entries added mid-run and then clobbered them on its next save().
 */
test('an entry submitted while the loop is draining joins the same batch', async () => {
  addEntries({ skills: ['first'], runs: 1 });
  const ran = [];
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => {
      ran.push(skill);
      // Submitted mid-run, exactly as the Tests tab does while something is already going.
      if (skill === 'first') addEntries({ skills: ['second'], runs: 1 });
      return { status: 'success' };
    },
    chargeFn: flatCharge(1),
  });
  assert.deepEqual(ran, ['first', 'second'], 'the entry added mid-run was picked up by the live loop');
  assert.equal(q.entries.length, 2, 'and survived the finishing save of the run it was added during');
  assert.equal(q.entries[1].status, 'done');
});

/**
 * Lift and regression are different experiments and neither substitutes for the other
 * (one never stands in for the other). The entry kind was hardcoded `lift` while queueing was opt-in and
 * lift-only; both land here now, so the dedupe key has to carry the kind or a queued lift run would
 * silently suppress a regression run.
 */
test('a queued lift run does not suppress a regression run of the same skill', () => {
  const lift = addEntries({ skills: ['s1'], kind: 'lift' });
  const regr = addEntries({ skills: ['s1'], kind: 'regression' });
  assert.equal(lift.added.length, 1);
  assert.equal(regr.added.length, 1, 'the other experiment is not a duplicate');
  assert.deepEqual(loadQueue().entries.map((e) => e.kind), ['lift', 'regression']);

  // The same experiment twice still is one.
  assert.equal(addEntries({ skills: ['s1'], kind: 'lift' }).added.length, 0);
  assert.throws(() => addEntries({ skills: ['s1'], kind: 'nonsense' }), /unknown tier3 kind/);
});

test('duplicate queued skills are refused; entries can be removed unless running', () => {
  const { added } = addEntries({ skills: ['s1', 's1', 's2'] });
  assert.equal(added.length, 2, 'the duplicate collapsed');
  const q = loadQueue();
  removeEntry(q.entries[0].id);
  assert.equal(loadQueue().entries.length, 1);
  assert.throws(() => removeEntry('q-nope'), /no such queue entry/);
});

test('cancel with nothing running marks the queue cancelled and start can be declined later', () => {
  addEntries({ skills: ['s1'] });
  const q = cancelQueue();
  assert.equal(q.status, 'cancelled');
  // New work re-opens it.
  addEntries({ skills: ['s2'] });
  assert.equal(loadQueue().status, 'idle');
});

test('the scheduler has no path into the queue — grep-level guarantee', async () => {
  // The no-auto-start rule is structural: scheduler.mjs must not import or reference the queue.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { METASKILLS_ROOT } = await import('../lib/paths.mjs');
  const scheduler = readFileSync(join(METASKILLS_ROOT, 'lib', 'scheduler.mjs'), 'utf8');
  assert.ok(!/eval-queue/.test(scheduler), 'scheduler.mjs never touches the eval queue');
  assert.ok(!/startQueue/.test(scheduler), 'scheduler.mjs cannot start it');
});

// ── HTTP surface — the same createApp the daemon runs, on an ephemeral port ──────────────────────

test('the queue routes gate spending exactly like the single-run tier3 route', async (t) => {
  const { createApp } = await import('../web/server.mjs');
  const { server } = createApp({ authoring: {}, scheduler: { jobs: {} }, delivery: {}, web: { port: 0, bindHost: '127.0.0.1' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  rmSync(EVAL_QUEUE_PATH, { force: true });

  // Adding validates skill names against the live library.
  let res = await fetch(`${base}/api/eval-queue/add`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skills: ['no-such-skill-xyz'] }),
  });
  assert.equal(res.status, 404);

  // A real skill enqueues; nothing runs.
  res = await fetch(`${base}/api/eval-queue/add`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skills: ['write-skill-contract'], runs: 2 }),
  });
  assert.equal(res.status, 200);
  let body = await res.json();
  assert.equal(body.added, 1);
  assert.equal(body.queue.entries[0].status, 'queued');

  // First start POST (no confirmed) returns the warning as data and spends nothing.
  res = await fetch(`${base}/api/eval-queue/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  body = await res.json();
  assert.equal(body.confirmed, false);
  // The warning quantifies what is KNOWABLE — runs and invocations — and explicitly says the cost
  // is not predicted. A regression here would be a dollar figure reappearing in the gate.
  assert.match(body.warning, /live agent run/i);
  assert.match(body.warning, /not known until they have run|does not estimate/i);
  assert.ok(!/~?\$\d/.test(body.warning), 'no dollar figure is predicted in the start warning');
  assert.equal(body.totalEstimateUsd, undefined, 'the predicted total is gone, not merely hidden');
  assert.equal(typeof body.pendingWork.invocations, 'number');
  assert.ok(Array.isArray(body.limits) && body.limits.length, 'the offer states its own limits');
  assert.match(body.limits[0], /Nothing stops this queue on spend/,
    'the FIRST thing said is that there is no cap — a reader who remembers one must not assume it');
  // The projection is present and is built from measured history, never from a constant. `write-skill-contract`
  // may or may not have priced runs on this install, so what is pinned is the SHAPE and the honesty
  // of the coverage counts, not a number that would differ per machine.
  assert.equal(typeof body.projection.ofEntries, 'number');
  assert.ok(body.projection.fromEntries <= body.projection.ofEntries,
    'a projection can never cover more entries than are queued');
  assert.equal(loadQueue().status, 'idle', 'nothing started');

  // GET reflects the state and how much of it will be priced. It serves NO per-trial price constant
  // — the UI has no arithmetic to do on a constant, because there is no constant.
  res = await fetch(`${base}/api/eval-queue`);
  body = await res.json();
  assert.equal(body.queue.entries.length, 1);
  assert.equal(body.estPerTrialUsd, undefined);
  assert.equal(typeof body.pendingWork.anyPriced, 'boolean');

  // Entries can be removed while queued.
  res = await fetch(`${base}/api/eval-queue/entry/${body.queue.entries[0].id}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  assert.equal(loadQueue().entries.length, 0);
});

/**
 * DUPLICATE RUNS. Dedupe used to filter on `queued` alone, which left the window where a duplicate
 * is easiest to create — the minutes an entry spends RUNNING, when nothing on screen looks like it
 * is happening and a user re-clicks — as the one window nothing blocked. That is two live agent
 * runs of the same experiment on the same skill, paid for twice, whose sessions the eval log then
 * has to be untangled from.
 */
test('a RUNNING entry blocks a duplicate, not just a queued one', async () => {
  // Submitted DURING the run, which is the real shape of this: the loop is live in-process, so the
  // entry genuinely reads `running`. (Writing `running` to disk and reloading would not reproduce
  // it — loadQueue reconciles a stray `running` to `interrupted` when no loop is active, which is
  // correct behaviour for a dead daemon and the wrong fixture for this.)
  addEntries({ skills: ['s1'], kind: 'lift' });
  let midRun;
  let otherKind;
  await startQueue({
    confirmed: true,
    runFn: async () => {
      // Only on the FIRST entry: this stub re-enters the loop's own input, so adding on every
      // iteration would feed it work forever.
      if (!midRun) {
        midRun = addEntries({ skills: ['s1'], kind: 'lift' });
        // The other kind is a DIFFERENT experiment and must still get through.
        otherKind = addEntries({ skills: ['s1'], kind: 'regression' });
      }
      return { status: 'success' };
    },
    chargeFn: flatCharge(1),
  });
  assert.equal(midRun.added.length, 0, 'refused while the first is in flight');
  assert.equal(otherKind.added.length, 1, 'a different experiment is not a duplicate');
  assert.equal(loadQueue().entries.filter((e) => e.kind === 'lift').length, 1);
});

test('a FINISHED entry is no bar — re-measuring is legitimate, and K>=3 depends on it', () => {
  addEntries({ skills: ['s1'], kind: 'lift' });
  const q = loadQueue();
  q.entries[0].status = 'done';
  writeJsonAtomic(EVAL_QUEUE_PATH, q);
  assert.equal(addEntries({ skills: ['s1'], kind: 'lift' }).added.length, 1);
});

/**
 * The queue entry must carry the RUNNER's reason, not the exit code this process learned it from.
 * During the incident the entry would have said "exit code 1" while the eval log held the whole
 * sentence — two records, and the useful one left where no screen looked.
 */
test('a failed run reports the session\'s own reason, not "exit code 1"', async () => {
  addEntries({ skills: ['s1'], runs: 1 });
  const q = await startQueue({
    confirmed: true,
    runFn: async () => ({ status: 'failed', error: 'exit code 1' }),
    chargeFn: async () => ({
      evalIds: ['e1'], actualCostUsd: null, chargeUsd: null,
      sessionError: 'the agent never launched for 6 of 6 trial(s) — nothing was measured. '
        + 'could not start the agent: "claude" was not found on PATH.',
      chargeBasis: 'no cost recorded — the run did not measure anything',
    }),
  });
  assert.match(q.entries[0].error, /the agent never launched/);
  assert.match(q.entries[0].error, /not found on PATH/, 'and it names the actual cause');
  assert.ok(!/exit code 1/.test(q.entries[0].error), 'the exit code is how we found out, not what happened');
});

/**
 * The run id exists BEFORE the run. It used to be copied off the runner's record afterwards, so
 * for the whole of a run — the only time anyone wants to follow it — the entry's `runId` was null
 * and the card that submitted it had nothing to link to.
 */
test('a running entry carries its runId from the moment it starts, and the runner is handed the same id', async () => {
  addEntries({ skills: ['s1'], runs: 1 });
  let seenWhileRunning = null;
  let handedId = null;
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ runId }) => {
      handedId = runId;
      seenWhileRunning = readJson(EVAL_QUEUE_PATH).entries.find((e) => e.skill === 's1');
      return { status: 'success', runId };
    },
    chargeFn: flatCharge(1),
  });
  assert.ok(handedId, 'the loop minted an id and passed it to the runner');
  assert.match(handedId, /^tier3-lift-s1-/);
  assert.equal(seenWhileRunning.status, 'running');
  assert.equal(seenWhileRunning.runId, handedId, 'on disk, while running');
  assert.equal(q.entries[0].runId, handedId, 'and kept after');
});

test('a runner that reports its own runId still wins, and one that reports none leaves the minted id', async () => {
  addEntries({ skills: ['a', 'b'], runs: 1 });
  const q = await startQueue({
    confirmed: true,
    runFn: async ({ skill }) => (skill === 'a' ? { status: 'success', runId: 'r-custom' } : { status: 'success' }),
    chargeFn: flatCharge(1),
  });
  assert.equal(q.entries[0].runId, 'r-custom');
  assert.match(q.entries[1].runId, /^tier3-lift-b-/);
});

test('one experiment on two harnesses is two entries; the same harness twice is a duplicate', async () => {
  const { addEntries } = await import('../lib/eval-queue.mjs');
  const a = addEntries({ skills: ['parity-x'], kind: 'contract', runs: 1, harness: 'claude-code' });
  const b = addEntries({ skills: ['parity-x'], kind: 'contract', runs: 1, harness: 'kiro-cli' });
  const c = addEntries({ skills: ['parity-x'], kind: 'contract', runs: 1, harness: 'kiro-cli' });
  assert.equal(a.added.length, 1);
  assert.equal(b.added.length, 1, 'the Kiro run is not a duplicate of the Claude run');
  assert.equal(c.added.length, 0, 'a second Kiro run while one is queued is');
});
