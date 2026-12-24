# Session source schemas

One spec per IDE/agent whose sessions the meta-skills pipeline can **ingest** (turn into pipeline
sessions) or **export** (grab the raw files and pack them). When we add a source or want to move
sessions between tools, this folder is the single place that answers: *where do the files live, what
is their schema, and which files make up one session?*

## Files

| File | What it is |
|---|---|
| `sources.json` | Machine-readable index — per source: storage globs, the sibling files that make up one session (with roles), line format, hook-config location, and the adapter/importer that folds it. Point an export tool at this. |
| `claude.md` | Claude Code: transcript scan, with live hooks as an optional extra. |
| `codex.md` | Codex: transcript scan. |
| `kiro.md` | Kiro CLI: on-disk import via `lib/kiro/import.mjs`. |
| `cursor.md` | Cursor: pending; documents what we know and what's still needed. |

## How ingest works (the shared contract)

`lib/capture/registry.mjs` lists one adapter per agent and describes the interface. An adapter only
translates its agent's files into plain events: user turns, agent prose, tool steps and subagent
launches. `lib/capture/record.mjs` then does the rest the same way for every agent: order, redact,
cut to length, verify, and the whole-record credential check. Only sessions that started in a
registered project folder with recording switched on are stored.

Tool names are mapped to their Claude equivalents (a shell command → `Bash`, MCP calls →
`mcp__<server>__<tool>`) so classification treats every source alike. The stored record carries
`source: "<id>"` for provenance.

Two paths differ, and both use the Claude hook payload with `appendStepToSession` and
`finalizeSession` (`lib/session.mjs`): the optional Claude hooks, and the Kiro importer, which its
adapter calls through `scan` with the same folder filter.

## How export would work

`sources.json` is built to drive it: for a session id, read its source's `perSessionFiles`, resolve
each glob under `transcriptDir`, and pack the ones marked `required` (plus optional siblings if a
full-fidelity export is wanted). The `lineFormat` / `eventKinds` / `lineKeys` fields tell the packer
what it's carrying. **Never export raw** — run transcripts through `redactText` /
`verifyNoCredentials` first, exactly as ingest does; the raw files on disk are unredacted.

## Adding a source

1. Get a real session to learn the format from. Never commit it: tests use invented fixtures.
2. Write `<id>.md` here and add an entry to `sources.json`.
3. Write `lib/capture/adapters/<id>.mjs`, exporting `adapter`, with a test against the fixture.
4. Add its line to `lib/capture/registry.mjs`.
