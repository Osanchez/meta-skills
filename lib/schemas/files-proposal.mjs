/**
 * JSON Schema for the `{ files: [{ path, content }] }` object parseAuthorResponse (lib/author.mjs)
 * expects. Shared by autofix and test-draft; skill-chat and probe-draft extend it.
 *
 * Kept inside the structured-outputs subset: every object closes with additionalProperties:false,
 * and there are no length/range/pattern keywords. Non-empty files[] is enforced by the parser, not
 * here (minItems above 1 is not accepted by the API).
 */
export const FILE_ITEM_SCHEMA = {
  type: 'object',
  properties: { path: { type: 'string' }, content: { type: 'string' } },
  required: ['path', 'content'],
  additionalProperties: false,
};

export const FILES_SCHEMA = { type: 'array', items: FILE_ITEM_SCHEMA };

export const FILES_PROPOSAL_SCHEMA = {
  type: 'object',
  properties: { files: FILES_SCHEMA },
  required: ['files'],
  additionalProperties: false,
};
