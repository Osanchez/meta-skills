// Shared by the Skills page (library runs) and the Review page (staged-candidate runs): the spend
// confirmation modal, the description of each Tier-3 experiment, and the failed-run note.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { SectionTitle, Modal } from './ui.jsx';
import { RunCostRows } from './RunCost.jsx';
import { RunLogToggle } from './RunProgress.jsx';

/**
 * The spend-confirmation modal. Before real money is spent the reader sees exactly what the
 * entered settings mean — how many live agent invocations, in which conditions, and whether the
 * result will even clear the K>=3 consistency bar.
 *
 * The price it shows is a MEASUREMENT, not a prediction. It used to show "Estimated cost ~$27.00
 * (est. $2.25/trial)" from a flat per-trial figure measured on one model and rendered for every
 * model on every harness — a guess wearing a measurement's formatting — and that was deleted. What
 * is here now is this skill's OWN priced trials out of the eval log, with n, the spread and the
 * model mix beside it, and the projection labelled as arithmetic on that mean.
 *
 * It no longer asks for a budget cap. The cap field wanted a dollar limit at the one moment the
 * reader had least basis to pick one, and the guard behind it could not fire on a credit-billing
 * harness and always overshot by a run on a priced one. Both are gone; the Dashboard's halt is the
 * stop, and the dialog says so rather than implying a backstop that does not exist.
 */
export function ConfirmRunModal({ skill, kind, plan, busy, onConfirm, onClose }) {
  const est = plan.estimate;
  const Row = ({ k, v, tone }) => (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted">{k}</span>
      <span className={`text-right ${tone ?? 'text-ink'}`}>{v}</span>
    </div>
  );
  const exp = TIER3_KINDS[kind];

  // Queue state as the server saw it when it built this plan — used only to say whether this submit
  // STARTS the line or joins it. Those are different waits, not different money decisions any more.
  const q = plan.queue;
  // An agent model with no known price and a provider that reports none: the spend is unknown, and
  // unknown is never treated as free, so starting needs its own explicit yes.
  const unpriced = est?.pricing?.unpriced === true;
  const [acceptUnpriced, setAcceptUnpriced] = useState(false);

  return (
    <Modal onClose={onClose} className="max-w-lg">
      <SectionTitle>Run the {exp.name.toLowerCase()} on {skill}?</SectionTitle>
      {/* The dialog restates WHICH experiment this is. Two buttons on the tab open the same-shaped
          dialog, and "Run Tier-3 regression on X?" only names the kind to a reader who already
          knows what the kinds are — the question it answers is the thing worth repeating. */}
      <p className="mt-1 text-xs text-muted">{exp.asks}</p>

        <div className="well mt-3 space-y-1 p-3">
          {est ? (
            <>
              <Row k="Provider (from Settings)" v={`${est.harnessLabel ?? est.harness}${est.pricing?.model ? ` · ${est.pricing.model}` : ''} · bills ${est.spendUnit}`} />
              <Row k="Runs per condition (K)" v={est.runsPerCondition} />
              <Row k="Conditions" v={est.conditions.join(' vs ')} />
              {est.cases != null && kind === 'regression' && <Row k="Control tasks (probes)" v={est.cases} />}
              {kind === 'contract' && <Row k="Contract cases (with and without the skill)" v={est.cases} />}
              {kind === 'contract' && <Row k="Trigger prompts (with the skill only)" v={est.triggerPrompts ?? 0} />}
              <Row k="Total agent runs" v={est.trials} />
              {/* Duration is still not predicted — it came from the same flat per-trial figure the
                  cost did, and unlike cost there is no measured per-trial history to replace it
                  with that survives a change of model. Cost has one, so cost is shown. */}
              {est.spendUnit === 'dollars'
                ? <RunCostRows cost={est.cost} Row={Row} />
                : (
                  <>
                    <div className="my-1 border-t border-hair" />
                    <Row k="Cost per run"
                      v={`no dollar price: ${est.harness} bills in ${est.spendUnit}, which are never converted to dollars`}
                      tone="text-muted" />
                  </>
                )}
            </>
          ) : <p className="text-sm text-warn">⚠ {plan.warning}</p>}
        </div>

        <div className="mt-3 space-y-1.5 text-xs text-muted">
          <p>What happens: each trial gives the task to a real agent in a throwaway copy of the repo,
            once with only this skill installed and once with no skills. Then {kind === 'contract'
              ? "the commands each run used are graded against this skill's eval-contract.md. Git push, gh and the Jira/GitHub clients are fakes, so nothing is actually sent anywhere"
              : "the changes each run made are scored against this skill's calibrated tests"}. Cost is not estimated ahead of time.
            Each trial logs what the harness actually reported, and the totals show on the Evaluation page.</p>
          {/* Runs are strictly sequential — parallel Tier-3 runs contend on worktrees and blur the
              eval log's session boundaries. So a submit either starts the line or joins it, and the
              dialog says which, because those are different money decisions. */}
          {q?.running ? (
            <p>
              A measurement run is already going
              {q.spentUsd > 0 ? `, with $${q.spentUsd.toFixed(2)} spent so far` : ''}. This joins
              the line{q.ahead ? ` behind ${q.ahead} entr${q.ahead === 1 ? 'y' : 'ies'}` : ''}.
              Runs happen one at a time.
            </p>
          ) : (
            <p>Nothing is running, so this starts right away.</p>
          )}
          {/* Says where the stop control is, rather than warning that one is missing. Same fact,
              and the useful half of it: a reader wants to know how to stop the line, not to be told
              that stopping is their problem. */}
          <p>
            You can stop the line from the <Link to="/dashboard" className="text-accent hover:underline">Dashboard</Link> at
            any time. It stops once the current run finishes.
          </p>
          {unpriced && (
            <div className="rounded-md bg-warn-soft p-2 text-warn" data-testid="unpriced-warning">
              <p>
                ⚠ <strong>{est.pricing.model ?? 'This model'}</strong> has no known price, and {est.harnessLabel ?? est.pricing.provider} does
                not report what a call cost. This run's spend would be <strong>unknown, not zero</strong>, and it
                would not count toward your monthly cap until a price is known. Add rates for the model, or pick a
                priced one in Settings, to avoid this.
              </p>
              <label className="mt-1.5 flex cursor-pointer items-start gap-2">
                <input type="checkbox" checked={acceptUnpriced} onChange={(e) => setAcceptUnpriced(e.target.checked)} />
                <span>I understand the cost is unknown and want to run anyway.</span>
              </label>
            </div>
          )}
          {q?.alreadyQueued && (
            <p className="text-warn">
              ⚠ This skill already has a {kind} entry queued or running. Confirming will not add a
              second one.
            </p>
          )}
          {est?.belowConsistencyBar && (
            <p className="text-warn">
              ⚠ {est.runsPerCondition} run(s) per condition is below the minimum of 3. Agent runs vary,
              so the result will be <strong>a rough hint only</strong>, and its consistency can't be
              measured. Use 3 or more runs for a result you can rely on.
            </p>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button className="btn !py-1.5" disabled={busy} onClick={onClose}>Cancel</button>
          {/* Just what it does. It used to append "— spend real dollars", which is a warning
              stapled to an action the reader has already chosen and read a full dialog about; the
              facts above it already say how many live invocations this makes and what it has cost
              before. A button that argues with you is not more honest, only harder to press. */}
          <button className="btn btn-primary !py-1.5" disabled={busy || (unpriced && !acceptUnpriced)}
            onClick={() => onConfirm(unpriced ? { confirmUnpriced: true } : {})}>
            Confirm and run
          </button>
        </div>
    </Modal>
  );
}

/**
 * Statuses that mean this run produced no usable measurement. `done` is deliberately NOT here and
 * `interrupted` deliberately IS: a daemon restart mid-run leaves a result nothing verified, and
 * showing it as a quiet finish is the same mistake as showing a failure that way.
 */
export const FAILED_STATUSES = new Set(['failed', 'interrupted', 'skipped']);

/**
 * Why the last run produced nothing, with the run's own log one click away.
 *
 * This exists because a real failure was invisible: `claude` was not on the systemd unit's PATH,
 * all six trials died on ENOENT, and the UI showed `done` with an empty cost column — which reads
 * as "it worked and was free" rather than "it never started". The log had the whole story and no
 * screen offered it, so the only way to find out was to know the file existed.
 *
 * The log is fetched ON DEMAND, never with the card: these are agent transcripts and can be large,
 * and a panel that loads megabytes to display nothing useful 95% of the time is its own problem.
 * (`RunLogToggle`, shared with the live panel, owns that fetch.)
 */
export function RunFailure({ entry }) {
  return (
    <div className="mt-2 rounded-md border border-bad/40 bg-bad-soft p-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[11px] font-medium text-bad">
            This run measured nothing ({entry.status})
          </p>
          <p className="mt-0.5 break-words text-[11px] leading-relaxed text-ink">
            {entry.error || 'No reason was recorded, which is a bug in itself. Check the run log.'}
          </p>
          {entry.chargeBasis && (
            <p className="mt-0.5 text-[10px] text-muted">{entry.chargeBasis}</p>
          )}
        </div>
        <RunLogToggle runId={entry.runId} />
      </div>
    </div>
  );
}

/**
 * The Tier-3 experiments, described where the reader is deciding whether to pay for one.
 *
 * This block exists because the tab used to show three controls — "Lift test", "Regression suite",
 * "Or queue it" — as three peers, which reads as three kinds of measurement. There are TWO
 * experiments; the queue is a WHEN, not a WHAT. And neither experiment said what it actually does,
 * so the only way to find out what you were about to spend money on was to read tier3-runner.mjs.
 *
 * `asks` is the question. `how` is the mechanism, in the order it happens. `reads` is what the
 * number that comes back means. `needs` is the precondition, stated before the button rather than
 * discovered after paying. The rule these encode: lift and
 * regression are different experiments, and neither may stand in for the other.
 */
export const TIER3_KINDS = {
  lift: {
    name: 'Lift test',
    asks: 'Does this skill help with its own task?',
    how: 'Takes this skill’s own calibrated test and gives its task to a real agent twice: once in a '
      + 'throwaway copy of the repo with only this skill installed, and once with no skills at all. Each '
      + 'run’s changes are scored against the test’s checks. This repeats K times on each side.',
    reads: 'The pass rate with the skill minus the pass rate without it, plus the tokens and money each side '
      + 'used. A skill can score +0 on passes and still win on cost, so both are reported.',
    needs: 'this skill’s own calibrated test',
    queueable: true,
  },
  regression: {
    name: 'Regression suite',
    asks: 'Does installing it make other, unrelated tasks go worse?',
    how: 'Runs the shared regression probes (control tasks that belong to no skill and already pass with '
      + 'nothing installed) with this skill installed instead, and compares. Lift tests are left out: they '
      + 'are built to fail without their skill, so they could never show a drop.',
    reads: 'The change in pass rate on tasks this skill was never written for (this is called negative '
      + 'transfer). This check can only bring bad news, and a skill must not be promoted without it.',
    needs: 'nothing of its own. It uses the shared pool of probes',
    queueable: false,
  },
  contract: {
    name: 'Contract lift',
    asks: 'Does the agent follow this skill’s steps better with it than without?',
    how: 'Gives each case’s task from eval-contract.md to a real agent with only this skill installed, '
      + 'then again with no skills, and grades the commands each run used: required steps in order, '
      + 'forbidden ones, and what the agent must say. Then it runs each trigger prompt with the skill to see '
      + 'if the skill loads. Git push, gh and the Jira/GitHub clients are fakes that reply without sending anything.',
    reads: 'For each case, the pass rate with the skill minus without it, and how often the skill loaded. For '
      + 'each trigger prompt, whether the skill loaded when it should and stayed out when it should not.',
    needs: 'this skill’s eval-contract.md',
    queueable: true,
  },
};
