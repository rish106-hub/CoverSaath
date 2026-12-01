# Latest iteration

State of `origin/main` at 42b8e30 (PR #300 merged) plus the payments follow-ups, updated 2026-11-29 (first written 2026-11-11). Earlier iteration notes (blocks 1 to 5, S3 erasure, app data routes, Supabase) were replaced by this file; they remain in git history. Plan of record: `docs/exec-plans/active/complete.md`; the live run log of both squads is `docs/exec-plans/active/two-squads-2026-11-14.md`. **Live for real users since 2026-11-29**: production holds real personal data; everything outside the production database stays synthetic. **Deployed** (updated 2026-12-01): AWS, two EC2 hosts in `ap-southeast-2` (API host and FSS host, each with a local PostgreSQL 17), ADR 0043 addendum, runbook [aws-ec2](../runbooks/aws-ec2.md). All production work targets AWS. Fly is retired (machines stopped 2026-11-28).

## 2026-12-01

- Merged: #333 T3.8e turn deadline; #334 T3.8f; #335 T3.8g router thinking low; #336 T3.9 failure sub-code and router budget 8 s. Plan of record: `docs/exec-plans/active/roadmap-2026-12.md` (PR #337). Chat reliability continues as RM1 (issue #338).

## 2026-11-28 to 2026-11-29

| PR | What |
|---|---|
| #288 | Razorpay test-mode payments for the Rs 199 policy slot (the 2026-11-27 branch below), merged. Off unless `PAYMENTS_ENABLED` is exactly `true`. Sandbox run and BFF counterpart still open (#291). |
| #290 | Chat T9: insurer line reach for lay and procedure questions; product UINs cut from wording windows. |
| #292 | Code-only question bank before the model router (off unless `CHAT_QUESTION_BANK_ENABLED=true`). |
| #293 to #300 | Production moved from Fly to AWS (API host and FSS host, local PostgreSQL 17 each), nightly database backups to S3, docs say production is AWS only and holds real user data. |
| #301 (payments review follow-ups, #291) | Order create keeps one Razorpay order across a database transaction retry; extra captures counted in `payment_extra_captures_total{source}`. |

## 2026-11-27

| PR | What |
|---|---|
| Payments P1-P7 + P8, branch `feat/payments-204` (no PR number yet) | Razorpay test-mode payments for the Rs 199 policy slot (ADR 0042, CoverSaath #204): migration 075 (`payment_events`, order status rank), plan contract, Razorpay client, webhook route and apply path, order and verify routes, upload gate, reconcile and orphan-purge script, local Razorpay stub, and the runbook [payments-test-mode](../runbooks/payments-test-mode.md). **Off by default**: everything is off unless `PAYMENTS_ENABLED` is exactly `true`. No refunds by any path. Price and no-refund wording are **FOR LEGAL REVIEW**. **Unverified**: the real Razorpay sandbox run (only the local stub has been used) and the BFF counterpart (P9, sibling repo). |
| PR-A, branch `fix/cover-memory-sync` (no PR number yet) | Cover Memory sync: digest lines deduped against the owner's own facts (agreeing lines hidden; a clash is cited under Open questions with "Check with the insurer."); own-document digest lines labelled `own_pdf`; real FSS version and digest build day shown, with a closed digest-state reason line when a holding's digest is not shown; member ages shown as age bands (for example "age band 31-45"); signed stale insurer contacts served when the FSS reference fetch fails; read-only local render script `scripts/render-cover-memory.mjs` (localhost DB, read-only transaction). Wording (clash sentence, digest-state text, `FACT_WHO`) is **FOR LEGAL REVIEW**. No migration, no paid provider call. |

## 2026-11-26

| PR | What |
|---|---|
| #273, CoverSaath-Frontend #127 | Household cover memory route (ADR 0041): one owner-only, code-composed file across all policies (#273); frontend page `/family/memory` (CoverSaath-Frontend #127). Runbook: [chat-and-memory](../runbooks/chat-and-memory.md#household-cover-memory) |
| PR-B2 | Chat memory-first (off unless `CHAT_MEMORY_FIRST_ENABLED=true`): owner contact, renewal, premium, covered, TPA and hospital questions answered by code from the cover memory, 0 model calls; chat threads citing a changed declaration, payment, due or member are erased |

## Since 2026-11-12 (PRs #126 to #148)

| PR | What |
|---|---|
| #135 | Chat: honest `unknown` and clause-level answers |
| #136 | PDF sanitising instead of rejecting active content, and a non-insurance PDF gate at upload (live since v23) |
| #137 | The owner's memory document, rendered on demand from sealed rows |
| #138, #145 | answer-card/v1 contract and deterministic guard C0-C10; chat turns release a card only through the guard, before store or stream |
| #139, #142 | Intake question catalogue, deterministic planner, `GET/PUT` intake questions and answers per holding |
| #140 | Gnani STT/TTS adapter with a single-flight queue (no voice route yet; O5 held) |
| #141 | Architecture v1 (both squads, red-teams merged): `docs/exec-plans/active/architecture-v1-2026-11-14.md` |
| #143 | Product name search over the cached registry |
| #144 | Import-mode reference jobs read `owner_approved` registry and per-UIN export files (no FSS server on the serve path) |
| #147, #148 | ADR 0036 (proposed): show model-extracted insurer facts as "not checked"; built after the first extraction run |

Prod state 2026-11-15 (owner approved; chat model line superseded, see the 2026-12-01 Gemini line): the stage 5 reference export (10 parts, sha-verified, 2,230 entries) is imported and the registry snapshot is built (61 insurers, 1,935 products, 274 UIN exports). On: `HOLDINGS_ENABLED`, `MEMORY_ENABLED`, `CHAT_ENABLED`, `CHAT_MODEL_ENABLED`, `SARVAM_OCR_ENABLED`, `POLICY_FACTS_ENABLED`, `REFERENCE_DATA_ENABLED`, `DOCUMENT_READBACK_ENABLED`. `MODEL_PROVIDERS=anthropic` is pinned so Gemini is never routed; no Anthropic, OpenAI or Voyage key is set, so chat answers through the no-key path (code, stored facts, wording search) and embeddings are skipped. Owner decision 2026-11-15: the chat model will be Gemini Flash once approved (then `MODEL_PROVIDERS=gemini` plus a `gemini` chat grant in the beta BFF); OpenAI is used only for FSS insurer-PDF parsing, never for CoverSaath chat. Off: `POLICY_EVIDENCE_ENABLED` and `POLICY_STRUCTURING_ENABLED` (they use `LLM_PROVIDER=google`, Gemini, held), `ANALYTICS_ENABLED` (no PostHog key), voice (no route, O5). Not yet walked end to end on prod with a real PDF.

## Merged in this run

| PR | What | Where |
|---|---|---|
| #97 | IDA reference fetch and insurer detection for a holding | `src/backend/services/holding-product-service.js`, [ida-sync runbook](../runbooks/ida-sync.md) |
| #98 | Model gateway: provider routing, Anthropic adapter, redaction gate, `provider_calls` (056) | ADR 0030, `src/features/ai-analysis/` |
| #99 | Collate, conflicts and pipeline orchestration | `src/backend/services/holding-pipeline.js` |
| #96, #104 | Holdings, memory facts, conflicts, declarations, premium payments and dues (048-052) and their routes; a holding is created when OCR completes | ADR 0032, `src/server/routes/holding*-routes.js` |
| #102 | `memory_chunks` with pgvector, Voyage embeddings through the gateway, chat v1 threads, SSE turns and traces (053-054), procedure planning | ADR 0029, ADR 0031, [chat-and-memory runbook](../runbooks/chat-and-memory.md) |
| #105 | `network_hospitals` (055), sync job, `GET /api/v1/holdings/{id}/hospitals?pincode=` | [ida-sync runbook](../runbooks/ida-sync.md) |
| #106 | Consent-gated `analytics_outbox` (057) and PostHog drain in the worker | ADR 0033 |
| #108 | CI verify job uses a pinned pgvector PostgreSQL 17 image (merged) | [ci-gates](../runbooks/ci-gates.md) |
| #109 | Gitleaks allowlist for the secret-scan false positive (merged) | `.gitleaks.toml` |

Merged after that (#110 to #125, 2026-11-11 to 2026-11-12), all on main:

| PR | What | Where |
|---|---|---|
| #110, #112 | Wave D current-state docs; Wave E audit of the complete.md run | [audit](../audits/2026-11-13-complete-audit.md) |
| #111 | Holdings consent on PUT and pay routes, drain shutdown (S-D4) | `src/server/routes/holding-records-routes.js` |
| #113 | Hospital lookup filters by the holding's insurer (audit F3) | `src/server/routes/holding-hospitals-routes.js` |
| #114 | Current exact consent before chat and embed provider calls (audit F1, 058) | `src/backend/services/provider-consent.js` |
| #115 | Chat integrity: registry recipients, number check, owner-only facts, wording sources (audit F2, F5, F7) | [chat-and-memory runbook](../runbooks/chat-and-memory.md) |
| #116 | Shared per-adult limits in PostgreSQL, fail closed (ADR 0014 D9, D10) | `src/backend/services/shared-window-limiter.js` |
| #117 | Job worker runs inside the Fly container; prod journey test | `docker/entrypoint.sh`, `tests/prod-journey.test.mjs` |
| #118, #122, #125 | Main CI repairs after the merges above | CI |
| #119 | No-key chat funnel (deterministic wording search) and per-provider consent failover | `src/integrations/model-routing/` |
| #120 | Grounded XML prompt pack for every model purpose | `src/features/ai-analysis/prompt-pack.js` |
| #121 | Two-document holding: wording linked to a holding, chat cites the wording page (065) | `src/server/routes/holding-documents-routes.js` |
| #123 | Provider SDK adapters (OpenAI, DeepSeek, Kimi, Anthropic) and SDK upgrades | `src/integrations/` |
| #124 | README refresh | `README.md` |

How to run the P0 journey (two PDFs, one holding, facts, chat): [demo-journey runbook](../runbooks/demo-journey.md); not run against live providers.

Earlier in the same run (already on main): sessions and JWT (045, ADR 0027), sync change log (046, ADR 0028), person records (047, ADR 0026). Migrations now run 001 to 065 (057 analytics outbox, 058 chat turn consent grant, 065 holding documents; numbers 059 to 064 are not used); the schema is in [data.md](../architecture/data.md).

## Live run and target flow (2026-11-14)

First live run (real ClamAV and Sarvam OCR, stub FSS, synthetic PDFs): [audit](../audits/2026-11-14-live-run.md), [runbook](../runbooks/live-run.md). Found and fixed: the Sarvam layout tag `reference` failed OCR for every document. Chat on the product path: 47/80 correct, 19/20 expected-unknown questions answered anyway (trust is the top gap). Owner's target architecture and its map to code: [target flow](../architecture/target-flow-2026-11-14.md). Real-data rule change, PDF sanitising and the memory document need owner sign-off and ADRs.

## Feature flags

Every flag is off unless the value is exactly `true`.

| Flag | Gates |
|---|---|
| `HOLDINGS_ENABLED` | Holdings, declarations, premiums, dues, hospitals routes and the holdings worker jobs (parse, fetch reference, collate, detect insurer, `reference.import`) |
| `MEMORY_ENABLED` | Memory writes and retrieval, chat v1 threads and turns |
| `CHAT_MODEL_ENABLED` | The model wording step of a chat turn; without it chat answers from code and stored facts only |
| `ANALYTICS_ENABLED` | Analytics enqueue and drain; also needs `ANALYTICS_DISTINCT_ID_SALT`, `POSTHOG_API_KEY`, `POSTHOG_HOST` and an active analytics consent grant |
| `VOICE_AUDIO_RETAIN` | Keeps a voice note's audio document (ADR 0029); the transcript is stored either way, sealed |

Related and pre-existing: `REFERENCE_DATA_ENABLED` (reference import), `SARVAM_OCR_ENABLED`, `POLICY_EVIDENCE_ENABLED`, `POLICY_STRUCTURING_ENABLED`, `POLICY_FACTS_ENABLED`, `CHAT_ENABLED` (chat v0).

## Open gaps

- Chat procedure planning (`planProcedure`) is not wired to `network_hospitals`: a procedure answer does not list hospitals.
- Analytics event `voice_turn` is in the allowlist (`src/contracts/analytics-events.js`) but no code emits it: no voice route exists yet. `hospital_search` is emitted by the hospital lookup (result count only).
- The honest-unknown fix (#135) is not yet re-measured against the live-run question set (19 of 20 expected-unknown questions were answered before it).
- Analytics consent: no consent UI exists and the consent and notice wording is a draft. **FOR LEGAL REVIEW.**
- Retention for expired (not revoked) consent is an open owner decision (review F3): expiry blocks new use but does not erase derived data.
- Voice transcript storage, cross-border model calls (Anthropic, Voyage) and all consent, privacy and notice wording are drafts. **FOR LEGAL REVIEW.**
- Tests use local stubs and a local PostgreSQL 17 with pgvector. Gemini is active: prod chat model is `gemini-3.8-flash` (seen in production `provider_calls.model`, 2026-12-01; env override of the code default in `src/integrations/gemini/index.js:7`); eval budget is a $3 hard cap.
- Migrations run 001 to 078 (078 `document_view_event`; 076 `holding_members`, 077 `holding_setup_revision`). Production runs them on the AWS API host (`docs/runbooks/aws-ec2.md`); a new migration still needs owner approval per environment.
- Rate limit and model budget are shared through PostgreSQL (ADR 0014 addendum); the scan worker and the evidence in-flight cap are still per process.
- Reviews: the no-review order was lifted on 2026-11-19; migration, consent, security, money and AI changes get an independent Opus review again.

## Resume

1. `AI.md`, `AGENTS.md`, this file, then the open issues on the project board.
2. Demo journey: [demo-journey runbook](../runbooks/demo-journey.md). Deploys go to AWS only, with an explicit owner "deploy now" ([aws-ec2](../runbooks/aws-ec2.md)).
3. Checks before claiming done: `npm run check`, `npm run eval:safety`, `git diff --check`, `gitleaks git .`.
