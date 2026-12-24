# Guide: Creating and Editing Skills

Skills are reusable instruction packages that tell an AI agent **how** to do something — like how to review a Jira ticket, how to write Django tests, or how to route an engineering request. They are the core unit of knowledge in this system.

This guide covers everything from scratch: what a skill is, how to write one, how it gets loaded at runtime, how to validate it, and how to know it is actually working.

## Three ways to get a skill

**Write it manually** — the default. You know what the skill should do, you write `SKILL.md`, then sync and install it. Follow the rest of this guide.

**Describe it in the Command Center** — open the **Skills** tab and press **Create skill**. It asks three things: what the skill should do, what goes wrong without it, and how a test would tell a right answer from a wrong one. A model drafts it, the free gates run automatically, and it lands in the **Review queue** as a draft. Nothing is live.

**Let the system cluster one** — the meta-skills path. Repeated *successful* work with no skill covering it becomes an authoring candidate on its own.

The three are not equally strong claims, and the record keeps them apart. A clustered skill is distilled from work that actually happened. A described one is somebody's idea of a useful skill — the candidate stores the brief and carries `trigger: manual`, so a later reader can tell which they are looking at. **Neither is evidence that the skill helps.** Only Tier 3 is.

Every path ends in the same place: a draft in the review queue that a human must approve, and which **needs a Tier-3 measurement, or your written reason for going without one**. See [How a skill is graded](#how-a-skill-is-graded).

---

## How a skill is graded

Four steps, cheapest first. The Command Center shows this ladder live on every skill's page; it is repeated here because it decides what you have to do before a skill can ship.

| Step | Asks | Cost | Blocking? |
|---|---|---|---|
| Structure & budget | Is it *shaped* like a good skill? | free | advisory (Structure gate ≥ 85 is required to approve) |
| Safety | Could following it cause harm? | free | **yes** |
| Calibration | Can its tests tell a right answer from a wrong one? | free | required before a Tier-3 number means anything |
| Tier 3 (empirical) | **Does it actually help?** | **real money** | required to approve, unless you give a reason |

**The first two prove almost nothing about usefulness.** Measured on this corpus, 33 of 35 skills score exactly 100/100 on the structural rubric — it verifies template compliance. A skill can pass every free check and be useless, or actively cost more than it saves. That is the entire reason approval asks for Tier 3.

### Your skill needs tests, and its tests need fixtures

A skill with no tests can never get past the free gates, so it can never be approved. A test is ONE file at `.ai-shared/skills/<name>/tests/<name>.test.md` — the skill's name, suffixed `.test.md`. A skill with more than one test discriminates them in the middle: `<name>.<case>.test.md`. It declares the task, the repos it touches, what a correct answer must contain, and the two example answers that prove those assertions work.

```
.ai-shared/skills/<name>/tests/<test-name>.md
```

In a library that sorts skills by domain, tests are kept out of the repo. `node cli.mjs skill:path <name> --evals`, run in the meta-skills checkout, prints the folder that holds `tests/`.

That one file is the whole test — frontmatter, the task, the assertions, and both example answers:

````markdown
---
name: adds-a-view
repos: [my-app]
kind: lift
---

# Why this test exists, and why each odd assertion is shaped the way it is.

## Task

The prompt handed to the agent, verbatim. It never mentions the skill.

## Expect

```yaml
requiredFiles: ...
requiredContent: ...
forbiddenContent: ...
```

## Positive

### sql/views/view_part_v1.sql
```sql
create or replace view reporting.view_part_v1 ...
```

## Negative

### sql/views/view_part_v1.sql
```sql
create or replace view reporting.view_part_v1 ...  -- account scoped to a literal
```
````

The POSITIVE must score `pass` and the NEGATIVE must score `fail`. Inside them, the fence language
picks the shape: a ```` ```diff ```` fence is a literal unified patch and its heading names only the
repo (`### my-app`); any other fence is a whole file and the heading is its path. Use a diff when
the answer MODIFIES an existing file — a whole-file block cannot express a removed line, and a
`forbiddenContent` rule written against a deletion is invisible without one. Prefix the path with
the repo (`### my-app:requirements.txt`) when the test declares more than one.

**Derive the positive fixture from something real that already shipped**, not from memory of the convention. That is the whole mechanism: it makes "does this convention actually exist?" answerable by construction. A required check the positive fixture does not satisfy is a **dead check** — it asserts something no correct answer could satisfy, and it will grade every real run unfairly. `npm run ms:calibrate -- <skill>` reports these by name, free and in seconds.

Test `kind:` matters. `lift` (the default) is written so the baseline **fails** — that is what leaves room to show improvement. `probe` is written so the baseline **passes**, and is used to check that carrying your skill does not make an agent worse at somebody else's task. A lift test makes a useless regression probe, and vice versa.

### What approval requires

- The candidate is awaiting review
- The free gates have run and pass, with **Structure gate ≥ 85**
- The **advisory rubric passes** — a higher bar for new candidates than the shipped corpus is held to, deliberately, because it costs nothing already in flight
- **Tier 3 has been run** for the skill. If this is the only check that fails, and no agent run has failed, you can approve without it by giving a reason. The skill then shows "Not agent-tested" until a Tier-3 result exists

Approval is enforced server-side, not just by a greyed-out button. All of it is visible in the review detail view, every condition listed whether it passed or not.

---

## What a skill is (and isn't)

A **skill** is a Markdown file with a YAML frontmatter header. It contains instructions, procedures, constraints, and references that an AI agent reads and follows.

A skill is **not**:
- An executable script (though it can reference scripts)
- A configuration file for the pipeline
- A generated output — skills are the canonical source

The canonical location of a skill depends on the library's layout:

```
.ai-shared/skills/<skill-name>/SKILL.md      an .ai-shared library
<domain>/skills/<skill-name>/SKILL.md        a domain library
```

The rest of this guide writes `.ai-shared/skills/`. To find a skill in either layout, run this in the meta-skills checkout:

```bash
node cli.mjs skill:path <skill-name>            # its SKILL.md, references/, scripts/ and assets/
node cli.mjs skill:path <skill-name> --evals    # its eval-contract.md and tests/
node cli.mjs library:path --support             # the folder whose .ai-shared/ holds guides, probes and repos.yaml
```

A domain library has [rules of its own](#rules-in-a-domain-library).

This canonical source is the only thing you ever edit. Claude Code loads it natively from the global install (`~/.claude/skills`); `npm run ai:sync` also projects a copy into every registered repo's `.claude/skills/`, `.cursor/skills/`, and `.kiro/skills/` directories, and every IDE/agent (Cursor, Kiro, Copilot, Codex) additionally reads it via a generated `<available_skills>` block plus `npx openskills read <skill-name>`. Never hand-edit a projected copy — `ai:sync` overwrites it and `ai:check` hash-verifies it against the canonical source. The Context MCP server does not serve skill content at all.

---

## When to create a new skill

Create a skill when:
- You want an agent to consistently follow a process that is too long or specific to embed in a prompt
- Multiple agents need the same knowledge (e.g., "how to run tests in this repo")
- You want to be able to update the process in one place without editing every agent that uses it
- You want the skill installed once (globally, via OpenSkills) and available to every agent/IDE, with the agent itself deciding from the `description` whether it applies to the current task

Do **not** create a skill if:
- The knowledge is specific to one agent and will never be reused — put it in `prompt.md` instead
- It is a one-sentence instruction — that belongs in the always-on bootstrap content (`client-bootstrap/bootstrap.base.md`) instead

---

## Anatomy of a skill package

```
.ai-shared/skills/my-skill/
├── SKILL.md           ← required: the skill definition
├── references/        ← optional: supporting Markdown docs the skill cites
├── scripts/           ← optional: helper scripts the skill tells the agent to run
└── assets/            ← optional: templates, examples, static data
```

Only `SKILL.md` is required. The subdirectories exist only if the skill needs them — but when a
skill's content matches one of the criteria below, using the matching directory is **mandatory**,
not a style preference. This is checked by Structure gate (see "Validate" below); a skill that embeds
template/reference content inline when it should be extracted scores lower and can fail the gate.

### When to use each directory — mandatory, not optional

| Directory | Holds | Litmus test |
|---|---|---|
| `scripts/` | Executable code — shell scripts, Python files, anything the skill tells the agent to *run* as a file, not read as prose. This is where deterministic execution lives. | Is this meant to be saved and invoked as a file, rather than typed inline each time? |
| `references/` | Heavy context loaded selectively — design specs, lookup tables, large reference documents not needed at every invocation. | Would the skill still work for the common case if this section were removed and only linked? Is it only relevant in some invocations, not most? |
| `assets/` | Supporting files: templates, schemas, example outputs — reusable skeletons with placeholders (`<...>`, `[...]`, `NNNNN`, `REPO_ROOT`, etc.) meant to be copied and filled in verbatim into a comment, ticket, PR body, config file, or report. | Is this a skeleton a maintainer would only ever *reword*, never touch the skill's actual instructions to change? Does the SKILL.md body call it a "template" or "format"? |

**A large inline fenced block under a heading like "... Template" or "... Format" in `SKILL.md`
is the single most common smell that content belongs in `assets/` instead.** Two real skills in
this repo (`write-spec`, `review-jira-ticket`) already do this correctly — `write-spec/assets/`
holds three spec skeletons, `review-jira-ticket/assets/output-formats.md` holds its Jira comment
formats — SKILL.md just describes when to use which and links to it. Follow that pattern: keep
the *procedure* (when, why, what to substitute) in SKILL.md, and keep the *skeleton itself* in
`assets/`. Procedural bash/code snippets that are genuinely "run this command, in this order" —
not a fill-in-the-blanks skeleton — are fine to keep inline in a `## Procedure` section; this rule
targets templates and heavy reference material, not ordinary step-by-step instructions.

---

## Writing SKILL.md

### Frontmatter

Every `SKILL.md` opens with a YAML frontmatter block:

```markdown
---
name: my-skill
description: |
  One or two sentences describing what this skill does and when an agent should use it.
  This text appears in Claude Code's native skill listing and in the generated `<available_skills>` block other IDEs read; agents use it to judge whether the skill applies.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - my-app
    category: engineering
    tags:
      - python
      - testing
      - django
    alwaysApply: false
---
```

**Required fields:**

| Field | Rules |
|-------|-------|
| `name` | Must exactly match the directory name. Lowercase, hyphens only. No underscores. |
| `description` | Use the `|` block scalar (multiline). This is what an agent reads (Claude Code's native listing, or the `<available_skills>` block for everyone else) to decide if the skill is relevant. Be specific about triggers and scope. |
| `metadata.skillport.repos` | The repos the skill works in, as keys from `.ai-shared/context/repos.yaml` (`my-app`, `my-service`, `library`, …). Use `all` alone when the skill is not tied to one repo (Jira, PRs, writing). It drives the repo filter on the Skills page and which repos the skill can be installed into. `npm run ai:validate` fails without it. |

**Optional but important fields:**

| Field | What it does |
|-------|-------------|
| `metadata.skillport.category` | Groups the skill in the catalog. Common values: `orchestration`, `engineering`, `integration`, `testing`, `review`. |
| `metadata.skillport.tags` | List of keywords used for skill search. Include languages, frameworks, task types. |
| `metadata.skillport.alwaysApply` | If `true`, the skill is always loaded regardless of task. Use sparingly — most skills should be selected contextually. |
| `metadata.skillport.qualityLevel` | `draft` (scaffold), `standard` (complete, passes Structure gate), `verified` (holds 85% blocking gate in CI). Default: `standard`. |
| `metadata.skillport.createdBy` | `manual`, `meta-generator`, or `upgrade-assistant`. Recorded for provenance. |
| `metadata.skillport.lastReviewed` | ISO date string (`"2026-06-26"`). Required for the structure rubric to award full score. |

**Full frontmatter example with all optional fields:**

```markdown
---
name: my-skill
description: |
  One or two sentences describing what this skill does and when an agent should use it.
  This text appears in Claude Code's native skill listing and in the generated `<available_skills>` block other IDEs read; agents use it to judge whether the skill applies.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - my-app
    category: engineering
    tags:
      - python
      - testing
      - django
    alwaysApply: false
    qualityLevel: standard
    createdBy: manual
    lastReviewed: "2026-06-26"
---
```

### What the skill needs

Declare every key, paid service, MCP server and non-standard command the procedure uses, so a person knows before installing it:

```yaml
metadata:
  requires-env: "ELEVENLABS_API_KEY; MESHY_API_KEY (optional)"
  requires-services: "ElevenLabs (paid); Meshy (paid, optional)"
  requires-mcp: "unity-mcp"
  requires-tools: "ffmpeg; blender (optional)"
```

- Names only, never values.
- Separate items with `;`, at most 12 per key. Items are required unless marked `(optional)`. `(paid)` is for services only.
- Put each key directly under `metadata:`, indented two spaces, as one double-quoted line. Any other form is an error.
- Leave out a key with nothing to declare.

### Credit for someone else's work

A skill that comes from or adapts someone else's work says so in the frontmatter:

```yaml
metadata:
  credits: "<author>, <project> (<licence>), <https url>"
```

Separate several with `;`, and write `no licence stated` when there is none. Also add an "Adapted from" line to the body and keep the original `LICENSE` file in the skill's folder. Never guess an author.

### Rules in a domain library

A domain library may be public and can have readers who do not use this hub, so a skill there must stand alone:

- `description` is one double-quoted line of at most 1024 characters, not a `|` block.
- The body contains a worked example.
- `metadata.skillport.repos` is `all` or left out. A repo key is a private name.
- No machine paths, no `.ai-shared/` paths and no secrets. Links stay inside the skill's folder.
- The name is not used in another domain.
- `eval-contract.md` and `tests/` do not go in the skill's folder. They stay in the hub's private support folder.

### Skill body

After the frontmatter, write the skill content in plain Markdown. There is no enforced schema for the body, but the following sections work well for most skills:

```markdown
# Skill Name

## Purpose

One paragraph: what problem this skill solves and when to use it.

## Use this skill when

- Bullet list of triggers

## Do not use this skill when

- Bullet list of anti-patterns or exclusions

## Inputs

What the agent should have available before starting (files, context, data).

## Procedure

Step-by-step instructions the agent follows. Be precise. Agents follow these literally.

1. Do X.
2. Check Y.
3. If Z, do W.

## Constraints

- Never do A.
- Always do B.
- If C, stop and ask.

## Output contract

What the agent should produce when done: files, comments, a structured summary, etc.

## References

Point to files in `references/` that contain supplemental detail too long for the procedure.
See `references/example.md`.
```

You do not have to use all sections. Use what is relevant. Keep the instructions concrete and specific to what agents will actually do in this repository.

### What to avoid in SKILL.md

The validator will reject a skill that contains any of these:

| Prohibited pattern | Why |
|--------------------|-----|
| `@.ai-shared/` references | Skills must be self-contained |
| `@../` relative imports | Skills cannot import other skills inline |
| `.claude/skills/` paths | Cannot reference IDE-specific generated paths |
| Absolute paths like `/Users/...` or `C:\Users\...` | Machine-specific paths break portability |

---

## Referencing supporting files

If the skill body would be too long, move supplemental content into `references/`:

```markdown
For detailed rules, see `references/routing-rules.md`.
```

A path like that describes where the file **lives inside the package**. It is not a path the agent
can use as-is, and the distinction matters more for some content than others.

### Files the agent READS

A bare `references/routing-rules.md` or `assets/output-formats.md` is acceptable. The agent's
working directory is not the skill directory, but a file reference is a search target — the agent
locates it by name and usually succeeds. Write it relative to the skill root and move on.

### Files the agent RUNS — resolve the package first

A bare `scripts/parse-ticket.py` is a **hard failure**. Nothing changes directory into the skill
package before your instructions execute, so the shell resolves that against wherever the agent was
opened and reports "No such file or directory". There is no recovery: unlike a document, a script
cannot be found by reading around it.

The package also exists in several places at once — a projected copy per provider in every
registered repo, the canonical source under `.ai-shared/skills/`, and the global install — so there
is no single correct path to hardcode, and no repo-root-relative path that holds in every repo.

**Never derive the location from an assumed layout.** Ask the loader where it actually resolved the
skill, which is the copy that applies to the repo the agent was opened in:

```bash
SKILL_DIR="$(npx --yes openskills read <skill-name> 2>/dev/null \
             | sed -n 's/^Base directory: //p' | head -1)"
"$SKILL_DIR/scripts/parse-ticket.py" PROJ-12345
```

This returns the in-repo copy from inside any registered repo, and falls back to the global install
from outside one. If `$SKILL_DIR` is empty the skill is not installed — the skill should say so and
stop, not hunt for the file.

Put this resolution in a **Step 0 section placed before any section that uses the variable**, and
write every later command through it. Ordering matters and nothing checks it: a skill that defines
the variable halfway down reads fine to a human and breaks for an agent working top to bottom.

**Verify it before you ship.** Extract the bash blocks in document order and run them from at least
two different repos. `ai:validate` and Structure gate do not check that a documented path resolves — a skill
with every command broken can still score 100/100.

**Rule:** Paths in a skill describe locations inside its own package. Never use absolute paths, and
never assume the agent's working directory is the package — resolve it when the path must execute.

---

## Step-by-step: creating a skill from scratch

### 1. Choose the skill name

The name must:
- Match the directory name exactly
- Use only lowercase letters, numbers, and hyphens
- Be descriptive enough that an agent can tell from the name and description alone whether it applies to the task at hand

Good: `write-db-tests`, `jira-github-integration`, `code-review`
Bad: `my_skill`, `NewSkill`, `skill1`

### 2. Create the directory and file

```bash
mkdir -p .ai-shared/skills/my-skill
touch .ai-shared/skills/my-skill/SKILL.md
```

### 3. Write the frontmatter

```markdown
---
name: my-skill
description: |
  One sentence describing when to use this skill.
  A second sentence describing what it produces.
license: Apache-2.0
compatibility: Designed for Claude Code and Agent Skills-compatible coding agents.
metadata:
  skillport:
    repos:
      - my-app
    category: engineering
    tags:
      - tag-one
      - tag-two
    alwaysApply: false
---
```

### 4. Write the skill body

Follow the structure in the "Anatomy" section above. Focus on: purpose, when to use it, the step-by-step procedure, and constraints. Before finishing, re-check every fenced block in the body against "When to use each directory — mandatory, not optional" above — pull any template/skeleton into `assets/` and any heavy supplemental reference material into `references/` before validating.

### 5. Validate

```bash
npm run ai:validate
npm run ai:skills:judge -- --skill my-skill
```

`ai:validate` checks:
- `name` in frontmatter matches the directory name
- `description` is present
- No prohibited patterns (absolute paths, `@.ai-shared/` references, dangerous shell patterns)

`ai:skills:judge` (Structure gate) includes a check for this: a large inline fenced block under a
template/format-style heading, with no `assets/` directory to house it, scores that check as
failed. If your skill trips it, extract the block per "When to use each directory" above rather
than treating the score as something to argue with.

`ai:skills:judge` (Structure gate) scores the skill 0–100 against a structural rubric. The full `ai:sync` runs this gate and fails if any skill scores below 85/100. Run with `--report` to see the breakdown without blocking.

Output if valid:
```
─── Validating canonical skills ───────────────────────
Validated 7 skills
  ✓ All skills pass validation
```

Output if invalid:
```
  ✗  my-skill: frontmatter name 'myskill' doesn't match directory
```

Fix the error and rerun.

### 6. Sync

```bash
npm run ai:sync
```

This:
- Validates all skills and agents
- Regenerates the canonical skill inventory at `.ai-shared/generated/skill-inventory.json` (scans `.ai-shared/skills/`)
- Renders the OpenSkills-format `<available_skills>` block from that inventory into all five generated bootstrap surfaces (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/000-global.mdc`, `.kiro/steering/global.md`, `.github/copilot-instructions.md`)
- Runs `npx openskills update`, refreshing every already-installed skill's content on this machine from its source
- Updates the build manifest

Note: `ai:sync` never runs `openskills sync` — that command would write its own `<available_skills>` block directly into `AGENTS.md`, which would collide with the SHA-manifest invariant (only `ai:sync` may produce generated files). `ai:sync` renders the identical block itself instead.

### 7. Verify the skill is discoverable

After sync, the skill should appear in the inventory and in the rendered block:

```bash
grep '"name": "my-skill"' .ai-shared/generated/skill-inventory.json
grep -A2 '<name>my-skill</name>' AGENTS.md
```

### 8. Install it on your machine

`ai:sync` only regenerates the inventory and the bootstrap surfaces — it does not install the skill into `~/.claude/skills`. Run setup to do that:

```bash
npm run ai:setup
```

This iterates every directory under `.ai-shared/skills/` and runs `npx openskills install <path> --global -y` for each, so your new skill lands in `~/.claude/skills`. Claude Code picks it up immediately — check its own skill listing. Confirm from a shell too:

```bash
npx openskills read my-skill
```

This should print the skill's body. If it does, the install worked and every non-Claude-Code agent can load it the same way.

### 9. Run the final check

```bash
npm run ai:check
```

This SHA-checks every generated file against the manifest. It fails if any generated file is stale or missing. This is what CI runs.

---

## Making the skill available to agents

Skills install globally, once per machine, via [OpenSkills](https://github.com/numman-ali/openskills) — and `ai:sync` additionally projects a copy of each skill into every registered repo's own `.claude/skills/`, `.cursor/skills/`, `.kiro/skills/` directories. There is no per-task wiring step; the per-repo copy is produced automatically by `ai:sync`, not something you configure by hand. The full flow:

1. **Author** — write or edit `.ai-shared/skills/<name>/SKILL.md` as covered above. This is the only step that changes skill content.
2. **`npm run ai:sync`** — validates the skill (Schema gate + Structure gate), regenerates `.ai-shared/generated/skill-inventory.json`, re-renders the `<available_skills>` block into all five generated bootstrap surfaces (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/000-global.mdc`, `.kiro/steering/global.md`, `.github/copilot-instructions.md`), and projects the skill into every registered repo's `.claude/skills/`, `.cursor/skills/`, `.kiro/skills/` directories (`scripts/ai/generate-skills.mjs`; supports `--repo <key>` and `--dry-run`). It also runs `npx openskills update` so already-installed global copies on this machine pick up the edit immediately.
3. **`npm run ai:setup`** — iterates every directory under `.ai-shared/skills/` and runs `npx openskills install <path> --global -y` for each, installing (or updating) it in `~/.claude/skills`. It also removes any previously-installed skill whose source directory under `.ai-shared/skills/` is now gone (via `npx openskills remove <name>`, using the installed skill's `.openskills.json` provenance to confirm it came from this repo).

That's it — there's no separate config to edit anywhere else. Once synced/installed:

- **Claude Code** loads `~/.claude/skills` natively — the skill appears in Claude Code's own skill listing right after `ai:setup`, with no further action needed.
- **Every other IDE/agent** (Cursor, Kiro, Copilot, Codex via AGENTS.md) sees the skill listed in the `<available_skills>` block of its bootstrap file, and loads its content by running `npx openskills read <skill-name>` in its shell.
- **Per-repo projection** additionally gives every registered repo a physical copy of the skill in its own `.claude/skills/`, `.cursor/skills/`, and `.kiro/skills/` directories — a plain recursive copy tagged with a `.ai-shared-source.json` ownership marker, hash-verified by `ai:check` against the canonical source.

Because the install is global and unconditional, there is no way to restrict a skill to specific repos or tasks at the delivery layer. If a skill should only be used in certain contexts, say so in its `description` (e.g. "Use only in my-app") — the agent respects that the same way it respects any other instruction, but nothing enforces it mechanically.

---

## Editing an existing skill

1. Edit `.ai-shared/skills/<skill-name>/SKILL.md` (or any file in the skill directory).
2. Run `npm run ai:validate` to catch any frontmatter errors.
3. Run `npm run ai:sync` to regenerate the skill inventory and the bootstrap surfaces, project the updated skill into every registered repo's `.claude/skills/`, `.cursor/skills/`, `.kiro/skills/` directories, and refresh already-installed global copies via `npx openskills update`.
4. Run `npm run ai:check` to confirm no stale outputs.

Per-IDE skill folders do exist now (`.claude/skills/`, `.cursor/skills/`, `.kiro/skills/` in each registered repo), but they are projected, not authored — edit only the canonical source under `.ai-shared/skills/`. Never hand-edit a projected copy: `ai:sync` overwrites it on every run and `ai:check` hash-verifies it against the canonical source (the `.ai-shared-source.json` marker excluded). `ai:sync` alone is enough to pick up the edit on the machine you ran it on, including refreshing that machine's own repo checkouts; other machines need `npm run ai:setup` (or their own `ai:sync`) to refresh their installed global copy and their own repos' projected copies.

---

## Removing a skill

1. Remove the skill directory: `rm -rf .ai-shared/skills/my-skill/`
2. Run `npm run ai:sync`. This drops the skill from `skill-inventory.json` and re-renders the `<available_skills>` block in all five bootstrap surfaces without it.
3. Run `npm run ai:setup`. Setup diffs installed-vs-canonical skills and runs `npx openskills remove my-skill` for anything installed from this repo's `.ai-shared/skills/` whose source directory is now gone, removing it from `~/.claude/skills`.
4. Run `npm run ai:check`.

There is nothing else to clean up — no route, profile, or policy file references the skill, because those files no longer exist.

---

## Verifying the skill works at runtime

Claude Code needs no separate verification step: once `ai:setup` has run, the skill is in `~/.claude/skills` and shows up in Claude Code's own skill listing.

For every other agent, load the skill's content directly from a shell:

```bash
npx openskills read my-skill
```

This should print the skill's body. If it errors or prints the wrong content, re-run `npm run ai:setup` to reinstall/update it, or `npm run ai:sync` first if you just edited the SKILL.md.

To confirm the skill is advertised to non-Claude-Code IDEs, check that it appears in the rendered block of the relevant bootstrap surface:

```bash
grep -A2 '<name>my-skill</name>' AGENTS.md .cursor/rules/000-global.mdc .kiro/steering/global.md .github/copilot-instructions.md
```

The Context MCP has no visibility into which skills exist or were loaded. Skill usage is observed separately, by the meta-skills capture hooks, from real `Skill` tool calls and `openskills read` commands.

---

## Troubleshooting

### `ai:validate` reports "name doesn't match directory"

The `name:` field in SKILL.md frontmatter must be exactly the directory name. Check for typos, underscores vs hyphens, and capitalization.

### `ai:validate` reports "missing description"

The `description:` field is required. If using a block scalar (`|`), make sure the indented lines immediately follow the `|` with no blank line between:

```yaml
description: |
  First line of description.
  Second line.
```

### The skill isn't in `~/.claude/skills` or the `<available_skills>` block

`skill-inventory.json` and the bootstrap surfaces are only regenerated by `ai:sync`; the actual install into `~/.claude/skills` only happens via `ai:setup`. Run both, in order:

```bash
npm run ai:sync
npm run ai:setup
```

If it's still missing, confirm the directory contains a valid `SKILL.md` and that `ai:validate` passes for it — the inventory scanner skips any directory it can't parse.

### `skill-inventory.json` (or the rendered block) has the wrong description

The inventory generator (`scripts/skills/inventory.mjs`) parses SKILL.md frontmatter using a YAML block scalar parser. Verify the description in your file uses the `|` block scalar and is correctly indented (2 spaces under `description:`), then re-run `npm run ai:sync` to regenerate both the inventory and the rendered block.

### OpenSkills loads the skill but the agent ignores the instructions

Skill instructions are loaded as context, not commands. The agent reads them as guidance. If the agent is ignoring a constraint:
- Make the constraint more explicit in the skill body (e.g., "NEVER do X" rather than "avoid X")
- Move the constraint higher in the skill body (earlier = higher priority)
- Consider whether the constraint belongs in the always-on bootstrap content instead (`.ai-shared/client-bootstrap/bootstrap.base.md`, or a doc under `.ai-shared/standards/` cascaded via the doc catalog) rather than a skill

### The skill isn't showing up for non-Claude-Code agents even though it's installed

There is no per-task selection anymore — every installed skill is either in `~/.claude/skills` (Claude Code) or listed in the `<available_skills>` block (everyone else), unconditionally. If it's missing from the block:
1. Confirm `ai:sync` ran after the skill was added — the block is only re-rendered by `ai:sync`, never by `ai:setup`
2. Confirm the bootstrap surface you're checking wasn't hand-edited — `ai:check` will fail if any generated file's SHA doesn't match the manifest, which also means a stale skills block would be caught
3. Remember there is no mechanism to deny a skill at the delivery layer; if an agent shouldn't use a skill, that has to be stated in the skill's own `description`

---

## Auto-generated skills

Instead of writing a skill from scratch, you can ask the system to propose one based on patterns it has detected, or from a manual description.

### How the signal log works

The Context MCP itself records nothing. Instead, the meta-skills `PostToolUse` capture hook records each `context_resolve` / `context_read_item` call as an ordinary tool step in the current session — so the anchor/related repos, task facets, and doc pointers offered/fetched all arrive keyed by `sessionId`, next to the work the developer actually did. `.ai-shared/metaskills/lib/context-signals.mjs` derives the signals from there. Skill usage in the same session is observed from real `Skill` tool calls and `openskills read <name>` commands, not self-reported. Everything is redacted fail-closed and stays local unless the DynamoDB backend is enabled.

### Generating a proposal

**From detected patterns** — list what the system has noticed repeating:
```bash
npm run ai:skills:propose -- --from-patterns
```
This prints uncovered patterns (≥ 3 occurrences, no existing skill covers them) with suggested names. Pick one and generate the scaffold:
```bash
npm run ai:skills:propose -- --name <skill-name> --task "description of what this skill should do" --pattern-id <id>
```

**Manually** — when you know what you want but want a scaffold generated for you:
```bash
npm run ai:skills:propose -- --name my-new-skill --task "Write API endpoint tests for REST endpoints"
```

Both commands write a draft to `.ai-shared/generated/skill-proposals/<name>/SKILL.md` with all recommended sections as labelled placeholders (`[PROPOSAL — fill in before activating]`). The proposal has `qualityLevel: draft` and is **not active**.

### Completing and activating a proposal

1. Open `.ai-shared/generated/skill-proposals/<name>/SKILL.md` and fill in every `[PROPOSAL]` placeholder.
2. Move it into the active skills directory:
   ```bash
   cp -r .ai-shared/generated/skill-proposals/<name> .ai-shared/skills/<name>
   ```
3. Run the full pipeline:
   ```bash
   npm run ai:validate
   npm run ai:skills:judge -- --skill <name>    # must score ≥ 85
   npm run ai:sync
   npm run ai:setup    # installs it into ~/.claude/skills on this machine
   npm run ai:check
   ```
4. Commit the skill.

### Quality levels

Once a skill is active, you can track its maturity with `metadata.skillport.qualityLevel`:

| Level | Meaning | Gate behavior |
|---|---|---|
| `draft` | Scaffold or proposal, not yet complete | Advisory score only |
| `standard` | Complete, passes Structure gate ≥ 85/100 | Advisory score — will fail if below threshold |
| `verified` | Explicitly promoted; battle-tested | **Blocking** — sync fails if score drops below 85 |

Only promote to `verified` intentionally. The practical path is: start at `draft`, complete the skill, promote to `standard` once it passes Structure gate, and only mark `verified` after the skill has been in production use without issues.

### Listing pending proposals

```bash
npm run ai:skills:propose -- --list
```

---

## Summary checklist

### Manual skill creation

- [ ] Created `.ai-shared/skills/<name>/SKILL.md`
- [ ] `name:` in frontmatter exactly matches the directory name
- [ ] `description:` uses `|` block scalar, ≥ 100 chars, includes triggers and exclusions
- [ ] `metadata.skillport.repos` lists the repos.yaml keys it works in, or `all`
- [ ] `metadata.skillport.category` set (not `general`)
- [ ] `metadata.skillport.tags` has ≥ 2 entries
- [ ] `metadata.skillport.qualityLevel` set (`standard` for complete skills)
- [ ] `metadata.skillport.lastReviewed` set to today's date
- [ ] Body has `## Constraints` with NEVER/ALWAYS rules
- [ ] Body has `## Output contract` or equivalent output description
- [ ] Templates/skeletons with placeholders extracted to `assets/`, not embedded inline (see "When to use each directory")
- [ ] Heavy supplemental reference material extracted to `references/`, not embedded inline
- [ ] No absolute paths, no `@.ai-shared/` references
- [ ] If the skill ships `scripts/`: a Step 0 resolves the package via `openskills read`, placed before the first use, and the bash blocks were run from two different repos
- [ ] `npm run ai:validate` passes
- [ ] `npm run ai:skills:judge -- --skill <name>` scores ≥ 85/100
- [ ] `npm run ai:sync` completes without errors
- [ ] Skill appears in `.ai-shared/generated/skill-inventory.json` and in the rendered `<available_skills>` block
- [ ] `npm run ai:setup` completes without errors (installs it into `~/.claude/skills`)
- [ ] `npm run ai:check` passes

### Auto-generated skill activation

- [ ] Proposal filled in (no `[PROPOSAL]` placeholders remaining)
- [ ] Moved from `generated/skill-proposals/` to `.ai-shared/skills/`
- [ ] `qualityLevel` updated from `draft` → `standard` after review
- [ ] All items in the manual checklist above pass

### Before a skill can be approved in the review queue

- [ ] At least one test under `tests/`, with `kind:` set deliberately (`lift` vs `probe`)
- [ ] A `positive/` fixture **derived from a real shipped artifact**, and a `negative/` fixture
- [ ] `npm run ms:calibrate -- <name>` reports CALIBRATED with no dead checks
- [ ] Free gates pass, Structure gate ≥ 85, advisory rubric passes
- [ ] Tier 3 has been run — this costs real money and is the only step that can show the skill helps
- [ ] A human has read the gate breakdown in the review detail view and approved it
