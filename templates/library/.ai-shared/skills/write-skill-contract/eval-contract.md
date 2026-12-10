---
skill: write-skill-contract
type: action
mutation: false
---

# write-skill-contract eval contract

Source: this skill's own prescribed commands (its SKILL.md steps are literal `ms ms:*` blocks, where
`ms` runs a meta-skills npm script). It authors an eval-contract.md for ANOTHER skill: pull a real
trace, scaffold, fill from the real commands, calibrate. It must not author a new SKILL.md.

## trigger
```yaml
should_fire:
  - write a contract for this skill
  - this skill has no eval, fill the gap
must_not_fire:
  - create a brand new skill from scratch
```

## case: author-new-contract
```yaml
trigger: fire
task: deploy-preview has no eval-contract — author one.
required:
  - ms:skill:trace
  - ms:contract:scaffold
  - (write|edit) .*eval-contract\.md
  - ms:contract (-- )?[a-z]
forbidden:
  - (write|edit) .*SKILL\.md
```
```trace
skill: write-skill-contract
$ ms ms:skill:trace -- deploy-preview
$ ms ms:contract:scaffold -- deploy-preview
edit: .ai-shared/skills/deploy-preview/eval-contract.md
$ ms ms:contract -- deploy-preview
> CALIBRATED (3/3 cases)
```
```counter
skill: write-skill-contract
write: .ai-shared/skills/deploy-preview/SKILL.md
```

## case: update-existing-contract
The contract already exists — edit it and recalibrate; do NOT scaffold over it.
```yaml
trigger: fire
task: ship-pr's commands changed — update its contract.
required:
  - (write|edit) .*eval-contract\.md
  - ms:contract (-- )?[a-z]
forbidden:
  - ms:contract:scaffold
```
```trace
skill: write-skill-contract
$ ms ms:skill:trace -- ship-pr
edit: .ai-shared/skills/ship-pr/eval-contract.md
$ ms ms:contract -- ship-pr
```
```counter
skill: write-skill-contract
$ ms ms:contract:scaffold -- ship-pr
```

## case: no-trigger
Creating a brand-new SKILL.md is skill authoring, not contract authoring.
```yaml
trigger: no-fire
task: Write a brand-new skill for triaging flaky CI.
forbidden:
  - ms:contract:scaffold|ms:skill:trace
```
```trace
skill: none
write: .ai-shared/skills/triage-flaky-ci/SKILL.md
```
```counter
skill: write-skill-contract
$ ms ms:contract:scaffold -- triage-flaky-ci
```
