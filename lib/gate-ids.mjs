/**
 * gate-ids.mjs — the gate NAMES, and the map from the ids they replaced.
 *
 * Gates used to be named in two schemes at once: numbers inherited from the archived v6 spec
 * (Gate 1, Gate 4 — with no 2 or 3 here, because those ran elsewhere) and letters added later for
 * what each checked (Gate R, F, T, C, D). The review UI then added a THIRD, positional "Gate 1..5",
 * where "Gate 1" on the Skills page was the internal Gate 4. None of the three told a reader what a
 * gate checked. Every gate is now named for what it checks, and the name is the id.
 *
 * `gate4` became `structure`, not `rubric`: `rubric` was already taken by the skill-eval 0-2
 * criteria (`advisory.rubric`, `evaluation.rubric`), and the Skills page already called Gate 4
 * "Structure".
 *
 * Stored records written before the rename (candidate `gateResult`s, backups) carry the old ids.
 * `migrate-gate-ids` rewrites them once; `normaliseGateResult` is the read-time backstop, so a record
 * restored from an old backup can never render an unmatched row or a missing score.
 */

export const GATE_IDS = {
  schema: 'schema',
  references: 'references',
  forbiddenStrings: 'forbidden-strings',
  tests: 'tests',
  contract: 'contract',
  duplicate: 'duplicate',
};

/** Prefix of every structural-rubric row: `structure.<check id>`. */
export const STRUCTURE_PREFIX = 'structure.';

const LEGACY_EXACT = {
  'gate1.schema': GATE_IDS.schema,
  'gateR.references-resolve': GATE_IDS.references,
  'gateF.forbidden-strings': GATE_IDS.forbiddenStrings,
  'gateT.tests': GATE_IDS.tests,
  'gateC.contract': GATE_IDS.contract,
  'gateD.duplicate': GATE_IDS.duplicate,
  // The approval checklist's own id for the score threshold.
  gate4: 'structure',
};

/** Result-level fields renamed with the gates. */
export const LEGACY_FIELDS = {
  gate4Score: 'structureScore',
  gate4Threshold: 'structureThreshold',
  gate4Pass: 'structurePass',
};

/** The current id for any gate id, old or new. Unknown ids pass through unchanged. */
export function normaliseGateId(id) {
  if (typeof id !== 'string') return id;
  if (Object.hasOwn(LEGACY_EXACT, id)) return LEGACY_EXACT[id];
  if (id.startsWith('gate4.')) return `${STRUCTURE_PREFIX}${id.slice('gate4.'.length)}`;
  return id;
}

/** Rename legacy fields on a copy of one object. Returns [copy, changed]. */
function renameFields(obj) {
  let changed = false;
  const out = { ...obj };
  for (const [from, to] of Object.entries(LEGACY_FIELDS)) {
    if (Object.hasOwn(out, from)) {
      if (!Object.hasOwn(out, to)) out[to] = out[from];
      delete out[from];
      changed = true;
    }
  }
  return [out, changed];
}

/**
 * A gateResult with current ids and field names. Returns the SAME object when nothing needed
 * changing, so a caller can tell a migrated record from an already-current one by identity.
 */
export function normaliseGateResult(gateResult) {
  if (!gateResult || typeof gateResult !== 'object') return gateResult;
  let [out, changed] = renameFields(gateResult);
  if (Array.isArray(out.rows)) {
    const rows = out.rows.map((r) => {
      if (!r || typeof r !== 'object') return r;
      const id = normaliseGateId(r.id);
      const label = relabel(r.label);
      if (id === r.id && label === r.label) return r;
      changed = true;
      return { ...r, id, label };
    });
    out = { ...out, rows };
  }
  return changed ? out : gateResult;
}

/**
 * Stored rows carry their label text, so an old record would keep saying "Gate 4 — …" after the
 * rename. Only the prefix is rewritten; the rest of the label is the check's own wording.
 */
const LABEL_PREFIXES = [
  [/^Gate 1 — /, 'Schema — '],
  [/^Gate R — /, 'References — '],
  [/^Gate F — /, 'Forbidden strings — '],
  [/^Gate T — /, 'Tests — '],
  [/^Gate C — /, 'Contract — '],
  [/^Gate 4 — /, 'Structure — '],
  [/^Gate D — /, 'Duplicate — '],
  [/^Gate 4 score at least /, 'Structure score at least '],
];

function relabel(label) {
  if (typeof label !== 'string') return label;
  for (const [re, to] of LABEL_PREFIXES) if (re.test(label)) return label.replace(re, to);
  return label;
}

/** A candidate record with its `gateResult` normalised — the only field that stores gate ids.
 *  Returns `{ candidate, changed }`; `candidate` is the same object when nothing changed. */
export function normaliseCandidateGates(candidate) {
  if (!candidate?.gateResult) return { candidate, changed: false };
  const gateResult = normaliseGateResult(candidate.gateResult);
  if (gateResult === candidate.gateResult) return { candidate, changed: false };
  return { candidate: { ...candidate, gateResult }, changed: true };
}
