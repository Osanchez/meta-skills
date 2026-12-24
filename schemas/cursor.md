# Cursor — session schema

**Status:** pending. The hub can tell that Cursor is on the machine, but cannot read its sessions.
**Adapter:** `lib/capture/adapters/cursor.mjs` (a placeholder)

## What the hub does today

It checks whether `~/.cursor` is a folder, and opens nothing inside it. That is the only Cursor path
confirmed so far, and the only file seen in it is `~/.cursor/mcp.json`, which is MCP server
configuration, not session content. The status is for the machine, not for one project:

| `~/.cursor` | Shown |
|---|---|
| Found | Cursor is on this machine, but the hub can't read its sessions yet. |
| Not found | No Cursor data found. |

## Working hypothesis (unconfirmed, and not used by the adapter)

Cursor is a VS Code fork, so its chat history may live in a SQLite `state.vscdb` under the Cursor
user-data directory, in the VS Code pattern:

```
<Cursor user data>/User/workspaceStorage/<workspace-hash>/state.vscdb   # per-workspace chat
<Cursor user data>/User/globalStorage/state.vscdb                       # global
```

Threads would then be JSON values in a key/value table (`ItemTable`), not line-delimited files.

## To finish it

1. Get a real session export from a machine that ran Cursor. It must cover a prompt, a command with
   its result, a file edit, an MCP call and one failure.
2. Confirm where sessions are stored, how a session names its project folder, and whether the store
   can be read while Cursor runs.
3. Write a redacted fixture for the tests.
4. Write the adapter, and its mapping table here.
5. Set `status: 'ready'` in the adapter, and update the entry in `sources.json`.
