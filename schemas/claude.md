# Claude Code — session schema

**Status:** captured (live hooks — the default source)
**Capture:** `hooks/capture-step.mjs`, `hooks/capture-prompt.mjs`, `hooks/capture-seal.mjs`
**Adapter:** none — the hooks already emit the canonical payload shape.

## Where the files are

Claude Code writes a transcript per session, one directory per working dir (the cwd is URL-encoded
into the directory name):

```
~/.claude/projects/<url-encoded-cwd>/<session-uuid>.jsonl   # transcript (required)
```

Hook configuration (how meta-skills captures live) lives in:

```
~/.claude/settings.json   ->  hooks.PostToolUse / hooks.UserPromptSubmit / hooks.Stop / hooks.SessionEnd
```

`npm run ms:capture:install` writes our capture hooks into that file; `ms:capture:uninstall`
removes them. See `hooks/README.md`.

## Transcript format

Line-delimited JSON. Top-level keys per line:

```
{ "sessionId", "type", "timestamp", "content", "operation" }
```

## How capture works (not from the transcript)

Meta-skills does **not** read the `.jsonl` above. It captures live from hooks:

- **`PostToolUse`** → `capture-step.mjs` receives `{ session_id, cwd, tool_name, tool_input,
  tool_response, ... }` on stdin, redacts it (`redactStep`), and appends it to the session spool.
- **`UserPromptSubmit`** → `capture-prompt.mjs` receives `{ session_id, cwd, prompt }`, redacts the
  prompt (`redactText`, dropped individually if a credential shape survives) and stores the FIRST
  prompt of the session — the task statement that names the ticket/branch.
- **`Stop` / `SessionEnd`** → `capture-seal.mjs` finalizes the spool into a stored session.

The prompt hook closes what used to be Claude's one gap versus Kiro: the ticket a task belongs to is
now visible even when no command echoes it. Note the raw prompt is the highest-entropy free text we
store, so it runs through the same redaction + fail-closed verify as every other captured field.

## Mapping to the pipeline

The hook payload already *is* the canonical shape:

```
{ session_id, cwd, tool_name, tool_input, tool_response }  ->  appendStepToSession  ->  finalizeSession
```

`source` defaults to `"claude"` (the record omits an explicit source for Claude sessions; the UI
treats a missing source as Claude).

## Export

Pack `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`. Redact before packing — the transcript on
disk is unredacted (it predates our redaction layer, which only runs at capture time).
