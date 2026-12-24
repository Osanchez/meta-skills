# Skill Quality Standard

This file is the reference the upgrade assistant reads, and the standard the hub's Structure gate scores against.

## Quality levels

| Level | Meaning | LM-judge gate |
|---|---|---|
| `draft` | Proposal or newly generated, scaffold only | Advisory |
| `standard` | Complete, passes Structure gate ≥ 85/100 | Advisory |
| `verified` | Explicitly promoted; held to 85% blocking gate | **Blocking** |

## Structure gate rubric (11 checks, weights normalized to 100 points)

The score is `round(earned_weight / total_weight * 100)`, not a raw sum — this lets new checks get
added later without hand-rebalancing every existing weight.

| Check | Weight | How to pass |
|---|---|---|
| `description` ≥ 100 chars | 10 | Write a full 2–3 sentence description |
| `metadata.skillport.category` set (not `general`) | 10 | Pick from: `orchestration`, `engineering`, `integration`, `testing`, `review` |
| `metadata.skillport.tags` has ≥ 2 entries | 10 | Add relevant tags for the skill's domain |
| Positive trigger language in description | 10 | Include "Use when…" or "Also triggers on…" |
| Negative trigger language (do not use) | 10 | Include "Do NOT use for…" exclusions |
| Procedural content (bash, steps, or procedure section) | 15 | Add `## Procedure` with numbered steps or bash blocks |
| Constraint language (NEVER/ALWAYS/## Constraints) | 15 | Add `## Constraints` with NEVER/ALWAYS rules |
| Output description (## Output/returns/produces) | 10 | Add `## Output contract` |
| No absolute paths | 5 | Already enforced by Schema gate; maintain this |
| `lastReviewed` metadata present | 5 | Add `lastReviewed: "YYYY-MM-DD"` |
| Template/format content extracted to `assets/` | 10 | A heading like "... Template" or "... Format" followed by a large (≥10-line) fenced block, with no non-empty `assets/` directory, fails this. See `creating-skills.md` "When to use each directory" — pull the skeleton into `assets/<name>.md` and link to it. |

**Total weight: 110, normalized to 100.** Minimum passing score: **85**.

## Recommended frontmatter template

```yaml
---
name: skill-name
description: |
  What this skill does and when an agent should use it.
  Also triggers on: [list of specific phrases/patterns].
  Do NOT use for: [exclusions and hand-offs to other skills].
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - my-app    # repos.yaml keys it works in, `library`, or `all` — required by skills:validate
    category: engineering
    tags:
      - tag1
      - tag2
    alwaysApply: false
    qualityLevel: standard
    createdBy: manual
    lastReviewed: "2026-06-26"
---
```

In a library that sorts skills by domain (`<domain>/skills/<name>/`), write `description` as one double-quoted
line instead of a `|` block, and `repos` as `all`.

## What the skill needs

Declare what the procedure uses, with the keys that apply:

```yaml
metadata:
  requires-env: "SERVICE_API_KEY; OTHER_API_KEY (optional)"
  requires-services: "Service (paid); Other Service (paid, optional)"
  requires-mcp: "server-name"
  requires-tools: "ffmpeg; blender (optional)"
```

Names only, never values. Each key goes directly under `metadata:`, indented two spaces, as one double-quoted
line, with items separated by `;`. Leave out a key with nothing to declare.

## Recommended body section order

1. `## Purpose`
2. `## Use this skill when`
3. `## Do not use this skill when`
4. `## Inputs`
5. `## Procedure`
6. `## Constraints`
7. `## Output contract`
8. `## References`

## `references/` / `assets/` / `scripts/` — mandatory, not optional, when content matches

See `creating-skills.md` "When to use each directory" for the full rule. Summary for upgrade
purposes: when upgrading a skill that fails the "template/format content extracted to assets/"
check, don't just add a `## References` heading pointing at nothing — actually move the fenced
skeleton into `assets/<descriptive-name>.md` (or `.sql`/`.xml`/etc. if that's the native format),
replace the inline block in `SKILL.md` with a one- or two-line pointer, and add/extend the
skill's `## References` section to list what moved. The same applies to heavy supplemental
material that belongs in `references/` instead — the check doesn't currently detect that case
mechanically, but treat it as part of the same pass when upgrading a skill by hand.
