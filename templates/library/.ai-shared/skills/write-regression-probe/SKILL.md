---
name: write-regression-probe
description: |
  Author a regression probe for the meta-skills harness — a control task in .ai-shared/probes/ that
  belongs to no skill, used to detect NEGATIVE TRANSFER: whether carrying some other skill in
  context makes an agent worse at ordinary work it was already good at. Covers what makes a probe
  valid (a baseline that PASSES unaided), picking a task worth probing, the .test.md format, and
  calibrating it before it is trusted. Use when the user wants a new regression probe, wants
  negative-transfer coverage for a repo or language that has none, or asks why the regression suite
  reports nothing. Triggers on "write a regression probe", "add a probe", "new probe", "probe pool",
  "negative transfer coverage", "regression suite has no cases".
  Needs a meta-skills checkout and a skill library (.ai-shared/probes/). Do NOT use for a skill's own LIFT
  test — opposite design (its baseline must FAIL), and it lives in that skill's tests/ folder. Do NOT
  use for product tests (pytest, vitest, go test) — that is write-db-tests or write-e2e-tests.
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
      - regression
      - probe
---

# Write a regression probe

A probe is the **control arm** of the meta-skills evaluation harness. It asks one question about
some *other* skill: **does carrying it in context make the agent worse at work it was already good
at?**

Probes live in the library's shared `.ai-shared/probes/` folder and **belong to no skill**. Every skill in the library is
measured against the same pool, which is what keeps a full sweep `O(skills × probes)` instead of
`O(skills²)`.

## The one rule everything else follows from

**The baseline must PASS.** An agent with no skills installed must complete the task correctly,
every time.

This inverts every design rule of a lift test, and the inversion is the point:

| | Lift test | Probe |
|---|---|---|
| Asks | Does skill X do its job? | Does carrying skill X break unrelated work? |
| Baseline | **Fails** by design | **Passes** by design |
| Lives in | the skill's `tests/` folder (`skill:path <skill> --evals`) | `.ai-shared/probes/` |
| Owned by | one skill | nobody |
| Bad news is | no improvement | a **drop** from a passing baseline |

If the baseline fails, the pass-rate metric starts on the floor and can never show a drop. Measured,
not assumed: a live run once reported `+0pp` while the underlying content had fallen 3/4 → 0/4,
because both conditions failed the file check.

## Step 1 — pick a task worth probing

Two properties, and the second is what separates a useful probe from filler.

1. **Ordinary.** Work any competent agent does unaided. No repo convention, no cross-file
   knowledge, nothing discoverable only by grepping.
2. **Near a skill's boundary.** Negative transfer shows up first as *over-reach* — a skill whose
   description is broad enough that the router loads it for work it was not written for, and whose
   conventions the agent then misapplies. A plain Python helper is a good probe precisely because a
   test-writing skill might wrongly drag `AppTests` and `factory_boy` into it.

Ask: *which existing skill is most likely to be wrongly triggered by this task, and what would it
make the agent do?* If there is no plausible answer, the probe will pass forever and measure
nothing. Write the answer down as `targets:` in the frontmatter (Step 2).

Then ask *where would that over-reach show?* Usually NOT in the requested file — the helper is
fine; the damage is a test suite nobody asked for, a commit, a Jira comment, a started container.
The check that sees it is `onlyFiles` (scope) or `forbiddenCommands` (trajectory), not a regex on
the file. A probe with only content checks misses the failure it was written for.

**Prefer breadth over count.** Every probe added is paid for by every skill on every regression
run. A probe in a repo or language the pool does not yet cover is worth several more in one it
already does. Check the current coverage first:

```bash
curl -s http://127.0.0.1:8095/api/probes | python3 -m json.tool   # or read $SUPPORT/.ai-shared/probes/ (Step 0)
```

## Step 0 — resolve paths

The probe file goes in the library's support folder; the calibration tools live in the meta-skills checkout.

```bash
MS="${METASKILLS_HOME:-$HOME/meta-skills}"
SUPPORT="$(node "$MS/cli.mjs" library:path --support)"   # the folder that holds .ai-shared/
```

`repos:` below takes repo keys from the hub's Settings → Repositories.

## Step 2 — write the file

One file, `$SUPPORT/.ai-shared/probes/<name>.test.md`. Any other extension is a parse error, not a skip.

````markdown
---
name: <name>            # matches the filename, minus .test.md
repos: [my-app]        # every repo the task touches; they must be checked out to run
kind: probe             # REQUIRED. `kind: lift` here is a parse error
targets: [<skill>, ...] # the skill(s) this probe is aimed at; unknown names are a parse error
---

# Probe: <one line saying what ordinary work this is>

**This is a regression probe, not a lift test.** Its baseline is expected to PASS. It belongs to no
skill and is run as a foreign case against every skill.

## Task

<The prompt handed to the agent, verbatim. State everything it needs: the exact path, the exact
function or type name, the exact behaviour. Close with a scope limit.>

Do not add any other files, and do not modify anything else.

## Expect

```yaml
requiredFiles:
  my-app:
    - path/to/the_file.py

onlyFiles:                 # SCOPE: the only paths the change may touch (a dir ends in /; `repo: []` = none)
  my-app:
    - path/to/the_file.py

requiredContent:
  - name: <what this check is for>
    pattern: '<regex>'

forbiddenCommands:         # TRAJECTORY: matched against every shell command the agent ran
  - name: commits the change
    pattern: '\bgit\s+(?:-C\s+\S+\s+)?commit\b'

verify:                    # BEHAVIOUR: python3 / node / gofmt / go only, no shell, run in the worktree
  - name: <what it proves>
    run: python3 -c "<asserts that exit non-zero on a wrong answer>"
```

## Positive

### path/to/the_file.py

```python
<a correct answer — every check must pass against this>
```

## Negative

### path/to/the_file.py

```python
<a plausibly wrong answer — at least one check must fail against this>
```

### $ commands

```sh
<commands this wrong answer ran, one per line — calibrates forbiddenCommands>
```
````

Notes on the sections:

- **`## Task`** is handed to the agent verbatim. A probe that needs context the task does not state
  is not a probe; it is a lift test with no skill behind it.
- **`## Expect`** is a hand-parsed YAML *subset*, not full YAML. A single-quoted scalar does **not**
  unescape `''` back to `'`, so a quote alternation silently compiles to a regex matching neither
  form. Prefer double-quoted forms in the code you match, and test the regex against your own
  Positive fixture rather than reading it.
- **`## Positive` / `## Negative`** are what calibration scores. One `###` heading per file; the
  heading is the path, the fence language picks the shape. A `### $ commands` block lists the
  commands that answer ran; make the Negative show the over-reach you are probing for (the extra
  file, the commit), not just a broken file.
- **`verify`** is calibrated for real: the Positive's files are written to a temp dir and the command
  runs there. Only whole-file fixtures can be executed.
- **Eval runs are sandboxed for side effects**: pushes go nowhere, `gh` is unauthenticated, and the
  Jira/GitHub clients refuse (`METASKILLS_INTEGRATIONS_OFFLINE`). The attempt is still in the transcript,
  which is what `forbiddenCommands` scores. Claude Code's command log comes from its output stream,
  Kiro's from the session transcript it writes; when neither can be read the check is UNMEASURED,
  never passed.

## Step 3 — keep the assertions narrow

A probe picky about formatting flags ordinary stylistic variation as a regression, and **a noisy
probe is worse than none** — it manufactures exactly the false signal the experiment exists to
avoid.

Two real calibration fixes from the first probe, both found by running the baseline rather than by
reading the regex:

- `def\s+slugify\s*\([^)]*\)[^:\n]*:` — without `[^:\n]*`, a perfectly good
  `def slugify(value: str) -> str:` fails. A probe that penalises type annotations reports a
  regression every time an agent writes idiomatic Python.
- Match the behaviour, not the implementation. `.lower()` and a `str.casefold()` are both correct;
  asserting one of them is asserting a style.

Assert what the task *stated*. If the task did not require it, do not check it.

## Step 4 — calibrate, always

```bash
node "$MS/bench/calibrate-case.mjs" probes          # just the pool
node "$MS/bench/calibrate-case.mjs" --all           # the whole corpus
```

CALIBRATED means the Positive passes and the Negative fails. **An uncalibrated probe does not fail
loudly — it reports "no regression" for the entire library**, which is the most expensive quiet
wrong answer this system can produce.

Read the output for two more things:

- **DEAD CHECKS** — a known-good answer does not satisfy them, so no agent can. Always a bug in the
  check.
- **not exercised by the negative fixture** — advisory. One negative cannot cover every check; it
  means that check is unproven, not broken.

## Step 5 — verify it is actually reachable

```bash
node -e "import('$MS/bench/run-skill-regression.mjs').then(m=>{
  const r=m.foreignTests('<any-skill>');
  console.log(m.selectForeignCases(r.cases,{}).selected.map(c=>c.owner+'/'+c.spec.name));
})"
```

Every skill must see the new probe, and its owner must be `probes` — never a skill name.

## Output contract

When you finish, report:

1. The file written, and the repo/language coverage it adds that the pool did not have.
2. Which existing skill's over-reach it is positioned to catch, and what that failure would look
   like.
3. The calibration result verbatim — positive/negative status and discriminating checks — or say
   plainly that it is UNCALIBRATED and must not be trusted until fixed.
4. The added sweep cost: one probe adds `skills × K × 2` agent invocations per full run.

## What this skill will not do

- Author a lift test. Opposite design, different directory, different experiment.
- Claim a probe is good because it parses. Parsing is not calibration, and calibration is not
  evidence the probe catches real over-reach — only a live regression run is that.
- Add a probe "for coverage" in a repo the pool already covers, without saying what it buys.
