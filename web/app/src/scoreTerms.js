/**
 * scoreTerms.js — the client's copy of how to READ the combined score.
 *
 * Deliberately only the wording. The score itself is computed server-side in lib/skill-score.mjs
 * and sent down; recomputing it here would give two answers to the same question, and the one on
 * screen would be the one nobody enforced.
 */
export function explainScore(s) {
  if (!s) return 'Not scored.';
  if (s.safetyBlocked) {
    return `Scored 0: blocking safety pattern (${(s.safetyPatterns || []).join('; ') || 'unnamed'}). `
      + 'Good structure cannot make up for something dangerous. Some matches in existing skills are '
      + 'legitimate, documented steps, so the pattern is named for you to judge.';
  }
  if (s.regressed) return 'Scored 0: a real run showed the task passing less often with this skill than with no skill at all.';
  if (s.provisionalRegression) {
    return `${s.score}/100. A run showed the task passing less often with this skill, but with too `
      + 'few runs to tell a real problem from bad luck. It earns no evidence points and is not scored '
      + 'as proven harm. Re-run with 3 or more runs per condition to settle it.';
  }
  const c = s.components || {};
  const bits = ['structure', 'tests', 'empirical']
    .filter((k) => c[k])
    .map((k) => `${k === 'empirical' ? 'evidence' : k} ${c[k].earned}/${c[k].of}`);
  const tail = c.empirical && c.empirical.earned === 0
    ? ' Half the score is saved for evidence that the skill helps, and there is none yet.'
    : '';
  return `${s.score}/100: ${bits.join(', ')}.${tail}`;
}
