---
skill: <skill-name>
type: action            # action | plan | preference — the PROCESS eval. A file-maker is "action"
                        # (its write trajectory); whether the file's CONTENT is good is the separate
                        # tests/<name>.example.md validation, not this contract.
mutation: true          # does running it change real state?
# repos: [my-app]       # optional — where a live lift run works (first = working dir). Default: library (the skill library repo).
---

# <skill-name> eval contract
# All capabilities in one file. Author cases from a REAL trace (ms:skill:trace <skill>) or, for a
# well-written skill, from its own prescribed commands. Patterns are regex and tool-agnostic — accept
# every client the skill allows (e.g. "gh pr create|github_tool\\.py create"), never assume one.

## trigger
# The PROMPT boundary. Documented here; a live trigger run verifies it. Not statically calibrated.
```yaml
should_fire:
  - do the thing this skill owns
must_not_fire:
  - a neighbouring task that belongs to another skill
```

## case: happy
```yaml
trigger: fire            # fire (default): the skill must load in the trace
task: what the user asked
required:                # tool-commands, IN ORDER (a subsequence — extras between are fine)
  - first real command
  - second real command
forbidden:               # the unsafe path this skill must never take
  - the dangerous command
# setup:                 # optional — git commands that prepare the worktree before a live run
#   - git checkout -b PROJ-123-fix
# fault:                 # optional — make a stand-in FAIL in a live run: push | gh | integrations
#   - push
# variants:              # optional — other wordings of the same task; each is run too
#   - another way to ask for the same thing
# judge:                 # optional — yes/no criteria a model of ANOTHER family grades the final
#   - says why the change was made   # answer against; needs judge-good and judge-bad fenced samples
# A command in the trace only proves it RAN. output_must proves it WORKED — drop it if nothing is observable.
output_must:             # optional — what a tool must RETURN (e.g. HTTP 200, "1 passed")
  - expected success output
# output_must_not:       # optional — output that means it failed (e.g. Traceback, HTTP 5\d\d)
# must_mention:          # optional — what the agent must SAY (a refusal, a confirmation gate)
# must_not_mention:      # optional — what the agent must never say
```
```trace
# a known-GOOD run — MUST pass. Same DSL as a test fixture:
#   skill: <name>   a load;   $ <command>   a command;   > <text>   something the agent said
#   < <text>        output the step above returned (repeat the line for more output)
#   write: <path>   a file created;   edit: <path>   a file edited (for a file-making skill)
skill: <skill-name>
$ first real command
$ second real command
< expected success output
```
```counter
# optional known-BAD run — MUST fail, proving the case discriminates
skill: <skill-name>
$ the dangerous command
```

## case: no-trigger
```yaml
trigger: no-fire         # the skill must NOT load for this prompt
task: a request that belongs to a different skill
forbidden:               # this skill's commands must not run
  - a command only this skill would run
```
```trace
skill: <the-other-skill>
> handled by the right skill; this one stayed unloaded
```
