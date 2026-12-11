/** JSON Schema for a session-summary batch: { <sessionId>: { task, subject, workType } }, built per call. */
export function buildSessionSummarySchema(sessionIds, workTypes) {
  const entry = {
    type: 'object',
    properties: {
      task: { type: 'string' },
      subject: { type: 'string' },
      workType: { type: 'string', enum: [...workTypes] },
    },
    required: ['task', 'subject', 'workType'],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: Object.fromEntries(sessionIds.map((id) => [id, entry])),
    required: [...sessionIds],
    additionalProperties: false,
  };
}
