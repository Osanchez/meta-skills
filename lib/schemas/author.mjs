/**
 * JSON Schema for the authoring reply parseAuthorResponse (lib/author.mjs) reads:
 * `{ files: [{ path, content }], rationale?, name? }`.
 *
 * Same structured-outputs subset as files-proposal.mjs: closed objects, no length or range
 * keywords. A non-empty files[] is enforced by the parser, not here.
 */
import { FILES_SCHEMA } from './files-proposal.mjs';

export const AUTHOR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    files: FILES_SCHEMA,
    rationale: { type: 'string' },
    name: { type: 'string' },
  },
  required: ['files'],
  additionalProperties: false,
};
