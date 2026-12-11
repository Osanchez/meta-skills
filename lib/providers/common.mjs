/**
 * common.mjs — what the three adapters share: per-job settings resolution, tool-call classification
 * and tool-result formatting. Pure; no I/O.
 */

import { resolveJob, EFFORT_LEVELS, DEFAULT_EFFORT } from './registry.mjs';
import { validateAgainstSchema } from './validate.mjs';

export const NOT_RUN_TEXT = 'Tool was not run.';

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Model and effort for one call. `opts.model` / `opts.effort` win; otherwise `resolveJob(job, config)`.
 * When the job resolves to another provider and no `opts.model` was given the caller picked the wrong
 * adapter: throws `mkErr(message)` (a typed bad-request). Returns {model, effort, resolved}.
 */
export function resolveSettings(providerId, { config = {}, job, model, effort } = {}, mkErr) {
  const resolved = resolveJob(job, config);
  const ownEffort = EFFORT_LEVELS.includes(effort) ? effort : null;
  const given = str(model);
  if (given) {
    return { model: given, effort: ownEffort ?? (resolved.provider === providerId ? resolved.effort : DEFAULT_EFFORT), resolved };
  }
  if (resolved.provider !== providerId) {
    throw mkErr(`The "${job}" job resolves to provider "${resolved.provider}", not "${providerId}". Route it through that provider's adapter, or pass opts.model.`);
  }
  return { model: resolved.model, effort: ownEffort ?? resolved.effort, resolved };
}

/** The tool's JSON schema, whichever field name the caller used. */
export const schemaOfTool = (t) => t?.inputSchema ?? t?.parameters ?? t?.input_schema;

/**
 * Raw calls [{id, name, input, invalid?}] -> uniform toolCalls with `runnable` and optional `invalid`.
 * Nothing is runnable unless the turn stopped for tool_use; each input is checked against its schema.
 */
export function classifyCalls(rawCalls, tools = [], stop) {
  const schemas = new Map((tools || []).map((t) => [t.name, schemaOfTool(t)]));
  return rawCalls.map((c) => {
    const call = { id: c.id, name: c.name, input: c.input ?? {} };
    if (stop !== 'tool_use') return { ...call, runnable: false, invalid: `not run: turn ended with stop reason ${stop}` };
    if (c.invalid) return { ...call, runnable: false, invalid: c.invalid };
    if (!schemas.has(c.name)) return { ...call, runnable: false, invalid: `unknown tool "${c.name}"` };
    const reason = validateAgainstSchema(call.input, schemas.get(c.name));
    return reason ? { ...call, runnable: false, invalid: reason } : { ...call, runnable: true };
  });
}

/** {content, isError} for a call: the supplied result, or the uniform "not run" error. */
export function resultFor(byId, call) {
  const r = byId.get(call.id);
  if (!r) return { content: NOT_RUN_TEXT, isError: true };
  return { content: typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? ''), isError: Boolean(r.isError) };
}
