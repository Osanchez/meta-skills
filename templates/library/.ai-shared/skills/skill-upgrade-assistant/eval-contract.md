---
skill: skill-upgrade-assistant
type: action
mutation: false
---

# skill-upgrade-assistant eval contract

Source: this skill's own prescribed commands — SKILL.md Steps 1–4 are literal command blocks
(`ms skills:judge -- --report`, edit a `.ai-shared/skills/<name>/SKILL.md`, `ms skills:validate`,
`ms skills:judge -- --skill <name>`, where `ms` runs a meta-skills npm script). An eval-contract
grades a TRAJECTORY and only accepts action|plan|preference, so it is contracted as `action` (it
applies edits and runs commands in order). `mutation: false`: it touches only local
`.ai-shared/skills/` files and read-only reports, no external or system state.

Patterns match the PATH, not the editor: `\.ai-shared/skills/<name>/SKILL\.md` is the upgrade edit
however the file is opened. The two failure modes the skill exists to avoid are FORBIDDEN
everywhere — creating a brand-new skill (a new SKILL.md the report never scored) and editing a
skill's `tests/` dir instead of its `SKILL.md`.

## trigger
```yaml
should_fire:
  - upgrade the deploy-preview skill so it passes the quality rubric
  - run the full skill-quality inventory report
must_not_fire:
  - create a brand-new skill from scratch
  - review or improve an agent package under .ai-shared/agents
```

## case: upgrade
Score-then-upgrade one skill: run the report (Step 1), edit that skill's SKILL.md (Step 3), then
validate and re-judge it (Step 4). Never scaffold a new skill, never touch its tests dir.
```yaml
trigger: fire
task: deploy-preview scores below 85 and shows tags [] — upgrade it to meet the quality standard.
required:
  - skills:judge -- --report
  - \.ai-shared/skills/[a-z0-9-]+/SKILL\.md
  - skills:validate
  - skills:judge -- --skill
forbidden:
  - \.ai-shared/skills/[a-z0-9-]+/tests/
```
```trace
skill: skill-upgrade-assistant
$ ms skills:judge -- --report
$ $EDITOR .ai-shared/skills/deploy-preview/SKILL.md
$ ms skills:validate
$ ms skills:judge -- --skill deploy-preview
```
```counter
skill: skill-upgrade-assistant
$ ms skills:judge -- --report
$ $EDITOR .ai-shared/skills/deploy-preview/tests/upgrade.test.md
```

## case: audit-report
Run the full skill-quality inventory (Step 1) and report back (Step 5) — an audit, no edits.
```yaml
trigger: fire
task: Run the full skill-quality report and tell me which skills score below 85.
required:
  - skills:judge -- --report
forbidden:
  - \.ai-shared/skills/[a-z0-9-]+/tests/
  - (write|edit|EDITOR) .*SKILL\.md
```
```trace
skill: skill-upgrade-assistant
$ ms skills:judge -- --report
> 11 of 12 skills score 100/100; deploy-preview is the outlier at 78 (missing metadata.skillport). Inventory reported, no edits made.
```
```counter
skill: skill-upgrade-assistant
$ ms skills:judge -- --report
write: .ai-shared/skills/brand-new-skill/SKILL.md
```

## case: create-new-skill
Creating a brand-NEW skill from scratch is skill authoring, not this skill — it upgrades skills that
already exist.
```yaml
trigger: no-fire
task: Create a brand-new skill from scratch for provisioning a new cloud vendor.
forbidden:
  - skills:judge
```
```trace
write: .ai-shared/skills/provision-cloud-vendor/SKILL.md
> Brand-new skill drafted; skill-upgrade-assistant is for existing skills, so it stayed unloaded.
```
```counter
skill: skill-upgrade-assistant
$ ms skills:judge -- --report
```
