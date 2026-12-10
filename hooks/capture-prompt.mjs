#!/usr/bin/env node
/**
 * capture-prompt.mjs — Claude Code UserPromptSubmit hook.
 *
 * Records the user's prompt into the session spool, redacted at capture. This closes the one gap in
 * Claude capture versus Kiro: the tool hooks (PostToolUse/Stop/SessionEnd) never see the prompt, so
 * the ticket/branch a task belongs to was invisible unless a command echoed it. The prompt names it
 * far more often. Only the first prompt of a session is kept (the task statement).
 *
 * Same fire-and-forget contract as the other capture hooks: never throw, never block or alter the
 * turn, always exit 0.
 */

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw) return;

  const payload = JSON.parse(raw);
  if (payload.hook_event_name !== 'UserPromptSubmit') return;

  const { recordPromptForSession } = await import('../lib/session.mjs');
  recordPromptForSession(payload);
}

main().catch(() => {
  // Fire-and-forget: a capture failure must never surface to the user's session.
}).finally(() => process.exit(0));
