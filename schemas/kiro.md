# Kiro CLI — session schema

**Status:** captured (on-disk import, no hooks needed)
**Adapter:** `lib/kiro/adapter.mjs` · **Importer:** `lib/kiro/import.mjs`

## Where the files are

```
~/.kiro/sessions/cli/<session-uuid>.jsonl      # transcript (required)
~/.kiro/sessions/cli/<session-uuid>.json       # session state (optional)
~/.kiro/sessions/cli/<session-uuid>.history    # raw input history (optional)
~/.kiro/sessions/cli/<session-uuid>.lock       # present only while the session is ACTIVE
```

The hub's scan imports a session when its `.jsonl` is not empty and its folder is
[registered and set to record](../docs/setup.md#recording-sessions). The folder comes from the first MCP call that
carries a `workspaceUri`; a session without one is left out. The `.lock` file is not checked: a transcript that
has grown is imported again over the old record. Kiro CLI is descended from the Amazon Q Developer CLI; hooks and layout reflect that.

## Transcript format

Line-delimited JSON, one event per line:

```json
{ "version": "v1", "kind": "<Prompt|AssistantMessage|ToolResults>", "data": { ... } }
```

### `Prompt` — the user's message

The first prompt is redacted and stored with the session.

```
data.content[]      -> { kind: "Text", data: "<prompt text>" }
data.meta.timestamp -> epoch
```

### `AssistantMessage` — the model turn

```
data.content[] -> { kind: "thinking" | "text" | "toolUse", data: {...} }
```

### `ToolResults` — executed tools (the event we fold)

```
data.results{}                        keyed by "tooluse_<id>"
  .tool.tool_use_purpose              short label
  .tool.kind.BuiltIn.<ToolName>       ExecuteCmd | FileWrite | FileRead | Grep | Mcp | Task | Code | ...
      ExecuteCmd -> { command, working_dir }
      FileWrite  -> { command, path, content }
      FileRead   -> { operations: [ { path, mode, limit, offset } ] }
      Mcp        -> { serverName, toolName, params }
  .result.Success.items[].Json        { stdout, stderr, exit_status }
  .result.Error                       error string/object
```

## Hooks (not used by the hub)

Kiro supports Claude-style hooks, configured in the agent config under a `hooks` block. Events:
`agentSpawn`, `userPromptSubmit`, `preToolUse`, `postToolUse`, `stop`. Each entry is
`{ matcher, command, timeout_ms }`. View configured hooks in-session with `/hooks`. The live
capture parity would be `postToolUse` → step, `stop` → seal, `userPromptSubmit` → prompt.

## Mapping to the pipeline (see `adapter.mjs`)

| Pipeline field | Kiro source |
|---|---|
| `tool_name` | `BuiltIn.<name>` → Claude equivalent: `ExecuteCmd`→`Bash`, `FileWrite`→`Write`, `FileRead`→`Read`, `Grep`→`Grep`, `Task`→`Task`, `Mcp`→`mcp__<server>__<tool>` |
| `tool_input` | `command` / `file_path`+`content` / `file_path` / `params` — named to match `redact.mjs` field lists |
| `tool_response` | `{ stdout, stderr }` from `result.Success.items[].Json`, or `stderr` from `result.Error` |
| `cwd` | `ExecuteCmd.working_dir`, falling back to the workspace root from an MCP `workspaceUri` |
| session `prompt` | `Prompt` event text (redacted before storage) |
| `source` | `"kiro"` |

## Export

Pack `<uuid>.jsonl` (required); add `.json` / `.history` for full fidelity. Redact first — the
on-disk transcript is unredacted.
