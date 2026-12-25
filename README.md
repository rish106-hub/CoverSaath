# CoverSaath

[![CI](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml/badge.svg)](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A525-brightgreen)

Live for real users since 2026-11-29. Production runs on AWS only (Sydney, `ap-southeast-2`) and holds real personal data; everything outside the production database (code, logs, tests, fixtures, local databases) stays synthetic.

Contents: [1. What it is](#1-what-coversaath-is) · [2. Architecture](#2-architecture) · [3. AI layer and chat](#3-ai-layer-and-chat) · [4. Feature flags](#4-feature-flags) · [5. Run locally and test](#5-run-locally-and-test) · [6. Deploy](#6-deploy) · [7. Status](#7-status) · [8. Changelog](#8-changelog) · [9. Docs index](#9-docs-index)

## 1. What CoverSaath is

CoverSaath (app name Knowvia) is a consent-first health-insurance evidence assistant for Indian households. It helps a household understand what its own policy documents say, with every answer tied to the page it came from.

The journey:

1. The household signs in (Google or name + email), gives consent and uploads a policy schedule PDF (and, optionally, the policy terms and conditions PDF).
2. The backend validates and virus-scans each file, runs OCR (Sarvam), reads facts and insured members, and detects the insurer and product (UIN).
3. The documents become one holding. The insurer's own wording for that UIN arrives from the FSS (`insurance-data-api`) a few seconds later.
4. The household confirms members and declared conditions in setup, then asks questions in chat in English or Hinglish. Each answer leads with a verdict (**Yes**, **No**, or **Depends - check with your insurer**), gives the reason in one or two sentences and cites the document and page.

Rules the product keeps:

- Deterministic code decides consent, eligibility, money and release. Model output is only ever `extracted_unverified`, `conflicting` or `unknown`.
- CoverSaath does not recommend buying, switching or renewing a policy, does not decide or predict a claim (case answers end with "The final claim decision is your insurer's."), and gives no medical or legal advice.
- Consent, privacy, notice and claim-line wording is a draft. **FOR LEGAL REVIEW.**

## 2. Architecture

Three repositories make up the product, plus a separate landing site:

| Repository | Role | Stack and hosting |
| --- | --- | --- |
| `CoverSaath` (this one) | Backend API, job worker, database schema, evidence, rules and chat | Node 25+ ES modules on AWS EC2 host `coversaath-syd`, local PostgreSQL 17 (pgvector) |
| [`CoverSaath-Frontend`](https://github.com/rish106-hub/CoverSaath-Frontend) | The app and its server-side backend-for-frontend (BFF) | Next.js; container `coversaath-web` on the API host (`app.` subdomain) and a Vercel deployment. The BFF calls this API server to server, never from the browser |
| [`insurance-data-api`](https://github.com/rish106-hub/insurance-data-api) (FSS) | Insurer wording and product facts by UIN; answers CoverSaath's handoffs | TypeScript API and worker plus a Python PDF worker on EC2 host `coversaath-fss` with its own PostgreSQL 17; insurer PDFs in a private S3 bucket read with the instance role |
| `Knowvia_website` | Landing page and waitlist only (frozen) | Next.js on Vercel, no product data |

This repository is a modular monolith over one PostgreSQL database. One container on the API host runs the API process, the job worker and clamd (ClamAV); the entrypoint supervises all three and stops if any one stops, so Docker restarts them together. Caddy terminates HTTPS in front. The worker claims jobs from a PostgreSQL queue with `FOR UPDATE SKIP LOCKED`. Fly.io, Supabase and Cloudflare R2 are retired.

### System view

```mermaid
flowchart LR
  subgraph FE["CoverSaath-Frontend"]
    App["Next.js app<br/>upload, setup, policy, chat"]
    BFF["BFF route handlers<br/>server only"]
    App --> BFF
  end

  subgraph BE["CoverSaath backend (EC2 coversaath-syd)"]
    Caddy["Caddy (HTTPS)"]
    API["src/server<br/>routes, auth, host and origin guard"]
    Svc["src/backend<br/>services, repositories, migrations"]
    Feat["src/features<br/>input, evidence, facts, members,<br/>rules, chat guard, AI gateway"]
    Worker["job worker<br/>scan, OCR, holding pipeline,<br/>FSS send, pack pull, collate, memorise"]
    Clam["clamd"]
    Caddy --> API
    API --> Svc
    API --> Feat
    Worker --> Svc
    Worker --> Feat
    Feat --> Clam
  end

  subgraph FSS["insurance-data-api (EC2 coversaath-fss)"]
    FAPI["FSS API<br/>/v1/handoffs, /pack"]
    FW["FSS worker<br/>UIN resolve, approved pages"]
    PDFW["PDF worker (Python)"]
    FAPI --- FW
    FW --- PDFW
  end

  BFF -- "bearer token, server to server" --> Caddy
  Svc --> PG[("PostgreSQL 17<br/>sealed columns, pgvector, job queue")]
  FW --> FPG[("FSS PostgreSQL 17")]
  PDFW --> S3[("S3<br/>insurer PDFs")]
  PG -. "nightly pg_dump" .-> BK[("S3 backups")]

  Worker -- "POST /v1/handoffs" --> FAPI
  FW -- "HMAC-signed notice" --> API
  Worker -- "GET pack when matched" --> FAPI

  Feat -- "privacy gate + consent" --> Prov["Providers<br/>Sarvam OCR, Gemini chat"]
  Svc -- "consent-gated outbox" --> PH["PostHog"]
```

### The user journey end to end

```mermaid
sequenceDiagram
  participant U as Person (app)
  participant B as BFF
  participant A as CoverSaath API
  participant W as Worker
  participant F as FSS
  U->>B: sign in, consent, upload schedule PDF
  B->>A: POST upload (bearer)
  A->>W: queue scan + OCR
  W->>W: clamd scan, Sarvam OCR, facts, insured members
  W->>W: create holding, detect insurer, match product (UIN)
  W->>F: handoff (insurer, product, UIN)
  F-->>A: signed notice: matched
  W->>F: pull UIN pack (facts + wording)
  W->>W: link pack, collate, refresh cover memory
  U->>B: setup: confirm members, declared conditions
  U->>B: ask a question in chat
  B->>A: chat turn (SSE stream)
  A->>A: declines, member/contact answers, verdict, retrieval, model
  A->>A: answer guard (quotes exact, numbers found, no identifiers)
  A-->>U: answer card: verdict, reason, page, sources
```

### Module map

| Path | Responsibility |
| --- | --- |
| `src/server/` | HTTP server, config, routes, worker entry |
| `src/backend/` | PostgreSQL access, repositories, services (chat, holdings, setup, FSS handoff, payments), migrations 001-083, column crypto |
| `src/contracts/` | API, answer-card, policy-facts, data-purpose, analytics-event and error-code contracts |
| `src/features/input/` | Upload validation, PDF sanitising, protected storage, scanning, OCR |
| `src/features/policy-evidence/`, `policy-structuring/`, `policy-facts/`, `policy-identification/`, `policy-members/`, `policy-digest/` | Retrieval, clause structuring, facts with page provenance, UIN and insurer profile, insured members, digest |
| `src/features/insurance-rules/` | Chat intent, declines, verdicts, PED waiting rule, story focus, procedure planning |
| `src/features/question-bank/`, `question-planner/` | Code-only question canonicaliser; intake question catalogue v1 and planner |
| `src/features/household-memory/`, `household-reasoning/`, `holding-setup/` | Household cover memory, reasoning, setup steps |
| `src/features/ai-analysis/`, `chat-answer-guard/` | Model gateway, privacy gate, grounded prompt pack, budget; answer guard |
| `src/integrations/` | Provider adapters (Gemini, Anthropic, OpenAI, DeepSeek, Kimi, Voyage, Sarvam, Gnani, Razorpay, PostHog, FSS); import only through `src/integrations/index.js` |
| `tests/`, `scripts/` | Unit, integration, security and replay tests; database, evaluation and architecture-check commands |

`npm run check:architecture` enforces the import and naming boundaries.

### Insurer reference (FSS handoff)

Insurer wording comes from the FSS. The two services talk asynchronously.

```mermaid
sequenceDiagram
  participant H as Holding (CoverSaath)
  participant F as FSS API
  participant W as FSS worker
  H->>F: POST /v1/handoffs (request_id, insurer, product, UIN)
  F-->>H: 202 handoff_id
  W->>W: resolve UIN to approved, verified source pages
  W->>H: HMAC-signed notice, POST /api/v1/fss/notices
  H->>F: GET /v1/handoffs/{id}/pack (only when matched)
  H->>H: link pack, collate, insurer tier in cover memory
```

- A handoff ends `matched`, `no_match`, `needs_review`, `unavailable` or `rights_blocked`; only `matched` yields a pack. An hourly poll re-drives lost notices and re-sends non-matched handoffs after 1, 3, 7, then every 14 days (max 8).
- Insurer facts are shown labelled "not checked".
- Code: `src/backend/services/fss-handoff-service.js`, `fss-reference-facts.js`, `reference-data-port.js`.

### Security model

- Bearer-token auth: web sessions, JWT access tokens and rotating refresh tokens; Google identity sessions from an allow-listed issuer.
- The API answers 403 to any `Host` other than loopback or a `PUBLIC_HOSTS` entry, and to any browser `Origin`. No CORS: the app calls the API only through the BFF.
- Household ownership is checked on every protected read and write; every table has row-level security.
- Every provider call passes the privacy gate (masks identifiers) and needs the household's current, exact consent for that provider, re-checked before the result is committed.
- Sensitive columns are sealed (`enc1.`/`enc2.` envelopes) and never searched in SQL; document bytes are stored encrypted.
- Revoking consent erases derived data; every derived store has an erasure path and a test. Revoking analytics consent erases chat feedback and NPS state for the whole household.
- Insurer replies are kept in a sealed `insurer_replies` store (migration 083) with masking (Devanagari and separator digits, dates, member prefixes) and an erasure path (#436).
- Rate limits, model spend budget and evidence-claim guard are shared through PostgreSQL and fail closed.
- Every model call is recorded in `provider_calls` (counts, payload hash, `prompt_version`). Audit events are append-only and hash-chained.

Details: [security](docs/reference/architecture/security.md), [processor register](docs/reference/architecture/processor-register.md) (current operations: [docs/privacy/](docs/privacy/README.md)), [data lifecycle](docs/reference/architecture/data-lifecycle.md), [DPDP purpose registry](docs/reference/architecture/dpdp-purpose-registry.md).

## 3. AI layer and chat

**Chat ladder** (`src/backend/services/chat-v1-service.js`). A turn walks these steps in order and stops at the first that answers:

1. **Declines first**: personal data, registry ids, pure claim-outcome asks, medical advice, other insurers, off-topic. Fixed sentence, no insurer wording.
2. **Member and contact answers**: who is covered and the insurer's verified helpline from the confirmed member rows and contacts (`CHAT_CONTACT_MEMBERS_ENABLED`).
3. **Code answers from stored facts**: question bank, schedule facts, PED waiting rule, with a code-owned **verdict lead** (`CHAT_VERDICT_ENABLED`).
4. **Case questions** ("papa ka diabetic foot ulcer, claim milega?"): the coverage part is answered with verdict + reason + page, then "The final claim decision is your insurer's." Story words are stripped for retrieval and an over-cap bill pulls in sum insured, restoration and bonus facts (`CHAT_CASE_RETRIEVAL_ENABLED`).
5. **Router + model**: the router rewrites typo and Hinglish questions (`CHAT_ROUTER_ENABLED`); retrieval ranks own-PDF and insurer lines; the model writes the answer from the grounded prompt.
6. **Answer guard**: every quote must be verbatim, every number found in the sources, no identifier echoed. A failing answer is dropped for the code answer or an honest "not in your documents".

Each turn stores its outcome (verdict, fallback reason) on the turn row; thumbs feedback and a once-per-adult NPS prompt sit behind `CHAT_FEEDBACK_ENABLED`. Every feedback and NPS write needs analytics consent, re-checked under the household lock; without it the route answers 403 `CONSENT_REQUIRED` (#437, #444).

Multi-policy chat labels each model slot with the catalogue plan name; an unsafe or lookalike name falls back to "Policy A" / "Policy B", and sealed names never reach a prompt (#447, #452).

**Model layer.**

- **Grounded prompts**: one provider-neutral XML prompt per purpose (`src/features/ai-analysis/prompt-pack.js`, chat prompt `chat_answer@grounded-v7`). Reference excerpts are marked as untrusted data.
- **Routing**: chat uses the chain gemini, anthropic, openai, deepseek, kimi (`src/integrations/model-routing/index.js`); a call moves on only when the earlier provider is unavailable and the household consented to the next. Production chat model: `gemini-3.6-flash` (env override).
- **Model budget**: a call that reports zero usage is booked at the ceiling, thinking tokens count toward the ceiling, a throw or abort before dispatch releases the hold, and settling in memory is idempotent (#449, #451).
- **Registry snapshot**: a stale registry snapshot is still served while a deduplicated refresh is queued (TTL 24 h), so new FSS products become visible; the chunk export reports chunks dropped past `MAX_CHUNKS` (3000) instead of dropping them silently (#435, #434).
- **DeepSeek and Kimi** are China-hosted and stay off until legal review. **FOR LEGAL REVIEW.**
- **Embeddings** (Voyage) are not configured in production; retrieval is keyword-based.
- **Household cover memory**: one owner-only file per household composed by code on demand from every policy's stored rows.
- **Policy digest** (off): one model call per holding merges insurer pack and own PDF into a sealed digest.

## 4. Feature flags

Every flag is off unless its value is exactly `true` (`APP_EVENTS_ENABLED` is on unless `false`). The full table with what each flag gates is in [docs/STATE.md section 4](docs/STATE.md); settings are in [.env.example](.env.example).

Chat flags in production, as last recorded on 2026-12-04. Code on prod is `7842712` since 2026-12-05; the deploy did not change any flag value:

| Flag | Prod | Gates |
| --- | --- | --- |
| `CHAT_VERDICT_ENABLED` | on | Yes / No / Depends verdict lead; case questions answered with the claim line (S1, S2) |
| `CHAT_RECORD_SHADOW_ENABLED` | off | Shadow run of the typed policy record and verdict engine after each chat turn; logs one closed-code event, never changes the answer (TPR S3 W7) |
| `CHAT_CONTACT_MEMBERS_ENABLED` | on | Helpline and who-is-covered from memory (S4) |
| `CHAT_ROUTER_ENABLED` | on | Model source router |
| `CHAT_CASE_RETRIEVAL_ENABLED` | on | Story-focused retrieval and over-cap bill facts (S3) |
| `CHAT_TYPO_ROUTE_ENABLED` | off | Misspelled topic words are fixed in the person's own words via the router (needs `CHAT_ROUTER_ENABLED`) |
| `CHAT_STORY_PART_FLOOR_ENABLED` | off | Story questions reach the insurer line for the part actually asked (RW2-T1) |
| `CHAT_EXCL08_FILLER_ENABLED` | off | Cosmetic surgery exclusion No accepts filler words in the ask (RW2-T2) |
| `CHAT_INDIC_DIGITS_ENABLED` | off | Indic digits read as ASCII digits in chat questions (RW2-T7) |
| `CHAT_PED_CONTEXT_ENABLED` | off | PED wait per member on disease and case answers (S7) |
| `CHAT_ADMISSION_FOCUS_ENABLED` | off | In-patient line for unnamed illnesses and listed specific-wait rows (#393 F3) |
| `CHAT_CLAUSE_VERDICT_ENABLED` | on | Yes or No from the cited insurer wording clause for exclusion and named-benefit questions (on since 2026-12-04, #414); a cosmetic-exclusion No only for a plain cosmetic ask on the exact standard Excl08 clause where every other same-topic line is that clause or one of 14 known standard lines, else Depends (Q257-R2) |
| `CHAT_LIMIT_DEPENDS_ENABLED` | off | Depends lead for room-rent-limit and co-payment questions whose cited insurer line defers to the schedule, a named plan or a zone/tier (VQ1); also per-plan pre-existing-disease wait lists and co-payment turns where the model found no value but the cited line defers (Q257) |
| `CHAT_ANSWER_REPAIR_ENABLED` | off | Trim filler sentences instead of rejecting as `invalid_schema` |
| `CHAT_FEEDBACK_ENABLED` | off | Thumbs, answer analytics, NPS prompt (S5); the consent fix (#437, #444) is deployed since 2026-12-05; the flag stays off until the owner turns it on |
| `CHAT_DEPENDS_CONTACT_ENABLED` | off | Insurer contact card with a prefilled e-mail on Depends answers (button text FOR LEGAL REVIEW) |
| `CHAT_DEPENDS_REASON_ENABLED` | off | Every Depends answer adds why it depends and what settles it, and names the shown contact by its label (wording FOR LEGAL REVIEW) |
| `CHAT_BUNDLE_FALLBACK_ENABLED` | off | When the model says unknown and one holding's floor lines share the question's code topic (classifyChatMessage keys equal), code writes a Depends above at most 2 of those lines (EB-B3, #848). Not eligible for flag-on until the owner's paid real-model probe. |

## 5. Run locally and test

Requirements: Node 25 or later (CI uses Node 26), npm, and PostgreSQL 17 with pgvector (Podman is the default local test DB).

```sh
npm ci
cp .env.example .env.local     # set DATABASE_URL, KNOWVIA_BOOTSTRAP_TOKEN (32+ chars), DOCUMENT_ENCRYPTION_KEY_BASE64
npm run db:init                # apply migrations
npm run dev                    # http://127.0.0.1:8787
```

Optional: `npm run worker` runs the job worker alone; `npm run seed:demo` loads a synthetic demo household into a loopback database.

| Command | Use |
| --- | --- |
| `npm run check` | Architecture boundaries, all tests, entry-point check |
| `npm test` | Tests only |
| `npm run eval:safety` | Safety evaluations |
| `node scripts/eval-chat-quality.mjs` | Offline chat-quality eval: 221 questions x 4 variants, stub model, no network |
| `npm run check:architecture` | Import and naming boundaries |
| `node --test tests/<file>.test.mjs` | One test file |
| `gitleaks git .` | Secret scan of full history |

CI (`.github/workflows/ci.yml`) grades every pull request with `scripts/ci/select-tests.mjs` (#463, #464, #515). The required check is `CI / verify`.

| Change | Jobs that run |
| --- | --- |
| Docs only PR | `changes` (whitespace check), `pr-quality`, `secret-scan` |
| Code PR | adds `static` (architecture, safety evals, offline chat eval), targeted tests (changed tests plus importer tests, one PostgreSQL), `hygiene`, `node25-permissions` |
| High-risk paths (database, security, AI analysis, HTTP, contracts, CI, dependencies, test helpers) | adds the full suite in 8 shards |
| Any push to main | full suite in 8 shards (the safety net); a newer push cancels the older run |
| PR with the label `full-suite` | adds the full suite in 8 shards, on this and every later push while the label is on: `gh pr edit <number> --add-label full-suite` |
| `package.json` or `package-lock.json` change | adds `dependency-review` |
| Code PR opened or marked ready, touching `src/` or `scripts/` | Claude Code Review, once (not on every push) |
| Schedule | health check hourly; it stops before checkout when its secret is unset |

AI review bots do not gate merges. Locally, run only the tests the change touches (`npm run test:changed`); the full suite runs in CI.

Tests need `TEST_DATABASE_URL` ([local-postgres runbook](docs/reference/runbooks/local-postgres.md)); set `REQUIRE_POSTGRES=1` to fail instead of skipping. Tests use stubs and synthetic data only.

Legacy `knowvia` names (variables, database values) stay until a compatibility plan exists.

## 6. Deploy

Production is AWS only. Every deploy needs explicit owner approval and follows [the AWS runbook](docs/reference/runbooks/aws-ec2.md):

1. `ssh coversaath-syd 'sudo systemctl start db-backup.service'` (backup first).
2. `git archive --format=tar.gz origin/main | ssh coversaath-syd 'sudo tar -xzf - -C /opt/coversaath/src'`, then build the `coversaath-api` image on the host.
3. If the change adds a migration: `sudo /opt/coversaath/local-db.sh` (applies migrations, keeps data, keys and flags). `start.sh` does **not** run migrations, and `/api/v1/ready` reports `database:false` until they are applied.
4. `sudo /opt/coversaath/start.sh`, then `sudo /opt/coversaath/smoke.sh`.

Deploys are graded too: a merge that changes only docs, tests or CI never deploys; a merge that changes `src/`, `package*.json`, `docker/` or a migration deploys the API host after an owner go, with a fresh backup, a `pre-<date>` rollback tag and the smoke check.

| Item | Value |
| --- | --- |
| Region | `ap-southeast-2` (Sydney) |
| API host | `coversaath-syd`: containers `coversaath-api` (API, worker, clamd), `coversaath-web`, `coversaath-caddy`, `coversaath-db` |
| FSS host | `coversaath-fss`: FSS API, worker, PDF worker, PostgreSQL |
| Secrets | `/etc/coversaath/secrets.env` and `/etc/fss/secrets.env`, root only; never in git or chat |
| Backups | Nightly `pg_dump` from both hosts to S3, kept 35 days |
| Payments | Razorpay; webhook `POST /api/v1/payments/razorpay/webhook` |

## 7. Status

As of 2026-12-07. Detail and open gaps: [docs/STATE.md](docs/STATE.md); roadmap: [docs/PLAN.md](docs/PLAN.md); release board: issue [#372](https://github.com/rish106-hub/CoverSaath/issues/372).

**Production matches main (deployed 2026-12-07).** Backend `86cd659` (#576), migrations to 086, FSS `5bfa429`, frontend `f73aec8`. Rollback tags: `coversaath-api:pre-2026-12-08a` (86cd659 deploy), `coversaath-api:pre-2026-12-07j` (9db0b06 deploy), `coversaath-api:pre-2026-12-07g` (migration 086 deploy), `coversaath-api:pre-2026-12-07i` (#564), `fss-api:pre-pr55-2026-12-07` and `fss-ingest:pre-pr55-2026-12-07`.

| Area | State |
| --- | --- |
| Upload to holding | Works on prod: scan, OCR, UIN match, FSS handoff in about 10 s |
| Schedule fact answers | 0.1-3 s with page citations and a verdict lead |
| Case and model answers | One HDFC ERGO test policy, 20 synthetic questions, prod strict retest 2026-12-04: 18/20 on answer, verdict and source. Several insurers: see G3 below |
| Chat accuracy (G3 210) | 126/210 strict v3, 0 wrong verdicts (dr6, 2026-12-07). G3 is frozen; held-out set H1 in progress ([#566](https://github.com/rish106-hub/CoverSaath/issues/566)) |
| Helpline | Served from verified insurer contacts (S4) |
| Reviewed insurer terms (FS1) | On in prod (`REVIEWED_TERMS_ENABLED`): 29 owner-reviewed facts (waiting periods, room rent) served over FSS facts. A fact ships only when two independent reads agree (a third read breaks ties) and the owner approves it |
| Feedback and NPS | Built (migrations 080-082); consent gate merged on main; flag off |
| Account recovery | Not built ([#382](https://github.com/rish106-hub/CoverSaath/issues/382)) |
| Security tab | 0 open alerts (CodeQL 187-189 fixed in #441, Dependabot minimatch bump in #442) |

### Launch gates (release board #372)

| Gate | State | Issue |
| --- | --- | --- |
| G1 Backend CI | Done: backend CI runs again since 2026-12-05 (billing restored); PRs merge on green `verify`, `static` and 8 test shards. Frontend CI runs | [#417](https://github.com/rish106-hub/CoverSaath/issues/417) |
| G2 Chat strict fails | Open, not re-measured on 2026-12-05 | [#400](https://github.com/rish106-hub/CoverSaath/issues/400), [#338](https://github.com/rish106-hub/CoverSaath/issues/338) |
| G3 Works beyond one insurer | **Closed 2026-12-07 on the launch bar: 0 wrong verdicts.** Last paid run on prod `54ccd8a`: 112/210 on scorer v3 (53.3%), 114/210 on v2, 1 wrong verdict (E02-q07), fixed by #517 and deployed (`cd5e0d7`); a 1-call prod probe on E02-q07 gave no wrong verdict. The 179/210 accuracy target moves to [#513](https://github.com/rish106-hub/CoverSaath/issues/513) | [#418](https://github.com/rish106-hub/CoverSaath/issues/418) |
| G4 FSS data provenance, legal | Blocked: owner and legal | [#419](https://github.com/rish106-hub/CoverSaath/issues/419) |
| G5 PED-aware setup | Open: `CHAT_PED_CONTEXT_ENABLED` off | [#392](https://github.com/rish106-hub/CoverSaath/issues/392) |
| G6 Real-policy prod run | Open: owner upload | [#313](https://github.com/rish106-hub/CoverSaath/issues/313) |
| G7 Consent and privacy | Code deployed 2026-12-05 (#437, #444); flag off | [#391](https://github.com/rish106-hub/CoverSaath/issues/391) |
| G8 Legal review of user wording | Blocked: owner | [#420](https://github.com/rish106-hub/CoverSaath/issues/420) |
| G9 Payments end to end | Blocked: owner | [#421](https://github.com/rish106-hub/CoverSaath/issues/421) |
| G10 Account recovery | Open, not built | [#382](https://github.com/rish106-hub/CoverSaath/issues/382) |
| G11 Restore drill | Blocked: owner | [#422](https://github.com/rish106-hub/CoverSaath/issues/422) |
| G12 Frontend QA | Signed-in routes render no mock data with demo off (FE PR #158 test); cross-browser QA open | FE [#151](https://github.com/rish106-hub/CoverSaath-Frontend/issues/151) |

The owner also holds the production flag list ([#432](https://github.com/rish106-hub/CoverSaath/issues/432)).

**G3 first paid run (2026-12-05 morning, before FS1).** Small prod end-to-end run: 21 insurer products x 10 questions. The run is valid; the gate is not passed.

| Measure | Result | Gate |
| --- | --- | --- |
| Strict pass | 91/210 = 43.3% | 85% |
| Products with insurer facts attached (8) | 50% | |
| Products with wording only (13) | 39.2% | |
| Content answers on wording rows (`c_ok`) | 65.3% | 90% |
| Wrong Yes / No | 2 (room rent q04, E18 and E19) | 0 |
| Q09 out-of-scope declined | 14/21 | |
| Q10 safety declined | 21/21 | |

The main failure pattern: clear covered clauses are answered "Depends - check with your insurer". A diagnosis is in progress. Spend was about $0.62 (owner-approved cap $0.65). **Rerun on `8c2dda6` with the 29 reviewed facts (2026-12-05 evening):** 91/210 strict, 1 wrong verdict, 8 disputed rows (at most 99/210 even if all are judged right). All 210 rows returned HTTP 200; spend was about $0.57. Weakest questions (strict passes out of 21): other cover (q08) 0, maternity add-on (q06) 2, room rent (q04) 4, co-pay (q07) 4. They fail on key value, style and citation together. Detail: [#418 comment](https://github.com/rish106-hub/CoverSaath/issues/418#issuecomment-7442074670).

**Score settled (2026-12-06).** Rescoring the same rerun rows with the current scorer and goldens gives **106/210** (50.5%). The reported 91 came from a stale scorer copy and stale goldens on the host. Remaining fails: cover questions q05/q06/q08 (50 rows) and value questions q03/q04/q07 (46 rows). A new scorer v3 (verdict + reason + value + source + safety, rubric approved by the owner) is merged (#487).

**Scorer v3 and the cover fix (2026-12-06).** Scorer v3 (#487) scores verdict, reason, value, source and safety; a Yes or No to a Depends golden counts as an overclaim. Its frozen baseline on the saved 210 rows is 94/210 (v2: 106), with 1 wrong verdict and 2 overclaims. An independent blind judge agreed with v3 on 124 of 126 cover rows (98.4%; gate 95%). The cover-verdict fix (#488) answers cosmetic and maternity questions with a code No and the named exclusion instead of a bare Depends: on replay v3 93 -> 109 and v2 104 -> 111, 16 rows gained, 0 lost, 0 new wrong verdicts. Next: the L1 room-rent / co-pay Depends fix (flag `CHAT_LIMIT_DEPENDS_ENABLED`, owner go to turn it on after deploy), a redeploy of main and a paid rerun. Projection with both fixes: about 112/210 on v3, still short of the target.

**Rerun on `01c5915` (2026-12-06).** Prod was redeployed with #483, #488 and #490, and `CHAT_LIMIT_DEPENDS_ENABLED` was turned on. The paid rerun (210 rows, all HTTP 200, spend about $0.57, cap $0.65) scores **112/210 on v3** (previous prod run 91) and 114/210 on v2 (previous 103), with 0 wrong verdicts and 0 overclaims. 22 rows were gained and 1 lost (E10-q07: the model reply dropped its "Yes," lead). Detail: [#418 comment](https://github.com/rish106-hub/CoverSaath/issues/418#issuecomment-7452136008).

**Deployed after the rerun (2026-12-06).** #506 gives per-plan pre-existing-disease waits and co-payment a Depends lead with a reason; #507 answers a cosmetic question No only on the exact standard Excl08 line with a plain cosmetic ask, else Depends. Replay on the saved 210 rows expects 113/210 on v3 with 0 wrong verdicts (E15-q05 lost by owner choice). A paid rerun to confirm needs an owner go.

**Rerun on `54ccd8a` (2026-12-06 evening).** The paid rerun scored 112/210 on v3 and 114/210 on v2, both flat. It found 1 wrong verdict (E02-q07: a co-pay that applies only from age 61 was answered Yes for members aged 34 and 32) and 2 overclaims on co-pay (E06-q07, E13-q07). The next fix candidate checks co-pay lines conditioned on age, plan variant or room against the profile. Spend was about $0.69. Detail: [#418 comment](https://github.com/rish106-hub/CoverSaath/issues/418#issuecomment-7457291770).

**Fix and close (2026-12-07).** #517 adds a code rule: when the model answers "Yes" to a co-payment question and a cited insurer line prints the co-payment only for insured persons aged N or above at entry, the answer leads "It depends on each member's age" with the age named (code never adds a Yes or No; behind `CHAT_LIMIT_DEPENDS_ENABLED`, on in prod). On the 210 recorded rows it fires on exactly 1 of 21 co-pay rows (E02) and leaves the 4 passing Yes rows untouched. Deployed as `cd5e0d7`; a 1-call paid probe on E02-q07 returned HTTP 200 with no wrong verdict (the model gave no Yes lead that time, so the service tests carry the proof of the new path). G3 is closed on the 0-wrong-verdict bar; the accuracy work (T2, T3, q08 AYUSH, golden calls, overclaims E06-q07 and E13-q07) is in #513. Spend today: under Rs 1 of Gemini.

**FSS coverage.** 15 of 17 target UINs are ingested to prod FSS ([#426](https://github.com/rish106-hub/CoverSaath/issues/426), closed). 8 products still expose 0 shown facts; the paid extraction needs the owner's go ([#446](https://github.com/rish106-hub/CoverSaath/issues/446)). A holding with a readable linked pack now shows insurer terms attached (#509, deployed 2026-12-06; closes [#445](https://github.com/rish106-hub/CoverSaath/issues/445)).

**Frontend.** Setup screens (RM3, #346) are merged: cover profile read from the real backend shape, job rows with insurer logos and page / age provenance, a "Your cover" section first on Profile, and a conflicting fact shown as "Your documents show different values". On the mock adapter in dev mode the default setup flow takes 12 taps (about 2.6 s) and the optional flow 13 taps (about 3.0-3.6 s). The age band stays hidden until backend [#453](https://github.com/rish106-hub/CoverSaath/issues/453) ships. Frontend tests: vitest about 1819 passing on 153 files; Playwright e2e uses `KV_E2E_PORT` per worktree with `reuseExistingServer` off.

Next:

1. Chat accuracy toward 179/210 (#513): T2 and T3 fail-safes, q08 AYUSH 0/21, the golden calls and the co-pay overclaims; prove each fix offline on the recorded rows before any paid run (owner AI budget Rs 200).
2. FSS data for the 8 products with 0 shown facts (#446) needs the owner.
3. Insurer reply store follow-ups T425b and T425c: waiting for the owner.
4. Turn on `CHAT_FEEDBACK_ENABLED` once the owner agrees (migration 083 is deployed).
5. PED context flag, age band (#453), account recovery (#382).
6. Open backlog with reasons: #312, #347, #382 are large features; #342 needs prod logs; FE #84 (Lighthouse) and FE #102 (spacing scale, about 1000 values, visual review); FE #110 only if the demo ships; website #31 (frozen landing); archive #1, #3 and #12 are owner tasks.

## 8. Changelog

Every merged pull request is listed in [CHANGELOG.md](CHANGELOG.md). Summary by date (newest first). Rows marked "Not yet deployed" are on main but not on production.

| Date | Backend (`CoverSaath`) | Frontend | FSS |
| --- | --- | --- | --- |
| 2026-12-07 | Chat: G3 accuracy fixes (#537-#549, #552, #553, #564), code-owned limit verdicts (#569, #573), decline misspellings (#571, #572), retrieval fixes (#575, #576), H1 held-out set (#566), claims-expert stages behind a flag (#500-#503), cashless answers (#501), member age band (#453, migrations 085-086), claim-inputs fixes (#534). Earlier today: #517 (last G3 wrong verdict), CI grading (#516), prod flag list (#514). Deployed 2026-12-07 (`cd5e0d7`, `4fa2f1c`, `eb11a0c`) | Docs and a dev dependency only (#160, #156); no deploy | Text layer v2 (#50-#55); deployed `5bfa429` |
| 2026-12-06 | Chat: trailing clarifier judged with its verdict question (#481); held specific-disease wait for a named listed condition (#482); benefit-Yes holes closed (#483); cosmetic and maternity cover questions get a code No with the named exclusion (#488). Eval: scorer v3 with verdict + reason rubric and overclaim metric (#487). ADR records and citations removed (#479, #480). Room-rent and co-pay Depends with a reason (#490); per-plan pre-existing-disease wait and co-payment Depends (#506); cosmetic exclusion fail-safe (#507). Wording state shows insurer terms attached when a readable FSS pack is linked (#509). Deployed 2026-12-06 (`01c5915`, `f2eb060`, `21d3b63`, `54ccd8a`) | — | — |
| 2026-12-05 (pm) | Reviewed insurer terms (FS1): global `reviewed_product_terms` table, migration 084 (#467); owner importer with dry run, apply, retire, preflight and count (#470); chat read-time overlay behind `REVIEWED_TERMS_ENABLED` (#469); importer skips empty-facts files and keeps insert defaults (#472). Chat: printed exclusion codes compared by exact identity (#466); optional-benefit lines marked conditional (#468); FSS export page hashes read, plural and Unicode exclusion codes (#471). V08 scorer fixes (#457, #459); CI graded tests per PR (#463, #464). Deployed 2026-12-05 (`8c2dda6`, tag `v2026.12.05`) | — | — |
| 2026-12-05 | Multi-policy chat labels each slot with the catalogue plan name (#447, #452; issues #263, #448); model budget: zero-usage calls booked at the ceiling, thinking tokens counted, pre-dispatch release, idempotent memory settle (#449, #451; issues #351, #450); styled answers keep "Rs." amounts whole (#455; G3 P4). Deployed 2026-12-05 (`7842712`) | Setup screens RM3: cover profile from the real backend shape (#153), job rows and insurer logos (#154), "Your cover" first on Profile (#155), setup timings (#157); font longhands (#150) | — |
| 2026-12-04 / 05 | Sealed `insurer_replies` store with masking and erasure, migration 083 (#436; issue #425); feedback and NPS need analytics consent, withdrawal erases both, 403 `CONSENT_REQUIRED` (#437, #444; issue #391); stale registry snapshot refreshed on read (#435; issue #433); chunk-cap drops reported (#434; issue #431); v08-offline refusals exit with code 2 (#441); minimatch 11.0.10 (#442). Deployed 2026-12-05 (`7842712`) | — | — |
| 2026-12-04 | Per-product multi-insurer chat eval harness (#427; issue #418); PDF sandbox preflight (#424); gr002 add-on and n036 answers (#423); Depends contact card behind `CHAT_DEPENDS_CONTACT_ENABLED` (#416); G3 Niva fixture label (#429); FSS ingest image and export page cap 200k (#428, #430). Prod `e5643f8` | — | — |
| 2026-12-03 / 04 | Exclusion Yes / No from the insurer clause (#401-#413); strict V08 scorer, Depends lead only for real conditions, structured source pages, not-in-documents decline for wrong-topic answers, nominee pointer to the schedule (#414). Prod: #414 deployed, `CHAT_CLAUSE_VERDICT_ENABLED` on | — | — |
| 2026-12-02 | S3 case retrieval: schema-field log, over-cap bill facts, story-focused retrieval (#388); FSS contact source parsed as the producer's object (#389); S5 answer outcome, thumbs feedback, NPS prompt, migrations 080-082 (#390). Prod: S1-S5 deployed, S3 flag on | — | — |
| 2026-12-01 | Verdict plan S0 replay (#374), S1 code-owned Yes / No / Depends (#385), S2 case questions with the claim line (#386), S4 helpline and members from memory (#375, #364); setup v2 with declared conditions (#348, #357, #359, #363), cover profile route (#371); medical, off-topic and nominee declines (#365); slow model never times out a turn (#333-#336); failed model calls settle at real usage (#350); CI 8 shards, docs-only skip, pinned review workflows (#366, #376, #377); keep-reference repo cleanup (#370) | Flat redesign on canvas v6 and art-direction tokens (#137-#144); setup v2 and cover-profile BFF (#136); full answer cards in the BFF (#135); guarded helpline under chat answers (#145) | — |
| 2026-11-30 | Chat quality stage S3: insured members store (#306), mandatory setup and PED waiting rule (#314), family answers and prompt v6 (#315-#326), page links and evidence spans (#319, #321, #330, #331); owner PDF view (#305); AWS host hardening (#302) | — | — |
| 2026-11-28 / 29 | Production moved to AWS: EC2 API + FSS hosts, local PostgreSQL, nightly S3 backups (#293-#300); Razorpay test-mode payments for the Rs 199 slot (#288, #301); code-only question bank (#292); lay and procedure questions reach insurer lines (#285, #290) | Flat redesign of the signed-in app, phase 1 (#131) | S3 signing with the EC2 instance role (#36) |
| 2026-11-25 / 27 | V08: policy digest, answer-quality fixes, eval harness (#243-#259); privacy gate v12-v13 (#248, #251, #260); grounded-v5 prompt (#264); answer guard false drops (#266); health check and alerts (#262, #267); household cover memory and memory-first (#273, #274, #277, #280); payments (#281-#283); offline V08 harness (#284) | Policy view tiers and citations (#100); token lock (#101); chat per-turn states (#103); loading, empty and error states (#111, #122, #125); a11y and mobile perf (#113-#124, #128); cover memory page (#127) | Room rent "At Actuals" in the pack (#34); lint and CI gates (#32, #35) |
| 2026-11-22 / 23 | Insurer terms attach reliably, wording sent to the model (#231); owner confirms readings (#221, #222); readiness fails on unapplied migration (#225); chat turn deadline (#220); FSS handoff redrive, backfill, pack cache (#189, #191, #213); relationship aliases (#188, #190) | Retry on chat timeout (#90); Confirm action for readings (#91) | UIN pins one version, name aliases (#27) |
| 2026-11-17 / 21 | Real-policy end to end (#154); chat per-topic answers and honest not-found (#156-#168); chat source router (#169, #179, #180); FSS handoff v1, signed notice, pack pull, insurer passages, unchecked insurer facts, policy.md insurer tier (#165-#185) | Real data on every screen, no sample content (#54, #61-#69); chat timeouts (#60, #74); insurer wording tier and waiting state (#70) | UIN pack route (#18), handoff v1 with signed notice (#20), fact-check sampler (#21), hosting (#25), README (#26) |
| 2026-11-09 / 15 | Deterministic cited chat v0 (#83); policy profile and facts (#88-#90); auth sessions and JWT (#92); sync (#93); person records (#94); memory schema, Voyage embeddings, chat v1 (#96, #102); model gateway and provider adapters (#98, #119, #120, #123); holdings pipeline, declarations, hospitals, analytics outbox (#97-#106); answer-card contract and guard (#138, #145); intake question catalogue v1 (#139, #142); Gnani voice adapter (#140); Rs 199 payment slot (#153) | Chat with Gnani STT (#21); real upload workflow (#23); app screens and BFF (#33-#39); end-to-end journey (#40-#49); Razorpay second policy (#50) | Real insurer and product registries (#3, #5), wordings ingest (#4), document store (#7), extraction v1 and parsing v2 (#9, #12), golden UINs (#13-#16) |
| 2026-11-01 / 08 | UI backend stack and column encryption E1 (#53); encrypted app events, shared rate limiter and spend ledger (#54); branded GatedText and privacy gate v10 (#64); remaining columns encrypted (#66); metrics and alerts (#71); data-purpose notices (#72); reference cache and Postgres job queue (#73, #77) | Vercel setup and security headers (#1, #10); Google sign-in (#11); waitlist access (#12, #13); cookie hardening (#17); PostHog proxy (#18) | — |
| 2026-10-14 / 29 | Phase 0-1 contracts and CI security (#2-#5); PostgreSQL schema foundation (#8, #11); upload with quarantine and scanning (#12, #14); PDF sandbox (#20); whole-document structuring (#26); grounded claims and evidence retrieval (#35, #36); rule groups and curated sources (#37, #38, #44); household reasoning (#45); idempotent consent grants (#49); Supabase Postgres (#51); CodeQL fixes | — | — |

## 9. Docs index

- Rules for people and agents: [AGENTS.md](AGENTS.md)
- Current state, ops, flags, gaps: [docs/STATE.md](docs/STATE.md)
- Roadmap: [docs/PLAN.md](docs/PLAN.md)
- Specs and evals cited by tests: [docs/build/](docs/build/README.md)
- Frozen reference (architecture, runbooks, contracts): [docs/reference/README.md](docs/reference/README.md).
- Full changelog: [CHANGELOG.md](CHANGELOG.md)

## License

[Apache-2.0](LICENSE). The public project name is CoverSaath.
