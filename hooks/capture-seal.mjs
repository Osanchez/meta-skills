#!/usr/bin/env node
/**
 * capture-seal.mjs — Claude Code Stop + SessionEnd hook (one script, dispatches on event name).
 *
 * `Stop` fires once per agent TURN, not once per session (confirmed empirically — see
 * docs/specs/autonomous-meta-skills.md and this build's hook-payload probe) — it only
 * turn-seals. `SessionEnd` is documented to fire on /clear, resume, logout, and
 * prompt_input_exit, but NOT guaranteed on SIGKILL — the idle sweep (lib/session.mjs
 * idleSweep, run by the ingest job) is the backstop for sessions that never get one.
 * Same fire-and-forget contract as capture-step.mjs: never throw, never block, always exit 0.
 */


async function main() {

  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw) return;

  const payload = JSON.parse(raw);
  const { turnSeal, finalizeSession } = await import('../lib/session.mjs');

  if (payload.hook_event_name === 'Stop') {
    turnSeal(payload);
  } else if (payload.hook_event_name === 'SessionEnd') {
    // Awaited deliberately: finalizeSession writes the record through session-store (which may
    // be a real network call to DynamoDB) and only then deletes the spool — awaiting is what
    // keeps those two steps ordered. Bounded by the hook's own configured timeout either way.
    await finalizeSession(payload.session_id, { trigger: 'SessionEnd', reason: payload.reason });
  }
}

main().catch(() => {
  // Fire-and-forget: a capture failure must never surface to the user's session.
}).finally(() => process.exit(0));
