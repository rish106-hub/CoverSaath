# Aligned apps: insights and screen spec for RM3 (setup screens) and RM4 (chat UI), December 2026

- Status: proposed, 2026-12-01. Research synthesis and builder spec. No code, no commit, no paid call.
- Inputs: raw research `docs/research/aligned-apps-ux-2026-12.md` and roadmap `docs/exec-plans/active/roadmap-2026-12.md` (both read with `git show docs/roadmap-2026-12:<path>`); backend `src/contracts/holding-setup.js`, `src/features/holding-setup/index.js`, `src/backend/services/holding-setup-service.js`, `src/server/routes/holding-setup-routes.js`, `src/contracts/answer-card.js`; RM2.1 and RM2.2 eval files under `docs/build/evals/`; app repo `Knowvia Frontend`, read at `origin/main` 0965ffe with `git show` (the local checkout is the stale `feat/production-ui` branch, so it was not used).
- Synthetic examples only. The household is the fictional L1 family: Ravi Verma (self), Asha Verma (spouse), Kabir Verma (son), Sunita Verma (mother).
- Every consent, privacy, health or legal string in this document is a draft **FOR LEGAL REVIEW**. That label lives in this document and in code comments. It is never shown on screen (owner rule: no defensive UI copy).

## Decisions (owner, 2026-12-01)

The owner answered "rec all". These decisions override any earlier recommendation in this document.

| Id | Decision | What it changes here |
|---|---|---|
| D1 | **UIN on the setup confirm card only.** The ADR 0038 addendum (on the PR #340 branch) keeps the UIN out of chat. One regex everywhere: the backend's `^[A-Z0-9]{8,24}$` (ADR 0024 D2, `docs/adr/0024-policy-profile-and-page-count.md:16`). `profileUin` upper-cases and strips spaces, `/`, `.`, `_` and `-` (`holding-product-service.js:47`), so the card shows a joined id such as `SYNHLIP26001V012526`. The label is "Plan id from the insurer's list". There is no "check this matches your PDF" hint. | Screen 2, F4, C1, Q1 |
| D2 | **Consent.** Setup uses the existing `profile_intake` purpose: the acting adult's own grant, asked on a consent card **before** the people step. The setup GET gets a consent-needed flag (field name pinned in the RM2 step that adds it). Card wording FOR LEGAL REVIEW. | Screen 4a, F7, C13, Q2 |
| D3 | **v2 fields.** Nullable `page` on member items and on condition items, nullable `suggestedRelation` and nullable `ageBand` on the people item. RM2.4 pins the per-step item shapes and answer bodies for `declared_conditions` and `other_conditions` before RM3.2 starts. | Screens 4-6, C12, Q3, Q5-Q7 |

Answered open questions: Q4 deferred; Q8 no re-open (edit through the members and declarations routes, then re-GET setup); Q9 delete `PeopleStep` in RM3.2 (only `AddCoverView` uses it); Q10 first open uses `summary.suggestedQuestions`, follow-ups use `card.followups`; Q11 SSE event `stage` `{ id }` with the ids of roadmap RM4.1 (`declines`, `member`, `memory`, `bank`, `router`, `wording`, `model`), `elapsedMs` on the `answer` event, `stage` joins `CHAT_SSE_EVENTS`; Q12 `call_insurer` is never rendered; Q13 the profile people line comes from setup `summary.people[]`.

## How to read this document

Every DTO field is tagged with where it comes from. Builders use only fields tagged **main** without asking first.

| Tag | Meaning |
|---|---|
| **main** | On backend `origin/main` today. The file is cited. |
| **evals** | Pinned by an eval file for an RM2 step and not merged yet. RM2.1 (`uin`, `insurerSlug`) is uncommitted work on branch `feat/rm2.1-confirm-card`. RM2.2 (`jobs`, `reading`, `SETUP_JOB_STATES`, `householdMembersReason`) is pinned by `docs/build/evals/RM2.2.md`, committed in 4201ce7 (PR #348 open); its build (`SETUP_JOB_STATES`, `READING_WAIT_WORDING`, `FALLBACK_REASONS` in `holding-setup-service.js:28-33`) is uncommitted in the working tree. |
| **decided** | Field named by an owner decision (D1-D3) but not yet in a contract or eval. The RM2 step that adds it pins the exact shape. |
| **roadmap** | Named in the roadmap. No contract or eval pins the field name or shape yet. |
| **open** | Needed by a screen but not pinned anywhere. Listed in section 9. A builder stops on these; they never invent them. |

Backend line numbers are from `origin/main` (`git show origin/main:<path>`), not from the working tree, which holds uncommitted RM2.1 and RM2.2 edits. Setup wording is owned by the backend (`SETUP_WORDING` in `src/contracts/holding-setup.js`). The RM3.1 fence says "no wording in the app". Copy below either cites a contract key or is marked **proposed (contract addition)**. A proposed string must be added to the backend contract, not hard-coded in the app.

---

## 1. Facts that shape the spec

| # | Fact | Evidence |
|---|---|---|
| F1 | The app runs only on screens 1024 px wide or more. Below that, a "Open Knowvia on a laptop" gate replaces the shell. The aligned apps in the research are mostly phone apps, so their patterns need adapting to a laptop. | app `src/components/shell/ViewportGate.tsx`, `AppShell.tsx` |
| F2 | `/covers/add` is a full-screen wizard frame with no rail and no ask bar. It has a top row (brand, step list, Close), a middle, and a bottom row (secondary action on the left, main action on the right). Today it has 4 steps: "Find your policy", "Reading it", "Your people", "Your cover". | app `AppShell.tsx` (`bare`), `src/components/covers/AddCoverView.tsx`, `wizard-copy.ts:5` |
| F3 | The reading screen already shows real backend stages with a percent taken from the stage, never from a timer. It polls every 5 s, up to 36 times. | app `wizard-copy.ts:53-63` |
| F4 | The covers BFF parses every backend body through `shape()`: zod first drops any key not in the schema (so an unlisted `uin` is removed silently), then `containsUin` refuses anything UIN-shaped that is left (502 `BACKEND_BAD_RESPONSE`). So a 502 happens only when a schema allow-lists a UIN-carrying field. The chat BFF and both mock adapters use the same check. The covers contract says "Never a UIN", and `AddCoverView` says "no registry number is ever shown". | app `src/adapters/covers-contract.ts:18-20,73`; used in `src/server/backend/covers.ts:18-24` (`shape`), `chat-v1.ts:38,78`, `mock/covers.ts:107`, `mock/chat.ts:97` |
| F5 | `OfficialLogo` reads the disk (`node:fs`) and is server-only. `AddCoverView` is a client component, so it cannot import `OfficialLogo` directly. `/profile` passes logos in from its server page as props. | app `src/components/logos/server.ts`, `src/app/(app)/profile/page.tsx` |
| F6 | `PeopleStep` asks the person to type a name and pick a relation from a select of 6 values. It does not link anyone to the policy. | app `src/components/covers/PeopleStep.tsx` |
| F7 | Setup POST body: `{ step, answers, inputKind, ifMatch, consentGrantId? }`. One POST must answer every offered row (`coversExactly`). The people, conditions and check steps need a current `profile_intake` grant, which the server looks up itself (`currentGrantId`); with none, the answer is `CONSENT_REQUIRED` (403). The app never creates a `profile_intake` grant: its BFF grants only `document_processing` and `coverage_reconstruction`, although its generic `grant()` client posts any purpose to `POST /api/v1/consents`. | backend `holding-setup-routes.js:9-13`, `features/holding-setup/index.js:177-181`, `holding-setup-service.js:71,235`; app `src/server/backend/documents.ts:267-270,417,452,514,752,785,792`, `covers.ts:125` |
| F8 | On main, the `confirm_policy` step accepts only the best-ranked candidate. Any other candidate returns `SETUP_REVISION_CONFLICT`. Picking an alternative has to go through the existing confirm route. | backend `holding-setup-service.js:324-325` |
| F9 | Chat has two surfaces: `ChatView` (the `/chat` page) and `AskChatPane` inside `AskPanel`, which uses `SourceLine`. `ChatView` has fixed `PROMPTS`, a "Still working…" line after `SLOW_AFTER_MS` = 10 s, retry on failure, and a "Check with the insurer" tag on product-term facts. | app `src/components/chat/ChatView.tsx:27,75-80,283`, `src/adapters/chat-timing.ts:35`, `src/components/agent/AskPanel.tsx:13-17,68,76` |
| F10 | The backend answer card (`answer-card/v1`) has `headline`, `explanation`, `verdict`, `conditions`, `sources[]` (with `view {documentId, page}`), `actions`, `followups` (at most 3) and `choices`. The app's `cardView` zod schema keeps only `status`, `headline` and `sources[].{tier,status,page,quote}`, so every other field is dropped at the BFF. | backend `src/contracts/answer-card.js:1-20,71-72,94-96`, `chat-v1-service.js:704,714` (working-tree line numbers); app `src/adapters/chat-contract.ts` `cardView` |
| F11 | The app chat timing file says "the backend has no turn-level deadline". That is stale: the backend now ends a turn at 25 s with `CHAT_TURN_TIMEOUT`. The app watchdog is 85 s. | app `chat-timing.ts` header; backend `src/contracts/chat.js:38-44` |
| F12 | The owner PDF route exists: `GET/HEAD /api/v1/documents/{id}/pdf`. It is owner only, behind `DOCUMENT_VIEW_ENABLED`, and always returns the full file (200, never 206). | backend `v1-backend-routes.js:906-921`, ADR 0044 |

---

## 2. Pattern verification (top 10)

Each link was fetched on 2026-12-01. Verdicts: **Verified** (the fetched page says it), **Corrected** (the page says something narrower or different), **Downgraded** (the page does not support it; kept only as an unverified idea), **Dropped** (the page could not be fetched; not cited).

| # | Pattern (raw doc id) | Source fetched | Verdict | What the page actually says |
|---|---|---|---|---|
| V1 | Confirm per section, not one "confirm all" (P2) | [ITR-1 Sahaj help](https://www.incometax.gov.in/iec/foportal/help/how-to-file-itr1-form-sahaj?mobile-app=1) | **Verified, upgraded to High** | "Review your pre-filled data and edit it if necessary." "Click Confirm at the end of each section." "After completing and confirming all the sections of the form, click Proceed." |
| V2 | Pre-fill from a named source (P1) | Sahaj help (above); [AIS FAQ](https://www.incometax.gov.in/iec/foportal/ais-faq?mobile-app=1) | **Corrected** | Sahaj names the e-Filing profile as the pre-fill source ("auto-filled from your e-Filing profile"), not AIS. The AIS FAQ says AIS aims to "enable seamless prefilling of return", that information is "received from reporting entities", and that the "Taxpayer can provide feedback on information displayed in AIS". |
| V3 | Imports can be wrong, so the person checks them item by item (P3, P6) | [TurboTax missing W-2 data](https://ttlc.intuit.com/turbotax-support/en-us/help-article/amend-tax-return/check-2025-tax-return-missing-w-2-data) | **Verified (narrower quote)** | "some TurboTax customers who imported their W-2 form into TurboTax might have missing data"; "the customer is responsible for verifying the accuracy of the information that is imported"; check each W-2 against your copy, "manually add any missing information", delete duplicates. |
| V4 | Status ladder whose "action pending" state says what to do (P10) | [Digit claim status](https://www.godigit.com/health-insurance/check-health-claim-status-on-digit-app) | **Corrected** | The statuses are Under Review, Action Pending, Approved, Settled, Declined and Claim Closed. "IR Pending" is a letter, not a status. Action Pending: "submit the required documents or additional information as requested". The page also says a claim "may not appear on the Digit app", with a named fix for each cause. |
| V5 | Answer from a closed set, with a handoff and a feedback path (P18, P19) | [Erica FAQ](https://info.bankofamerica.com/en/digital-banking/erica?faq=5) | **Verified** | "select the most appropriate response from a pre-defined set of answers"; "does not use generative AI or large language models"; "Erica can connect you to a specialist by phone or chat"; "If Erica gives an incorrect response, please send app feedback". The raw doc's conflict with a July 2026 release was not re-checked. |
| V6 | Capture reliability is a drop-off lever (P14) | [Monzo CameraX story](https://developer.android.com/stories/apps/monzo-camerax) | **Corrected** | Drop-off at ID capture and selfie video fell "from 25% to around 5%" after CameraX **and** "the simplified flow design changes". The two causes are not separated. The raw doc's "warn up front" claim is not on this page. |
| V7 | Explain the permission before reading SMS; named fallback per bank (P7, P8) | [Google Pay support 14208881](https://support.google.com/pay/india/answer/14208881) | **Downgraded** | The page covers outgoing SMS, SIM and dual-SIM settings, and debit-card or Aadhaar verification. It has no text explaining SMS permission and no per-bank OTP route. |
| V8 | Upload-first with a manual path; add another document (P4, P5) | ClearTax `guide-to-uploading`, `e-filing-with-multiple-form-16`, `how-to-file-itr-using-form-16` | **Dropped** | All three returned HTTP 410. Not cited. |
| V9 | Do not retry while pending; stated wait (P11) | PhonePe pending-payment help | **Dropped** | Redirects to the help home page. Not cited. |
| V10 | Stated time range and capture rules (P12, P13); distinct error copy (P9, Paytm half) | Revolut help (two pages); Paytm blog | **Dropped** | Revolut returned 403 and Paytm returned 404. The Digit half of P9 stands under V4. |

Research also fetched and verified for the insights (cited by the roadmap; re-fetched here):

| Id | Source | What it says |
|---|---|---|
| R1 | [NN/g, Progress indicators](https://www.nngroup.com/articles/progress-indicators/) | Use a looped indicator for 2-10 s and percent-done for 10 s or more. With a looping bar, people were "willing to wait on average 3 times longer" than with no indicator. |
| R2 | [NN/g, Response time limits](https://www.nngroup.com/articles/response-times-3-important-limits/) | 0.1 s feels instant. 1.0 s keeps "the user's flow of thought" uninterrupted. 10 s is the limit "for keeping the user's attention focused on the dialogue". |
| R3 | [NN/g, The power of defaults](https://www.nngroup.com/articles/the-power-of-defaults/) | "people tend to stick to the defaults." Human judges rated the top search hit the most relevant only 36% of the time, yet 42% of users clicked it, and 34% still clicked the top slot after the top two results were swapped. (The 36% is a relevance rating, not a click rate.) |
| R4 | [Google PAIR, Explainability + Trust](https://pair.withgoogle.com/chapter/explainability-trust/) | "calibrate their trust correctly"; "explain to users where their data is coming from"; "The best explanation is likely a partial one"; numeric confidence displays are risky. |
| R5 | [Gnewuch et al., ECIS 2018](https://aisel.aisnet.org/ecis2018_rp/113/) | Chatbot delays scaled to response complexity were perceived as more human-like and socially present, and gave higher satisfaction, than near-instant replies. |
| R6 | [NN/g, Progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/) | Wizards are staged disclosure. "designs that go beyond 2 disclosure levels typically have low usability". |
| R7 | [Sahamati consent workflow](https://developer.sahamati.org.in/no-longer-relevent/buildaathon-2024/network-scenarios/consent-workflow) (page marked "no longer relevant") | A consent artefact records data type, duration and purpose. The user approves or denies it in the AA app or portal, and "can revoke consent at any time". The page names pending and granted states but no "revoked" state. **FOR LEGAL REVIEW** |
| R8 | [Acko Policy Analyser](https://acko.com/health-insurance/policy-analyser/) | Only one sentence was verified: "you can upload your document and get a clear, unbiased analysis of your policy". Two headings exist ("How to Read Your Policy Analysis?", "What Does Your Policy Score Mean?"), but their text was not read. It is weak precedent only. |

Not cited because they were not fetched in this session: the roadmap's NN/g ten heuristics, NN/g trustworthy design, the Amershi et al. guidelines, and the labor-illusion paper (HBS and INFORMS both returned 403).

---

## 3. Insights

Each insight cites a verified link from section 2 and says what it means for CoverSaath.

| # | Insight | Evidence | What it means for CoverSaath |
|---|---|---|---|
| I1 | **Trusted pre-fill is a draft the person signs off section by section.** The most trusted Indian pre-fill flow asks for a Confirm on each section, never one Confirm for the whole return. | V1 | Each setup step is one section with its own confirm, and each member is a card inside it. Never show "confirm all" on the first screen. This matches the backend, which needs every row answered (`coversExactly`, F7). |
| I2 | **Defaults are accepted even when wrong**, so the person must see the reason for each value, not only the value. | R3 | Every prefilled relation and condition shows where it came from ("From your policy schedule"). Each item shows its page when the DTO sends the nullable `page` (D3). Risk D in the roadmap (under 5% of chips edited) is the tripwire. |
| I3 | **Name the source, and keep the explanation partial.** Trust is calibrated, not maximised, by saying where data came from. A full explanation is not needed. | R4, V2 | Use three source labels only: "From your policy", "From the insurer's wording", "You told us". Never show a numeric confidence (R4 says it is risky). That fits the backend status set: `extracted_unverified`, `user_confirmed`, `reviewed_reference`. |
| I4 | **Vendors put review responsibility on the person, and give them the tools to do it.** TurboTax says imports may miss data and the customer verifies, then offers per-item check, add and delete. | V3 | Every card offers both "Not on this policy" and "Fix the name" (`SETUP_WORDING.confirm_people`), and the step offers "Add a person". Do **not** copy the "you are responsible" tone: owner rule, no defensive copy. Give the person the tools without the disclaimer. |
| I5 | **A status ladder works when each waiting state says whose move it is.** Digit's Action Pending tells the person what to do. Its other states say who is working. | V4 | The two job rows use closed states (`queued`, `running`, `done`, `failed`, `off`), each with its own line that says who is acting: "We're reading…" versus "Nothing for you to do". The wording row never blocks the person. |
| I6 | **A visible wait is a tolerable wait.** Looped indicators suit 2-10 s, percent-done suits 10 s or more, and any indicator triples willingness to wait. | R1, R2 | Chat: 300 ms first feedback, then a looped line with real stage labels, then "Still checking" and Stop after 10 s. Setup reading: keep the existing stage bar (F3), which is already percent-from-stage. |
| I7 | **A short delay scaled to the work reads as considered, not slow.** | R5, R2 | This supports the owner's paced code answers (0.8-1.2 s). It stays near the 1 s flow limit (R2) and lists only stages that ran. It remains a hypothesis for CoverSaath users until consented analytics (roadmap risk G). |
| I8 | **A closed set bounds errors; a visible exit keeps trust when the set runs out.** Erica answers from predefined responses, hands off to a person and takes feedback. | V5 | Apply the closed set to **suggestion chips only**: every chip is a bank entry that code checked is answerable. Free-text questions stay allowed and go through the full chat ladder. The "exit" is a retry chip and a nearby code answer, never "check with the insurer" (owner rule, conflict C3). |
| I9 | **Capture and upload reliability moves drop-off more than copy does.** | V6 | Before tuning RM3 copy, measure upload-to-confirm-card failures by code (RM0.5). The existing fix-it guide per code (`wizard-copy.ts` `GUIDES`) is the right shape. Keep it, and re-run it on the laptop browsers in use. |
| I10 | **Consent works as a visible, revocable object with a purpose**, not as a buried checkbox. | R7 | Setup needs a `profile_intake` grant before step 3 (F7). Show it as one card with its purpose and a "you can withdraw this" line, using the same pattern as the reading consent. **FOR LEGAL REVIEW** |
| I11 | **Two levels deep is the usability limit.** | R6 | The setup screen is level 1. "Add a person", "Fix the name", "Other condition" and the optional step are level 2. Nothing goes deeper. Profile extras live on their own page, not in a nested sheet. |

Not carried forward (sources dropped in section 2): "upload-first with a manual path that never blocks" (ClearTax), "do not retry while pending" (PhonePe), "stated time range" (Revolut) and "explain the SMS permission" (Google Pay). The CoverSaath flow already has a manual plan search (F8) and coded failures (F3), so nothing depends on these patterns.

---

## 4. Shared frame and rules for all setup screens

```
+--------------------------------------------------------------------------------------------+
| [brand]   (1) Your policy -- (2) Who is covered -- (3) Health -- (4) Done        [Close]  |  top
+--------------------------------------------------------------------------------------------+
|  [job rows band: shown on steps 2-4 while a job is not done]                               |
|                                                                                            |
|  H1 prompt (from DTO `prompt`)                                                             |  middle
|  why line (from DTO `why`)                                                                 |  (no scroll at
|  [cards / chips]                                                                           |   1024x700)
|                                                                                            |
+--------------------------------------------------------------------------------------------+
| [secondary: Back / Skip / Something else]                          [main action button]   |  bottom
+--------------------------------------------------------------------------------------------+
```

Rules:
- The frame stays the existing wizard frame (`AddCoverView` and `wizard.module.css`). The step list changes from 4 to the labels above. They are **proposed app copy** in `WIZARD_STEPS` (app `wizard-copy.ts:5`), the one wording list the app already owns. Step 1 covers upload, reading and the confirm card. Step 2 is people. Step 3 is told and not-told conditions. Step 4 is ready.
- Canvas v6 rules apply: flat palette, colour signals, no small text, no scroll on a step at 1024x700. With more than 4 people, use a 2-column card grid, not a scroll.
- Tap targets: reuse `Button size="lg"` and the existing `.choice` radio rows.
- Every answer is one POST to `POST /api/v1/holdings/{id}/setup/answers` with `ifMatch = revision`. The main button stays disabled until every offered row has an answer, because the backend rejects partial answers (F7).
- Errors map from codes: `SETUP_REVISION_CONFLICT` and `SETUP_STEP_INVALID` mean reload the step silently and keep the person's taps if the rows are unchanged. `SETUP_ANSWER_INVALID` shows "That did not save. Try again." (**proposed**). `CONSENT_REQUIRED` shows the consent card (screen 4a).
- Voice stays off (Gnani flag). `inputKind` is `tap`, or `typed` for the two typed inputs.

---

## 5. Setup screens (RM3)

Tap-count assumptions for every screen: the synthetic L1 family of 4, the top candidate is right, it is the first policy (no payment), and reading consent was not given yet. "Taps" counts in-app taps only, not the OS file picker. Times are targets, not measurements (RM0.5 and RM3.3 measure them).

### Screen 1. Upload

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) Your policy -- (2) Who is covered -- (3) Health -- (4) Done          [Close] |
+---------------------------+----------------------------------------------------------------+
|                           |  Drop your policy PDF here.                                    |
|    [WizardArt: doc]       |  PDF, up to N MB. The schedule page is enough: who is covered, |
|                           |  the sum insured and the dates.                                |
|                           |  Type of policy [Personal health v]                            |
|                           |  ...........  dashed drop area  ...........                    |
+---------------------------+----------------------------------------------------------------+
|                                                                         [ Choose PDF ]     |
+--------------------------------------------------------------------------------------------+
then: reading screen (existing): 55%  Reading the pages.  [bar]  v Sending  v Safety check  * Reading ...
```

| Item | Spec |
|---|---|
| Components | Existing: `src/components/covers/AddCoverView.tsx` (`consent`, `find`, `reading`, `guide` cases), `wizard-copy.ts` (`STAGE_COPY`, `GUIDES`, `POLL_MS`), `add-cover-flow.ts`, `WizardArt.tsx`. No new component. |
| States | **Loading**: `PageSkeleton` (existing). **Empty**: the find screen. **Consent**: the existing consent screen, "Yes, read my policy". **Working**: stage bar with percent from the stage, then "Still working on it. A long policy can take a minute or two." when waiting. **Error**: `guide` screen with a named fix per code (`GUIDES`), and `load-failed` with retry. **Done**: hand-off to screen 2 once the candidates load. |
| Copy | Existing strings in `wizard-copy.ts` and `AddCoverView.tsx`. The consent list is already marked FOR LEGAL REVIEW in code and stays as is. Change one thing: after `POLL_MAX`, replace the silent stop with "We'll keep reading. Come back in a minute." plus a [Check again] button (roadmap 3.2 row 0). **Proposed**, and this one is app copy, because it is the existing upload wizard rather than a setup contract string. |
| Taps | First time: 2 (Yes, read my policy, then Choose PDF). Returning: 1. |
| DTO fields | Existing upload and covers adapters only: `Slot.status`, `Slot.stage`, `Slot.code` (app `add-cover-flow.ts`); `Candidates.candidates[]` (app `covers-contract.ts:74-76`). No setup DTO field. |

### Screen 2. Confirm policy (the insurer card)

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) Your policy -- ...                                                    [Close] |
+--------------------------------------------------------------------------------------------+
|  Is this the right policy?                                                                 |
|  We read this from your policy document. Please check it before we go on.                  |
|                                                                                            |
|  +--------------------------------------------------------------------------------------+  |
|  | [logo or      ]   Synthetic Health Plus                                              |  |
|  | [ name tile   ]   Synthetic General Insurance Co.                                    |  |
|  |                   Plan id from the insurer's list:  SYNHLIP26001V012526              |  |
|  +--------------------------------------------------------------------------------------+  |
|                                                                                            |
+--------------------------------------------------------------------------------------------+
| [ Something else ]                                         [ Yes, this is my policy ]     |
+--------------------------------------------------------------------------------------------+
"Something else" opens the existing guesses list and plan search (level 2) in the same frame.
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/InsurerCard.tsx` (a client component). Logo: the page server component (`src/app/(app)/covers/add/page.tsx`) resolves the file with `OfficialLogo` from `@/components/logos/server` and passes it down as a prop, the same way as `/profile` (F5). Without a file, it uses the name tile (`src/components/cover/InsurerTile.tsx`, or the `OfficialLogo` fallback). The alternatives and search reuse the existing `plan` case of `AddCoverView.tsx`. New BFF: `src/server/backend/setup.ts`, `src/adapters/setup-contract.ts`, `src/adapters/setup.ts`, `src/adapters/mock/setup.ts`, `src/app/api/app/covers/holdings/[id]/setup/route.ts` (roadmap RM3.1; all new). |
| States | **Loading**: card skeleton, at most 1 s after the candidates exist. **Empty** (`items: []`): go straight to the search ("Tell us which plan this is.", existing). **Error**: load fails, show `ErrorBox` (`src/components/cover-real/parts.tsx:23`) with retry; `SETUP_REVISION_CONFLICT`, reload. **Done**: move to screen 3; the job rows band appears. **Variant**: the printed UIN differs from the candidate. Deferred (Q4): not built in RM3. |
| Copy | `SETUP_WORDING.confirm_policy.prompt`, `.why`, `.confirmLabel` (**main**). "Plan id from the insurer's list" (D1) and "Something else" are **proposed (contract addition)**. The logo is a third-party mark: only owner-approved files, each FOR LEGAL REVIEW (roadmap Q3). |
| Taps | Best case 1. If the top guess is wrong: 3 (Something else, pick, confirm). Search: 3 plus typing. |
| DTO fields | `version`, `step` = `confirm_policy`, `revision`, `prompt`, `why`, `buttons[0]` (`kind: confirm`) (**main**, `features/holding-setup/index.js:155-158`). `items[0].candidateId`, `.insurerName`, `.productName` (**main**, `holding-setup-service.js:193-199`). `items[0].uin` (joined form from `profileUin`, matches `^[A-Z0-9]{8,24}$`, D1), `items[0].insurerSlug` (**evals**, `docs/build/evals/RM2.1.md` design 2). The setup BFF schema allow-lists `uin` on this item only and validates it with the same regex; every other body keeps `containsUin`. The logo file is `public/logos/insurer-<insurerSlug>.svg` (roadmap Q3). C1 is resolved by D1. |

### Screen 3. Progress of the two jobs (a band, not a screen)

```
+--------------------------------------------------------------------------------------------+
|  (o) Reading your policy ............. Finding the people on your policy     [running]    |
|  (o) Getting your insurer's wording .. On its way. Nothing for you to do.    [running]    |
+--------------------------------------------------------------------------------------------+
row states:  queued (.)  running (o, looped)  done (v)  failed (!)  off (-)
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/JobRows.tsx`. It reuses `Signal` and `InlineStatus` from `src/components/ui`. It is shown at the top of screens 4-7 while either job is not `done`. |
| States | **Loading**: n/a (rendered from the setup GET already on screen). **Reading row**: `queued` and `running` mean screen 4 shows its waiting state; `done` hides the row once both are done; `failed` means screen 4 shows the fallback with "We couldn't read the member list"; `off` hides the row. **Wording row**: `running` shows "On its way"; `done` shows ✓ and then the row fades; `failed` or `off` shows "Insurer wording not available yet. Answers use your policy for now." **Empty**: no row. **Error**: GET fails, keep the last state and retry quietly on the next poll. Poll: re-GET setup every 5 s while any row is `queued` or `running`, using the same constants as `POLL_MS` and `POLL_MAX` (F3). After the cap, show "Still reading. Come back in a minute." |
| Copy | The waiting line on screen 4 already exists: `READING_WAIT_WORDING.queued` and `.running` ("We are reading your policy. Your family list will show up here once it is read."), FOR LEGAL REVIEW, served as the view `prompt` (working tree, RM2.2 build, `holding-setup-service.js:30-33,251`). The row labels are **proposed (contract addition)**: "Reading your policy", "Finding the people on your policy", "Getting your insurer's wording", "On its way. Nothing for you to do.", "Insurer wording not available yet. Answers use your policy for now.", "We couldn't read the member list". No time promise until RM0.5 measures the stages (roadmap 3.2). |
| Taps | 0. |
| DTO fields | `jobs.reading`, `jobs.wording`, each one of `SETUP_JOB_STATES` = `queued`, `running`, `done`, `failed`, `off` (**evals**, `RM2.2.md` design 1). `reading` (the state string while reading is not done) (**evals**, `RM2.2.md` design 2). |

### Screen 4. People (who is covered)

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) v -- (2) Who is covered -- (3) Health -- (4) Done                     [Close] |
| [job rows band]                                                                           |
|  Who is covered on this policy?                                                            |
|  We read these names from your policy schedule. Tell us who each person is to you.        |
|  +-------------------------------------------+  +-------------------------------------------+
|  | RAVI VERMA     31-45 · page 1             |  | ASHA VERMA     31-45 · page 1             |
|  | (Me v)  Change                            |  | (Spouse v)  Change                        |
|  | [ Yes, this person is covered ]           |  | [ Yes, this person is covered ]           |
|  | Not on this policy  .  Fix the name       |  | Not on this policy  .  Fix the name       |
|  +-------------------------------------------+  +-------------------------------------------+
|  "Change" opens the 9 relation chips for that card only (level 2); the age band and page   |
|  show only when the DTO sends them (nullable).                                              |
|  (2 more cards in the same grid)                                     + Add a person        |
+--------------------------------------------------------------------------------------------+
| [ Back ]                                                         [ Save who is covered ]  |
+--------------------------------------------------------------------------------------------+
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/PeopleCards.tsx` and `setup/ChipGroup.tsx` (a radio group for one choice, checkboxes for many). Each card shows one preselected relation chip and "Change" (C5): nine chips on four cards do not fit 1024x700. RM3.2 deletes `PeopleStep.tsx` (only `AddCoverView` uses it; Q9). New: `setup/ConsentCard.tsx` (screen 4a), shown **before** the people step (D2). |
| States | **Loading / waiting** (`reading` set, `members: []`): "Finding the people on your policy" with the job rows, and no fallback list (**evals** RM2.2 check 1b). **Empty** (refreshed with 0 rows, or `failed`, or `skipped`): `promptNoPeople`, with the household members as cards from `householdMembers`, plus "Add a person". **Error**: POST fails; keep the taps and show "That did not save. Try again." (**proposed**). **4a Consent needed** (the setup GET's consent-needed flag, D2; `CONSENT_REQUIRED` on a POST is the backstop): one card before the people step with the purpose, a withdraw line and [Allow] (FOR LEGAL REVIEW). [Allow] creates the acting adult's own `profile_intake` grant through a new BFF caller of `POST /api/v1/consents`, then re-GETs setup. **Done**: the cards collapse to "Ravi Verma · Me ✓", and the screen moves to 5. **Edge**: the owner is not the proposer. The printed Self row shows "Is this you?". On "No", each relation is asked relative to the account owner (roadmap risk E). |
| Copy | `SETUP_WORDING.confirm_people.prompt`, `.promptNoPeople`, `.why`, `.confirmLabel`, `.notOnPolicyLabel`, `.addPersonLabel`, `.fixNameLabel`, `.relationQuestion(name)`; `RELATION_LABELS` (**main**). "Save who is covered" and "Is this you?" are **proposed (contract addition)**. All of it, and the 4a consent card, is FOR LEGAL REVIEW. Names are personal data: shown to the owner only, never logged (backend comment `holding-setup-service.js:10`). |
| Taps | Best case, with `suggestedRelation` preselected: 4 cards × 1 + 1 save = **5**, plus 1 the first time for the consent card (4a). On main today (nothing preselected): 4 × 2 + 1 = **9**. One wrong relation adds 2 (Change, then the chip). "Not on this policy" is 1 per card. "Add a person": 1 + typing + relation 1 + add 1. |
| DTO fields | `items[].rowId`, `.displayName`, `.question`, `.actions[]` (`confirm`, `not_on_policy`), `.relationKind` = `choose_one`, `.relationButtons[]` (`value`, `label`), `.edgeOptions[]` (`fix_name`, `typedInput: member_name_fix`); top-level `edgeOptions[]` (`add_person`); `householdMembers[]` (`memberId`, `displayName`); `members[]` (`rowId`, `memberId`, `displayName`, `relationToOwner`) (**main**, `features/holding-setup/index.js:81-102`, `holding-setup-service.js:205-215`). Answer body: `answers.members[]` {`rowId`, `action`, `relationToOwner`, `nameFix?`}, `answers.added[]` {`name`, `relationToOwner`} (**main**, `index.js:183` onward). Typed limits: `TYPED_INPUTS.member_name_fix` 1-80 (**main**). v2 item additions (**decided**, D3): `ageBand` (nullable), `suggestedRelation` (nullable, one of `MEMBER_RELATIONSHIPS`), `page` (nullable; rendered only when present). Consent-needed flag on the view (**decided**, D2; name pinned by its RM2 step). |

### Screen 5. Conditions told to the insurer (setup v2 `declared_conditions`)

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) v -- (2) v -- (3) Health -- (4) Done                                  [Close] |
|  Health conditions your insurer knows about                                                |
|  Pick all that apply. This helps us check waiting periods. We do not diagnose anything.    |
|  +-------------------------------------------+  +-------------------------------------------+
|  | Sunita Verma · Mother                     |  | Ravi Verma · Me                           |
|  | Listed in your policy: Diabetes · page 2  |  | (nothing listed in your policy)           |
|  | [x Diabetes] [ Hypertension] [ Asthma]    |  | [ Diabetes] [ Hypertension] [ Asthma]     |
|  | [ Heart disease] [ Thyroid] [ Kidney ...] |  | ...           [ None ]                    |
|  | [ Other condition ]  [ None ]             |  | I'm not sure what I told the insurer      |
|  | I'm not sure what I told the insurer      |  |                                           |
|  +-------------------------------------------+  +-------------------------------------------+
+--------------------------------------------------------------------------------------------+
| [ Back ]                                                              [ Save conditions ] |
+--------------------------------------------------------------------------------------------+
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/ConditionCards.tsx`, using `ChipGroup` (many). |
| States | **Loading**: a skeleton of the cards. **Empty** (a member with nothing listed): the card asks "Did you tell the insurer about any condition for <relation>?" (roadmap 3.2 row 4), using the same chips. **Error**: as screen 4. **Done**: the cards collapse, and the screen moves to 6 (or 7 if step 6 is off). **Edge**: a printed condition the lexicon does not know shows as "Other: <as printed>". **Edge**: unticking a listed chip records the person's disagreement through the conflict path, never as a deletion (roadmap RM2.4). Show "You've told us this differs from your policy" (**proposed**, FOR LEGAL REVIEW). |
| Copy | `SETUP_WORDING.declare_conditions.prompt(name)`, `.why`, `.otherLabel`, `.listedHint(label)`; `CONDITION_LABELS`; `NO_CONDITION_LABEL` (**main**). The heading "Health conditions your insurer knows about" and "I'm not sure what I told the insurer" are **roadmap** wording, not in the contract yet. All health wording is FOR LEGAL REVIEW. |
| Taps | Best case (listed chips pre-ticked and kept, others "None"): 4 cards × 1 + 1 save = **5**. On main today, v1 `declare_conditions` has no pre-tick (listed conditions show only as hint lines), and `check_declared` adds 1 yes/no/unsure tap per non-listed condition. For L1 (Sunita's listed diabetes, nothing else) that is 4 × 1 + 1 = **5** plus 0 checks. Adding a condition adds 1 per chip. |
| DTO fields | v1 on **main**: `step` = `declare_conditions`; `items[].rowId`, `.displayName`, `.question`, `.kind` = `choose_many`, `.buttons[]` (`conditionChips()`: the 9 `CONDITIONS` plus `none`), `.listed[]` (**hint strings**, not ids), `.edgeOptions[]` (`other`, `typedInput: other_condition_label`, 2-60 chars) (`index.js:104-121`). v1 `check_declared` items: `rowId`, `memberId`, `declarationId`, `conditionId`, `question`, `kind` = `yes_no_unsure`, `buttons[]` (`index.js:123-138`). v2 `declared_conditions` and `other_conditions` item shapes and answer bodies (**decided**, D3: pinned in RM2.4 before RM3.2 starts), including a nullable `page` per condition item, rendered only when present. |

### Screen 6. Optional: conditions not told to the insurer (setup v2 `other_conditions`)

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) v -- (2) v -- (3) Health -- (4) Done                                  [Close] |
|  Anything else we should know? (optional)                                                  |
|  <why line: what this is used for, who sees it, how to delete it>                          |
|  Sunita Verma · Mother   [ Diabetes] [ Hypertension] ... [ Other condition ]               |
|  Ravi Verma · Me         [ Diabetes] [ Hypertension] ... [ Other condition ]               |
|  (one row per member; compact chip rows, no cards)                                         |
+--------------------------------------------------------------------------------------------+
| [ Save ]                                                                        [ Skip ]  |
+--------------------------------------------------------------------------------------------+
Skip is the primary (right) button.
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/OptionalConditions.tsx`, reusing `ChipGroup`. |
| States | **Off** (step not in the DTO, because legal review is pending; roadmap risk K): never rendered. **Loading**: n/a (rendered from the setup GET). **Empty**: chips unticked, Skip primary. **Error**: as screen 4. **Done**: moves to screen 7. |
| Copy | Every string is **roadmap** wording, not in the contract, and **FOR LEGAL REVIEW** (risk K). It must not read as advice to hide anything. The why line says the answer is stored only for the person's own view and for chat warnings about claim risk, is never sent to a model, and can be deleted at any time (roadmap 3.2 row 5). |
| Taps | Skip: **1**. Used: 1 per chip + 1 save. |
| DTO fields | v2 step id `other_conditions`; writes `declared_to_insurer = false`; `insurer_check_answered_at` marks answered or skipped (**roadmap** RM2.4). The item shape and skip answer body are pinned in RM2.4 (D3). |

### Screen 7. Ready (summary and suggestions)

```
+--------------------------------------------------------------------------------------------+
| [brand]  (1) v -- (2) v -- (3) v -- (4) Done                                       [Close] |
|  You are all set.                                                                          |
|  Here is what we have. You can ask about your cover now.                                   |
|  +--------------------------------------------------------------------------------------+  |
|  | Mother (Sunita Verma) - Diabetes - Listed in your policy - <PED line>          Edit  |  |
|  | Me (Ravi Verma) - no conditions declared                                       Edit  |  |
|  | Spouse (Asha Verma) - no conditions declared                                   Edit  |  |
|  | Son (Kabir Verma) - no conditions declared                                     Edit  |  |
|  +--------------------------------------------------------------------------------------+  |
|  Ask next:  ( When does cover start for the conditions we noted? )  ( ... )  ( ... )       |
+--------------------------------------------------------------------------------------------+
| [ See what we found ]                                                  [ Looks right ]    |
+--------------------------------------------------------------------------------------------+
```

| Item | Spec |
|---|---|
| Components | New: `src/components/covers/setup/ReadySummary.tsx`. "See what we found" keeps the existing link to `/covers/review?holding=`. The suggestion chips are the `SuggestionChips` component (screen 9). |
| States | **Loading**: skeleton lines. **Empty** (no confirmed member): not reachable, because the machine does not reach `ready` without people. **Partial**: the PED waiting period is not known yet, because the wording job has not landed. The line says so, and it is rebuilt when the GET is repeated (roadmap 3.2 row 6). **Error**: as screen 4. **Done**: "Looks right" goes to the policy page or `/chat?holding=`. |
| Copy | `SETUP_WORDING.ready.prompt`, `.why`, `.noConditions`, `.line(...)` (**main**); the condition lines come from `READY_WORDING` in `holding-setup-service.js:28` (**main**). "Looks right", "Edit" and "Ask next" are **proposed (contract addition)**. The PED and condition lines are health wording: FOR LEGAL REVIEW. |
| Taps | **1** (Looks right), or 1 on a suggestion chip to go straight to chat. "Edit" goes back to the step that owns the line (1 + the edit). The machine does not re-open a step (Q8): "Edit" goes through the existing members and declarations routes, then re-GETs setup. |
| DTO fields | `summary.lines[]`, `summary.suggestedQuestions[]` (**main**, `index.js:140-151`); `summary.people[]` {`rowId`, `memberId`, `displayName`, `relationToOwner`, `conditions[]` {`conditionId`, `label`, `listedInPolicy`, `declaredToInsurer`, `ped` {`state`, `verdict`, `coveredFrom`, `waitingDays`, …}, `line`}, `line`}, `summary.detailLines[]` (**main**, `holding-setup-service.js:159-200,215-218`). |

### Screen 8. Profile (from the person's name)

```
+------------------+-------------------------------------------------------------------------+
| [rail]           |  Your profile                                                           |
|  Home            |  [ Your cover ] [ You ] [ Contact ] [ Address ] [ Location ] [ Sources ]|
|  ...             |  Your cover  ---------------------------------------------------------  |
|                  |  Synthetic Health Plus · Synthetic General Insurance Co.                |
|                  |    Sum insured ........ Rs 10,00,000      From your policy              |
|                  |    Premium paid ....... Rs 24,500         From your policy              |
|                  |    Policy dates ....... 01 Apr 2026 - 31 Mar 2027                       |
|                  |    Bought through ..... Not found in your policy       [ Add it ]       |
|                  |  People covered: Me, Spouse, Son, Mother  ·  Conditions: Mother 1       |
| [R Ravi Verma]<--+  (UserChip in the rail links here)                    [ Add more details ]|
+------------------+-------------------------------------------------------------------------+
```

| Item | Spec |
|---|---|
| Components | Existing: `src/components/shell/UserChip.tsx` (in `AppSidebar`, links to `/profile`) and `src/components/profile/ProfileView.tsx` (sections: You, Contact, Address, Location, Sources, Account; `PROFILE_SECTIONS`). New: `src/components/profile/CoverProfileSection.tsx`, added as the first entry of `PROFILE_SECTIONS`. The "Add more details" page reuses the existing intake answers path (roadmap RM2.5). Agreed (C7): a "Your cover" section in `/profile`, not a sheet. |
| States | **Loading**: section skeleton. **Empty** (no policy): "Add a policy" link (the same as the chat empty state). **Partial**: a fact that is not found shows "Not found in your policy" with [Add it]. That is a state, not an error. **Error**: `ErrorBox` with retry. **Backend off** (`HOLDINGS_DISABLED`): the read-only cover memory (`/family/memory`) link. **Done**: values with their source label. |
| Copy | Source labels follow I3. "Not found in your policy", "Add it" and "Add more details" are **proposed** app copy. Conditions are health data: the section copy is FOR LEGAL REVIEW. Money is in paise from the facts, formatted with the existing `formatValue` (app `src/components/covers/format.ts`). |
| Taps | 1 to open (UserChip), 1 for the section tab if it is not first. 0 to read. |
| DTO fields | Existing `GET /api/v1/holdings/{id}/facts` → app `factsIn.facts[]` (`factKey`, `status`, readings with `tier`) (**main**, app `covers-contract.ts:101-140`). Fact keys `sum_insured`, `premium_total`, `start_date`, `end_date`, `renewal_date`, `seller_type` (`personal_value`) and `purchase_channel` (`household_declaration`) (**main**, backend `src/contracts/policy-facts.js:47-125`). The "People covered / Conditions" line comes from setup `summary.people[]` (Q13; **main**, `holding-setup-service.js:159-200`). A combined profile projection only if more than 2 calls are needed (**roadmap** RM2.5; open). |

### Setup tap and time totals (L1 family, targets)

| Path | Taps | Typed characters | Person's own time (target) |
|---|---|---|---|
| Best case, v2 with preselected relations and pre-ticked chips, step 6 skipped | 2 + 1 + 5 + 5 + 1 + 1 = **15** (+1 the first time for the 4a consent card) | 0 | under 2 min, excluding reading (roadmap 3.2) |
| v1 on main today (no preselect, no pre-tick) | 2 + 1 + 9 + 5 + 0 + 1 = **18** (step 6 does not exist) | 0 | not measured |
| One correction (wrong relation via Change, one added condition) | best case + 3 = **18** | 0 | not measured |

RM3.3 measures these on mock with Playwright. The e2e assertion stays "zero typed characters on the mandatory path".

---

## 6. Chat screens (RM4)

### Screen 9. Chat answer card

```
+------------------+-------------------------------------------------------------------------+
| [rail]           |  Ask about your cover                              Cover [Policy A v]   |
|                  |  You: Is my mother's diabetes covered now?                              |
|                  |  +-------------------------------------------------------------------+  |
|                  |  | Covered from 01 Apr 2028                       <- card.headline   |  |
|                  |  | Sunita's diabetes is listed in your policy. The pre-existing      |  |
|                  |  | disease waiting period is 2 years from the start date.            |  |
|                  |  |                                         <- answer / explanation   |  |
|                  |  | What we checked:  v Your schedule, page 2   v Mother's conditions  |  |
|                  |  | Sources: [Your policy, p.2 ▸]  [Insurer's wording, p.14 ▸]        |  |
|                  |  |   "Pre-existing diseases ... after 24 months of continuous ..."   |  |
|                  |  +-------------------------------------------------------------------+  |
|                  |  ( Room rent limit? )  ( What is not covered? )   <- follow-up chips    |
|                  |  [ Your question ............................ ] [Ask] [mic: off flag]  |
+------------------+-------------------------------------------------- PDF panel ------------+
                                                         tapping [Your policy, p.2 ▸] opens a
                                                         right panel on page 2 with the quote
                                                         highlighted (ADR 0044, RM4.2)
```

| Item | Spec |
|---|---|
| Components | Existing: `src/components/chat/ChatView.tsx` (`FactChips`, `Citations`, `Checks`; `citationLines`, `insurerQuotes`), `src/adapters/insurer-tier.ts`, `src/components/agent/SourceLine.tsx` (used by `AskPanel`). New: `src/components/chat/SourceChip.tsx`, `src/components/chat/PdfPanel.tsx` (`pdfjs-dist`, no CDN or iframe; roadmap RM4.2) and a BFF byte route, for example `src/app/api/app/documents/[id]/pdf/route.ts` (new; not on main), because the browser can never call the API directly. Panel detail (matcher, highlight) lives in chat-quality T5.1 and T5.3, which this spec did not open. `pdfjs-dist` is not in app `package.json` on main, so adding it is a dependency decision for RM4.2. The same `SourceChip` replaces the text lines in `SourceLine`, so both chat surfaces match (conflict C8). |
| States | **Streaming**: `delta` text appears and the chips are hidden until `answer`. **Answered** (`status: evidence_found`): headline, text, checks, source chips. **Unknown** (`status: unknown`): "Not found in your documents" (existing `SourceLine` wording) plus the nearest answerable chips; never "check with the insurer". **Numbers unverified** (`modelStatus: numbers_unverified`): the existing line. **Open conflict**: the existing "Review them" link; later, `card.choices` taps (backend **main**, not passed by the BFF). **Error**: `turnErrorText` plus "Try again" (existing). **PDF panel**: loading; ok; 503 `DOCUMENT_VIEW_DISABLED` (flag `DOCUMENT_VIEW_ENABLED` off), so the chip shows page and quote only and no panel; 429 `DOCUMENT_VIEW_RATE_LIMITED`, "Too many pages opened. Wait a moment." (**proposed**) with the chip kept (`src/contracts/error-codes.js:78,80`); 404 or 409 (grant changed), "This page is not available right now" (**proposed**). **Empty** (no sources): no chip row. |
| Copy | Existing labels: "Facts used", "Sources", "From your document, page N", `INSURER_UNCHECKED_LABEL`, "Not found in your documents". Change: remove "Check with the insurer" (C3; the removal is product-term wording, FOR LEGAL REVIEW). The source-chip label pattern is "Your policy, p.N" or "Insurer's wording, p.N" (**proposed**; insurer wording labelled as not checked per ADR 0039, FOR LEGAL REVIEW). |
| Taps | 0 to read. 1 to open a source (panel). 1 to close. 1 for a follow-up chip. |
| DTO fields | App `answerEvent` (**main**, app `chat-contract.ts`): `turnId`, `status`, `intent`, `answer`, `answerSource` (`model`, `deterministic`), `factsUsed[]` {`factId`, `factKey`, `label`, `status`, `sourceTier`, `valueText`, `checkWithInsurer`, `citation` {`documentKind`, `documentId`, `page`, `quote`}}, `computed.checks[]` {`id`, `status`, `detail`}, `openConflicts[]`, `citations[]`, `sources[]` {`kind`, `document_id`, `page`, `ref`, `tier`, `quote`}, `card` {`status`, `headline`, `sources[]` {`tier`, `status`, `page`, `quote`}}, `modelStatus`, `truncated`. The backend card has more fields that the BFF drops today (**main** backend, `answer-card.js`): `card.explanation`, `card.verdict`, `card.conditions[]`, `card.sources[].view` {`documentId`, `page`}, `card.sources[].label`, `card.followups[]` (string array, at most 3, `answer-card.js:94-96`), `card.choices[]`; `card.actions[]` (`kind`, `label`, optional `contactId`/`contact`, `answer-card.js:88-91`). The BFF drops every `call_insurer` action and it is never rendered (C3, Q12; FOR LEGAL REVIEW). RM4.2 must add these to the zod allow-list. |

### Screen 10. Suggestion chips

```
first open (empty conversation):
  Try asking:  ( When does cover start for the conditions we noted? )
               ( Is a hospital stay covered without paying first? )
               ( What is the room rent limit? )
after an answer:  ( follow-up 1 )  ( follow-up 2 )  ( follow-up 3 )
[ Your question ........................................ ] [Ask]     <- free text always open
```

| Item | Spec |
|---|---|
| Components | New: `src/components/chat/SuggestionChips.tsx`, used by `ChatView.tsx` (in place of the fixed `PROMPTS` at line 27), by `ReadySummary` (screen 7) and by `AskChatPane`. |
| Rules | Chips are a **closed set**: each is a bank entry chosen by code as answerable for this household (roadmap 4.3 and RM4.4). The model never writes chip text. The free-text composer is always open. Closed sets apply to chips only (I8). At most 3 chips (`SUGGESTED_QUESTIONS_COUNT`, `ANSWER_CARD_LIMITS.followups`). A chip sends its text as a normal turn with `inputKind: "text"`. |
| States | **Loading**: no chips (do not shift the layout; reserve the row height). **Empty** (no answerable entry): no chip row. **Error**: no chip row and no error line, because chips are optional. **Done**: a tapped chip starts a turn and the row hides until the answer lands. **Disabled** while a turn is in flight or consent is missing (existing behaviour). |
| Copy | First open and ready: `SUGGESTED_QUESTIONS` (**main**, fixed list of 6; the machine picks 3). Follow-ups: `card.followups[]` (**main** backend, dropped by the BFF today; who fills it is not confirmed, and the guard's fallback card sets it to `[]`, `chat-answer-guard/index.js:77`). "Try asking" is **proposed**. The roadmap rule "every chip, asked back, is answered without a false decline" is the RM4.4 test. |
| Taps | 1 per chip. |
| DTO fields | `summary.suggestedQuestions[]` (**main**). `card.followups[]` (**main** backend, needs a BFF zod addition). First open uses `summary.suggestedQuestions`; follow-ups use `card.followups` (Q10). How the backend makes each chip answerable per household is RM4.4 work. |

### Screen 11. Waiting state

```
t=0-300 ms   You: What is the room rent limit?
             Knowvia  . Checking your policy                       <- first feedback
code answer  Knowvia  v Checked your schedule, page 2              <- paced beat 0.8-1.2 s,
             (0.8-1.2 s)                                              only stages that ran
             [answer card]
model answer Knowvia  (o) Reading the insurer's wording            <- looped, 2-10 s
             >10 s:   Still checking, this one needs the full wording.   [ Stop ]
             25 s:    I couldn't finish checking this one.  ( Try again )
```

| Item | Spec |
|---|---|
| Components | Existing: `ChatView.tsx` (`TurnPhase` = `pending`, `slow`, `retrying`; `slowTimer`; `abort` ref), `chat-timing.ts` (`SLOW_AFTER_MS` 10 s, `isTurnTimeout`). New: `src/components/chat/StageLine.tsx`, and one app setting `CHAT_PACING` (on or off) in `chat-timing.ts` (roadmap RM4.3: off with no backend change). |
| States | **Pending** (0-2 s): "Checking your policy". **Stage** (stage events arrive): label per stage id, with a ✓ for finished stages. **Slow** (>10 s): "Still checking…" plus [Stop]. Stop aborts the fetch through the existing `AbortController`; whether the backend releases its budget hold on a client abort is RM1.2's concern. **Timed out** (`CHAT_TURN_TIMEOUT` at 25 s): the existing retry chip. **Error** (any other code): `turnErrorText`, with retry unless the code is in `NO_RETRY` (existing). **Stopped** (person tapped Stop): today an abort lands in the generic failure line; RM4.3 adds a quiet "Stopped." line with the retry chip (**proposed**). **Retrying**: "Trying again…" (existing). **Done**: the answer card (screen 9). **Paced**: when `answerSource = deterministic` and `elapsedMs` < 800, hold the answer for 800-1200 ms minus `elapsedMs`, listing only the stages received. With pacing off, show it at once. |
| Copy | Existing: "Looking in your cover…", "Still working…", "Trying again…", "That took too long. Try again." **Proposed**: stage labels per stage id ("Checked your schedule, page N", "Checked <relation>'s declared conditions", "Reading the insurer's wording"). They come from the backend contract, so the app holds no wording. Never show a stage that did not run (roadmap 4.4). |
| Taps | 0. Stop is 1. Retry is 1. |
| DTO fields | Today: `meta` {`threadId`, `intent`, `retrievalMode`, `factsAvailable`, `openConflicts`}, `delta`, `answer`, `error` {`code`}, `done` (**main**, app `chat-contract.ts`; backend `CHAT_SSE_EVENTS`). SSE event `stage` with body `{ id }`, ids `declines`, `member`, `memory`, `bank`, `router`, `wording`, `model` (roadmap RM4.1), added to `CHAT_SSE_EVENTS`; `elapsedMs` on the `answer` event (**decided**, Q11). |

---

## 7. Conflicts with the roadmap and the code

| # | Conflict | Evidence | Recommendation |
|---|---|---|---|
| C1 | **A UIN on the card versus "A UIN is service-only"** in the app (`covers-contract.ts:18-20,73`, `server/backend/covers.ts:18-24`). The app regex `UIN_SHAPE` differs from the backend's. | app `covers-contract.ts`, `AddCoverView.tsx` header; `docs/build/evals/RM2.1.md`; ADR 0024 D2 | **Resolved by D1.** Card only; chat never carries a UIN (ADR 0038 addendum, PR #340 branch). One regex, `^[A-Z0-9]{8,24}$`: the setup BFF allow-lists `uin` on the `confirm_policy` item only. Test with a realistic-shaped synthetic id (for example `SYNHLIP26001V012526`), not `SYNTH-UIN-0001`. Update the "Never a UIN" comments. |
| C2 | **Roadmap says the card uses `OfficialLogo`**, but it is server-only and the wizard is a client component. | app `logos/server.ts`, `AddCoverView.tsx` `"use client"` | Resolve the logo in `src/app/(app)/covers/add/page.tsx` and pass it as a prop (the `/profile` pattern). The slug is only known after the setup GET, so either pass a small map of approved slugs to elements, or add a client-safe `InsurerLogo` that renders `/logos/insurer-<slug>.svg` from a build-time list of approved files. The second is simpler; it is a builder choice inside RM3.2. |
| C3 | **"Check with the insurer"** in chat versus the owner rule that nothing says "check with the insurer". The backend also allows `call_insurer` actions. | app `ChatView.tsx:80`; backend `answer-card.js:9,90` | Remove the tag in RM4. Drop every `call_insurer` action at the BFF; it is never rendered. Keep `checkWithInsurer` for styling only. FOR LEGAL REVIEW. |
| C4 | **Research pattern P3 says "say the pre-fill is a draft"**; the owner rule says no sample, draft or disclaimer labels. | raw doc P3; owner memory "no defensive UI copy" | Do not label anything a draft. The source label (I3) and the per-card confirm (I1) do the calibrating. |
| C5 | **The research is mostly phone apps; the app is laptop-only.** Nine relation chips on four cards also do not fit 1024x700. | F1 | Use the patterns as principles only. Each people card shows one preselected relation chip plus "Change"; a 2-column card grid keeps "no scroll on a step". |
| C6 | **`PeopleStep` asks for typing; the roadmap wants taps.** | app `PeopleStep.tsx` | Replace it in the wizard with `PeopleCards` (screen 4). The only typing left is "Add a person" and "Fix the name" (`TYPED_INPUTS`). |
| C7 | **(Agreed: "Your cover" section in `/profile`.)** The roadmap says "tap the person's name in the app header: a profile sheet"**. The app has no name in its header. The name is `UserChip` in the left rail, and it already links to `/profile` (the account profile). | app `UserChip.tsx`, `AppSidebar.tsx:40`, `ProfileView.tsx` | Keep the link and add a "Your cover" section first in `/profile`. It is one tap from the name, adds no overlay, and the existing shell e2e (`e2e/t8-shell.spec.ts`) keeps its link. A sheet would turn a link into a button and add a level (I11). |
| C8 | **There are two chat surfaces.** RM4 names only `ChatView`. `AskPanel` and `AskChatPane` show answers through `SourceLine` with their own wording. | app `AskPanel.tsx:13-17,68,76` | Add `AskChatPane` and `SourceLine` to RM4.2 FILES, or state that the panel is out of scope for RM4. Recommended: share `SourceChip` and `SuggestionChips` across both. |
| C9 | **Fixed prompts include "Find a cashless hospital near me"**, which is not a bank entry. RM4.4 says chips only come from answerable bank entries. | app `ChatView.tsx:27` | Replace `PROMPTS` with `SuggestionChips`. Keep "Network hospitals" as the existing link button below the composer, not as a chip. |
| C10 | **Research pattern P18 "never generate free text for a fact"** versus the product: free-text questions stay, and the model drafts prose behind the guard. | raw doc P18; owner brief | P18 applies to chips only. Model answers keep the guard (C0-C10) and source chips. |
| C11 | **Stale timing comment in the app**: only `chat-timing.ts:10` ("The backend has no turn-level deadline") is stale. The backend ends turns at 25 s. | app `chat-timing.ts:10`; backend `src/contracts/chat.js:38-44` | Fix that comment in RM4.3. The 85 s watchdog stays as an outer bound. |
| C12 | **"page N" on each member and condition card** had no DTO field. | `features/holding-setup/index.js:115-118` | **Resolved by D3**: nullable `page` on member and condition items, rendered only when present. |
| C13 | **No app path creates the `profile_intake` grant** that the people step needs. | F7 | **Resolved by D2**: consent card before the people step, a consent-needed flag on the setup GET, and a BFF caller of `POST /api/v1/consents` for the acting adult's own grant. Add both to RM3.1 FILES. FOR LEGAL REVIEW. |
| C14 | **Component layout.** The roadmap RM3.2 names one new file, `src/components/covers/SetupSteps.tsx`; this spec splits the screens into `src/components/covers/setup/*` (InsurerCard, JobRows, PeopleCards, ChipGroup, ConditionCards, OptionalConditions, ReadySummary, ConsentCard). | roadmap RM3.2 | Keep `SetupSteps.tsx` as the step switch that renders the `setup/*` parts, and list all of them in RM3.2 FILES. |

---

## 8. Contract risks for the app builder

| # | Risk | Evidence | What the builder does |
|---|---|---|---|
| K1 | **The setup view shape changes per step.** The reading-wait view is `{ version, step, revision, legalReview, jobs, reading, prompt, items: [], members: [] }`, with no buttons. The people fallback adds `householdMembers` and `householdMembersReason` (`none_found`, `read_failed` or `not_read`). Each step has its own item shape. | working tree `holding-setup-service.js:28,251,258` (RM2.2 build); `features/holding-setup/index.js:153-170` | The app zod schema is a discriminated union keyed on `version` + `step` (plus the `reading` wait variant). An unknown combination renders a reload state, never a crash. |
| K2 | **`confirm_policy` accepts only the best candidate.** Any other candidate id returns `SETUP_REVISION_CONFLICT`. | `holding-setup-service.js:324-325` | Alternatives and search go through the existing covers confirm route (`/api/app/covers/holdings/[id]/confirm`), then re-GET setup, which has moved past `confirm_policy`. |
| K3 | **One POST answers every offered row** (`coversExactly`). | `features/holding-setup/index.js:177-181` | Keep the main button disabled until every card has an answer. |
| K4 | **The UIN guard and the setup schema must agree.** A UIN in any schema other than the setup `confirm_policy` item returns 502. | F4, D1 | One shared regex constant. Tests use a realistic-shaped synthetic UIN. |

## 9. Open questions

Answered by the owner (see Decisions): Q1 (D1), Q2 (D2), Q3, Q5, Q6, Q7 (D3), Q4 (deferred), Q8-Q13.

Still open:
1. **Consent flag name and grant scope.** The D2 flag on the setup GET and the scope of the `profile_intake` grant (the capture registry mentions `resource_type profile_field`, `src/contracts/capture-registry.js:73`). Pinned by the RM2 step that adds the flag. FOR LEGAL REVIEW.
2. **Step 6 release.** `other_conditions` ships only after legal review (roadmap risk K). Until then the DTO omits the step and screen 6 is never rendered.

## Receipt

- Patterns checked: 10. Verified 3 (V1, V3, V5), corrected 3 (V2, V4, V6), downgraded 1 (V7), dropped 3 (V8-V10). Plus 8 research sources re-fetched (R1-R8).
- Insights: 11, each citing a link fetched in this session.
- Screens: 11 specs (setup 1-8, chat 9-11), each with a wireframe, components, states, copy, taps and DTO fields tagged by provenance.
- Conflicts: 14 (C1, C3, C5, C11-C13 updated by owner decisions). Contract risks: 4. Open questions: 13, of which 11 answered or decided and 2 still open.
- Updated 2026-12-01 with owner decisions D1-D3 ("rec all").
