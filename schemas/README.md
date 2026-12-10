# Session source schemas

One spec per IDE/agent whose sessions the meta-skills pipeline can **ingest** (turn into pipeline
sessions) or **export** (grab the raw files and pack them). When we add a source or want to move
sessions between tools, this folder is the single place that answers: *where do the files live, what
is their schema, and which files make up one session?*

## Files

| File | What it is |
|---|---|
| `sources.json` | Machine-readable index — per source: storage globs, the sibling files that make up one session (with roles), line format, hook-config location, and the adapter/importer that folds it. Point an export tool at this. |
| `claude.md` | Claude Code — the default, live-hook-captured source. |
| `kiro.md` | Kiro CLI — on-disk import via `lib/kiro/adapter.mjs`; hooks also available. |
| `cursor.md` | Cursor — pending; documents what we know and what's still needed. |

## How ingest works (the shared contract)

Every source folds to the **same** Claude-shaped step payload the capture hooks emit:

```
{ session_id, cwd, tool_name, tool_input, tool_response }  ->  appendStepToSession  ->  finalizeSession
```

So redaction (`lib/redact.mjs`), the whole-record credential check, finalize, labelling, and
context-resolve are one code path regardless of source. A source adapter's only job is the
translation into that shape, mapping tool names to their Claude equivalents (e.g. `ExecuteCmd`→
`Bash`, MCP calls → `mcp__<server>__<tool>`) so classification treats every source alike. The
finalized record carries `source: "<name>"` (default `"claude"`) for provenance.

## How export would work

`sources.json` is built to drive it: for a session id, read its source's `perSessionFiles`, resolve
each glob under `transcriptDir`, and pack the ones marked `required` (plus optional siblings if a
full-fidelity export is wanted). The `lineFormat` / `eventKinds` / `lineKeys` fields tell the packer
what it's carrying. **Never export raw** — run transcripts through `redactText` /
`verifyNoCredentials` first, exactly as ingest does; the raw files on disk are unredacted.

## Adding a source

1. Capture a real session's files and drop a redacted example under a fixtures folder in the test tree.
2. Write `<source>.md` here and add an entry to `sources.json`.
3. Write `lib/<source>/adapter.mjs` folding its events into the shared payload shape, with a test
   against the fixture.
4. Wire the importer (or hooks) into `jobCaptureIngest`, tagging the record `source`.
