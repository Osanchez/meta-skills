/**
 * RunCost.jsx — what a live agent run of this skill has measurably cost, and what this one projects to.
 *
 * This is what the budget-cap field became. The field asked the reader to type a dollar limit
 * before a run whose price the app had never shown them. The question behind it was always "what is
 * this about to cost me?", and the eval log could answer it all along — per skill, from that
 * skill's own priced trials.
 *
 * WHEN THERE IS NO HISTORY, THIS SHOWS NO NUMBER. Not a library mean, not a per-trial constant,
 * nothing. Skills differ enormously in what one run costs — the live corpus spans $0.13 to $5.32 a
 * trial — so a figure borrowed from other skills is not an approximation of this one, and dressing
 * it up as this skill's estimate is the flat `$2.25/trial` guess this project deleted, returning
 * under a better label. What it says instead is the true and useful thing: the cost gets recorded
 * as runs happen, and a figure appears once there are a few.
 *
 * Everything here is rendered from `lib/run-cost.mjs` and nothing is computed in the view, so the
 * caveats cannot drift from the number they qualify. Two are non-optional by design:
 *
 *   - `n` is always beside the mean. A mean of one trial is not an average and must not look like one.
 *   - The SPREAD is always beside the mean. $0.52 over $0.11–$1.80 and $0.52 over $0.50–$0.54 are
 *     different facts, and only the second makes the projection worth much.
 */

/** `$1.23`, or `$0.004` where rounding to cents would render a real cost as free. */
function usd(n) {
  if (n == null) return null;
  return n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

/**
 * The one-line provenance of the mean: which trials, how many, and — when it spans more than one or
 * none was recorded — which models. Model mix matters because pooling two models' prices into one
 * figure is exactly the bug the deleted flat estimate had.
 */
export function costBasisNote(cost) {
  if (!cost || cost.basis === 'none') {
    return 'Each run records its cost as it happens. A per-run figure will show up here after a '
      + 'few runs.';
  }
  const trials = `${cost.trials} past trial${cost.trials === 1 ? '' : 's'}`;
  const notes = [cost.scope === 'skill:any-kind'
    ? `average of ${trials} of this skill, mixing lift and regression runs`
    : `average of ${trials} of this skill, same kind of test`];
  if (cost.thin) notes.push('under 3 trials, so treat it as a rough hint, not a real average');
  // Model provenance, in all three of its states. An UNKNOWN model is not the same as one model
  // and must not render as it: those trials predate the log recording a model, so the mean could
  // span two without anything here being able to tell — which is the flat-estimate failure mode
  // arriving by omission instead of by design.
  if (cost.models.length === 0) notes.push('the model was not recorded for these trials, so this may mix more than one model');
  else if (cost.models.length > 1) notes.push(`mixes ${cost.models.length} models (${cost.models.join(', ')})`);
  if (cost.unpricedTrials) notes.push(`${cost.unpricedTrials} trial(s) with no recorded price left out (not counted as $0)`);
  return notes.join(' · ');
}

/**
 * Rows for a confirm dialog: the measured per-run figure and this run projected onto it — or, with
 * no history, one line saying a figure is coming and no number at all.
 *
 * `Row` is passed in rather than redefined so the rows line up with the facts above them in the
 * same dialog — a second definition of the same two-column row is how the two drift apart.
 */
export function RunCostRows({ cost, Row }) {
  if (!cost) return null;

  // Nothing measured: one row, no figure, no projection line. A projection row reading "—" beside
  // a cost row reading "—" is two ways of saying the same absence, and it makes the dialog look
  // like it is withholding something rather than simply not knowing yet.
  if (cost.costPerRunUsd == null) {
    return (
      <>
        <div className="my-1 border-t border-hair" />
        <Row k="Cost per run" v="not measured yet" tone="text-muted" />
        <p className="pt-0.5 text-[11px] leading-relaxed text-muted">{costBasisNote(cost)}</p>
      </>
    );
  }

  return (
    <>
      <div className="my-1 border-t border-hair" />
      <Row k="Cost per run (measured)"
        v={`${usd(cost.costPerRunUsd)}${cost.minUsd !== cost.maxUsd ? ` · range ${usd(cost.minUsd)} to ${usd(cost.maxUsd)}` : ''}`} />
      {/* Labelled `projected`, never `cost`. It is arithmetic on a measured mean, and the real
          figure is not knowable until the run has happened — which is the same reason this app
          stopped printing an estimate in the first place. */}
      <Row k="This run, projected"
        v={`~${usd(cost.projectedUsd)} for ${cost.plannedTrials} agent run(s)`} />
      <p className="pt-0.5 text-[11px] leading-relaxed text-muted">{costBasisNote(cost)}</p>
    </>
  );
}

export { usd };
