# Cursor — session schema

**Status:** pending — no ingestible transcript store is present on this machine.
**Blocked on:** acquiring a real Cursor chat/session export to confirm the schema.

## What exists locally

Only configuration:

```
~/.cursor/mcp.json      # MCP server config — NOT session content
```

There is no `~/.config/Cursor`, no `state.vscdb`, and no chat/session directory on this machine, so
there is nothing to fold yet.

## Working hypothesis (unconfirmed — do not build against this blindly)

Cursor is a VS Code fork, so its chat history most likely lives in a SQLite **`state.vscdb`** under
the Cursor user-data directory, in the VS Code pattern:

```
<Cursor user data>/User/workspaceStorage/<workspace-hash>/state.vscdb   # per-workspace chat
<Cursor user data>/User/globalStorage/state.vscdb                       # global
```

Chat threads are typically stored as JSON blobs inside a key/value table (`ItemTable`) rather than
as line-delimited files — so unlike Claude and Kiro, the Cursor adapter will likely need to open a
SQLite DB and decode JSON values, not read `.jsonl`.

## To unblock

1. Obtain a real Cursor session — either the `state.vscdb` from a machine that has run Cursor, or a
   chat export. (The user has offered to help acquire these files.)
2. Drop a **redacted** example under a fixtures folder in the test tree and confirm the actual table/key and
   the per-message JSON shape.
3. Then write `lib/cursor/adapter.mjs` folding it into the canonical payload shape, and add a real
   entry to `sources.json`.

Until step 1, treat everything above as a hypothesis.
