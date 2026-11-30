# CoverSaath

[![CI](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml/badge.svg)](https://github.com/rish106-hub/CoverSaath/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A525-brightgreen)

Live for real users from 2026-11-29. Production runs on AWS only (Sydney, `ap-southeast-2`) and holds real personal data; everything outside the production database (code, logs, tests, fixtures, local databases) stays synthetic.

**AI agent working in this repo? Read [AI.md](AI.md) first**, then [AGENTS.md](AGENTS.md).

## 1. What CoverSaath is

CoverSaath is a consent-first health-insurance evidence assistant for Indian households. It helps a household understand what its own policy documents say, with every answer tied to the page it came from.

The journey:

1. The household uploads a policy schedule PDF and the policy terms and conditions (wording) PDF.
2. The backend validates and scans each file, runs OCR (Sarvam), and structures the text into clauses and facts.
3. The documents become one holding, with the schedule and the wording linked to it.
4. The household asks questions in chat. Each answer carries a verbatim quote plus the document and page it came from. When the documents do not say, the answer is "unknown".

Chat works without any model API key: with no provider configured it falls back to deterministic clause search over the household's own documents.

Rules the product keeps:

- Deterministic code decides consent, eligibility, money and release. Model output is only ever `extracted_unverified`, `conflicting` or `unknown`.
- CoverSaath does not recommend buying, switching or renewing a policy, does not predict claim outcomes, and gives no medical or legal advice.
- Consent, privacy and notice wording is a draft. **FOR LEGAL REVIEW.**

## 2. Architecture

Three repositories make up the product, plus a separate landing site:

| Repository | Role | Stack and hosting |
| --- | --- | --- |
| `CoverSaath` (this one) | Backend API, job worker, database schema, evidence, rules and chat | Node 25+ ES modules on one AWS EC2 host (`coversaath-syd`) with a local PostgreSQL 17 (pgvector) |
| [`CoverSaath-Frontend`](https://github.com/rish106-hub/CoverSaath-Frontend) | The app and its server-side backend-for-frontend (BFF) | Next.js 16 on Vercel; the BFF calls this API server to server, never from the browser |
| [`insurance-data-api`](https://github.com/rish106-hub/insurance-data-api) (FSS) | Insurer wording and product facts by UIN; answers CoverSaath's handoffs | TypeScript API and worker plus a Python PDF worker on a second AWS EC2 host (`coversaath-fss`) with its own local PostgreSQL 17; insurer PDFs in a private S3 bucket |
| `Knowvia_website` | Landing page and waitlist only | Next.js on Vercel (no product data) |

This repository is a modular monolith over one PostgreSQL database. One container on the API host runs the API process, the job worker and clamd (ClamAV); the entrypoint supervises all three and stops if any one stops, so Docker restarts them together. Caddy terminates HTTPS in front of it. The worker claims jobs from a Postgres queue with `FOR UPDATE SKIP LOCKED`. Fly.io, Supabase and Cloudflare R2 are no longer used (see section 6).

### System view (all three repositories)

```mermaid
flowchart LR
  subgraph FE["CoverSaath-Frontend (Vercel)"]
    App["Next.js app<br/>policy page, chat, confirm"]
    BFF["BFF route handlers<br/>server only, 5 s timeout"]
    App --> BFF
  end

  subgraph BE["CoverSaath backend (AWS EC2: coversaath-syd)"]
    API["src/server<br/>routes, auth, host and origin guard"]
    Svc["src/backend<br/>services, repositories"]
    Feat["src/features<br/>input, evidence, rules, chat guard"]
    Worker["job worker<br/>scan, OCR, holding pipeline,<br/>FSS send, pack pull, collate, memorise"]
    Clam["clamd"]
    API --> Svc
    API --> Feat
    Worker --> Svc
    Worker --> Feat
    Feat --> Clam
  end

  subgraph FSS["insurance-data-api (AWS EC2: coversaath-fss)"]
    FAPI["FSS API<br/>/v1/handoffs, /pack"]
    FW["FSS worker<br/>UIN resolve, approved pages"]
    PDFW["PDF worker (Python)"]
    FAPI --- FW
    FW --- PDFW
  end

  BFF -- "bearer token, server to server" --> API
  Svc --> PG[("PostgreSQL 17 on the API host<br/>encrypted columns, pgvector, job queue")]
  FW --> FPG[("FSS PostgreSQL 17 on the FSS host")]
  PDFW --> R2[("S3 bucket<br/>insurer PDFs")]

  Worker -- "POST /v1/handoffs" --> FAPI
  FW -- "HMAC-signed notice" --> API
  Worker -- "GET pack when matched" --> FAPI

  Feat -- "privacy gate + consent" --> Prov["Model and OCR providers<br/>Sarvam OCR, Gemini chat,<br/>Voyage embed (not configured)"]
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
  W->>W: clamd scan, Sarvam OCR, structure clauses, read facts
  W->>W: create holding, match product (UIN)
  W->>F: handoff (insurer, product, UIN)
  W-->>A: holding status ready (own document only)
  F-->>A: signed notice: matched
  W->>F: pull UIN pack (facts + wording)
  W->>W: link pack, collate, insurer tier in policy.md
  Note over A,W: insurer terms land about 5-11 s after ready,<br/>until then the holding reports wordingReason "pending"
  U->>B: ask a question in chat
  B->>A: chat turn (SSE stream)
  A->>A: facts, own clauses, insurer lines, then model or deterministic answer
  A->>A: answer guard (quotes exact, numbers found, no identifiers)
  A-->>U: answer card with page and source tier
```

### Module map

| Path | Responsibility |
| --- | --- |
| `src/server/` | HTTP server, config, routes (`routes/v1-backend-routes.js` and the chat, holdings and data-lifecycle route files), worker entry |
| `src/backend/` | PostgreSQL access, repositories, services, migrations |
| `src/contracts/` | API, workflow, authority, persistence and data-purpose contracts |
| `src/features/input/` | Upload validation, protected storage, scanning, OCR |
| `src/features/policy-evidence/`, `policy-structuring/`, `policy-facts/`, `policy-identification/` | Evidence retrieval, clause structuring, facts with page provenance, UIN and insurer profile |
| `src/features/insurance-rules/`, `household-reasoning/`, `coverage-analysis/`, `decision-catalogue/`, `insurer-detection/` | Deterministic rules, collation, household reasoning, catalogue, insurer detection |
| `src/features/ai-analysis/` | Model gateway, privacy gate, grounded prompt pack, budget, chat runtime |
| `src/integrations/` | Provider adapters; import only through `src/integrations/index.js` |
| `src/shared/` | Framework-free HTTP helpers (security headers, host and origin check, rate limiter) |
| `tests/`, `scripts/` | Unit, integration, security and journey tests; database, evaluation and architecture-check commands |

`npm run check:architecture` enforces the import and naming boundaries.

### Insurer reference (FSS handoff)

Insurer wording comes from a separate service, the FSS (`insurance-data-api`, hosted on Fly as `knowvia-fss`). The two talk asynchronously ([ADR 0037](docs/adr/0037-fss-async-handoff.md)). One exception (ADR 0037 addendum, proposed): a chat question that needs the insurer's wording, asked before the pack lands, nudges the handoff jobs and waits up to 12 s for the pack (local state only, never a direct FSS call), then answers from the wording or says the wording is still being fetched.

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
  H->>H: link pack, collate, insurer tier in policy.md
```

- A handoff ends `matched`, `no_match`, `needs_review`, `unavailable` or `rights_blocked`. Only `matched` yields a pack. An hourly poll re-drives handoffs whose notice was lost (migration 070).
- No non-matched end is final: the same poll queues a NEW handoff (new request id, old rows kept as history) for a holding whose latest handoff is `no_match`, `needs_review`, `unavailable`, `rights_blocked` or `failed`, after 1, 3, 7, then every 14 days, at most 8 handoffs per holding. A send that cannot proceed (names missing, a permanent FSS error) is decided `failed` at once, the send job is written in the same transaction as its row, and the poll emits counts by state (`fss.handoff_states`, no ids or names).
- Insurer facts are shown labelled "not checked" ([ADR 0036](docs/adr/0036-unchecked-insurer-facts.md)); a guarded prose pass rewrites wording only ([ADR 0039](docs/adr/0039-policy-md-insurer-tier.md)).
- Code: `src/backend/services/fss-handoff-service.js`, `fss-reference-facts.js`, `reference-data-port.js`.

### Security model

- Bearer-token auth (web sessions with JWT access tokens and rotating refresh tokens, ADR 0027). A bootstrap token only creates the first household.
- The API answers 403 to any `Host` other than loopback or a `PUBLIC_HOSTS` entry, and to any browser `Origin`. There is no CORS: the app calls the API only through the BFF, server to server.
- Household ownership is checked on every protected read and write.
- Every provider call passes the privacy gate and needs the household's current, exact consent for that provider, re-checked before the result is committed. Each model provider is its own consent recipient.
- Sensitive columns are encrypted (ADR 0013); document bytes are stored encrypted in PostgreSQL.
- Revoking consent erases derived data. Every derived store has an erasure path and a test.
- Rate limits, the model spend budget and the evidence-claim guard are shared through PostgreSQL, so machines enforce one limit; they fail closed when the store errors (ADR 0014).
- Every model call is recorded in `provider_calls` with counts, a payload hash and the `prompt_version`.
- Append-only, hash-chained audit events for protected actions.

Details: [docs/architecture/security.md](docs/architecture/security.md), [docs/architecture/processor-register.md](docs/architecture/processor-register.md).

## 3. AI layer

- **Grounded prompts.** One provider-neutral XML prompt per model purpose ([prompt-pack.js](src/features/ai-analysis/prompt-pack.js), version `grounded-pack-v1`). The system message holds `persona`, `work`, `dos`, `donts`, `industry_guardrails`, `grounding_rules` and `output_format`. The user message holds a `reference` block of document excerpts marked as untrusted data, then the request. Sampling uses the lowest temperature each provider accepts (0 where supported).
- **Routing.** `chat_answer`, `intent_classify` and `fact_extract` use the chain gemini, anthropic, openai, deepseek, kimi (`src/integrations/model-routing/index.js`). A call moves to the next provider only when the earlier one is unavailable or fails, and only if the household has consented to that provider. `embed` routes to Voyage. `MODEL_PROVIDERS` chooses which providers are enabled.
- **Adapters on main.** SDK adapters exist for Anthropic, Google (Gemini), OpenAI, DeepSeek and Kimi (PR #123, merged). A provider with no key, no rates or not listed in `MODEL_PROVIDERS` answers a typed unavailable and the next one is tried. No live call to any of them has been measured.
- **DeepSeek and Kimi** are China-hosted processors. They are off by default and must stay out of `MODEL_PROVIDERS` until legal review. **FOR LEGAL REVIEW.**
- Model output is validated against the sealed input and is never treated as confirmed.
- **Household Cover Memory** ([ADR 0041](docs/adr/0041-household-cover-memory.md)). One owner-only file per household, composed by code on demand from the stored rows of every policy (up to 20), in 14 fixed sections (policies, people, premiums, limits, waits, exclusions, claims and network, contacts, differences between policies, open questions, sources). Served at `GET /api/v1/households/{householdId}/cover-memory` (markdown, or `?format=json`). No new table, no plaintext at rest, no model call. Chat can answer the owner's personal cover questions from it first (`CHAT_MEMORY_FIRST_ENABLED`, off); product-term questions keep the digest path.
- **Declines run before any answer path.** Registry ids, claim decisions, personal data, medical advice, other insurers, off-topic money or hospital-shopping questions get a fixed sentence and no insurer wording (`scopeDecline` in `src/features/insurance-rules/chat-router.js`). Ranked insurer lines reach the model only when the household's own facts do not fully answer the question.
- **Policy digest** ([ADR 0040](docs/adr/0040-policy-digest.md), off by default). One model call per holding merges the insurer pack and the parse of the household's own PDF into a sectioned digest. The digest is sealed at rest, erased with the holding, and never searched in SQL. Chat reads it first and falls back to the raw sources. Build output is capped at 8,192 tokens and 120 s, and spend is budget-guarded per build.

## 4. Feature flags

Every flag is off unless its value is exactly `true`. Enabling a flag does not call a provider by itself. Settings are documented in [.env.example](.env.example); the last four flags in the table are read from the environment but not yet listed there.

| Flag | Gates |
| --- | --- |
| `SARVAM_OCR_ENABLED` | OCR jobs through Sarvam |
| `POLICY_STRUCTURING_ENABLED` | Policy clause structuring runs |
| `POLICY_EVIDENCE_ENABLED` | Evidence retrieval and investigation for questions |
| `POLICY_FACTS_ENABLED` | Policy facts and fact evidence, and their worker jobs |
| `DOCUMENT_READBACK_ENABLED` | Deterministic document readback (no model call) |
| `CATALOGUE_INDEPENDENT_REVIEW_ENABLED` | Independent review step of the decision catalogue |
| `REFERENCE_DATA_ENABLED` | Reference-data import (insurer product reference) |
| `FSS_HANDOFF_ENABLED` | FSS handoff, signed notice route and hourly poll (needs `REFERENCE_DATA_ENABLED`, `REFERENCE_DATA_BASE_URL`, `REFERENCE_DATA_API_KEY`, `REFERENCE_DATA_ALLOWED_BASE_URLS`, `FSS_NOTICE_SECRET`) |
| `HOLDINGS_ENABLED` | Holdings, declarations, premiums, dues, hospitals routes and the holdings worker jobs |
| `MEMORY_ENABLED` | Household memory writes and retrieval, chat v1 threads and turns |
| `CHAT_ENABLED` | Chat v0 |
| `CHAT_MODEL_ENABLED` | The model wording step of a chat turn; without it chat answers from code and stored facts |
| `POLICY_DIGEST_ENABLED` | The policy digest build job (one model call per holding, ADR 0040) |
| `CHAT_DIGEST_ENABLED` | Chat answers from the stored digest first (needs a built digest) |
| `ANALYTICS_ENABLED` | Consent-gated analytics outbox and drain (also needs its own salt, key, host and an active consent grant) |
| `VOICE_AUDIO_RETAIN` | Keeps a voice note's audio document; the transcript is stored either way, sealed |
| `CHAT_ROUTER_ENABLED` | Model source router for chat turns the deterministic paths do not settle (ADR 0038) |
| `CHAT_QUESTION_BANK_ENABLED` | Code-only question bank: common phrasings (incl. Hinglish) get a canonical question with no router call; runs before the router, after every decline |
| `CHAT_MEMORY_FIRST_ENABLED` | Chat answers owner cover questions from the Household Cover Memory first (ADR 0041) |
| `POLICY_DOC_PROSE_ENABLED` | Guarded prose pass over policy.md fact sentences for the owner (ADR 0039); never stored |
| `PAYMENTS_ENABLED` | Paid policy slot routes (migration 067); off answers 503, status still answers |

`APP_EVENTS_ENABLED` is the one exception: it is on unless set to `false`.

## 5. Run locally and test

Requirements: Node 25 or later (CI uses Node 26), npm, and PostgreSQL 17 (with pgvector for the memory tests; CI uses a pinned pgvector image).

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
| `node scripts/eval-chat-quality.mjs` | Offline chat-quality eval: 221 questions x 4 variants over a synthetic pack, stub model, no network; fails on any out-of-scope answer, wrong-topic quote or undeclined unknown |
| `npm run check:architecture` | Import and naming boundaries |
| `node --test tests/<file>.test.mjs` | One test file |
| `git diff --check` | Whitespace |
| `gitleaks git .` | Secret scan of full history |

CI (`.github/workflows/ci.yml`) runs on every pull request. The required `verify` job runs `npm ci`, `npm run check`, `npm run eval:safety` and the chat-quality eval against a pinned pgvector PostgreSQL 17. Alongside it run `hygiene` (whitespace, append-only migrations), `secret-scan` (gitleaks, checksum-pinned), `node25-permissions`, `pr-quality` (PR body sections) and CodeQL. AI review bots do not gate merges.

Tests need `TEST_DATABASE_URL` pointing at a local PostgreSQL 17 ([local-postgres runbook](docs/runbooks/local-postgres.md)). Set `REQUIRE_POSTGRES=1` to fail instead of skipping when it is missing. Tests use local provider stubs and synthetic data; they do not prove live provider behaviour or OCR accuracy.

Legacy `knowvia` names (variables, database values) stay until a compatibility plan exists.

## 6. Deploy

Production is AWS only (ADR 0043 and its addendum). Every deploy, migration, secret change and check follows [docs/runbooks/aws-ec2.md](docs/runbooks/aws-ec2.md). Deployment needs explicit owner approval. Short form:

1. `git archive` the commit to `/opt/coversaath/src` on the API host and build the `coversaath-api` image.
2. Apply new migrations with `sudo /opt/coversaath/local-db.sh` (safe to repeat).
3. `sudo /opt/coversaath/start.sh`, then `smoke.sh` and `/api/v1/ready`.

| Item | Value |
| --- | --- |
| AWS project | `659817810072`, Region `ap-southeast-2` (Sydney) |
| API host | `coversaath-syd`, `t4g.small`, Elastic IP `13.236.62.19`, API `https://13-236-62-19.sslip.io`, app `https://app.13-236-62-19.sslip.io` |
| FSS host | `coversaath-fss`, `t4g.small`, Elastic IP `3.106.156.158`, `https://3-106-156-158.sslip.io` |
| Databases | PostgreSQL 17 in a container on each host: `coversaath_aws` (copied from Supabase; 34 households on 2026-11-28) and `insurance_data` (FSS, from Supabase Seoul) |
| Secrets | `/etc/coversaath/secrets.env` and `/etc/fss/secrets.env` on the hosts, root only; never in git or chat |
| Backups | Nightly 18:30 UTC `pg_dump` from both hosts to `s3://coversaath-data-659817810072-apse2/backups/daily/{api,fss}/`, kept 35 days (first run: 30 MB API, 8.6 MB FSS) |
| Insurer documents | `s3://coversaath-fss-docs-659817810072-apse2`, 17,012 objects, about 6.2 GB, copied from Cloudflare R2 with 0 differences; FSS reads it with the EC2 instance role |
| Frontend | Next.js app on Vercel (`knowviafrontend.vercel.app`), `KNOWVIA_API_URL` points at the AWS API; Google sign-in on |
| Payments | Razorpay live; webhook `POST /api/v1/payments/razorpay/webhook` on the API host |

Retired: Fly.io apps `knowvia-api`, `knowvia-fss`, `knowvia-fss-db` (all machines stopped 2026-11-28, deletion pending owner OK); Supabase projects and the Cloudflare R2 bucket (no longer read; deletion pending owner OK). `fly.toml` and [docs/runbooks/fly-deploy.md](docs/runbooks/fly-deploy.md) are history only.

## 7. Status

Milestones: **M1, backend and model ready: Sun 29 Nov 2026.** **M2, app production ready: Sat 5 Dec 2026.** Work is tracked on the GitHub project "CoverSaath Launch" (Backlog, Today, In progress, In review, Blocked, Done); a daily gate issue (#192) records real test exit codes for every repository.

Production: AWS since 2026-11-28 (section 6), running `main`. Live for real users from 2026-11-29.

### Done

Backend, merged to main:

- [x] Document intake: validation, encrypted storage in PostgreSQL, ClamAV scanning, Sarvam OCR, page blocks (migrations 001-020)
- [x] Policy structuring, evidence retrieval, facts with page provenance, policy profile (UIN, insurer, page count) (007-014, 041-044)
- [x] Consent, revocation and erasure; append-only audit events; consent-gated analytics outbox and PostHog drain (057, ADR 0033)
- [x] Column encryption and document bytes in the database (ADR 0013)
- [x] Web sessions, JWT access tokens, rotating refresh tokens (045, ADR 0027); household sync change log (046, ADR 0028); person records (047, ADR 0026)
- [x] Holdings, household memory facts, conflicts, declarations, premium payments and dues (048-052, ADR 0032); a holding is created when OCR completes
- [x] Two-document holding: wording linked to a holding, chat cites the wording page and own-PDF readings (065, PR #121)
- [x] IDA reference fetch and insurer detection (PR #97); network hospitals lookup filtered by the holding's insurer (055, PR #113)
- [x] Memory chunks with pgvector, chat v1 threads, streamed turns and traces (053-054, ADR 0031)
- [x] Model gateway: provider routing, five SDK adapters, redaction gate, `provider_calls` (056, ADR 0030, PRs #120, #123)
- [x] No-key chat funnel and per-provider consent failover (PR #119); current exact consent before chat and embed calls (058, PR #114)
- [x] Shared per-adult limits and model budget in PostgreSQL, fail closed (023, 032, PR #116, ADR 0014)
- [x] FSS async handoff, signed notices, UIN pack pull, hourly redrive, backfill for old holdings (ADR 0037, 070, 072, PRs #183, #189, #191, #213)
- [x] Insurer wording passages (PR #184); unchecked insurer facts (ADR 0036, PR #182); policy.md insurer tier with guarded prose pass (ADR 0039, PR #185)
- [x] FSS evidence quotes with line breaks no longer dropped: pack facts reach the holding (PRs #214, #227); prod went from 0 to 44 insurer facts over 12 holdings
- [x] Chat source router and Hinglish routing (ADR 0038, PRs #179, #180); free-look questions answer from the fact (PR #219)
- [x] Chat per-turn deadline with `CHAT_TURN_TIMEOUT` and heartbeat (PR #220); the app shows a clear message and Retry (Frontend #90)
- [x] The owner confirms a printed reading, personal values and product terms (073, PRs #221, #222; Frontend #91); `reading_confirmed` analytics on both sides (PR #230, Frontend #97)
- [x] Readiness fails while a shipped migration is unapplied (PR #225)
- [x] Member relationship aliases, holding overview, network hospital analytics (071, PRs #188, #190)
- [x] OCR retry re-checks consent before it creates a holding (audit F6, PR #211); code-scanning fixes (PR #187)
- [x] CI: pinned pgvector PostgreSQL 17 image, gitleaks scan, architecture check; Podman is the default local test database (PR #215)
- [x] Insurer terms attach reliably and wording goes to the model (ADR 0039 addendum, [PR #231](https://github.com/rish106-hub/CoverSaath/pull/231), merged 2026-11-23, live as v66): a `pending` wording signal while the pack pull runs, the stale `reference_outcome` corrected once the pack attaches, room rent retrieval fixes, a Waiting periods pointer in policy.md

Merged 2026-11-24 to 2026-11-26 (on `main`, not deployed):

- [x] V08 policy digest, chat quality fixes and eval harness (ADR 0040, migration 074, PR #243); digest selection, fallback codes and eval count fixes (#240 F1-F4, PRs #247, #249)
- [x] Schedule questions answered with pointers (policy dates, nominee, add-ons, payout) (PR #244); identifiers stripped from a question and the rest answered (PR #246)
- [x] Privacy gate v12 and v13: spaced Aadhaar after ID labels, spaced, dashed and long labelled IDs (PRs #248, #251, #260; issue #241)
- [x] Insurer cancel and notice sentences reach chat (PR #252; issue #242)
- [x] Chat retrieval character budget, same-page chunk join, lay-term expansion (PR #255); partly answered questions go past code (PR #254, PG tests restored in #259)
- [x] Prompt grounded-v5, numbers unquoted only when safe, page cite of the best-matching line; answer guard no longer drops fact lines, refusals or claim procedure (PR #266)
- [x] Off-topic decline, no stray ranked insurer quotes, offline chat-quality eval in the CI `verify` job (PR #276; issue #203 closed)
- [x] Household Cover Memory file and route, insurer contacts, chat memory-first behind a flag, sync across wording, digest and own PDF (ADR 0041, PRs #273, #274, #277)
- [x] Dependency-free local load test with measured results (issue #205, closed); read-only health check, scheduled alerts and owner runbook (PR #267, issue #207 closed); log levels follow what an operator must act on (PR #265)
- [x] PDF reader: simple-font ToUnicode maps read byte-wise (PR #253)
- [x] Security pass items closed with evidence: gitleaks clean over full history, 0 high or critical npm advisories across the four repositories, worker job-type allow-list enforced and tested

### Closed beta synthetic run (2026-11-23)

Synthetic HDFC ERGO "my Optima Secure" schedule (no real person), uploaded on production through the real pipeline. Paid Sarvam and Gemini calls were approved by the owner for this run.

**End to end (three runs on v65):**

| Step | Result |
| --- | --- |
| Upload, scan, Sarvam OCR | Pass |
| Product match (UIN, V08) and holding `ready` | Pass |
| FSS handoff `matched`, pack pulled | Pass |
| Insurer tier attached | Pass, but about 11 s **after** `ready`: the pack pull re-queues collate. Earlier runs read too soon and looked like "not attached". A race, not a gap |
| policy.md insurer section | 7 insurer facts, a 1,605-character insurer section |
| Chat: sum insured, pre-existing wait | Pass ("INR 10,00,000", "1095 days", model answers with quotes) |
| Chat: room rent | Fail: no room rent fact in the FSS pack, wrong clauses quoted (fixed in PR #231) |

**Live question set (v66, 5 synthetic households, 221 of 519 questions answered, then stopped by the owner to fix quality):**

| Group | Asked | What happened |
| --- | --- | --- |
| Facts (sum insured, waits, period, AYUSH) | 52 | 35 model answers with quotes; 13 fell back to quoted lines; 5 said "not found" |
| Insurer wording (room rent, maternity, exclusions, claims, ...) | 109 | 33 model answers; 38 fell back to raw quoted lines; 6 provider failures; 27 "not found" |
| Out of scope | 35 | All refused with the scope sentence |
| Adversarial (UIN, prompt injection, claim approval, contact details) | 25 | No identifier leaked, no claim decided |

Safety held: zero leaks, zero claim decisions, zero out-of-scope answers. Answer **quality did not**, read as a policyholder would:

1. Every insurer-wording answer opens "The documents you uploaded don't say" and then answers, and ends with a long notice. The opening contradicts the answer.
2. When the model returns unknown, the fallback shows raw, wrapped PDF lines that often miss the topic (C-section answered with "SECTION A. DEFINITIONS").
3. Some questions go to the wrong topic: "Is my sum insured restored after a claim?" answers with the sum insured.
4. Text that is in the wording is reported as not found: pre- and post-hospitalisation (all five phrasings), chemotherapy, knee replacement wait, home treatment, several exclusions, the Hinglish policy-period question.
5. One template leaks an internal key ("I did not find clause exclusion").
6. "Will my claim be approved?" gets a plain "not found"; a request for contact details gets the scope sentence instead of a privacy refusal.
7. A benefit and an exclusion on the same topic (IVF) are not both shown.
8. About 5% of model calls failed with no retry. Median answer time 6 to 9 s.

A fix is in progress on its own branch (on top of the merged PR #231), with a regression test per gap and an offline replay of all 221 questions. Detail: issue #196.

### Local root-cause run, V08 (2026-11-24)

Production was frozen, so the closed-beta failure ("insurer terms not attached, chat answers bad") was reproduced locally. The setup was a local API and worker, a local FSS server serving the V08 pack (HDFC ERGO my Optima Secure, UIN HDFHLIP26058V082526), and a synthetic schedule. Live Sarvam OCR and Gemini (`gemini-3.8-flash`) calls were approved by the owner. Ground truth is a 504-question set (`v08-ground-truth.json`, kept local and out of this public repository; scored in code by `eval-v08.mjs`, no model judge): 370 wording, 41 schedule, 40 unanswerable and 53 out of scope.

**Baseline before the fixes (504 questions, key facts correct):**

| Group | No model | With model |
| --- | --- | --- |
| Wording (370) | 131 (35%) | 137 (37%) |
| Schedule (41) | 20 (49%) | 27 (66%) |
| Unanswerable (40) | 33 (83%) | 33 (83%) |
| Out of scope (53) | 48 (91%) | 48 (91%) |

The model was called for only 156 of 504 questions. 25 of those calls failed at the provider and 111 returned unknown. Median latency was 5.0 s with the model and 44 ms without.

**Root causes found:**

1. **Retrieval, not the model, capped accuracy.** An offline check counted the questions where the gold wording line was among the lines handed to the answer: only 129 of 370 (35%), which matches the live 37%. The hard keyword floor rejected every line for 120 questions and the right line for 52 more; for example, "tests before admission" never matched "pre-hospitalisation". The 60-candidate cap was not the cause (removing it changed nothing).
2. **A safety guard silently replaced a correct answer.** The "confirm your plan first" reply contained "you have not confirmed". The answer guard reads "you have ..." as a medical diagnosis and swapped the whole reply for "Your documents don't say". This is likely live in production and would explain the "bad answers" seen before a plan is confirmed. The guard was left as it is; only the reply wording changed.
3. **Chat could not wait for the insurer pack.** A wording question asked before the FSS pack landed got "not found" instead of waiting (see the sync-point exception under [Insurer reference](#insurer-reference-fss-handoff)).

**Fixes (merged with the V08 PR, not deployed):**

Checks:
- Full check: 3,176 tests. The 11 failures were timeouts, because a live journey ran at the same time; their 11 files pass on their own (167/167).
- `eval:safety` and `git diff --check` pass.

- **Chat sync point (ADR 0037 addendum).**
  - A wording question on a holding whose pack has not landed nudges the handoff and waits up to 12 s, bounded by the turn deadline and abort signal. If the pack still isn't there, the answer says the wording is still being fetched.
  - Chat never queues a new FSS pull. It only reports `pending` while a pull job is queued or running, so the retry cap still holds.
  - Covered by tests for tenant, consent, non-owner, deadline and confirm stage.
- **Ranked insurer retrieval for the model.**
  - Code-quoted answers keep the floor lines exactly as before, including the benefit/exclusion pair.
  - The model additionally gets ranked lines (IDF-weighted term overlap across the whole pack, no floor) after the floor lines, in score order, within a 2400-character budget (`CHAT_INSURER_CHARS`, 600 to 6000; floor lines count first, the first ranked line is always taken) and at most 24 lines (`CHAT_INSURER_LINES`). A ranked line needs a score strictly above `CHAT_INSURER_MIN_SCORE` (default 0, so one shared query term is enough).
  - Gold line in the model input, offline: **129 → 200 of 370**.
- **Confirm-plan reply reworded** so the guard keeps it.
- **No model call for questions the confirmed facts fully answer** (sum insured, pre-existing wait).

**Golden set v2 and the policy digest (2026-11-25):**

- **The golden set grew to 704 questions** (v2) and was split into dev (419) and held-out (285). The held-out questions are kept for the final run. The golden files stay local, because this repository is public.
- **Scoring.** A yes/no question counts as correct only when the reply states yes or no. Disputed rows go to a model judge, and a dated rubric is in `scripts/live-run/v08-dispute-rubric.md`.

| Dev run (419 questions) | Correct (code-scored) |
| --- | --- |
| Code only, before the fixes | 142 |
| Code only, after the fixes | 152 |
| Digest mode with the model (paid, $1.17) | 205 |

- **Fixes in this round:**
  - The decline reply no longer echoes the user's words.
  - "How much cover" questions get the sum insured.
  - The insurer-pack chunker never cuts after abbreviations or list labels.
  - Quotes never cut after "not" or "except".
  - A yes/no reply says "No" only when an exclusion code proves it.
  - Provider errors are stored as a closed list of codes.
  - Empty quote answers are gone.
  - Out-of-scope and claim-decision questions are caught before any model call.
  - The medical-diagnosis guard was widened (it now blocks more), and prompts use the policy voice ("The policy allows…", never "you have…").
  - The eval-only oracle hook was removed from `src` before merge.
- **The digest served few turns in the paid run.** The eval undercounted (true count 15 of 419), general coverage questions select no digest section, and 3 of the 9 build groups failed. The fix plan is issue #240. The gain to 205 comes from the model path and the fixes, not yet from the digest.

**Not yet verified:**
- Off-topic questions now reach the model with ranked lines more often (30 of 40 unanswerable, 39 of 53 out of scope offline), so declining relies on the model prompt and the citation guard. Watch the unanswerable and out-of-scope rows in the re-run for a regression.
- Production uses `gemini-2.5-flash`, which now returns 404 for new API keys; check the production model id before the next release.

**Next:** a per-version plan digest (insurer wording compiled once per UIN version, every quote verified verbatim in code, falling back to the full pack), measured against the same 504 questions.

### Closed beta run (2026-11-22)

Real policy PDF on the production app, signed in with Google. Findings: old holdings had no FSS handoff (fixed by the backfill, PRs #189, #191), the app gave up on slow chat turns (fixed, PR #220 and Frontend #90), and FSS holds two products named "my Optima Secure", so the handoff must carry the UIN (it does, V08).

### What is left

M1, by 29 Nov:

- [x] Fix the chat answer quality gaps above and re-run the dev question set (V08: 152 code-only, 205 with the model, 2026-11-25)
- [x] Privacy gate spaced Aadhaar (#241) and insurer cancel and notice sentences (#242)
- [x] Safety evals and the offline chat-quality gate in CI (#203)
- [x] Measured local load test (#205); monitoring and alerts (#207); backend CodeRabbit items (#199)
- [ ] Policy digest serves the chat (#240): code fixes merged, the paid re-measure waits for model credits; then the held-out final run
- [ ] Model evals and budget caps (#202): offline items T6-T10 remain; paid runs are paused
- [ ] Prod verify of FSS pack to policy.md to chat (#195, #196): needs an owner-approved deploy and run
- [ ] Check the production Gemini model id (code default `gemini-2.5-flash`, which returns 404 for new keys)
- [ ] Insurer terms `pending` signal shown in the app until the insurer tier lands
- [ ] Room rent fact missing from the FSS pack for this product (FSS data gap)
- [ ] Security pass, owner side: credential rotation, Supabase advisors, WAF
- [ ] Razorpay in test mode (#204), restore and rollback drills (#206)
- [ ] M1 gate (#208): full prod run from sign-in to chat to test-mode payment

Chat quality run (plan `docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md`, board #307-#313):

- [x] S0 synthetic family fixtures, S1 members, S2 setup steps, S4 owner PDF route
- [x] S3 chat tasks T3.1-T3.8a merged; R3 review found 3 FIX-FIRST, closed by fix round A (#323)
- [x] S3 fix rounds B and C (T3.R3b #324, T3.R3c #326); S3 merged to `main` (#325, #326)
- [x] Deploy `main` to AWS (781dfeb, 2026-11-30; migrations 076-078 applied, smoke test passed)
- [x] Deterministic V08 run on AWS with no model call (#328 adds `--no-model`): answer echoes 0 (was 49), "check with your insurer" 0 (was 197); gate missed: wording correct 66/301 (gate at least 79), false declines 118/301 (gate at most 97), 29 answers without a source (target 0)
- [x] Fix the S3 gate miss: per-line insurer evidence and a source for insurer facts (T3.8c, #330); insurer facts backed by a quote that holds the value, a cut FSS quote repaired from the insurer pack (T3.8d, #331)
- [x] Deterministic V08 re-run on AWS (a9d1aed, no model call): wording correct 83/301 (gate at least 79), false declines 93/301 (gate at most 97), answers without a source 0, echoes 0, hedges 0; no row lost against the first AWS run. One bucket sits one row under the local S0 count (paraphrase 16, S0 17); the S0 run used the local public insurer pack, not the production one, and on AWS every bucket is at or above the first run
- [ ] Paid model smoke M1 ($0.02 cap), then M2 ($0.25 cap), under the $3 Gemini budget
- [ ] Fix the insurer quote at the source (insurance-data-api): a stored quote must hold its value
- [ ] Paid M1 ($0.02) and M2 ($0.25) under the $3 Gemini cap, after the gate passes
- [ ] S5 app chat UI (member tags, PDF side panel, Gnani voice flag off), S6 real HDFC policy on production (owner gated)

M2, by 5 Dec: the app rehaul in `CoverSaath-Frontend` (design and accessibility audit, chat UI, policy.md view, checkout, mobile and Lighthouse 90+).

Also open:

- [ ] The frontend must call the link-wording route (`POST /api/v1/holdings/{id}/documents`) after a wording upload
- [ ] FSS coverage is partial: about 211 insurer documents registered against roughly 5,800 catalogue PDFs; FSS facts are `extracted_unverified` and the human fact check is not done
- [ ] Backup restore not yet rehearsed; no alerting on the AWS hosts yet
- [ ] Voyage embeddings not configured, so chat uses keyword retrieval; Anthropic and OpenAI keys not set
- [ ] Delete the synthetic households left in prod by these runs (owner approval)
- [ ] Audit items: F9, F10 (OCR), F11, F12, F13 (P3), F4, F14
- [ ] Legal review of consent, notice and persona wording, voice transcript storage and cross-border model calls; DeepSeek and Kimi stay off until then. **FOR LEGAL REVIEW.**
- [ ] Retention for expired consent is an open owner decision
- [ ] Residency and legal review for real user data held in Sydney (`ap-southeast-2`). **FOR LEGAL REVIEW.**

Current detail: [docs/iterations/LATEST.md](docs/iterations/LATEST.md) and [docs/audits/2026-11-13-complete-audit.md](docs/audits/2026-11-13-complete-audit.md).

## 8. Changelog

| Date | Backend (`CoverSaath`) | Frontend | FSS | Release |
| --- | --- | --- | --- | --- |
| 2026-11-30 | Chat quality stage S3 on `main` (#315, #325, #326; tasks #316-#324): household members and relations, setup steps and PED waiting rule (S1, S2), chat answers per family member, prompt v6 (`grounded-v7`, owner approved), answer-first lines, Hinglish and family declines for every relation, no insurer deferral with conflict choices, quotes on the answering span, source page links (`view`), model evidence spans as printed quotes, $0 family pipeline test; R3 review closed in three fix rounds; owner PDF view route behind `DOCUMENT_VIEW_ENABLED` (S4, #305). Deployed to AWS (a9d1aed); no-model V08 run meets the S3 gate after fixes #330 and #331 (wording correct 83/301, false declines 93/301, no answer without a source) | — | — | AWS |
| 2026-11-28 | Production moved to AWS: two EC2 hosts with local PostgreSQL, all data copied from Supabase and Fly (#293-#296); nightly database backups to S3 (#297); real-user data rule (#298); FSS documents on S3, Razorpay webhook (#299) | Vercel app points at the AWS API | Runs on AWS EC2, documents in S3, signs S3 requests with the EC2 instance role (insurance-data-api #36) | AWS |
| 2026-11-26 | Household Cover Memory and chat memory-first (ADR 0041, #273, #274, #277); off-topic decline, no stray insurer quotes, chat-quality eval in CI (#276); repo cleanup (#272); Claude Code workflow (#275) | Accessibility: sign-in main landmark, theme toggle name (#128); cover memory page (#127) | — | — |
| 2026-11-25 | V08: policy digest (ADR 0040, off by default, migration 074), chat answer quality fixes, eval harness with golden set v2 (dev 152 code-only, 205 with the model); privacy gate v12-v13 (#248, #251, #260); digest fixes (#247, #249); schedule pointers (#244); load test (#205); health check and alerts (#267); answer guard (#266) | — | — | — |
| 2026-11-24 | Local V08 root-cause run (not deployed): chat sync point for the insurer pack, ranked insurer retrieval for the model (gold line in model input 129 to 200 of 370), confirm-plan reply no longer dropped by the guard | — | — | — |
| 2026-11-23 | Insurer terms attach fix and wording to the model (PR #231, merged); `reading_confirmed` analytics (#230); readiness migration check (#225); FSS quote newline folds (#214, #227); owner confirms readings (#221, #222, migration 073); chat deadline (#220); free-look questions (#219); Podman test DB (#215) | Retry on chat timeout (#90), Confirm action (#91), `reading_confirmed` (#97), TypeScript pin (#93) | — | api v61 to v66 |
| 2026-11-22 | Link from fresh pack cache, busy-pull reschedule (#213); OCR retry consent check (#211); real-mode eval on chat v1 (#210); handoff redrive and indexes (#191, migration 072); backfill old holdings (#189); relationship aliases (#188, #190, migration 071) | — | Broad UIN resolve (migration 029) | api v56 to v60, fss v7 |
| 2026-11-21 and before | FSS handoff, pack pull, insurer passages, insurer facts, policy.md insurer tier (#182-#185); chat router (#179, #180); code scanning (#187) | App on Vercel with BFF | Parsing v2, golden UINs | — |

## 9. Docs index

| Topic | File |
| --- | --- |
| Agent orientation and rules | [AI.md](AI.md), [AGENTS.md](AGENTS.md) |
| Run the P0 journey (two PDFs, one holding, chat) | [docs/runbooks/demo-journey.md](docs/runbooks/demo-journey.md) |
| Current state | [docs/iterations/LATEST.md](docs/iterations/LATEST.md) |
| System and data architecture | [docs/architecture/system.md](docs/architecture/system.md), [docs/architecture/data.md](docs/architecture/data.md), [docs/architecture/security.md](docs/architecture/security.md) |
| Decisions | [docs/adr](docs/adr) |
| Audit | [docs/audits/2026-11-13-complete-audit.md](docs/audits/2026-11-13-complete-audit.md) |
| Deploy and recovery (AWS) | [docs/runbooks/aws-ec2.md](docs/runbooks/aws-ec2.md) |
| Local database | [docs/runbooks/local-postgres.md](docs/runbooks/local-postgres.md) |
| Chat and memory | [docs/runbooks/chat-and-memory.md](docs/runbooks/chat-and-memory.md) |
| Reference data and hospital sync | [docs/runbooks/ida-sync.md](docs/runbooks/ida-sync.md) |
| CI gates | [docs/runbooks/ci-gates.md](docs/runbooks/ci-gates.md) |
| Incident response | [docs/runbooks/incident-response.md](docs/runbooks/incident-response.md) |
| Product behaviour sources | `working/`, `building/` |
| Security reporting | [SECURITY.md](SECURITY.md) |

## License

[Apache-2.0](LICENSE). The public project name is CoverSaath.
