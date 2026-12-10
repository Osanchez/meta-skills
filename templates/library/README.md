# Skill library

The skill library the Meta-Skills Command Center works on.

| Path | What goes there |
|---|---|
| `.ai-shared/skills/<name>/SKILL.md` | One folder per skill. Approved drafts are committed here. Starts with four skills for running the hub itself. |
| `.ai-shared/probes/` | Regression probes: control tasks that belong to no skill. |
| `.ai-shared/context/` | `repos.yaml` (repo registry), `sensitive-paths.yaml`, `forbidden-strings.yaml`. |
| `.ai-shared/guides/creating-skills.md` | The authoring guide. The authoring prompt reads it. |
| `.ai-shared/mods/`, `workflows/`, `mcp/` | Claude Code mods, Kiro workflows, MCP servers. |
| `.ai-shared/metaskills/skill-classification.json` | Each skill's evaluation type. |
| `.ai-shared/personal/` | Per-person settings (gitignored). |
