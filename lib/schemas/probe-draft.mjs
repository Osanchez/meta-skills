/** JSON Schema for the probe draft: files[] plus the optional rationale / coverageAdded strings. */
import { FILES_SCHEMA } from './files-proposal.mjs';

export const PROBE_DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    files: FILES_SCHEMA,
    rationale: { type: 'string' },
    coverageAdded: { type: 'string' },
  },
  required: ['files'],
  additionalProperties: false,
};
