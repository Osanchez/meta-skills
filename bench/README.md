# bench — measurement instruments

The CLIs behind most `ms:*` npm scripts. They read the captured session corpus and the skill
library. Tier-3 results (lift, regression, contract, routing) are written under
`state/bench-results/`, not here.

| Script | npm | What it answers |
|---|---|---|
| `calibrate-case.mjs` | `ms:calibrate` | Does a skill test discriminate a known-good from a known-bad fixture? |
| `run-skill-test.mjs`, `run-skill-regression.mjs` | *(spawned by `lib/tier3-runner.mjs`)* | Tier-3 lift and negative-transfer runs. |
| `calibrate-motifs.mjs` | `ms:calibrate:motifs` | What the motif threshold can honestly claim, plus the labelling worklist and the ADVISORY mutation-phase instrument. |
| `calibrate-strategies.mjs` | `ms:calibrate:strategies` | Re-scores every cohesion strategy against whatever labels exist now. |
| `mine-mutation-patterns.mjs` | `ms:patterns` | Recurring product-domain mutation patterns, as candidate records. States evidence; grants no eligibility. |
| `autodraft-dryrun.mjs` | `ms:autodraft:dryrun` | Which layer refuses each cluster, and whether anything would be auto-drafted. |
| `build-atlas.mjs`, `calibrate-atlas.mjs` | `ms:atlas`, `ms:calibrate:atlas` | The session **subject** map and its precision/recall against self-labelled eval runs. |
| `tune-similarity.mjs`, `summarise-windows.mjs`, `symbol-kinds.mjs` | `ms:tune`, `ms:summarise`, `ms:symbols` | Similarity sweeps, window summaries, symbol-kind stats. |
| `lib/` | — | Shared by the above and by `web/routes/`: test discovery, spec hashing, scoring, the harness contract, worktrees, cost confirmation. |
