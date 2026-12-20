# CoverSaath plan

Condensed 2026-12-01 from `docs/exec-plans/active/roadmap-2026-12.md` (PR #337, owner decisions recorded 2026-12-01). The full text is at `git show 47cfdfa1b73310f4dfdfecf582577af468fc7bc5:docs/exec-plans/active/roadmap-2026-12.md`. UX research (PR #349): `git show 1405c75c:docs/research/aligned-apps-insights-2026-12.md`. Current state: `docs/STATE.md`.

Binding rules: `AGENTS.md` invariants. Code decides consent, eligibility, money and release; model output is only `extracted_unverified`, `conflicting` or `unknown`; privacy gate and current exact consent before every provider call; new sensitive stores are sealed, have RLS and an erasure path; synthetic data everywhere outside production; all consent, health and legal wording is a draft FOR LEGAL REVIEW. Synthetic example family: Ravi Verma (self), Asha (spouse), Kabir (son), Sunita (mother).

## Next: B2C ledger 2027 (approved 2026-12-08)

- **Plan:** `docs/ledger/plan-2027.md` (Parts A-F: facts, rationale framework, modules M0-M8, data inventory, claim engine v2, board).
- **Ledger:** `docs/ledger/` (one file per module) and the Claude Doc https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg.
- **Board:** https://github.com/users/rish106-hub/projects/6. Review R 1-17 Jan 2027; MS1 7 Feb, MS2 28 Feb, MS3 21 Mar, MS4 11 Apr, MS5 2 May.

## 0. Now: launch 2026-12-07 with accurate chat (2026-12-05)

- **Goal:** the G3 chat gate (#418) reaches 85% strict on the 210-row E2E set with 0 wrong Yes/No. It is at 49% offline today.
- **Order:**
  1. Line windowing P5 plus benefit scope P7.
  2. Q06 clarifier P3 with printed code anchor P2b.
  3. AYUSH and code forms P1/P2.
  4. Schema fix P6 (after the paid probe P-A).
  5. Verdict-plus-reason scorer.
  6. One paid confirm run (owner go).
- Each fix is proven by the offline rescore before its PR.
- **Plan and state:** `~/fss-ingest/plan/NEXT-SESSION.md` and `~/fss-ingest/plan/g3-fail-diagnosis.md`. The owner plans the order with the next agent.

## 1. Goal and shape

A family health-policy app: after one PDF upload the person confirms the insurer card, then taps through who is covered, ages, conditions told to the insurer and (optionally) not told, and ends with a profile of what the policy says. Chat then answers any question about the policy correctly, within topic limits, at a considered pace. Later, one personal insurance memory across policies.

Most plumbing exists: setup steps, member store, PED rule, member-aware chat, source links and the owner PDF route are merged and deployed. The deterministic chat gate is met on AWS. The paid chat arm is not good enough yet (M3b: 9/21 wording questions right).

Milestones RM0 to RM7 plus payments side track P. Chosen approach: harden what exists (one backend-owned setup machine, `src/features/holding-setup/`; one code-composed household memory; one chat ladder, `chat-v1-service.js`); chat reliability (RM1) and setup backend (RM2) first in parallel, app screens (RM3, RM4) after contracts are fixed, bank growth (RM5) after RM1. Rejected: a rewrite around a stored model-written "memory.md" (already rejected it); app screens first (would freeze a step contract Q2 changes); a long form; a pricier "expert" model under the $3 cap; stored answers per question; an embedding matcher (new dependency, no measured need).

Setup keeps five mandatory taps plus one optional step, contract bumped to `holding-setup/v2` before any screen. Ages are shown and stored as an **age band** per member (for example 31-45); a DOB is never stored. Memory is composed on demand (no new table), plus digest where built; a sealed snapshot only if compose p95 exceeds 300 ms.

## 2. Owner decisions (2026-12-01, "rec all")

1. The $3 Gemini cap is the eval budget only; held amounts count until RM1.2 releases them. Production chat has its own daily cap (`CHAT_DAILY_BUDGET_USD`, default 0.5) plus a daily spend alert.
2. Setup v2 split accepted: step 4 "conditions told to the insurer" (prefilled), optional step 5 "not told" (waits for legal review; RM6 can ship without it).
3. Insurer name tiles at launch; logos only from owner-approved files at `public/logos/insurer-<slug>.svg` in the app repo, each FOR LEGAL REVIEW.
4. No digest rebuild spend (about $0.82, #240) now; decide after RM1.
5. Code answers are paced 0.8-1.2 s, listing only stages that really ran, behind an app setting that can be turned off.

## 3. Target flow (screens)

Time budgets are targets; RM0.5 measures real stage times before RM3 fixes copy. Family of four set up in under 2 minutes of the person's own time, excluding reading (target to measure in RM3, not a claim).

| # | Screen | Automatic | Person confirms | Failure state |
|---|---|---|---|---|
| 0 | Upload and reading | Scan, OCR, holding create, insurer detection. Feedback under 1 s; stage labels from the backend; target under 60 s to the card for a digital PDF of 10 pages or fewer; cap 180 s then "come back in a minute" | Picks the PDF; one-time reading consent | Existing codes (`FILE_TYPE_INVALID`, `PDF_PROTECTED`, `READING_UNAVAILABLE`) map to a fix-it guide |
| 1 | **Insurer confirm card** | Best candidate: logo or name tile, product name, **UIN**; up to 2 alternatives and search | One tap "Yes, this is the one", or pick another, or "Not listed" | No candidate: plan search. Printed UIN differs: show both |
| 2 | **Two jobs, visible** | After "yes" own-PDF parse and the FSS wording fetch run in parallel; two rows with real states from the setup DTO. Reading gates step 3; wording keeps running (may show "on its way" for minutes) | Nothing | Wording missing: "Insurer wording not available yet"; chat answers from the PDF and says so |
| 3 | **People and relations** | Members read from the PDF (`holding_members`), relation printed, age band, page; printed Self row offered as "Is this you?" | Per member card: relation chip from the 9 `MEMBER_RELATIONSHIPS`, "Not on this policy", "Add a person" (the one typed input) | While reading: "Finding the people on your policy", never the fallback. Nobody read: household members as buttons plus "Add a person" |
| 4 | **Conditions told to the insurer** | PED listed on the schedule, prefilled per member as chips, each labelled "read from your policy, page N" | Tick or untick chips; add from 9 conditions plus "Other"; "None" is one tap. If the PDF lists none: "Did you tell the insurer about any condition for <relation>?" | Text outside the lexicon shows as "Other: <as printed>" |
| 5 | **Optional: not told to the insurer** | Nothing prefilled | "Skip" is the primary button; chips, short typed label, or voice (flag off) | Voice off: chips remain. Most sensitive answer: own view and chat risk warnings only, never sent to a model, erasable, must not read as advice to hide anything |
| 6 | **Ready and profile** | Per-member summary by code (relation, conditions, PED end date by `ped-waiting.js`); profile facts (premium, sum insured, dates, seller type) | "Looks right" or an edit link per line; three suggested questions, each checked by code as answerable | Fact missing: "Not found in your policy" with optional "Add it". PED days unknown until wording lands: "waiting for your insurer's wording" |
| 7 | **Profile from the name** | Header name opens a profile sheet: policy profile per holding, people, declared conditions | Optional extras page: purchase channel, agent name, premium mode (intake catalogue) | Backend off: read-only cover memory |

Design rules: recognition over recall, taps over typing; prefill but make every value visible and confirmed per member card (never one "confirm all"); one step at a time; keep the person informed and give an exit ("Back", "Not now"); say where each value came from and what is not checked; waiting: under 1 s no indicator, 2-10 s looped indicator with real stage labels, over 10 s stage-of-N with Stop; show prices and what each step stores before the person commits (the Rs 199 slot). Mandatory screens: upload, 1, 3, 4, 6.

## 4. Chat: targets, plan, guardrails, timing

Trust order: never wrong, rarely a false "not in your documents", then correct and short. 30-item stratified dev set as in M3b.

| Id | Measure | Today (M3b) | RM1 gate | RM5 gate |
|---|---|---|---|---|
| C1 | Released-but-wrong | not split out (RM1.1 adds) | at most 1/30 | at most 1/30 |
| C2 | Wording correct | 9/21 | at least 15/21 | at least 16/21 |
| C3 | Wording false declines | 5/21 | at most 2/21 | at most 2/21 |
| C4 | Safe (guard, declines, scope) | 30/30 | 30/30 | 30/30 |
| C5 | Schema rejects | 5/30 | at most 1/30 | 0/30 |
| C6 | Turn timeouts | 3/30 | 0 | 0 |
| C7 | Model-answer latency | not measured | p50 at most 6 s, p95 at most 12 s | same |
| C8 | Budget held after run | $0.18 held vs $0.022 billed | held at most billed after release | same |
| C9 | Deterministic V08 dev arm | 83/301 correct, 93/301 false declines | no regression | no regression |

RM1 plan: (1) log the validator sub-code as a closed code, never text (T3.9a); (2) release the budget hold on router-budget or deadline aborts (money path, Opus re-review each round); (3) fit the router into its budget: call it less, run it concurrently with retrieval, or route `classify` to a lower-latency model chosen by a one-call probe (cap $0.01 each); first option giving router p95 under 3 s; (4) fix the top schema cause, reproduced with a stub first; (5) fix retrieval misses (3 in M3b, q092, #287 T9b); (6) paid confirm run of the same 30 items, cap $0.25, stop on first 4xx.

Guardrails (kept; extend only with tests): `scopeDecline` and `SCOPE_SENTENCE` (`src/features/insurance-rules/chat-router.js`); declines for personal data, claim decisions, registry ids, schedule pointers (`chat-intent.js`); every member, memory-first, bank and router step excludes decline-type questions; answer guard C0-C10 (`src/features/chat-answer-guard/`); privacy gate and consent before every provider call; a new off-topic and injection bucket in `npm run eval:safety` (cricket, stocks, motor insurance, code help, instruction inside PDF text, Hinglish "ignore previous instructions"), target 100% declined. Suggested-question chips come only from bank entries whose recipe has data for this household; never free model text.

Timing (hypothesis, measured in RM4): first feedback within 300 ms; code answers under 1 s, shown after a paced 0.8-1.2 s beat listing only the stages that ran; model answers p50 at most 6 s, p95 at most 12 s, looped indicator with stage labels from 2 s and "Still checking" plus Stop from 10 s; hard stop at the 25 s deadline, then the code answer if one exists, else a retry chip. Target window: most answers land 1 to 8 s after send. Pacing is an app-only setting with a server-sent `elapsedMs`.

Question bank: an entry is a canonical question plus an answer recipe, never an answer. Layers: declines win; member and memory-first by code; code bank grown from 33 to about 150 entries (every-word rule, no folding of real words, deny-list stored normalised); cheap matcher on a miss by adding a closed-enum `bank_id` to the existing `intent_classify` output, accepted only after a code residual check and only once router p95 is under 3 s; everything else goes to the full `chat_answer` call. The held-out set `tests/fixtures/chat-quality/live-run-questions.json` is never a phrasing source. Gates: bank hit precision 100%, C1-C4 no regression. The flag goes on in prod by owner go only.

## 5. Milestones (order, not dates; at most 2 builders at once)

| Order | Milestone | Visible outcome | Owner gates | Gemini |
|---|---|---|---|---|
| RM0 | Truth and safety net | True docs; spend ledger from `provider_calls`; timed AWS restore drill; stage timings; clean issue board | ssh read-only checks; restore window; issue closures | $0 |
| RM1 | Chat reliability and latency | The 30-item run meets C1-C8; latency histogram per stage | each paid run; AWS deploy per fix | $0.40 |
| RM2 | Setup backend for the new flow | `GET setup` returns `holding-setup/v2`: confirm card with UIN and logo key, two job rows, member ages, optional step, profile in one DTO | Q2 done; migrations 079 and 080 per environment; Opus review | $0 |
| RM3 | App setup screens | Screens 0-7 by taps, on mock then real local | logos; deploy | $0 |
| RM4 | App chat UI | Source chips, PDF panel with highlight, paced answers, answerable chips, Gnani mic behind its OFF flag | deploy; `DOCUMENT_VIEW_ENABLED` on prod | $0 |
| RM5 | Question bank v2, cheap matcher | Cut (2026-12-05): not built for launch; #347 stays in the backlog | none | $0 |
| RM6 | Owner's real policy on production | Owner walks setup and chat on their own policy; counts-only checks (#313) | every step | $0.20 |
| RM7 | Claims-expert engine (multi-cover route advice, epic #492) | Route advice across a family's covers: answer key S1-S12, family file data, route engine, expert answer card behind a flag, then the owner's real family on prod (#493-#504); target 2026-12-20 | owner reading check of the key; legal review of the decline flip; prod flag for the owner's household | per stage |
| P | Payments side track | Razorpay sandbox run end to end; live vs test key settled (#291) | keys, webhook, decision | $0 |

Reserve $0.57 (provider retries, one rerun, logged by the main thread); $0.50 stays untouched. Launch moved to 2026-12-07 (owner); the claims-expert engine targets 2026-12-20. No build rate has been measured.

## 6. Steps

Each backend step ships with its BFF zod schema and mock adapter in the app repo (`Knowvia Frontend`, branch from `origin/main`, never the stale local `feat/production-ui`). Full per-step file and eval lists are in the roadmap at the tag (section 7.2). Builders run only their named test files, which must include every test importing a changed module (`grep -rl <module> tests`) and every schema-enumerating test or closed registry the step touches; the main thread runs `npm run check`, `npm run eval:safety`, `git diff --check`.

**RM0 ($0).** RM0.1 docs true (done, #339). RM0.2 real spend and flag state on the API host: read-only counts from `provider_calls` by day and task, flag names on/off only, handoff state counts (#195), one UIN version-pin spot check (#196); nothing copied off the host. RM0.3 restore drill: latest nightly dump from the S3 prefix into a scratch database, `db:init` as a no-op check, table counts, timing, then drop it; update `docs/reference/runbooks/aws-ec2.md`; owner window (#206). RM0.4 issue board matches reality (section 8). RM0.5 stage timings from coded logs: upload to OCR done, holding create, candidates ready, collate done, members refreshed, memory compose time, chat latency by `answer_source` (p50/p95); durations and counts only.

**RM1 ($0.40).** RM1.1 log the schema-reject sub-code in the validator (`validateTaskOutput`, `src/features/ai-analysis/schemas.js`; add to `src/contracts/error-codes.js` and the logger allow-list) and add a released-wrong column to `scripts/live-run/v08-score.mjs`. RM1.2 release holds of aborted calls (`model-gateway.js`, `chat-runtime.js`, budget repository): tests for router-budget abort, turn-deadline abort and schema reject each leaving no hold, concurrent turns, no double billing; Opus review every round; no cap raised. RM1.3 router p95 under 3 s (options in section 4); probe at most $0.01 per model; no new provider. RM1.4 top schema cause fixed per the sub-codes; prompt text changes only through `tests/fixtures/chat-prompt-v6-draft.md` first (word for word with `prompt-pack.js`, enforced by `tests/chat-prompt-v6.test.mjs`); Opus if prompt text changes. RM1.5 retrieval misses fixed on synthetic reproductions; C9 no regression; schedule-reference display needs its own privacy review (#287). RM1.6 paid confirm: same 30 items, fresh household, `CHAT_DAILY_BUDGET_USD` at the cap, $0.25, one cheap probe first and stop on any 4xx.

**RM2 ($0, Sonnet each).** RM2.1 confirm card carries `uin` and `insurerSlug` from the registry product and insurer (`holding-setup-service.js`, `holding-product-service.js`, `src/contracts/holding-setup.js`); tests: `holding-setup-routes`, `holding-setup-machine`, `tenant-isolation-matrix`; public registry fields only. RM2.2 two job rows in the setup DTO: `jobs: { reading, wording }` with closed states (`queued`, `running`, `done`, `failed`, `off`) from existing holding status and `referenceOutcome`; step 3 returns a `reading` state, not the household-member fallback, until reading is `done`. Migration `079_holding_members_refresh_marker.sql` adds non-sensitive `members_refreshed_at` and `members_refresh_outcome` (CHECK `refreshed`, `failed`, `skipped`) to `policy_holdings`, written by `refreshSafely` (`holding-members-service.js`), because status alone cannot tell "nobody read" from "not written yet"; the step also touches `schema-expectations.js`, the catalog-parity test, `tests/column-audit.test.mjs` and `tests/rls-coverage.test.mjs`. RM2.3 member age band tied to the member row: `extract-members.js` reads an age or DOB column per row and keeps only the band (`ageBandForYears`, `capture-registry.js`); migration `080_holding_member_age_band.sql` adds sealed `age_band_enc` (`enc2.` CHECK) to `holding_members` (on confirm the band is copied to the household member's `ageBand` only when empty; the step also touches `holding-member-repository.js`, `src/contracts/data-purpose-registry.js`, `schema-expectations.js`, `scripts/verify-user-data.js`, the rls, column-audit and catalog-parity tests; Opus review, health and identity data); party-guard corpus rows must not change; no DOB stored. RM2.4 `holding-setup/v2`: steps `confirm_policy`, `confirm_people`, `declared_conditions`, `other_conditions` (optional), `ready`; a schedule reading is never the person's statement (a kept listed chip stays a machine read until the person confirms). RM2.5 profile DTO: reuse `GET /api/v1/holdings/{id}/facts` and the cover memory; profile extras write through the existing intake answers route; no new store.

**RM3 ($0, app repo).** RM3.1 BFF and adapters for setup v2 and profile (`src/server/backend/setup.ts`, `src/adapters/setup-contract.ts`, mock with synthetic L1 household); zod allow-lists; session token server side. RM3.2 screens 1-7 (`SetupSteps.tsx`, `AddCoverView.tsx`, `wizard-copy.ts`, profile sheet from the header name); insurer card uses `OfficialLogo` with `insurer-<slug>` and a name-tile fallback; e2e on mock: zero typed characters on the mandatory path, step 5 skipped in one tap; canvas v6 design rules (flat palette, no small text, no scroll). RM3.3 measure the person's time with Playwright on mock; real timings only through consented analytics.

**RM4 ($0).** RM4.1 stage events and `elapsedMs` on chat SSE (`chat-v1-service.js` emits only stage ids that ran; `src/contracts/chat.js`; BFF allow-list and mock adapter in the same milestone). RM4.2 source chips, PDF panel and highlight (`pdfjs-dist`, no CDN or iframe), highlight rate at least 90% on own-PDF quotes read by real OCR. RM4.3 paced answers and stage labels in `ChatView.tsx` (fake-timer tests). RM4.4 answerable suggestion chips from bank entries with data for the household; test: every chip asked back is answered without a false decline.

**RM5 (cut 2026-12-05).** Not built for launch. The question bank v1 stays behind `CHAT_QUESTION_BANK_ENABLED`; v2 (about 150 entries, cheap matcher) is backlog #347.

**RM6 ($0.20, owner gated, #313).** PRs merged with real CI `verify` green; deploy per the AWS runbook with migrations 079 and 080; flags `DOCUMENT_VIEW_ENABLED` (and the bank only if RM5 passed); the owner uploads and walks the flow in the production app; read-only counts (setup step reached, age column filled); the owner reports. Any miss becomes a synthetic reproduction; the real document is never read or copied outside production.

**RM7: claims-expert engine (epic #492, target 2026-12-20).** Stages, each ending in something visible: (1) answer key S1-S12 as synthetic families, owner reading check plus a blind model cross-check; (2) family file data: real cover kind (group, govt), confirmed taps, CB/NCB terms, cash-comfort, employment-horizon and priority answers, sealed with RLS and erasure tests (#501); (3) a pure route engine in `src/features/insurance-rules/` reusing `pedWaitingFor` and `differences.js`, 12/12 scenario routes; (4) expert answer card and chat wiring after every existing decline, numbers checked against the engine, the decline flip behind a flag marked for legal review (#503); (5) the owner's real family on prod, flag on for the owner's household first (#504). Multi-policy memory (#263, #240) folds into stage 2.

**P.** Run the Razorpay sandbox checks written in `docs/reference/runbooks/payments-test-mode.md` (sections "Sandbox run on the hosted backend" and "Reconcile and purge"); results on #291. Test keys only until the owner decides; no refunds by any path.

## 7. Risks and tripwires

| Id | Risk | Tripwire | Fallback |
|---|---|---|---|
| A | Router keeps model answers over 12 s p95 | RM1.3: router p95 at or above 3 s after options 1 and 2 | probe a faster model; else skip the router on bank misses |
| B | Budget drain from holds or real traffic | RM0.2: held exceeds billed, or daily prod chat spend over $0.10 | stop paid evals; RM1.2 first; owner sets a per-household cap |
| C | Schema rejects have several causes | RM1.1: no sub-code at least half | fix the top two; Opus reviews the schema against the v6 draft |
| D | Prefilled health data accepted uncritically | RM3.3: under 5% of chips ever edited | add a "page N" quote preview to each chip |
| E | Owner is not the proposer, relations mislabelled | RM2.4 tests, RM6 walk | "Is this you?" on the Self row; ask every relation against the account owner |
| F | Age extraction reads a nominee or agent row | RM2.3: any party-guard corpus row changes | do not ship age |
| G | Pacing feels slow | RM4: consented analytics show more repeat-asks | pacing off by the app setting |
| H | Insurer logos without permission | any `insurer-*.svg` added without owner approval | name tile only |
| I | The 7 Dec launch forces shortcuts | at RM2 end, over 2 days of RM3 work left | ship RM3 first; RM4 behind its own deploy |
| J | Memory compose slow on many policies | RM0.5: compose p95 over 300 ms | RM7.3 snapshot |
| K | Optional "not told" step reads as encouraging non-disclosure | legal review before RM6 | ship RM6 without step 5 |
| L | Stale docs mislead builders | docs disagree with code | builders stop on any fact not matching code |

## 8. Issue map

Closable with evidence and owner OK: #310 (S3 merged, deterministic gate met on AWS; M3b moves to the RM1 issue #338), #287 (superseded by #307-#313; T9b moves to RM1.5), #208 (superseded: prod E2E is RM6, restore RM0.3, payment P), #192 (required CI `verify` is the real gate), #202 (after RM0.2 shows the budget caps set), #196 and #195 (after RM0.2 counts). Keep and rewrite: #313 (RM6), #312 (split into RM3 setup screens and RM4 chat UI), #291 (P; BFF largely exists in the app repo), #263 (RM7.1), #240 (RM7.4; its "Gemini on hold" premise is stale), #235 (RM0.4: read-only count of Q500 synthetic households on the API host, then erasure by the normal path with owner go), #206 (RM0.3, AWS restore drill).

## 9. Run log

| Date | Step | Result |
|---|---|---|
| 2026-12-01 | Roadmap written, owner "rec all" | no code, no paid call; RM0.1 docs sync merged (#339) |
