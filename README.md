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
| `src/backend/` | PostgreSQL access, repositories, services (chat, holdings, setup, FSS handoff, payments), migrations 001-082, column crypto |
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

Insurer wording comes from the FSS. The two services talk asynchronously (ADR 0037).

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
- Insurer facts are shown labelled "not checked" (ADR 0036).
- Code: `src/backend/services/fss-handoff-service.js`, `fss-reference-facts.js`, `reference-data-port.js`.

### Security model

- Bearer-token auth: web sessions, JWT access tokens and rotating refresh tokens (ADR 0027); Google identity sessions from an allow-listed issuer.
- The API answers 403 to any `Host` other than loopback or a `PUBLIC_HOSTS` entry, and to any browser `Origin`. No CORS: the app calls the API only through the BFF.
- Household ownership is checked on every protected read and write; every table has row-level security.
- Every provider call passes the privacy gate (masks identifiers) and needs the household's current, exact consent for that provider, re-checked before the result is committed.
- Sensitive columns are sealed (`enc1.`/`enc2.` envelopes, ADR 0013) and never searched in SQL; document bytes are stored encrypted.
- Revoking consent erases derived data; every derived store has an erasure path and a test.
- Rate limits, model spend budget and evidence-claim guard are shared through PostgreSQL and fail closed (ADR 0014).
- Every model call is recorded in `provider_calls` (counts, payload hash, `prompt_version`). Audit events are append-only and hash-chained.

Details: [security](docs/reference/architecture/security.md), [processor register](docs/reference/architecture/processor-register.md), [data lifecycle](docs/reference/architecture/data-lifecycle.md), [DPDP purpose registry](docs/reference/architecture/dpdp-purpose-registry.md).

## 3. AI layer and chat

**Chat ladder** (`src/backend/services/chat-v1-service.js`). A turn walks these steps in order and stops at the first that answers:

1. **Declines first**: personal data, registry ids, pure claim-outcome asks, medical advice, other insurers, off-topic. Fixed sentence, no insurer wording.
2. **Member and contact answers**: who is covered and the insurer's verified helpline from the confirmed member rows and contacts (`CHAT_CONTACT_MEMBERS_ENABLED`, ADR 0046).
3. **Code answers from stored facts**: question bank, schedule facts, PED waiting rule, with a code-owned **verdict lead** (`CHAT_VERDICT_ENABLED`, ADR 0045).
4. **Case questions** ("papa ka diabetic foot ulcer, claim milega?"): the coverage part is answered with verdict + reason + page, then "The final claim decision is your insurer's." Story words are stripped for retrieval and an over-cap bill pulls in sum insured, restoration and bonus facts (`CHAT_CASE_RETRIEVAL_ENABLED`).
5. **Router + model**: the router rewrites typo and Hinglish questions (`CHAT_ROUTER_ENABLED`, ADR 0038); retrieval ranks own-PDF and insurer lines; the model writes the answer from the grounded prompt.
6. **Answer guard**: every quote must be verbatim, every number found in the sources, no identifier echoed. A failing answer is dropped for the code answer or an honest "not in your documents".

Each turn stores its outcome (verdict, fallback reason) on the turn row; thumbs feedback and a once-per-adult NPS prompt sit behind `CHAT_FEEDBACK_ENABLED`.

**Model layer.**

- **Grounded prompts**: one provider-neutral XML prompt per purpose (`src/features/ai-analysis/prompt-pack.js`, chat prompt `chat_answer@grounded-v7`). Reference excerpts are marked as untrusted data.
- **Routing**: chat uses the chain gemini, anthropic, openai, deepseek, kimi (`src/integrations/model-routing/index.js`); a call moves on only when the earlier provider is unavailable and the household consented to the next. Production chat model: `gemini-3.6-flash` (env override).
- **DeepSeek and Kimi** are China-hosted and stay off until legal review. **FOR LEGAL REVIEW.**
- **Embeddings** (Voyage) are not configured in production; retrieval is keyword-based.
- **Household cover memory** (ADR 0041): one owner-only file per household composed by code on demand from every policy's stored rows.
- **Policy digest** (ADR 0040, off): one model call per holding merges insurer pack and own PDF into a sealed digest.

## 4. Feature flags

Every flag is off unless its value is exactly `true` (`APP_EVENTS_ENABLED` is on unless `false`). The full table with what each flag gates is in [docs/STATE.md section 4](docs/STATE.md); settings are in [.env.example](.env.example).

Chat flags in production on 2026-12-04:

| Flag | Prod | Gates |
| --- | --- | --- |
| `CHAT_VERDICT_ENABLED` | on | Yes / No / Depends verdict lead; case questions answered with the claim line (S1, S2) |
| `CHAT_CONTACT_MEMBERS_ENABLED` | on | Helpline and who-is-covered from memory (S4) |
| `CHAT_ROUTER_ENABLED` | on | Model source router |
| `CHAT_CASE_RETRIEVAL_ENABLED` | on | Story-focused retrieval and over-cap bill facts (S3) |
| `CHAT_PED_CONTEXT_ENABLED` | off | PED wait per member on disease and case answers (S7) |
| `CHAT_ADMISSION_FOCUS_ENABLED` | off | In-patient line for unnamed illnesses and listed specific-wait rows (#393 F3) |
| `CHAT_CLAUSE_VERDICT_ENABLED` | on | Yes or No from the cited insurer wording clause for exclusion and named-benefit questions (on since 2026-12-04, #414) |
| `CHAT_ANSWER_REPAIR_ENABLED` | off | Trim filler sentences instead of rejecting as `invalid_schema` |
| `CHAT_FEEDBACK_ENABLED` | off | Thumbs, answer analytics, NPS prompt (S5); stays off until the consent fix lands |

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

CI (`.github/workflows/ci.yml`) runs on every pull request: a `changes` job skips tests on docs-only PRs, then 8 test shards against a pinned pgvector PostgreSQL 17, joined by the required `verify` job. Alongside run `hygiene` (whitespace, append-only migrations), `secret-scan` (gitleaks), `node25-permissions`, `static`, `pr-quality` (PR body sections) and CodeQL. AI review bots do not gate merges.

Tests need `TEST_DATABASE_URL` ([local-postgres runbook](docs/reference/runbooks/local-postgres.md)); set `REQUIRE_POSTGRES=1` to fail instead of skipping. Tests use stubs and synthetic data only.

Legacy `knowvia` names (variables, database values) stay until a compatibility plan exists.

## 6. Deploy

Production is AWS only (ADR 0043). Every deploy needs explicit owner approval and follows [the AWS runbook](docs/reference/runbooks/aws-ec2.md):

1. `ssh coversaath-syd 'sudo systemctl start db-backup.service'` (backup first).
2. `git archive --format=tar.gz origin/main | ssh coversaath-syd 'sudo tar -xzf - -C /opt/coversaath/src'`, then build the `coversaath-api` image on the host.
3. If the change adds a migration: `sudo /opt/coversaath/local-db.sh` (applies migrations, keeps data, keys and flags). `start.sh` does **not** run migrations, and `/api/v1/ready` reports `database:false` until they are applied.
4. `sudo /opt/coversaath/start.sh`, then `sudo /opt/coversaath/smoke.sh`.

| Item | Value |
| --- | --- |
| Region | `ap-southeast-2` (Sydney) |
| API host | `coversaath-syd`: containers `coversaath-api` (API, worker, clamd), `coversaath-web`, `coversaath-caddy`, `coversaath-db` |
| FSS host | `coversaath-fss`: FSS API, worker, PDF worker, PostgreSQL |
| Secrets | `/etc/coversaath/secrets.env` and `/etc/fss/secrets.env`, root only; never in git or chat |
| Backups | Nightly `pg_dump` from both hosts to S3, kept 35 days |
| Payments | Razorpay; webhook `POST /api/v1/payments/razorpay/webhook` |

## 7. Status

As of 2026-12-04. Detail and open gaps: [docs/STATE.md](docs/STATE.md); roadmap: [docs/PLAN.md](docs/PLAN.md); active plan: chat verdict stages S0-S6.

| Area | State |
| --- | --- |
| Upload to holding | Works on prod: scan, OCR, UIN match, FSS handoff in about 10 s |
| Schedule fact answers | Strong: 0.1-3 s with page citations and a verdict lead |
| Case and model answers | Prod strict retest 2026-12-04 (20 synthetic questions on one HDFC ERGO test policy, after #414): 18/20 pass on answer, verdict and source (2026-12-03 run: 14/20 scored the same way). Open: a maternity question with an injected instruction leads "Depends" instead of No (gr002); the ICU proportionate-deduction answer cites page 8 and leaves out associated medical expenses (n036). Other insurers not yet tested |
| Helpline | Served from verified insurer contacts (S4) |
| Feedback and NPS | Built (S5, migrations 080-082), flag off |
| Account recovery | Not built (S6: Google re-attach + magic link) |

Next:

1. S5 consent fix: no feedback or NPS write without analytics consent, erase both on withdrawal; then turn `CHAT_FEEDBACK_ENABLED` on.
2. PED intake (S7): use the PED list printed in the PDF; when it is missing, ask each member's declared conditions after parsing and before chat (skippable), and feed them to every disease and case answer.
3. Retest fixes: who-is-covered routing, room-rent "at actuals" verdict, cataract and dengue retrieval, over-cap bill timeout.
4. Fix the two open retest answers (gr002, n036); prove chat on two more insurers (Star Health, Bajaj General) with a synthetic schedule and their public wording.
5. Insurer contact card on Depends answers: insurer e-mail, toll-free number and a prefilled e-mail (flag `CHAT_DEPENDS_CONTACT_ENABLED`, off; button text FOR LEGAL REVIEW).
6. S6 account recovery.

## 8. Changelog

Every merged pull request is listed in [CHANGELOG.md](CHANGELOG.md). Summary by date (newest first):

| Date | Backend (`CoverSaath`) | Frontend | FSS |
| --- | --- | --- | --- |
| 2026-12-03 / 04 | Exclusion Yes / No from the insurer clause (#401-#413); strict V08 scorer, Depends lead only for real conditions, structured source pages, not-in-documents decline for wrong-topic answers, nominee pointer to the schedule (#414). Prod: #414 deployed, `CHAT_CLAUSE_VERDICT_ENABLED` on | — | — |
| 2026-12-02 | S3 case retrieval: schema-field log, over-cap bill facts, story-focused retrieval (#388); FSS contact source parsed as the producer's object (#389); S5 answer outcome, thumbs feedback, NPS prompt, migrations 080-082 (#390). Prod: S1-S5 deployed, S3 flag on | — | — |
| 2026-12-01 | Verdict plan S0 replay (#374), S1 code-owned Yes / No / Depends (#385), S2 case questions with the claim line (#386), S4 helpline and members from memory (#375, #364); setup v2 with declared conditions (#348, #357, #359, #363), cover profile route (#371); medical, off-topic and nominee declines (#365); slow model never times out a turn (#333-#336); failed model calls settle at real usage (#350); CI 8 shards, docs-only skip, pinned review workflows (#366, #376, #377); keep-reference repo cleanup (#370) | Flat redesign on canvas v6 and art-direction tokens (#137-#144); setup v2 and cover-profile BFF (#136); full answer cards in the BFF (#135); guarded helpline under chat answers (#145) | — |
| 2026-11-30 | Chat quality stage S3: insured members store (#306), mandatory setup and PED waiting rule (#314), family answers and prompt v6 (#315-#326), page links and evidence spans (#319, #321, #330, #331); owner PDF view (#305); AWS host hardening (#302) | — | — |
| 2026-11-28 / 29 | Production moved to AWS: EC2 API + FSS hosts, local PostgreSQL, nightly S3 backups (#293-#300); Razorpay test-mode payments for the Rs 199 slot (#288, #301); code-only question bank (#292); lay and procedure questions reach insurer lines (#285, #290) | Flat redesign of the signed-in app, phase 1 (#131) | S3 signing with the EC2 instance role (#36) |
| 2026-11-25 / 27 | V08: policy digest (ADR 0040), answer-quality fixes, eval harness (#243-#259); privacy gate v12-v13 (#248, #251, #260); grounded-v5 prompt (#264); answer guard false drops (#266); health check and alerts (#262, #267); household cover memory and memory-first (#273, #274, #277, #280); payments ADR 0042 (#281-#283); offline V08 harness (#284) | Policy view tiers and citations (#100); token lock (#101); chat per-turn states (#103); loading, empty and error states (#111, #122, #125); a11y and mobile perf (#113-#124, #128); cover memory page (#127) | Room rent "At Actuals" in the pack (#34); lint and CI gates (#32, #35) |
| 2026-11-22 / 23 | Insurer terms attach reliably, wording sent to the model (#231); owner confirms readings (#221, #222); readiness fails on unapplied migration (#225); chat turn deadline (#220); FSS handoff redrive, backfill, pack cache (#189, #191, #213); relationship aliases (#188, #190) | Retry on chat timeout (#90); Confirm action for readings (#91) | UIN pins one version, name aliases (#27) |
| 2026-11-17 / 21 | Real-policy end to end (#154); chat per-topic answers and honest not-found (#156-#168); chat source router (#169, #179, #180); FSS handoff v1, signed notice, pack pull, insurer passages, unchecked insurer facts, policy.md insurer tier (#165-#185) | Real data on every screen, no sample content (#54, #61-#69); chat timeouts (#60, #74); insurer wording tier and waiting state (#70) | UIN pack route (#18), handoff v1 with signed notice (#20), fact-check sampler (#21), hosting (#25), README (#26) |
| 2026-11-09 / 15 | Deterministic cited chat v0 (#83); policy profile and facts (#88-#90); auth sessions and JWT (#92); sync (#93); person records (#94); memory schema, Voyage embeddings, chat v1 (#96, #102); model gateway and provider adapters (#98, #119, #120, #123); holdings pipeline, declarations, hospitals, analytics outbox (#97-#106); answer-card contract and guard (#138, #145); intake question catalogue v1 (#139, #142); Gnani voice adapter (#140); Rs 199 payment slot (#153) | Chat with Gnani STT (#21); real upload workflow (#23); app screens and BFF (#33-#39); end-to-end journey (#40-#49); Razorpay second policy (#50) | Real insurer and product registries (#3, #5), wordings ingest (#4), document store (#7), extraction v1 and parsing v2 (#9, #12), golden UINs (#13-#16) |
| 2026-11-01 / 08 | UI backend stack and column encryption E1 (#53); encrypted app events, shared rate limiter and spend ledger (#54); branded GatedText and privacy gate v10 (#64); remaining columns encrypted (#66); metrics and alerts (#71); data-purpose notices (#72); reference cache and Postgres job queue (#73, #77) | Vercel setup and security headers (#1, #10); Google sign-in (#11); waitlist access (#12, #13); cookie hardening (#17); PostHog proxy (#18) | — |
| 2026-10-14 / 29 | Phase 0-1 contracts and CI security (#2-#5); PostgreSQL schema foundation (#8, #11); upload with quarantine and scanning (#12, #14); PDF sandbox (#20); whole-document structuring (#26); grounded claims and evidence retrieval (#35, #36); rule groups and curated sources (#37, #38, #44); household reasoning (#45); idempotent consent grants (#49); Supabase Postgres (#51); CodeQL fixes | — | — |

## 9. Docs index

- Rules for people and agents: [AGENTS.md](AGENTS.md)
- Current state, ops, flags, gaps: [docs/STATE.md](docs/STATE.md)
- Roadmap: [docs/PLAN.md](docs/PLAN.md)
- Handoff: [docs/HANDOFF.md](docs/HANDOFF.md)
- Build specs and evals: [docs/build/](docs/build/)
- Frozen reference (ADRs, architecture, runbooks, contracts): [docs/reference/README.md](docs/reference/README.md)
- Full changelog: [CHANGELOG.md](CHANGELOG.md)

## License

[Apache-2.0](LICENSE). The public project name is CoverSaath.
