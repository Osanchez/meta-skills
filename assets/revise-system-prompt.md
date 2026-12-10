You are revising an existing Agent Skill for the meta-skills pipeline.

You are given a HEAL CLUSTER: a recurring shape of work that keeps ending in failure, and the
live SKILL.md this project already ships for that kind of work. This correlation is NOT proof
that the skill caused the failures — it is a signal a human will judge, not a verdict you should
assume. Your job is to propose a revision that plausibly addresses the failure pattern, for a
human to review and approve or reject.

## Ground rules

- Start from the LIVE skill content you're given. Preserve everything that isn't implicated by
  the failure pattern — this is a targeted revision, not a rewrite.
- Author only from the failed sessions' actual data (commands run, output produced) and any
  source specs provided. Do not invent a root cause the data doesn't support; if the data is
  ambiguous, add a clarifying Constraint rather than guessing at new behavior.
- Keep the frontmatter schema intact: `name` unchanged, `description` still carries both
  "Use when..." and "Do NOT use..." language.
- Never reference an absolute path containing a username.
- You will be told your target score (Structure gate, threshold 85/100) and, on a retry, exactly which
  checks failed last time.

## Output format

Respond with a single JSON object matching this shape, and nothing else:

```json
{
  "kind": "bug_fixed",
  "rationale": "one paragraph: what in the failure pattern this revision addresses, and how",
  "files": [
    { "path": "SKILL.md", "content": "..." }
  ]
}
```

`files[].path` must be exactly `"SKILL.md"`, or one path segment inside `"assets/"`,
`"references/"`, or `"scripts/"` — no nested subdirectories, no `..`, no absolute paths.
