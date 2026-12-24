#!/usr/bin/env node
/**
 * capture-seal.mjs — Claude Code Stop + SessionEnd hook (one script, dispatches on event name).
 *
 * `Stop` fires once per agent TURN, not once per session (confirmed empirically with a
 * hook-payload probe) — it only
 * turn-seals. `SessionEnd` is documented to fire on /clear, resume, logout, and
 * prompt_input_exit, but NOT guaranteed on SIGKILL. It only marks the spool: the hub's next sweep
 * (lib/session.mjs idleSweep, run by the ingest job) finalizes it, because a hook must never open
 * the session database. Neither event writes anything for a session without a spool, which is every
 * session outside a folder that records.
 * Same fire-and-forget contract as capture-step.mjs: never throw, never block, always exit 0.
 */

async function main() {
  if (process.env.METASKILLS_HUB_RUN || process.env.METASKILLS_EVAL_RUN) return;
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw) return;

  const payload = JSON.parse(raw);
  const { turnSeal, markSessionEnd } = await import('../lib/session.mjs');

  if (payload.hook_event_name === 'Stop') {
    turnSeal(payload);
  } else if (payload.hook_event_name === 'SessionEnd') {
    markSessionEnd(payload);
  }
}

main().catch(() => {
  // Fire-and-forget: a capture failure must never surface to the user's session.
}).finally(() => process.exit(0));
