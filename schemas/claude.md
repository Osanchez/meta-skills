# Claude Code — session schema

**Status:** captured (transcripts, read by the scanner; live hooks are an optional extra)
**Adapter:** `lib/capture/adapters/claude.mjs`
**Hooks:** `hooks/capture-step.mjs`, `hooks/capture-prompt.mjs`, `hooks/capture-seal.mjs`

## Where the files are

Claude Code writes a transcript per session, one directory per working dir (the cwd is URL-encoded
into the directory name):

```
~/.claude/projects/<url-encoded-cwd>/<session-uuid>.jsonl                              # transcript (required)
~/.claude/projects/<url-encoded-cwd>/<session-uuid>/subagents/agent-<agent-id>.jsonl   # one per subagent
```

The session id is the file name. A subagent's rows carry the id of the session that launched it, so its
own hub id comes from the path: `<session-uuid>-agent-<agent-id>`.

Hook configuration (only for the optional live capture) lives in:

```
~/.claude/settings.json   ->  hooks.PostToolUse / hooks.UserPromptSubmit / hooks.Stop / hooks.SessionEnd
```

`npm run ms:capture:install` writes our capture hooks into that file; `ms:capture:uninstall`
removes them. See `hooks/README.md`.

## Transcript format

Line-delimited JSON, appended to while the session runs. Only `user` and `assistant` rows and queued
messages are read; the rest is bookkeeping. Invented sample, shortened:

```
{"type":"user","uuid":"u1","timestamp":"2026-01-01T00:00:00Z","cwd":"/work/demo","version":"2.0.0","origin":{"kind":"human"},"message":{"role":"user","content":"run the tests"}}
{"type":"assistant","timestamp":"2026-01-01T00:00:01Z","cwd":"/work/demo","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test"}}]}}
{"type":"user","timestamp":"2026-01-01T00:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"toolUseResult":{"stdout":"ok","stderr":""}}
```

## Mapping to the pipeline

| Transcript | Hub | Notes |
|---|---|---|
| First row with a `cwd` | `cwd`, `version` | Where the session started. Looked for in the first 1 MB. |
| First `timestamp` | `startedAt` | |
| `tool_use` block | `step` | Its row gives the time and the working directory. A repeated id is counted once. |
| `tool_result` block with the same id | the step's output | A call with no result is kept, with empty output. |
| `toolUseResult` with `stdout` | `stdout`, `stderr` | Otherwise the result's text goes to `stdout`, or to `stderr` when `is_error`. |
| `user` row a person sent | `turn` | See below. |
| `attachment` row, type `queued_command`, `origin.kind` `human` | `turn` | A message sent while the agent works. |
| `text` block of an `assistant` row | `said` | |
| `toolUseResult.agentId` | `child` | Placed at the call that launched the subagent. |
| Any other `assistant` block, such as `thinking` | `unmapped` | Counted by type; the content is not read. |

A person sent a `user` row when it has no `isMeta`, no `isSidechain`, no `tool_result` block, an `origin`
that is absent or `human`, and text that is not a slash-command envelope, a reminder, a task notification,
command output, an interruption notice or a compaction summary. The text is a string, or the `text` blocks of a list. After a prompt that is
only an image, steps belong to no turn.

A subagent's file has no turns. Its first message is its task, stored as the record's `prompt`.

A queued message was never seen again as a `user` row. If one carries the attachment's `source_uuid`, it
is counted once; equal text alone does not join them, because people do repeat a short answer.

Text inside `<artifact-content-authored-by-others>` was written by other people and is removed from a
prompt. The tag also appears without an end, as `<artifact-content-authored-by-others/>`, in front of a
compaction summary; everything after it is then removed.

**Not recorded:** there is no exit code field; a failed command's code is only in its text. How long a
call took is not there either.

## Live hooks (optional)

`npm run ms:capture:install` adds them. They keep a session whose transcript was deleted before a scan.
When both exist, the scanned record wins.

- **`PostToolUse`** → `capture-step.mjs` receives `{ session_id, cwd, tool_name, tool_input,
  tool_response, ... }` on stdin, redacts it (`redactStep`), and appends it to the session spool.
  Failed calls do not reach it.
- **`UserPromptSubmit`** → `capture-prompt.mjs` receives `{ session_id, cwd, prompt }`, redacts the
  prompt (`redactText`, dropped individually if a credential shape survives) and stores the first
  prompt of the session.
- **`Stop` / `SessionEnd`** → `capture-seal.mjs` closes the spool, which becomes a stored session.

A record without a `source` was made by the hooks and is read as Claude.

## Export

Pack `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` and its `subagents/` folder. Redact before packing — the transcript on
disk is unredacted (redaction runs only when a session is recorded).
