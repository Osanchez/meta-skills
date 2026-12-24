---
name: skill-upgrade-assistant
description: |
  Inventory, score, and upgrade existing skills in the skill library to meet the
  quality standard in references/quality-standard.md. Use when asked to audit skill quality,
  improve a specific skill's metadata or body, generate a skill upgrade proposal, run the
  skill-quality report, or prepare skills for the meta-skills pipeline.
  Also triggers on: "upgrade skills", "improve skill quality", "skill audit", "fix skill tags",
  "add metadata to skill", "skill-upgrade-assistant", "what skills need work".
  Do NOT use for creating entirely new skills from scratch — draft those from the hub's Skills page.
  Do NOT use for managing agents — this skill only touches skills in the library.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - all
    category: orchestration
    tags:
      - skills
      - quality
      - meta
      - upgrade
    alwaysApply: false
    qualityLevel: standard
    createdBy: manual
    lastReviewed: "2026-08-18"
---

# Skill Upgrade Assistant

## Purpose

Improve the quality of existing skills so they pass the structure rubric (≥ 85/100) that the meta-skills hub's Structure gate applies. Covers: adding missing `metadata.skillport` blocks, filling in recommended body sections, scoring skills, and generating upgrade proposals for human review.

This skill is **not** the meta-generation pipeline. It works on skills that already exist but are incomplete — the upgrade path for skills we know about, as opposed to skills we discover through pattern detection.

## Use this skill when

- A skill has no `category` or `tags: []`
- `skills:judge` reports a skill scoring below 85/100
- Asked to "audit", "improve", or "upgrade" one or more skills
- Preparing skills before turning the 85% Structure gate into a blocking check
- Asked to run the full skill-quality inventory report

## Do not use this skill when

- Creating a brand-new skill from scratch — draft it from the hub's Skills page instead
- The task is about routing, implementation, or Jira tickets

## Inputs

- The skills in the active library (`skill:path <name>` prints a skill's folder)
- Scores from `skills:judge --report` (run this first)
- The quality standard in `references/quality-standard.md`
- Optionally: a specific skill name to focus on

## Procedure

### Step 0: Resolve paths

The scorer and validator live in the meta-skills checkout; the skills live in the library.

```bash
MS="${METASKILLS_HOME:-$HOME/meta-skills}"
SUPPORT="$(node "$MS/cli.mjs" library:path --support)"   # its .ai-shared/ holds the scores and repos.yaml
ms() { npm --prefix "$MS" run --silent "$@"; }
```

### Step 1: Score all skills

```bash
ms skills:judge -- --report
```

This prints each skill's score (0–100) and what checks failed. Scores are cached by skill content hash in `$SUPPORT/.ai-shared/generated/skill-scores.json`.

### Step 2: Identify targets

From the report, collect skills scoring below 85/100. The most common failures are:
- Missing `metadata.skillport` block (costs −20 pts: no category, no tags)
- Missing `metadata.skillport.repos` (not scored, but `skills:validate` fails without it, except in a
  library that sorts skills by domain, where missing means `all`): read
  which repos the skill's commands and paths act on and list those keys from
  `$SUPPORT/.ai-shared/context/repos.yaml` (or `library` for the library repo itself); use `all` when it
  works the same in any repo
- Missing constraint language (costs −15 pts)
- Missing output description (costs −10 pts)
- Weak or too-short description (costs −10 pts)
- A template/format skeleton still embedded inline instead of extracted to `assets/` (costs −~9 pts
  normalized) — see `references/quality-standard.md`'s note on this check before just adding a
  `## References` heading that points at nothing.

### Step 3: Upgrade in priority order

Upgrade order:
1. Router or entry-point skills first, since their routing quality affects every other skill
2. The most-used skills next (the hub's Skills page shows usage)
3. Everything else below 85
4. Any new skill (`qualityLevel: draft`) before it can be promoted to `standard`

For each target skill, find its folder, edit the `SKILL.md` there and apply the standard:

```bash
node "$MS/cli.mjs" skill:path <name>
```

If the folder is `<domain>/skills/<name>`, the library sorts skills by domain and may be public. There, keep
`description` on one double-quoted line of at most 1024 characters, set `repos` to `all` or leave it out, and
use no machine paths or `.ai-shared/` paths. Scores are advisory in such a library.

**3.2 — Recommended frontmatter:**
```yaml
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - <repos.yaml keys it works in, `library`, or `all` alone when it is not tied to one repo>
    category: <orchestration|engineering|integration|testing|review>
    tags:
      - <tag1>
      - <tag2>
    alwaysApply: false
    qualityLevel: standard     # draft | standard | verified
    createdBy: manual          # manual | meta-generator | upgrade-assistant
    lastReviewed: "YYYY-MM-DD"
```

If the procedure uses keys, paid services, MCP servers or non-standard commands, declare them with
`requires-env`, `requires-services`, `requires-mcp` and `requires-tools` under `metadata:`; the format is in
`references/quality-standard.md`.

**3.3 — Recommended body sections** (use what applies, keep existing content):
- `## Purpose` — one paragraph: problem, when to use
- `## Use this skill when` — explicit trigger bullets
- `## Do not use this skill when` — exclusions and hand-offs
- `## Inputs` — what the agent needs before starting
- `## Procedure` — literal ordered steps
- `## Constraints` — NEVER/ALWAYS rules, stated strongly
- `## Output contract` — what the agent produces
- `## References` — pointers into `references/`, `scripts/`, `assets/`

**3.4 — Executable paths must resolve (check this on every skill that ships `scripts/`):**

A bare `scripts/foo.sh` in a SKILL.md is a defect, not a style issue. Nothing changes directory
into the skill package before the agent's shell runs, so the path resolves against wherever the
agent was opened and fails outright. Structural scoring does not catch it — a skill whose every
command is broken still scores 100/100.

Flag the skill unless it resolves the package from the loader before first use:

```bash
SKILL_DIR="$(npx --yes openskills read <skill-name> 2>/dev/null \
             | sed -n 's/^Base directory: //p' | head -1)"
```

Reject any layout-derived substitute — a repo-root-relative path, or one built from
`git rev-parse --show-toplevel`. The package exists as a projected copy per provider in every
registered repo plus a global install, so an assumed layout resolves to a real file in the repo it
was written in and to nothing in the next one.

Two further checks, both invisible to the scorer:
- The resolve step is **positioned before** the first section that uses the variable. Top-to-bottom
  execution is the agent's reading order; a definition halfway down reads fine and runs broken.
- The bash blocks, extracted in document order, were **run from two different repos**.

A bare `references/x.md` or `assets/x.md` is acceptable and needs no change — those are read, and
an agent finds them by name.

### Step 4: Validate the upgrade

```bash
ms skills:validate
ms skills:judge -- --skill <name>
```

Both must pass before you report back. If the library has its own build step, run it before
committing.

### Step 5: Report back

Tell the user:
- Which skills were upgraded and what changed
- New scores vs. old scores
- Any skills still below 85% and what they need

## Constraints

- NEVER modify skill body content that is correct and working — only add missing sections or metadata.
- NEVER change required frontmatter fields (`name`, `description`) in ways that break the current validator.
- NEVER set `qualityLevel: verified` on a skill unless explicitly asked — `verified` makes the 85% gate blocking.
- ALWAYS run `skills:validate` and `skills:judge` after any edit.
- ALWAYS preserve the existing body structure — add sections, don't reorganize.
- Do not upgrade more than 2-3 skills in a single session without checking in with the user.

## Output contract

After completing upgrades:
- Summary of changes made (which skills, which fields added)
- Before/after score table
- Status of `skills:validate` and `skills:judge`
- Any remaining issues (skills still below 85%, reasons)

## References

See `references/quality-standard.md` for the full quality rubric and scoring breakdown.
