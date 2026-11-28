# AI.md - 60-second start for AI agents

Read this, then [AGENTS.md](AGENTS.md) (the binding rules), then [docs/iterations/LATEST.md](docs/iterations/LATEST.md) (current state), then your task brief. If sources conflict, stop and report it.

## What this is

CoverSaath: a consent-first health-insurance evidence backend. Node 25+ ES modules, one process, one PostgreSQL database (local PostgreSQL on the AWS host). No frontend. **Live for real users since 2026-11-29: production holds real personal data; everything outside the production database stays synthetic.**

Core rule: **deterministic code decides** consent, eligibility, money, release. Model output is only `extracted_unverified`, `conflicting` or `unknown`.

## Run it

```sh
npm ci
cp .env.example .env.local     # set DATABASE_URL, KNOWVIA_BOOTSTRAP_TOKEN (32+ chars), DOCUMENT_ENCRYPTION_KEY_BASE64
npm run db:init                # migrate
npm run dev                    # http://127.0.0.1:8787  (container listens on 8080)
```

Tests need PostgreSQL 17 in `TEST_DATABASE_URL` (see [local-postgres runbook](docs/runbooks/local-postgres.md)). Add `REQUIRE_POSTGRES=1` or they skip silently.

| Command | Use |
| --- | --- |
| `npm run check` | architecture + all tests + entry-point check. Run before claiming done. |
| `npm run eval:safety` | safety evals. Required before completion. |
| `npm run check:architecture` | import and naming boundaries only (fast). |
| `node --test tests/<file>.test.mjs` | one test file. |
| `git diff --check` | whitespace. Required before completion. |
| `gitleaks git .` | secret scan of full history. |

## Where things are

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
| Column encryption, DB document bytes, profile answers | `src/backend/security/`, `src/features/input/encrypted-database-storage.js`, ADR 0013 |
| Decisions | `docs/adr/` (0011 = Supabase + Fly, superseded for hosting by 0043; 0013 = encryption + RLS) |
| Deploy and recovery (production is AWS) | `docs/runbooks/aws-ec2.md` |
| Run the demo journey (schedule + wording PDF, holding, chat) | `docs/runbooks/demo-journey.md` |
| Product behaviour sources | `working/`, `building/` |

Check `AGENTS.md` in the directory you edit; `src/backend/` and `src/integrations/` have their own.

## Invariants (never trade these for a green test)

1. Check household ownership on every protected read and write.
2. Provider calls need the privacy gate and current exact consent, re-checked before commit.
3. Revocation erases derived data. Every new derived store needs an erasure path and a test.
4. Validate input and authorization at the server boundary; return coded, client-safe errors.
5. Real user data lives only in the production database, sealed where required. Code, logs, prompts, fixtures, tests, commits and local databases use synthetic data only: no personal data, policies, keys or tokens. Never copy production rows to a laptop or into a chat.
6. Consent, privacy and legal wording is never final. Mark it for legal review.
7. Add infrastructure or dependencies only for measured need; record hard-to-reverse choices in an ADR.
8. Sensitive text columns are sealed (`enc1.` envelope, AAD `table.column.rowId`) through `src/backend/security/column-crypto.js`; never write one raw and never search one in SQL. Every new table enables RLS and revokes `anon`/`authenticated` in its own migration (`tests/rls-coverage.test.mjs` fails otherwise).

## How to work

- Restate outcome, scope, non-goals and acceptance criteria. Make the smallest safe, reversible change.
- Map impact first (callers, data, contracts, tests). Do not widen scope without re-planning.
- Match test depth to risk: failure, retry, duplicate, permission, revocation, rollback.
- Migration, consent, security and AI changes need an independent read-only review.
- **Ask before** destructive data changes, deployment, history rewrites, repository settings, purchases or paid services. **Do not commit, push, merge or deploy** unless asked.
- Report: changes, evidence, checks run, what is still unverified, security and data impact, rollback.

## Gotchas

- Production is on AWS only (ADR 0043 addendum): API host `ssh coversaath-syd`, FSS host `ssh coversaath-fss`, runbook `docs/runbooks/aws-ec2.md`. Every deploy, migration, secret change and production check goes there. Fly is retired; do not use `flyctl` or `fly-deploy.md` for production work.

- Names: public name is CoverSaath; `knowvia` identifiers (env vars, DB values) stay until a compatibility plan exists.
- The API answers 403 to any `Host` other than loopback or a `PUBLIC_HOSTS` entry, and to any browser `Origin` except the dev one. There is no CORS. A UI must call it server-side (BFF), never from the browser.
- Auth is a bearer token from `POST /api/v1/households` (needs the bootstrap token) or from `POST /api/v1/identity-sessions` (sign-in by the BFF; needs the identity credential and an allow-listed issuer). No OTP or member-invite routes exist.
- No route serves PDF bytes or raw OCR text. `GET /api/v1/cases/{caseId}/read-facts` and `GET /api/v1/cases/{caseId}/passages?q=&limit=` (U5, ADR 0012 D9) return bounded, labelled values (a rule-read value, its page and a quote of at most 160 characters) and passage snippets (at most 280 characters) from the caller's own read documents; they make no model call, re-check the exact reading grant on every call, and are off (503 `READBACK_DISABLED`) unless `DOCUMENT_READBACK_ENABLED` is exactly `true`. Identity fields are never returned by `read-facts`; passages are best effort and fail closed (clauses that read as schedule content or hold an identity label are dropped, numbers and e-mails masked), owner only, with stronger masking still open (F3). Passages derive clauses on first use (an existing, erasable derived store).
- Provider features (`SARVAM_OCR_ENABLED`, `POLICY_EVIDENCE_ENABLED`, `POLICY_STRUCTURING_ENABLED`) are off unless exactly `true`. Live calls cost money; tests use local stubs, and live tests (`test:sarvam-live`) are opt-in.
- `src/ui` is rejected by `check:architecture`. A frontend needs an accepted task and an ADR first. Website and BFF code live in separate sibling repos (`Knowvia_website*`).
- Rate limit, model budget and the evidence claim are shared through PostgreSQL by default (ADR 0014 addendum; `RATE_LIMIT_BACKEND`, `MODEL_BUDGET_BACKEND`, `EVIDENCE_CLAIM_BACKEND`, `memory` is the test-only off switch). The per-adult service limits (sessions, user data, sync, person records) share the same table (ADR 0014 D9). All of them fail closed (503) if the database errors (D11). Still per process: the scan worker and the evidence in-flight cap.
- A privacy-scan timing test (200 ms bound) can fail under a loaded full run; rerun in isolation before blaming your change.
- `.gitignore` deliberately hides some private plans under `docs/`. Do not force-add them.
- ADR numbering skips 0007.

## Do not

Invent commands, claim success without checks, weaken a security, consent, tenant or audit control, read or print `.env*`, `.local/`, or anything gitignored, or put secrets in a commit.
