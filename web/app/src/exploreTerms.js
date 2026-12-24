/**
 * exploreTerms.js — what the Review page says about a candidate's repo exploration.
 *
 * Keys are the `reason` values lib/explore.mjs and lib/author.mjs record on
 * `repoAccess.exploration`. A missing reason never reads as a fault: it says nothing was recorded.
 */

export const EXPLORE_REASON_TERMS = {
  disabled: 'Disabled: exploring repos before drafting is switched off in Settings.',
  brief: 'Brief: this skill was described by a person, so there are no recorded sessions to look for in the repos.',
  no_repos: 'No repos: no registered repo was available to read.',
  model_no_tools: 'Model has no tools: the explorer model cannot read files, so it did not run.',
  sandbox: 'Sandbox unavailable: the safe place the explorer reads files in could not start.',
  local_executable: 'Not run: exploring repos needs an API key, and the program on this Mac was selected. The draft went on without it.',
  spend_headroom: 'Not enough spend headroom: the monthly cap left too little room for an exploration plus the draft.',
  no_verified_findings: 'No verified findings: the explorer ran, but nothing it reported could be checked against a real file.',
  refusal: 'Refused: the model declined to do the exploration.',
  error: 'Error: the exploration failed part-way and left nothing usable.',
};

/**
 * What to show for a candidate's exploration, as plain data.
 * null for an old candidate with no record (show nothing); otherwise
 * `{kind:'running'} | {kind:'used', ...} | {kind:'none', text}`.
 */
export function exploreView(candidate) {
  const ex = candidate?.repoAccess?.exploration;
  if (!ex || typeof ex !== 'object') return null;
  if (ex.status === 'running') return { kind: 'running' };
  if (ex.repoContext === true) {
    const raw = Array.isArray(ex.repos) ? ex.repos : (candidate.repoFindings?.repos ?? []);
    const num = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
    return {
      kind: 'used',
      repos: raw.map((r) => (typeof r === 'string' ? r : r?.name ?? r?.key ?? '')).filter(Boolean),
      turns: num(ex.turns),
      costUsd: num(ex.costUsd),
      kept: num(ex.citationsKept),
      dropped: num(ex.citationsDropped),
      findings: typeof candidate.repoFindings?.text === 'string' ? candidate.repoFindings.text : '',
    };
  }
  return {
    kind: 'none',
    text: EXPLORE_REASON_TERMS[ex.reason] ?? 'The draft was written without looking at any repo, and no reason was recorded.',
  };
}
