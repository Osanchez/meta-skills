#!/usr/bin/env node
/**
 * capture-step.mjs — Claude Code PostToolUse hook.
 *
 * Fire-and-forget contract: this script must NEVER throw uncaught, never block or alter the
 * tool call it's reacting to (PostToolUse can't undo the tool call anyway), and always exit 0.
 *
 * Capture is unconditional. There used to be a state/capture.enabled marker file gating this, but
 * installing the hook IS the opt-in — a second switch behind it only created a state where the
 * hooks were installed and silently recording nothing. To stop capturing, uninstall the hooks
 * (`npm run ms:capture:uninstall`).
 */

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw) return;

  const payload = JSON.parse(raw);
  if (payload.hook_event_name !== 'PostToolUse') return;

  const { appendStepToSession } = await import('../lib/session.mjs');
  appendStepToSession(payload);
}

main().catch(() => {
  // Fire-and-forget: a capture failure must never surface to the user's session.
}).finally(() => process.exit(0));
