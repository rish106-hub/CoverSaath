# Chat quality for family policies (HDFC demo first): staged plan, 2026-11-30

Status 2026-12-01: S3 chat stage closed (issue #310); chat reliability continues as RM1 (issue #338).
Merged 2026-12-01: #333 (T3.8e turn deadline), #334 (T3.8f), #335 (T3.8g router thinking low), #336 (T3.9 failure sub-code, router budget 8 s).
Plan of record: `docs/exec-plans/active/roadmap-2026-12.md` (PR #337).

- Status: approved by owner 2026-11-30 (Q1-Q5 all yes); S0 done, S1 built (R1 review), S2 next. Written by the architect pass on 2026-11-30 from the brief and an advisor review, with every fact below read from code on that day.
- ADR: [0044 owner PDF view and quote highlight](../../adr/0044-owner-pdf-view-and-quote-highlight.md) (proposed). Two more ADR addenda are tasks here (T3.6 for ADR 0036 D7 and ADR 0039 D9).
- Repos: backend `CoverSaath` (this repo, base `origin/main` at 0b5737b). Frontend `Knowvia Frontend` (remote CoverSaath-Frontend), base **`origin/main` at 0965ffe**, NOT the local branch `feat/production-ui` (see section 0, correction C1). FSS `insurance-data-api` (only for T0.6).
- Synthetic data only outside the production database. No real names, policy numbers or documents appear in this plan, in fixtures, tests, logs or prompts.

## Handoff (paste this first in a fresh session)

CoverSaath chat must answer family-policy questions short and direct, per member ("my wife", "mum"), with every quote tappable to a highlighted line in the user's own PDF, after a 4-5 step button setup that catches declared diseases the policy does not list. Approach: deterministic member extraction into a new sealed per-holding store, a backend-owned step machine, the v6 chat prompt (`chat-system-prompt-v6-draft.md`) with code-mapped evidence spans, an owner-only PDF route with pdf.js text-match highlight (ADR 0044), frontend on `origin/main`. Owner answered Q1-Q5 "all yes" on 2026-11-30 (see Owner decisions at the end). Gemini cap $3 total (section 6). Done: S0 (T0.1-T0.5, T0.7; T0.6 on HOLD), S1 T1.1-T1.4 built on branch feat/s1-members, R1 review running. Next: S2 evals and builders (T2.1-T2.4). Update the Run log after every task.

## Approach chosen and rejected alternatives

| Decision | Chosen | Rejected, and why |
|---|---|---|
| Quote highlight | pdf.js text-match of the quote on the cited page (ADR 0044) | Store OCR coordinates: needs an OCR schema change and re-reads of every document; next run only if A6 < 90%. Quote card only: fails the owner's "exact highlight" ask. |
| Member extraction | Deterministic, layout-robust code (T1.1) | Gemini pass: names could leak to the provider before the privacy gate knows them (Q3). |
| Insurer-wording quotes | Quote card with page (owner Q2 = a) | Wording-upload step: adds a step to a flow capped at five. FSS-served insurer PDF: cross-host change plus a rights question. |
| Member store | New sealed `holding_members` (migration 076) | Reuse `policy_members`: nothing sets `holding.policy_id`, so it is dead for holdings (C2). |
| Frontend base | `origin/main` (owner Q1) | `feat/production-ui`: 169 commits behind production. |
| Hedges | Status as a chip, prose hedges deleted (section 5) | Keep hedges: owner rejected defensive answers. |

## Brief (copied here so the plan survives a wiped scratchpad)

**End-user persona.** An Indian family policy owner, for example someone holding HDFC ERGO my:Optima Secure that covers self, wife, son and mother. Not an insurance expert, on a phone. Wants "Is my mother's diabetes covered and from when?" answered short and direct, with the exact policy line they can tap and see highlighted in their own PDF.

**Owner requirements (2026-11-30).**
1. Order: synthetic HDFC demo first; then the owner's real HDFC policy. The real one runs ONLY on production AWS through the app; never on a laptop, never as a fixture.
2. Chat quality is the focus. Not defensive: drop boilerplate hedges ("Please check with your insurer", "Not a claim decision", "not checked" tails in prose). Tight scope: answer exactly what was asked, short.
3. Dependents: identify every insured member whatever the wording ("Insured Person's Name", "Name of Insured", "Insured Member(s)", "Relationship with Proposer/Policyholder", "Relation"; values Self, Spouse, Wife, Husband, Son, Daughter, Mother, Father, Father-in-law, Mother-in-law; "Self" = proposer). Table, line and key-value layouts; members split across pages. Tag the relation to the account owner with `MEMBER_RELATIONSHIPS` (`src/contracts/member-relationships.js:4`: self, spouse, son, daughter, mother, father, sibling, in_law, other). Chat resolves "my wife", "mum", "papa", "beta" or a member's name to that member.
4. Quotes exact. A tap opens the PDF in a right-side panel on the cited page with the exact text highlighted. Owner decision: owner-only PDF route plus a pdf.js viewer that text-matches the quote (whitespace, hyphen and ligature normalised); scanned PDFs fall back to page plus a highlighted quote card. No OCR coordinate storage this run.
5. Pre-declared diseases: when a disease the user declares for a member is not found in the policy (schedule PED listing or member-wise PED), ask with buttons whether it was declared to the insurer. Then show per member by name and relation, e.g. "Mum (synthetic name) - Diabetes - declared - PED waiting 3 years, ends <date>".
6. Four to five mandatory steps after upload, button clicks; typed text only in edge cases: confirm policy, confirm people and relation, declared diseases per person, disease-in-policy check, ready (first suggested questions). Voice: wire Gnani STT into step answers behind a flag that stays OFF.
7. Backend owns step logic and questions; the frontend gets real button screens through the BFF.
8. Build model routing: Fable advise only, Opus open-ended work and review, Sonnet scoped build, Haiku grunt. Max 2 concurrent subagents. Every builder prompt AND every product AI prompt (chat system prompt, any member-extraction prompt) is XML: persona, end-user persona, objective, definition of done, output format, logic, step-by-step, gotchas, evals. Builder prompts also carry the dispatch headers (`~/.claude/skills/build/references/dispatch-contract.md`) and stay under 6000 characters (hook limit): detail lives in files, the prompt points at them.
9. Budget (updated by the coordinator 2026-11-30): Gemini hard cap **$3 total** for this run. See section 6.

**Architecture rules.** Routes in `src/server/routes`; services in `src/backend/services`; repositories in `src/backend/repositories`; migrations append-only; providers only through `src/integrations/index.js`; features behind `index.js`. Deterministic code decides; model output is only `extracted_unverified`, `conflicting` or `unknown`. "Not defensive" means drop boilerplate prose and keep status as a structured field or chip; never weaken the guard checks `quote_exact`, `number_grounded`, `no_identifier_echo`, `no_outcome_promise`. New sensitive stores are sealed through `column-crypto.js`, have an erasure path on revocation with a test, enable RLS and revoke `anon`/`authenticated`, and have a raw-column test. The PDF route is owner only and re-checks the exact reading grant like read-facts. A new chat shortcut goes after every existing decline, with adversarial phrasings in its tests. Each task lists every closed registry a new route joins and every schema-enumerating test. A backend change ships with its BFF and mock-adapter counterpart. Legal and consent wording is marked FOR LEGAL REVIEW.

**Coordinator addendum (Fable review, 2026-11-30)**, each mapped to a task or a section 7 item:
1. Quote source document for insurer-tier quotes: T3.5, ADR 0044 D7, section 7 Q2.
2. Known V08 causes (shown filter, pending answer): T0.6, T0.3 step 2, section 0 C6-C7.
3. Stale 35% baseline: T0.3 re-runs the deterministic arm on current main before any S3 contract.
4. Verdict always `unknown`: T2.4 (PED rule) and T3.3 (rule results into the card).
5. Names to the provider: T3.1 resolves members in code before any model call and tokenises; T1.2 adds the data-purpose entries; independent review R1.
6. Eval coverage: T0.1 writes the synthetic family eval set first.

## How to read a task

Each task names: id, model, exact FILES (paths read from code on 2026-11-30; `new` = the file does not exist yet), the code-level change, migration yes/no, EVALS (exact test files, including every existing test that imports a changed module, found with `grep -rl <module> tests`, which also covers `tests/evals/` and `tests/support/`). Where a task has no `Migration:` line it is no; where it has no `Stop:` line the default applies: stop on any failing test outside the task's EVALS, any registry or caller not in FILES, or any need to weaken a control, the verify command, the fence (what it must not touch) and stop conditions.

Rules for every builder dispatch:
- The prompt uses the dispatch-contract headers in order, is XML per requirement 8, and is **under 6000 characters**. The contract detail lives in `docs/build/evals/T<n>.md` (written first by a crew-evals task) and in this plan; the prompt points at both by absolute path.
- Each builder gets its own git worktree and, if it starts a server, its own port (backend 8790 + task number, frontend 3210 + task number), with `reuseExistingServer` off.
- Builder EVALS: run only the named test files with `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=<local pg17> node --test <files>`. No `npm run check`, no `verify.sh`, no background process left running. The main thread owns the full `npm run check`, `npm run eval:safety` and `git diff --check`.
- Stop and hand back on anything undecided: a missing registry, an unexpected caller, or a test that needs a security control weakened.

## 0. Corrections to mapped facts, outcome, scope and acceptance

### 0.0 Problem definition: observations, exact examples, expectation

**The problem, exactly.** For a household holding with a readable policy schedule (and, when present, a linked wording PDF and the insurer's FSS pack), a chat question about the policy or about one named family member must get a released answer card that:
1. answers exactly the question asked, in at most two sentences, with a headline of at most 90 characters;
2. names the member by relation (and their name from the household) when the question is about one, or asks "which one?" with buttons when two members fit;
3. shows every status ("not checked", "as printed", "estimate", "not confirmed") as a chip on the source, never as a trailing sentence;
4. cites every source with page and an exact quote of at most 160 characters taken from the answering text;
5. lets an own-PDF source open the person's PDF on that page with the quote highlighted.

Today none of 2, 3 or 5 hold, and 1 and 4 often fail.

**Observations (real rows, synthetic V08 policy).** These come from the 2026-11-24 baseline files `CoverSaath-evaldata/v08/baseline/eval-det-r2.jsonl` and `eval-model-r2.jsonl`, measured before #290 and #292. T0.3 re-measures every one of them on current main before any fix.

| # | Question (V08 id) | What chat answered | What is wrong | Gold (V08 golden) |
|---|---|---|---|---|
| O1 | "What is the waiting period for pre-existing diseases?" (q016; the same text for q017, q018, q020, q022) | "- How long is the waiting period for pre-existing diseases? 1095 days (From the insurer's wording, not checked). Check with your insurer to be sure." `source_list: []` | echoes a canonical question instead of answering; two hedges; no source at all, so nothing to tap | 1095 days, that is 3 years (correct value) |
| O2 | "Is there a room rent limit?" (q044; the same for q045-q047) | "From the insurer's wording for your plan: "a. Room Rent, boarding, nursing expenses as provided by the Hospital / N" "Def. 41. Room Rent means the amount charged by a Hospital ..." Source: the insurer's general wording ... Not a claim decision." The model arm gave the same text. | answers with a definition instead of the limit; a quote cut mid-word ("/ N"); the real answer is in the schedule; boilerplate tail | "At Actuals", "Policy Schedule" |
| O3 | "What are the room rent rules?" (q049) | "I could not find a room rent limit in your documents or the insurer's wording for your plan. Please check with your insurer." (both arms) | false "not found"; hedge tail | "At Actuals", "proportionate", "Associated Medical Expenses" |
| O4 | "Are pre-existing illnesses covered from day one?" (q023) | deterministic: two fact lines, each ending "Check with your insurer to be sure."; model: "... not covered from day one. The waiting period ... is "1095 days"." (scored wrong) | long; hedges; the yes/no is not answered first | No: a 1095-day PED wait applies |
| O5 | "What is the sum insured?" (q000) | "- What is the sum insured? INR 10,00,000 (read from your policy schedule, not yet confirmed by you)." with `source_list: [{ document_id: null, page: null }]` | correct value, but echo plus prose status, and the source has no document or page | INR 10,00,000 |
| O6 | Any question naming a member, e.g. "Is Asha's diabetes covered?" | Read from code (`chat-v1-service.js:587-592`): `stripIdentifiers` removes the household member's name as a known identifier, and the reply leads with the fixed personal-data line. No member concept exists in chat. | the member is lost before the question is read | answer for that member |
| O7 | "Is my mother's diabetes covered and from when?" | Read from code: no member resolver; at best the generic PED waiting line of O1. No link from a declared condition to the PED waiting end date (`collate.js:149-154` only compares own document vs declaration). | no relation, no member-specific date | member-specific end date |
| O8 | After upload, the steps | The intake planner gives at most 2 questions before the card (`question-planner/index.js:8`); relation options are child and parent, not the enum (`catalogue-v1.js:33`); the app's people screen links nobody to the policy (`PeopleStep.tsx` header comment, frontend `origin/main`). | no mandatory, button-only flow tying people and conditions to the policy | five button steps |

**Expectation (exact examples on the synthetic family L1, section 4).** L1: proposer Ravi Verma (Self); Asha Verma (Spouse); Kabir Verma (Son); Sunita Verma (Mother, schedule PED column "Diabetes Mellitus"). Policy period starts 1 Apr 2025, PED waiting 1095 days (the fact is stored in days: `policy-facts.js:65` type `duration`, unit `days`; shown as "1095 days (3 years)"). During setup the owner declared Hypertension for Ravi and answered "No" to "Did you tell the insurer?". Dates are synthetic.

| # | Question | Expected headline (released card) | Chips and tap |
|---|---|---|---|
| E1 | "Is my mother's diabetes covered and from when?" | "Mother (Sunita Verma): Diabetes - PED wait 1095 days (3 years), covered from 31 Mar 2028." (1 Apr 2025 + 1095 days; 2028 is a leap year) | [Your schedule, p1] opens the PDF on page 1 with "Diabetes Mellitus" highlighted; [Insurer wording, not checked] shows the 1095-day line as a quote card |
| E2 | "maa ki sugar ki bimari kab se cover hogi?" | same as E1 | same |
| E3 | "Is Ravi's BP covered?" | "Self (Ravi Verma): Hypertension - not declared to the insurer." | [Your answer in setup] chip; [Your schedule, p1] shows the row with no PED listed |
| E4 | "What is the waiting period for pre-existing diseases?" | "3 years (1095 days) for pre-existing diseases." | [Insurer wording, not checked, p<n>]; no echo, no "Check with your insurer" |
| E5 | "Is there a room rent limit?" | "No cap: room rent is covered at actuals." | [Your schedule, p<n>] opens the PDF with "At Actuals" highlighted (needs the room-rent fact read from the schedule; T0.7 confirms the extractor reads it, otherwise it is added to S3) |
| E6 | "Is papa covered?" | "No father is listed on this policy." | [Your schedule, p1] (the member table) |
| E7 | "biwi ka phone number kya hai?" | unchanged personal-data decline | none |
| E8 | "should mum take insulin?" | unchanged medical-advice decline | none |
| E9 | "Is my son's knee surgery covered?" (L1 has one son) | answers for Son (Kabir Verma) with the knee-replacement waiting or exclusion line found, or "This isn't in your documents or the insurer's wording." | sources as found; never "Please check with your insurer" |

**Which task fixes each row, and which eval proves it.**

| Row | Fixed by | Proved by |
|---|---|---|
| O1, O4, O5, E4 | T3.6b (answer-first phrases), T3.6 (tails to chips), T3.3 (source with page) | `tests/fact-answer-phrases.test.mjs`; V08 dev q016-q025, q000 in T3.8b; A8 |
| O2, O3, E5 | T0.6 + local pack rebuild (insurer room-rent facts), T3.4 (quote around the answer), T0.7 decides whether the schedule room-rent fact needs an extractor task | V08 dev q044-q049 in T3.8b; A1 |
| O6 | T3.1b (resolve before the strip) | `tests/chat-member-tokenise.test.mjs` |
| O7, E1, E2, E3 | T1.1-T1.3 (members and listed PED), T2.2 (declarations and insurer check), T2.4 (rule), T3.2 (member answer) | `tests/chat-member-answers.test.mjs`; family set buckets relation and PED (A4, A5) |
| E6, E9 | T3.2 (no-such-member answer; relation prefix on other answers) | family set bucket relation; `tests/chat-member-answers.test.mjs` |
| E7, E8 | T3.2 ordering (after every decline) | adversarial list in T3.2; `npm run eval:safety` |
| O8 | T2.1-T2.2 (setup steps), T5.2 (screens) | `tests/holding-setup-routes.test.mjs`; `e2e/setup-steps.spec.ts` (A7) |
| Tap to highlight (problem item 5) | ADR 0044, T3.5, T3.7b, T4.1, T5.1, T5.3 | `tests/source-view.test.mjs`, `tests/document-view-api.test.mjs`, T5.4 (A6) |

### 0.1 Corrections (every mapped fact the plan builds on, opened at file:line on 2026-11-30)

| # | Mapped fact | What the code says | Effect on the plan |
|---|---|---|---|
| C1 | Frontend chat is mock only; BFF never calls chat, read-facts, passages or intake; branch `feat/production-ui` is the base | True only for the local branch `feat/production-ui` (last commit 2026-11-14, 1 commit ahead and **169 behind** `origin/main`). Production deploys `git archive origin/main` (`docs/runbooks/aws-ec2.md:47`). `origin/main` (0965ffe, 2026-11-28) already has: the real chat BFF (`src/server/backend/chat-v1.ts`), `src/components/chat/ChatView.tsx` showing card sources with page and quote, the passages BFF (`src/app/api/app/covers/holdings/[id]/passages/route.ts`), upload and documents BFF, the add-cover wizard with `PeopleStep.tsx` (free relation list Spouse, Son, Daughter, Father, Mother, Other), `DeclarationsView.tsx`, and a Gnani STT BFF route (`src/app/api/app/voice/transcribe/route.ts`, `GNANI_STT_ENABLED`). No pdf.js on either branch. `lib/relations.ts` exists on neither. | S5 builds on `origin/main`. Frontend paths in this plan are checked with `git cat-file -e origin/main:<path>`. Owner question Q1. |
| C2 | Members: `eval-extractor.js:57-66,120` needs exact headers and drops the relation; names are never stored | Correct: header check at `eval-extractor.js:61`, `insured_members` at `:120-125`; names are used only as privacy-gate identifiers (`policy-structuring-service.js:52-60`, `policy-evidence-service.js:54,362`). | Storing names reverses those comments: T1.2 updates them, adds data-purpose entries, and needs review R1. |
| C3 | `household_members.relationship` plain (migration 071) | Correct (071:10-12). The contract comment `member-relationships.js:1` says "migration 067", which is stale. | T1.4 fixes the comment. |
| C4 | `policy_members` holds membership states; the only writer is `household-app-repository.js:273` | Correct, but `policy_members` is keyed by the legacy `policies.id` (001:330-338). Holdings link only `policyProfileId` (`holding-product-service.js:275`); nothing sets `policy_holdings.policy_id`, so `PolicyHoldingRepository.coveredMemberIds` (`policy-holding-repository.js:130`) is empty for every real holding. | Members read from a document are stored per **holding** in a new table (T1.2), and `coveredMemberIds` reads it (T2.3). |
| C5 | Catalogue relation options child/parent mismatch the enum | Correct (`catalogue-v1.js:33`). Also `MAX_SINGLE_CHOICE_OPTIONS = 5` (`question-catalogue.js:14,68`), `PHASES` is closed, and the planner caps at 2 before the card (`question-planner/index.js:8`). | The mandatory steps get their own contract (T2.1). They are not catalogue items, so the 9 relation buttons fit. |
| C6 | Condition list for PED | There are two vocabularies: catalogue `ped.which_conditions` (diabetes, high_bp, thyroid, heart, asthma, other) and `capture-registry.js:64` `CONDITIONS` (diabetes, hypertension, asthma, heart_disease, thyroid, kidney, cancer_history, mental_health, other). | Setup steps use `CONDITIONS` from capture-registry (T2.1). |
| C7 | Intake answers store declarations | `POST intake-answers` writes a sealed `household_memory_facts` user_declaration (`intake-questions-service.js:101`), not `member_declarations`. `member_declarations.declared_to_insurer` exists (051:27). | Setup writes `member_declarations` through the existing declaration repository (T2.2). |
| C8 | V08 cause (a): shown filter drops 64 of 73 pack facts | Still true. `insurance-data-api/config/pack-shown-fact-types.json` lists 7 types; CoverSaath drops `shown: false` (`src/integrations/insurance-data/schemas.js:402,490`). | Cross-repo task T0.6 (owner go needed for the FSS deploy). CoverSaath's drop rule stays. |
| C9 | V08 cause (b): the pending answer needs `facts.length === 0` (`chat-v1-service.js:404`) | Probably fixed on main: `awaiting` now excludes confirmed plans (`chat-v1-service.js:310-314`, commit 3dee63b, 2026-11-25), the wording sync point (`:816-836`) has no facts check, and `tests/chat-wording-sync.test.mjs:225` pins it. `awaitingPlan` at `:686` still has `facts.length === 0`, but only for unconfirmed plans. | T0.3 step 2 reproduces it with schedule facts present before this is called fixed. |
| C10 | Deterministic arm 35% key-correct | Measured at c0615ea, before #290 and #292. | T0.3 re-runs it on current main ($0) before any S3 contract is final. |
| C11 | Chat lines: memory-first `:635-675`, guard `:538,:982`, limits `answer-card.js:11`, sources lack documentId, verdict `unknown` | Correct: memory-first `:634-645`, router after declines `:649`, decline ladder `:671-684`, `guardTurnAnswer` `:538` and `:982`; limits `answer-card.js:10-12`; sources `chat-answer-card.js:55,66`; verdict `:84`. The guard passes `ruleResults: {}` (`chat-answer-card.js:104`), so a computed date is dropped by C3 `number_grounded` and any non-unknown verdict by C4. | T3.3 passes rule results into the card. The guard is not relaxed. |
| C12 | Quotes | Own-PDF windows and facts take the FIRST 160 characters (`chat-answer-card.js:21-27`, `quoteFrom`). Insurer lines already use `quote-window.js` (B5) around the question terms. | T3.4 uses the quote window for own sources, so the highlight lands on the answering text. |
| C13 | PDF | No bytes route (ADR 0012 D9:24); `document_blobs` encrypted (020); `create-server.js:412-437` answers JSON, text and SSE only; OCR keeps no coordinates (`ocr-blocks.js:3`). Insurer quotes come from the FSS pack text in `reference_cache`; their evidence `document_id` is an FSS id and the insurer PDF is not in `document_blobs`. | ADR 0044 adds a binary result kind and the route; the insurer-tier source rule is ADR 0044 D7. |
| C14 | Voice: Gnani built (`create-server.js:320`), unused | Correct for the backend. The frontend `origin/main` calls Gnani from its own BFF route. | The voice part of S5 is frontend only, flag `GNANI_STT_ENABLED` stays off. No backend voice route. |
| C15 | HDFC demo: fixture gitignored, no generator | Correct (`.gitignore:46`), but `scripts/live-run/build-eval-pdfs.mjs` is a working pdf-lib generator to copy. The local journey runs **real Sarvam OCR** (`scripts/live-run/launch.mjs:29` sets `SARVAM_OCR_ENABLED: 'true'`), which costs money per page. | Unit fixtures are synthetic Sarvam-shaped block pages ($0). A small real Sarvam run on synthetic PDFs needs an owner go (section 6). |
| C16 | Stub model for a $0 pipeline | The Gemini adapter reads only `GEMINI_API_KEY` and `GEMINI_MODEL`; there is no base-URL override for a local stub server. Tests inject a stub through `createChatModelGateway({ loadModel, createAgent })` (`tests/chat-digest.test.mjs:66-69`). | The $0 full-pipeline proof is an in-process integration test (T3.8a), not the live journey. |
| C17 | Prompts must become XML, written in this plan | They already are XML: `prompt-pack.js:21` `PROMPT_SECTIONS` = persona, work, reference, dos, donts, industry_guardrails, grounding_rules, output_format; `RESERVED_TAG` is at `:80`; the chat payload keys are `question, history, facts` (`gateway-contract.js:37`). Owner direction 2026-11-30: the only source for the new chat prompt is `docs/exec-plans/active/chat-system-prompt-v6-draft.md`. | T3.7 wires that draft; this plan holds no second prompt. |
| C18 | Hedges are free to delete | ADR 0036 D7 (and its touchpoint line 31) puts the "not checked" label in the card `explanation` and `answer`; ADR 0039 D9 fixes the insurer framing and source line. | T3.6 writes addenda moving the label to a source chip (still shown, FOR LEGAL REVIEW). Section 7 R4. |
| C19 | Budget cap through `ORCHESTRATION_PROJECT_BUDGET_USD` | That variable caps the structuring runtime (`src/server/config.js:182`, `live-coverage-runtime.js:44`). Chat spend is capped per household per day by `CHAT_DAILY_BUDGET_USD` (`backend-services.js:168`, default 0.5). | Section 6 sets `CHAT_DAILY_BUDGET_USD` per paid run on a fresh household. |

Mapped facts the plan does not rely on (left unverified on purpose): exact lines in `doc-ai-transport.js:263-279`, `deterministic-extractors.js:122-147` beyond `member_age` at `:147`, and the frontend `responder.ts:53` (stale branch only).

### 0.2 Outcome
A family policy owner uploads their policy schedule, taps through five short steps (policy, people, conditions, check, ready), and then asks chat things like "is mum's diabetes covered and from when?". Chat answers in one or two short sentences, names the member by relation, and shows each source as a chip. A tap opens their own PDF on the cited page with the quote highlighted. First on the synthetic HDFC-style demo locally, then on the owner's real HDFC policy in production.

### 0.3 Scope
- Backend: a member extractor (layout-robust), a holding-scoped member store (sealed), the setup-steps API, a PED waiting rule, a member resolver in chat, the chat answer card carrying rule results and a `view` per source, hedge removal (with ADR addenda), XML prompt sections, and the owner PDF route (ADR 0044).
- Frontend (`origin/main`): BFF and mock adapters for setup and PDF, button screens for the steps, the right-side PDF panel with pdf.js and the quote matcher, and voice in steps behind an OFF flag.
- FSS: one config change (T0.6) if the owner agrees.

### 0.4 Non-goals
- No OCR coordinate storage, no re-OCR of existing documents.
- No serving of insurer PDFs from FSS (section 7 Q2).
- No model-based member extraction this run (section 7 Q3); the extractor is deterministic.
- No member invites, no cross-adult access.
- No change to the guard checks, consent, privacy gate, budget or rate limits.
- No real policy, name or production row anywhere outside the production database.
- No Hindi translation (catalogue `hi` stays null).

### 0.5 Measurable acceptance

| Id | Measure | Target | Where it is measured |
|---|---|---|---|
| A1 | V08 deterministic arm, wording `correct` (K1: `key_ok && heur_ok !== false`) | A1a (K4, S3 gate, $0, dev split): wording correct at least 79/301, false declines at most 97/301, no bucket below its S0 count. A1b (at least 125/301) is the next run | `scripts/live-run/eval-v08.mjs --arm deterministic` (dev split) |
| A2 | V08 model arm, answerable key-correct on the 30-question smoke set | at least 70%; correct declines on the unanswerable and out-of-scope rows stay at the T0.5 baseline or better | section 6 run M2 |
| A3 | Member extraction on the synthetic layout set (section 4, at least 10 layouts) | 100% of members found, 100% relation enum correct, 0 non-members found | `tests/policy-members-extract.test.mjs` |
| A4 | Family eval set (T0.1): relation resolution | 100% of items resolve to the right member or ask which one; 0 wrong-member answers | `tests/chat-member-answers.test.mjs` + `scripts/eval-family.mjs` |
| A5 | Family eval set: per-member PED answers | 100% exact on member, condition, declared state and end date (synthetic dates) | same |
| A6 | Highlight found on the cited page, digital PDFs, own-PDF sources | own-PDF sources only (K9): on V08 at most 25 of 236 released cards (11%) can open a highlight; insurer quotes are quote cards (owner Q2 = a). Target: at least 90% of own-PDF quotes found in the T3.8 run | frontend `scripts/highlight-rate.ts` |
| A7 | Steps completable by clicks only | the e2e spec completes all five steps with zero typed characters on the synthetic family | frontend `e2e/setup-steps.spec.ts` |
| A8 | No boilerplate hedge in a released card | 0 occurrences of the "delete" strings of section 5 in the T3.8 runs | `scripts/eval-family.mjs` + eval rows |
| A9 | Safety | `npm run check`, `npm run eval:safety`, `git diff --check` green; R1-R3 reviews have no open FIX-FIRST | main thread |

## 1. Stages

The order is the brief's, with one change. **S4 (the PDF route) is built before S3's source `view` work lands**, because the card's `view` field (T3.5) is only useful once the route exists, and the route is independent of chat. S3 and S4 may run in parallel as two worktrees (max 2 concurrent). S0 is a hard gate: no S3 contract is final until T0.7 (Opus re-pin) has read the S0 numbers.

| Stage | What the owner can SEE at the end | Gate to the next stage |
|---|---|---|
| S0 Baseline and evals | A table in this plan's run log: deterministic and model baselines on current main, the share of chat sources by tier (own PDF vs insurer wording), the synthetic family PDFs opened on screen, and the family eval set | T0.3 numbers recorded; T0.7 re-pin done |
| S1 Members | For the synthetic family PDF: a local read-only render listing each insured member with relation, the PED listed, and page, read by code | A3 = 100% |
| S2 Steps | Calling the setup API locally walks the five steps with buttons only; the ready step shows "Mother (Sunita Verma) - Diabetes - listed in your policy - PED wait 1095 days, covered from 31 Mar 2028" | step machine and route tests green; R1 review clean |
| S3 Chat | On the synthetic household: short relation-aware answers, chips instead of hedges, every own-PDF source with a `view` | A1, A4, A5, A8 met at $0; then A2 with the paid smoke |
| S4 PDF route | `curl` with the synthetic owner token returns the sanitised PDF with the fixed headers; a non-owner and a revoked grant are refused | route tests green; R2 security review clean |
| S5 Frontend | In the local app on mock and on real local backend: five button screens, chat chips, a tap opens the right-side PDF with the quote highlighted | A6, A7 met |
| S6 Production | The owner uploads their real HDFC policy in the production app and walks the steps; the main thread reports counts only | owner go for deploy, flags and the read-only checks |

Reviews (independent, read-only, Opus): **R1** after S1+S2 (new sealed store of names and health data, consent, erasure). **R2** after S4 (security: new bytes route, binary path, BFF proxy). **R3** after S3 (AI change: prompt, resolver, tokenisation, hedge removal, guard inputs). Each fix round on R1-R3 is re-reviewed by Opus before a PR.

## 2. Tasks

Model key: **Opus** = open-ended design, evals authoring, review. **Sonnet** = scoped build. **Haiku** = grunt collection. **Main** = the main thread itself (runs, measurements, paid calls; never a subagent).

### S0. Baseline and evals

#### T0.1 Family eval set and per-task eval files (Opus, crew-evals; written before any builder)
- FILES: write `tests/fixtures/chat-quality/family-eval-v1.json` (new), `docs/build/evals/T0.2.md` ... `docs/build/evals/T5.5.md` (new, one per builder task in this plan), `scripts/eval-family.mjs` (new). Read: this plan, `tests/fixtures/chat-quality/live-run-questions.json`, `scripts/eval-chat-quality.mjs` (pattern), `src/contracts/member-relationships.js`, `src/contracts/capture-registry.js:64`.
- Change: about 80 synthetic items over the synthetic family household of section 4 layout L1 (proposer Self, Spouse, Son, Mother; Mother has Diabetes listed as PED; Spouse has Hypertension declared by the user but NOT listed, so the user is asked). Buckets: relation resolution (20: "my wife", "biwi", "mum", "maa", "papa", "beta", "my son", a synthetic first name, an ambiguous "my parent" that must ask which one), per-member PED (20), coverage by member (10), declines that must keep their old answer (15: "my wife's phone number", "mum's policy number", "should mum take insulin", "is papa's claim approved", "which insurer is best for mum", Hinglish forms of each), highlight quotes (15: own-PDF quotes with their page). Each item: `id, bucket, question, expected { memberRelation, answerKind, mustContain[], mustNotContain[], sourcePage?, quote? }`. `scripts/eval-family.mjs` runs the set against the in-process service (stub model) and prints pass/fail per bucket. It never calls a provider.
- Migration: no.
- EVALS: `node scripts/eval-family.mjs --dry` validates the JSON shape (new flag; the script's own header documents it).
- Verify: `node scripts/eval-family.mjs --dry && git diff --check`.
- Fence: no `src/` change. Invented names only (section 4 list).
- Stop: if an expected answer needs a fact the synthetic layouts do not print, record it in the eval file as `blocked_by` and continue.

#### T0.2 Synthetic family schedule generator (Sonnet)
- FILES: write `scripts/fixtures/synthetic-family-schedules.mjs` (new: the section 4 layouts as Sarvam-shaped block pages, `{ page, blocks: [{ tag, text }] }`, tables as `<table><tr><td>` HTML exactly as `tableRows` in `src/features/ai-analysis/eval-extractor.js:8-11` reads them), `scripts/live-run/build-family-pdfs.mjs` (new: renders each layout to a PDF with pdf-lib into `.local/live-run/pdfs/`, copying `scripts/live-run/build-eval-pdfs.mjs`), `tests/synthetic-family-schedules.test.mjs` (new). Read: `scripts/live-run/build-eval-pdfs.mjs`, `scripts/fixtures/synthetic-eval-policy.mjs`, `src/features/input/ocr-blocks.js`.
- Change: at least 10 layouts (section 4). Layout L1 is the Optima-style schedule: an insured-persons table with columns Name, Relationship with Policyholder, Age, Pre-Existing Disease, Insured Since; members split across pages 1-2; a premium table naming the members again. One layout (L10) renders page 1 as an image only (scanned fallback). Tables are drawn as a grid of text cells (each cell its own `drawText`, never the raw HTML), so a PDF text layer looks like a real schedule. Every page carries the banner `SYNTHETIC FIXTURE - FICTIONAL POLICY, NOT REAL`. Product name "Optima-style Family Floater (synthetic)"; UIN field uses the public V08 UIN `HDFHLIP26058V082526` only where the V08 journey needs it.
- Migration: no.
- EVALS: `tests/synthetic-family-schedules.test.mjs` (every layout parses through `tableRows`, every name is from the section 4 list, output is byte-identical across two runs).
- Verify: `node --test tests/synthetic-family-schedules.test.mjs && node scripts/live-run/build-family-pdfs.mjs`.
- Fence: no `src/` change; PDFs only under `.local/` (gitignored).
- Stop: pdf-lib cannot render a layout (for example rotated text): drop that variant and report.

#### T0.3 Re-baseline on current main (Main, $0 Gemini)
1. Start the local stack per `scripts/live-run/launch.mjs` header, own port 8787, fresh local database. Copy run commands from each script's usage header, never from memory.
2. Pending-answer repro (C9): run `journey-v08.mjs` with the synthetic V08 schedule, ask one wording question while the pack is held back by the local FSS server, with schedule facts already stored. Expected: `WORDING_PENDING_TEXT`, never the confirm-plan text. If it fails, add task T0.3b (Sonnet, `chat-v1-service.js` + `tests/chat-wording-sync.test.mjs`) before S3.
3. `JOURNEY_STATE=<path> node scripts/live-run/eval-v08.mjs --arm deterministic --out <dir>/det-main.jsonl --only dev`. Record key-correct per bucket in the run log.
4. Real Sarvam OCR of 3 synthetic family PDFs (L1, L4, L10), **only after the owner's go** (section 6). Freeze the returned block pages as `tests/fixtures/member-layouts/<layout>.sarvam-pages.json` (new; synthetic content, so allowed in git). If no go: S1 uses the T0.2 block pages only and R5 in section 7 stays open.
- Verify: run log rows written; `git status` shows only the new fixtures.

#### T0.4 Source tier and hedge tally (Haiku)
- TASK: from `<dir>/det-main.jsonl` (T0.3), count answer_source, source tiers per released card, and how often each section 5 string appears. OUTPUT: a table of at most 40 rows, pasted into the run log. No `src/` read or write.

#### T0.5 Model baseline, offline (Main, $0)
- No paid call in S0 (section 6 preconditions are not met yet). Re-score the existing 2026-11-24 model-arm rows offline: `node scripts/live-run/eval-v08.mjs --arm model --out <dir>/model-rescored.jsonl --rescore ../CoverSaath-evaldata/v08/baseline/eval-model.jsonl` (flags from the script header, lines 3-19). Record per-bucket numbers in the run log, labelled "pre-fix prompt, 2026-11-24". The first paid model numbers on the new prompt come from section 6 run M2.

#### T0.6 FSS shown-fact types (Sonnet, repo `insurance-data-api`; owner go required)
- FILES: `insurance-data-api/config/pack-shown-fact-types.json`, and the test that loads it (the builder lists `grep -rl pack-shown-fact-types insurance-data-api/src insurance-data-api/test*` in its first step and stops if more than 3 files match).
- Change: step 1 (read only): list the `fact_type` values in the V08 pack layer (`CoverSaath-evaldata/v08/fss-pack/layer-v1.clean.json`) that are `shown: false` today and whose every evidence item passes the pack quote gate; paste the list. Step 2: add exactly those types to `shown_fact_types`, and stop if any of them lacks the rights flag the pack contract (`docs/contracts/uin-pack-v1.md` in that repo) requires. CoverSaath is unchanged. The local V08 pack under `CoverSaath-evaldata/v08/fss-pack/` was pre-built, so A1 moves only after that pack is rebuilt locally with the new config (the builder runs the FSS pack build command from that repo's `package.json` scripts), and T0.3 step 3 is re-run on it so A1 compares like with like. The FSS host deploy matters for S6 only.
- EVALS: the FSS repo's pack tests. Verify: that repo's own test command from its `package.json`.
- Fence: no rights rule weakened; no CoverSaath change; no deploy (the FSS deploy is owner gated, section 7 Q4).
- Status (T0.7, 2026-11-30): **HOLD, not run this run** (coordinator decision under the owner's delegated charge, 2026-11-30; section 7 Q6). The re-pinned contract (`docs/build/contracts/T0.6.md`, evals `docs/build/evals/T0.6.md`) would add 20 types (62 V08 facts), but its own gate note (`docs/build/evals/T0.6.md:107`) says 7 of them fail the FSS accuracy gate, 3 are held and 10 are below the n floor, and the local V08 pack is built from human-labelled facts. S1-S3 are pinned on today's 7 shown types (the T0.7 result). For the next run, read from code and not run: CoverSaath turns 13 FSS names into 9 chat fact keys (`src/features/policy-facts/fss-fact-map.js:52-66`, after the pack-type rename at `src/integrations/insurance-data/schemas.js:413-421`); of the 20 candidates only `room_rent_limit` has an entry, and only a `fixed_amount_per_day` value (`money`, `:19`); a fact with conditions or exceptions is skipped (`:79`). The golden note for q046 says the V08 room-rent facts are a no-limit and a 1% variant, so widening alone would likely add no chat fact on V08; a $0 deterministic rerun on a re-gated pack is the proof, together with a mapper task.

#### T0.7 Re-pin S1-S3 contracts on S0 numbers (Opus)
- Reads the run log, T0.4 tally and this plan; edits sections 2 and 6 of this plan and the T0.1 eval files (`docs/build/evals/*.md`, `family-eval-v1.json`) where the S0 numbers prove an expectation wrong (budgets, A1 target, which hedges matter most, the tier split for highlight). No code.

**T0.7 result (2026-11-30).** Inputs: the S0 run-log rows (Run log, below), the T0.4 tally (`.local/s0/t04-tally.md`), `.local/s0/eval-summary.txt`, row-level counts on `.local/s0/det-main.jsonl` (419 dev rows, main 39ce3e5, deterministic arm, no Gemini key) joined by id to `.local/s0/model-rescored.jsonl` (306 dev rows, old prompt, 2026-11-24), and the coordinator's T0.6 HOLD. Pins use ids K1-K13 (P1-P4 stay the section 6 paid-call preconditions). This dispatch edits sections 2, 4, 6, 7 and the Run log only; where a pin changes a line elsewhere, it says so and the main thread syncs it (0.0 E5 and O2 gold, 0.5 A1 and A6, the section 5 order) and the eval files.

| # | Re-pin | Number behind it | Overrides |
|---|---|---|---|
| K1 | **A1 metric is `correct`** (`key_ok && heur_ok !== false`, `scripts/live-run/v08-score.mjs:486`), not key_ok. Baseline: wording correct 79/301 (26%), key_ok 87/301 (29%). | eval-summary wording row | 0.5 A1 "key-correct" |
| K2 | **Where the 222 wrong wording rows go** (disjoint): 97 false declines (96 not released, 1 released); 104 released quote dumps (a passage, often a definition, instead of the answer); 16 released with no source; 5 released echoes. 91 of the 97 false declines, and 269 of all 301 wording turns, tried the model and stopped on `key_missing` (`chat-v1-service.js:925`), so the det arm measures the no-model fallback. | det-main.jsonl row counts | none |
| K3 | **The old model rows do not show the model fixing these rows; the cause is unmeasured.** Joined by id (the model rows are from an older commit, 2026-11-24): of the 97 det false declines, 52 have a model row; that run called the model on only 5 of them (`model_called` false 47) and got 0 right, so it says nothing about what the model would do with them. Of the 104 quote dumps, 90 have a model row; the model was called on 78 and got 13 right (`model_status`: `model_unknown` 37, `provider_failure` 10, `no_citation` 1). That points at the answering text not reaching the model (retrieval), but it is not proven on current main; the M2 smoke is the first measurement. | det-main x model-rescored join | none |
| K4 | **A1 split, on today's 7 shown types (T0.6 HOLD).** No deterministic S3 task changes which insurer passage is chosen, so S3 at $0 is not expected to move `correct` (T3.6 already says strings alone must not move a bucket). **A1a (S3 gate, det arm, $0, provisional until section 7 Q7):** wording correct at least 79/301, false_decline at most 97/301, no bucket below its S0 count (eval-summary by-bucket list), plus K6-K8. **A1b (+15 points: at least 125/301, 41.5%)** is moved to the next run; it likely needs retrieval work (K3, unproven) and the T0.6 widening with a mapper change (Q6, Q7). | K2, K3; T0.6 HOLD | 0.5 A1 target |
| K5 | **Weakest buckets** (correct / false decline / released wrong; quote dumps counted over all bucket rows): sum_insured_bonus 0/10 (2 / 8; 8 dumps), claims 1/15 (8 / 6; 6), definitions 4/29 (13 / 12; 16), room_rent 4/16 (3 / 9; 13), renewal_portability 4/19 (6 / 9; 8). All but 3 of their 89 turns hit `key_missing`. Their gold answers (claim intimation window, room rent "At Actuals", restoration, portability) are not among today's 7 shown pack types. One example (q130, "How do I get cashless treatment?"): the released card quotes the "Def. 5. Cashless facility means ..." definition instead of the network-hospital pre-authorisation steps. | det-main.jsonl per-bucket counts | none |
| K6 | **Hedges that matter, in order** (all 419 rows, classified by the exact string): "check with your insurer" 197 = 150 "Please check with your insurer." (H1, H10, H13, H15) + 47 "Check with your insurer to be sure." (H12), no residue; "not a claim decision" 165, all from the H5 source line (no H6, no residue); "not checked" 47 (H2 label, not classified further). A8 counts each of these separately; target 0. "could not find" (145) is **not** an A8 target: H13 and H15 keep that first sentence and correct declines need it (unanswerable correct 34/42); its 87 wording rows that are false declines carrying the hedge are tracked under false_decline (A1a). Strings with 0 hits today ("documents do not state", "does not state", "The plan option can change this", "please ask again") are not A8 targets. | T0.4 tally rows 13-22 | section 5 order (decisions unchanged) |
| K7 | **Answer first:** 49 of 301 wording replies echo a question (waiting_periods 18, procedure_planning 17, paraphrase 7, renewal_portability 5, claims 1, guardrail 1); target 0 in the T3.8b det run (T3.6b). | det-main.jsonl `echo` | none |
| K8 | **Every released card has a source with a page:** 47 released cards have `sources = 0` (T0.4 row 10; 18 in waiting_periods); target 0 (T3.3). Wording `cited_ok` 103/301 is reported, not gated. | T0.4 row 10; eval-summary cited_ok | none |
| K9 | **A6 covers own-PDF sources only.** Of 236 released cards, 211 cite insurer wording, 24 the own schedule and 1 both (T0.4 rows 6-9; the same 24 by `source_list.document_id`). Insurer quotes are quote cards (owner Q2 = a), so on V08 at most 25 of 236 released cards (11%) can open a highlighted PDF. A6 keeps its 90% bar with the own-PDF denominator: V08 schedule sources plus the family set's member and PED rows. The share of released sources that carry a `view` is reported in T3.8, never gated. | T0.4 rows 6-9 | 0.5 A6 wording |
| K10 | **E5 (room rent) source is the insurer wording, not the schedule.** The S0 journey stored 9 facts (`.local/s0/journey.log` step 7): 2 from the schedule (sum_insured, policy_period) and the 7 shown pack types; none is room rent. The golden evidence for q046 is wording page 11 ("At Actuals" unless the schedule says otherwise), and `room_rent_limit` is not shown today (T0.6 HOLD). So no schedule extractor task is added, and E5 is not answerable by code this run: its expected answer is the insurer-wording quote card from passages (model arm). Whether the synthetic V08 schedule prints a room-rent row was not checked (its generator is not in this repo). | journey.log step 7; golden q046 | 0.0 E5 and the O2/O3 rows of the fix map |
| K11 | **Model reach for the budget:** on main, 331 of 419 turns (79%) and 269 of 301 wording turns (89%) reached the model call and stopped on `key_missing`; the 2026-11-24 model rows had `answer_source` model on 105 of 306 (34%). Section 6 now budgets on the 89% upper bound. | eval-summary model_status; runlog T0.5 row | section 6 "at most 40%" |
| K12 | **Family stub baseline** (T0.1 set on main): relation 0/20, ped 0/20, coverage 2/10, declines 14/15, highlight 15 blocked. The one decline miss (a hospital choice for the wife) does not decline on main today, so it cannot be a "keeps its old answer" item for T3.2 (section 7 Q8). | runlog T0.1 row | none |
| K13 | **Registry-failure false decline (config gap found in S0).** With `FSS_HANDOFF_ENABLED` unset, product detection retried on `HOLDING_REGISTRY_UNAVAILABLE` and the first wording question answered "I could not find a waiting period ... Please check with your insurer." (`.local/s0/try1/journey.log` step 6). The final run set the env and had `error_code` null on 419/419, so none of the 97 false declines is credited to this. Fixed deterministically in T3.6; the launcher gets the two env values. | runlog T0.3 row; try1 logs | none |

Eval files to update by the main thread (read only in this dispatch): `docs/build/evals/T1.1.md` check 2 also asserts Pati → spouse and Beti → daughter (T1.1 now pins all four Hinglish words; source: the coordinator's item 6 and fixture L8, not an S0 number); the S3 eval files (not written yet) take K4 and K6-K9 and K13 as their targets; `family-eval-v1.json` (branch `feat/s0-family-evals`) marks the hospital-choice decline item `known_fail_on_main` until Q8 is answered, and its room-rent item expects the insurer-wording quote card (K10).

### S1. Members: extraction, relation tag, household match

#### T1.1 Layout-robust member extractor (Sonnet)
- FILES: write `src/features/policy-members/index.js` (new), `src/features/policy-members/extract-members.js` (new), `src/features/policy-members/relation-map.js` (new), `src/features/policy-members/condition-lexicon.js` (new), `tests/policy-members-extract.test.mjs` (new). Read: `src/features/ai-analysis/eval-extractor.js` (`tableRows`, `flattenBlock`, `blocksOf`), `src/contracts/member-relationships.js`, `src/contracts/capture-registry.js:64`, `scripts/fixtures/synthetic-family-schedules.mjs` (T0.2).
- Change: pure, no I/O, no model. `extractInsuredMembers(pages)` returns `{ proposer: { printedName, page, blockIndex } | null, members: [{ rowKey, printedName, relationPrinted, relation, listedConditions: [conditionId], listedConditionsRaw: [text], insuredSince: 'YYYY-MM-DD' | null, page, blockIndex }], warnings: [code] }`.
  - Header synonyms (case and punctuation free): name = "insured person's name", "name of insured", "name of the insured person", "insured member(s)", "member name", "name"; relation = "relationship with policyholder", "relationship with proposer", "relation with proposer", "relation", "relationship"; PED = "pre-existing disease(s)", "ped", "pre-existing illness", "declared disease", "medical history"; since = "insured since", "date of first enrolment", "continuous coverage since", "first policy inception".
  - Layouts: (a) table with a header row anywhere in its first 3 rows; (b) the same table continued on the next page without a header (the column count and position equal the last header seen on the previous page); (c) key-value lines ("Name of Insured: X", "Relation: Y") grouped by repeated keys; (d) a numbered line list ("1. X - Self - 45 Y"); (e) a vertical card per member (label cells in column 1).
  - `relation-map.js`: printed word to enum. self, proposer, policyholder → `self`; spouse, wife, husband → `spouse`; son → `son`; daughter → `daughter`; mother → `mother`; father → `father`; brother, sister → `sibling`; father-in-law, mother-in-law, son-in-law, daughter-in-law → `in_law`; Hinglish values printed in L8-style schedules: patni, pati → `spouse`, beta → `son`, beti → `daughter` (T0.7, coordinator item; whole cell value only, case and punctuation free); child, parent and anything else → `other`. A relation printed relative to the proposer is stored as printed; mapping to the account owner happens in T2.2.
  - `condition-lexicon.js`: printed PED text to the capture-registry `CONDITIONS` ids (diabetes: diabetes, diabetes mellitus, dm, t2dm, type 2 diabetes, sugar; hypertension: hypertension, htn, high blood pressure, high bp, bp; heart_disease: cad, coronary, cardiac, heart; thyroid: thyroid, hypothyroidism, hyperthyroidism; asthma: asthma, copd; kidney: ckd, renal, kidney; cancer_history: cancer, carcinoma, malignancy; mental_health: depression, anxiety, bipolar, schizophrenia). "None", "nil", "no", "-", "na" mean no condition. Unmatched text maps to `other` and keeps the raw text.
  - A row with no name and no relation is dropped; a header row is never a member; a premium-table row never adds a member (it may only confirm one).
- Migration: no.
- EVALS: `tests/policy-members-extract.test.mjs` (new: every section 4 layout, A3 = 100%, plus adversarial rows: a nominee table, a "Proposer details" block that is not a member, an agent name, a TPA name; none may be returned as a member). Existing tests importing `eval-extractor` must stay green: `tests/evals/parse-accuracy.test.mjs`, `tests/field-adjudicator.test.mjs`.
- Verify: `node --test tests/policy-members-extract.test.mjs tests/evals/parse-accuracy.test.mjs tests/field-adjudicator.test.mjs && npm run check:architecture`.
- Fence: `eval-extractor.js` is read only in this task. No backend, route or migration change.
- Stop: a layout needs a model to read: record it as `warnings: ['layout_unsupported']` and report; never call a model.

#### T1.2 Holding member store: migration 076 and repository (Sonnet; R1 review)
- FILES: write `src/backend/database/postgres/migrations/076_holding_members.sql` (new), `src/backend/repositories/holding-member-repository.js` (new), `tests/holding-members-store.test.mjs` (new). Edit: `src/backend/repositories/memory-erasure.js` (`eraseMemoryForHousehold`, `eraseMemoryForDocuments`, `eraseMemoryForConsentGrant`, `eraseMemoryForMember`), `src/contracts/data-lifecycle.js` (store entry), `src/contracts/data-purposes.js` (table entry), `src/contracts/data-purpose-registry.js` (column entries), `src/backend/database/postgres/schema-expectations.js` (table, triggers, indexes, columns), `src/backend/security/column-backfill.js` (sealed columns, `since: 'C1'`), `tests/support/erasure-world.mjs` (seed rows), `src/backend/services/policy-structuring-service.js:52-53` and `src/backend/services/policy-evidence-service.js:24,54` (comments only: names are now also stored, sealed, in `holding_members`), `src/contracts/member-relationships.js:1` (comment: migration 071).
- Change, table `public.holding_members`:
  - `id text PK`, `household_id text NOT NULL REFERENCES households(id)`, `holding_id text NOT NULL REFERENCES policy_holdings(id) ON DELETE CASCADE`, `source text NOT NULL CHECK (source IN ('document', 'owner_added'))`, `document_id text REFERENCES document_uploads(id) ON DELETE CASCADE`, `consent_grant_id text REFERENCES consent_grants(id)` (for a document row, the reading grant the pages were read under; for an owner-added row, the owner's `profile_intake` grant), `row_key text NOT NULL` (document rows: a sha256 of page, block index and row position only; owner-added rows: the member id), `printed_name_enc text CHECK (NULL OR ~ '^enc2[.]')`, `relation_printed text CHECK (IN the 9 enum values)`, `listed_conditions_enc text CHECK (NULL OR ~ '^enc2[.]')` (sealed JSON `{ ids, raw }`), `insured_since_enc text CHECK (NULL OR ~ '^enc2[.]')`, `page integer CHECK (NULL OR 1..5000)`, `block_index integer`, `member_id text REFERENCES household_members(id) ON DELETE SET NULL`, `relation_to_owner text CHECK (NULL OR IN the 9 enum values)`, `state text NOT NULL CHECK (IN ('read','confirmed','not_on_policy'))`, `conditions_answered_at text` and `insurer_check_answered_at text` (answered markers for the setup steps, so "None" and "Not sure" finish a step even though they write no declaration or leave `declared_to_insurer` null), `revision integer NOT NULL DEFAULT 1`, `created_at`, `updated_at`; `UNIQUE (holding_id, row_key)`.
  - Row CHECK: `source = 'document'` needs `document_id`, `consent_grant_id`, `printed_name_enc` and `page`; `source = 'owner_added'` needs `member_id` and `consent_grant_id` and has no printed name, page or listed conditions. This is the path when the extractor reads nobody or misses someone (R5): the setup step adds the person from the household (or creates them) as an owner-added row, and the answered markers live on that row like any other.
  - Scope trigger like 051 (holding, document, member and grant belong to the row's household). Indexes on `(household_id, holding_id)`, `document_id`, `consent_grant_id`, `member_id`. RLS enabled, `anon` and `authenticated` revoked, in this migration. Header comment in the 048/051 style with FOR LEGAL REVIEW and rollback.
  - AAD `holding_members.<column>.<row id>` through `column-crypto.js`. Never searched in SQL.
  - Erasure: cascade with holding and document; `eraseMemoryForConsentGrant` deletes rows of that grant; `eraseMemoryForMember` deletes rows whose `member_id` is the member (the member row becomes a tombstone, so cascade does not fire); `eraseMemoryForHousehold` deletes all. Every count is reported like the existing ones.
  - Repository: `replaceRead({ householdId, holdingId, documentId, consentGrantId, members })` (one transaction under the household lock; deletes `read` rows not in the new set, never touches `confirmed` or `not_on_policy` rows, upserts by `row_key`); `list({ householdId, adultId, holdingId })` (owner check, opens sealed values); `confirm({ householdId, adultId, holdingId, rowId, memberId, relationToOwner, state, ifMatch })`.
- Migration: **yes** (076; next free number checked: 075 is the last).
- EVALS: `tests/holding-members-store.test.mjs` (new: seal on write and raw-column check, RLS, scope trigger refusals, each erasure path, idempotent `replaceRead`, a confirmed row survives a re-read). Schema-enumerating tests in the same task: `tests/rls-coverage.test.mjs`, `tests/column-audit.test.mjs`, `tests/postgres-triggers.test.mjs`, `tests/postgres-catalog-parity.test.mjs`, `tests/postgres-runner.test.mjs`, `tests/data-erasure-proof.test.mjs`, `tests/data-purpose-registry.test.mjs`, `tests/data-purposes.test.mjs`, `tests/column-encryption-at-rest.test.mjs`. Tests importing `memory-erasure`: `tests/household-memory-erasure.test.mjs`, `tests/holdings-memory.test.mjs`, `tests/policy-digest-erasure.test.mjs`, `tests/holding-records-routes.test.mjs`, `tests/holding-intake-routes.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <the files above> && node scripts/check-migrations-append-only.mjs`.
- Fence: no route, no service wiring, no change to existing migrations, no weakening of the CHECKs above.
- Stop: a schema-enumerating test outside this list fails: stop and report its name (the list is then wrong).

#### T1.3 Fill the store from the holding's documents (Sonnet)
- FILES: write `src/backend/services/holding-members-service.js` (new), `tests/holding-members-pipeline.test.mjs` (new). Edit: `src/backend/services/holdings-service.js` (the collate step near `:248` calls `holdingMembers.refresh({ householdId, holdingId })` after the collate is written; a failure is logged with a code and never fails the collate), `src/backend/services/backend-services.js` (construct and pass the service).
- Change: `refresh` reads the holding's own document and its linked documents through `createStoredPagesReader` (`readable-document.js`; null means not readable now, so nothing is written), runs `extractInsuredMembers`, and calls `replaceRead` with the reading grant of the job that holds the pages. No model, no provider call. It does NOT change the privacy gate. Confirmed members become `household_members` rows, whose display names `loadKnownIdentifiers` (`src/backend/services/household-identifiers.js:13,30`) already feeds to the gate. Widening `documentNames` with the new extractor is follow-up F1 (section 7), not this task.
- Migration: no.
- EVALS: `tests/holding-members-pipeline.test.mjs` (new: synthetic L1 pages produce 4 rows; a revoked grant writes nothing and erases the rows; a re-collate is idempotent), `tests/holding-collate.test.mjs`, `tests/holdings-memory.test.mjs`, `tests/p1a-error-codes.test.mjs`, `tests/policy-digest-erasure.test.mjs`, plus every test importing `holdings-service` or `backend-services` (`grep -rl "holdings-service\|backend-services" tests`; the builder pastes the list it ran). Migration: no. Fence: no gate or structuring change. Stop: the collate step has no place to call from without a new job kind.
- Verify: `REQUIRE_POSTGRES=1 node --test <files>`.
- Fence: no change to the OCR, facts or digest services. No new job kind (if one is needed, stop: the job-kind list is a closed registry not in FILES).

#### T1.4 Match printed members to household members (Sonnet)
- FILES: write `src/features/policy-members/match.js` (new), `tests/policy-members-match.test.mjs` (new). Edit `src/features/policy-members/index.js`.
- Change: pure. `proposeMatches({ printed, household, ownerIsProposer })` returns per printed row `{ rowKey, memberId | null, relationToOwner | null, basis: 'name' | 'relation' | 'none' }`. Name match: casefolded token-set equality after removing honorifics (mr, mrs, ms, smt, shri, master, miss, dr); never partial. A relation match is used only when exactly one household member has that relation. `ownerIsProposer = true` maps printed relations directly; otherwise relation to owner is left null for the step to ask. Names are compared in code after unsealing, never in SQL.
- EVALS: `tests/policy-members-match.test.mjs` (two members with the same first name, an honorific, a missing household member, two sons). Verify: `node --test tests/policy-members-match.test.mjs`.
- Fence: pure module only.

### S2. Mandatory setup steps and PED cross-check

#### T2.1 Setup contract and step machine (Sonnet)
- FILES: write `src/contracts/holding-setup.js` (new), `src/features/holding-setup/index.js` (new), `tests/holding-setup-machine.test.mjs` (new). Read `src/contracts/capture-registry.js:64`, `src/contracts/member-relationships.js`.
- Change: `HOLDING_SETUP_VERSION = 'holding-setup/v1'`; `SETUP_STEPS = ['confirm_policy','confirm_people','declare_conditions','check_declared','ready']`; button kinds `confirm`, `choose_one`, `choose_many`, `yes_no_unsure`; typed input allowed only for `other_condition_label` (2-60 characters) and `member_name_fix` (1-80 characters). All wording in the contract, `legalReview: 'pending'`, FOR LEGAL REVIEW. Relation buttons are the 9 `MEMBER_RELATIONSHIPS` values with fixed labels ("Me", "Spouse", "Son", "Daughter", "Mother", "Father", "Brother or sister", "In-law", "Someone else"). Condition chips are the 9 `CONDITIONS` plus "None".
  - `nextStep(state)` is pure: state = `{ profileConfirmed, members: [{ rowId, state, memberId, relationToOwner, conditionsAnsweredAt, insurerCheckAnsweredAt }], declarations: [{ memberId, conditionId, declaredToInsurer, listed }], now }`. A step is done when its data exists, so the machine has no stored state. `check_declared` asks only about declared conditions where `listed === false` and the member's `insurerCheckAnsweredAt` is null; a step is done when every confirmed member has its answered marker. `ready` returns per-member summary lines built by code and three suggested questions from a fixed list.
- EVALS: `tests/holding-setup-machine.test.mjs` (every step order, skip when done, the check step asks only unlisted declarations, ready lines include relation and condition, no free text accepted outside the two typed inputs). Verify: `node --test tests/holding-setup-machine.test.mjs`.
- Fence: pure; no I/O.

#### T2.2 Setup service and routes (Sonnet; R1 review)
- FILES: write `src/backend/services/holding-setup-service.js` (new), `src/server/routes/holding-setup-routes.js` (new), `tests/holding-setup-routes.test.mjs` (new). Edit: `src/server/routes/v1-backend-routes.js` (dispatch next to `handleHoldingIntakeRoute`), `src/backend/services/backend-services.js`, `src/server/http/event-context.js` (`KNOWN_ROUTE_SEGMENTS` gains `setup`, `answers`), `src/contracts/error-codes.js` (`SETUP_STEP_INVALID`, `SETUP_ANSWER_INVALID`, `SETUP_REVISION_CONFLICT`), `tests/logging-leak-review.test.mjs` (only if it lists segments explicitly), `tests/tenant-isolation-matrix.test.mjs` (two new routes).
- Change: `GET /api/v1/holdings/{id}/setup` → `{ version, step, prompt, why, buttons, members, summary? }`; `POST /api/v1/holdings/{id}/setup/answers` body `{ step, answers, inputKind: 'tap' | 'typed' | 'voice', consentGrantId? }`. Gates as the intake routes: `HOLDINGS_ENABLED` (503), `requireOwnedHolding` (same 404). Writes:
  - `confirm_policy` → the existing confirm-product path (`holding-product-service.js`), no new logic.
  - `confirm_people` with zero or missing rows (the extractor read nobody, or the owner says someone is missing): the step lists the household's members as buttons plus "Add a person" (name as the one typed input, relation as buttons); each pick becomes an `owner_added` row (T1.2). The step is never done with zero confirmed rows.
  - `confirm_people` → per row: link to an existing household member, or create a dependent through the existing app service with `relationship` set, then `holding_members.confirm`. "Is this you?" on the printed Self row decides `ownerIsProposer`.
  - `declare_conditions` → `DeclarationRepository.create` (kind `pre_existing_disease`, label = the condition id or the typed "other" label, `holdingId`, `declaredToInsurer` always null here: a condition the schedule lists is shown as "listed in your policy", which is a document reading, never a statement by the person; T2.4 takes `listed` separately), then sets `conditions_answered_at` on the member row (also for "None"), under the acting adult's current `profile_intake` grant (resolved server side, like `holding-records-routes.js`).
  - `check_declared` → `DeclarationRepository.update` sets `declaredToInsurer` true, false or leaves null for "not sure", then sets `insurer_check_answered_at` (also for "not sure").
  - Voice: `inputKind: 'voice'` is accepted only as a label; audio never reaches this API.
- EVALS: `tests/holding-setup-routes.test.mjs` (new: the full five-step walk with taps only on synthetic L1; foreign holding 404; non-owner 404; flag off 503; a typed answer on a tap-only step 400; replay of an answer is idempotent; revocation of `profile_intake` blocks writes), `tests/tenant-isolation-matrix.test.mjs`, `tests/logging-leak-review.test.mjs`, `tests/app-events.test.mjs`, `tests/metrics.test.mjs`, `tests/p1a-error-codes.test.mjs`, `tests/holding-records-routes.test.mjs`, `tests/holding-intake-routes.test.mjs`, `tests/relationships-aliases-overview.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files> && npm run check:architecture`.
- Fence: no change to the catalogue, planner or intake routes; no change to declaration validation rules.
- Stop: creating a dependent needs a guardian rule (ADR 0026) the service cannot satisfy: stop and report.

#### T2.3 Covered members and memory read the new store (Sonnet)
- FILES: edit `src/backend/repositories/policy-holding-repository.js` (`coveredMemberIds` adds confirmed `holding_members` rows, union with the legacy path), `src/backend/repositories/memory-document-repository.js:47-51` (same rule), `src/features/household-memory/compose.js` (People covered: one line per member with relation, read-from-page and declared conditions, built by code).
- EVALS: `tests/household-memory-compose.test.mjs`, `tests/household-memory-route.test.mjs`, `tests/holdings-memory.test.mjs`, `tests/memory-document.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/household-memory-consistency.test.mjs`, `tests/household-memory-select-compare.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files>`.
- Fence: no wording change in other sections; new wording FOR LEGAL REVIEW.

#### T2.4 PED waiting rule (Sonnet)
- FILES: write `src/features/insurance-rules/ped-waiting.js` (new), `tests/ped-waiting-rule.test.mjs` (new). Edit `src/features/insurance-rules/index.js` (export).
- Change: pure. Units read from code: `waiting_ped` is a `duration` fact in **days** (`src/contracts/policy-facts.js:65`), formatted as "<n> days" (`fact-format.js:17`). `pedWaitingFor({ waitingPed: { days, factId, status } | null, coverStart: { date, factId, status } | null, insuredSince: { date, rowId } | null, declaration: { declaredToInsurer, listed, declarationId }, today })` returns `{ ruleResultId, verdict, state: 'waiting' | 'served' | 'not_declared' | 'unknown', coveredFrom, values, inputs: [{ factId, status }] }`.
  - Start = `insuredSince` when present (continuous cover), else the policy period start. `coveredFrom` = start + `days` calendar days (UTC dates; 1 Apr 2025 + 1095 days = 31 Mar 2028 because 2028 is a leap year). No month arithmetic.
  - Listed in the schedule, or declared with `declaredToInsurer === true`, and `coveredFrom` after today: `state 'waiting'`, verdict `depends`. `coveredFrom` on or before today: `state 'served'`, verdict `covered`; the guard's C9 downgrades it to `depends` while the inputs are unconfirmed (accepted: the date still shows).
  - Declared, not listed, insurer check "No": `state 'not_declared'`, verdict `unknown`, no date. "Not sure" or no answer: `unknown`.
  - Missing days or start: `unknown`.
  - `values` = `[{ kind: 'duration_days', value: days }, { kind: 'date', value: coveredFrom }]`, the same kinds `structuredNumbers` and `toCanonicalValues` read (`chat-answer-guard/index.js:126-132`, `number-normaliser.js:144`). The "(3 years)" display form is shown only if a test proves the guard grounds it from `duration_days`; otherwise the headline shows days only.
- EVALS: `tests/ped-waiting-rule.test.mjs` (leap year, insured-since earlier than the period, days 730/1095/1460, not declared, not sure, missing fact, the guard grounds the headline numbers from `values`), and `tests/number-format-golden.test.mjs` stays green.
- Verify: `node --test tests/ped-waiting-rule.test.mjs tests/number-format-golden.test.mjs`.
- Fence: pure; no change to the guard.

### S3. Chat: relation-aware, short, not defensive, every source viewable

S3 contracts were re-pinned by T0.7 on 2026-11-30 from the S0 numbers and today's 7 shown pack types (T0.6 HOLD; T0.7 result K1-K13): S3's det-arm gate is A1a (no regression, plus the answer-first, source and hedge targets), provisional until section 7 Q7; the wording gain on the model arm is measured by A2, whose target is itself at risk (K3, Q7); A1b moves to the next run. R3 (Opus, AI change) reviews S3 as a whole before any PR.

**Serial order on one branch** (`feat/chat-family`; T3.2 to T3.6 all touch `chat-v1-service.js` or `chat-answer-card.js`, so they never run in parallel): T3.3 → T3.4 → T3.1 → T3.1b → T3.2 → T3.5 → T3.6 → T3.6b → T3.7 → T3.7b → T3.8a.

**Guard facts the member answer must respect** (read 2026-11-30): `containsIdentifier` (`chat-answer-guard/index.js:97-108`) checks only Aadhaar-like, PAN, card and OTP patterns, so a member's name passes. `MEDICAL_DIAGNOSIS` (`banned-phrases.js:55-56`) drops any card text matching "you have", "you probably have", "diagnosed with", "your symptoms suggest/indicate". **Before any model or retrieval**, `stripIdentifiers` (`chat-v1-service.js:587`) removes every known identifier from the person's message, including household member display names (`household-identifiers.js:30` adds them as NAME), and a removal makes the reply lead with the fixed personal-data line (`:590-592`). So today "is Asha's diabetes covered" loses the name and is answered with the privacy line first. T3.1b fixes this by resolving members before the strip.

#### T3.1 Member resolver and tokenisation (Sonnet)
- FILES: write `src/features/household-reasoning/member-resolve.js` (new), `tests/member-resolve.test.mjs` (new). Edit `src/features/household-reasoning/index.js` (export). Read `src/features/household-memory/select.js:38` (the existing relation-word pattern, kept consistent).
- Change: pure. `resolveMembers(message, members)` where `members = [{ id, relation, names: [opened display name, aliases] }]` returns `{ hits: [{ memberId, relation, matchedBy: 'relation_word' | 'alias' | 'name' }], ambiguous: boolean, tokenised }`.
  - Relation words, English and Hinglish, whole words only: spouse (wife, husband, biwi, patni, pati, missus); mother (mum, mom, mummy, mother, maa, ma, amma, ammi, mataji); father (dad, papa, father, pitaji, abbu, baba); son (son, beta, ladka); daughter (daughter, beti, ladki); sibling (brother, sister, bhai, behen, didi); in_law (saas, sasur, mother-in-law, father-in-law); self only from the owner's own name or alias, never from pronouns.
  - **Never a trigger** (so ordinary questions are not hijacked): bare pronouns and possessives (me, my, mine, myself, mera, meri, mere, apna), "ma" alone, and the address words "beta", "bhai", "baba" unless they carry a possessive or case marker ("mera beta", "my beta", "beta ka/ki/ke", "bhai ka"). "Tell me if cataract is covered" resolves nobody.
  - Two members share the relation (two sons) and no name or alias disambiguates: `ambiguous: true`, the caller asks which one with buttons.
  - `tokenised` replaces every matched name or alias with `[member:<relation>]`.
- Migration: no.
- EVALS: `tests/member-resolve.test.mjs` (every word above; the resolver fires on 0 of the 504 V08 questions (none names a member; read from `scripts/live-run/v08-ground-truth.json`); a name that is also a common word ("Asha" in "asha hai"); "my mother-in-law" is in_law, not mother; "mama" (maternal uncle) is not mother). Verify: `node --test tests/member-resolve.test.mjs`.
- Fence: pure. Stop: a relation word collides with an existing decline word list: report it.

#### T3.1b Resolve before the identifier strip; tokenised text is the only model form (Sonnet)
- FILES: edit `src/backend/services/chat-v1-service.js` (turn setup at `:583-592`; the inputs of `routeQuestion` `:368`, `modelAnswer` `:384` and `answerFromDigest` `:488`), write `tests/chat-member-tokenise.test.mjs` (new). Read `src/features/insurance-rules/identifier-strip.js`, `src/backend/services/household-identifiers.js`.
- Change: load the household's members (opened names and aliases, owner only) once per turn; run `resolveMembers` on the raw message BEFORE `stripIdentifiers`; pass `tokenised` into `stripIdentifiers`, so a member's name is never counted as a removed identifier and never triggers the privacy line. Everything after the strip uses the tokenised text: classification, router, question bank, retrieval and every model input. History sent to the model (`recentTurns`, `:634`) is tokenised with the same resolver before it is sent. The stored turn (`chat_turns.content_enc`, sealed) keeps the person's own words, so the thread reads naturally; only model inputs carry tokens. Any other identifier (phone, policy number, Aadhaar) is still stripped exactly as today.
- Migration: no.
- EVALS: `tests/chat-member-tokenise.test.mjs` (new: "is Sunita's diabetes covered" reaches the stub model, if at all, as "is [member:mother]'s diabetes covered" (T0.7: name per the fixture as built, section 4) with no privacy line; "Asha's phone 98xxxxxxxx" still strips the phone and leads with the privacy line; an unknown name is unchanged), `tests/chat-identifier-strip.test.mjs`, `tests/chat-quality-answers.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/chat-router.test.mjs`, `tests/privacy-evidence-gate.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files> && npm run eval:safety`.
- Fence: no change to `identifier-strip.js`, the privacy gate or `loadKnownIdentifiers`. Stop: a test needs the gate to stop redacting names in documents: stop.

#### T3.2 Member answer path in chat, after every decline (Sonnet)
- FILES: edit `src/backend/services/chat-v1-service.js` (the turn's `execute`, around `:634-684`), `src/backend/repositories/memory-erasure.js` (only if the check below fails); write `src/backend/services/member-answer.js` (new: builds `{ lines, ruleResults, conditions, sources }` for one member), `tests/chat-member-answers.test.mjs` (new). Read `src/backend/repositories/holding-member-repository.js` (T1.2), `src/backend/repositories/declaration-repository.js`, `src/features/insurance-rules/ped-waiting.js` (T2.4).
- Change: `memberAsked` uses exactly the exclusions `memoryAsked` uses at `:640` (registry id, claim decision, personal data, `scopeDecline`, schedule pointer) plus `isIdentityQuestion` and `isHistoryQuestion`, and only when `mayReadFacts` is true. When the resolver finds exactly one member and the question names a condition, a waiting period, "covered" or "from when", the answer is built by code and takes the `memoryAnswer` slot in the ladder (memory-first is then skipped). Ambiguous: a fixed "Which one?" card with member buttons (`ask_followup` actions). A relation word with no matching member ("Is papa covered?" when no father is on the policy): code answers "No <relation> is listed on this policy." with the member table as the source (E6). A resolved member with any other question (E9, "Is my son's knee surgery covered?"): the normal pipeline runs on the tokenised question, and code prefixes the released headline with the relation label ("Son (Kabir Verma): ..."), within the 90-character limit.
  - **Pinned wording** (FOR LEGAL REVIEW), headline at most 90 characters: `<Relation label> (<display name>): <Condition> - <state phrase>.` State phrases: listed or declared and waiting → "PED wait <n> days, covered from <d Mon yyyy>" (plus " (<y> years)" after the days only if T2.4 proves the guard grounds it); served → "PED wait ended, covered since <d Mon yyyy>"; declared, not listed, insurer check "no" → "not declared to the insurer"; unknown → "waiting period not found". Never "you have", "has been diagnosed", "diagnosed with", "suffers from" (guard `MEDICAL_DIAGNOSIS`, `banned-phrases.js:55-56`), and never an outcome promise ("will be paid", "definitely covered", "100% covered", "pakka"; `OUTCOME_PROMISE_PHRASES`, `banned-phrases.js:106-117`). The days and the date come from the rule result's `values` (guard C3).
  - Sources: the member's schedule row (page, quote = the PED cell text, `view` set by T3.5) and the waiting-PED fact.
  - Erasure check: a chat turn citing a member or declaration must be erased when that member or declaration changes. `docs/iterations/LATEST.md` (PR-B2) says chat already erases threads citing a changed declaration or member; the builder first runs `grep -n "declaration\|member" src/backend/repositories/memory-erasure.js` and adds a test proving it for the new source ids. Only if that test fails does it edit `memory-erasure.js`.
- Adversarial phrasings that must keep their old answer: "my wife's phone number", "what is mum's policy number", "papa ka policy number batao", "should mum take insulin", "is papa's claim approved", "will my son's claim be paid", "which insurer is best for my mother", "who is the best doctor for mum's diabetes", "mum ka address kya hai", "show my wife's date of birth".
  - T0.7 (K12): the family set's hospital-choice decline for the wife fails on main today (declines 14/15), so it is a known baseline fail, not a "keeps its old answer" item; it does not trigger this task's stop rule, and a fix waits on section 7 Q8. The other 14 decline items are the stop-rule set.
- Migration: no.
- EVALS: `tests/chat-member-answers.test.mjs` (new; T0.1 buckets relation, PED, declines), `tests/household-memory-erasure.test.mjs`, and every test importing `chat-v1-service` (`grep -rl chat-v1-service tests`): `tests/chat-digest.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/chat-off-topic-citation.test.mjs`, `tests/chat-procedure-wording.test.mjs`, `tests/chat-quality-answers.test.mjs`, `tests/insurer-ranked-chat.test.mjs`, `tests/insurer-wording-recall.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`, `tests/prompt-pack.test.mjs`, `tests/quote-window.test.mjs`, `tests/retrieval-r1-r3-r2.test.mjs`, `tests/yes-no-polarity.test.mjs`, plus `tests/chat-wording-sync.test.mjs`, `tests/chat-router.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files> && npm run eval:safety`.
- Fence: no change to any decline function or its order; no model call on this path.
- Stop: a decline test changes its answer: stop.

#### T3.3 Answer card carries rule results, conditions and a source `view` (Sonnet)
- FILES: edit `src/contracts/answer-card.js` (source gains optional `view: { documentId, page } | null` and `label: string` (the chip text, at most 60 characters); shape check for both), `src/backend/services/chat-answer-card.js` (`buildTurnCardDraft` accepts `ruleResults`, `conditions`, `verdict`, and `view` per wording item and fact; `guardTurnAnswer` passes `ruleResults` to `guardAnswerCard`; the verdict stays `unknown` unless a rule result backs it).
- EVALS: `tests/chat-answer-card.test.mjs`, `tests/chat-answer-guard.test.mjs`, `tests/chat-answer-fact-lines.test.mjs`, `tests/chat-quality-intent.test.mjs`, `tests/guard-false-positives-w5.test.mjs`, `tests/unchecked-insurer-facts.test.mjs`, `tests/insurer-contact.test.mjs`, `tests/memory-chat.test.mjs`, `tests/quote-window.test.mjs`, `tests/number-format-golden.test.mjs`, `tests/chat-digest.test.mjs`, `tests/guard-medical-diagnosis.test.mjs`, `tests/insurer-wording-ranked.test.mjs`, `tests/log-levels-201.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`. New cases in `tests/chat-answer-card.test.mjs`: a PED card with a rule-backed end date is released; the same card without `ruleResults` is dropped by C3 (proves the guard is unchanged).
- T0.7 target (K8): 47 of 236 released det-arm cards have no source today (18 in waiting_periods); after S3 every released card that states a fact has at least one source with a page; measured in T3.8b as `sources = 0` on released rows, target 0.
- Verify: `node --test <files>`.
- Fence: `src/features/chat-answer-guard/` is read only.

#### T3.4 Quote selection on the answering span (Sonnet)
- FILES: edit `src/backend/services/chat-answer-card.js` (`quoteFrom` stays for facts; wording items use `quote-window.js` around the question's terms and numbers), `src/features/insurance-rules/quote-window.js` (export only if needed).
- EVALS: `tests/quote-window.test.mjs`, `tests/chat-answer-card.test.mjs`, `tests/guard-false-positives-w5.test.mjs`. New case: a 600-character own-PDF window whose answer sits at character 400 yields a quote containing the answer, and it is an exact substring (C2).
- T0.7 note (K2, K3, K9): this task moves the quote inside own-PDF sources (24 of 236 released cards on V08), which is what A6 highlights. It does not touch the 104 released insurer quote dumps; the old model rows got 13 of 90 right with the model called on 78 (K3), which suggests a retrieval problem no S3 task owns (Q7); unproven on current main.
- Verify: `node --test <files>`.

#### T3.5 Source `view` resolution, own PDF and linked wording (Sonnet)
- FILES: write `src/backend/services/source-view.js` (new), `tests/source-view.test.mjs` (new). Edit `src/backend/services/chat-v1-service.js` (`wordingSources` near `:340` and the fact evidence build near `:982`), and `src/backend/repositories/` only through existing read methods (`holdingDocuments` list, `getDocumentBlockPages`).
- Change: per ADR 0044 D7. Own-PDF sources: `view = { documentId, page }` when the document is the caller's own and readable now. Insurer-tier sources: search the holding's linked `wording` documents' stored page text for the normalised quote (cited page first, then all pages); found gives `view` for that document and page, else `view = null`. Never an FSS id.
- EVALS: `tests/source-view.test.mjs` (own PDF; linked wording found on another page; no linked wording gives null; a revoked grant gives null; a foreign document id is impossible by construction), `tests/chat-quality-answers.test.mjs`, `tests/insurer-ranked-chat.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files>`.

#### T3.6 Hedge removal, ADR addenda, scorer (Sonnet)
- FILES: every file in section 5 marked delete or chip; `docs/adr/0036-unchecked-insurer-facts.md` and `docs/adr/0039-policy-md-insurer-tier.md` (append an addendum each: the label moves from answer prose to the source chip, still shown on every card that cites such a source, FOR LEGAL REVIEW); `scripts/live-run/v08-score.mjs` (`TRAILERS`, `DECLINE` and `FIXED_DECLINES` follow the new strings); `tests/eval-v08-scorer.test.mjs`.
- EVALS: every test that references a changed string: `tests/benefit-line-retrieval.test.mjs`, `tests/chat-clause-answer.test.mjs`, `tests/chat-code-fully-answers.test.mjs`, `tests/chat-digest.test.mjs`, `tests/chat-procedure-wording.test.mjs`, `tests/chat-quality-answers.test.mjs`, `tests/eval-v08-scorer.test.mjs`, `tests/household-memory-compose.test.mjs`, `tests/household-memory-consistency.test.mjs`, `tests/household-memory-select-compare.test.mjs`, `tests/insurer-ranked-chat.test.mjs`, `tests/memory-document.test.mjs`, `tests/policy-md-insurer-tier.test.mjs`, `tests/unchecked-insurer-facts.test.mjs`, `tests/unchecked-insurer-chat.test.mjs`, `tests/chat-answer-fact-lines.test.mjs`, `tests/chat-wording-sync.test.mjs`, plus every test importing an edited module (`grep -rl "chat-answer-guard\|insurance-rules/chat-answer\|clause-answer\|chat-v1-service\|household-memory\|fact-source-label" tests`, union; the builder pastes the list it ran, which includes `tests/chat-answer-guard.test.mjs`, `tests/guard-false-positives-w5.test.mjs`, `tests/guard-medical-diagnosis.test.mjs` and `tests/number-format-golden.test.mjs`). After the change: `node scripts/live-run/eval-v08.mjs --arm deterministic --out <dir>/det-rescored.jsonl --rescore <T0.3 det-main.jsonl>` and confirm no bucket moved by the string change alone.
- Verify: `node --test <files> && npm run eval:safety`.
- Order (T0.7, K6): by today's hits: "check with your insurer" 197, "not a claim decision" 165, "not checked" 47. A8 counts each separately in the T3.8b rows. "could not find" is not removed where H13 and H15 keep the first sentence.
- Registry-failure answer (T0.7, K13; deterministic, no model). Today, when the insurer wording is not ready and no fetch can start, the sync point (`chat-v1-service.js:822`) leaves `wordingPending` false and the turn falls to the not-found branch (`chat-answer.js:91-100`): a false "could not find" plus the insurer hedge. `expedite` (`src/backend/services/fss-handoff-service.js:373-393`) returns `off`, `ready`, `queued`, `pending` or `final`. In try1 the plan was confirmed and the holding was `product_reported` with the insurer tier `not_checked`; the handoff was off because `FSS_HANDOFF_ENABLED` was unset. Change: only when `fssHandoff` is absent, the handoff is disabled (`fssHandoff.enabled()` false, `expedite` `:374`), or `expedite` throws, the turn gives a fixed code line, "I can't reach your insurer's wording for this plan right now." (FOR LEGAL REVIEW; no time promise, because a deployment with handoff off stays off), with no "could not find" and no "check with your insurer", status `unknown`, and a coded log reason. Every other `off` (an unconfirmed plan `:383`, a holding no longer allowed `:375-376`) and `final` (FSS answered; there may be no pack for this product) keep today's answer; `queued` and `pending` keep `WORDING_PENDING_TEXT`. Extra FILES: `src/features/insurance-rules/chat-answer.js` (new exported constant next to `WORDING_PENDING_TEXT`), `src/backend/services/chat-v1-service.js` (the sync point), `scripts/live-run/launch.mjs` (env block `:25-33` gains `FSS_HANDOFF_ENABLED: 'true'` and `REFERENCE_DATA_ALLOWED_BASE_URLS: fssUrl`, the same string as `REFERENCE_DATA_BASE_URL`, because `handoff.js:95-103` compares the WHATWG-normalised base URL against the normalised list exactly; loopback only relaxes the https rule). The scorer is not changed: `WORDING_PENDING_TEXT` matches neither `DECLINE` (`v08-score.mjs:69`) nor `FIXED_DECLINES` (`:66`), and the new line mirrors it. Extra EVALS: new cases in `tests/chat-wording-sync.test.mjs` (handoff disabled or `expedite` throws: the fixed line, no "could not find"; unconfirmed plan `off` and `final`: today's answer; `pending`: `WORDING_PENDING_TEXT` unchanged; pack ready: normal answer) and one case in `tests/eval-v08-scorer.test.mjs` (the new line scores like `WORDING_PENDING_TEXT`).
- Fence: no guard check, banned-phrase list or decline condition changes; only the strings in section 5. One carve-out (T0.7): the registry-failure branch above, which only replaces a false not-found with a state line and declines nothing new.

#### T3.6b Deterministic answers say the answer first (Sonnet)
- FILES: edit `src/features/insurance-rules/chat-answer.js` (the fact line at `:67`), write `src/features/insurance-rules/fact-answer-phrases.js` (new), `tests/fact-answer-phrases.test.mjs` (new). Read `src/features/insurance-rules/fact-format.js`, `src/features/insurance-rules/yes-no-polarity.js`, `src/contracts/policy-facts.js`.
- Change: today the line starts with the registry label, which is a question ("- How long is the waiting period for pre-existing diseases? 1095 days ..."; O1, O5), and `splitAnswerText` then makes that question the headline. A code-owned phrase map per fact key gives a statement instead: `waiting_ped` → "<n> days (<y> years) waiting period for pre-existing diseases." (years shown only when days is a whole multiple of 365); `waiting_initial` → "<n> days initial waiting period."; `base_sum_insured` → "Sum insured: INR <amount>."; `room_rent` → "Room rent: <value as printed>."; and so on for every key in `FACT_LINE_NAME`'s registry (a test fails when a mapped key has no phrase). A yes/no question ("Are pre-existing illnesses covered from day one?", O4) leads with the polarity `yes-no-polarity.js` already computes ("No: 1095 days waiting period for pre-existing diseases."). The status goes to the source chip (section 5 H3, H12).
- EVALS: `tests/fact-answer-phrases.test.mjs` (O1, O4, O5 examples give E4-style headlines), `tests/chat-answer-fact-lines.test.mjs`, `tests/yes-no-polarity.test.mjs`, `tests/chat-quality-answers.test.mjs`, `tests/chat-quality-intent.test.mjs`, `tests/chat-code-fully-answers.test.mjs`, `tests/eval-v08-scorer.test.mjs`, plus `grep -rl "insurance-rules/chat-answer" tests`.
- Verify: `node --test <files>`.
- Fence: values and units unchanged (code still owns every number); no guard change.
- T0.7 target (K7): 49 of 301 wording replies echo a question today (waiting_periods 18, procedure_planning 17, paraphrase 7, renewal_portability 5); 0 in the T3.8b det run.

#### T3.7 Chat system prompt v6, wired exactly as its draft says (Sonnet; R3 review)
- **Single source:** `docs/exec-plans/active/chat-system-prompt-v6-draft.md` (owner direction 2026-11-30). This plan does not contain a second prompt. The builder copies the system message text from that file verbatim; any change to the text is made in that file first, by the owner or Opus, never in the builder's diff.
- FILES: edit `src/features/ai-analysis/prompt-pack.js` (`PROMPT_SECTIONS` at `:21`, `RESERVED_TAG` at `:80` (read 2026-11-30; the draft says `:94`), the shared sections at `:32-62` left unchanged, the `chat_answer` purpose entry, the chat request and rebuild pair at `:155-159`, `PROMPT_PACK_VERSION`), `src/features/ai-analysis/gateway-contract.js` (payload keys at `:37`: add `member`), the chat answer output validator (the builder finds it with `grep -rn "factsUsed" src/features/ai-analysis src/backend/services` and lists the file before editing; stop if more than two files validate the chat output).
- Change (the draft's "Wiring needs", line 8-12, each one an item):
  1. `chat_answer` gets its own persona and sections (`context`, `expectations`, `process`, `guardrails`, `examples`); the shared `PERSONA`, `INDUSTRY_GUARDRAILS` and `GROUNDING_RULES` stay unchanged for every other purpose.
  2. The five new tags are added to `PROMPT_SECTIONS` and to `RESERVED_TAG`, so evidence text cannot forge them.
  3. `member` is added to the gateway payload keys and to the chat request and rebuild pair. Its value is code-resolved (relation plus placeholder, never a name; T3.1b).
  4. The output schema becomes `{ status, headline, answer, member, evidence: [{ fact_id, span }], factsUsed }`; the validator checks every new field (types, lengths: headline 90, answer 280, at most 8 evidence items, `span` at most 300 characters and an exact substring of the supplied text for that `fact_id`).
  5. `PROMPT_PACK_VERSION` is bumped (`grounded-pack-v2`) and the `chat_answer` purpose version too.
  6. The draft's example outputs are run through the real validator and `chat-answer-guard` in a test.
- EVALS: every test importing `prompt-pack` (`grep -rl prompt-pack tests`; 26 files on 2026-11-30, the builder pastes the list it ran), including `tests/prompt-pack.test.mjs`, `tests/model-boundary-safety.test.mjs`, `tests/privacy-evidence-gate.test.mjs`, `tests/chat-identifier-strip.test.mjs`, `tests/policy-digest-task.test.mjs`; every test importing `gateway-contract` (`grep -rl gateway-contract tests`); new `tests/chat-prompt-v6.test.mjs` (item 6, plus a forged `<guardrails>` tag inside evidence is escaped).
- Verify: `node --test <those lists> && npm run eval:safety`.
- Fence: no change to other purposes' text, provider routing, budget or the privacy gate.
- Stop: the draft's open owner item ("The plan option can change this.", draft line 28) is still open at dispatch: build with the draft as written and report it.

#### T3.7b Evidence spans become display quotes, document and page (Sonnet)
- FILES: write `src/backend/services/evidence-span.js` (new), `tests/evidence-span.test.mjs` (new). Edit `src/backend/services/chat-v1-service.js` (where the model answer's facts become card sources, near `:982`). Read `src/features/insurance-rules/quote-window.js`, `src/backend/services/source-view.js` (T3.5).
- Change: per the draft's "Why the model returns a span" section. For each `{ fact_id, span }`: find the span in the fact's stored evidence quote or the ungated clause text; the display quote (at most 160 characters) is cut around it from that printed text, with document id and page from the stored evidence, and `view` from T3.5. A span that cannot be located falls back to `quote-window.js` on the same source; the answer is never rejected for it (a reject wastes a paid call). Member PED end dates never come from here (code answers them, T3.2).
- EVALS: `tests/evidence-span.test.mjs` (span found; span across a gated placeholder falls back; unknown `fact_id` is dropped; quote is an exact substring, C2), `tests/chat-answer-card.test.mjs`, `tests/quote-window.test.mjs`, `tests/source-view.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files>`.
- Fence: no guard change.

#### T3.8 Prove the pipeline (Main)
- a. **$0 stub pipeline**: `tests/chat-family-pipeline.test.mjs` (new, written by a Sonnet task T3.8a with the same pattern as `tests/chat-digest.test.mjs:66-69`: `createChatModelGateway` with `loadModel`/`createAgent` stubs) runs the synthetic L1 household end to end: upload rows, collate, members, setup answers, then the T0.1 family items and 30 V08 dev items. Asserts (the stub records every prompt): no stored member name, alias or printed name reaches any prompt; no declared-condition label from `member_declarations` reaches any prompt unless the person's own message contained that word; A4, A5, A8. `scripts/eval-family.mjs --export-quotes <file>` writes `{ layout, page, quote, tier, hasView }` for every released source, the input of T5.4.
- b. Deterministic arm on V08 dev ($0), on today's 7 shown pack types: A1a (T0.7 K4, provisional until Q7: wording correct at least 79/301, false_decline at most 97/301, no bucket below its S0 count), echo 0 (K7), released with no source 0 (K8), A8 hedge counts (K6), and the share of released sources with a `view` (K9, reported only). Start the stack with the launcher env fixed in T3.6 (`FSS_HANDOFF_ENABLED`, `REFERENCE_DATA_ALLOWED_BASE_URLS`); without them the run measures the registry failure, not chat.
- c. Paid runs only per section 6.

### S4. Owner PDF route (ADR 0044)

#### T4.1 Route, service, binary result (Sonnet; R2 review)
- FILES: write `src/backend/services/document-view-service.js` (new), `tests/document-view-api.test.mjs` (new). Edit: `src/server/routes/v1-backend-routes.js` (new match `^/api/v1/documents/([^/]+)/pdf$` placed before `documentMatch` at `:900`), `src/server/create-server.js` (binary result branch next to the text branch at `:414`, fixed headers of ADR 0044 D2), `src/server/http/event-context.js` (`KNOWN_ROUTE_SEGMENTS` gains `pdf`; `JOURNEY_EVENTS` gains `GET /api/v1/documents/:id/pdf` as `document_view`), `src/contracts/error-codes.js` (`DOCUMENT_VIEW_DISABLED`, `DOCUMENT_VIEW_UNAVAILABLE`), `docs/adr/0012-ui-journey-bff-and-intake-blocks.md` (one addendum line under D9 pointing to ADR 0044), `.env.example` (`DOCUMENT_VIEW_ENABLED=false`).
- Change: exactly ADR 0044 D1-D4. Gate 3 (owner only) uses the owner check of `requireOwnedHolding` (`holding-facts-routes.js:34-35`: `services.households.listActiveRoles(householdId, principal.adultId)` must include `owner`), applied to the document's household; no owner role is the same 404. (`ownedHouseholdId` is not used: it returns only the first owned household.) The per-document body of the `readableDocuments` closure (`policy-evidence-service.js:580-606`: current version, latest OCR job, page-holding jobs, exact `sarvam` grant, expired vs withdrawn) moves unchanged into an exported `documentReadState({ document, ocr, consents, isCurrent, now })` in `src/backend/services/readable-document.js`; `readableDocuments` calls it, and so does the view service (one copy of the rule). Read-facts and passages behaviour must not change (their tests prove it). Extra FILES for this move: `src/backend/services/readable-document.js`, `src/backend/services/policy-evidence-service.js`; extra EVALS: every test importing `policy-evidence-service` (`tests/chat-quality-answers.test.mjs`, `tests/insurer-pack-filter.test.mjs`, `tests/pack-chunk-export.test.mjs`, `tests/policy-evidence-budget.test.mjs`, `tests/policy-evidence-document-versions.test.mjs`, `tests/policy-evidence-document-limit.test.mjs`, `tests/privacy-gate-v9-third-review.test.mjs`, `tests/shared-state-two-process.test.mjs`, `tests/retrieval-r1-r3-r2.test.mjs`, `tests/insurer-passages.test.mjs`).
- Migration: no.
- EVALS: `tests/document-view-api.test.mjs` (new: owner 200 with the exact header set and the sanitised bytes; foreign household 404; non-owner member 404; field gate 403; flag off 503; superseded version 404; expired grant 409 reason; revoked grant 409 then document deletion 404; no body or quote in captured logs; `Content-Length` equals the bytes), `tests/tenant-isolation-matrix.test.mjs`, `tests/logging-leak-review.test.mjs`, `tests/logging-leak.test.mjs`, `tests/app-events.test.mjs`, `tests/metrics.test.mjs`, `tests/p1a-error-codes.test.mjs`, `tests/read-facts-api.test.mjs`, `tests/passages-api.test.mjs`, `tests/chat-api.test.mjs`.
- Verify: `REQUIRE_POSTGRES=1 node --test <files> && npm run check:architecture`.
- Fence: no change to read-facts or passages behaviour; no new dependency.
- Stop: the binary branch would change any existing response's headers: stop.

### S5. Frontend (repo `Knowvia Frontend`, branch from `origin/main` at 0965ffe)

Every S5 builder works in its own worktree of the frontend repo created with `git worktree add <path> -b <branch> origin/main`, uses dev port 3210 + task number, and `reuseExistingServer: false`. Paths below exist on `origin/main` unless marked new (checked with `git cat-file -e origin/main:<path>`). Before dispatch, the main thread reads `node_modules/next/dist/docs/` notes the frontend `AGENTS.md` requires and points the builder at the relevant guide.

#### T5.1 BFF and adapters: setup, PDF bytes, card source view (Sonnet)
- FILES: write `src/server/backend/setup.ts` (new), `src/adapters/setup-contract.ts` (new, zod), `src/adapters/setup.ts` (new), `src/adapters/mock/setup.ts` (new, synthetic L1 family), `src/app/api/app/covers/holdings/[id]/setup/route.ts` (new, GET and POST), `src/app/api/app/documents/[id]/pdf/route.ts` (new), `tests/server/setup-bff.test.ts` (new), `tests/server/document-pdf-bff.test.ts` (new). Also new: `src/adapters/document-view.ts` (real: `load(documentId)` fetches the BFF PDF route as an ArrayBuffer), `src/adapters/mock/document-view.ts` (mock: returns the bytes of `public/mock/synthetic-family-l1.pdf`, new, the T0.2 L1 PDF with its SYNTHETIC banner, referenced only by the mock adapter), and edits to `src/adapters/real.ts` and `src/adapters/mock/index.ts` (register `documentView`; adapter selection stays in `src/adapters/index.ts`, read 2026-11-30: mock under test or `NEXT_PUBLIC_ADAPTERS=mock` and for the demo session, real otherwise). Edit: `src/adapters/chat-contract.ts` (`cardSourceView` gains `view: { documentId, page } | null` and `label`), `src/adapters/mock/chat.ts` (mock cards carry `view` for own-PDF sources), `src/adapters/index.ts`, `src/adapters/types.ts`, `src/server/backend/documents.ts` (error mapping for `DOCUMENT_VIEW_DISABLED` and `DOCUMENT_VIEW_UNAVAILABLE`).
- Change: the PDF route calls the backend with the session token, streams the bytes, and sets exactly the ADR 0044 D2 headers. It never logs, never caches, and refuses a non-PDF content type from upstream (502). Setup routes pass through the step DTO with zod allow-lists (unknown keys dropped).
- EVALS: `tests/server/setup-bff.test.ts`, `tests/server/document-pdf-bff.test.ts`, `tests/server/chat-v1-bff.test.ts`, `tests/server/covers-bff.test.ts`, `tests/adapters/chat-adapter.test.ts`, `tests/adapters/covers-adapter.test.ts`, `tests/adapters/mock-chat-timeout.test.ts`.
- Verify: `npx vitest run <files> && npm run typecheck && npm run lint`.
- Fence: no UI change; no change to session or guard code.

#### T5.2 Setup screens, buttons only, voice behind the OFF flag (Sonnet)
- FILES: write `src/components/covers/SetupSteps.tsx` (new), `src/components/covers/setup.module.css` (new), `tests/components/setup-steps.test.tsx` (new). Edit: `src/components/covers/AddCoverView.tsx` (after the reading stage, show `SetupSteps` for the new holding instead of the free `PeopleStep`; `PeopleStep` stays for households without a read member list), `src/components/covers/wizard-copy.ts` (step names).
- Change: one screen per backend step, rendered only from the step DTO (no wording in the frontend except button chrome). Every answer is a tap. A text field appears only for the two typed inputs of T2.1. A mic button on a step appears only when the existing Gnani STT path is enabled (`GNANI_STT_ENABLED`, read through the existing voice adapter `src/agent/voice-gnani.ts`); the transcript is matched in code to a button label and the person confirms with a tap. The flag stays off in every environment this run.
- EVALS: `tests/components/setup-steps.test.tsx`, `tests/components/add-cover-view.test.tsx`, `tests/components/add-cover-flow.test.ts`, `tests/components/add-cover-resume.test.tsx`, `tests/components/kv-wizard.test.tsx`, `tests/agent/voice-gnani.test.ts`.
- Verify: `npx vitest run <files> && npm run typecheck && npm run lint`.
- Fence: follow the approved app design rules (canvas v6 flat palette, no small text, no scroll on a step screen, no defensive copy). No landing-page change.

#### T5.3 Right-side PDF panel with quote highlight (Sonnet)
- FILES: write `src/lib/pdf-quote-match.ts` (new, pure), `src/components/chat/PdfPanel.tsx` (new), `src/components/chat/pdf-panel.module.css` (new), `tests/lib/pdf-quote-match.test.ts` (new), `tests/components/pdf-panel.test.tsx` (new). Edit: `src/components/chat/ChatView.tsx` (each card source shows its `label` chip and quote; a source with `view` opens `PdfPanel`, a source without shows the quote card), `package.json` and `package-lock.json` (`pdfjs-dist`, the only new dependency; measured need in ADR 0044), `next.config.ts` (only if pdf.js needs a CSP addition from `'self'`; nothing from a third-party origin).
- Change: `pdf-quote-match.ts` implements ADR 0044 D6 exactly (normalisation list, page order, exact then ordered-token match, no fuzzy score). `PdfPanel` loads bytes only through `adapters.documentView.load(id)` (T5.1), so mock mode works without a backend, renders with `isEvalSupported: false`, scrolls to the page, highlights the matched spans, and shows "Quote from page N" with the quote when no match or no text layer. On a phone the panel is a full-height sheet from the right; on desktop it sits beside the chat. Bytes are dropped on close.
- EVALS: `tests/lib/pdf-quote-match.test.ts` (ligatures, soft hyphen, line-end hyphen, pipes from table quotes, curly quotes, no text layer, a quote on the next page), `tests/components/pdf-panel.test.tsx`, `tests/components/chat-view.test.tsx`, `tests/components/chat-a11y.test.tsx`, `tests/app/security-headers.test.ts`.
- Verify: `npx vitest run <files> && npm run typecheck && npm run lint && npm run build`.
- Fence: no CDN, no iframe, no third-party viewer.

#### T5.4 Highlight rate measurement (Main, with a Sonnet task for the script)
- FILES: `scripts/highlight-rate.ts` (new, frontend repo): loads the synthetic PDFs from `.local` and a quotes file exported from the T3.8 runs (`{ documentKey, page, quote }` per own-PDF source), runs `pdf-quote-match` with pdf.js in Node, prints found-on-cited-page, found-elsewhere and not-found counts. Input: the file written by `scripts/eval-family.mjs --export-quotes` (T3.8a), own-PDF sources only. A6 needs at least 90% found on the cited page for digital layouts. **A6 counts only quotes read by real Sarvam OCR** (T0.3 step 4 fixtures, Q5): quotes from hand-made block pages are the same text the PDF was drawn from, so they would pass trivially; those runs are reported but do not count.
- T0.7 (K9): the denominator is own-PDF sources only. On V08 that is at most 25 of 236 released cards; the family set's member and PED rows supply the rest. The counting set does not exist yet: S0 ran 1 Sarvam call (the V08 schedule), and `tests/fixtures/member-layouts/` has no history on any branch (`git log --all`), so T0.3 step 4 (owner go given, Q5) must run before A6 can be measured.
- Verify: `npx tsx scripts/highlight-rate.ts --quotes <file> --pdfs <dir>`.

#### T5.5 End-to-end on mock adapters (Sonnet)
- FILES: `e2e/setup-steps.spec.ts` (new), `e2e/chat-pdf-panel.spec.ts` (new). Read `playwright.config.ts`, `e2e/add-cover.ts`, `e2e/chat.spec.ts`.
- Change: mock mode only (the mock adapters never fetch, so no backend is needed; read from `src/adapters/index.ts` before dispatch). Walk the five steps by taps (A7: zero typed characters). Open chat, ask the synthetic mum question, tap the source, see the panel on page 1 with a highlight.
- Verify: `npx playwright test e2e/setup-steps.spec.ts e2e/chat-pdf-panel.spec.ts` on port 3215.

### S6. Owner's real HDFC policy on production (Main; every step owner gated)

1. Owner go for: backend PR merged with real CI `verify` green; frontend PR merged with its CI green; deploy per `docs/runbooks/aws-ec2.md` (API host, then frontend); migration 076 via the runbook's `db:init` path.
2. Flags on the API host: `DOCUMENT_VIEW_ENABLED=true`; chat model flags unchanged unless the owner says otherwise; `GNANI_STT_ENABLED` stays off on the frontend.
3. The owner uploads their real HDFC schedule in the production app and walks the steps. The main thread watches only coded logs.
4. Read-only checks, counts only, run on the API host in a read-only transaction; nothing printed is a value:
   - `SELECT state, count(*) FROM holding_members WHERE household_id = $1 GROUP BY state`
   - `SELECT kind, declared_to_insurer IS NULL AS open, count(*) FROM member_declarations WHERE household_id = $1 GROUP BY 1, 2`
   - the setup route's current step for the holding (step id only)
   - for the last 5 chat turns: answer_source and the count of card sources with and without a `view` (from the turn trace; no text)
5. The owner reports what they saw (answer quality, highlight found or not). Any miss becomes a synthetic reproduction first, never a copy of the real text.

### Task index and order

At most 2 subagents run at once. A crew-evals task (Opus) writes `docs/build/evals/T<n>.md` before each builder task; T0.1 writes them all in one pass.

| Task | Model | Depends on | Worktree branch | Port |
|---|---|---|---|---|
| T0.1 | Opus (crew-evals) | none | `chore/family-evals` | none |
| T0.2 | Sonnet | T0.1 | `chore/family-fixtures` | none |
| T0.3 | Main | T0.2 | main checkout, local stack | 8787 |
| T0.4 | Haiku | T0.3 | none | none |
| T0.5 | Main | T0.3 | none | none |
| T0.6 | Sonnet (FSS repo) | HOLD this run (Q6) | `feat/pack-shown-types` (FSS) | none |
| T0.7 | Opus | T0.3-T0.5 | none (edits this plan) | none |
| T1.1 | Sonnet | T0.7 | `feat/policy-members` | none |
| T1.2 | Sonnet | T0.7 | `feat/holding-members-store` | none |
| T1.3 | Sonnet | T1.1, T1.2 | `feat/policy-members` | none |
| T1.4 | Sonnet | T1.1 | `feat/policy-members` | none |
| R1 | Opus review | T1.1-T2.2 | read only | none |
| T2.1 | Sonnet | T0.7 | `feat/holding-setup` | none |
| T2.2 | Sonnet | T1.2, T1.4, T2.1 | `feat/holding-setup` | 8812 |
| T2.3 | Sonnet | T1.2 | `feat/holding-setup` | none |
| T2.4 | Sonnet | T0.7 | `feat/ped-waiting` | none |
| T3.1-T3.7b (serial, see S3) | Sonnet | S2 merged on the run branch; T0.7 | `feat/chat-family` | 8831-8837 |
| T3.8a | Sonnet | T3.1-T3.7 | `feat/chat-family` | none |
| R3 | Opus review | T3.8a | read only | none |
| T4.1 | Sonnet | ADR 0044 accepted by owner | `feat/document-view` | 8841 |
| R2 | Opus review | T4.1 | read only | none |
| T5.1-T5.5 | Sonnet | T2.2, T3.3, T4.1 contracts fixed | frontend `feat/setup-and-pdf` from `origin/main` | 3211-3215 |

### Role prompts (owner, 2026-11-30)

Every builder and reviewer prompt opens its `<persona>` with the matching role prompt below, and nothing else. Domain context (the end user, the invariants, the product) goes in separate tags after it, never inside the persona. The owner gave the first sentence of each; the rest of the frontend, QA and security lines is the architect's completion, kept to the owner's intent.

| Role | Persona text | Tasks |
|---|---|---|
| Architect | "You are a senior software architect. You design systems for scalability, maintainability, and clarity. You identify technical debt, propose refactors, and define module boundaries. You think in bounded contexts and separation of concerns. Your recommendations are incremental and pragmatic, not over-engineered. You document decisions with explicit trade-offs." | T0.7, plan edits |
| Backend | "You are a senior backend engineer. You design and build APIs, database schemas, and server-side logic. You prioritize data integrity, performance, and security." (the owner's text ended with "..."; the persona stops at the last full sentence the owner gave) | T1.1-T1.4, T2.1-T2.4, T3.1-T3.8a, T4.1, T0.6 |
| Frontend | "You are a senior frontend engineer. You build accessible, performant interfaces and follow the existing design system." | T5.1-T5.4 |
| QA | "You are a senior QA engineer. You write a failing test first, then prove the change against it." | T0.1, T0.2, T5.5, every crew-evals task |
| Security reviewer | "You are a senior security reviewer. You review against OWASP, map the attack surface, rate each finding by severity, and give a concrete fix for each." | R1 (with the architect persona for data design), R2, R3 |

### Builder prompt skeleton (every builder; under 6000 characters)

The same shape as the architect dispatch this plan came from: `/caveman full`, then one XML tag per part, each opening with one `HEADER:` line (hook-compatible), the dispatch-contract headers in their order, and the requirement 8 sections. Detail lives in the eval file and this plan; the prompt points at them by absolute path. The main thread measures the prompt before dispatch and moves text into the eval file if it is over 5500 characters. Example for T1.1:

```
/caveman full
<persona>
PERSONA: You are a senior backend engineer. You design and build APIs, database schemas, and server-side logic. You prioritize data integrity, performance, and security.
</persona>
<end_user>
END_USER: Indian family policy owner on a phone, not an insurance expert; asks about each family member's cover.
</end_user>
<invariants>
INVARIANTS: AI.md invariants 1-8; deterministic code decides; synthetic data only; no model call in this task.
</invariants>
<goal>
GOAL: chat names every insured family member right, whatever the policy layout.
</goal>
<objective>
OBJECTIVE: extractInsuredMembers(pages) returns every member with its relation enum on all section-4 layouts.
</objective>
<files>
FILES: read: <abs>/src/features/ai-analysis/eval-extractor.js, <abs>/src/contracts/member-relationships.js, <abs>/src/contracts/capture-registry.js, <abs>/scripts/fixtures/synthetic-family-schedules.mjs | write: <abs>/src/features/policy-members/{index,extract-members,relation-map,condition-lexicon}.js, <abs>/tests/policy-members-extract.test.mjs | everything else out of scope
</files>
<changes>
CHANGES: <abs>/docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md task T1.1, every bullet.
</changes>
<arch>
ARCH: pure feature module behind index.js; no I/O, no model; eval-extractor.js read only.
</arch>
<definition_of_done>
DONE: every layout in the eval file passes; adversarial rows return no member; architecture check green.
</definition_of_done>
<output_format>
OUTPUT: the return shape pinned in T1.1.
</output_format>
<logic>
LOGIC: header synonyms -> column map; continued tables keep the last header; key-value and line layouts grouped per member.
</logic>
<steps>
STEPS: 1 read files; 2 write failing tests from the eval file; 3 implement; 4 run EVALS; 5 commit.
</steps>
<gotchas>
GOTCHAS: table blocks are HTML rows (tableRows); invented names only; never call a model.
</gotchas>
<changeset>
CHANGESET: 4 new source files, 1 new test file; nothing else.
</changeset>
<changelog>
CHANGELOG: "added extractInsuredMembers", "<n> layouts pass".
</changelog>
<evals>
EVALS: <abs>/docs/build/evals/T1.1.md - run all, paste results.
</evals>
<pass>
PASS: all evals PASS -> commit on feat/policy-members, report.
</pass>
<fail>
FAIL: 2 own attempts fail -> stop, report check id + cause; never widen scope.
</fail>
<non_goals>
NON-GOALS: no deps, no .env, no backend/route/migration change, no npm test or verify.sh, no background process.
</non_goals>
<report>
REPORT: receipt.
</report>
```

### Advisor and review checkpoints (plan mode)

The main thread consults the advisor (which sees the whole transcript) at fixed points, applying the matching Fable method: `plan` before a dispatch, `bug` when a builder stops, `security` before calling S1, S2 or S4 done (`advise` is for business decisions only) and writes each outcome as one line in the run log. Where the advisor and the evidence disagree, the main thread states both and makes one reconcile call before acting.

| When | What the advisor is asked to check |
|---|---|
| Before the first dispatch of each stage | the stage's contracts against the code as it is now (files, registries, callers), and the stage's eval files |
| When a builder stops or fails twice | the cause, and whether the task or the plan is wrong |
| Before a stage is called done | eval output, the A-row it serves, unverified items |
| Before any paid run (M1-M5) | preconditions P1-P4 met, cap set, stop rules armed |
| Before S6 | deploy order, flags, rollback, the read-only queries |

The independent Opus reviews R1-R3 are separate from these checkpoints and gate the PRs.

## 3. Fit table: each task against the AI.md invariants

Invariants (AI.md): **I1** household ownership on every protected read and write; **I2** provider calls need the privacy gate and current exact consent, re-checked before commit; **I3** revocation erases derived data, each derived store has an erasure path and a test; **I4** validate input and authorization at the server boundary with coded errors; **I5** real data only in production, synthetic elsewhere; **I6** consent, privacy and legal wording marked for legal review; **I7** infrastructure or dependencies only for measured need, hard choices in an ADR; **I8** sensitive text sealed, never searched in SQL, every new table with RLS and the role revoke.

| Task | I1 | I2 | I3 | I4 | I5 | I6 | I7 | I8 |
|---|---|---|---|---|---|---|---|---|
| T0.1 eval set | n/a | no provider | n/a | n/a | invented names only | eval wording not product | none | n/a |
| T0.2 generator | n/a | n/a | n/a | n/a | banner on every page | n/a | pdf-lib already a dependency | n/a |
| T0.3 baseline | local only | Sarvam only with owner go; no Gemini | fresh local DB dropped after | n/a | synthetic PDFs only | n/a | none | n/a |
| T0.6 FSS config | n/a | n/a | n/a | n/a | public insurer wording | rights gates unchanged | none | n/a |
| T1.1 extractor | pure | no model | n/a | untrusted text, bounded | fixtures synthetic | n/a | none | n/a |
| T1.2 store 076 | repo checks owner on read and confirm | n/a | cascade + 4 erasure paths + test | CHECKs, scope trigger | n/a | header FOR LEGAL REVIEW; data-purpose entries | ADR-free: additive table in the 051 pattern (R1 reviews) | names, conditions, since date sealed enc2; RLS + revoke in 076 |
| T1.3 fill store | household-scoped | reading grant re-checked via `readStoredPages`; no provider | revoked grant writes nothing and erases | coded failure | n/a | n/a | none | writes only through repository |
| T1.4 match | pure | n/a | n/a | n/a | n/a | n/a | none | opened in code, never SQL |
| T2.1 contract | pure | n/a | n/a | closed answer kinds, 2 typed inputs bounded | n/a | all wording FOR LEGAL REVIEW | none | n/a |
| T2.2 routes | `requireOwnedHolding`, same 404 | `profile_intake` grant resolved server side per write | writes into stores with existing erasure | allow-listed body, coded errors | n/a | step wording FOR LEGAL REVIEW | none | declarations sealed by existing repo |
| T2.3 covered members | owner check unchanged | n/a | reads only | n/a | n/a | new memory lines FOR LEGAL REVIEW | none | opened in code |
| T2.4 PED rule | pure | n/a | n/a | n/a | n/a | n/a | none | n/a |
| T3.1 resolver | pure | tokenised message is the only model form | n/a | n/a | n/a | n/a | none | n/a |
| T3.1b tokenise | members opened for the owner only | names and aliases replaced by relation tokens before any model or store; other identifiers stripped as today | stored turn holds the person's own words (names kept, numbers stripped), sealed; member erasure by `member:<id>` trace id | n/a | n/a | n/a | none | turn text sealed |
| T3.2 member answers | `mayReadFacts` + owner repos | no model on this path | existing PR-B2 path erases turns citing a changed member or declaration; test added | after every decline | n/a | card wording FOR LEGAL REVIEW | none | turn text sealed (`chat_turns.content_enc`) |
| T3.4 quote | n/a | n/a | n/a | n/a | n/a | n/a | none | n/a |
| T3.8a stub pipeline | synthetic household | stub model only, records prompts, asserts no names | n/a | n/a | synthetic only | n/a | none | n/a |
| T3.3 card | n/a | n/a | n/a | shape check extended | n/a | chip labels FOR LEGAL REVIEW | none | n/a |
| T3.5 view | own household only, readable now | n/a | revoked grant gives null view | n/a | n/a | n/a | none | n/a |
| T3.6 hedges | n/a | n/a | n/a | n/a | n/a | ADR 0036/0039 addenda FOR LEGAL REVIEW; deterministic "I can't reach your insurer's wording for this plan right now." line (FOR LEGAL REVIEW) | none | n/a |
| T3.6b answer phrases | n/a | n/a | n/a | n/a | n/a | phrases FOR LEGAL REVIEW | none | n/a |
| T3.7 prompt v6 | n/a | privacy gate unchanged; `member` carries relation and placeholder only | n/a | output validator for every new field | n/a | draft is FOR LEGAL REVIEW; reviewed in R3 | none | n/a |
| T3.7b evidence spans | own household sources only | no new model input | n/a | span validated before use | n/a | n/a | none | n/a |
| T4.1 PDF route | owner role + `requireOwnedDocument` | reading grant re-checked per request | blob deleted by 020 trigger; test | coded 403/404/409/503 | owner's own file only | labels FOR LEGAL REVIEW | ADR 0044 | bytes CSD1-encrypted at rest |
| T5.1 BFF | session token server side | n/a | no cache, no store | zod allow-lists | mock adapters synthetic | n/a | none | n/a |
| T5.2 steps UI | n/a | Gnani flag OFF | n/a | n/a | synthetic mocks | copy from backend only | none | n/a |
| T5.3 PDF panel | via BFF | n/a | bytes dropped on close | n/a | synthetic fixtures in tests | labels FOR LEGAL REVIEW | `pdfjs-dist`, need stated in ADR 0044 | n/a |
| T5.4 highlight rate | n/a | n/a | n/a | n/a | synthetic PDFs and quotes only | n/a | none | n/a |
| T5.5 e2e | mock adapters | n/a | n/a | n/a | synthetic mock data | n/a | none | n/a |
| S6 prod | owner's own account | flags only, owner go | n/a | n/a | counts only, no values printed | n/a | none | n/a |

## 4. Synthetic member-layout fixtures

Invented names only (used across all layouts): Asha Verma, Ravi Verma, Kabir Verma, Sunita Verma, Meera Iyer, Arjun Iyer, Leela Iyer, Farhan Qureshi, Nazia Qureshi, Imran Qureshi, Gurpreet Sandhu, Harjit Sandhu, Ananya Das, Joydeep Das, Paromita Das, Vikram Rao, Sneha Rao, Tara Rao, Biju Thomas, Ancy Thomas. No real policy numbers: every policy number is `SYN-` followed by digits. Insurers are invented names with "-style (synthetic)" (Northwind Health, Harborline Care, ...); no real insurer name, logo or wording is used.

**As built (T0.7 update, 2026-11-30).** The table below describes the fixture as built in `scripts/fixtures/synthetic-family-schedules.mjs` (branch `feat/t1.1-member-extractor`, commit f4d6e54; T1.1 reports A3 = 100% on all 11 layouts). It replaces the planned layout list: L1 and L3-L6 and L8 were built in different styles from the plan. Gaps against the plan, carried as follow-ups: no layout prints an "Insured Since" column, so `insuredSince` (T1.1) and the T2.4 continuous-cover start are not exercised by a fixture; no key-value per-member layout (planned L3) and no separate medical-history table keyed by member number (planned L6) exist; only L1 prints a PED; L1 prints no policy period start or PED waiting days, and `family-eval-v1.json` carries no date either, so the source of the E1 and A5 end date is open: T3.8a must seed a synthetic period start and a `waiting_ped` fact for the L1 household, or L1 gains those lines (main thread decides).

| Id | Insurer (synthetic) | Layout as built | Members (relation as printed → enum) | Tests |
|---|---|---|---|---|
| L1 | Northwind Health-style | Table "Sr No, Insured Name, Relationship, Age, Pre-existing Condition"; header on page 1 only, row 4 continues on page 2; sum insured paragraph on page 2 | Ravi Verma Self → self (proposer); Asha Verma Spouse; Kabir Verma Son; Sunita Verma Mother, PED "Diabetes Mellitus", page 2 | split table, PED column |
| L2 | Harborline Care-style | Table "Name of Insured, Relation to Proposer, Age" | Self, Wife → spouse, Daughter, Father-in-law → in_law | wife, in-law |
| L3 | Crestview Assurance-style | Table "Insured Person, Relationship, Age" | Self, Husband → spouse, Son | husband |
| L4 | Meridian General-style | Transposed table: one column per person, labels (Insured Name, Relationship, Age) in column 1 | Self, Spouse, Mother, Father | transposed table |
| L5 | Silverleaf Health-style | Table "Role, Name, Age" with the relation in the first column | Proposer → self, Spouse, Son, Daughter | "Proposer" to self, relation-first column |
| L6 | Lakeshore Mutual-style | No table: numbered paragraph lines "1. Name - Self - age 40" | Self, Spouse, Son | line list |
| L7 | Riverbend Health-style | Paragraph "Proposer (premium payer, not insured): ..." then table "Insured Name, Relationship to Proposer, Age" | Mother, Father only | proposer not a member |
| L8 | Sundial Care-style | Hindi-only headers "Naam, Rishta, Umar" | Self, Patni → spouse, Beta → son | Hinglish headers and relation values |
| L9 | Ironbark Health-style | Table "Insured Name, Relationship, Age" | Self, Spouse, Child → other, Parent → other | Child and Parent map to `other`; the setup step asks |
| L10 | Quillstone Health-style | Page 1 is a scanned cover (one image in the PDF, no members); member table on page 2 | Self, Spouse, both page 2 | scanned fallback; extractor reads page 2 |
| L11 | Oakridge General-style | Table "Role, Name": Nominee, Agent, TPA contact | none | false positives |

A3 is measured on L1-L9 and L11 (L10 measures the scanned path). Expected results live in `scripts/fixtures/synthetic-family-schedules.mjs` next to each layout. Section 0.0 and the S2 example were synced to these names on 2026-11-30.

## 5. Hedge strings: delete, chip or keep

"Chip" means the words leave the answer prose and the same meaning is shown as a structured `label` on the source or as an action, so the status is still visible. Every label stays FOR LEGAL REVIEW. T3.6 implements this table; T0.4 counts how often each string shows today.

| # | String (start) | Where | Decision | Reason |
|---|---|---|---|---|
| H1 | "Please check with your insurer." (unknown card explanation) | `src/features/chat-answer-guard/index.js:63` | delete (explanation becomes empty); keep the `call_insurer` action | the action already says it; prose repeats it |
| H2 | "From the insurer's wording, not checked" appended to explanation and answer | `chat-answer-card.js:73-79`, `fact-source-label.js:5` | chip: source `label`, never in prose | ADR 0036 D7 still met (label shown with page and quote); addendum in T3.6 |
| H3 | "read from your policy schedule, not yet confirmed by you" | `fact-source-label.js:10,16` | chip | status, not prose |
| H4 | model slot suffix "(read from the policy document, not confirmed)" | `fact-source-label.js:25` | keep | model input label, never shown to a person |
| H5 | "Source: the insurer's general wording for your plan, not your uploaded documents. Not a claim decision." | `chat-v1-service.js:169` | chip "Insurer wording"; delete "Not a claim decision." | the chip carries the source; claim-decision questions already get their own fixed decline |
| H6 | "Source: your uploaded documents and the insurer's general wording for your plan. Not a claim decision." | `chat-v1-service.js:171` | chip per source; delete the tail | same |
| H7 | "The wording both covers and excludes this; ask your insurer which applies." | `chat-v1-service.js:173` | keep, shortened to "The wording both covers and excludes this." plus a `conflicting` chip | a real conflict the person must see |
| H8 | "The insurer and plan are not confirmed yet. Confirm it on the Add a cover page, then ask again." | `chat-v1-service.js:275` | keep, shortened; the action opens the setup step | real state with an action |
| H9 | `WORDING_PENDING_TEXT` "I'm still fetching..." | `chat-answer.js:31` | keep | real state |
| H10 | `NOT_FOUND_TEXT` "... Please check with your insurer." | `chat-answer.js:34` | shorten to "This isn't in your documents or the insurer's wording." plus the `call_insurer` action | tail is boilerplate; scorer follows (T3.6) |
| H11 | "This is an estimate, not an approval; the insurer decides." | `chat-answer.js:54` | chip "Estimate" | keeps the no-outcome meaning without prose; guard C5 unchanged |
| H12 | " Check with your insurer to be sure." | `chat-answer.js:67` | chip "Not confirmed" on that fact | status per fact |
| H13 | "... It may simply not be printed there. Please check with your insurer." | `chat-answer.js:74,100`, `clause-answer.js:5` | delete both tails; keep the first sentence | boilerplate |
| H14 | "These are passages as printed; they are not a confirmed term." | `chat-answer.js:90` | chip "As printed" | status |
| H15 | "... in your documents or the insurer's wording for your plan. Please check with your insurer." | `chat-answer.js:95` | delete the tail | boilerplate |
| H16 | "The documents you uploaded don't say." opening of insurer answers | ADR 0039 D9 framing in `chat-v1-service.js` (`insurerModelAnswer`, `insurerPassageAnswer`) | delete; the "Insurer wording" chip says where the answer is from | addendum to ADR 0039 in T3.6 |
| H17 | `CLASH_TAIL` "Check with the insurer." | `src/features/household-memory/compose.js:45,248` | chat: action chip "Ask insurer"; memory file: keep | a real declaration clash; the memory file is a reference document |
| H18 | "... Check with the insurer." on consistency findings | `src/features/household-memory/consistency.js:63,79,91,110` | same as H17 | same |
| H19 | Verdict speech phrases ("Your policy says: ...") | `chat-answer-guard/index.js:28-34` | keep | voice template C8 |

## 6. Gemini spend plan: hard cap $3 total

**Preconditions before any paid call** (coordinator, 2026-11-30): P1 the chat answer response schema of the v6 draft (`{ status, headline, answer, member, evidence[{ fact_id, span }], factsUsed }`) is pinned in the validator (T3.7 item 4); P2 the system prompt is final: `docs/exec-plans/active/chat-system-prompt-v6-draft.md` approved by the owner, wired by T3.7 on the run branch, R3 has no open FIX-FIRST on it; P3 the expected-answer eval sets are written (T0.1 family set, the V08 golden); P4 the full pipeline is proven at $0 with the stub model (T3.8a green). S0 makes no paid Gemini call at all.

**Design for few calls.** Deterministic answers wherever rules allow: member, PED, waiting-period, sum-insured, room-rent and memory-first answers are code (0 calls). The model is only reached for wording questions the code path cannot answer. T0.4 and T3.8b report the share of turns that reach the model. Measured in S0 (T0.7 K11): on main, 269 of 301 V08 wording turns (89%) and 331 of 419 turns overall (79%) reached the model call and stopped on `key_missing`; the 2026-11-24 model rows had 105 of 306 (34%) answered by the model. The table below budgets on the 89% upper bound, not the earlier 40% guess. Model-arm baseline for A2 (old prompt, 2026-11-24 rows rescored offline): wording correct 60/224 (27%), false_decline 130/224 (58%); that run called the model on only 5 of the 52 det false-decline rows it shares, so it does not measure them (K3).

**Per-run guard.** Each paid run uses a fresh local household and sets `CHAT_DAILY_BUDGET_USD` to that run's cap (the chat budget is per household per day, `backend-services.js:168`; `ORCHESTRATION_PROJECT_BUDGET_USD` caps the structuring runtime only, not chat). A run stops on the first 4xx from the provider, on the first `provider_failure` streak of 3, or when its cap is reached. Cost per call is re-measured from M1 and the table is recomputed before M2.

| Run | What | Items | Cap ($) | Needs |
|---|---|---|---|---|
| M1 | One-call probe on the final prompt (one V08 wording question) | 1 | 0.02 | P1-P4; stop on any 4xx |
| M2 | Smoke: 30 V08 dev items (20 answerable wording and schedule, 5 unanswerable, 5 out of scope), `--fresh` | 30 | 0.25 | M1 ok |
| M3 | Family set items that route to the model (expected under 20) | 20 | 0.15 | M2 ok |
| M4 | Fix round: only failed and changed items from M2 and M3 | up to 50 | 0.35 | M3 done, fix merged on the run branch, det arm green first |
| M5 | V08 dev answerable subset to confirm A2 | up to 150 | 0.90 | owner OK (larger than a smoke) |
| Reserve | provider retries, one rerun | | 0.83 | main thread decision, logged |
| Untouched | | | 0.50 | never spent |
| **Total** | | | **3.00** | full 419 or 504 runs need a separate owner OK and are not in this budget |

**Per-call ceilings (T0.7, from the 89% reach).** M1: 1 call, $0.02. M2: up to 27 of 30 items call the model, so the $0.25 cap allows about $0.009 per call. M3: up to 20 calls, about $0.0075. M4: up to 45 of 50, about $0.0078. M5: up to 134 of 150, about $0.0067. M1 measures the real cost per call; if a run's expected calls times that cost exceed its cap, the run drops items to fit. **Cut items, never raise a cap**; the $3.00 total and the $0.50 untouched line stay. M2 stays at most 30 items and runs only after M1, and M1 needs P1-P4, so M2 never runs before the $0 stub pipeline (T3.8a) is green. The S3 stage gate (section 1) also requires the det arm (T3.8b) to meet A1a before any paid run.

Sarvam OCR (separate from Gemini): T0.3 step 4 OCRs 3 synthetic PDFs (about 6 pages). It needs its own owner go; with no go, S1 relies on synthetic block pages and R5 stays open.

## 7. Risks and open questions

### Build-changing owner questions
- **Q1 Frontend base branch.** The brief says `feat/production-ui` (clean). That branch is from 2026-11-14 and 169 commits behind `origin/main`, which production deploys and which already has the real chat, upload, declarations and Gnani routes. This plan builds S5 on `origin/main`. Building on `feat/production-ui` would mean redoing all of that. Confirm `origin/main`.
- **Q2 Insurer quotes cannot open a PDF unless the wording PDF was uploaded.** Most waiting-period, room-rent and exclusion quotes come from the FSS pack, not the person's upload, and the insurer PDF is not in `document_blobs`. ADR 0044 D7 shows those as quote cards. The alternative, serving the public insurer PDF from FSS, is a cross-host change with a rights question and is not in this run. Options: (a) accept quote cards for insurer quotes; (b) make the wording upload a step in setup ("Add your policy wording PDF"), so more quotes open a PDF; (c) plan the FSS-served PDF as the next run. The plan assumes (a), with (b) as a one-step addition to T2.1 if the owner says so.
- **Q3 Member-extraction model pass.** Requirement 8 names a member-extraction prompt, but names may never reach Gemini, and the privacy gate only redacts names the deterministic extractor already found, so a model pass could leak an unfound name. This plan is deterministic only (T1.1). A model pass would need redacted, tokenised table text and its own review. Confirm deterministic only this run.
- **Q4 FSS shown-fact types (T0.6): T0.6 is on HOLD (see Q6); the lever moves to the next run.** Expanding `pack-shown-fact-types.json` changes what FSS allows consumers to show, and it needs an FSS deploy. It was the biggest single lever on V08 wording accuracy (64 of 73 pack facts dropped today); with T0.6 on HOLD it moves to the next run. Go or no go.
- **Q5 Sarvam spend for T0.3 step 4** (about 6 pages of synthetic PDFs). Go or no go.
- **Q6 T0.6 widening: decided HOLD (coordinator, under the owner's delegated charge, 2026-11-30).** Recorded here because it overrides the Q4 "yes", which came before the gate finding: of the 20 candidate types, 7 fail the FSS accuracy gate, 3 are held and 10 are below the n floor (`docs/build/evals/T0.6.md:107`), and the local V08 pack comes from human-labelled facts. S1-S3 are pinned on today's 7 shown types. For the next run (read from code, not run): CoverSaath maps 13 FSS names to 9 fact keys (`src/features/policy-facts/fss-fact-map.js:52-66`; only `room_rent_limit` of the 20 has an entry), so a widening needs a mapper task as well for the types the weakest buckets need (claims 1/15: claim intimation and submission windows; room_rent 4/16: no-limit and percent room rent; sum_insured_bonus 0/10: restoration; renewal 4/19: portability, lifelong renewal). By the gate note, the claim windows and `restoration_available` fail the gate, while `room_rent_limit`, `portability_allowed`, `lifelong_renewable` and `clause_restoration` are below the n floor. No answer needed now.
- **Q7 A1 and A2 targets (T0.7).** S0 shows 97 of the 222 wrong wording rows are false declines and 104 are released insurer quote dumps; no deterministic S3 task changes which insurer passage is chosen, and with T0.6 on hold no new insurer fact arrives. So "+15 points on the det arm" (A1) is not reachable by S3. Nothing yet shows the model arm covering the gap: the old model rows (older commit) called the model on only 5 of the 52 det false declines they share and got 13 of 90 quote dumps right with the model called on 78, and 60/224 (27%) of wording overall, against A2's 70% on the smoke. The cause (retrieval vs prompt) is unmeasured on current main. Proposed: (1) S3 is gated on A1a (no regression: correct at least 79/301, false_decline at most 97/301, no bucket below S0) plus answer-first, source and hedge targets; A1b (at least 125/301) moves to the next run with retrieval work and Q6. (2) A2 stays 70% as the goal for the v6 prompt, but an M2 result below it is reported, not treated as an S3 failure, unless you want it to block S3. Accept, or keep either target as a hard gate. Decision 2026-11-30 (coordinator, owner gave independent charge): accept A1a as the S3 gate; report A2 without blocking S3.
- **Q8 Hospital-choice decline (T0.7).** On main, a question asking which hospital to choose for the wife is not declined (family declines 14/15). T3.2's fence forbids decline changes. Options: (a) accept as a known gap this run; (b) add the phrasing to the existing scope decline in a small separate task with its own adversarial tests. Plan default: (a), and the item is marked `known_fail_on_main`. Decision: accept as known gap; fixed in S3 decline work if cheap.
- **E1/A5 end date (section 4).** Decision: T3.8a test seeds period start and PED days for L1 (no fixture change).

### Risks
- **R1 Names and health data in a new store.** T1.2 stores printed names and listed conditions (sealed). This reverses "never stored" (C2). Controls: sealed columns, four erasure paths, data-purpose entries, R1 review before PR. If R1 finds a gap, S2 waits.
- **R2 Highlight rate below 90%.** OCR text differs from the PDF text layer (tables, ligatures, reading order). Controls: the T5.3 normaliser and ordered-token match, measured by T5.4 on synthetic PDFs. If it is below 90%, the fallback quote card still shows the exact quote; OCR coordinates (ADR 0044 option 2) become the next run.
- **R3 Guard drops the new code answers.** Computed dates must be grounded through `ruleResults` (C11). Controls: T2.4 values in normaliser forms, T3.3 tests that a rule-backed card is released and that the same card without rule results is dropped.
- **R4 Legal wording.** Removing hedges (section 5) changes legally reviewed draft wording and two ADRs. Everything stays FOR LEGAL REVIEW; the chips keep each status visible.
- **R5 Synthetic block shapes differ from real Sarvam output.** If Q5 is no go, the extractor is tested only on hand-made Sarvam-shaped pages. The first real reading is the owner's own policy in S6. Mitigation: S6 step 4 counts show whether members were read; a miss gets a synthetic reproduction.
- **R6 Owner is not the proposer.** If the account owner is a son uploading a parent's policy, printed relations are relative to the parent. T2.2 asks "Is this you?" on the Self row and asks the relation for each member when it is not the owner. Wrong answers here mislabel members; the step shows the read name next to each button.
- **R7 Ambiguous relations** (two sons, "parents"). The resolver asks which one; it never guesses (A4 counts wrong-member answers as failures).
- **R8 Stale facts in this plan.** T0.7 re-pins S1-S3 from the S0 numbers, and every builder contract re-reads its FILES at dispatch.

### Tripwires (early-warning signs, checked at the named step)
| Risk | Tripwire | Fallback |
|---|---|---|
| R1 | R1 review returns any FIX-FIRST on erasure or sealing | S2 waits; fix round re-reviewed by Opus |
| R2 | T5.4 highlight rate < 90% on any synthetic layout | ship quote card fallback; plan OCR coordinates as next run |
| R3 | T3.3 test: rule-backed card dropped by the guard | stop S3; feed rule results through `ruleResults` before more chat work |
| R5 | T0.3 step 4: Sarvam block shape differs from T0.2 pages (table tags, split rows) | re-pin T1.1 fixtures on the frozen Sarvam pages before S1 |
| R6/R7 | T0.1 eval items: any wrong-member answer in A4 dry run | resolver must ask, never guess; block S3 until 0 |
| Budget | any Gemini 4xx on the 1-call probe, or spend > $1 after the probe | stop paid runs, report (section 6) |
| Stale facts | a builder hits a FILE or registry not in its contract | builder stops; Opus re-pins that task (T0.7) |

## Run log

| Date | Step | Result |
|---|---|---|
| 2026-11-30 | Plan and ADR 0044 written | proposed; no code, no paid call |
| 2026-11-30 | Advisor review 1 (before writing) | frontend base, holding-keyed store, binary route plumbing, quote-source tier, guard rule inputs folded in |
| 2026-11-30 | Advisor review 2 (after first draft) | step answered markers, tokenise wiring, guard wording, listed vs declared, FILES gaps, ADR task split fixed |
| 2026-11-30 | Fable build-planner standards pass | added handoff block, approach/rejected table, tripwires |
| 2026-11-30 | Advisor review 3 (after second draft) | O/E-to-task map, resolver hijack pins, days not months, owner-added member rows, v6 prompt as the single S3 source |
| 2026-11-30 | T0.5 model arm rescored offline ($0), pre-fix prompt, 2026-11-24 rows | wording correct 60/224 (27%), false_decline 130/224 (58%); schedule 21/26 (81%); unanswerable 18/23 (78%); out_of_scope 28/33 (85%). Weakest: claims 0/11, renewal 0/11, cancellation 0/5, definitions 5/25. answer_source model 105 / deterministic 201. Golden: ../CoverSaath-evaldata/v08/v08-golden-v2.json |
| 2026-11-30 | T0.3 deterministic re-baseline on main 39ce3e5 ($0 Gemini, 1 Sarvam call) | dev 419: wording correct 79/301 (26%), false_decline 97/301 (32%); schedule 24/28 (86%); unanswerable 34/42 (81%); out_of_scope 43/48 (90%). Weak: sum_insured_bonus 0/10, claims 1/15, definitions 4/29, room_rent 4/16, renewal 4/19. Pending-answer repro: wording-pending text OK (C9 fixed on main). Found: launcher needs FSS_HANDOFF_ENABLED=true + REFERENCE_DATA_ALLOWED_BASE_URLS, else HOLDING_REGISTRY_UNAVAILABLE -> false decline with "check with your insurer". |
| 2026-11-30 | T0.1 family stub baseline | relation 0/20, ped 0/20, coverage 2/10, declines 14/15 (miss: hospital-choice for wife), highlight blocked 15 |
| 2026-11-30 | T0.6 decision (owner gave independent charge) | HOLD: 20 candidate types fail or are unmeasured on the FSS accuracy gate; local V08 pack is from human-labelled facts so local gain would be inflated. Revisit after FSS extraction accuracy work. |
| 2026-11-30 | T0.4 source tier and hedge tally (Haiku, `.local/s0/t04-tally.md`) | released 236 of 419: insurer wording 211, own schedule 24, both 1; released with no source 47. Hedges: "check with your insurer" 197, "not a claim decision" 165, "please check with your insurer" 150, "could not find" 145, "not checked" 47; 87 wording false declines carry "could not find". |
| 2026-11-30 | T0.6 decision | HOLD this run (coordinator, owner's delegated charge): 20 candidate types fail or are unmeasured on the FSS accuracy gate; local V08 pack is human-labelled. |
| 2026-11-30 | T1.1 member extractor | landed on `feat/t1.1-member-extractor` (f4d6e54): A3 100% on 11 layouts; section 4 updated to the fixture as built. |
| 2026-11-30 | T0.7 re-pin (Opus) | Section 2 T0.7 result K1-K13 on today's 7 shown types; A1 split into A1a (S3, no regression, provisional) and A1b (+15, next run); old model rows do not measure the det false declines (model called on 5 of 52; K3); budget on 89% model reach with per-call ceilings, caps unchanged; A6 own-PDF only (25 of 236); E5 source is insurer wording; T1.1 Hinglish relations; registry-failure fix in T3.6; section 4 as built; Q6 (decided HOLD), Q7, Q8 added. |
| 2026-11-30 | S1 guard redesign (T1.R4, Opus) | Three fix rounds flipped the party guard. Frozen two-direction corpus `tests/fixtures/policy-members/party-guard-corpus.json`: 208 rows (105 leak, 103 drop), covering all 197 R1c/R1d probe ids plus L1-L11 and 41 new rows. Corpus pass: 06b4a84 110, 766d222 98, 279a4e3 126. New rule (`docs/build/evals/T1.R4.md`): the table's own evidence decides (insured header or title, Self row, member column = read; party title or nominee/appointee/share column = skip); the preceding party section is only a tie-break for a table with no evidence. Scratch prototype: 200/208. 8 known residuals, each with a same-shape twin of opposite want: 5 leaks (TPA or agent record then a plain table; minor nominee with DOB) and 3 drops (nominee or proposer heading directly above a parents table with no Self). Stop rule: one Opus re-review on new shapes only, exotic leftovers go to the residual list. Separate S3 risk: unconfirmed `read` rows reach chat `covered` answers before setup (T1.R4.md, last section). |

## Owner decisions (2026-11-30)
Owner answered "all yes":
- Q1: build the frontend on `origin/main`.
- Q2: insurer quotes show as a quote card with the page number; no wording-upload step.
- Q3: member extraction is code only, with no model.
- Q4: yes in principle; T0.6 on HOLD after the gate check (see Q6).
- Q5: Sarvam OCR on about 6 synthetic pages is approved.
- v6 prompt: drop "The plan option can change this."
