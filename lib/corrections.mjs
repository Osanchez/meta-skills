/**
 * Correction signals: the user pushed back on the agent right after a skill fired.
 *
 * Pure and offline. Reads the user turns stored on a session at finalize (`session.turns[]`, already
 * redacted) and returns REFERENCES to turns (array indexes), never a copy of what the user typed.
 * Evidence text is re-read from `session.turns` at authoring time.
 *
 * Correlation, not cause: "the user redirected the agent after X fired" is not "X is wrong".
 * A human reviews every candidate this raises.
 */
import { skillCallsInStep } from './context-signals.mjs';
import { isFollowUp } from './transcript-turns.mjs';
import { listSkillNames } from './library-eval.mjs';
import { partitionRealSessions } from './session-provenance.mjs';
import { getConfig } from './config.mjs';

export const CORRECTION_CLUSTER_PREFIX = 'correction::';

const DEFAULTS = { enabled: true, windowTurns: 1, minSessions: 2, minRate: 0.25 };
const HEAD_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Classed lexicon, matched against the start of a turn. First matching class wins. */
const LEXICON = [
  ['stop', /^(?:stop|halt|cancel|abort)\b|\b(?:stop|halt|cancel) (?:that|this|it|doing)\b/],
  ['negate', /^(?:no|nope|nah)\b(?!\s*(?:problem|worries|rush))|\bthat(?:'s| is| was) (?:wrong|incorrect|not right)\b|\bnot what i (?:asked|wanted|meant|said)\b/],
  ['dont', /^(?:please )?(?:don'?t|do not|never)\b|\byou (?:shouldn'?t|should not)\b/],
  ['undo', /\b(?:undo|revert|roll ?back|put (?:it|that|them) back)\b/],
  ['redirect', /^instead\b|\binstead[,:]|\bi (?:said|asked for|wanted)\b|\buse\b[^.?!]{1,60}\b(?:not|rather than)\b/],
];

function settings(config) {
  return { ...DEFAULTS, ...(config?.corrections || {}) };
}

function normalise(text) {
  return String(text || '').slice(0, HEAD_CHARS).toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

/** The class a user turn's opening matches, or null. */
export function classifyCorrection(ask) {
  const t = normalise(ask);
  if (!t) return null;
  for (const [cls, re] of LEXICON) if (re.test(t)) return cls;
  return null;
}

const BARE_NO = /^(?:no|nope|nah)[\s.!]*$/;

function endsInQuestion(reply) {
  return /\?\s*$/.test(String(reply || '').trim());
}

/** Index of the turn that ran step `i`, from `stepRuns`; -1 when no turn joins it. */
function turnOfStep(turns, i) {
  for (let t = 0; t < turns.length; t++) {
    for (const run of turns[t]?.stepRuns || []) if (i >= run[0] && i <= run[1]) return t;
  }
  return -1;
}

/**
 * Corrections in one session: `[{ skill, fireStep, fireTurn, correctionTurn, cls }]`, indexes only.
 * `opts.skillNames` overrides the canonical library list (tests).
 */
export function correctionsInSession(session, config = getConfig(), opts = {}) {
  const cfg = settings(config);
  const turns = Array.isArray(session?.turns) ? session.turns : [];
  if (!cfg.enabled || !turns.length) return [];
  const library = new Set(opts.skillNames ?? listSkillNames());
  const out = [];
  const seen = new Set();
  (session.steps || []).forEach((step, fireStep) => {
    for (const { skill } of skillCallsInStep(step)) {
      if (!library.has(skill)) continue;
      const fireTurn = turnOfStep(turns, fireStep);
      if (fireTurn < 0) continue;
      for (let c = fireTurn + 1; c <= fireTurn + cfg.windowTurns && c < turns.length; c++) {
        const t = turns[c];
        if (!t || t.pasted || isFollowUp(t.ask)) continue;
        const cls = classifyCorrection(t.ask);
        if (!cls) continue;
        // A bare "no" after the agent asked a question is an answer, not a correction.
        if (BARE_NO.test(normalise(t.ask)) && endsInQuestion(turns[c - 1]?.reply)) continue;
        const key = `${skill}|${fireTurn}|${c}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ skill, fireStep, fireTurn, correctionTurn: c, cls });
        break;
      }
    }
  });
  return out;
}

/** Skills that fired in a session (library only), regardless of corrections. */
function firedSkills(session, library) {
  const set = new Set();
  for (const step of session.steps || []) for (const c of skillCallsInStep(step)) if (library.has(c.skill)) set.add(c.skill);
  return set;
}

/**
 * Heal clusters from correction signals, one per skill:
 * `{ clusterId: 'correction::<skill>', kind: 'heal', skillName, sessionIds, occurrences, fires,
 *    correctedSessions, rate }`. Raised when, inside the heal window, corrected sessions reach
 * `minSessions` AND corrected / fired sessions reach `minRate`. Sessions without stored turns are
 * counted in `noTurnData` and left out of the rate, so lost transcripts never read as "no corrections".
 */
export function detectCorrectionHeals(sessions, config = getConfig(), opts = {}) {
  const cfg = settings(config);
  if (!cfg.enabled) return [];
  const windowDays = config?.clustering?.heal?.windowDays ?? 30;
  const cutoff = (opts.now ?? Date.now()) - windowDays * DAY_MS;
  const library = new Set(opts.skillNames ?? listSkillNames());
  const { real } = partitionRealSessions(sessions || []);
  const stats = new Map();
  const slot = (skill) => {
    if (!stats.has(skill)) stats.set(skill, { fired: new Set(), corrected: new Set(), occurrences: 0, noTurnData: 0 });
    return stats.get(skill);
  };
  for (const s of real) {
    if (!(new Date(s.finalizedAt).getTime() >= cutoff)) continue;
    const fired = firedSkills(s, library);
    if (!fired.size) continue;
    if (!Array.isArray(s.turns) || !s.turns.length) {
      for (const k of fired) slot(k).noTurnData += 1;
      continue;
    }
    for (const k of fired) slot(k).fired.add(s.sessionId);
    for (const c of correctionsInSession(s, config, { skillNames: [...library] })) {
      const st = slot(c.skill);
      st.corrected.add(s.sessionId);
      st.occurrences += 1;
    }
  }
  const out = [];
  for (const [skill, st] of stats) {
    const fires = st.fired.size;
    const correctedSessions = st.corrected.size;
    if (!fires || correctedSessions < cfg.minSessions) continue;
    const rate = correctedSessions / fires;
    if (rate < cfg.minRate) continue;
    out.push({
      clusterId: `${CORRECTION_CLUSTER_PREFIX}${skill}`,
      kind: 'heal',
      skillName: skill,
      sessionIds: [...st.corrected],
      occurrences: st.occurrences,
      fires,
      correctedSessions,
      rate,
      noTurnData: st.noTurnData,
    });
  }
  return out.sort((a, b) => b.correctedSessions - a.correctedSessions || a.skillName.localeCompare(b.skillName));
}
