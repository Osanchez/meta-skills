#!/usr/bin/env node
/**
 * capture-step.mjs — Claude Code PostToolUse hook.
 *
 * Fire-and-forget contract: this script must NEVER throw uncaught, never block or alter the
 * tool call it's reacting to (PostToolUse can't undo the tool call anyway), and always exit 0.
 *
 * Records only sessions that started in a folder set to record in Settings, and never a run the hub
 * itself started. To stop the hooks altogether, uninstall them (`npm run ms:capture:uninstall`).
 */

async function main() {
  if (process.env.METASKILLS_HUB_RUN || process.env.METASKILLS_EVAL_RUN) return;
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw) return;

  const payload = JSON.parse(raw);
  if (payload.hook_event_name !== 'PostToolUse') return;

  const { hookMayRecord, appendStepToSession } = await import('../lib/session.mjs');
  if (await hookMayRecord(payload)) appendStepToSession(payload);
}

main().catch(() => {
  // Fire-and-forget: a capture failure must never surface to the user's session.
}).finally(() => process.exit(0));
