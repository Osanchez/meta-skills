import { Pill } from './ui.jsx';

/**
 * The compact signal row under a skill's name. Deliberately SHORT: it used to carry six chips
 * (Gate, Rubric, Safe, token count, anti-pattern count, rev), and none but rev meant anything to a
 * reader without a legend — "Gate 100" on every row read as stale noise while the real score sat
 * elsewhere saying 25. Everything those chips reported still exists, explained, on the Tests tab;
 * a list row is not the place for unexplained jargon.
 *
 * What survives: the combined score (the one number the whole app explains), category, revision —
 * and a red safety chip ONLY when a blocking pattern exists, because a release condition is worth
 * a chip and "Safe" on 34 of 36 rows was not.
 */
export function HealthStrip({ score, category, revision, safetyBlocked, safetyPatterns }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {score ? (
        <Pill tone={score.score >= 70 ? 'ok' : score.score > 25 ? 'warn' : 'bad'}
          title={score.reasons?.[0] || 'all evidence in'}>Score {score.score}/100</Pill>
      ) : null}
      {category ? <Pill tone="muted">{category}</Pill> : null}
      {revision != null && <Pill tone="muted">rev {revision}</Pill>}
      {safetyBlocked ? (
        <Pill tone="bad" title={(safetyPatterns || []).join('; ') || 'blocking safety pattern'}>safety block</Pill>
      ) : null}
    </div>
  );
}
