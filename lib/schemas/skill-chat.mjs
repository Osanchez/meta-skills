/** JSON Schemas for the skill-chat turn ({reply, files?}) and the intake turn ({reply, proposal?}). */
import { FILES_SCHEMA } from './files-proposal.mjs';

export const SKILL_CHAT_SCHEMA = {
  type: 'object',
  properties: { reply: { type: 'string' }, files: FILES_SCHEMA },
  required: ['reply'],
  additionalProperties: false,
};

export const INTAKE_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    proposal: {
      type: 'object',
      properties: {
        skillName: { type: 'string' },
        purpose: { type: 'string' },
        failureMode: { type: 'string' },
        testing: { type: 'string' },
      },
      required: ['skillName', 'purpose'],
      additionalProperties: false,
    },
  },
  required: ['reply'],
  additionalProperties: false,
};
