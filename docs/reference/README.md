# Reference (frozen)

Open a file here only when a task or a code comment cites it. Do not edit existing files. ADRs were deleted on 2026-12-03; read one with git show 95620e90fa9e4fa67479f89ef87dbc2e39517eb7:docs/reference/adr/<file>. Paths written inside these files are as of the 2026-12 cleanup and may name files that were removed; recover them with: git show 47cfdfa1b73310f4dfdfecf582577af468fc7bc5:<path> (tag pre-cleanup-2026-12, local until pushed).

- `architecture/data-lifecycle.md`: Data lifecycle: erasure, export and retention (S3)
- `architecture/data.md`: Data architecture
- `architecture/dpdp-purpose-registry.md`: DPDP field-to-purpose registry (spec)
- `architecture/privacy-gate-golden-corpus.md`: Privacy gate golden corpus, fuzzing and second detector (ADR 0017 D6)
- `architecture/processor-register.md`: Processor register
- `architecture/reviewer-security.md`: Reviewer and curator security (Block 3)
- `architecture/security.md`: Security, privacy and consent model
- `contracts/fss-handoff-v1.md`: FSS handoff v1 (ADR 0037, Proposed)
- `runbooks/alerts.md`: Runbook: metrics and alerts
- `runbooks/aws-ec2.md`: Runbook: AWS production (EC2)
- `runbooks/clamav.md`: Runbook: ClamAV for document scanning
- `runbooks/curated-sources.md`: Runbook: curated insurer sources
- `runbooks/db-roles.md`: Runbook: least-privilege database roles (S1)
- `runbooks/demo-journey.md`: Runbook: demo journey (P0): one household, one policy, two PDFs, grounded chat
- `runbooks/incident-response.md`: Runbook: personal data breach and incident response (S6)
- `runbooks/local-postgres.md`: Runbook: local PostgreSQL
- `runbooks/payments-test-mode.md`: Payments test mode (Razorpay, Rs 199)

## Kept because code comments cite them (review of the cleanup PR)
Migrations are append-only, so their comments keep the old paths. The files they cite live here, at the same path under `docs/reference/`:
- `docs/runbooks/migration-030-rollback.md` (migration 030) -> `docs/reference/runbooks/migration-030-rollback.md`
- `docs/runbooks/monitoring.md` (health-check workflow) -> `docs/reference/runbooks/monitoring.md`
- `docs/architecture/db-schema-review.md`, `docs/exec-plans/active/backend-ops.md`, `docs/runbooks/fly-deploy.md` (migrations 024, 035, 036, 039, 053) -> same names under `docs/reference/`
- `building/policy-parameters.md` (source label in `policy-parameter-registry.js`) -> `docs/reference/building/policy-parameters.md`
