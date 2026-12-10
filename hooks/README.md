# Capture hooks

Three scripts across four events, wired into `~/.claude/settings.json` (user-level, so capture
applies across every project) by `install-hooks.mjs`:

| Hook | Script | Event | What it does |
|---|---|---|---|
| `PostToolUse` | `capture-step.mjs` | fires after a matched tool call (`Bash\|Edit\|Write\|MultiEdit\|NotebookEdit` by default) | redacts and appends the step to the session's live spool |
| `UserPromptSubmit` | `capture-prompt.mjs` | fires when the user submits a prompt | appends a timestamp-only `prompt-boundary` line on EVERY prompt, and redacts and stores the text of the FIRST one (the task statement that names the ticket/branch). The boundaries are load-bearing: `motifs.mjs` cuts procedure windows on the moments a human actually typed |
| `Stop` | `capture-seal.mjs` | fires once per agent **turn** (not once per session — verified empirically) | appends a turn-seal marker; does **not** finalize. A seal means the AGENT stopped, which includes turns machinery re-invoked it for (a background task, a scheduled wakeup, a notification), so `motifs.mjs` scores it as `agent-turn-end` BELOW a real user turn |
| `SessionEnd` | `capture-seal.mjs` | fires on `/clear`, resume, logout, or stdin EOF (documented; not guaranteed on SIGKILL) | finalizes the session |

All three scripts read the full hook payload from stdin as JSON. Real, empirically-captured shape for
`PostToolUse`:

```json
{
  "session_id": "...", "transcript_path": "...", "cwd": "...", "prompt_id": "...",
  "permission_mode": "auto", "effort": { "level": "high" },
  "hook_event_name": "PostToolUse", "tool_name": "Bash",
  "tool_input": { "command": "..." },
  "tool_response": { "stdout": "...", "stderr": "...", "interrupted": false },
  "tool_use_id": "toolu_...", "duration_ms": 245
}
```

## Turning capture on and off

Capture is unconditional once the hooks are installed — installing them IS the opt-in. There is no
`state/capture.enabled` marker any more; a flag behind an installed hook only permitted one useless
state, "hooks installed, recording nothing". To stop recording, uninstall the hooks
(`npm run ms:capture:uninstall`).

```bash
npm run ms:capture:install     # start recording (writes the hooks into ~/.claude/settings.json)
npm run ms:capture:uninstall   # stop recording
npm run ms:status              # shows whether the hooks are installed
```

## Install / verify / remove

```bash
node cli.mjs capture:install    # idempotent — safe to re-run
node cli.mjs capture:uninstall  # removes ONLY our hook entries
```

`capture:install` writes into `~/.claude/settings.json`, matched by command path so re-running
it updates our entries in place rather than duplicating them, and never touches any other hook
you've configured yourself.

To verify hooks fired: after enabling capture and running a normal session, check
`state/sessions/` for a live `.ndjson` spool, and after the session ends
(or after `ms:ingest` runs the idle sweep), check `state/sessions/finalized/`.

## Fire-and-forget contract

Both scripts **must never** throw uncaught, print to stdout in the normal path, or exit non-zero
— a capture failure must never surface to, block, or alter the user's actual session. Redaction
failures are handled by dropping the affected step or session (see `lib/redact.mjs` and
`lib/session.mjs`), not by raising an error into the hook runtime.
