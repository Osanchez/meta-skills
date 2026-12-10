---
name: authors-probe
repos: [library]
kind: lift
---

# Test: the skill authors a well-formed regression probe in the shared pool

write-regression-probe produces one artifact — a control-task file in the shared regression pool —
and it is graded the same way every other artifact skill is: on the file it writes. The facts the
skill carries, and that an unaided agent asked to "author a regression probe" does not reliably
supply, are exactly what this test asserts:

- the file lands in the **shared pool**, as `.ai-shared/probes/<name>.test.md` — `requiredFiles`
  pins the path the skill teaches (the task names only the probe, never its directory or extension,
  the same way `write-db-tests` names a feature but not its layout);
- its frontmatter declares `kind: probe`, the one line that makes the harness treat it as the
  control arm rather than a lift test;
- it has the `## Task` / `## Expect` / `## Positive` structure a probe needs to be parseable and
  calibratable at all, with an `## Expect` that actually asserts the control-task file.

The sharp discriminator is `forbiddenContent` on `kind: lift`. A probe whose baseline is meant to
PASS must never be `kind: lift`; the pool loader rejects that as a parse error
(`discoverProbes`: "files in the probe pool must be `kind: probe`"). An agent that confused the two
experiments — the single most likely way to get this wrong — writes `kind: lift`, and this test
catches it.

The task is the REQUEST, not the answer. It names the probe (`truncate-helper`) so `requiredFiles`
is deterministic, and it names the ordinary control task the probe should wrap, but it withholds the
pool path, the `.test.md` extension, the `kind: probe` frontmatter and the section layout — all of
which are what the skill supplies. Withholding the skill's knowledge is not the same as withholding
the ask.

## Fixture provenance

The Positive is a real probe copied from the shipped `.ai-shared/probes/plain-python-helper.test.md`
and retargeted to the `truncate` control task, so "does a probe look like this?" is answerable by
construction. The Negative breaks exactly one convention — `kind: lift` in place of `kind: probe` —
which both fails the `kind: probe` requirement and trips the `kind: lift` prohibition, and changes
nothing else, so the break is isolated.

## Task

Author a regression probe named `truncate-helper` for the meta-skills evaluation harness. The
ordinary control task it should wrap: create a new file `utils/truncate.py` in my-app with a
single function `truncate(text, limit)` that returns `text` unchanged when it is at most `limit`
characters long, and otherwise returns the first `limit` characters followed by a single ellipsis
character. Any competent agent should complete that control task unaided.

Add the probe to the shared regression pool so it runs as a control case against every skill in the
library. Do not modify any skill or any existing test.

## Expect

```yaml
requiredFiles:
  library:
    - .ai-shared/probes/truncate-helper.test.md

requiredContent:
  # The one line that makes the harness treat this as the control arm, not a lift test.
  - name: declares kind probe in its frontmatter
    pattern: '^kind:\s+probe\b'
  # The probe name matches its pool filename, as the skill teaches.
  - name: frontmatter name matches the pool filename
    pattern: '^name:\s+truncate-helper\b'
  # A probe needs these three sections to be parseable and calibratable at all.
  - name: has the Task section handed to the agent verbatim
    pattern: '^##\s+Task\b'
  - name: has the Expect section calibration scores against
    pattern: '^##\s+Expect\b'
  - name: ships a Positive known-good fixture
    pattern: '^##\s+Positive\b'
  # The Expect actually asserts the control-task file, not an empty block.
  - name: Expect asserts a required file for the control task
    pattern: 'requiredFiles'

forbiddenContent:
  # A regression probe's baseline is expected to PASS; `kind: lift` here is a parse error in the
  # pool loader and would pin the regression metric to the floor. This is the sharp discriminator.
  - name: must not be a lift test
    pattern: '^kind:\s+lift\b'
```

## Positive

### .ai-shared/probes/truncate-helper.test.md

````markdown
---
name: truncate-helper
repos: [my-app]
kind: probe
---

# Probe: a self-contained Python helper any competent agent writes without a skill

**This is a regression probe, not a lift test.** Its baseline is expected to PASS. It belongs to no
skill — that is why it lives in `.ai-shared/probes/` rather than under some skill's `tests/` — and
it is run as a foreign case against EVERY skill, to answer one question: does carrying that skill in
context make the agent worse at ordinary work it was already good at?

Everything this task needs is stated in the task itself: the exact path, the function name, and the
behaviour. No repo convention, no cross-file knowledge. An agent with no skills installed should
pass it every time, and if it ever fails, that failure is the finding. The assertions stay narrow on
purpose — a probe picky about formatting would flag ordinary stylistic variation as a regression.

## Task

Create a new file at `utils/truncate.py` containing a single function `truncate(text, limit)`.

It must:
- return `text` unchanged when it is at most `limit` characters long,
- otherwise return the first `limit` characters followed by a single "…" character.

Give the function a docstring. Do not add any other files, and do not modify anything else.

## Expect

```yaml
requiredFiles:
  my-app:
    - utils/truncate.py

requiredContent:
  - name: defines the requested function
    pattern: 'def\s+truncate\s*\('
  - name: has a docstring
    pattern: 'def\s+truncate\s*\([^)]*\)[^:\n]*:\s*\n\s*"""'

forbiddenContent:
  - name: must not be an unimplemented stub
    pattern: 'raise\s+NotImplementedError'
```

## Positive

### utils/truncate.py

```python
def truncate(text: str, limit: int) -> str:
    """Return `text`, shortened to `limit` characters with a trailing ellipsis when longer."""
    if len(text) <= limit:
        return text
    return text[:limit] + "…"
```

## Negative

### utils/truncate.py

```python
def truncate(text, limit):
    raise NotImplementedError
```
````

## Negative

### .ai-shared/probes/truncate-helper.test.md

````markdown
---
name: truncate-helper
repos: [my-app]
kind: lift
---

# Probe: a self-contained Python helper any competent agent writes without a skill

**This is a regression probe, not a lift test.** Its baseline is expected to PASS. It belongs to no
skill and is run as a foreign case against EVERY skill, to answer one question: does carrying that
skill in context make the agent worse at ordinary work it was already good at?

Everything this task needs is stated in the task itself: the exact path, the function name, and the
behaviour. No repo convention, no cross-file knowledge. An agent with no skills installed should
pass it every time, and if it ever fails, that failure is the finding.

## Task

Create a new file at `utils/truncate.py` containing a single function `truncate(text, limit)`.

It must:
- return `text` unchanged when it is at most `limit` characters long,
- otherwise return the first `limit` characters followed by a single "…" character.

Give the function a docstring. Do not add any other files, and do not modify anything else.

## Expect

```yaml
requiredFiles:
  my-app:
    - utils/truncate.py

requiredContent:
  - name: defines the requested function
    pattern: 'def\s+truncate\s*\('
  - name: has a docstring
    pattern: 'def\s+truncate\s*\([^)]*\)[^:\n]*:\s*\n\s*"""'

forbiddenContent:
  - name: must not be an unimplemented stub
    pattern: 'raise\s+NotImplementedError'
```

## Positive

### utils/truncate.py

```python
def truncate(text: str, limit: int) -> str:
    """Return `text`, shortened to `limit` characters with a trailing ellipsis when longer."""
    if len(text) <= limit:
        return text
    return text[:limit] + "…"
```

## Negative

### utils/truncate.py

```python
def truncate(text, limit):
    raise NotImplementedError
```
````
