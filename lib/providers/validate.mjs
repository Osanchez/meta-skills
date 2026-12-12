/**
 * validate.mjs — the one tool-input validator every provider adapter shares.
 */

/** Minimal JSON-Schema check (type, enum, const, required, properties, additionalProperties:false, items, bounds). Returns a reason or null. */
export function validateAgainstSchema(value, schema, path = 'input') {
  if (!schema || typeof schema !== 'object') return null;
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) return `${path} must be ${types.join('|')}, got ${t}`;
  }
  if (schema.const !== undefined && value !== schema.const) return `${path} must equal ${JSON.stringify(schema.const)}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((x) => JSON.stringify(x) === JSON.stringify(value))) {
    return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} below minimum ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} above maximum ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} shorter than ${schema.minLength}`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} longer than ${schema.maxLength}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const r = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
      if (r) return r;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) return `${path}.${k} is required`;
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const r = validateAgainstSchema(v, props[k], `${path}.${k}`);
        if (r) return r;
      } else if (schema.additionalProperties === false) {
        return `${path}.${k} is not an allowed property`;
      }
    }
  }
  return null;
}

/** Keywords strict-schema providers reject (Anthropic structured outputs: numeric, string and array bounds). */
export const BOUND_KEYWORDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems'];

/**
 * A deep COPY of `schema` without the given keywords, for the schema sent to a provider. Our own
 * validator (validateAgainstSchema) keeps checking the ORIGINAL schema, so the bounds still hold;
 * they are just not declared to an API that rejects them. Property NAMES that happen to equal a
 * keyword (e.g. a property called "minimum") are left alone: only schema nodes are filtered.
 */
export function stripSchemaKeywords(schema, keywords = BOUND_KEYWORDS) {
  if (Array.isArray(schema)) return schema.map((s) => stripSchemaKeywords(s, keywords));
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (keywords.includes(k)) continue;
    if (k === 'properties' || k === '$defs' || k === 'definitions') {
      out[k] = Object.fromEntries(Object.entries(v ?? {}).map(([n, s]) => [n, stripSchemaKeywords(s, keywords)]));
    } else out[k] = stripSchemaKeywords(v, keywords);
  }
  return out;
}
