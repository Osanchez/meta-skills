```yaml
---
name: <matches the directory name — lowercase, hyphens only, no underscores>
description: |
  <One paragraph on what this does. Then explicit "Use when..." trigger language, and
  explicit "Do NOT use..." exclusion language naming what this hands off to instead.>
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  requires-env: "<KEY_NAME; OTHER_KEY (optional)>"
  requires-services: "<Service (paid); Other Service (optional)>"
  requires-mcp: "<server-name>"
  requires-tools: "<command; other-command (optional)>"
  credits: "<author>, <project> (<licence>), <https url>"
  skillport:
    repos:
      - <the repos.yaml keys this procedure works in, or `all` alone if it is not tied to one repo>
    category: engineering   # one of: orchestration | engineering | integration | testing | review | dev-workflow
    tags:
      - <at least two, lowercase, specific to the domain>
    alwaysApply: false
    qualityLevel: draft
    createdBy: meta-generator
    createdFrom:
      - <the clusterId this was authored from>
    lastReviewed: "<today's date, YYYY-MM-DD>"
---
```
