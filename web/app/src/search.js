/**
 * search.js — one query language for every search box in the hub.
 *
 *   word              any searchable text (name, description, tags, …), substring, any case
 *   "two words"       a phrase, same rule
 *   field:value       only that field; field:"a phrase"; field:a,b matches either one
 *   field:>70         numeric fields take > >= < <= =, or a range 10..20
 *   field:none        the field is empty; field:any — it has a value
 *   -word, -field:v   exclude what matches
 *
 * Every clause must hold. An unknown field is reported and then searched as plain text, so a typo
 * narrows the list instead of emptying it with no explanation.
 *
 * A page describes what it searches with a SCHEMA: `fields` (key -> { get, help, numeric?, aliases?,
 * examples? }) and `text` (the field keys a bare word searches). The schema is also what the help
 * popover lists, so the help cannot drift from what the matcher actually reads.
 */

// The value is optional so a field still being typed (`owner:`) reads as that field with no value,
// not as the literal word "owner:". That allows empty matches, which tokenize() skips.
const TOKEN_RE = /(-?)(?:([A-Za-z][\w-]*):)?(?:"([^"]*)"?|(\S+))?/g;

/** Split a query into raw clauses: { neg, field, value }. A trailing open quote reads to the end. */
export function tokenize(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(TOKEN_RE)) {
    const [, neg, field, quoted, bare] = m;
    const value = quoted ?? bare ?? '';
    if (!field && !value) continue;
    out.push({ neg: neg === '-', field: field ? field.toLowerCase() : null, value });
  }
  return out;
}

function fieldIndex(schema) {
  const idx = new Map();
  for (const [key, def] of Object.entries(schema.fields)) {
    idx.set(key, key);
    for (const a of def.aliases || []) idx.set(a, key);
  }
  return idx;
}

const NUM_RE = /^(>=|<=|>|<|=)?\s*(-?\d+(?:\.\d+)?)$/;
const RANGE_RE = /^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/;

function numericTest(raw) {
  const r = raw.match(RANGE_RE);
  if (r) { const lo = Number(r[1]); const hi = Number(r[2]); return (n) => n >= lo && n <= hi; }
  const m = raw.match(NUM_RE);
  if (!m) return null;
  const v = Number(m[2]);
  return { '>': (n) => n > v, '>=': (n) => n >= v, '<': (n) => n < v, '<=': (n) => n <= v, '=': (n) => n === v, undefined: (n) => n === v }[m[1]];
}

/**
 * Parse `text` against `schema`. Returns { clauses, warnings }. A clause is
 * { neg, fields: [key], test(values) } where `values` is what the field getter returned.
 */
export function parseQuery(text, schema) {
  const idx = fieldIndex(schema);
  const clauses = [];
  const warnings = [];
  for (const t of tokenize(text)) {
    let key = t.field ? idx.get(t.field) : null;
    let value = t.value;
    if (t.field && !key) {
      warnings.push(`"${t.field}:" is not a field here — searched as text`);
      value = `${t.field}:${value}`;
    }
    if (t.field && key && value === '') continue; // `owner:` while still typing
    const def = key ? schema.fields[key] : null;
    const lower = value.toLowerCase();

    let test;
    if (def && (lower === 'none' || lower === 'any')) {
      test = (vals) => (lower === 'none' ? vals.length === 0 : vals.length > 0);
    } else if (def?.numeric) {
      const num = numericTest(value);
      if (!num) { warnings.push(`${key}: expects a number, a comparison like >70, or a range like 10..20`); continue; }
      test = (vals) => vals.some((v) => typeof v === 'number' && num(v));
    } else {
      const alts = lower.split(',').map((s) => s.trim()).filter(Boolean);
      test = (vals) => vals.some((v) => alts.some((a) => String(v).toLowerCase().includes(a)));
    }
    clauses.push({ neg: t.neg, fields: key ? [key] : schema.text, test });
  }
  return { clauses, warnings };
}

/** A getter's answer as a flat list of non-empty values. */
function valuesOf(def, item) {
  const v = def.get(item);
  const list = Array.isArray(v) ? v.flat() : [v];
  return list.filter((x) => x !== null && x !== undefined && x !== '' && !(typeof x === 'number' && Number.isNaN(x)));
}

export function matchItem(item, clauses, schema) {
  for (const c of clauses) {
    // A bare word searches several fields: it holds when ANY of them matches. `none`/`any` on a bare
    // word is just text, so the list of all values is what the test sees.
    const vals = c.fields.flatMap((k) => valuesOf(schema.fields[k], item));
    const hit = c.test(vals);
    if (c.neg ? hit : !hit) return false;
  }
  return true;
}

/** Filter `items` by `text`. Returns { items, warnings, active } — `active` is false for an empty query. */
export function searchItems(items, text, schema) {
  const { clauses, warnings } = parseQuery(text, schema);
  if (clauses.length === 0) return { items, warnings, active: false };
  return { items: items.filter((it) => matchItem(it, clauses, schema)), warnings, active: true };
}

/**
 * A schema built from plain getters, for lists whose rows are not skills. `fields` is
 * [[key, getter, help, opts?], ...]; every non-numeric field is also searched by a bare word.
 */
export function schemaOf(fields, { examples = [] } = {}) {
  const out = { fields: {}, text: [], examples };
  for (const [key, get, help, opts = {}] of fields) {
    out.fields[key] = { get, help, ...opts };
    if (!opts.numeric && opts.text !== false) out.text.push(key);
  }
  return out;
}
