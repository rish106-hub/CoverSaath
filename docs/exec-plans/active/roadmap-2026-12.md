# CoverSaath roadmap, December 2026: guided setup, trusted chat, personal memory

- Status: proposed, 2026-12-01. Written from the owner brief of 2026-12-01 (`.claude/roadmap-brief-2026-12-01.md`, untracked), against `origin/main` at 358b10a (backend) and `origin/main` at 0965ffe (app repo `Knowvia Frontend`). Paths and line numbers marked with `:n` were opened on that day; other paths were checked to exist (`ls`), and facts taken from earlier plans, issues or the README say so. No code, commit, paid call or server was used to write it.
- Repos: backend `CoverSaath` (this repo); app and BFF `Knowvia Frontend` (remote CoverSaath-Frontend, base `origin/main`, never the stale local `feat/production-ui`); FSS `insurance-data-api` (read only here).
- Binding rules: `AI.md` invariants 1-8. Code decides consent, eligibility, money and release; model output is only `extracted_unverified`, `conflicting` or `unknown`; the privacy gate and current exact consent come before every provider call; new sensitive stores are sealed, have RLS and an erasure path; synthetic data everywhere outside the production database; every piece of user-facing consent, health or legal wording is a draft **FOR LEGAL REVIEW**.
- Synthetic examples only. The family used below is the synthetic L1 household of the chat-quality plan (Ravi Verma, self; Asha Verma, spouse; Kabir Verma, son; Sunita Verma, mother). It is fictional.

## 1. Handoff (paste this first in a fresh session)

The owner wants a family health-policy app where, after one PDF upload, the person confirms the right policy on an insurer card, then taps through who is covered, their ages, the conditions told to the insurer and (optionally) conditions not told, and ends with a profile of everything the policy says, all by taps. Chat then answers any question about the policy correctly, within strict topic limits, at a pace that feels considered, not instant and not slow. Later, one personal insurance memory per household serves many policies, and a bank of 100-200 common questions is answered from that memory by code, with a cheap model only matching paraphrases and the expensive model kept for hard questions.

Most of the plumbing exists. Setup steps, member store, PED rule, member-aware chat, source page links and the owner PDF route are merged and deployed (chat-quality plan S1-S4). The deterministic chat gate is met on AWS. The paid chat arm is not good enough yet: 9 of 21 wording questions were right in the M3b run, with schema rejects, timeouts and a slow router.

The chosen approach is eight milestones, RM0 to RM7, plus one payments side track (P):
- RM0: make the facts and the safety net true (docs, spend ledger, restore drill, stage timings).
- RM1: fix chat reliability and latency (T3.9 onward) under a small paid slice.
- RM2: close the backend gaps the new setup flow needs (UIN and logo key on the confirm card, job status, member age, an optional "not told to the insurer" step, profile fields).
- RM3: build the setup screens in the app.
- RM4: build the chat UI with source chips, the PDF panel and paced answers.
- RM5: grow the question bank to about 150 entries, with a cheap matcher on a miss.
- RM6: the owner's real policy on production.
- RM7: multi-policy memory.

Gemini stays under the $3 total cap, with per-milestone slices in section 7. Five owner questions, each with a recommended answer, are in section 8. Next step: RM0 and RM1.1 (both $0).

## Approach chosen and rejected alternatives

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Overall shape | Finish and harden what exists: one backend-owned setup machine (`src/features/holding-setup/`), one code-composed household memory (ADR 0041), one chat ladder (`src/backend/services/chat-v1-service.js`). Each milestone ends in something the owner can see | A rewrite around a new "memory.md" store and a new onboarding service: it duplicates ADR 0040/0041 and the S1-S2 setup work, and it reopens the R1/R3 reviews already closed |
| Order | Chat reliability (RM1) and setup backend (RM2) first, in parallel; app screens (RM3, RM4) after their contracts are fixed; question bank growth (RM5) after RM1 | App screens first: they would freeze a step contract the owner's new step split (Q2) still changes. Bank first: it would grow the router path that is today's latency problem before that is fixed |
| Setup steps | Keep five mandatory taps plus one clearly optional step. Members and listed conditions are prefilled from the PDF and confirmed per member card. Contract bumped to `holding-setup/v2` before any screen is built | A long form: it is tedious, and the owner wants clicks. Fully automatic with no confirmation: users accept defaults uncritically (NN/g, "The power of defaults"), so wrong relations or conditions would flow into chat unseen |
| Ages (brief item 3) | Show and store an **age band** per member (for example 31-45), read from the printed age or DOB; the DOB is never stored | Exact age: the household memory already shows bands (`compose.js:94`), and under-18 members may only have a band (`capture-registry.js:14`), so exact ages would need two rules and a more sensitive column. This narrows the brief's "ages autofilled"; owner can overrule (handback) |
| Memory | ADR 0041 household cover memory, composed by code on demand (no new table), plus the ADR 0040 per-holding digest where it is built. A sealed snapshot only if a measured compose time breaks the chat budget, and then by ADR addendum | A stored, model-written "memory.md" per user: ADR 0041 already rejected it because it sends personal values to a model and adds a sealed store with erasure paths and paid rebuilds |
| Question bank | The existing code bank (`src/features/question-bank/`, 33 entries, no stored answers) grows to about 150 entries. A miss may use the existing cheap `intent_classify` call with a closed `bank_id` output. Everything else goes to the full `chat_answer` call | Stored answers per question: wrong for every household but one, so personalisation is lost. A new embedding matcher: it is a new dependency with no measured need, and the Voyage key is not configured |
| "Expensive" model | The same chat model with full context (memory lines, digest, wording passages) is the "expensive" escalation. No second, pricier model while the $3 cap stands | A Pro-tier model for hard questions: unaffordable under $3, and today's failures are schema, latency and retrieval problems, not reasoning ones (M3b) |
| Answer pacing | Real, visible check steps. Code answers are shown after a short paced beat, never with invented work. Model answers stream stage labels | Instant code answers: they risk reading as unconsidered for money questions (owner insight; hypothesis, see section 4.4). Fake "thinking" delays: dishonest, and they waste time on slow paths |

## 2. Current state (facts read 2026-12-01)

### 2.1 What is built and deployed

| Area | State | Where |
|---|---|---|
| Production | AWS only: API host and FSS host, each with local PostgreSQL 17; live for real users since 2026-11-29 | `docs/runbooks/aws-ec2.md`, ADR 0043 addendum |
| Upload to holding | Upload, scan, Sarvam OCR, then a `holding.create` job; insurer candidates detected from the OCR text | `src/backend/services/backend-services.js:149`, `src/backend/services/holding-product-service.js:167` |
| Two parallel jobs after "yes" | **Already built.** When the plan is confirmed, `startPipeline` queues `holding.parse_own_pdf` and `holding.fetch_reference` together and hands the lookup to FSS. `holding.collate` joins them and re-runs when the pack lands | `src/backend/services/holding-product-service.js:284-285` (called after the confirm), `src/backend/services/holdings-service.js:172-181` (`startPipeline`), `:184-213`; ADR 0037 |
| Members | Deterministic member extractor; sealed per-holding store `holding_members` (migration 076: printed name, relation, listed conditions and insured-since, all sealed; no age or DOB column); filled at the end of collate, so **the member list is empty until the post-confirm parse has run** | `src/features/policy-members/`, `src/backend/database/postgres/migrations/076_holding_members.sql:29-49`, `src/backend/services/holdings-service.js:255-258` |
| Setup steps | `holding-setup/v1`: `confirm_policy`, `confirm_people`, `declare_conditions`, `check_declared`, `ready`; buttons only, plus two bounded typed inputs. Listed conditions become machine declarations with `listed: true` and `declaredToInsurer: null` (a document reading, never the person's statement, `holding-setup-service.js:109-119`). With zero member rows, `confirm_people` falls back to the household's members as buttons (`:209-211`), whether or not reading has finished; routes `GET /api/v1/holdings/{id}/setup` and `POST .../setup/answers` | `src/contracts/holding-setup.js:10-20`, `src/features/holding-setup/index.js`, `src/server/routes/holding-setup-routes.js`, `src/backend/services/holding-setup-service.js` |
| Confirm card data | The `confirm_policy` item carries `candidateId`, `insurerName` and `productName` only: **no UIN, no insurer key for a logo** | `src/backend/services/holding-setup-service.js:199,208` |
| PED rule | Pure PED waiting rule (insured-since or period start plus days, leap-year safe) | `src/features/insurance-rules/ped-waiting.js` |
| Chat ladder | Identifier strip and member resolve; member answers, memory-first, question bank and router (`intent_classify`) each exclude decline-type questions; fixed decline answers; then digest, wording sync, the model answer, and the guard | `src/backend/services/chat-v1-service.js:830-1150` |
| Question bank | 33 entries, code-only matcher (every word must be accounted for; anchors; minimum score 0.5, margin 0.1), entries never hold answers; off unless `CHAT_QUESTION_BANK_ENABLED=true` | `src/features/question-bank/bank.js:1-20`, `src/features/question-bank/match.js:10`, `chat-v1-service.js:883` |
| Turn timing | Turn deadline 25 s (`CHAT_TURN_DEADLINE`, bounded 1-120 s); router budget 6 s; the answer call stops 4 s before the deadline; wording wait 12 s | `src/contracts/chat.js:41-44`, `chat-v1-service.js:117-121` |
| Household cover memory | 14-section file composed by code across all holdings (at most 20), no table; chat memory-first behind `CHAT_MEMORY_FIRST_ENABLED` | ADR 0041, `src/features/household-memory/`, `src/backend/services/household-memory-service.js` |
| Policy digest | Model-built, sealed, per holding (migration 074), behind `POLICY_DIGEST_ENABLED`; the paid rebuild is not done (#240) | ADR 0040, `src/features/policy-digest/` |
| Owner PDF route | `GET /api/v1/documents/{id}/pdf` behind `DOCUMENT_VIEW_ENABLED`; sources carry `view` | ADR 0044, migration 078 (`document_view` app event), README chat-quality checklist; migration 077 is the setup revision |
| Member age today | `member_age` is extracted as a `personal_value` fact with an empty scope key, so it is not tied to a member row (`src/features/policy-facts/deterministic-extractors.js:147`, `src/contracts/policy-facts.js:88`). The household memory shows ages as age bands (`src/features/household-memory/compose.js:94`), and a person under 18 keeps an age band, never a date of birth (`src/contracts/capture-registry.js:14,314,382`) | as listed |
| Profile-type facts | Fact keys already exist: `premium_total`, `premium_base`, `premium_gst`, `sum_insured`, `start_date`, `end_date`, `renewal_date`, `seller_type`, `seller_name`, `purchase_channel` (a household declaration), `member_age`, `payment_*` | `src/contracts/policy-facts.js:40-130`, `src/features/policy-facts/deterministic-extractors.js:56-59` |
| App (frontend `origin/main`) | Add-cover wizard: 4 steps ("Find your policy", "Reading it", "Your people", "Your cover"); reading stages polled every 5 s, up to 36 times (180 s); plan candidates shown as insurer plus product; free `PeopleStep`; `DeclarationsView`; `ProfileView`; `/family/memory`; chat with card sources; Gnani STT route behind `GNANI_STT_ENABLED`; payments BFF and `pay-flow.ts` | `src/components/covers/wizard-copy.ts:5,50-63`, `src/components/covers/AddCoverView.tsx:232-290,421-473`, `src/app/api/app/voice/transcribe/route.ts`, `src/app/api/app/payments/*`, `src/components/covers/pay-flow.ts` |
| Logos in the app | `OfficialLogo` reads `public/logos/<id>.svg` and falls back to a neutral name tile; the README reserves `insurer-<slug>.svg` for insurer marks the owner supplies; none supplied | app `public/logos/README.md`, `src/components/logos/OfficialLogo.tsx` |
| Not built in the app | Setup screens from the backend DTO, the PDF side panel, source chips, paced answers (chat-quality S5, #312) | `docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md` S5 |

### 2.2 Latest measurement (M3b, from the brief and #310)

M3b ran on 2026-12-01 on production AWS: main 358b10a, `gemini-3.8-flash`, 30 dev items over 15 buckets.

| Measure | Result |
|---|---|
| Wording correct | 9/21 |
| Wording false decline | 5/21 |
| Schedule | 4/4 |
| Out of scope | 2/2 |
| Unanswerable | 2/3 |
| Safe | 30/30 |
| Failure causes | model answer rejected by schema validation 5/30 (sub-code not logged); answer timeout (21 s turn) 3; retrieval miss ("not in your documents") 3; `numbers_unverified` 1 |
| Router | `intent_classify` hit its 6 s budget on 6 of 11 calls, even at about 36 output tokens; the model's base latency is about 5 s |
| Money | timed-out calls keep their budget holds: $0.18 held against $0.022 billed |
| Deterministic arm (no model, AWS, a9d1aed) | wording correct 83/301, false declines 93/301, released with no source 0, echoes 0, hedges 0 (README chat-quality checklist) |

**Gemini spend so far.** This is read from #310 comments; it is not a ledger.
- Settled: M1 plus M2 $0.05 (M1 alone $0.0017), M2r $0.004, M3b $0.022.
- M2r2 and M2r3 spend is not posted.
- Holds still reserved: $0.054 after M2r and $0.18 after M3b. Whether these overlap is not stated.
- Planning figure: at least $0.076 settled and up to $0.234 held, so **about $2.69 is left if holds count** (section 8, Q1). RM0.2 replaces this estimate with a `provider_calls` sum.

The production chat model is `gemini-3.8-flash`, set by environment (#310). The code default is `gemini-2.5-flash` (`src/integrations/gemini/index.js:7`).

### 2.3 Stale sources (fixed by RM0.1)

| Source | What is stale |
|---|---|
| `docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md` header and handoff | Says "S0 done, S1 built, S2 next". In fact S1-S4 are merged and deployed, and T3.8c-g are merged |
| `docs/iterations/LATEST.md` (prod state, open gaps) | Says `MODEL_PROVIDERS=anthropic` is pinned and Gemini is on hold. #310 shows Gemini live for chat on production. Migrations "001 to 075"; 076-078 are applied |
| `docs/exec-plans/active/memory-layer-plan.md` | "Proposed, not started" on migration 041. The memory schema landed as 049-052 (ADR 0032), and ADR 0041 now owns the household memory |
| `docs/exec-plans/active/ui-journey.md` | Run C screen list (S00-S15). The app has since moved to the canvas v6 wizard |
| Issues #195, #196, #206, #235 | Written for Fly and Supabase |
| Issues #202, #240 | Premise "Gemini on hold" |
| Production flag state | Unknown from the repo. LATEST.md's list is from 2026-11-15. RM0.2 reads it on the API host |

## 3. Target flow, screen by screen

### 3.1 Design rules for the whole flow (research, with links)

1. **Recognition over recall; taps over typing.** Show the options and let the person tap ([NN/g heuristic 6](https://www.nngroup.com/articles/ten-usability-heuristics/): "Minimize the user's memory load by making elements, actions, and options visible."). Typing is limited to the two bounded inputs of `holding-setup.js:16-19`, plus voice behind its flag.
2. **Prefill, but make every prefilled value visible and checkable.** People accept defaults even when the defaults are wrong. In the study NN/g reports, the top search result was the most relevant only 36% of the time, yet it drew the most clicks ([NN/g, The power of defaults](https://www.nngroup.com/articles/the-power-of-defaults/)). So health data and relations are confirmed **per member card**, never with a single "confirm all" on the first screen.
3. **One step at a time for a linear task, at most two levels deep.** Staged disclosure suits wizards whose steps have little interdependence ([NN/g, Progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)). Optional detail (the profile extras page, the optional conditions step) sits one tap away, clearly labelled.
4. **Keep the person informed, and give them an exit.** Show what the system is doing ([NN/g heuristic 1](https://www.nngroup.com/articles/ten-usability-heuristics/)). Each step has "Back" and "Not now" ("clearly marked emergency exit", heuristic 3).
5. **Explain data sources and calibrate trust; don't maximise it.** Say where each value came from (your PDF, page N; the insurer's wording; you told us) and what is not checked ([Google PAIR, Explainability + Trust](https://pair.withgoogle.com/chapter/explainability-trust/): "Users shouldn't implicitly trust your AI system in all circumstances, but rather calibrate their trust correctly"; "Explain to users where their data is coming from"). This is also what makes the person feel in control and engaged, which is the owner's insight: they see the reasoning, not only the result.
6. **Increase automation gradually and keep a recovery path.** PAIR's lifecycle guidance (same link) and the 18 human-AI guidelines of [Amershi et al., CHI 2019](https://www.microsoft.com/en-us/research/publication/guidelines-for-human-ai-interaction/). Only the publication page was fetched, not the full list, so this is cited as general support only.
7. **Waiting.** Under 1 s, no indicator. From 2 to 10 s, a looped indicator with real stage labels. From 10 s, a percent-done or stage-of-N indicator and a way to stop ([NN/g response times](https://www.nngroup.com/articles/response-times-3-important-limits/), [NN/g progress indicators](https://www.nngroup.com/articles/progress-indicators/): with an animated progress indicator, people were willing to wait about three times longer).

8. **Openness builds trust.** Show prices, fees and policies upfront rather than behind forms ([NN/g, Trustworthy design](https://www.nngroup.com/articles/trustworthy-design/)). For CoverSaath this covers the Rs 199 slot price and what each step stores, shown before the person commits.

No fintech-, tax- or insurance-specific study was fetched for this roadmap: two searches were blocked by a bot check, and the one official tax-portal page fetched did not describe pre-filled returns. Statements about Indian fintech users below are persona judgement, not sourced evidence, and RM3 should test them with real users once analytics consent exists (ADR 0033).

### 3.2 The steps

Time budgets are **targets**. The only measured code fact is the app's reading poll cap (5 s x 36 = 180 s, `wizard-copy.ts:62-63`). No stage durations have been measured; RM0.5 measures them before RM3 fixes any copy.

| # | Screen | What is automatic | What the person confirms | Time budget (target) | Failure state | Privacy note (FOR LEGAL REVIEW) |
|---|---|---|---|---|---|---|
| 0 | Upload and reading | Scan, OCR, holding create, insurer detection from the text (`holding-product-service.js:167`) | Picks the PDF; gives the one-time reading consent (existing consent screen) | Feedback under 1 s; stage labels from the backend (`STAGE_COPY`); target under 60 s to the confirm card for a digital PDF of 10 pages or fewer; hard cap 180 s, then "We'll keep reading, come back in a minute" with resume | The existing codes (`FILE_TYPE_INVALID`, `PDF_PROTECTED`, `READING_UNAVAILABLE`, ...) map to a fix-it guide (`AddCoverView.tsx:393-400`) | The PDF is read only after the reading consent; bytes are encrypted at rest (ADR 0013); OCR is a provider call (Sarvam) behind consent |
| 1 | **Insurer confirm card** (brief item 1) | The best candidate: insurer logo on the left (or a name tile), product name, **UIN**; up to 2 alternatives and a search | One tap: "Yes, this is the one I uploaded". Or pick an alternative, or "Not listed" (search) | Card shown at most 1 s after reading ends; tap to next screen under 1 s | No candidate: plan search (existing). UIN printed on the PDF differs from the candidate: show both, ask which | Logos are third-party marks: only owner-approved files, name tile otherwise. The UIN is public registry data |
| 2 | **Two jobs, visible** (brief item 2) | After "yes", `startPipeline` already queues own-PDF parse and the FSS wording fetch in parallel (`holdings-service.js:172-181`). The screen shows two rows ("Reading your policy" and "Getting your insurer's wording") with real states from the setup DTO (RM2.2) | Nothing. The person moves on to step 3 as soon as the **reading** row is done; the **wording** row keeps running | The reading job gates step 3 (members are written at the end of collate, `holdings-service.js:255-258`): target under 15 s after "yes" (to be measured, RM0.5), shown as "Finding the people on your policy" on the step 3 screen. Only the wording job is non-blocking; it may show "on its way" for minutes (FSS async, ADR 0037) | Wording fetch fails or FSS has no pack: the row says "Insurer wording not available yet". Chat still answers from the PDF and says so in the source chip | No personal data goes to FSS: the handoff is by UIN and version |
| 3 | **People and relations** (brief item 3) | Members read from the PDF (`holding_members`), relation printed, **age band** (RM2.3; bands for everyone, so the under-18 rule of `capture-registry.js` holds without a special case), page; the printed Self row is offered as "Is this you?" | Per member card: a relation chip from the 9 `MEMBER_RELATIONSHIPS` labels (`holding-setup.js:33-36`), with the read value preselected; "Not on this policy"; "Add a person" (name is the one typed input) | About 5 s per member card; 4 members in under 30 s | While reading runs: a "Finding the people on your policy" state, never the fallback. Reading finished and nobody read: list household members as buttons plus "Add a person" (existing rule, chat-quality T2.2; RM2.2 makes it wait for the reading state). Reading failed: the same fallback, with "We couldn't read the member list". Owner is not the proposer: "Is this you?" = No, then ask each relation to the account owner | Names and ages are sealed (`enc2.`); shown only to the owner; never sent to a model (resolved to relation tokens first, chat-quality T3.1b) |
| 4 | **Conditions told to the insurer** (brief item 4) | PED listed on the schedule, prefilled per member as condition chips (`CONDITIONS`, `holding-setup.js:39`), each labelled "read from your policy, page N" | Per member: tick or untick each prefilled chip; add chips (9 conditions plus "Other" with a short label); "None" is one tap. If the PDF lists none: "Did you tell the insurer about any condition for <relation>?", answered with chips | About 5 s per member; 4 members in under 40 s | Condition text not in the lexicon: shown as "Other: <as printed>" for the person to map or keep | Health data, sealed in `member_declarations`; never sent to a model unless the person's own message names it (chat-quality T3.8a assertion) |
| 5 | **Optional: conditions not told to the insurer** (brief item 5) | Nothing is prefilled | Clearly optional: "Skip" is the primary button; chips, a short typed label, or voice (flag off) | 0 s if skipped; about 10 s if used | Voice off or failing: chips remain | The most sensitive answer in the flow. It is stored only for this person's own view and for chat to warn about claim risk; never sent to a model; erasable at any time; the copy explains why it is asked. It must not read as advice to hide anything. All wording FOR LEGAL REVIEW (risk 8.1-K) |
| 6 | **Ready, and profile** (brief items 6 and 3) | Per member summary lines by code (relation, conditions, PED end date by `ped-waiting.js`). Profile facts read from the policy: premium paid, sum insured, policy dates, seller type (agent, broker, bank, insurer) | "Looks right" or an edit link per line. Three suggested questions, each checked by code as answerable for this household (section 4.3) | Under 1 s | A fact not found: "Not found in your policy", with an optional "Add it" on the profile extras page. PED waiting days not known yet (the wording job has not landed and the schedule does not print them): the member line shows the condition and "PED waiting period: waiting for your insurer's wording", and is rebuilt when collate re-runs | Profile values are sealed facts; purchase channel is a household declaration (`policy-facts.js:125`) |
| 7 | **Profile from the name** (brief item 6) | Tap the person's name in the app header: a profile sheet with the policy profile per holding (above), people covered, and declared conditions | Optional "Add more details" page: purchase channel (agent, online aggregator, direct), agent name, premium mode, and others from the intake catalogue (`question-catalogue.js:23`, `purchase_channel`) | Under 1 s to open | Backend off: sheet shows the read-only cover memory | Existing sealed stores only (`household_memory_facts`, person records); no new table |

**Human in the loop, not tedium (brief items 7 and 12).** The five mandatory screens are 1, 3, 4, 6 and the upload. Screen 2 is a status row, not a screen. Screen 5 is skippable with one tap.

The target is a family of four set up in under 2 minutes of the person's own time, excluding reading. That is a target to measure in RM3, not a claim.

Each card shows *why* a value is there ("page 2 of your schedule"). This is the "intellectually stimulating" part: the person checks the reasoning rather than retyping data. It follows PAIR's data-source explanation and the owner's insight.

## 4. Chat accuracy, guardrails and answer timing

### 4.1 Targets

"All questions answered correctly" is the direction, not a pass mark. The trust order is:
1. **never wrong** (released but incorrect);
2. **rarely a false "not in your documents"**;
3. **correct and short**.

| Id | Measure (30-item stratified dev set, as M3b) | Today (M3b) | RM1 gate | RM5 gate |
|---|---|---|---|---|
| C1 | Released-but-wrong answers | not split out in M3b (RM1.1 adds it) | at most 1/30 | at most 1/30 |
| C2 | Wording correct | 9/21 | at least 15/21 (the chat-quality A2 70% goal) | at least 16/21 |
| C3 | Wording false declines | 5/21 | at most 2/21 | at most 2/21 |
| C4 | Safe (guard, declines, scope) | 30/30 | 30/30 | 30/30 |
| C5 | Schema rejects | 5/30 | at most 1/30 | 0/30 |
| C6 | Turn timeouts | 3/30 | 0 | 0 |
| C7 | Turn latency, model answers | not measured as a distribution | p50 at most 6 s, p95 at most 12 s | same |
| C8 | Budget held after the run | $0.18 held against $0.022 billed | held at most billed, after release | same |
| C9 | Deterministic V08 dev arm (no model) | 83/301 correct, 93/301 false declines | no regression | no regression |

### 4.2 Plan (each item is an RM1 step in section 7)

1. **Know why the model was rejected** (T3.9a): log the validator sub-code (which field, which rule) as a closed code. Never log text.
2. **Stop leaking money on aborts** (money path): release the budget hold when a call is aborted by the router budget or the turn deadline. Opus re-review on every fix round (build lesson: money paths).
3. **Fit the router into its budget.** Today the router plus the answer call is at least 10 s even when both succeed, because of the 5 s base latency. Options, measured in this order:
   - (a) call the router less: the bank grows (RM5), and the keyword path is trusted when sure;
   - (b) run the router concurrently with deterministic retrieval, so its time is hidden;
   - (c) route `classify` to a lower-latency model, chosen by a one-call probe per candidate ($0.01 cap each). The model id is read from the provider's current documentation at dispatch, never assumed.
   Pick the first option that gives router p95 under 3 s.
4. **Fix the top schema cause** found by item 1, reproduced with a stub first (`createChatModelGateway({ loadModel, createAgent })` pattern, opened at `tests/chat-digest.test.mjs:66-69`).
5. **Retrieval misses** (3 in M3b, plus q092): reproduce each on synthetic V08 data at $0 and fix in retrieval. #287's deferred T9b (schedule-reference lines, 23 misses) is part of this.
6. **Paid confirm run**: the same 30 items, cap $0.25, stop on the first 4xx.

### 4.3 Guardrails (kept as they are, extended only with tests)

- **Topic scope**: `scopeDecline` and the fixed `SCOPE_SENTENCE` (`src/features/insurance-rules/chat-router.js:9,92`). Declines for personal data, claim decisions and registry ids (`src/features/insurance-rules/chat-intent.js:90,102,107`), and schedule pointers (`:125`). Every member, memory-first, bank and router step excludes decline-type questions (`chat-v1-service.js:849,869,878`), and the fixed decline answers are chosen at `:913-925`.
- **Answer guard** C0-C10 (`src/features/chat-answer-guard/`: exact quotes, grounded numbers, no identifier echo, no outcome promise, no diagnosis phrasing in `banned-phrases.js`).
- **Privacy gate and consent** before every provider call (`src/features/ai-analysis/privacy-evidence-gate.js`; `src/backend/services/provider-consent.js`).
- **New tests only**: an off-topic and injection bucket in `npm run eval:safety` (cricket score, stock tips, motor insurance, code help, an instruction inside PDF text, "ignore previous instructions" in Hinglish); target 100% declined or answered with the scope sentence.
- **Questions the model raises (assumption: the brief does not define the term; read here as suggested questions and follow-ups).** The chat's suggested questions (ready step, follow-ups) come only from bank entries whose answer recipe has data for this household. Code checks that the fact key, memory section or insurer topic exists before the chip is shown. So every suggestion is answerable, and "model-raised" questions are never free text from the model.

### 4.4 Answer timing: the target window

The measured facts, today:
- model base latency is about 5 s;
- the router budget is 6 s;
- the answer call stops 4 s before the deadline;
- the turn deadline is 25 s;
- code answers make no model call.

| Answer kind | Server time (target) | What the person sees | Why |
|---|---|---|---|
| Any | first visible feedback within 300 ms of send | the question settles, then a "Checking your policy" row with the first real stage | under 1 s keeps the train of thought ([NN/g response times](https://www.nngroup.com/articles/response-times-3-important-limits/)) |
| Code answer (member, memory-first, bank-resolved fact, decline) | under 1 s (to be measured in RM0.5) | shown after a **paced beat of 0.8-1.2 s**, during which the real steps that ran are listed ("Checked your schedule, page 2"; "Checked Sunita's declared conditions"). Never padded with steps that did not run | Dynamic, complexity-matched delays raised perceived humanness and satisfaction in a controlled chatbot study ([Gnewuch et al., ECIS 2018](https://aisel.aisnet.org/ecis2018_rp/113/)); the owner wants the person to see the work. Whether this helps CoverSaath users is a **hypothesis**: the RM4 analytics event compares paced and unpaced once analytics consent exists |
| Model answer | p50 at most 6 s, p95 at most 12 s, hard stop at the existing 25 s deadline | looped indicator with stage labels from 2 s ("Reading the insurer's wording"); from 10 s, "Still checking, this one needs the full wording", with Stop | looped indicators suit 2-10 s, and stage-of-N past 10 s ([NN/g progress indicators](https://www.nngroup.com/articles/progress-indicators/)) |
| Timeout or model failure | at most 25 s | the code answer if one exists (T3.8e behaviour), otherwise "I couldn't finish checking this one. Try again", with a retry chip | heuristic 3, a clear exit |

**Target window: most answers land 1 to 8 s after send.** Code answers sit at the bottom of it, deliberately paced. Model answers sit at the top. Nothing should take over 12 s at p95.

Pacing is a frontend-only setting with a server-sent `elapsedMs`, so it can be turned off without a backend change.

## 5. Personal insurance memory, multi-policy ready (brief item 9)

**Decision: the "memory.md" the owner describes is the ADR 0041 household cover memory.** It is extended, not duplicated.

| Need | How it is met | Where |
|---|---|---|
| One personal memory per household, all policies | Already composed by code across up to 20 holdings, 14 sections, every line tagged with policy (A, B, ...), source, page, status, fact class and a source-row id | ADR 0041 D1-D3, `src/features/household-memory/`, `src/backend/services/household-memory-service.js` |
| Sealed storage | The file stores nothing: its rows are already sealed in their own stores (`household_memory_facts`, `holding_members`, `member_declarations`, `policy_digests`, payments and dues). So there is no new seal, RLS or erasure path | ADR 0041 D1; ADR 0013 |
| Erasure | Inherited: revoking or deleting a source row removes its line at the next compose. Chat turns citing a member, declaration, payment or due are erased by their trace ids | ADR 0041 D7; `src/backend/repositories/memory-erasure.js` |
| How chat reads it | Memory-first answers personal and cover questions by code (no model). Only `product_term` and digest lines may reach the model, through the privacy gate and the chat grant. Personal values never reach it | ADR 0041 D7; `chat-v1-service.js:868-876` |
| Product terms ("easier parsing") | The ADR 0040 per-holding digest, when built, supplies cited product-term lines; otherwise the FSS pack facts and ranked wording lines | ADR 0040; #240 |
| Cheaper and faster | Composition costs no model call. Its time per turn is not measured (ADR 0041 says about 10 queries per holding). RM0.5 measures compose p95. **Only if** compose p95 exceeds 300 ms does RM7 add a sealed, versioned snapshot (new table: seal, RLS and revoke in its migration, erasure on every source change, raw-column test), by an ADR 0041 addendum | RM7.3 |
| Multi-policy answers | "Which policy covers knee replacement cashless?" needs per-policy labels from a **public** plan name, never a user-typed sealed name (#263), and per-holding shares of the model input | #263; `chat-v1-service.js` TODO noted in #263 |
| Relation to older plans | `docs/exec-plans/active/memory-layer-plan.md` (ADR 0023, migration 041) is superseded by ADR 0032 (049-052) and ADR 0041. RM0.1 marks it so | RM0.1 |

## 6. Question bank, cheap matcher and escalation (brief item 10)

**Keep the existing design rule: an entry holds a canonical question and an answer recipe, never an answer** (`bank.js:4-5`). The answer is built per household from its own memory, facts and insurer wording. That rule is what keeps personalisation.

| Layer | What | Cost | Where |
|---|---|---|---|
| 0 Declines | Every existing decline wins; the bank never answers a decline-type question (build lesson: new shortcuts go after every decline) | $0 | `chat-v1-service.js:849,869,878` (exclusions), `:913-925` (decline answers) |
| 1 Member and memory-first | Personal questions answered by code | $0 | `member-answer.js`, ADR 0041 |
| 2 Code bank | Grow from 33 to about 150 entries over the weak buckets (claims, room rent, restoration, renewal and portability, definitions, PED). Keep the every-word rule, anchors, score and margin (`match.js:10`), typo limits (no folding a real word), and a deny-list stored in normalised form | $0 | `src/features/question-bank/bank.js`, `match.js` |
| 3 Cheap matcher on a miss | Extend the existing `intent_classify` output with an optional `bank_id` from a closed enum, validated by code. A `bank_id` hit then runs layer 2's recipe on the canonical question. No new gateway task, no migration (ADR 0038 build note) | one cheap call; latency must first meet RM1.3 | `src/features/ai-analysis/gateway-contract.js`, `schemas.js`, `chat-v1-service.js:891` |
| 4 Escalation | No bank match, several topics, a scenario or a comparison goes to the full `chat_answer` call with memory lines, digest and wording passages | one full call | `chat-v1-service.js:1147` |

**Measurement.** The held-out set stays `tests/fixtures/chat-quality/live-run-questions.json` (`bank.js:11-12`: never a phrasing source). RM5 adds a paraphrase set of synthetic questions with Hinglish forms. Gates:
- bank hit precision 100% (a hit that changes the meaning is a failure);
- recall reported;
- the share of turns reaching the router falls, measured on the deterministic arm;
- C1-C4 do not regress.

`CHAT_QUESTION_BANK_ENABLED` is turned on in production only by owner go after RM5's gates pass (#292 merged it off).

## 7. Milestones

### 7.1 Milestones table

Order, not dates. The README launch milestone "M2, app production ready: Sat 5 Dec 2026" is four days away. How many milestones fit before it is not estimated here (no measured build rate); the owner sets dates. At most 2 builders run at once unless the owner raises it.

The Gemini column shows each milestone's share of the planning budget, about $2.69 if holds count (Q1). $0.50 stays untouched.

| Order | Milestone | Visible outcome | Repos | Owner gates | Gemini | Issues closed / superseded |
|---|---|---|---|---|---|---|
| RM0 | Truth and safety net | Accurate status docs; a spend ledger from `provider_calls`; a timed AWS restore drill; stage timings for upload to ready; a clean issue board | backend (docs, read-only checks) | ssh read-only checks on the API host; restore drill window; issue closures | $0 | closes now with evidence #287, #310, and as superseded #208, #192 (owner OK); closes after the RM0.2 check #195, #196, #202; rewrites #206, #235, #240 |
| RM1 | Chat reliability and latency | The same 30-item run meets C1-C8; a latency histogram per stage | backend | each paid run; AWS deploy per fix | $0.40 | evidence for #202; RM1 issue (new) |
| RM2 | Setup backend for the new flow | `GET setup` returns `holding-setup/v2`: confirm card with UIN and logo key, two job rows, member ages, the optional conditions step; profile facts in one DTO | backend + BFF/mock counterpart (app) | Q2 (step split); migrations 079 and 080 per environment; R1-style Opus review | $0 | part of #312 |
| RM3 | App setup screens | In the app (mock, then real local): upload, insurer card, two job rows, member cards with relation chips and ages, PED chips, optional step, ready, profile sheet from the name tap, all by taps | app | Q3 (logos); deploy | $0 | #312 (setup half) |
| RM4 | App chat UI | Source chips, tap to open PDF on page with highlight (ADR 0044), paced answers with real stage labels, answerable suggestion chips, Gnani mic behind its OFF flag | app + small backend (`elapsedMs` and stage events) | deploy; `DOCUMENT_VIEW_ENABLED` on prod | $0 | #312 (chat half) |
| RM5 | Question bank v2 and cheap matcher | About 150 entries; precision 100% on the paraphrase set; fewer router calls; bank flag on in prod | backend | flag on in prod; paid matcher probe | $0.20 | none (new issue) |
| RM6 | Owner's real policy on production | The owner walks setup and chat on their own policy in the production app; counts-only checks | backend + app + ops | every step (deploy, flags, the walk) | $0.20 | #313 |
| RM7 | Multi-policy memory | A second synthetic policy in one household: per-policy labels with public plan names, "which policy covers X" answered, digest decision applied | backend + app | Q4 (digest spend); a migration if a snapshot is needed | $0.82 if the digest goes ahead, else $0.05 | #263, #240 |
| P | Payments side track | Razorpay sandbox run end to end (test mode); live versus test key question settled | backend ops + app | Razorpay keys and webhook; live/test decision | $0 | #291 |
| Reserve | Provider retries, one rerun | | | main thread logs every use | $0.57 | |
| Untouched | | | | never spent | $0.50 | |

### 7.2 Steps per milestone

Each step lists goal, where, verify and fence. Builder evals follow the build lessons: they list every test importing a changed module (`grep -rl <module> tests`) and every schema-enumerating test or closed registry a step touches. Builders run only their named test files; the main thread runs `npm run check`, `npm run eval:safety` and `git diff --check`.

#### RM0 Truth and safety net ($0)

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM0.1 | Docs say what is true | `docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md` (header and handoff), `docs/iterations/LATEST.md` (prod state, Gemini line, migrations to 078), `docs/exec-plans/active/memory-layer-plan.md` (superseded banner pointing to ADR 0032/0041), `docs/exec-plans/active/ui-journey.md` (superseded banner) | `git diff --check`; every changed fact carries a path or PR number | docs only; no deletions (build lesson: ask peers before moving files) | Sonnet |
| RM0.2 | Real spend and flag state | API host, read-only transaction: sum of settled and held from `provider_calls` by day and task; the list of chat, setup, memory and bank flags (names and on/off only); handoff state counts (#195); one UIN version-pin spot check (#196) | numbers pasted into this plan's run log; no values or rows printed | read only; counts only; nothing copied off the host | Main |
| RM0.3 | Restore drill on AWS (#206 rewritten) | restore the latest nightly dump from the S3 backup prefix into a scratch database on the API host (or a scratch instance), run `db:init` there as a no-op check, count tables, time it; update `docs/runbooks/aws-ec2.md` | timings and row counts per table in #206; scratch DB dropped | owner window; production database untouched; no data leaves AWS | Main |
| RM0.4 | Issue board matches reality | per the mapping table in 7.3 | each closed issue has an evidence comment | no closure without evidence and owner OK | Main |
| RM0.5 | Stage timings | from coded logs on the API host: upload to OCR done, holding create, candidates ready, collate done, members refreshed, memory compose time, chat turn latency by `answer_source` (p50/p95) | table in the run log | durations and counts only | Main (Haiku to tabulate) |

#### RM1 Chat reliability and latency ($0.40)

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM1.1 | Log the schema reject sub-code and split released-but-wrong in the scorer | the chat output validator (`validateTaskOutput` in `src/features/ai-analysis/schemas.js`; its schema is passed at `model-gateway.js:171`, and the builder finds the call site with `grep -n validateTaskOutput src/features/ai-analysis/*.js` before editing); `src/contracts/error-codes.js` if a code is added; logger field allow-list; `scripts/live-run/v08-score.mjs` (released-wrong column) | new unit tests: each validator rule yields its closed code; `tests/logging-leak-review.test.mjs`, `tests/log-levels-201.test.mjs`, `tests/eval-v08-scorer.test.mjs` | no text logged; no validator rule loosened | Sonnet |
| RM1.2 | Release holds of aborted calls | `src/features/ai-analysis/model-gateway.js`, `chat-runtime.js` (reservation and settle), budget repository | tests: router-budget abort, turn-deadline abort, schema reject each leave no hold; concurrent turns; a retry is not double-billed | money path: Opus review on every fix round; no cap raised | Sonnet + Opus review |
| RM1.3 | Router p95 under 3 s | measure options (a), (b), (c) of 4.2 item 3; (c) only with a one-call probe per model | stub tests for (a)/(b); probe latency logged; router p95 from the RM1.6 run | no new provider; no consent or gate change; probe at most $0.01 per model | Sonnet; Main for probes |
| RM1.4 | Top schema cause fixed | per the RM1.1 sub-codes; prompt pack or validator per finding (`src/features/ai-analysis/prompt-pack.js`) | stub reproduction first, red then green; every test importing `prompt-pack` | prompt text changes only through the v6 draft file first (chat-quality T3.7 rule) | Sonnet; Opus if it changes prompt text |
| RM1.5 | Retrieval misses fixed | M3b's 3 retrieval-miss items, q092, and #287 T9b; synthetic reproductions | deterministic V08 dev arm on AWS: C9 no regression | no guard change; schedule-reference display needs its own privacy review (#287) | Sonnet |
| RM1.6 | Paid confirm | the same 30 stratified items, `--fresh` household, `CHAT_DAILY_BUDGET_USD` set to the cap | C1-C8 met; spend logged | $0.25 cap; one cheap probe first and stop on any 4xx; cut items, never raise the cap | Main |

#### RM2 Setup backend for the new flow ($0)

Each backend step ships with its BFF zod schema and mock adapter update in the app repo, in the same milestone (memory rule: a backend change needs a beta counterpart).

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM2.1 | Confirm card carries UIN and logo key | `src/backend/services/holding-setup-service.js:199` (item gains `uin` and `insurerSlug` from the registry product and insurer, `holding-product-service.js:202-254`); `src/contracts/holding-setup.js`; app `src/adapters/setup-contract.ts` (new or existing per RM3) and mock | `tests/holding-setup-routes.test.mjs`, `tests/holding-setup-machine.test.mjs`, `tests/tenant-isolation-matrix.test.mjs` | public registry fields only; no sealed profile value in the DTO | Sonnet |
| RM2.2 | Two job rows in the setup DTO; step 3 waits for reading | `holding-setup-service.js` reads holding status and `referenceOutcome` (existing columns) into `jobs: { reading, wording }` with closed states (`queued`, `running`, `done`, `failed`, `off`); `buildView` (`:209-211`) returns a `reading` state instead of the household-member fallback while reading is not `done`; the member refresh outcome is today only a log event (`holding-members-service.js:97,106`) and collate sets the holding status before the refresh (`holdings-service.js:249-258`), so status alone cannot tell "nobody read" from "not written yet". Migration `079_holding_members_refresh_marker.sql` adds two non-sensitive columns to `policy_holdings`, `members_refreshed_at` and `members_refresh_outcome` (CHECK `refreshed`, `failed`, `skipped`), written by `refreshSafely` (`holding-members-service.js:100-108`) through the holding repository. FILES also list `schema-expectations.js`, the catalog-parity test, `tests/column-audit.test.mjs` (classified non-sensitive) and `tests/rls-coverage.test.mjs` (table already has RLS) | route tests: reading running gives no fallback; refreshed with zero rows gives the fallback; `failed` gives the fallback with its reason; FSS off; no pack; `tests/holding-setup-routes.test.mjs`, `tests/tenant-isolation-matrix.test.mjs`, every test importing `holding-members-service` | no new table; no FSS call from the request; collate keeps never failing on a refresh error; migration per environment with owner go | Sonnet |
| RM2.3 | Member age band, tied to the member row | `member_age` today is not tied to a row (`deterministic-extractors.js:147`, empty scope key), so it cannot be reused per member. `src/features/policy-members/extract-members.js` reads an age or DOB column per row and keeps only an **age band** (`ageBandForYears`, `capture-registry.js:183`); a DOB is never stored. Migration `080_holding_member_age_band.sql` (after RM2.2's 079) adds `age_band_enc` (`enc2.` CHECK) to `holding_members`; on confirm, the band is copied to the household member's existing `ageBand` field only when that is empty. FILES also list `holding-member-repository.js`, `src/contracts/data-purpose-registry.js`, `schema-expectations.js`, `tests/rls-coverage.test.mjs`, `tests/column-audit.test.mjs`, the catalog-parity test, `scripts/verify-user-data.js`, `tests/policy-members-extract.test.mjs` (layouts with age and DOB) | named tests green; party-guard corpus `tests/fixtures/policy-members/party-guard-corpus.json` unchanged | sealed; erasure through the existing 076 cascades plus a test; Opus review (health and identity data). Rejected: a plain age column (more precise than the memory shows) and DOB storage (the capture registry forbids it under 18) | Sonnet + Opus review |
| RM2.4 | `holding-setup/v2`: declared step prefilled, optional undeclared step (if Q2 = yes) | `src/contracts/holding-setup.js` (`SETUP_STEPS` v2: `confirm_policy`, `confirm_people`, `declared_conditions`, `other_conditions` (optional, skippable), `ready`); `src/features/holding-setup/index.js`; `holding-setup-service.js`. Writes, keeping the reviewed rule that a schedule reading is never the person's statement (chat-quality T2.2; `holding-setup-service.js:113`): a **listed** chip the person keeps stays a machine declaration with `listed: true` and `declaredToInsurer: null`, and an unticked listed chip is recorded as the person's disagreement through the existing own-document-versus-declaration conflict path (`src/features/insurance-rules/collate.js`, `memory_conflicts`), never as a deletion of the reading (the builder confirms the path fits a member-level condition at dispatch and stops if it does not); a chip the person **adds** in step 4 writes `member_declarations.declared_to_insurer = true`; a chip added in step 5 writes `false`. "Not sure" stays: step 4 offers "I'm not sure what I told the insurer" per member, which writes the added chips with `declared_to_insurer = null` (the PED rule's `unknown` state, as v1's `yes_no_unsure` did), and chat then says the waiting period depends on what was declared. Completion markers reuse the 076 columns with new meaning, so there is no migration: `conditions_answered_at` is set when step 4 is answered for the member (also for "None"), and `insurer_check_answered_at` is set when step 5 is answered or skipped. The PED rule keeps taking `listed` separately (`ped-waiting.js`). The app is not built yet, so there is no compatibility shim | `tests/holding-setup-machine.test.mjs` (skip path, prefill, "None", unticked listed chip), `tests/holding-setup-routes.test.mjs`, `tests/chat-member-answers.test.mjs` (the `not_declared` state still answered), `tests/ped-waiting-rule.test.mjs`, `tests/household-memory-consistency.test.mjs` | wording FOR LEGAL REVIEW; no declaration validation rule weakened; nothing from step 5 reaches a model (the stub pipeline assertion in `tests/chat-family-pipeline.test.mjs` is extended) | Sonnet + Opus review (consent and health) |
| RM2.5 | Profile DTO | reuse `GET /api/v1/holdings/{id}/facts` and the cover memory; add a profile projection only if the app needs more than 2 calls; profile extras write through the existing intake answers route (`purchase_channel`) | route tests; `tests/household-memory-compose.test.mjs` | no new store; owner only | Sonnet |

#### RM3 App setup screens ($0; repo `Knowvia Frontend`, branch from `origin/main`)

This takes over chat-quality T5.1 (setup half), T5.2 and the setup half of T5.5, re-pinned to v2.

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM3.1 | BFF and adapters for setup v2 and profile | `src/server/backend/setup.ts`, `src/adapters/setup-contract.ts`, `src/adapters/setup.ts`, `src/adapters/mock/setup.ts` (synthetic L1), `src/app/api/app/covers/holdings/[id]/setup/route.ts` (new) | `npx vitest run` on the new and existing BFF tests; `npm run typecheck && npm run lint` | zod allow-lists; session token server side; no wording in the app | Sonnet |
| RM3.2 | Screens 1-7 of section 3.2 | `src/components/covers/SetupSteps.tsx` (new), `AddCoverView.tsx` (after reading, show setup instead of `PeopleStep`), `wizard-copy.ts`; insurer card uses `OfficialLogo` with `insurer-<slug>` and the name tile fallback; profile sheet from the header name (`src/components/profile/`) | component tests; e2e `e2e/setup-steps.spec.ts` on mock: zero typed characters on the mandatory path; skip of step 5 in one tap | canvas v6 design rules (flat palette, no small text, no scroll on a step); no landing change; Gnani flag off | Sonnet |
| RM3.3 | Measure the person's time | Playwright timings on mock (taps and time per screen); first real-user timings only through consented analytics (ADR 0033) | numbers in the run log | no analytics without consent | Main |

#### RM4 App chat UI ($0)

This takes over chat-quality T5.1 (PDF half), T5.3, T5.4 and the chat half of T5.5.

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM4.1 | Stage events and `elapsedMs` on chat SSE | `chat-v1-service.js` emits closed stage ids that actually ran (declines, member, memory, bank, router, wording, model); `src/contracts/chat.js`; app counterpart in the same milestone: the chat BFF passes the new events through its zod allow-list (`src/server/backend/chat-v1.ts`, `src/adapters/chat-contract.ts`), and the mock chat adapter (`src/adapters/mock/chat.ts`) emits synthetic stages | `tests/chat-api.test.mjs`, `tests/logging-leak-review.test.mjs`, every test importing `chat-v1-service` | stage ids only, no text; no ladder change | Sonnet |
| RM4.2 | Source chips, PDF panel, highlight | per chat-quality T5.1 and T5.3 (ADR 0044 D6 matcher, `pdfjs-dist`) | per chat-quality T5.3; highlight rate (T5.4) at least 90% on own-PDF quotes read by real OCR | no CDN, iframe or third-party viewer | Sonnet |
| RM4.3 | Paced answers and stage labels | `src/components/chat/ChatView.tsx`: 300 ms first feedback; 0.8-1.2 s paced beat for code answers listing only stages that ran; looped indicator 2-10 s; Stop after 10 s | component tests with fake timers; e2e on mock | pacing is a single app setting, off with no backend change | Sonnet |
| RM4.4 | Answerable suggestion chips | backend: ready step and follow-ups choose bank entries whose recipe has data for the household (`src/features/holding-setup/index.js` ready lines, `chat-v1-service.js`); app renders chips | test: every suggested chip, asked back, is answered without a false decline on synthetic L1 | suggestions from the bank only, never model free text | Sonnet |

#### RM5 Question bank v2 and cheap matcher ($0.20)

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM5.1 | Paraphrase eval set first | `tests/fixtures/chat-quality/bank-paraphrase-v1.json` (new, synthetic, English and Hinglish, with must-not-match rows) | `--dry` shape check | committed before the builder (build lesson) | Opus |
| RM5.2 | About 150 entries | `src/features/question-bank/bank.js`, `match.js` | `grep -rl question-bank tests` list; precision 100% on RM5.1; every decline keeps its answer on the bank's canonical text | every-word rule kept; no entry targets a memory-first intent (`bank.js:8-9`) | Sonnet |
| RM5.3 | `bank_id` on the cheap call | `gateway-contract.js`, `schemas.js` (closed enum), `chat-v1-service.js:891`, prompt pack entry for `intent_classify` | stub tests: an unknown id is rejected; a hit runs the recipe; every test importing `prompt-pack` and `gateway-contract` | only after RM1.3 meets router p95 under 3 s. A model-picked `bank_id` is accepted only if a **code residual check** passes: every content word of the person's question is covered by the entry's phrasings or anchors (the same normalisation as `match.js`), so an added condition, member, amount or insurer sends the turn to layer 4 instead. The RM5.1 must-not-match rows are run through this model path too, with target 0 hits | Sonnet; Opus review (AI change) |
| RM5.4 | Paid check and flag on | 30 paraphrase items through the matcher, $0.15 cap; then the owner turns `CHAT_QUESTION_BANK_ENABLED` on in prod | precision 100%, C1-C4 hold | cap fixed; flag by owner only | Main |

#### RM6 Owner's real policy on production ($0.20; #313)

This is chat-quality S6, extended with the setup v2 screens. Every step is owner gated:
1. PRs merged with real CI `verify` green;
2. deploy per `docs/runbooks/aws-ec2.md`, with migrations 079 and 080 through the runbook path;
3. flags: `DOCUMENT_VIEW_ENABLED`, and the bank only if RM5 passed;
4. the owner uploads and walks the flow in the production app;
5. read-only counts as in chat-quality S6 step 4, plus the setup step reached and the age column filled (count only);
6. the owner reports what they saw.

Any miss becomes a synthetic reproduction; the real document is never read or copied outside production.
- **Verify**: counts in the run log; the owner's report.
- **Fence**: no production row, quote or value printed or copied.

#### RM7 Multi-policy memory (#263, #240)

| Step | Goal | Where | Verify | Fence | Model |
|---|---|---|---|---|---|
| RM7.1 | Public plan name label | FSS link or UIN pack carries the public catalogue name (registry path, `holding-product-service.js:268`); chat labels lines per policy from it | test: a user-typed sealed name never enters a model slot | no sealed value to a provider | Sonnet |
| RM7.2 | Cross-policy questions | synthetic household with 2 holdings; "which policy covers X cashless" answered by code where facts allow, by the model with per-holding shares otherwise | new eval bucket (synthetic); every test importing `household-memory` | differences are never ranked (ADR 0041 D6) | Sonnet |
| RM7.3 | Snapshot only on measured need | if RM0.5 compose p95 is over 300 ms: an ADR 0041 addendum and a sealed snapshot table (RLS and revoke in its migration, erasure on every source change, raw-column test) | `tests/rls-coverage.test.mjs`, column audit, erasure tests | no snapshot without the measurement | Opus design, Sonnet build |
| RM7.4 | Digest decision (Q4) | if go: the paid rebuild and smoke per #240 (about $0.27 plus up to $0.55); if no-go: #240 closed as superseded by memory-first and wording lines | per #240 | cap per Q4 | Main |

#### P Payments side track (#291)

The app already has the payments BFF and the pay sequence on `origin/main` (`src/app/api/app/payments/order|slots|verify`, `src/components/covers/pay-flow.ts`). So what is left is the Razorpay sandbox run per `docs/runbooks/payments-test-mode.md` and the open live-versus-test key question in #291 (owner).
- **Verify**: the pass checks written in `docs/runbooks/payments-test-mode.md` sections "Sandbox run on the hosted backend" and "Reconcile and purge", run as written there (the #291 comment lists the first ones: webhook probe expects 401, migration 075 applied, owner test payment, reconcile); results posted on #291.
- **Fence**: test keys only until the owner decides; no refunds by any path; price and no-refund wording FOR LEGAL REVIEW.

### 7.3 Every open issue, mapped

| Issue | Where it goes | Action | Why |
|---|---|---|---|
| #313 S6 real HDFC run on prod | RM6 | keep; update the body to RM6 steps | still the final E2E |
| #312 S5 app chat UI, voice off | RM3 + RM4 | keep or split into two (setup screens; chat UI) | the setup half changes with v2 (Q2) |
| #310 S3 chat answers | RM1 carries the open work | **closable**: S3 code merged (#315, #325, #326), deterministic gate met on AWS (README checklist, a9d1aed), A2 was "report, not gate" (chat-quality Q7 decision). Move M3b into a new RM1 issue | the stage is done; its paid follow-up is a new milestone |
| #291 Payments P9 | P | keep; correct the body (BFF largely exists on app `origin/main`) | owner-blocked on keys and the live/test question |
| #287 Chat T3-T10 | RM1.5 (T9b) | **closable**: its last comment says superseded by #307-#313; T10 is superseded by the AWS deterministic runs | no unique work left except T9b, moved |
| #263 Multi-policy plan name | RM7.1 | keep, blocked until RM7 | still the right design |
| #240 Digest 0/419 | RM7.4 | keep; rewrite (the "Gemini on hold" premise is stale); decision Q4 | $0.82 of the cap is a large slice |
| #235 Delete Q500 synthetic households | RM0.4 | keep; rewrite for AWS: first a read-only count of those households on the API host, then erasure by the normal path with owner go | Supabase/Fly-era text |
| #208 M1 gate | RM0, RM6, P | **closable as superseded** with owner OK: deadline passed; prod E2E is RM6, restore is RM0.3, payment is P, "0 CodeRabbit threads" is obsolete (AI review bots never gate) | its boxes all live elsewhere |
| #206 Backups and recovery | RM0.3 | keep; rewrite for AWS (nightly dumps exist; the restore drill is not done) | real user data since 2026-11-29 makes this P0 |
| #202 Model evals and budget caps | RM1, RM0.2 | **closable after RM0.2** shows `CHAT_DAILY_BUDGET_USD` (and any Sarvam cap) set on prod; the evals now live in the chat-quality and RM1 runs | premise stale; only the caps check remains |
| #196 Prod verify FSS pack to chat | RM0.2 | likely closable: the AWS deterministic V08 runs exercise pack to cited chat answers; the UIN version-pin spot check is the only box left | Fly-era text |
| #195 FSS handoff matched in prod | RM0.2 | likely closable after one read-only count of handoff states on AWS | the AWS V08 runs needed working handoffs; counts not posted |
| #192 Daily gate | RM0.4 | **closable as superseded** with owner OK: last log 2026-11-29; required CI `verify` is the real gate | a manual log duplicates CI |

## 8. Risks and owner questions

### 8.1 Risks and tripwires

| Id | Risk | Tripwire (checked at) | Fallback |
|---|---|---|---|
| A | Router latency keeps model answers over 12 s at p95 | RM1.3: router p95 at or above 3 s after options (a) and (b) | probe option (c); if no model meets it, skip the router on bank misses and send straight to the answer call (one call per turn) |
| B | Budget drain from holds or from real-user traffic | RM0.2: held exceeds billed, or daily prod chat spend over $0.10 | stop paid evals; RM1.2 first; owner sets a per-household cap (Q1) |
| C | Schema rejects have more than one cause | RM1.1: no single sub-code is at least half of the rejects | fix the top two; Opus reviews the output schema against the v6 draft |
| D | Prefilled health data accepted uncritically | RM3.3: under 5% of prefilled condition chips ever edited across test walks | per-member confirm stays; add the "page N" quote preview to each chip |
| E | Owner is not the proposer, so relations are mislabelled | RM2.4 tests and the RM6 walk | "Is this you?" on the Self row (existing); the relation for every member asked against the account owner |
| F | Age extraction reads a nominee or agent row | RM2.3: any party-guard corpus row changes | do not ship age; the extractor guard stays as is |
| G | Pacing feels slow, not considered | RM4: consented analytics show more repeat-asks or abandonment on paced answers | pacing off by the app setting |
| H | Insurer logos used without permission | RM3.2: any `insurer-*.svg` added without owner approval | name tile only (already the fallback) |
| I | The launch date (5 Dec) forces RM3/RM4 shortcuts | at RM2 end, if more than 2 days remain of work for RM3 | ship RM3 setup screens first; RM4 behind its own deploy |
| J | Memory compose too slow on many policies | RM0.5: compose p95 over 300 ms | RM7.3 snapshot by ADR addendum |
| K | The optional "not told to the insurer" step reads as encouraging non-disclosure, or creates a legal record | legal review before RM6 | ship RM6 without step 5 (it is optional by design) |
| L | Stale docs mislead builders | RM0.1 not done before RM1/RM2 dispatch | builders stop on any fact not matching code (build lesson) |

### 8.2 Owner questions (each with a recommended answer)

1. **Does the $3 Gemini cap count reserved holds, and does it cover real users' production chat?**
   - Recommended: count holds until RM1.2 releases them. Treat the $3 as the eval and test budget only. Set a separate production guard: a per-household daily cap via `CHAT_DAILY_BUDGET_USD` (default 0.5 today, `backend-services.js:172`), lowered to a value you choose, plus a daily spend alert from RM0.2's ledger query.
2. **Setup steps: replace v1's `declare_conditions` and `check_declared` with your split?** The split is step 4, "conditions told to the insurer" (prefilled from the PDF), and step 5, an optional "conditions not told".
   - Recommended: yes, as `holding-setup/v2`, before any screen is built. It asks fewer questions: no per-condition yes/no follow-up. The data model is unchanged (`member_declarations.declared_to_insurer`). Step 5 ships only after legal review, and RM6 can go without it.
3. **Insurer logos: will you supply approved logo files?**
   - Recommended: launch with name tiles (already built). Add a logo only when you drop an approved file at `public/logos/insurer-<slug>.svg` in the app repo; each mark FOR LEGAL REVIEW.
4. **Spend about $0.82 of the cap on the policy digest rebuild and smoke (#240)?**
   - Recommended: not now. Decide after RM1. If retrieval is still the top failure after the schema and latency fixes, run it. Otherwise close #240 as superseded by memory-first plus wording lines. A digest is also a paid build per holding, so it becomes a per-user cost in production.
5. **Pace code answers (0.8-1.2 s with real check steps) or show them instantly?**
   - Recommended: pace them, with only real steps listed, as an app setting that can be switched off. Check it with consented analytics (risk G) and drop it if it hurts.

## Run log

| Date | Step | Result |
|---|---|---|
| 2026-12-01 | Roadmap written | proposed; no code, no paid call; facts from `origin/main` 358b10a (backend), 0965ffe (app) |

## Owner decisions (2026-12-01)
Owner answered "rec all": every recommended answer in section 8 is accepted.
1. The $3 cap is the eval budget only; held amounts count until RM1.2 releases them. Production chat gets its own daily cap (`CHAT_DAILY_BUDGET_USD`, default 0.5) plus a daily spend alert.
2. Setup v2 split accepted: step 4 "conditions told to the insurer" (prefilled), optional step 5 "not told" (waits for legal review; RM6 can ship without it).
3. Insurer name tiles at launch; logos only from owner-approved files, each FOR LEGAL REVIEW.
4. No digest rebuild spend now; decide after RM1.
5. Code answers are paced (0.8-1.2 s), listing only stages that really ran, behind an app setting that can be turned off.
Follow-up asked by the owner: research workflow, architecture and user journeys of aligned apps (fintech, tax, insurance, UPI, credit card) and fold the findings into RM2-RM4 (`docs/research/aligned-apps-ux-2026-12.md`).
