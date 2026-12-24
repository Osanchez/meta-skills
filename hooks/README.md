# Capture hooks

Optional. The hub records Claude Code sessions by reading the transcripts Claude Code keeps, so the
hooks are never installed automatically. Install them to also keep sessions whose transcript is
deleted or never saved. When the hub has read a session itself, its record replaces the hooks' one.

Three scripts across four events, wired into `~/.claude/settings.json` (user-level) by
`install-hooks.mjs`. They run in every project, but record only sessions that started in a folder set
to record in Settings, and never the hub's own runs or work in a temporary directory:

| Hook | Script | Event | What it does |
|---|---|---|---|
| `PostToolUse` | `capture-step.mjs` | fires after a matched tool call (`Bash\|Edit\|Write\|MultiEdit\|NotebookEdit` by default) | redacts and appends the step to the session's live spool |
| `UserPromptSubmit` | `capture-prompt.mjs` | fires when the user submits a prompt | appends a timestamp-only `prompt-boundary` line on EVERY prompt, and redacts and stores the text of the FIRST one (the task statement that names the ticket/branch). The boundaries are load-bearing: `motifs.mjs` cuts procedure windows on the moments a human actually typed |
| `Stop` | `capture-seal.mjs` | fires once per agent **turn** (not once per session — verified empirically) | appends a turn-seal marker; does **not** finalize. A seal means the AGENT stopped, which includes turns machinery re-invoked it for (a background task, a scheduled wakeup, a notification), so `motifs.mjs` scores it as `agent-turn-end` BELOW a real user turn |
| `SessionEnd` | `capture-seal.mjs` | fires on `/clear`, resume, logout, or stdin EOF (documented; not guaranteed on SIGKILL) | appends a `session-end` line, and the hub's next sweep finalizes the session. No hook opens the session database |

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

Settings decides which folders record, for the hooks and the hub alike. Uninstalling the hooks
(`npm run ms:capture:uninstall`) stops only the hooks; the hub keeps reading transcripts.

```bash
npm run ms:capture:install     # write the hooks into ~/.claude/settings.json
npm run ms:capture:uninstall   # remove them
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

To verify hooks fired: run a normal session in a folder that records and check `state/sessions/` for a
live `.ndjson` spool. The next `ms:ingest` turns it into a finalized session, or removes it when the hub
could read the session's transcript.

## Fire-and-forget contract

Both scripts **must never** throw uncaught, print to stdout in the normal path, or exit non-zero
— a capture failure must never surface to, block, or alter the user's actual session. Redaction
failures are handled by dropping the affected step or session (see `lib/redact.mjs` and
`lib/session.mjs`), not by raising an error into the hook runtime.
