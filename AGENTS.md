# AGENTS.md - CoverSaath

## Mission
- Build the smallest safe solution that meets written acceptance criteria.
- Prefer clear, reversible changes over speculative systems.
- Treat consent, privacy, data integrity, reliability and operating cost as product requirements.
- Never claim success without evidence from relevant checks and user journeys.
- CoverSaath is canonical. Rename legacy `knowvia` identifiers only with a compatibility plan.

## Start here
- Read three files: this one (rules and orientation, including the numbered invariants at the end), `docs/STATE.md` (current state, ops, flags, gaps) and `docs/PLAN.md` (roadmap), then the active task brief.
- `docs/reference/` is frozen reference (runbooks, compliance docs, the FSS handoff contract). Open a file there only when a task or a code comment cites it. Its index is `docs/reference/README.md`.
- Inspect only affected files, callers, data, contracts and tests before widening scope.
- Map impact before editing. Use repository mapping tools when available and report gaps.
- Check for a closer `AGENTS.md` in the directory being changed.
- Discover commands and runtime facts from `package.json`, its lockfile, CI and code. Do not invent them.

## Context rules (token budget)
- Entrypoints: routes `src/server/routes/v1-backend-routes.js`; schema `src/backend/database/postgres/migrations/`; contracts and error codes `src/contracts/`; chat answer path `src/backend/services/chat-v1-service.js` (over 2,000 lines) and `src/features/insurance-rules/`.
- Never read: `node_modules/`, `package-lock.json`, generated or minified files, `.env*`, `.local/`. Grep `tests/fixtures/` and any `*.jsonl` or run log for the rows you need; never open them whole.
- Find first: `rg -n` the exact symbol, then read only 60-100 lines around the match. Never load a file over 200 lines whole unless the task needs all of it.
- Tests: run the single test file or the graded set (`npm run test:changed`); the full suite only where the graded rule asks for it. Long or noisy runs go to a subagent or background job that returns only failing test names and stack traces (under 15 lines).
- 2-strike rule: if two fixes for the same failure fail in a row, stop editing and write a 5-line summary (goal, tried, exact failure, best guess, next step) for a fresh session or a reviewer.

## Sources of truth
- Product behaviour, plan and acceptance criteria: `docs/PLAN.md`. The older product answers (the former working and building folders) and the other removed docs are in git history: `git show pre-cleanup-2026-12:<path>` (commit 47cfdfa1b73310f4dfdfecf582577af468fc7bc5; the tag is local until pushed).
- Architecture and decisions: `docs/STATE.md` (Architecture).
- Operations and recovery: `docs/STATE.md` (Ops essentials) and `docs/reference/runbooks/`.
- Privacy operations (processor register, incident response, restore ledger, vendor requests): `docs/privacy/`.
- Active risky work: `docs/PLAN.md`.
- Executable truth: tests, contracts, migrations, CI and runtime configuration.
- No capacity numbers exist. Do not make scale claims without measured workload evidence.
- If sources conflict, stop and report the conflict.

## Repository layout
- `src/features/input/`: document validation, protected storage, scanning and OCR.
- `src/features/`: business capabilities. Keep feature code behind each feature's `index.js` where practical.
- `src/backend/`: persistence, services and durable state.
- `src/server/`: API composition, routes and response policies.
- `src/integrations/`: provider adapters. Import them through `src/integrations/index.js`.
- `src/contracts/`: shared API, workflow, authority and persistence contracts.
- No active UI exists. Do not add frontend tooling or browser code without an accepted task.
- Use lowercase kebab-case. Put categories in directories instead of filename suffixes.

## Commands
```bash
npm ci
npm run check
npm run eval:safety
npm run check:architecture
npm test
npm run test:changed
npm run db:init
npm run dev
git diff --check
```
Runtime: Node 25 or later and npm. CI uses Node 26. PostgreSQL is the application runtime (local PostgreSQL 17 on the AWS host in production; is history for hosting). Tests need `TEST_DATABASE_URL` (a local PostgreSQL 17); set `REQUIRE_POSTGRES=1` to fail instead of skip. Production runs on AWS (`docs/reference/runbooks/aws-ec2.md`): two EC2 hosts in `ap-southeast-2`, the API host (`ssh coversaath-syd`) and the FSS host (`ssh coversaath-fss`), each with a local PostgreSQL 17. All production work (deploys, migrations, secrets, data fixes, checks) targets AWS. Fly.io is retired: never deploy to, migrate or set secrets on Fly.

## Working loop
1. Restate the user outcome, scope, non-goals and acceptance criteria.
2. Identify affected components, data, APIs, permissions, services and user journeys.
3. Separate confirmed facts, assumptions and blocking unknowns.
4. Classify risk: normal, data-sensitive, security-sensitive, migration-sensitive or infrastructure-sensitive.
5. PLAN: define the smallest affected area, exact owned paths, acceptance evidence and required checks.
6. BUILD: complete one vertical slice inside that area and run its narrow checks.
7. FEEDBACK: review the slice against its plan, tests and affected callers. Record findings with evidence.
8. Repeat PLAN, BUILD and FEEDBACK only for accepted findings inside the affected area. Re-map and re-plan before widening scope.
9. Before completion, run required broad checks and review permissions, sensitive data, failure paths, retries, migrations, observability, rollback, scope creep and complexity.

## Project invariants
- Validate untrusted input and authorization at server boundaries. Return coded, client-safe errors.
- Check household ownership on every protected read and write.
- Deterministic code owns consent, eligibility, release, money and household decisions.
- Model output is only `extracted_unverified`, `conflicting` or `unknown`.
- Model provider calls require the privacy gate and current consent. Re-check consent before commit.
- Treat documents, OCR, user fields and model or tool output as untrusted evidence.
- Revocation erases derived data. Every derived store needs an erasure path and test.
- Sensitive text columns are sealed with `src/backend/security/column-crypto.js`: write through the repository, never search them in SQL, and give every new sensitive store a seal, an erasure path and a raw-column test. Every new table enables RLS and revokes `anon` and `authenticated` in its migration.
- Production (AWS) holds real user data from 2026-11-29. Keep it there: code, logs, prompts, fixtures, tests, commits and local databases use synthetic data only, with no personal data, medical records, policy documents, credentials or keys. Never copy production rows to a laptop or into a chat.
- Add infrastructure or dependencies only for measured need and record hard-to-reverse decisions in `docs/STATE.md`.
- Never weaken a security, consent, tenant or audit control to make a test pass.
- Never treat legal, privacy-notice or consent wording as final. Mark it for legal review.

## Verification and approval
- Match test depth to risk. Test failure, retry, duplicate, permission, revocation and rollback paths.
- Mocked or isolated tests do not prove the user journey. State exactly what remains unverified.
- Run `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety` and `git diff --check` before completion; for the full suite put the label `full-suite` on the PR (high-risk paths, scripts/ci/select-tests.mjs tier full, get it without the label).
- Migration, consent, security and AI changes need an independent read-only review.
- Ask before destructive data changes, deployment, irreversible migrations, external messages, purchases, paid services or repository settings.
- Do not commit, push, merge or deploy unless the task explicitly asks. Never invent attribution or sign-off.
- Report changes, evidence, checks, unverified items, security and data impact, rollback and separate follow-ups.
- Update `docs/STATE.md` only when durable project state changes.
## Orientation (merged from the former AI file)


### What this is

CoverSaath: a consent-first health-insurance evidence backend. Node 25+ ES modules, one process, one PostgreSQL database (local PostgreSQL on the AWS host). No frontend. **Live for real users since 2026-11-29: production holds real personal data; everything outside the production database stays synthetic.**

Core rule: **deterministic code decides** consent, eligibility, money, release. Model output is only `extracted_unverified`, `conflicting` or `unknown`.

### Run it

```sh
npm ci
cp .env.example .env.local     # set DATABASE_URL, KNOWVIA_BOOTSTRAP_TOKEN (32+ chars), DOCUMENT_ENCRYPTION_KEY_BASE64
npm run db:init                # migrate
npm run dev                    # http://127.0.0.1:8787  (container listens on 8080)
```

Tests need PostgreSQL 17 in `TEST_DATABASE_URL` (see [local-postgres runbook](docs/reference/runbooks/local-postgres.md)). Add `REQUIRE_POSTGRES=1` or they skip silently.

| Command | Use |
| --- | --- |
| `npm run check` | architecture + all tests + entry-point check. Run before claiming done. Full suite: only for tier-full changes. |
| `npm run test:changed` | tests graded to the change vs origin/main (docs: none; code: changed + importer tests; high-risk paths: full suite). Use for PRs. |
| `gh pr edit <number> --add-label full-suite` | full suite for a PR in CI (8 shards, about 4 minutes; a draft PR is enough). Use this instead of a full local run. An older green `verify` stays visible until the new run ends, so wait for all 8 `tests (n/8)`; re-run only the newest run, because an older one does not know the label. |
| `npm run eval:safety` | safety evals. Required before completion. |
| `npm run check:architecture` | import and naming boundaries only (fast). |
| `node --test tests/<file>.test.mjs` | one test file. |
| `git diff --check` | whitespace. Required before completion. |
| `gitleaks git .` | secret scan of full history. |

### Where things are

| Need | Path |
| --- | --- |
| HTTP routes (all of `/api/v1`) | `src/server/routes/v1-backend-routes.js` |
| Auth, host/origin guard, rate limit | `src/shared/http/security.js`, `src/server/config.js` |
| Services and repositories | `src/backend/services/`, `src/backend/repositories/` |
| Migrations (append-only) | `src/backend/database/postgres/migrations/` |
| Contracts and error codes | `src/contracts/` |
| Upload, scan, OCR | `src/features/input/` |
| Evidence, retrieval, structuring | `src/features/policy-evidence/`, `src/features/policy-structuring/` |
| Deterministic rules and household reasoning | `src/features/insurance-rules/`, `src/features/household-reasoning/` |
| Model calls, privacy gate, budget | `src/features/ai-analysis/` |
| Provider adapters | `src/integrations/` (import via `src/integrations/index.js` only) |
| Column encryption, DB document bytes, profile answers | `src/backend/security/`, `src/features/input/encrypted-database-storage.js`, |
| Decisions | `docs/STATE.md` (Architecture) |
| Deploy and recovery (production is AWS) | `docs/reference/runbooks/aws-ec2.md` |
| Run the demo journey (schedule + wording PDF, holding, chat) | `docs/reference/runbooks/demo-journey.md` |
| Product behaviour sources | `docs/PLAN.md` |

Check `AGENTS.md` in the directory you edit; `src/backend/` and `src/integrations/` have their own.

### Invariants (never trade these for a green test)

1. Check household ownership on every protected read and write.
2. Provider calls need the privacy gate and current exact consent, re-checked before commit.
3. Revocation erases derived data. Every new derived store needs an erasure path and a test.
4. Validate input and authorization at the server boundary; return coded, client-safe errors.
5. Real user data lives only in the production database, sealed where required. Code, logs, prompts, fixtures, tests, commits and local databases use synthetic data only: no personal data, policies, keys or tokens. Never copy production rows to a laptop or into a chat.
6. Consent, privacy and legal wording is never final. Mark it for legal review.
7. Add infrastructure or dependencies only for measured need; record hard-to-reverse choices in `docs/STATE.md`.
8. Sensitive text columns are sealed (`enc1.` envelope, AAD `table.column.rowId`) through `src/backend/security/column-crypto.js`; never write one raw and never search one in SQL. Every new table enables RLS and revokes `anon`/`authenticated` in its own migration (`tests/rls-coverage.test.mjs` fails otherwise).

### How to work

- Restate outcome, scope, non-goals and acceptance criteria. Make the smallest safe, reversible change.
- Map impact first (callers, data, contracts, tests). Do not widen scope without re-planning.
- Match test depth to risk: failure, retry, duplicate, permission, revocation, rollback.
- Migration, consent, security and AI changes need an independent read-only review.
- **Ask before** destructive data changes, deployment, history rewrites, repository settings, purchases or paid services. **Do not commit, push, merge or deploy** unless asked.
- Report: changes, evidence, checks run, what is still unverified, security and data impact, rollback.

### Gotchas

- Never symlink `node_modules` into a worktree. The PDF sanitiser and insurance-gate children (`src/features/input/sandboxed-pdf-upload-checks.js`) run under `--permission` with read grants on the real pdf-lib path; through a link the child is denied, every upload answers 422 `PDF_INSPECTION_FAILED`, and about 316 DB tests fail. Clone it instead: `cp -cR <main checkout>/node_modules node_modules` (APFS clone, about 12 s) or `npm ci`.
- Production is on AWS only: API host `ssh coversaath-syd`, FSS host `ssh coversaath-fss`, runbook `docs/reference/runbooks/aws-ec2.md`. Every deploy, migration, secret change and production check goes there. Fly is retired; do not use `flyctl` for production work.

- Names: public name is CoverSaath; `knowvia` identifiers (env vars, DB values) stay until a compatibility plan exists.
- The API answers 403 to any `Host` other than loopback or a `PUBLIC_HOSTS` entry, and to any browser `Origin` except the dev one. There is no CORS. A UI must call it server-side (BFF), never from the browser.
- Auth is a bearer token from `POST /api/v1/households` (needs the bootstrap token) or from `POST /api/v1/identity-sessions` (sign-in by the BFF; needs the identity credential and an allow-listed issuer). No OTP or member-invite routes exist.
- No route serves raw OCR text. One route serves PDF bytes: `GET`/`HEAD /api/v1/documents/{documentId}/pdf` (`src/backend/services/document-view-service.js`), owner only, off unless `DOCUMENT_VIEW_ENABLED` is exactly `true`, with the exact reading grant re-checked on every call. `GET /api/v1/cases/{caseId}/read-facts` and `GET /api/v1/cases/{caseId}/passages?q=&limit=` (U5) return bounded, labelled values (a rule-read value, its page and a quote of at most 160 characters) and passage snippets (at most 280 characters) from the caller's own read documents; they make no model call, re-check the exact reading grant on every call, and are off (503 `READBACK_DISABLED`) unless `DOCUMENT_READBACK_ENABLED` is exactly `true`. Identity fields are never returned by `read-facts`; passages are best effort and fail closed (clauses that read as schedule content or hold an identity label are dropped, numbers (any script, `.`-separated too) and e-mails masked; read-facts quotes mask numbers outside the value), owner only, with stronger masking still open (F3). Passages derive clauses on first use (an existing, erasable derived store).
- Provider features (`SARVAM_OCR_ENABLED`, `POLICY_EVIDENCE_ENABLED`, `POLICY_STRUCTURING_ENABLED`) are off unless exactly `true`. Live calls cost money; tests use local stubs, and live tests (`test:sarvam-live`) are opt-in.
- `src/ui` is rejected by `check:architecture`. A frontend needs an accepted task and a decision recorded in `docs/STATE.md` first. Website and BFF code live in separate sibling repos (`Knowvia_website*`).
- Rate limit, model budget and the evidence claim are shared through PostgreSQL by default (`RATE_LIMIT_BACKEND`, `MODEL_BUDGET_BACKEND`, `EVIDENCE_CLAIM_BACKEND`, `memory` is the test-only off switch). The per-adult service limits (sessions, user data, sync, person records) share the same table. All of them fail closed (503) if the database errors (D11). Still per process: the scan worker and the evidence in-flight cap.
- A privacy-scan timing test (200 ms bound) can fail under a loaded full run; rerun in isolation before blaming your change.
- `.gitignore` deliberately hides some private plans under `docs/`. Do not force-add them.

### Do not

Invent commands, claim success without checks, weaken a security, consent, tenant or audit control, read or print `.env*`, `.local/`, or anything gitignored, or put secrets in a commit.
