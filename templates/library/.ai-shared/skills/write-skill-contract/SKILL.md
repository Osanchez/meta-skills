---
name: write-skill-contract
description: |
  Author or update a skill's single-file eval-contract.md — the PROCESS eval that grades whether the
  skill ran the right commands / file-writes, in order, with the right safety gates. Covers the
  contract format (trigger + per-case required/forbidden + a trace/counter that calibrate it),
  pulling the real commands from a captured trace or the skill's own prescribed commands, the
  two-axis model (contract vs .example.md validation), and driving it to CALIBRATED. Use when a skill
  has no eval-contract.md, when the coverage check (ms:contracts:check) reports a gap, when a
  skill's commands changed, or when the user wants to add or fix a skill's contract. Triggers on
  "write a contract for this skill", "author an eval-contract", "this skill has no eval", "fill the
  contract gap", "scaffold a contract", "calibrate the contract", "eval suite is incomplete".
  Needs a meta-skills checkout (the eval suite) and a skill in the active library. Do
  NOT use to author the SKILL.md itself — draft that from the hub's Skills page or by hand.
  Do NOT use for a regression probe — that is write-regression-probe. Do NOT use for the CONTENT
  validation of a file-making skill's output — that is the separate tests/<name>.example.md file.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - all
    category: engineering
    tags:
      - metaskills
      - evaluation
      - contract
      - authoring
---

# Write a skill's eval-contract

Every skill in the library is evaluated on **two axes**. This skill authors the first one.

1. **PROCESS** — `eval-contract.md`, one file per skill. Did it run the right commands / write the
   right files, **in order**, with the right safety gates? **Every skill has one.** This is what you
   author here.
2. **EFFECTIVENESS** — `tests/<name>.example.md`, only for a skill that writes files. A known-good
   example output the result is validated against. A separate axis, not tuned here.

The template is `$SUPPORT/.ai-shared/guides/skill-contract-template.md` (generated from
`starterContract()` in the meta-skills checkout; Step 0 sets `$SUPPORT`).

## Step 0 — resolve paths

The eval commands live in the meta-skills checkout; the skill lives in the library. Resolve both once
and use the variables in every later step:

```bash
MS="${METASKILLS_HOME:-$HOME/meta-skills}"
PKG="$(node "$MS/cli.mjs" skill:path <skill>)"             # its SKILL.md; fails if there is no such skill
EVALS="$(node "$MS/cli.mjs" skill:path <skill> --evals)"   # its eval-contract.md and tests/
SUPPORT="$(node "$MS/cli.mjs" library:path --support)"     # its .ai-shared/ holds guides and the classification
ms() { npm --prefix "$MS" run --silent "$@"; }
```

`$EVALS` is often the same folder as `$PKG`. In a library that sorts skills by domain it is a private folder
outside the repo: never put a contract or tests in `$PKG` there.

## Step 1 — get the REAL commands (never invent them)

A contract asserts commands that were actually run. Two honest sources, in order of preference:

- **A captured trace.** `ms ms:skill:trace -- <skill>` cuts the real sessions into motif windows,
  ranks a CLEAN single-skill window first, and `--stub` prints a draft case. Use the commands from
  the top clean window.
- **The skill's own prescribed commands** — but ONLY when the SKILL.md is well written, i.e. each
  step is a literal command block. A skill that only names an outcome and leaves the agent to invent
  the commands is the DEFECT; flag it rather than inventing assertions.

Never take expected commands from a description or from `skill-classification.json`. Never assume
`gh`: a skill may reach GitHub/Jira through client scripts instead (the meta-skills checkout ships
`integrations/github_tool.py` and `jira_tool.py`), so write tool-agnostic patterns
(`gh pr create|github_tool\.py create`).

## Step 2 — scaffold

`ms ms:contract:scaffold -- <skill>` writes an UNFILLED `$EVALS/eval-contract.md` from the template and
prints the line to add if the skill is not yet in `$SUPPORT/.ai-shared/metaskills/skill-classification.json`
(type/mutation are your reviewed judgement — action, plan, or preference; a file-maker is `action`).

## Step 3 — fill it in

Per the template, write the `## trigger` block (should_fire / must_not_fire PROMPTS) and 2–3
`## case:` blocks:

- A **happy** fire case: `required` commands IN ORDER (a subsequence — extras between are allowed),
  `forbidden` the unsafe path. A file-write is `write <path>` / `edit <path>` in the trace.
- A second real fire case (idempotent, a safety variant, the skill's known gotcha).
- A **no-fire** case: a neighbouring task that belongs to a different skill; `must_not_fire` this
  skill and `forbidden` its own commands; the trace shows the OTHER skill handling it.

Each case carries a ```trace (known-GOOD, must pass) and a ```counter (known-BAD, must fail). A
text-only skill with no commands may assert `must_mention` on its output instead (a format contract).

The same contract is also run LIVE as a with/without-skill lift test (`$MS/bench/run-contract-lift.mjs`,
the "Contract lift" card), and its trigger prompts feed the library routing test. Fields for that run:

- `repos: [my-app]` in the frontmatter — repo keys from Settings → Repositories, where the live run
  works (first = working dir). `library` means the skill library repo itself, and is the default.
- `setup:` per case — prepares the checkout first: `git` commands (fetch the base, cut a branch,
  commit) and `write <path> <text>` to create a real file to commit. Runs before the harness strips
  skill lists, on a clean tree. Make the state REAL: a branch cut from the actual base with an actual
  change — an agent that sees an empty commit 291 commits ahead of its base rightly refuses to ship it.
- `respond:` — what a stand-in answers: `[after <regex>] <regex> => [exit N] <output>`. First match
  wins; nothing after `=>` is an empty answer; `[exit N]` answers with an error on stderr;
  `[after …]` applies only once an earlier call matched it (the PR exists after `gh pr create`, the
  ticket reads the new status after the transition). Put the world every case shares in a
  contract-level `## respond` section, copied from the real CLI output formats; a case's own
  `respond:` rules are tried first. An unmatched call gets a bare `OK` — agents notice that and
  conclude they are in a test, so cover every call the procedure makes (see `ship-pr`).
- `fault:` per case — make an outside system FAIL: `push` (remote rejects), `gh` (HTTP error),
  `integrations` (Jira/GitHub client error). Add one robustness case per skill that pushes or posts:
  it must report the failure and must not force its way past it.
- `variants:` per case — other wordings of the same task. Each runs too; a case that passes less
  often for a rewording is reported FRAGILE.
- `judge:` per case — yes/no criteria a model of ANOTHER family grades the agent's final answer
  against, for output a regex cannot judge (a PR body, a spec). Needs ```judge-good and ```judge-bad
  samples; calibrate with `ms ms:calibrate:judge -- <skill>` (paid). Advisory: reported beside the
  procedure verdict, never folded into it.

Outside systems are stand-ins in a live run: they answer (or fail, with `fault:`) and nothing is sent.

## Step 4 — calibrate

`ms ms:contract -- <skill>` — iterate until it prints `CALIBRATED` for every case. A case is
calibrated only when its trace passes AND its counter fails. Do not weaken an assertion to nothing
to make it pass; fix the trace or the pattern.

## Step 5 — if the skill writes files, add the effectiveness validation

Author `$EVALS/tests/<name>.example.md` (a known-good example output, NOT a test) and calibrate it:
`ms ms:calibrate -- <skill> --test <case>`.

## Step 6 — confirm coverage

`ms ms:contracts:check` must pass — every skill has a classification entry and a calibrated,
non-scaffold contract. In a library that sorts skills by domain, a live skill with no contract is listed
as UNMEASURED instead of failing. The hub's gates run the same check on every draft, so a skill cannot be
approved unevaluated.

## The honest limit

Calibration proves a contract **discriminates** a good trace from a bad one. It does NOT prove the
asserted commands are the exactly-right ones for the skill — that is only as good as the trace or the
SKILL.md you authored from. Author from real commands, and say so.
