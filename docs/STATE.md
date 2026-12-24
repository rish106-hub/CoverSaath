# CoverSaath state

Condensed 2026-12-01 from `docs/iterations/LATEST.md`, README sections 2-4 and the AWS runbook, at commit `47cfdfa1b73310f4dfdfecf582577af468fc7bc5`. Anything removed in the 2026-12 cleanup is readable with `git show 47cfdfa1b73310f4dfdfecf582577af468fc7bc5:<path>` (the tag `pre-cleanup-2026-12` points at it; the tag is local until pushed).

## 1. How to read the docs

- Agents read three files: `AGENTS.md` (rules and orientation), this file (state, ops, flags, gaps) and `docs/PLAN.md` (roadmap).
- `docs/reference/` is frozen reference. Open a file there only when a task or a code comment cites it. Its index is `docs/reference/README.md`. Paths written inside those files are as of the tag; they may name files that no longer exist.
- Facts here carry a date. A fact that disagrees with code or a test is stale: trust the code and fix this file.

## 2. Production (as of 2026-12-07)

- **Live for real users since 2026-11-29.** Production holds real personal data. Everything outside the production database stays synthetic: code, logs, prompts, fixtures, tests, commits, local databases. Never copy production rows to a laptop or into a chat.
- **Hosting: AWS only**, region `ap-southeast-2`, two EC2 hosts with Elastic IPs and a local PostgreSQL 17 (pgvector) each. API host `ssh coversaath-syd`: container `coversaath-api` (API process, job worker and ClamAV under one entrypoint that stops all three if one stops), container `coversaath-web` (the app and its BFF, loopback port 3200), Caddy on 80/443, PostgreSQL container `coversaath-db`. FSS host `ssh coversaath-fss`: insurance-data-api plus its worker and PostgreSQL behind Caddy. Fly is retired (machines stopped 2026-11-28); never deploy, migrate or set secrets there. Runbook: `docs/reference/runbooks/aws-ec2.md`.
- **Deployed versions (2026-12-22)**: backend `9338ab40` (#795, #798, #799, #800, #801; shadow hook and verdict engine dormant, flags unset; 0 migrations; rollback tag `coversaath-api:pre-2026-12-22e`); before it `ebb69e26` (#796); before it `e2b20294` (#793, TPR S2 holding record, dormant: `POLICY_RECORD_ENABLED` unset; deployed 2026-12-22 with migration 097; rollback tag `coversaath-api:pre-2026-12-22c`); before it `9f68f730` (#790, #791, TPR S1 readers and `product_terms_read` job, dormant: `PRODUCT_TERMS_READ_ENABLED` unset; deployed 2026-12-22, no migrations; before it `5f9bbb26` (#782 to #788, migrations 095 and 096, 2026-12-22), `c6d0f4ea` (#774 to #781, 2026-12-21), `5cfa7693` (#773, privacy gate v17, 2026-12-21) and `32623f07` (#767, #768, #769, 2026-12-20)), frontend container `coversaath-web` from Knowvia Frontend `e22c887` (rebuilt 2026-12-16; rollback tag `coversaath-web:pre-2026-12-16a`). Before them backend `86cd659` (#576, deployed 2026-12-08; rollback tag `coversaath-api:pre-2026-12-08a`, before it `9db0b06` with `coversaath-api:pre-2026-12-07j`, before it `eb11a0c` with `coversaath-api:pre-2026-12-07i`, earlier `coversaath-api:pre-2026-12-07g` for the migration 086 deploy), FSS `5bfa429` (rollback images `fss-api:pre-pr55-2026-12-07` and `fss-ingest:pre-pr55-2026-12-07`). `CHAT_CLAIM_ROUTE_ENABLED` is off.
- **Deploys** need an explicit owner "deploy now". Migrations are not run by the start script: after a change that adds one, run `sudo /opt/coversaath/local-db.sh` on the API host (safe to repeat, keeps data and keys). A new migration needs owner approval per environment.
- **Migrations**: 001 to 094 on prod (093 `payment_retention` and 094 `payment_reversals` applied 2026-12-12; 083 `insurer_replies` and 084 `reviewed_product_terms` applied on prod 2026-12-05; 085 `holding_claim_kind` and 086 `holding_member_age_band` applied 2026-12-07). Append-only: CI fails any edit of an existing migration.
- **Model**: Gemini is active. The prod chat model is `gemini-3.6-flash` (switched from 3.8 on 2026-12-01: 3.8 timed out), an env override of the code default in `src/integrations/gemini/index.js:7`; check `provider_calls.model` before any model fix. Eval budget is a $3 hard cap (held amounts count until RM1.2 releases them). `CHAT_DAILY_BUDGET_USD` (default 0.5) caps production chat per household per day.
- **Flags**: every flag is off unless its value is exactly `true` (`APP_EVENTS_ENABLED` is on unless `false`). On in production (read from the host 2026-12-07, #432): `CHAT_ADMISSION_FOCUS_ENABLED`, `CHAT_CASE_RETRIEVAL_ENABLED`, `CHAT_CLAIM_ROUTE_ENABLED` (since 2026-12-20), `CHAT_CLAUSE_VERDICT_ENABLED`, `CHAT_CONTACT_MEMBERS_ENABLED`, `CHAT_DEPENDS_CONTACT_ENABLED`, `CHAT_ENABLED`, `CHAT_LIMIT_DEPENDS_ENABLED`, `CHAT_MODEL_ENABLED`, `CHAT_PED_CONTEXT_ENABLED`, `CHAT_ROUTER_ENABLED`, `CHAT_VERDICT_ENABLED`, `DOCUMENT_READBACK_ENABLED`, `FSS_HANDOFF_ENABLED`, `HOLDINGS_ENABLED`, `MEMORY_ENABLED`, `PAYMENTS_ENABLED`, `POLICY_FACTS_ENABLED`, `REFERENCE_DATA_ENABLED`, `SARVAM_OCR_ENABLED`. Turned off 2026-12-24: `REVIEWED_TERMS_ENABLED`, because chat showed reviewed waits without the limits in their scope note (#839). Keep it off until the claim route no longer treats an unread co-pay, room rent limit or maternity wait as none: with it on, rows skipped for their scope note leave those values unread. Every other flag is not set, so off.
- **Reference data on prod** (2026-11-15 import, owner approved): 61 insurers, 1,935 products, 274 UIN exports in the registry snapshot.
- **Payments**: Razorpay, `PAYMENTS_ENABLED` on in production with live keys (read 2026-12-07, #432). No refunds by any path. Price and no-refund wording are FOR LEGAL REVIEW.
- **Case cap**: `MAX_ACTIVE_CASES=1000` (raised 2026-12-06 after synthetic households filled the cap, #511). Per-household limit `MAX_ACTIVE_CASES_PER_HOUSEHOLD` (default 20, code `HOUSEHOLD_CASE_CAPACITY_REACHED`); the global cap stays as the safety net (#511).
- **Not yet done**: the owner's real PDF walked end to end on production (RM6); a timed restore drill (RM0.3).

## 3. Architecture

Three repositories plus a landing site:

| Repo | Role |
|---|---|
| `CoverSaath` (this one) | Backend API, job worker, schema, evidence, rules, chat. Node 25+ ES modules, one process image, one PostgreSQL database |
| `CoverSaath-Frontend` | The app and its server-side BFF (Next.js). The BFF calls this API server to server; the API answers 403 to any `Host` other than loopback or `PUBLIC_HOSTS`, and to any browser `Origin` except the dev one. No CORS |
| `insurance-data-api` (FSS) | Insurer wording and product facts by UIN; answers CoverSaath handoffs. TypeScript API and worker plus a Python PDF worker |
| `Knowvia_website` | Landing page and waitlist only (frozen) |

Modular monolith, one database. Code map: `src/server` (routes, auth, host and origin guard), `src/backend` (services, repositories, migrations, security), `src/features` (input, policy-evidence, policy-structuring, insurance-rules, household-reasoning, household-memory, holding-setup, policy-members, question-bank, chat-answer-guard, ai-analysis), `src/integrations` (provider adapters, import through `src/integrations/index.js` only), `src/contracts` (closed registries and error codes).

**Pipeline.** Upload (consent first) -> ClamAV scan -> Sarvam OCR -> holding created -> insurer detected from the text -> two jobs in parallel (own-PDF parse; FSS handoff and UIN pack pull, async, signed notice) -> collate facts -> members and declarations -> setup machine (`src/features/holding-setup/`) -> chat.

**Chat ladder** (`src/backend/services/chat-v1-service.js`): declines first (personal data, claim decisions, registry ids, medical advice, other insurers, off-topic) -> member answers -> memory-first (owner cover questions by code from the household cover memory) -> code question bank (`CHAT_QUESTION_BANK_ENABLED`) -> model source router -> wording search and the model answer. Every answer passes the answer guard C0-C10 before it is stored or streamed. The model never decides consent, eligibility, money or release.

**AI layer.** One provider-neutral XML prompt per purpose (`src/features/ai-analysis/prompt-pack.js`; the chat system prompt v6 is word for word `tests/fixtures/chat-prompt-v6-draft.md`). Routing chain for chat: gemini, anthropic, openai, deepseek, kimi (`src/integrations/model-routing/index.js`); a provider with no key or not in `MODEL_PROVIDERS` answers a typed unavailable and the next is tried. DeepSeek and Kimi are China-hosted processors and stay out of `MODEL_PROVIDERS` until legal review. Every call goes through the privacy gate and current exact consent, is recorded in `provider_calls` (counts, payload hash, `prompt_version`), and its output is only `extracted_unverified`, `conflicting` or `unknown`.

**Security shape.** Household ownership is checked on every protected read and write. Sensitive text columns are sealed (`enc1.`/`enc2.` envelopes through `src/backend/security/column-crypto.js`) and never searched in SQL. Every table enables RLS and revokes `anon` and `authenticated` in its own migration. Revocation erases derived data; every derived store has an erasure path and a test. Rate limit, model budget and the evidence claim are shared through PostgreSQL and fail closed with 503 if the database errors. Audit events are append-only and hash-chained. Consent, privacy and legal wording is a draft FOR LEGAL REVIEW; the processor register and purpose registry are in `docs/reference/architecture/`.

## 4. Feature flags (all off unless exactly `true`)

Production on/off as of 2026-12-07 is in §2; an "off" in a row below is the default.

| Flag | Gates |
|---|---|
| `SARVAM_OCR_ENABLED` | OCR jobs through Sarvam |
| `POLICY_STRUCTURING_ENABLED`, `POLICY_EVIDENCE_ENABLED` | Clause structuring runs; evidence retrieval (both use Gemini, `LLM_PROVIDER=google`) |
| `STRUCTURING_MAX_INPUT_BYTES`, `STRUCTURING_MAX_OUTPUT_TOKENS` | Structuring gateway caps (default 64_000 bytes, 16_000 tokens). Each call reserves the bytes it sends x the input rate plus the output cap x the output rate, never more than the cap-based amount (#742) |
| `POLICY_FACTS_ENABLED` | Policy facts, fact evidence and their worker jobs |
| `DOCUMENT_READBACK_ENABLED` | Deterministic read-facts and passages routes (no model call) |
| `REVIEWED_TERMS_ENABLED` | Chat read-time overlay of owner-reviewed insurer terms (`reviewed_product_terms`, FS1 T4) onto a holding's facts; off is byte-identical |
| `REFERENCE_DATA_ENABLED`, `FSS_HANDOFF_ENABLED` | Reference import; FSS handoff, signed notice route, hourly poll (needs the `REFERENCE_DATA_*` settings) |
| `HOLDINGS_ENABLED` | Holdings, declarations, premiums, dues, hospitals routes and holdings worker jobs |
| `MEMORY_ENABLED` | Memory writes and retrieval, chat v1 threads and turns |
| `CHAT_ENABLED`, `CHAT_MODEL_ENABLED` | Chat v0; the model wording step (without it chat answers from code and stored facts) |
| `CHAT_ROUTER_ENABLED`, `CHAT_QUESTION_BANK_ENABLED`, `CHAT_MEMORY_FIRST_ENABLED` | Model source router; code question bank (after every decline, before the router); memory-first answers |
| `CHAT_VERDICT_ENABLED` | Code-owned verdict lead on coverage yes/no answers: Yes. / No. / Depends - check with your insurer. Also answers claim-shaped case questions that name a treatment ("papa ka diabetic foot ulcer, claim milega?") with the policy wording plus "The final claim decision is your insurer's." instead of the claim decline (S2); exactly `true`, default off |
| `CHAT_CLAIM_ROUTE_ENABLED` | Claim-route answer card (#503). A "which cover do I claim / claim or pay cash" question that matches the whole-question matcher gets a route card built from `routeClaim()` (code only), or a list of the answers it still needs. Runs after every decline except product advice, which it replaces for matched questions only; exactly `true`, default off. Wording is FOR LEGAL REVIEW. Until #501 stores the answers, the built-in loader always returns the needs-answers card. |
| `CHAT_ANSWER_REPAIR_ENABLED` | Chat answer with more than 2 sentences: drop trailing sentences that carry no number, condition or negation instead of rejecting it as invalid_schema (S3a); off. The failing schema check is always logged as `schemaField` on `chat_model_failed` |
| `CHAT_CASE_RETRIEVAL_ENABLED` | Case-question retrieval (S3): a bill above the largest held sum insured adds the sum insured, restoration and no-claim-bonus facts and wording and lets held facts reach the model (after every decline); a story-shaped question retrieves on its topic words only (the model, declines and verdict still read the full question); on in production (read 2026-12-24) |
| `CHAT_TYPO_ROUTE_ENABLED` | Typo-triggered router (RW2-T3, needs `CHAT_ROUTER_ENABLED`): a token the linked wording never prints that sits near a topic word sends the turn to the router, and code applies only near, non-inflection topic-word fixes the person did not already type, in the person's own words (declines re-read the fixed text); off |
| `CHAT_STORY_PART_FLOOR_ENABLED` | Per-part story floor (RW2-T1): with story retrieval on, one part of the story focus may admit an insurer floor line when it shares a non-weak term with the question sentence (or is the pre-existing waiting period part). Off: floor unchanged. Only the insurer floor call; the vector floor and ranked mode are unchanged. |
| `CHAT_EXCL08_FILLER_ENABLED` | Cosmetic or plastic surgery exclusion (Excl08) code No accepts filler words in the ask ("stuff", "bhi", "wala"); carve-out, negation, person, plan and body-part words still give no verdict (RW2-T2, #652); off |
| `CHAT_TOPIC_CORE_ENABLED` | Cosmetic, maternity and AYUSH clause verdicts read a Hinglish, Indic-script or filler-story question as its core topic ask when every other word is a known filler word; any unknown word keeps today's path (#663); off |
| `CHAT_INDIC_DIGITS_ENABLED` | Indic digits (Devanagari, Bengali, Tamil, ...) in the processing copy of a chat question are read as ASCII digits, after the identifier strip; the stored turn keeps the person's own digits; off |
| `CHAT_PED_CONTEXT_ENABLED` | PED context on disease and case answers (S7): reads each member's printed and declared conditions after every decline; open or unknown PED wait makes the verdict Depends; on in production (read 2026-12-24) |
| `CHAT_ADMISSION_FOCUS_ENABLED` | In-patient line for unnamed illnesses and listed specific-wait rows (#393 F3); on in production (read 2026-12-24) |
| `CHAT_CLAUSE_VERDICT_ENABLED` | Yes or No from the cited insurer wording clause for exclusion and named-benefit questions; on in prod since 2026-12-04. Cosmetic-exclusion No only for a plain cosmetic ask on the exact standard Excl08 clause where every other same-topic line is that clause or one of 14 known standard lines, else Depends (Q257-R2) |
| `CHAT_LIMIT_DEPENDS_ENABLED` | Depends lead for room-rent-limit and co-payment questions whose cited insurer line defers to the schedule, a named plan or a zone/tier (VQ1); also per-plan pre-existing-disease wait lists and co-payment turns where the model found no value but the cited line defers (Q257); on in prod since 2026-12-06 |
| `CHAT_FEEDBACK_ENABLED` | Thumbs feedback on chat answers (PUT /chat/turns/{id}/feedback), `answer_shown` / `answer_feedback` analytics and the once-per-adult NPS prompt (S5); exactly `true`, default off |
| `CHAT_CONTACT_MEMBERS_ENABLED` | Insurer helpline and who-is-covered answered from memory without memory-first; on in production (read 2026-12-24) |
| `CHAT_DEPENDS_CONTACT_ENABLED` | Depends contact card: a Depends answer carries the holding's insurer contacts; on in production (read 2026-12-24) |
| `CHAT_DEPENDS_REASON_ENABLED` | Every Depends answer adds why it depends and what settles it, and names the shown contact by its label (wording FOR LEGAL REVIEW); off |
| `POLICY_DIGEST_ENABLED`, `CHAT_DIGEST_ENABLED` | Digest build job (one model call per holding); chat reads the stored digest first |
| `PRODUCT_TERMS_READ_ENABLED` | Product terms read job (TPR S1): each insurer wording read once into the term catalogue after a pack pull; rule reader plus two model readers behind the chat gateway; machine rows never give a Yes or No. Off and never flipped in S1; the flip is a paid-run go (owner) |
| `PRODUCT_TERMS_DAILY_BUDGET_USD` | Day cap for the product terms read model readers, default 1.00 (a number above 0). The owner confirms the number before any flip of the flag above |
| `POLICY_RECORD_ENABLED` | Holding record (TPR S2): collate keeps allow-listed scoped readings (sub-limits, named waits, exclusion codes, bonus years; never a member position) and the four holding keys; scoped conflicts are stored but hidden from every app and chat view. Off is byte-identical; nothing in chat reads the record yet |
| `CHAT_RECORD_SHADOW_ENABLED` | Shadow verdict (TPR S3 W7): after a committed chat turn, fills the question form by code, builds each holding's typed record, runs the verdict engine and logs one `chat_record_shadow` event of closed codes (no text, ids or numbers). The served answer, stored turn and provider calls are unchanged; capped at 2 s and 5 holdings. Off; no production product-terms source yet |
| `CHAT_WORDING_NOT_READ_ENABLED` | Off. Single policy whose FSS handoff ended without a match: the not-found line says the insurer's policy wording was not read (answer path D3; wording FOR LEGAL REVIEW). |
| `CHAT_SLOT_LABEL_FIT_ENABLED` | Off. Multi-policy model slot labels with a plan tag are fitted to the gateway's 200-character label bound (short conditional label, then the plan names clipped) so the model call is not refused (answer path D2; short label FOR LEGAL REVIEW). |
| `CHAT_CARD_SHADOW_ENABLED` | Comparison card shadow (CARD-D1, #814): after a committed chat turn, for an `is_covered` question the form already reads, builds every held policy's record (with its insurer-wording terms when the FSS link belongs to the household), runs the verdict engine per policy and logs one `chat_card_shadow` event of closed codes and counts (no ids, quotes or text). The card has one filled row (covered or excluded) and no household-level answer; nothing a user sees changes. Capped at 2 s and 5 holdings. Off. FOR LEGAL REVIEW: compare-card fixed texts |
| `CHAT_CHECKED_TERMS_ENABLED` | Off. Loads the checked (owner-reviewed) insurer terms of each held product, through its high-confidence wording link, for the evidence bundle. A term is firm only when its quote backs the value and nothing narrows it or disagrees with the household's own papers; machine-read rows back Depends only. No effect until the chat hook lands (EB-A3, #839). |
| `CHAT_BUNDLE_FALLBACK_ENABLED` | Code-built Depends from on-topic printed lines when the model says unknown. Off. When the model says unknown and one holding's floor lines share the question's code topic (classifyChatMessage keys equal), code writes a Depends above at most 2 of those lines (EB-B3, #848). Not eligible for flag-on until the owner's paid real-model probe. FOR LEGAL REVIEW: reason text |
| `QUESTION_FORM_WORD_COVERAGE_ENABLED` | Question reader word coverage (EB-A2c, #853): the code question form places more closed phrases and ask rules (before/after-hospital costs, how many days, grace, Hinglish din/mahine, childbirth, claim intimation/submission, waiting-period lists, restore, how long before covered). Read only by the two shadow runs; no served answer changes. Off |
| `POLICY_DOC_PROSE_ENABLED` | Guarded prose pass over fact sentences; never stored |
| `DOCUMENT_VIEW_ENABLED` | Owner-only PDF view route and quote highlight |
| `ANALYTICS_ENABLED`, `VOICE_AUDIO_RETAIN` | Consent-gated analytics outbox (also needs salt, key, host and an active grant); keep voice-note audio. Provider-side deletion on erasure or withdrawal (migration 089) runs only when `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID` and `POSTHOG_PRIVATE_API_HOST` are set; `ANALYTICS_ERASURE_DRAIN_MS` sets its interval. The PostHog delete is off until these three are set, after owner probe O8; requests queue meanwhile |
| `PAYMENTS_ENABLED` | Paid policy slot routes (migration 067); off answers 503 |
| `RATE_LIMIT_BACKEND`, `MODEL_BUDGET_BACKEND`, `EVIDENCE_CLAIM_BACKEND` | PostgreSQL by default; `memory` is the test-only off switch |

Settings are documented in `.env.example`. Never read or print `.env*` or `.local/`.

## 5. Ops essentials

- **Check a deploy**: `curl -s https://<ip-with-dashes>.sslip.io/api/v1/ready`; `ssh coversaath-syd sudo /opt/coversaath/smoke.sh` (runs on the host, no paid call, leaves one synthetic household).
- **Deploy API** (from the repo root on a laptop, after the owner's go): `git archive --format=tar.gz HEAD | ssh coversaath-syd 'sudo mkdir -p /opt/coversaath/src && sudo tar -xzf - -C /opt/coversaath/src'`, copy `ops/aws/*` as the runbook lists, then `ssh coversaath-syd 'cd /opt/coversaath/src && sudo docker build -t coversaath-api . && sudo /opt/coversaath/start.sh'`. The image is built from committed files only (`git archive`), so nothing git-ignored reaches the host. Exact steps, the frontend deploy, the FSS host, nightly backups to S3, key backup, hardening and tear down: `docs/reference/runbooks/aws-ec2.md`.
- **Money and incidents**: `docs/reference/runbooks/payments-test-mode.md`, `incident-response.md`, `db-roles.md` (current incident runbook, processor register and vendor requests: `docs/privacy/README.md`), `alerts.md` (metrics endpoint and alert rules; `ops/alerts.rules.yml`).
- **Demo journey** (one household, schedule PDF plus wording PDF, holding, facts, grounded chat): `docs/reference/runbooks/demo-journey.md`.
- **Local tests**: Node 25+, `npm ci`, PostgreSQL 17 with pgvector in `TEST_DATABASE_URL` (`docs/reference/runbooks/local-postgres.md`); set `REQUIRE_POSTGRES=1` or DB tests skip silently. Commands: `npm run check`, `npm run eval:safety`, `node scripts/eval-chat-quality.mjs` (offline), `git diff --check`, `gitleaks git .`. A privacy-scan timing test (200 ms) can fail under a loaded full run; rerun it alone first.
- **Provider features** (`SARVAM_OCR_ENABLED`, `POLICY_EVIDENCE_ENABLED`, `POLICY_STRUCTURING_ENABLED`) cost money per call. Tests use local stubs; live tests (`test:sarvam-live`, `test:gnani-live`) are opt-in.
- **Reviews**: migration, consent, security, money and AI changes get an independent Opus review. AI review bots (CodeRabbit and similar) never gate merges; the required CI check is `verify`.
- **Health check** (#756): `.github/workflows/health-check.yml` runs hourly and SSHes to the API host with a forced-command key (secret `HEALTH_SSH_KEY`, pinned host key `HEALTH_SSH_KNOWN_HOSTS`, variable `HEALTH_SSH_HOST`). The key runs only `/opt/coversaath/health-check-remote.sh` (source `ops/aws/health-check-remote.sh`). Port 22 is open to 0.0.0.0/0 for it (owner decision 2026-12-20; key-only sshd, `AllowUsers ec2-user`). A failed run e-mails the owner. Replaces the Supabase-era set-up in `docs/reference/runbooks/monitoring.md` "Alert delivery".

## 6. Open gaps

- Chat procedure planning (`planProcedure`) is not wired to `network_hospitals`: a procedure answer does not list hospitals.
- Analytics event `voice_turn` is allow-listed but nothing emits it (no voice route). Analytics consent has no UI and its wording is a draft.
- Retention for expired (not revoked) consent is an open owner decision (review F3): expiry blocks new use but does not erase derived data.
- Voice transcript storage, cross-border model calls (Anthropic, Voyage) and all consent, privacy and notice wording are drafts FOR LEGAL REVIEW.
- Still per process (not shared through PostgreSQL): the scan worker and the evidence in-flight cap.
- Paid chat arm is not good enough yet (M3b: 9 of 21 wording questions right, schema rejects, timeouts, slow router); RM1 in `docs/PLAN.md` fixes it. Deterministic V08 dev arm: 83/301 correct, 93/301 false declines.

## 7. Run log (last 10 rows, newest first)

| When | What |
|---|---|
| 2026-12-16 | Prod frontend container rebuilt from Knowvia Frontend `e22c887`; rollback tag `coversaath-web:pre-2026-12-16a`; unused images `postgres:17-alpine` and `pgvector/pgvector:pg17` removed from the API host; smoke passed |
| 2026-12-12 | Prod deployed `1676704d` (#685) with migrations 093 `payment_retention` and 094 `payment_reversals` (owner approved); backup ok, schema valid, smoke passed, rollback tag `coversaath-api:pre-2026-12-12a` |
| 2026-12-07 | Prod deployed `cd5e0d7` (#517 co-pay entry-age Depends; #516 CI grading is CI-only); no migration, backup ok, smoke 12/12, rollback tag `coversaath-api:pre-2026-12-07`; 1-call paid probe E02-q07: HTTP 200, no wrong verdict; G3 (#418) closed on the 0-wrong-verdict bar, accuracy work in #513 |
| 2026-12-07 | Prod flag list read from the host and recorded in §2 (#432): 20 flags on, Razorpay live, `MAX_ACTIVE_CASES=1000` |
| 2026-12-06 | G3 paid rerun on prod `54ccd8a` (#506, #507, #509 deployed): v3 112/210 (flat), v2 114/210 (flat), 1 wrong verdict (E02-q07: co-pay that applies only from age 61 answered Yes for members aged 34 and 32), 2 overclaims (E06-q07, E13-q07); 4 rows gained, 4 lost (3 model variance, E15-q05 by owner choice); E18-E21 rerun after a Gemini balance refill; prod `MAX_ACTIVE_CASES` raised to 1000 (synthetic households filled the default 100, #511); spend about $0.69 |
| 2026-12-06 | Prod deployed `54ccd8a` (#509: wording state `fss` when chat can read the linked FSS pack, closes #445); no migration, smoke passed |
| 2026-12-06 | Prod deployed `f2eb060` (#506: per-plan pre-existing-disease waits and co-payment get a Depends lead with a reason) and `21d3b63` (#507: cosmetic exclusion No only on the exact standard Excl08 line with a plain ask, else Depends); no migration, smoke passed; replay on the saved 210 rows expects v3 113, 0 wrong verdicts (E15-q05 lost by owner choice) |
| 2026-12-06 | Prod deployed `01c5915` (#483, #488, #490; no migration), `CHAT_LIMIT_DEPENDS_ENABLED` on; G3 paid rerun: v2 114/210 (was 103), v3 112/210 (was 91), 0 wrong verdicts, 0 overclaims, spend about $0.57 |
| 2026-12-06 | #487 scorer v3 merged (frozen baseline 94/210, v2 106; blind check 124/126 agree); #488 cover-verdict fix merged (replay v3 93 -> 109, 0 wrong verdicts); #483 merged; prod still `ecbc2dd`, #483/#488 not deployed; owner go for `CHAT_LIMIT_DEPENDS_ENABLED` after L1 merges and deploys |
| 2026-12-06 | G3 rerun settled at 106/210 (stale host scorer explained the 91); ADR records and citations removed (#479, #480); #481 trailing clarifier judged with its verdict question; #482 held-wait answer for a named listed condition (replay 107/210); prod redeploy of `ecbc2dd` + paid rerun in progress; #483 benefit-Yes holes in CI |
| 2026-12-20 | Prod deployed `32623f07` (#767 own-claim outcome decline, #768 claim part after the wait lead, #769 claims-expert e2e service test + wiring fixes); 0 migrations, smoke 14/14, rollback `coversaath-api:pre-2026-12-20i`. `CHAT_CLAIM_ROUTE_ENABLED=true` set for all households (owner go); e2e score 24/60 at switch-on |
| 2026-12-21 | Prod deployed `5cfa7693` (#773 privacy gate v17), then `c6d0f4ea` (#774 at-rest test fix, #775 chat keeps the code clause verdict, #777 printed UIN compared at confirm, #780 member header search, #776 prose pass, #778 one slot rule at upload and confirm, #779 per-holding unread rule, #781 pasted earlier turns stubbed for unread households); 0 migrations, no flag change, smoke 14/14, rollback `coversaath-api:pre-2026-12-21` |
| 2026-12-22 | Prod deployed `5f9bbb26` (TPR S0/S1 dormant: #783 provider_calls turn id, #784 term catalogue, #785 offline eval harness, #786 product_term_reads store, #787 gateway tasks, #788 synthetic fixtures; #782 docs) with migrations 095 `provider_call_turn_id` and 096 `product_term_reads` (expand-only, RLS on, 0 rows); fresh backup first, no flag change (`PRODUCT_TERMS_READ_ENABLED` unset), smoke 14/14, rollback `coversaath-api:pre-2026-12-22a` |
| 2026-12-22 | Prod deployed `9f68f730` (TPR S1 dormant: #790 product term readers, anchor check and agreement; #791 `product_terms_read` job, flagged off); 0 migrations (`Migrations applied: 0`), fresh backup first, no flag change (`PRODUCT_TERMS_READ_ENABLED` unset, handler not registered, 0 queued jobs), smoke 14/14, rollback `coversaath-api:pre-2026-12-22b` |
| 2026-12-22 | Prod deployed `e2b20294` (TPR S2 dormant: #793 holding record, scoped facts kept through collate behind `POLICY_RECORD_ENABLED`, `buildPolicyRecord`) with migration 097 `memory_conflict_scope` (expand-only: `memory_conflicts.scope_key`, pending-conflict index rebuilt with scope; `Migrations applied: 1`, schema valid); fresh backup first, no flag change (`POLICY_RECORD_ENABLED`, `OCR_TEXT_LAYER_FIRST_ENABLED` and `PRODUCT_TERMS_READ_ENABLED` not set), smoke 14/14, ready 200, rollback `coversaath-api:pre-2026-12-22c` (older `pre-*` tag removed). The text-layer-first half of S2 (W4b) is not built: it waits for the hidden-text fix (RCA WS5 E:B1) |
| 2026-12-22 | Prod deployed `ebb69e26` (#796 product_terms_read review fixes, and the merges before it since `e2b20294`); rollback `coversaath-api:pre-2026-12-22d`. Row written after the fact; no flag change (`PRODUCT_TERMS_READ_ENABLED` not set) |
| 2026-12-22 | Prod deployed `9338ab40` (#795 hidden PDF text dropped by the text extractor, #798 code-filled question form not wired, #799 code verdict engine not wired, #800 agent read finds a version's UIN through the public registry, #801 chat record-path shadow hook behind a default-off flag); 0 migrations (`Migrations applied: 0`, schema valid), no flag change (no record-path or `PRODUCT_TERMS_READ_ENABLED` flag set), smoke 14/14, ready 200, rollback `coversaath-api:pre-2026-12-22e` (older `pre-*` tag removed). Not run: a synthetic hidden-text PDF upload on production |

Full earlier history: `git show 47cfdfa1b73310f4dfdfecf582577af468fc7bc5:docs/iterations/LATEST.md`.

## 8. In flight 2026-12-16 (handoff)

- **Production** runs backend `1676704d` and the frontend container from Knowvia Frontend `e22c887` (§2). Every backend and frontend PR opened from 2026-12-10 to 2026-12-16 is merged.
- **Open PRs:** only Dependabot Frontend #162 (motion 15) and #3 (setup-node 7). Both conflict; "@dependabot recreate" was asked on 2026-12-16. Merge #162 when it is clean and CI is green. Check the e2e failure on #3 after it is recreated.
- **Board (project 4), cleaned 2026-12-16:**
  - #678 closed; the remainder lives in #421 (G9).
  - #581 and #582 set to Blocked; their remaining runs wait for an owner go.
  - #372 moved to Backlog; #493 and Frontend #174 supersede it.
  - #674 removed from the board; it is only the Linear sync thread (KNO-242).
  - Frontend #174 stays In progress.
- **Frontend alignment (Frontend #174; owner asked 2026-12-16 for an alignment fix).** The audit measured `e22c887` in mock mode on 33 routes at 1440x900, 1366x768 and 390x844:
  - No horizontal scroll at any width.
  - Signed-in routes share one content edge (main at 232px, h1 at 264px at 1440). The exceptions are /covers/add and /upload, which centre a narrow column (h1 at 664px).
  - Each public page uses its own edge: / has its h1 at 905px (right half), the legal pages at 384px, /welcome at 218px and the 404 page at 476px.
  - On /money, the month element overflows its parent at 1440 and 1366.
  - On /home, 3 to 5 content edges sit 2 to 12px apart (near misses) at 1440 and 1366.
  - At 390, /profile has 3 controls off screen, and /, /home and /family each have one child overflowing its parent.
  - **Next:**
    1. Pin the fix plan: one shared page container and gutter for the app, add-flow and public pages, plus fixes for the defects above.
    2. Ship it as one builder PR after the full vitest run passes.
    3. Check the live result on knowviafrontend.vercel.app.
- **Owner decisions still open:**
  - the 4-letter condition word;
  - go or no-go on the parked items: the T2-FIX1 E4 run, the T3 and T4 Postgres runs, the T1 measurement, the mock fixtures with the new setup wording, B-NEW-14 (dark card), and the /welcome and 404 restyle.
- **Merged branch:** `docs/state-deploy-2026-12-16` (#686) is still on the remote. Delete it only with the owner's OK.

## 9. Earlier handoff 2026-12-07

- **Start here for chat work:** `~/fss-ingest/plan/NEXT-SESSION.md` (outside the repo, on the owner's laptop).
- **Production** runs backend `cd5e0d7` (deployed 2026-12-07, migrations to 084), frontend f73aec8 and FSS b46e3a6. The flags are listed in §2.
- **G3 (#418) closed 2026-12-07** on the launch bar of 0 wrong verdicts. #517 turns a model Yes on an entry-age co-pay line into Depends.
  - Accuracy is v3 112/210 (53.3%) against the 179/210 target, which is now tracked in #513.
  - #513 holds T2, T3, q08 AYUSH (0/21), the golden calls, and the co-pay overclaims E06-q07 and E13-q07.
  - Scorer v3 (#487) is the gate scorer.
- **Budget:** the owner's AI budget is Rs 200. Prove every fix offline on the recorded 210 rows (`~/fss-ingest/e2e/out.dr3-2026-12-06/`) first. Paid steps are 1-call probes unless the owner approves a rerun.
- **CI:** graded per change type (README §5, #515). Run only change-touched tests locally.
- **Owner items:** #313 (real HDFC PDF on prod, post-launch), #511 (synthetic household cleanup and case cap), #446 (paid FSS fix), #453 (age band; needed for a personal co-pay No).
- **Owner answer shape:** verdict first, then a "why, for you" line from the profile, the exact condition for a Depends, and the source last. Code owns the verdict, dates and maths.
