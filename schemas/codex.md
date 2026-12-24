# Codex: session schema

**Status:** captured (read from disk by the scanner; no hooks)
**Adapter:** `lib/capture/adapters/codex.mjs`
**Checked against:** CLI versions 0.179.0 and 0.180.0. Older formats are detected, not guessed.

## Where the files are

```
~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread-id>.jsonl   # transcript (required)
```

Subagents have a file each, in the same folders. Share only `sessions` with a container: the folder
above it holds credentials.

## Transcript format

Line-delimited JSON. Every row is `{ timestamp, ordinal, type, payload }`.

### Row 1: `session_meta`

```
payload.id                              this session's thread id, also in the file name
payload.cwd, .timestamp, .cli_version   where and when it started, and the version
payload.thread_source                   "user" | "subagent"
payload.parent_thread_id                the parent, for a subagent
payload.session_id                      the ROOT session, not this one
payload.subagent_history_start_ordinal  rows below this are copied from the parent
```

A subagent's file holds a second `session_meta`, its parent's. Only row 1 counts.

### `event_msg` with `payload.type: "item_completed"`: what really happened

An invented example:

```json
{"timestamp":"2026-01-01T00:00:00Z","ordinal":7,"type":"event_msg","payload":{"type":"item_completed","thread_id":"T","turn_id":"U","started_at_ms":1,"completed_at_ms":2,"item":{"type":"CommandExecution","id":"i1","command":["/bin/zsh","-lc","npm test"],"cwd":"file:///work/demo","exit_code":0,"aggregated_output":"ok"}}}
```

`response_item` rows hold the model's own calls. They are not used for steps: most are one tool named
`exec` whose input is a script that can run several commands, and a subagent's file repeats its
parent's. Items are already split and are never copied. An item whose `thread_id` is not the file's
is skipped anyway.

## Mapping to the pipeline

| Codex | Hub |
|---|---|
| `payload.id` of row 1 | `sessionId`, as `codex-<id>` |
| `UserMessage`, text content | a turn. Images are ignored, and a message with only images is no turn. A leading `<send_user_message_question_reply>` is removed and marks the turn as a follow-up. |
| `turn_id` | joins a step to a turn: the latest message with that `turn_id` sent before the step started, else the first, else none |
| `AgentMessage` | what the agent said |
| `CommandExecution` | `Bash`. The command is the third part of `[shell, "-lc", text]`; any other shape is joined with spaces. |
| its `cwd` | the step's directory, a `file://` URI or a plain path |
| its `aggregated_output`, `exit_code` | `stdout`, `exit_code`. A code other than 0 also gives `stderr: "exit code N"`. |
| `FileChange`, `type: add` | `Write { file_path, content }` |
| `FileChange`, `type: update` | `Edit { file_path, old_string, new_string }`, both sides taken from `unified_diff`; `file_path` is `move_path` when there is one |
| `FileChange`, any other type | `Edit` with both strings empty |
| `McpToolCall` | `mcp__<server>__<tool>`. Text goes to `stdout`, or to `stderr` when the call failed. |
| `SubAgentActivity`, `kind: started` | links the subagent `codex-<agent_thread_id>`; other kinds are ignored |
| `started_at_ms`, `ordinal` | the order of steps, because items are written when they finish |

A `FileChange` gives one step per file; the second and later get the id `<id>_2`, `<id>_3`.

## What is not recorded

- Counted in `capture.unmapped`: `ImageView`, `Extension` (web search, image generation), `Reasoning`,
  `ContextCompaction`, `CollabAgentToolCall` and any type this file does not list.
- Absent from the transcript: a command still running when the session ended, a separate `stderr`, and
  the task a subagent was given (partly encrypted), so a subagent has no `prompt`.
- A file edited by a shell command appears as that command only.
- There is no skill tool. Using a skill appears as a command that reads its `SKILL.md`.

## Unsupported formats

A session with tool calls of its own and no `item_completed` row is an older format. The event stream
ends with an error whose code is `unsupported-format`, and nothing is recorded.

## Export

Pack the `rollout-*.jsonl`, and those of its subagents. Redact first: the file on disk is unredacted.
