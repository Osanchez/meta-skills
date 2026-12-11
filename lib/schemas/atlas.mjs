/**
 * JSON Schemas for the two atlas calls.
 *
 * Cluster naming returns an object keyed by cluster id. Structured outputs cannot express an
 * open-keyed map, so the schema is BUILT per call from the ids being asked about.
 */
export function buildNamingSchema(clusterIds) {
  const entry = {
    type: 'object',
    properties: { description: { type: 'string' }, name: { type: 'string' } },
    required: ['description', 'name'],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: Object.fromEntries(clusterIds.map((id) => [id, entry])),
    required: [...clusterIds],
    additionalProperties: false,
  };
}

export const SUGGEST_DOMAINS_SCHEMA = {
  type: 'object',
  properties: {
    domains: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          covers: { type: 'number' },
        },
        required: ['name', 'description', 'covers'],
        additionalProperties: false,
      },
    },
  },
  required: ['domains'],
  additionalProperties: false,
};
