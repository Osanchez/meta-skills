/** JSON Schema for a window-summary batch: { <motifId>: { goal, covers, moves, proved } }, built per call.
 *  `proved` is optional because the consumer tolerates its absence; the other three are dropped when missing. */
export function buildWindowSummarySchema(motifIds) {
  const entry = {
    type: 'object',
    properties: {
      goal: { type: 'string' },
      covers: { type: 'string' },
      moves: { type: 'string' },
      proved: { type: 'string' },
    },
    required: ['goal', 'covers', 'moves'],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: Object.fromEntries(motifIds.map((id) => [id, entry])),
    required: [...motifIds],
    additionalProperties: false,
  };
}
