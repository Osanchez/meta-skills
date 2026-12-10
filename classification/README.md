# Session Classification

How the meta-skills pipeline classifies an agent session. This folder owns the definition; nothing
here depends on the context MCP.

## The core idea: three orthogonal axes

A session is not one label. It answers three independent questions at once, and mixing them into a
single list is what makes classification feel hard. Keep them apart and it gets simple:

| Axis | Question | Example | Derived from |
|---|---|---|---|
| **repos** | *Where* did the work happen? | `web-app` (+ `go-services`) | file paths touched |
| **workType** | *What kind* of work was it? | `bugfix` | the **shape** of the session |
| **featureAreas** | *Which* subsystem(s)? | `database/schema` | paths + commands (vocabulary) |

"What kind" and "which area" are independent: you can **fix a bug in** report views, **add a feature
to** report views, or **write tests for** report views. Same area, three different work-types. That
independence is the whole reason they are separate axes rather than one flat tag list.

## Why each axis reads different evidence

This is the key insight, and the reason `workType` has its own detector instead of another keyword
list:

- **repos** and **featureAreas** are *vocabulary* matches — keywords from `session-taxonomy.yaml`
  matched against the transcript text (file paths + shell commands).
- **workType** is **not** vocabulary. A "question" and a "bug fix" can mention the same words; what
  separates them is the *shape* of the session — reads vs writes, files created vs edited, whether
  tests ran, whether the tools were ops tools. `classifyWorkType` reads that shape:

  | Work type | Shape that identifies it |
  |---|---|
  | `investigation` | almost all reads, no file writes (the "question" case) |
  | `ops` | ops tooling (systemctl/docker/compose), no source edits — checked first, because ops sessions often write nothing |
  | `test` | the majority of written files are tests (`*.test.*`, `test_*.py`, `tests/`) |
  | `docs` | the majority of written files are `.md` |
  | `feature` | files are **created** (`Write`) — new modules |
  | `bugfix` | files are **edited** (`Edit`) — changes to existing code |
  | `refactor` | only when the transcript says so (rename/extract/cleanup) — otherwise a change is indistinguishable from a bug fix |

  Every result carries a `confidence` and the concrete `signals` behind it, so a weak guess is
  visible as one rather than presented as fact.

## Axis 3 is a shallow hierarchy, not a flat list

`featureAreas` are mostly flat top-level areas, one per real component boundary. `subAreas` refine
an area only where the sub-divisions are genuine FACETS of one component (not separate components).

The rule of thumb, learned by getting it wrong first: **separate components are separate areas; a
sub-area is only for facets of a single component.** So a message queue and a bulk data pipeline
are two areas (they are two services), and cloud platforms are their own area rather than a depth
level of networking.

- **networking** — flat. DNS, proxies, load balancers, firewalls, TLS and transport-level work.
- **cloud** — cloud platforms and infrastructure-as-code (AWS, Azure, GCP, Terraform, Kubernetes).
- **messaging** — message buses, queues, webhooks and event streams.
- **data-pipeline** — separate area. Bulk ingestion, ETL and batch import are a different concern
  from messaging between services.
- **database** → `schema` (migrations/models) · `performance` (partitions, query plans). These ARE
  facets of one component, so the two sub-areas stay.
- flat areas: `ui`, `api`, `access-control`, `integration`, `jobs`, `secrets`, `reporting`,
  `devtools-tooling`

A session can match several areas — real work spans them — so areas are ranked by hit count and
capped. A sub-area may match on its own strong signal (`alter column`) even when the parent's generic
keyword (`schema`) never appears.

## Files

- **`session-taxonomy.yaml`** — the vocabulary and thresholds. Data only. This is the file to edit
  when adding an area, a sub-area, or tuning a work-type rule. It is **session-specific and free to
  evolve** — deliberately separate from `.ai-shared/context/spec-taxonomy.yaml`, which classifies
  spec *docs* and is frozen v1. Docs and sessions are different populations.
- **`classify.mjs`** — `classifySession(session)` → `{ repos, workType, featureAreas }`, plus the
  per-axis functions `classifyWorkType`, `classifyFeatureAreas`.

## Usage

```js
import { classifySession } from './classification/classify.mjs';

const c = classifySession(session);
// c.repos        -> { anchor: 'web-app', related: ['go-services'] }
// c.workType     -> { type: 'bugfix', confidence: 0.55, signals: ['edits to existing files'] }
// c.featureAreas -> [ { area: 'database', subArea: 'schema', hits: 3, matched: [...] } ]
```

## Known limits

Vocabulary matching is heuristic — it classifies a session by the words in its transcript, not by
understanding it, so an unusually-phrased task can be mislabelled. `feature` vs `bugfix` is the
softest call (create-vs-edit is a proxy, not proof), which is why those carry the lowest confidence.
Treat low-confidence results as hints, and tune `session-taxonomy.yaml` when a real pattern is
consistently missed rather than special-casing it in code.
