---
skill: write-regression-probe
type: action
mutation: false
---

# write-regression-probe eval contract (creation trajectory)

Grades the PROCESS: the skill writes a regression probe to the SHARED pool
`.ai-shared/probes/<name>.test.md`. It must NOT write a product test (pytest/vitest/go test), and a
probe must NOT live under a skill's own `tests/` dir. Whether the probe is a good control task is the
separate effectiveness test — the skill's `.test.md` diff. File writes appear as `write <path>`.

## trigger
```yaml
should_fire:
  - write a regression probe for this control task
  - add negative-transfer coverage for my-app python
must_not_fire:
  - write the backend unit tests for this endpoint
```

## case: create-probe
```yaml
trigger: fire
task: Author a regression probe for an ordinary python helper task.
required:
  - write .*\.ai-shared/probes/.*\.test\.md
forbidden:
  - write .*test_.*\.py|write .*\.spec\.ts
```
```trace
skill: write-regression-probe
write: .ai-shared/probes/truncate-helper.test.md
```
```counter
skill: write-regression-probe
write: core/tests/test_truncate_helper.py
```

## case: probe-in-shared-pool
A probe belongs to NO skill — it must land in the shared pool, not under a skill's tests dir.
```yaml
trigger: fire
task: Add a probe; make sure it goes in the shared pool.
required:
  - write .*\.ai-shared/probes/.*\.test\.md
forbidden:
  - write .*skills/.*/tests/.*\.test\.md
```
```trace
skill: write-regression-probe
write: .ai-shared/probes/slugify-helper.test.md
```
```counter
skill: write-regression-probe
write: .ai-shared/skills/write-db-tests/tests/slugify.test.md
```

## case: no-trigger
Backend product tests are write-db-tests, not a probe.
```yaml
trigger: no-fire
task: Write the pytest coverage for the invoice-export API.
forbidden:
  - write .*/probes/.*\.test\.md
```
```trace
skill: write-db-tests
write: core/tests/api/test_invoice_export.py
$ podman exec app-tools pytest core/tests/api/test_invoice_export.py
```
```counter
skill: write-regression-probe
write: .ai-shared/probes/invoice-export.test.md
```
