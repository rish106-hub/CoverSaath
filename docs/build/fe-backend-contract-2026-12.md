# Frontend-backend contract, December 2026 (setup v2, profile, PDF view, chat SSE)

- Status: proposed, 2026-12-01. Contract and gap-task split. No code. Not committed.
- Purpose: one contract that the app BFF (`Knowvia Frontend`, server side only) consumes. Once the CHANGE and NEW rows below ship, the app needs no further backend change for RM3 (setup screens), the RM3 profile section and RM4 (chat UI).
- Sources read on 2026-12-01 (every citation is `ref:path:line`):
  - `main` = `origin/main` 8b76fa3.
  - `#340` = `origin/feat/rm2.1-confirm-card` e279601 (RM2.1, not merged).
  - `#348` = `origin/feat/rm2.2-setup-jobs` 02bab6f (RM2.2, merging).
  - `app` = `Knowvia Frontend` `origin/main` 0965ffe.
  - Screen plan = `origin/docs/screen-plan-2026-12:docs/research/aligned-apps-insights-2026-12.md` (owner decisions D1-D3, risks K1-K4, open questions). Roadmap = `docs/exec-plans/active/roadmap-2026-12.md` (RM2-RM4).
- Synthetic examples only (the fictional L1 family: Ravi, Asha, Kabir and Sunita Verma). The plan id in the examples is invented.
- Every consent, privacy, health or legal string named here is a draft **FOR LEGAL REVIEW**. That label lives in this doc and in code comments. It is never shown on screen.

## Legend

| Tag | Meaning |
|---|---|
| **EXISTS** | Served today on the cited ref, with the shape given. The app may build against it now. |
| **CHANGE** | The route exists; this doc pins an additive or breaking change. The change ships in the named task. |
| **NEW** | Not served anywhere yet. The shape is pinned here, and the named task builds it. |
| (#340) / (#348) | EXISTS only once that PR merges. |

Shapes are written as zod-ready TypeScript-like types. Backend bodies use the casing shown, and the BFF renames snake_case to camelCase (app `src/server/backend/chat-v1.ts:44-48` does this for chat). `T | null` means the key is always present and may be null. `T?` means the key may be absent.

---

## 1. Context

The app reaches the backend only through its BFF. The BFF parses every body against a zod allow-list, then refuses anything that matches its UIN pattern (app `src/server/backend/covers.ts:20-25`, `src/adapters/covers-contract.ts:19-20`). Three facts make a single written contract necessary:

1. **The setup view changes shape by step and by job state** (screen plan K1). The RM2.2 wait view has no buttons (#348 `src/backend/services/holding-setup-service.js:255-258`). The v2 steps `declared_conditions` and `other_conditions` have no pinned shape yet (D3).
2. **The chat BFF ends the stream on any SSE event name it does not know** (app `src/server/backend/chat-v1.ts:71`: `if (!(name in SCHEMAS)) return bad(c)`). The same happens on any `meta` value outside its enum (app `src/adapters/chat-contract.ts:92`). So a backend event or enum value the app has not been told about breaks every turn.
3. **Owner rules** (D1-D3 and the screen plan's answered questions):
   - The UIN appears on the setup confirm item only.
   - Setup asks for consent before the people step.
   - The v2 setup items carry a nullable `page`, `suggestedRelation` and `ageBand`.
   - `call_insurer` is never shown, and chat never says "check with the insurer".
   - Chat has a `stage` event and an `elapsedMs` on the answer.
   - The profile reads people from setup.

## 2. Decision

1. **This file is the contract.** Each payload has a doc-level contract id (section 4.4). Only setup and the answer card carry their version on the wire today. This doc adds `holding-setup/v2` and `cover-profile/v1` on the wire; any further wire version field is an owner question (Q6).
2. **Setup v2** (`holding-setup/v2`) is one view type: a union keyed on `version` + `step`, plus the reading-wait variant identified by the `reading` key. Every variant carries `holdingId`, `jobs` and `consent`. Shapes are pinned in section 6.
3. **Consent is served, not invented.** The setup view carries `consent: { needed, purpose, grantRequest }`. The BFF posts `grantRequest` unchanged to `POST /api/v1/consents`, so the app holds no scope list.
4. **Profile is one read.** `GET /api/v1/households/{id}/cover-profile` (NEW) returns every holding with its headline facts, profile facts and confirmed people. The alternative is 1 + 2N calls (holdings list, then facts and setup per holding), which fails the RM2.5 "more than 2 calls" test.
5. **The chat `stage` event ships behind a backend flag** (`CHAT_STAGE_EVENTS_ENABLED`, off unless exactly `true`). The app BFF learns `stage` first, then the flag is turned on. `elapsed_ms` is an additive key, and zod drops it until the app reads it, so it needs no flag.
6. **`call_insurer` is removed at the producers** (backend), not only filtered in the BFF. A backend-only rule cannot be bypassed by a future client.
7. **The UIN on the confirm item is `string | null`, never `''`.** Today `profileUin` returns `''` for a missing raw UIN (#340 `src/backend/services/holding-product-service.js:49`), and `''` fails the D1 regex `^[A-Z0-9]{8,24}$`.
8. **Mock parity is enforced by fixtures.** Backend tests write synthetic L1 payloads from the real producers into committed fixture files. The app mocks are built from copies of those files, never from hand-written shapes (task RM0.7).

## 3. Options considered

| Option | Why rejected |
|---|---|
| A. Leave the app to read the code and each PR (status quo). | The app already allow-lists fields with no producer (`citations`, `truncated`, `factsUsed[].citation`; app `chat-contract.ts:55-65,104-108`; none of them is in the backend answer emit, main `src/backend/services/chat-v1-service.js:1287-1297`). It also rejects a live backend value (`retrieval_mode: 'digest'`, main `chat-v1-service.js:1259`). Drift is already present. |
| B. A generated OpenAPI or JSON Schema from the backend, with the app generating zod from it. | It adds a toolchain and a dependency (invariant 7: only for measured need). The backend has no schema layer to generate from: shapes are built inline in services. The cost is high for 30 routes. A committed fixture per payload (RM0.7) gives the same drift check with no new dependency. |
| C. A BFF-specific aggregate API on the backend (one route per screen). | It moves screen logic into the backend and duplicates the existing owner and consent checks. The one place where it is justified, the profile (1 + 2N calls), gets its own projection (decision 4). Everything else maps one screen action to one existing route. |

---

## 4. Global rules

### 4.1 Transport and auth

| Rule | Evidence |
|---|---|
| The browser never calls the API. There is no CORS. Any `Origin` header other than the dev origin, or `Sec-Fetch-Site: cross-site`, gets 403. | main `src/shared/http/security.js:12-14` |
| The `Host` header must be loopback or a `PUBLIC_HOSTS` entry, or the answer is 403. | main `src/shared/http/security.js:12` |
| A bearer token comes from `POST /api/v1/identity-sessions` (called by the BFF with the identity credential). Every other `/api/v1` route needs `Authorization: Bearer <token>`. | main `src/server/routes/v1-backend-routes.js:400-427,435` |
| Ownership is re-checked on every holding route. A missing holding, another household's holding and a non-owner all get the same **404 `HOLDING_NOT_FOUND`** (no existence oracle). | main `src/server/routes/holding-facts-routes.js:30-39` |
| Consent is re-checked on the server. The client never proves consent. Setup and the declarations routes look up the acting adult's own `profile_intake` grant themselves. | #348 `holding-setup-service.js:104-111,289`; main `src/server/routes/holding-records-routes.js:7` |
| Feature flags are off unless exactly `true`: `HOLDINGS_ENABLED` (503 `HOLDINGS_DISABLED`), `MEMORY_ENABLED` (503 `MEMORY_DISABLED`), `DOCUMENT_VIEW_ENABLED` (503 `DOCUMENT_VIEW_DISABLED`). | main `holding-setup-routes.js:25`, `chat-v1-routes.js:3`, `src/backend/services/document-view-service.js:15,56` |

### 4.2 Error envelopes (two of them)

| Envelope | Shape | When | Evidence |
|---|---|---|---|
| **E-coded** | `{ error: { code: string /^[A-Z][A-Z0-9_]+$/, message: string, reason?: string, priorErrorCode?: string } }` | Every error raised inside a `/api/v1` route. `reason` appears only on `DOCUMENT_VIEW_UNAVAILABLE`. | main `v1-backend-routes.js:119-155,1103-1110` |
| **E-plain** | `{ error: string }` (no code) | The host or origin guard (403), the global rate limit (429), and the shared limiter failing closed (503 when its database errors), all before routing. | main `src/server/create-server.js:407-408,462-465`; `src/shared/http/errors.js:3-11`; `security.js:12-14,47`; `src/server/http/shared-rate-limiter.js:23,25` |

BFF rule: map E-plain by HTTP status only (403 means a configuration error, 429 means retry later). Never show `message` or `error` text to the person. The app already maps by code and status (app `src/server/backend/client.ts:100-113`).

Chat errors after the stream opened arrive as one SSE `error` event `{ code }` (section 10).

### 4.3 Idempotency

| Route | Mechanism | Evidence |
|---|---|---|
| `POST /consents` | `Idempotency-Key` header. A replay of the same request returns 200 with `idempotentReplay: true`. A different request with the same key gets 409 `IDEMPOTENCY_CONFLICT`. A revoked grant gets 409 `CONSENT_REVOKED`; an expired one gets 409 `CONSENT_EXPIRED`. | main `v1-backend-routes.js:613-646` |
| `POST /holdings/{id}/confirm-product` | `Idempotency-Key` header. The answer carries `replay: true` on a repeat. | main `holding-product-routes.js:7-8,44` |
| `POST /holdings/{id}/setup/answers` | `ifMatch` = the `revision` the person saw. The same answer at `revision - 1` returns the current view and writes nothing. Any other stale value gets 409 `SETUP_REVISION_CONFLICT`. | #348 `holding-setup-service.js:408-409,421-422` |
| `POST /cases/{id}/documents` | `Idempotency-Key` header (the app sends one). | app `src/server/backend/documents.ts:282-287` |
| Chat turn | Not idempotent. A timed-out turn stores nothing, so sending the same message again is safe. | main `src/contracts/chat.js:38-40`; `chat-v1-service.js:1263` |

### 4.4 Contract ids (per payload)

| Contract id | On the wire | Status |
|---|---|---|
| `holding-setup/v2` | `version` field | CHANGE (main sends `holding-setup/v1`, main `src/contracts/holding-setup.js:10`) |
| `answer-card/v1` | `card.contract` | EXISTS (main `src/contracts/answer-card.js:3`) |
| `cover-profile/v1` | `version` field | NEW |
| `question-catalogue/v1` | `catalogueVersion` | EXISTS (main `src/contracts/question-catalogue.js:5`) |
| `chat-sse/v1` (meta, delta, answer, error, done), then `chat-sse/v2` (adds `stage`, `elapsed_ms`) | doc only | v1 EXISTS; v2 NEW |
| `holdings/v1`, `facts/v1`, `candidates/v1`, `consent/v1`, `documents/v1`, `pdf-view/v1` | doc only | EXISTS (Q6 asks whether to put them on the wire) |

### 4.5 Rules every payload follows

1. **Multi-policy.** Every payload that is about a policy carries `holdingId` (or `holding_id`). No payload assumes a household has one holding. Lists are arrays keyed by `holdingId`. Section 11 lists the gaps.
2. **UIN.** The only response with a UIN is setup `confirm_policy` `items[0].uin` (D1). It matches `^[A-Z0-9]{8,24}$` or is `null`. The setup BFF schema allow-lists it on that item only. Every other body keeps the app's `containsUin` refusal.
3. **Wording.** Setup prompts, labels and buttons come from the backend (`SETUP_WORDING`, main `holding-setup.js:59-92`). The app hard-codes no setup copy (RM3.1 fence).
4. **Statuses.** Model output is only `extracted_unverified`, `conflicting` or `unknown`. The app shows a status as given and never upgrades one.
5. **Never in any body:** a policy number, an Aadhaar or phone number, provider text, error text from a dependency, a storage key or a cache key.

---

## 5. Endpoint catalogue

`Auth`: **B** = bearer session, **I** = identity credential (BFF only), **O** = owner of the holding's household.

| # | Method and path | Auth | Status | Producer (file:line) |
|---|---|---|---|---|
| A1 | `POST /api/v1/identity-sessions` | I | EXISTS | main `v1-backend-routes.js:400-427`; `src/backend/repositories/auth-identity-repository.js:51,62` |
| A2 | `POST /api/v1/auth/refresh` (only with `?format=jwt` sessions) | refresh token | EXISTS | main `v1-backend-routes.js:429-432` |
| A3 | `POST /api/v1/sessions/current/revoke` | B | EXISTS | main `v1-backend-routes.js:521-526` |
| A4 | `GET /api/v1/households/{id}` | B | EXISTS | main `v1-backend-routes.js:588-590` |
| A5 | `GET/POST /api/v1/households/{id}/members`, `PATCH/DELETE .../members/{memberId}` (`If-Match`) | B | EXISTS | main `v1-backend-routes.js:528-537`; `src/backend/services/household-app-service.js:145` |
| C1 | `POST /api/v1/consents` | B (subject = caller) | EXISTS | main `v1-backend-routes.js:591-649` |
| C2 | `GET /api/v1/households/{id}/consents?limit=` | B | EXISTS | main `v1-backend-routes.js:503-519` |
| C3 | `POST /api/v1/consents/{grantId}/revoke` | B (subject) | EXISTS | main `v1-backend-routes.js:651-663` |
| U1 | `POST /api/v1/cases` | B | EXISTS | main `v1-backend-routes.js:676` |
| U2 | `POST /api/v1/cases/{caseId}/documents` (PDF bytes) | B | EXISTS | main `v1-backend-routes.js:882-899` |
| U3 | `GET /api/v1/documents/{id}` | B | EXISTS | main `v1-backend-routes.js:1045-1059`; `src/backend/services/document-upload-service.js:54-69` |
| U4 | `POST /api/v1/documents/{id}/ocr-jobs` | B | EXISTS | main `v1-backend-routes.js:924-946,255-268` |
| U5 | `POST /api/v1/ocr-jobs/{jobId}/refresh` | B | EXISTS | main `v1-backend-routes.js:947-963` |
| U6 | `POST /api/v1/cases/{id}/analysis-runs`, `POST /api/v1/documents/{id}/structuring-runs` | B | EXISTS | main `v1-backend-routes.js:966,1076` (the app's reading chain, app `documents.ts:305-315`) |
| U7 | `GET /api/v1/households/{id}/holdings[/{holdingId}]` | B (household) | EXISTS | main `src/server/routes/holdings-routes.js:27-39`; `src/backend/services/holdings-service.js:322-343` |
| S1 | `GET /api/v1/holdings/{id}/product-candidates` | O | EXISTS | main `holding-product-routes.js:6,43` |
| S2 | `GET /api/v1/holdings/{id}/product-search?q=` | O | EXISTS | main `holding-product-routes.js:9-10,42` |
| S3 | `POST /api/v1/holdings/{id}/confirm-product` | O | EXISTS | main `holding-product-routes.js:7-8,44`; main `src/backend/services/holding-product-service.js` `confirmProduct` (#340 `:244-300`, same code) |
| S4 | `GET /api/v1/holdings/{id}/setup` | O | **CHANGE** (v2) | main `holding-setup-routes.js:30`; #348 `holding-setup-service.js:250-274,388-391` |
| S5 | `POST /api/v1/holdings/{id}/setup/answers` | O | **CHANGE** (v2) | main `holding-setup-routes.js:31-32`; #348 `holding-setup-service.js:397-445` |
| P1 | `GET /api/v1/holdings/{id}/facts` | O | EXISTS | main `holding-facts-routes.js:63`; `holdings-service.js:287-314` |
| P2 | `GET /api/v1/households/{id}/cover-profile` | O | **NEW** | none (RM2.5) |
| P3 | `GET /api/v1/holdings/{id}/intake-questions?phase=` | O | EXISTS | main `src/server/routes/holding-intake-routes.js:24-27` |
| P4 | `POST /api/v1/holdings/{id}/intake-answers` | O | **CHANGE** (`consentGrantId` optional) | main `src/backend/services/intake-questions-service.js:88-110` |
| P5 | `GET/POST /api/v1/households/{id}/declarations`, `PUT/DELETE .../declarations/{did}` | B | EXISTS | main `holding-records-routes.js:10-13` |
| P6 | `GET .../conflicts`, `POST .../conflicts/{cid}/resolve`, `POST .../facts/{factId}/confirm` | O | EXISTS | main `holding-facts-routes.js:11-16,51-70` |
| P7 | `GET /api/v1/households/{id}/cover-memory[?format=json]` | O | EXISTS | main `src/server/routes/household-memory-routes.js:6-10` |
| D1 | `GET/HEAD /api/v1/documents/{id}/pdf` | O | EXISTS | main `v1-backend-routes.js:906-921`; `document-view-service.js:33,56,69` |
| H1 | `POST /api/v1/chat/threads` | B (household) | EXISTS | main `src/server/routes/chat-v1-routes.js:21`; `chat-v1-service.js:738-745` |
| H2 | `POST /api/v1/chat/threads/{id}/turns` (SSE) | B (thread) | **CHANGE** | main `chat-v1-routes.js:22-32`; `chat-v1-service.js:751-1312`; `create-server.js:443-457` |
| H3 | `GET /api/v1/holdings/{id}/hospitals?pincode=` | O | EXISTS | main `src/server/routes/holding-hospitals-routes.js:1-14` |
| H4 | `PUT /api/v1/chat/turns/{turnId}/feedback` | O (owner of the turn's household) | **NEW** (S5b) | `src/server/routes/chat-v1-routes.js`; `chat-v1-service.js` `setFeedback`; `chat-repository.js` `setFeedback` |
| H5 | `POST /api/v1/chat/nps` | B (owner adult) | **NEW** (S5c) | `src/server/routes/chat-v1-routes.js`; `chat-v1-service.js` `answerNps`; `chat-repository.js` `closeNps` |
| X1 | `GET /api/v1/households/{id}/policy-slots` (402 `PAYMENT_REQUIRED` on a second schedule upload, U2) | B | EXISTS | main `src/server/routes/policy-slot-routes.js:1-7`; `v1-backend-routes.js:892-894` |

Counts: **27 EXISTS** (all on main; #340 adds `uin` and `insurerSlug` to the S4 item, #348 adds `jobs` and the wait view), **4 CHANGE** (S4, S5, P4, H2) and **1 NEW route** (P2). Inside the CHANGE routes there are **14 NEW fields or events** (sections 6, 8 and 10).

---

## 6. Setup v2 (S4, S5)

### 6.1 Shared types

```ts
type JobState = 'queued' | 'running' | 'done' | 'failed' | 'off';            // #348 src/contracts/holding-setup.js:16 (SETUP_JOB_STATES)
type Relation = 'self'|'spouse'|'son'|'daughter'|'mother'|'father'|'sibling'|'in_law'|'other';  // main src/contracts/member-relationships.js:5
type Condition = 'diabetes'|'hypertension'|'asthma'|'heart_disease'|'thyroid'|'kidney'|'cancer_history'|'mental_health'|'other';
                                                                               // main holding-setup.js:43 (CONDITIONS, read from capture-registry)
type AgeBand = '0-5'|'6-12'|'13-17'|'18-30'|'31-45'|'46-60'|'61+';            // main src/contracts/capture-registry.js:26
type Button = { value: string; label: string };
type Page = number | null;                                                    // 1-based; null when not read

type Consent = {                                                              // NEW (D2), every variant
  needed: boolean;                 // true when the acting adult has no active profile_intake grant
  purpose: 'profile_intake';
  grantRequest: {                  // posted unchanged by the BFF to POST /api/v1/consents (C1), with householdId + subjectAdultId + Idempotency-Key
    purpose: 'profile_intake'; noticeVersion: string; evidenceMethod: 'typed';
    scopes: Array<{ resourceType: string; action: string; dataCategory: string; recipient: string | null }>;   // values: owner Q1, FOR LEGAL REVIEW
  } | null;                        // null when needed = false
};
type ViewBase = {
  version: 'holding-setup/v2';                                                // CHANGE (main: holding-setup/v1)
  holdingId: string;                                                          // NEW (multi-policy)
  revision: number;                                                           // EXISTS, main holding-setup-routes.js:7; #348 holding-setup-service.js:388-391
  legalReview: 'pending';                                                     // EXISTS, main src/features/holding-setup/index.js:155
  jobs: { reading: JobState; wording: JobState };                             // EXISTS (#348) holding-setup-service.js:239-248
  consent: Consent;                                                           // NEW
  members: Array<{ rowId: string; memberId: string; displayName: string; relationToOwner: Relation }>;  // EXISTS (#348) :266-268
};
```

### 6.2 View variants (`GET` 200 and `POST` 200 return the same union)

| Variant | Key | Fields beyond `ViewBase` | Status |
|---|---|---|---|
| **W wait** | `reading` present (`'queued'` or `'running'`), `step: 'confirm_people'` | `reading: 'queued'\|'running'`, `prompt: string` (`READING_WAIT_WORDING`, FOR LEGAL REVIEW), `items: []`, `members: []`. No `why`, `buttons` or `edgeOptions`. | EXISTS (#348) `holding-setup-service.js:30-33,255-258`; `holdingId` and `consent` NEW |
| **P1 confirm_policy** | `step: 'confirm_policy'` | `prompt`, `why`, `items: [] \| [PolicyItem]`, `buttons: [{ kind:'confirm', value:'confirm', label }]`, `edgeOptions: [{ value:'something_else', label }]` | items EXISTS (#340); `edgeOptions` NEW |
| **P2 confirm_people** | `step: 'confirm_people'`, no `reading` | `prompt`, `why`, `items: PersonItem[]`, `edgeOptions: [{ value:'add_person', label, typedInput:'member_name_fix', relationButtons: Button[] }]`, `householdMembers?: [{ memberId, displayName }]`, `householdMembersReason?: 'none_found'\|'read_failed'\|'not_read'` | EXISTS main `features/holding-setup/index.js:81-102`, (#348) `:262-265`; item additions NEW |
| **P3 declared_conditions** | `step: 'declared_conditions'` | `prompt: string`, `why: string`, `items: DeclaredItem[]` | NEW (RM2.4; replaces v1 `declare_conditions` and `check_declared`) |
| **P4 other_conditions** | `step: 'other_conditions'` (only when `SETUP_OTHER_CONDITIONS_ENABLED` is exactly `true`; otherwise the step never appears) | `prompt`, `why`, `items: OtherItem[]`, `buttons: [{ kind:'confirm', value:'save', label }, { kind:'confirm', value:'skip', label }]` | NEW (RM2.4; legal review, roadmap risk K) |
| **P5 ready** | `step: 'ready'` | `prompt`, `why`, `summary: Summary` | EXISTS main `index.js:140-151`, (#348) `holding-setup-service.js:192-222,269-272`; `suggestedQuestions` producer CHANGE (RM4.4) |

zod: `z.union([waitView, z.discriminatedUnion('step', [policyView, peopleView, declaredView, otherView, readyView])])`, with `waitView` tried first (`reading` required). If `version` is not `holding-setup/v2`, or the variant is unknown, the app shows a reload state (K1).

### 6.3 Item shapes

```ts
// P1. EXISTS (#340) holding-setup-service.js:200; holding-product-service.js:180-193
type PolicyItem = {
  candidateId: string; insurerName: string; productName: string;
  uin: string | null;           // CHANGE: '' -> null (#340 holding-product-service.js:49,188). Matches ^[A-Z0-9]{8,24}$ when not null.
  insurerSlug: string | null;   // #340 src/contracts/insurer-slugs.js (kebab, at most 60 characters)
};
// P2. Base EXISTS main features/holding-setup/index.js:88-99
type PersonItem = {
  rowId: string; displayName: string; question: string;
  actions: [{ kind:'confirm', value:'confirm', label }, { kind:'confirm', value:'not_on_policy', label }];
  relationKind: 'choose_one'; relationButtons: Button[];                      // 9, from MEMBER_RELATIONSHIPS
  edgeOptions: [{ value:'fix_name', label, typedInput:'member_name_fix' }];
  page: Page;                       // NEW (D3). Producer: holding_members.page, main src/backend/repositories/holding-member-repository.js:65
  suggestedRelation: Relation | null; // NEW (D3). Producer: holding_members.relation_printed (same vocabulary, main member-relationships.js:1-5).
                                    // It is printed relative to the proposer, so it is a preselect only (roadmap risk E).
  ageBand: AgeBand | null;          // NEW (D3, RM2.3). Producer: holding_members.age_band_enc (migration 080). null until RM2.3 ships.
  selfQuestion: string | null;      // NEW. "Is this you?" when suggestedRelation = 'self', else null. Wording in SETUP_WORDING, FOR LEGAL REVIEW.
};
// P3. NEW (RM2.4)
type DeclaredItem = {
  rowId: string; memberId: string; displayName: string; relationToOwner: Relation;
  question: string;                 // SETUP_WORDING.declared_conditions.prompt(name); a member with nothing listed gets the "Did you tell the insurer..." form
  kind: 'choose_many';
  listed: Array<{ conditionId: Condition; label: string; page: Page }>;  // From holding_members.listed_conditions (ids + raw) and the row's page.
                                    // A listed 'other' takes its printed text as the label when exactly one raw item exists (same rule as #348 :150).
  buttons: Button[];                // conditionChips(): the 9 CONDITIONS plus { value:'none' } (main holding-setup.js:111-114)
  edgeOptions: [{ value:'other', label, typedInput:'other_condition_label' }, { value:'not_sure', label }];  // not_sure label FOR LEGAL REVIEW
};
// P4. NEW (RM2.4)
type OtherItem = {
  rowId: string; memberId: string; displayName: string; relationToOwner: Relation;
  kind: 'choose_many';
  buttons: Button[];                // the 9 CONDITIONS, without 'none'
  edgeOptions: [{ value:'other', label, typedInput:'other_condition_label' }];
};
// P5. people[] EXISTS (#348) holding-setup-service.js:196-219
type Summary = {
  lines: string[];                  // main index.js:146
  suggestedQuestions: string[];     // at most 3 (main holding-setup.js:95-103). Producer CHANGE in RM4.4: bank entries answerable for this household.
  people: Array<{
    rowId: string; memberId: string; displayName: string; relationToOwner: Relation; line: string;
    conditions: Array<{
      conditionId: Condition; label: string; listedInPolicy: boolean; declaredToInsurer: boolean | null; line: string;
      ped: { ruleResultId: string; state: string; verdict: string; coveredFrom: string | null; waitingDays: number | null; inputs: unknown };
    }>;
  }>;
  detailLines: string[];            // (#348) :271
};
```

BFF rule: drop `ped.inputs` (it is rule-internal and no screen uses it). Keep `ruleResultId` only if the app shows "why".

### 6.4 Answer body (S5)

`POST` body: `{ step, answers, inputKind: 'tap'|'typed'|'voice', ifMatch: number, consentGrantId?: string }`. No other key is accepted (#348 `holding-setup-service.js:58,398`). `voice` is a label only; voice stays off (Gnani flag). `inputKind` must be `typed` exactly when a typed input is used (main `features/holding-setup/index.js:297-298`).

| Step | `answers` | Rules | Status |
|---|---|---|---|
| `confirm_policy` | `{ choice: 'confirm', candidateId: string }` | `candidateId` must be the shown best candidate, else 409 `SETUP_REVISION_CONFLICT`. Alternatives go through S3, then a re-GET (K2). | EXISTS main `index.js:268-275`; #348 `holding-setup-service.js:374-384` |
| `confirm_people` | `{ members: [{ rowId, action:'confirm'\|'not_on_policy', relationToOwner?: Relation, nameFix?: string(1-80) }], added?: [{ name: string(1-80), relationToOwner: Relation }] (≤10) }` | Every offered `rowId` must be answered exactly once (`coversExactly`). At most one `self`. At least one person confirmed. Needs a `profile_intake` grant. | EXISTS main `index.js:183-225`; #348 `:284-331` |
| `declared_conditions` | `{ members: [{ rowId, keptListed: Condition[], added: (Condition\|'none')[], otherLabel?: string(2-60), notSure?: boolean }] }` | `coversExactly` on `rowId`. `keptListed` must be a subset of the item's `listed[].conditionId`. `added` has at least 1 entry; `'none'` must be alone; no id may be in both `added` and `listed`. `otherLabel` is present exactly when `'other'` is in `added`. `notSure: true` with `added: ['none']` gets 400. **Writes:** a listed id that is kept stays a machine reading (`listed: true`, `declaredToInsurer: null`). A listed id that is dropped is recorded as the person's disagreement through the conflict path, never as a deletion. Each `added` id becomes a declaration with `declared_to_insurer` = `null` when `notSure`, else `true`. The member's `conditions_answered_at` is set. | NEW (RM2.4, roadmap row; main `holding-setup-service.js:113` rule kept) |
| `other_conditions` | `{ choice: 'skip' }` or `{ choice: 'save', members: [{ rowId, conditions: Condition[], otherLabel?: string(2-60) }] }` | On `save`, `coversExactly` applies and `conditions` may be empty. Writes `declared_to_insurer = false`. Sets `insurer_check_answered_at` on both `save` and `skip`. Nothing from this step reaches a model. | NEW (RM2.4) |
| `ready` | none | A POST at `ready` gets 409 `SETUP_STEP_INVALID`. | EXISTS main `index.js:287` |

`ifMatch` must be an integer, else 400. A POST to `confirm_people` while reading is not done gets 409 `SETUP_STEP_INVALID` and writes nothing (#348 `holding-setup-service.js:428-431`).

### 6.5 Errors (S4, S5)

| Code | HTTP | When | App action | Source |
|---|---|---|---|---|
| `HOLDINGS_DISABLED` | 503 | flag off | read-only fallback | main `holding-setup-routes.js:25` |
| `HOLDING_NOT_FOUND` | 404 | missing, foreign or non-owner | leave the wizard | main `holding-facts-routes.js:27-38` |
| `SETUP_STEP_INVALID` | 409 | not the current step; reading not done; no candidate yet | silent re-GET | main `holding-setup.js:29-33`; #348 `:72,378,430` |
| `SETUP_REVISION_CONFLICT` | 409 | stale `ifMatch`; shown candidate no longer best | silent re-GET, keep taps if rows are unchanged | #348 `:74,379,409,422` |
| `SETUP_ANSWER_INVALID` | 400 | shape or rule broken | "That did not save. Try again." (proposed app copy) | #348 `:73,398-399` |
| `CONSENT_REQUIRED` | 403 | no active `profile_intake` grant at write time | show the consent card | main `src/backend/repositories/holdings-common.js:25` |
| `HOLDING_REGISTRY_UNAVAILABLE` | 503 | confirm step; registry cold | retry later | `holding-product-service.js` (on main; lines from #340 `:167,264`) |
| `HOLDING_DOCUMENT_NOT_READABLE` | 409 | confirm step; OCR text missing | wait | same file (#340 `:163`) |
| `HOLDING_PRODUCT_NOT_FOUND` / `HOLDING_PRODUCT_UNSUPPORTED` / `REFERENCE_DATA_NOT_CONFIGURED` | 404 / 422 / 503 | confirm step | the "Something else" path | same file (#340 `:255,267,285`) |

On a failed candidate read, the GET returns `items: []` for `confirm_policy`, not an error (#348 `:233-235`). The app shows the plan search.

---

## 7. Auth, session, upload, reading and covers (A1-A5, U1-U7, S1-S3, C1-C3)

These are EXISTS and the app already consumes them (app `src/server/backend/client.ts:100-123`, `documents.ts:240-316`, `covers.ts:27-121`).

### 7.1 Auth and session (A1-A3)

```ts
// A1 POST /api/v1/identity-sessions[?format=jwt]. Header: the identity credential (BFF only; the bootstrap token is refused).
// main v1-backend-routes.js:400-427
type IdentityIn = { issuer: string /* allow-listed */; subject: string /* 1-255 */; displayName: string /* 1-80 */; contactEmail?: string | null /* ≤320 */ };
// 201 (new) or 200 (returning). Opaque form (no format; what the app uses, app client.ts:108-113):
type SignedIn = { returning: boolean; household: { id: string }; adultId: string; memberId: string;
  session: { token: string; sessionId: string; adultUserId: string; expiresAt: string } };   // auth-identity-repository.js:51,62; auth-repository.js:19-41
// ?format=jwt form: { accessToken, refreshToken, expiresIn, household: { id }, memberId, returning }   (v1-backend-routes.js:421-426)
// A2 POST /api/v1/auth/refresh body { refreshToken } (jwt sessions only; rotates; reuse revokes the session). Any failure: 401 AUTH_REFRESH_INVALID.
// A3 POST /api/v1/sessions/current/revoke -> { status: 'revoked' }   (v1-backend-routes.js:521-526)
```

| Code | HTTP | Meaning | App action |
|---|---|---|---|
| `INVALID_REQUEST` | 400 | bad issuer, subject or name | config bug |
| `AUTHENTICATION_REQUIRED` | 401 | **any bearer route: token missing, expired or revoked** (main `src/backend/services/auth-token-service.js:46`, `tenant-access-service.js:56`) | sign in again |
| `AUTH_RATE_LIMITED` | 429 | session cap or rate limit | retry later |
| `AUTH_NOT_CONFIGURED` | 503 | identity not configured | config bug |

The token is kept in the sealed session cookie on the BFF and never reaches the browser.

### 7.2 Upload, reading and covers

Pinned shapes:

```ts
// U3 GET /documents/{id}. main document-upload-service.js:54-69
type Document = { id; caseId; documentKind; mimeType; byteSize: number;
  status: 'received_pending_checks'|'accepted'|'rejected'|'deletion_pending'|'deleted'; statusLabel: string;
  lifecycleState: string; malwareStatus: string; uploadedAt: string; logicalDocumentId: string; sourceVersion: string };
// U4/U5 { job: OcrJob }. main v1-backend-routes.js:255-268
type OcrJob = { id; documentId; provider; status: string; errorCode: string|null; requestedAt; startedAt; completedAt; pageCount: number|null; outputContractVersion };
// U7. main holdings-routes.js:5-17; policy-holding-repository.js:34-38; holdings-service.js:338-341
type Holding = { id; householdId; policyId; documentId; policyProfileId; kind; status: 'uploaded'|'insurer_pending'|'product_reported'|'parsed'|'conflicts'|'ready';
  createdAt; updatedAt;
  summary: { insurerName: string|null; productName: string|null; sumInsured: Headline|null; policyPeriod: Headline|null; premium: Headline|null;
             wordingState: 'fss'|'manual'|'missing'; wordingReason: string|null } };
type HoldingsList = { holdings: Holding[]; creation_issues: Array<{ document_id; state: 'retrying'|'failed'; code: 'HOLDING_CREATE_FAILED'|null }> };
type Headline = { factKey: 'sum_insured'|'policy_period'|'premium_total'; value: unknown | null; status: FactStatus };   // holdings-service.js:330-336
type FactStatus = 'extracted_unverified'|'conflicting'|'unknown'|'reviewed_reference'|'user_confirmed';
// S1 / S2. No UIN (route rule main holding-product-routes.js:11). The setup item (6.3 P1) is the only UIN carrier.
type Candidates = { holdingId; profileVersion: number; candidates: Array<{ candidateId; insurerName; productName; rank: number }> };
// S3 body { candidateId, expectedVersion } + Idempotency-Key -> #340 holding-product-service.js:300
type Confirmed = { holdingId; status: 'product_reported'; profileVersion: number; replay: boolean };
```

U2 errors (all E-coded; main `src/contracts/error-codes.js:143-177`, `v1-backend-routes.js:882-899`):

| HTTP | Codes | App action |
|---|---|---|
| 400 | `INVALID_FILENAME`, `INVALID_REQUEST`, `UNSUPPORTED_DOCUMENT_KIND`, `EMPTY_FILE`, `MIME_MISMATCH`, `EXTENSION_MISMATCH`, `INVALID_BYTES` | fix-it guide per code |
| 402 | `PAYMENT_REQUIRED` (+ `pricePaise`; a second schedule, main `policy-slot-service.js:129`) | slot payment flow |
| 403 | `ACTIVE_CONSENT_REQUIRED` | reading consent screen |
| 409 | `DUPLICATE_DOCUMENT`, `DOCUMENT_VERSION_EXISTS` | open the existing one |
| 413 | `FILE_TOO_LARGE`, `REQUEST_TOO_LARGE` | fix-it guide |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | fix-it guide |
| 422 | `PDF_STRUCTURE_INVALID`, `PDF_PASSWORD_REQUIRED`, `PDF_ACTIVE_CONTENT`, `NOT_INSURANCE_DOCUMENT`, `PDF_PAGE_LIMIT`, `PDF_RESOURCE_LIMIT`, `PDF_UNSUPPORTED_ENCODING`, `PDF_INSPECTION_FAILED` | fix-it guide per code (app `wizard-copy.ts` `GUIDES`) |
| 429 | `UPLOAD_CAPACITY_REACHED`, `PDF_INSPECTION_BUSY` | retry later |
| 503 | `DOCUMENT_STORAGE_NOT_CONFIGURED`, `DOCUMENT_SCANNER_NOT_CONFIGURED`, `PDF_INSPECTION_UNAVAILABLE` | retry later |

The `holdings` repository DTO also carries `householdId`, `policyId`, `policyProfileId`, `createdAt` and `updatedAt`, which the app zod drops (app `covers-contract.ts:54`). Reading status is composed by the BFF from U3 + U4/U5 + U7 `status` (app `add-cover-flow.ts`). No backend change is needed for screen 1.

**Alternatives (K2):** "Something else" uses S1 (guesses) or S2 (search), then S3 with the picked `candidateId` and the S1 `profileVersion`, then a re-GET of S4. S4 has then moved past `confirm_policy`.

**Consent (C1) for setup (D2):** body `{ householdId, subjectAdultId: <caller>, ...consent.grantRequest }` plus an `Idempotency-Key` header. Response 201 (or 200 on replay): a grant row whose `id` the BFF does not need to send to S5 (the server looks it up, #348 `:104-111`). Errors: 403 `CONSENT_SUBJECT_REQUIRED` (main `v1-backend-routes.js:595-600`), 409 `IDEMPOTENCY_CONFLICT` / `CONSENT_REVOKED` / `CONSENT_EXPIRED`. An empty `scopes` array fails with an **uncoded** error (main `src/backend/repositories/consent-repository.js:65`), which surfaces as `BACKEND_REQUEST_FAILED`. Hence `grantRequest.scopes` is served by the backend, and RM0.6 codes the error. Withdraw = C3 `{ reason: 'withdrawn_by_person' }` (app `documents.ts:279-281`).

---

## 8. Profile (P1-P7), RM3 "Your cover" section

### 8.0 P1 `GET /api/v1/holdings/{id}/facts` (EXISTS)

```ts
// main holdings-service.js:287-314
type Facts = { holdingId: string; status: Holding['status']; unknownKeys: string[];
  facts: Array<{ factKey: string; factClass: string; valueType: string; unit: string | null; group: string; status: FactStatus; value: unknown | null;
    sourceTier: 'own_pdf'|'ida_wording'|'user_declaration' | null; sourceIds: string[]; alternatives: unknown[]; checkWithInsurer: boolean;
    openConflictId: string | null; sources: unknown[] /* per-tier source views; the app keeps the fields in app covers-contract.ts:105-122 */ }> };
```

`checkWithInsurer` is a styling flag only. The app never renders it as the words "check with the insurer" (C3).

### 8.1 P2 `GET /api/v1/households/{id}/cover-profile` (NEW)

Owner only. A non-owner, a foreign household and a missing household all get 404 `HOLDING_NOT_FOUND` (same rule as P7). Flag: `HOLDINGS_ENABLED` (503 `HOLDINGS_DISABLED`). No model call. Read only: no store, so no erasure path is needed. Values are opened only for the owner.

```ts
type CoverProfile = {
  version: 'cover-profile/v1';
  householdId: string;
  holdings: Array<{                                   // every holding; [] when none
    holdingId: string;
    status: Holding['status'];
    insurerName: string | null; productName: string | null;    // same source as U7 summary (holdings-service.js:341)
    insurerSlug: string | null;                                // insurerSlugFor(confirmed insurer name), #340 insurer-slugs.js
    setupStep: 'confirm_policy'|'confirm_people'|'declared_conditions'|'other_conditions'|'ready';   // nextStep(), main index.js:50-56
    facts: Array<{                                             // only these keys, in this order; a missing key is { status:'unknown', value:null }
      factKey: 'sum_insured'|'premium_total'|'start_date'|'end_date'|'renewal_date'|'seller_type'|'purchase_channel';
      status: 'extracted_unverified'|'conflicting'|'unknown'|'reviewed_reference'|'user_confirmed';
      value: unknown | null;                                   // the fact registry typed value (money in paise), as P1
      sourceTier: 'own_pdf'|'ida_wording'|'user_declaration' | null;
      page: Page;
      addable: boolean;                                        // true when an intake question exists for the key (purchase_channel)
    }>;
    people: Summary['people'];                                 // confirmed rows of THIS holding, available at any step (not only ready), ped included
  }>;
};
```

Fact keys come from main `src/contracts/policy-facts.js:47-125`. `people` reuses `readySummary` (#348 `holding-setup-service.js:192-222`); RM2.5 exports it from the setup service so that it is not copied.

### 8.2 P4 `POST /holdings/{id}/intake-answers` (CHANGE)

Body: `{ questionId, memberId?, optionIds: string[], catalogueVersion: 'question-catalogue/v1', consentGrantId?: string }` → `{ questionId, memberId, status, stored: boolean, followupsActivated }` (main `intake-questions-service.js:88-110`). CHANGE: `consentGrantId` becomes optional. When it is absent, the server resolves the acting adult's own active `profile_intake` grant, as setup does (#348 `:104-111`). With none, the answer is 403 `CONSENT_REQUIRED`. Today a missing id gets 400 (`:92`), so the app would have to list grants first.

### 8.3 Edits after setup (Q8: no re-open)

People are edited through A5 `PATCH .../members/{id}` (`If-Match`). Conditions are edited through P5 declarations (`PUT` with `ifMatch`, 409 `REVISION_CONFLICT`). Then the app re-GETs P2 or S4. These are EXISTS.

---

## 9. PDF view (D1)

`GET` or `HEAD /api/v1/documents/{id}/pdf`. Owner only. Response 200 `application/pdf`, always the full file (never 206). Headers are fixed (`Content-Disposition: inline; filename="policy.pdf"`, no ETag) (main `create-server.js:428-439`). The browser cannot call this route, so the app needs its own BFF byte route (app NEW, RM4.2).

| Code | HTTP | App state | Source |
|---|---|---|---|
| `DOCUMENT_NOT_FOUND` | 404 | "This page is not available right now" | main `v1-backend-routes.js:912-915` |
| `FIELD_ACCESS_REQUIRED` | 403 | same as 404 | main `v1-backend-routes.js:917` → `src/server/policies/read-response-policy.js:21-31` → `consent-repository.js:207-220` |
| `DOCUMENT_VIEW_DISABLED` | 503 | chip shows page and quote only, no panel | main `document-view-service.js:56`; `error-codes.js:78` |
| `DOCUMENT_VIEW_UNAVAILABLE` + `reason: 'reading_permission_expired'\|'reading_permission_withdrawn'\|'not_read'` | 409 | "not available"; withdrawn → link to consent | main `document-view-service.js:69`; `v1-backend-routes.js:151-153` |
| `DOCUMENT_VIEW_RATE_LIMITED` | 429 | "Too many pages opened. Wait a moment." (proposed), keep the chip | main `document-view-service.js:33`; `error-codes.js:80` |
| `DOCUMENT_STORAGE_UNAVAILABLE` | 503 | retry | main `error-codes.js:81` |

The PDF `documentId` comes from `card.sources[].view.documentId` and `sources[].document_id` (section 10.3). A source without a `document_id` (insurer wording) has no panel.

---

## 10. Chat (H1-H3)

### 10.1 H1 thread

Body `{ household_id: string, holding_id?: string }` → 201 `{ thread: { id, household_id, holding_id: string|null, created_at } }` (main `chat-v1-service.js:738-745`). `holding_id: null` means the thread covers every holding of the household (multi-policy). Errors: 400 `CHAT_REQUEST_INVALID`, 503 `MEMORY_DISABLED`.

### 10.2 H2 turn

Body `{ message: string(1..1000 after NFKC trim), input_kind?: 'text'|'voice', audio_document_id?, procedure?: { planned_date, estimated_cost_inr, room_rent_per_day_inr, stay_days } }` (main `chat.js:23-28`; `chat-v1-service.js:754-761`). Errors before the stream opens are E-coded JSON: 400 `CHAT_REQUEST_INVALID`, 404 `CHAT_THREAD_NOT_FOUND`, 503 `MEMORY_DISABLED`.

The stream is `text/event-stream` (main `create-server.js:443-457`). Each frame is `event: <name>\ndata: <json>\n\n`. A heartbeat is the comment line `: heartbeat`, sent first and every `CHAT_HEARTBEAT_MS` (default 5 s).

Event order: `stage`* and `meta` interleave, then `delta`* → `answer` → `done`; or one `error` at any point. **`stage` may arrive before `meta`**: the declines, member, memory and bank steps run at main `chat-v1-service.js:849-890`, and `meta` is sent at `:1113` (or at `:1259` with digest on). The app never waits for `meta` before it renders a stage.

| Event | Data (backend, snake_case) | Status | Source |
|---|---|---|---|
| `meta` | `{ thread_id, intent, retrieval_mode: 'vector'\|'keyword'\|'facts_only'\|'digest', facts_available: number, open_conflicts: number, fallback_reason?, model_calls?, model_error_class? }`. With `CHAT_DIGEST_ENABLED=true` it is sent late, after the model step. | EXISTS | main `chat-v1-service.js:1110-1113,1259`; `chat.js:31-32` |
| `stage` | `{ id: 'declines'\|'member'\|'memory'\|'bank'\|'router'\|'wording'\|'model' }`, sent once per stage that actually ran, in run order. No text. Only when `CHAT_STAGE_EVENTS_ENABLED` is exactly `true`. | **NEW** (RM4.1) | none |
| `delta` | `{ text: string }` (chunks of the final text, sent after storage) | EXISTS | main `:1286` |
| `answer` | see 10.3 | **CHANGE** | main `:1287-1297` |
| `error` | `{ code: string }`, for example `CHAT_TURN_TIMEOUT` (at 25 s by default) or `CHAT_TURN_FAILED`; then the stream ends | EXISTS | main `:808-810,1305-1308`; `chat.js:41-44` |
| `done` | `{}` | EXISTS | main `:1298` |

`CHAT_SSE_EVENTS` (main `chat.js:37`) gains `stage`. Rollout order is binding: (1) the app BFF adds `stage` to its `SCHEMAS` and `'digest'` to `metaEvent.retrievalMode`; (2) the backend ships `stage` behind the flag; (3) the owner turns the flag on.

**Live risk:** app `chat-contract.ts:92` rejects `retrieval_mode: 'digest'`, so with `CHAT_DIGEST_ENABLED=true` every digest-served turn ends in `CHAT_STREAM_FAILED` at the BFF. Production env was not read; owner Q4.

### 10.3 `answer` event

```ts
type ModelErrorClass = 'http_408'|'http_429'|'http_4xx'|'http_5xx'|'timeout'|'network'|'schema'|'aborted'|'unknown'|'budget_refused'|'consent_required';  // main chat.js:31
type ConditionKind = 'waiting_period'|'sublimit'|'copay'|'deductible'|'exclusion'|'room_rent'|'document_needed';                                    // main answer-card.js:6
type AnswerEvent = {
  turn_id: string;
  status: 'evidence_found' | 'unknown';                          // main :1211,1253 (v1 never sends out_of_scope as the turn status)
  intent: string; answer: string; answer_source: 'model' | 'deterministic';
  model_status?: string; model_error_class?: ModelErrorClass;    // main chat.js:31
  elapsed_ms: number;                                            // NEW (RM4.1): ms from turn start to this event; integer >= 0
  nps_due?: boolean;                                             // NEW (S5c): present only when CHAT_FEEDBACK_ENABLED is on; true on exactly one answer per adult (the 3rd answered question, analytics consent active)
  facts_used: Array<{ fact_id; fact_key; label; status; source_tier; value_text: string|null; holding_id: string; check_with_insurer: boolean }>;  // main :730-733
  sources: Array<                                                // main :483,686-696,1207-1217
    | { kind:'fact'; fact_id; fact_key; status; document_id; page: number; quote: string; source_id?; holding_id: string /*NEW*/ }
    | { kind:'wording'; source_id?; document_id?; page: number|null; quote: string; ref: string; block_index?: number; holding_id: string /*NEW*/ }
    | { kind:'insurer_wording'; tier:'insurer_wording'; label: string; source_id?; document_id?; fact_id?; fact_key?; status?; page: number|null; quote: string; ref?; holding_id: string | null /*NEW; null when the line cannot be tied to one holding*/ }
  >;
  card: AnswerCard;                                              // always present: the guard returns the released card or unknownCard(), never null
                                                                 // (main src/backend/services/chat-answer-card.js:143-163,168-177; chat-answer-guard/index.js:233-249)
  computed: { version; checks: Array<{ id; status; detail; fact_ids: string[] }>; summary; missing_inputs: string[] } | null;
  open_conflicts: Array<{ conflict_id; fact_key; holding_id }>;
  audio_retained: boolean; created_at: string;
};
type AnswerCard = {
  contract: 'answer-card/v1'; status: 'evidence_found'|'unknown'|'out_of_scope';
  verdict: 'covered'|'not_covered'|'partly_covered'|'depends'|'unknown'; ruleResultId: string|null;
  headline: string /*≤90*/; explanation: string /*≤280*/;
  conditions: Array<{ kind: ConditionKind; text: string; sourceIds: string[] }>;   // ≤6
  sources: Array<{ id; factIds: string[]; tier:'own_pdf'|'ida_wording'|'user_declaration'; status; quote /*≤160*/; label?: string /*≤60*/;
                   page: number|null; clause: null; view: { documentId: string; page: number } | null; holdingId: string /*NEW*/ }>;   // ≤8
  gaps: [];
  actions: Array<{ kind: 'answer_question'|'find_hospital'|'upload_document'|'ask_followup'|'grievance_path'; label: string; contactId?; contact? }>;  // CHANGE: never call_insurer
  followups: string[];                                           // ≤3. EXISTS as []; producer NEW (RM4.4)
  choices?: Array<{ conflictId; factId; label; page: number|null }>;   // 2-4, only with an open conflict
  claimNote?: string;                                            // S1 (ADR 0045): only the fixed line "The final claim decision is your insurer's.", on a claim-shaped verdict answer; absent otherwise
  speech: { lang; text } | null; answer: string; legalReview: 'pending';
};
```

Verdict leads (S1, ADR 0045; only when `CHAT_VERDICT_ENABLED` is exactly `true`, otherwise `answer` has no lead). `card.answer` starts with the lead of `card.verdict`, set by code and never by the model: `covered` is "Yes.", `not_covered` is "No.", `depends` and `partly_covered` are "Depends - check with your insurer.", `unknown` has no lead. `headline` is the reason sentence without the lead. The exported map is `ANSWER_CARD_VERDICT_LEADS` in `src/contracts/answer-card.js`. A Yes or No read from the owner's own schedule names its page and keeps the "not yet confirmed by you" chip and the "Is this right?" action. Wording is FOR LEGAL REVIEW.


The card limits are in main `answer-card.js:10-12`. `call_insurer` producers to change (RM4.5):
- main `chat-answer-card.js:155`
- main `src/features/chat-answer-guard/index.js:74-76`
- main `chat-v1-service.js:262`

The kind stays in `ANSWER_CARD_ACTION_KINDS` until every producer is gone, then it is removed in the same task. Replacement action on an unknown card: `ask_followup` with a fixed label, FOR LEGAL REVIEW (owner Q3).

App fields with **no producer** (remove from the app zod and from `mock/chat.ts`): `citations`, `truncated`, `factsUsed[].citation` (app `chat-contract.ts:64,104,108`).

`followups` source (Q10): the first open uses `summary.suggestedQuestions` (S4 at `ready`, or P2); after each answer, `card.followups`.

### 10.4 H3 hospitals (EXISTS)

`{ hospitals: [{ id, name, address, city, pincode, cashless: boolean }] }`. With no confirmed insurer: `{ hospitals: [], reason: 'insurer_unknown' }`. A pincode that is not 6 digits gets 400. (main `holding-hospitals-routes.js:1-5`)

### 10.5 H4 thumbs feedback (NEW, S5b)

`PUT /api/v1/chat/turns/{turnId}/feedback`. Off unless `CHAT_FEEDBACK_ENABLED` is exactly `true`: the app turns nothing on until the flag is on.

- Body: `{ value: 'up'|'down'; reasons?: Array<'wrong_answer'|'not_clear'|'did_not_answer'|'wrong_source'|'too_long'> }`. At most 3 reasons, and only with `'down'`.
- 200: `{ feedback: { turn_id; value; reasons: string[]; updated_at }, changed: boolean }`.
- Errors:
  - 400 `CHAT_REQUEST_INVALID`
  - 404 `CHAT_TURN_NOT_FOUND`
  - 429 `CHAT_FEEDBACK_RATE_LIMITED` (30 per minute per adult)
  - 503 `CHAT_FEEDBACK_DISABLED`
  - 503 `MEMORY_DISABLED`
- Idempotent, last write wins: send the current state; a resend is safe and returns `changed: false`. No free-text field exists, and a key other than `value` and `reasons` is refused.
- Show the control only on turns that have a `turn_id`, and only to the owner. A member, a user turn, a missing turn and another household's turn all get the same 404.
- The server sends the `answer_feedback` analytics event (`value`, and the turn's stored `verdict` and `fallback` when it has them) through the consent-gated outbox. The app sends nothing to PostHog.

### 10.6 H5 NPS prompt (NEW, S5c)

The backend decides when to ask: the `answer` event carries `nps_due: true` on exactly one answer per adult (the 3rd answered question, with analytics consent active, an owner only). Draw your own 0-10 control then; there is no PostHog-hosted survey and no client-side PostHog call.

`POST /api/v1/chat/nps`. Off with 503 `CHAT_FEEDBACK_DISABLED` unless `CHAT_FEEDBACK_ENABLED` is exactly `true`.

- Body: `{ score: 0..10 } | { dismissed: true }`. Exactly one key; any other key is refused.
- 200: `{ nps: { closed: 'answered' | 'dismissed' } }`. Sending the same outcome again is 200 and changes nothing.
- Errors: 409 `CHAT_NPS_NOT_DUE` (no prompt was shown to this adult), 409 `CHAT_NPS_CLOSED` (closed with the other outcome), plus the 400 `CHAT_REQUEST_INVALID`, 429 `CHAT_FEEDBACK_RATE_LIMITED` (10 per minute per adult), 503 `CHAT_FEEDBACK_DISABLED` and 503 `MEMORY_DISABLED` codes of H4.
- The score goes through the consent-gated outbox as `nps_answered { score }` (or `nps_dismissed {}`) and is never stored in the backend database.

### 10.7 Analytics events (S5)

`answer_shown`, `answer_feedback`, `nps_answered` and `nps_dismissed` are **server-side** outbox events. The app allow-list mirror (`src/lib/analytics-allowlist.ts`, its drift test, `analytics-events.js:5`) adds them in the same release. Rollout order (binding):
1. The app BFF adds H4, H5 and `npsDue` to its zod, plus the mirror.
2. S5a-S5c merge (flag off).
3. The owner sets `CHAT_FEEDBACK_ENABLED=true`.

---

## 11. Multi-policy readiness

| Payload | Keyed by holding today | After this doc |
|---|---|---|
| U7 holdings, P1 facts, S1-S3 candidates and confirm, P6 conflicts, H3 hospitals | yes | unchanged |
| S4/S5 setup view | path only, not in the body | `holdingId` in the body (NEW) |
| P2 cover-profile | n/a | `holdings[]` array (NEW) |
| H1 thread | `holding_id` nullable (null = all) | unchanged |
| H2 `facts_used[]`, `open_conflicts[]` | `holding_id` sent; the app drops it (app `chat-contract.ts:55-66,102`) | the app keeps `holdingId` (RM4.0) |
| H2 `sources[]`, `card.sources[]` | no | `holding_id` / `holdingId` (NEW, RM4.5) |
| U2 second schedule | 402 `PAYMENT_REQUIRED` with `pricePaise` | unchanged; the app shows the slot flow |

---

## 12. Mock parity

Rule: an app mock returns bytes that equal a backend-produced fixture for the same synthetic L1 state. Fixtures are written by the backend tests (RM0.7) to `tests/fixtures/fe-contract/<contract-id>/<case>.json` and copied into the app at `src/adapters/mock/fixtures/`. Each copy records the backend commit it came from. A field in a mock that no fixture holds is a defect.

| App mock adapter (app `origin/main`) | Must cover | Task |
|---|---|---|
| `src/adapters/mock/setup.ts` (new) | every S4 variant (W queued and running, P1 with uin and with null uin, P2 with each fallback reason, P3, P4, P5), S5 errors (409, 400, 403 consent) | RM3.1 |
| `src/adapters/mock/covers.ts` | U7, S1-S3, P1, P6; drop the "never a UIN" exception only for the setup item | RM3.1 |
| `src/adapters/mock/profile.ts` | P2 cover-profile, P4 | RM3.1 |
| `src/adapters/mock/chat.ts` | meta including `digest`, `stage`, `answer` with `elapsedMs`, card `followups`, no `call_insurer`, no `citations`/`truncated`; `npsDue`, H4 and H5 from the `chat-feedback`, `chat-nps` and `turn-nps-due` fixtures (S5) | RM4.0, RM4.1, S5 |
| `src/adapters/mock/uploads.ts` | U2-U5 states and codes | none (EXISTS) |
| `src/adapters/mock/user-data.ts`, `mock/evidence.ts`, `mock/reference.ts`, `mock/scenarios.ts`, `mock/index.ts` | unchanged; re-check against the fixtures once | RM0.7 audit (Haiku) |

---

## 13. Consequences

- **Good:** the app can build every RM3 and RM4 screen against pinned shapes. After the listed tasks no backend change remains for these screens. One new route only. The UIN stays on one item. Consent scope is decided once, on the backend.
- **Cost:**
  - Setup v2 is a breaking version change. That is acceptable because no app consumes setup yet (RM2.4: no shim).
  - Two-repo ordering for `stage`.
  - The fixture copy step must be repeated on every contract change.
- **Risk:**
  - `suggestedRelation` is the printed relation to the proposer, so it is wrong when the owner is not the proposer. Mitigated by `selfQuestion` and per-card confirm (risk E).
  - `ageBand` stays `null` until RM2.3.
  - The digest-mode mismatch may already be live (Q4).
- **Unverified here:**
  - Production env flags (`CHAT_DIGEST_ENABLED`, `DOCUMENT_VIEW_ENABLED`).
  - The exact `ped.inputs` shape (pinned as `unknown`; the BFF drops it).
  - The digest-path `status` values and the `computed.summary` and `version` shapes (pinned as the same `evidence_found | unknown` pair and as passthrough; T5 reads the digest producer first and STOPS on a third status).

---

## 14. Task split

Each task: FILES · registries to join · tests that enumerate them · verify · fence · model. Backend test env: `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=<local PG17>`. Backend verify always ends with `npm run check:architecture && git diff --check`. Builder EVALS = every test file that imports a changed module (`grep -rlE '<module>' tests`), no `npm test` and no background process. App verify: `npx vitest run <files> && npm run typecheck && npm run lint`.

- [ ] T1 RM2.1b: `uin` is null, never `''`, on the confirm item | holding-setup | `src/backend/services/holding-product-service.js` (`candidates()` mapping only), `tests/holding-confirm-card-rm21.test.mjs` | registries: none | tests: `grep -rlE "holding-product-service|holding-setup-service|insurer-slugs" tests` + `tests/tenant-isolation-matrix.test.mjs` | fence: stack on #340; confirmProduct unchanged; a non-null uin must match `^[A-Z0-9]{8,24}$` (else null, never a partial) | Sonnet
- [ ] T2 RM2.6: setup view gains `holdingId`, `consent{needed,purpose,grantRequest}`, item `page`, `suggestedRelation`, `selfQuestion`, and `confirm_policy.edgeOptions[something_else]` (additive on v1; v2 bump stays in T3) | holding-setup | `src/backend/services/holding-setup-service.js`, `src/features/holding-setup/index.js`, `src/contracts/holding-setup.js` (`SETUP_WORDING` keys `selfQuestion`, `somethingElseLabel`; `SETUP_CONSENT_REQUEST` constant), `tests/holding-setup-routes.test.mjs`, `tests/holding-setup-machine.test.mjs`, `tests/holding-setup-jobs-rm22.test.mjs`, new `tests/holding-setup-contract-rm26.test.mjs` | registries: `src/contracts/data-purpose-registry.js` (`profile_intake` purpose and the scope's `data_category` must exist there); `src/contracts/data-purposes.js` `PURPOSES` (main `:51`) | tests: `tests/rls-coverage.test.mjs` and `tests/column-audit.test.mjs` unchanged (no schema change), `tests/tenant-isolation-matrix.test.mjs` | fence: no migration; the grant scope values are blocked until owner Q1 answers, so the builder STOPS if Q1 is open; wording FOR LEGAL REVIEW; Opus review (consent) | Sonnet + Opus review
- [ ] T3 RM2.4: `holding-setup/v2`, `declared_conditions` + `other_conditions` exactly as section 6.3-6.4 | holding-setup | per the roadmap row RM2.4, plus `src/backend/services/holding-setup-service.js` (`readySummary` exported for T4) | registries: `src/contracts/error-codes.js` (no new code; reuse `SETUP_*`); env flag `SETUP_OTHER_CONDITIONS_ENABLED` commented in `.env.example` (same precedent as T5); `EXPECTED_SERVICE_EVENTS` (main `src/shared/logging/logger.js:27`) only if a new `holding_setup.*` event is info-level | tests: `tests/holding-setup-machine.test.mjs`, `tests/holding-setup-routes.test.mjs`, `tests/holding-setup-jobs-rm22.test.mjs`, `tests/chat-member-answers.test.mjs`, `tests/ped-waiting-rule.test.mjs`, `tests/household-memory-consistency.test.mjs`, `tests/chat-family-pipeline.test.mjs` | fence: `SETUP_OTHER_CONDITIONS_ENABLED` exactly `true` or the step is absent; the conflict path for an unticked listed chip must fit, else STOP; nothing from `other_conditions` reaches a model | Sonnet + Opus review
- [ ] T4 RM2.5: `GET /households/{id}/cover-profile` (section 8.1) + P4 `consentGrantId` optional | holdings, intake | new `src/server/routes/cover-profile-routes.js`, `src/backend/services/cover-profile-service.js`, wiring in `src/server/routes/v1-backend-routes.js` (one `handle...` line beside the others at main `:450-463`), `src/backend/services/backend-services.js` (precedent: #273 added `household-memory-routes.js` with exactly these two wiring files), `src/backend/services/intake-questions-service.js` (`answer()` grant lookup), new `tests/cover-profile-route.test.mjs`, `tests/intake-questions*.test.mjs` | registries: none required (#273 added `cover-memory` without touching `KNOWN_ROUTE_SEGMENTS`, main `src/server/http/event-context.js:61`, because `tests/logging-leak-review.test.mjs` reads words of `v1-backend-routes.js` only); add `cover-profile` there only if the path appears in that file | tests: `tests/logging-leak-review.test.mjs`, `tests/tenant-isolation-matrix.test.mjs`, `tests/household-memory-compose.test.mjs`, `tests/p1a-error-codes.test.mjs` | fence: read only, no store, no model; owner only with a 404 for non-owners; values opened for the owner only | Sonnet
- [ ] T5 RM4.1: `stage` SSE event (flagged) + `elapsed_ms` on `answer` | chat | `src/backend/services/chat-v1-service.js`, `src/contracts/chat.js` (`CHAT_SSE_EVENTS` + `CHAT_STAGE_IDS` frozen list), `tests/chat-api.test.mjs`, new `tests/chat-stage-events.test.mjs` | registries: `CHAT_SSE_EVENTS` (main `chat.js:37`); env flag `CHAT_STAGE_EVENTS_ENABLED` commented in `.env.example` (precedent: `CHAT_DIGEST_ENABLED` at main `.env.example:187`, tested in `tests/chat-digest.test.mjs`) | tests: `tests/logging-leak-review.test.mjs`, every test importing `chat-v1-service` (`grep -rl chat-v1-service tests`) | fence: stage ids only, no text; emitted only for stages that ran; flag off means no `stage` frame (the only other diff is the added `elapsed_ms` key on `answer`); no ladder change; T7 must merge before the flag is turned on | Sonnet
- [ ] T6 RM4.5: no `call_insurer` from any producer; `holding_id` on `sources[]` and `holdingId` on `card.sources[]` | chat | `src/backend/services/chat-answer-card.js`, `src/features/chat-answer-guard/index.js`, `src/features/chat-answer-guard/insurer-contact.js`, `src/backend/services/chat-v1-service.js`, `src/contracts/answer-card.js` (remove the kind once it is unused; `holdingId` optional on the source), `src/features/insurance-rules/chat-answer.js` (comment at `:40`) | registries: `ANSWER_CARD_ACTION_KINDS` (main `answer-card.js:9`) | tests: `tests/answer-card.test.mjs`, `tests/chat-answer-card.test.mjs`, `tests/chat-answer-guard.test.mjs`, `tests/chat-memory-first.test.mjs`, `tests/insurer-contact.test.mjs`, `tests/memory-chat.test.mjs`, + `grep -rlE "chat-answer-guard|chat-answer-card|answer-card" tests` | fence: no guard check weakened; `holding_id` is taken from the stored line or fact row only, never guessed (STOP if an insurer line carries no holding and the answer spans several holdings; then it stays null); the replacement unknown-card action is pinned by owner Q3; wording FOR LEGAL REVIEW; Opus review | Sonnet + Opus review
- [ ] T7 RM4.0 (app): chat BFF catch-up: `metaEvent.retrievalMode` adds `digest` and keeps `fallbackReason`/`modelCalls`; `stage` in `SCHEMAS`; `elapsedMs`; full card allow-list (`explanation`, `verdict`, `conditions`, `sources[].view/label/holdingId`, `followups`, `choices`; drop `call_insurer`); keep `holdingId` on facts and conflicts; remove dead `citations`/`truncated`/`citation`; mock parity | app chat | `src/adapters/chat-contract.ts`, `src/server/backend/chat-v1.ts`, `src/adapters/mock/chat.ts`, `src/adapters/chat-timing.ts` (stale comment at `:10`), new `tests/adapters/chat-sse-sanitise.test.ts` | registries: the app `SCHEMAS` map (`chat-v1.ts:50`) | tests: `tests/adapters/mock-chat-timeout.test.ts`, `tests/adapters/threads.test.ts`, `tests/components/chat-view.test.tsx`, `tests/components/chat-a11y.test.tsx`, `tests/components/insurer-tier.test.tsx` | fence: BFF only, no UI copy change, `containsUin` stays on every chat event; synthetic L1 only | Sonnet
- [ ] T8 RM3.1 (app): setup + profile BFF, adapters and mocks per sections 6-8 and 12; consent caller of C1 using `consent.grantRequest` | app setup | `src/server/backend/setup.ts`, `src/adapters/setup-contract.ts`, `src/adapters/setup.ts`, `src/adapters/mock/setup.ts`, `src/app/api/app/covers/holdings/[id]/setup/route.ts`, `src/server/backend/profile.ts` (new), `src/adapters/mock/profile.ts`, `src/adapters/covers-contract.ts` (one shared UIN constant `^[A-Z0-9]{8,24}$`; update the "never a UIN" comments) | registries: the app `PATH_ID`, the `containsUin` exception list (setup `confirm_policy` item only) | tests: `tests/adapters/covers-adapter.test.ts`, `tests/components/add-cover-view.test.tsx`, `tests/components/consent-upload-states.test.tsx`, new `tests/adapters/setup-contract.test.ts` (one case per fixture) | fence: zod allow-lists; token server side; no setup wording in the app; built from RM0.7 fixtures only | Sonnet
- [ ] T9 RM4.4: answerable `suggestedQuestions` and `card.followups` from the question bank | chat, holding-setup | per the roadmap row RM4.4 | registries: question bank entry ids | tests: per RM4.4 (every chip asked back is answered without a false decline on L1) | fence: bank entries only, never model text; shape stays `string[]` ≤3 unless owner Q5 says objects | Sonnet
- [ ] T10 RM0.6: register client-facing codes and cover the route files | contracts | `src/contracts/error-codes.js` (add `CHAT_THREAD_NOT_FOUND` 404, `CHAT_TURN_TIMEOUT` null (SSE only), `CHAT_TURN_FAILED` null (SSE only), `MEMORY_DISABLED` 503, `CONSENT_EXPIRED` 409, `PAYMENT_REQUIRED` 402, `HOLDING_PRODUCT_SEARCH_INVALID` 400, `DATABASE_UNAVAILABLE` 503, `CONSENT_SCOPES_REQUIRED` 400), `src/backend/repositories/consent-repository.js:65` (throw the coded `CONSENT_SCOPES_REQUIRED`), `tests/p1a-error-codes.test.mjs` (`COVERED_FILES` adds `src/server/routes/holding-setup-routes.js`, `src/server/routes/chat-v1-routes.js`, `src/server/routes/holding-product-routes.js`, `src/backend/services/holding-setup-service.js`, `src/backend/services/holding-product-service.js`, `src/backend/services/document-view-service.js`) | registries: `ANALYSIS_ERROR_CODES` | tests: `tests/p1a-error-codes.test.mjs` + every test asserting on the changed throw | fence: codes added only, no status change of an existing code; STOP and list any further unregistered code the widened test finds | Sonnet
- [ ] T11 RM0.7: contract fixtures from the real producers | contracts, tests | new `tests/fe-contract-fixtures.test.mjs` (builds synthetic L1 state, calls the real services/routes, writes or compares `tests/fixtures/fe-contract/**.json`), `tests/fixtures/fe-contract/` | registries: none | tests: itself; fails on drift unless `UPDATE_FE_FIXTURES=1` | fence: synthetic data only (L1 names, invented plan id); no UIN except the setup item fixture; no prod data | Sonnet
- [ ] T12 RM0.7b: audit the app mocks against the fixtures and list mismatches (report only) | app mocks | read-only over `src/adapters/mock/*.ts` | registries: none | tests: none | fence: no edits | Haiku

Order: T10 and T11 first (cheap, guard the rest). Then T1 (with #340), T2, T3. In parallel: T7, then T5 (flag on only after T7 merges), T6. Then T4, T8 and T9.

---

## 15. Open questions for the owner

1. **Q1 Consent scope for setup (D2), FOR LEGAL REVIEW.** Which scopes does the `profile_intake` grant carry? Recommended: one scope `{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }`, the same form as `tests/person-records-api.test.mjs:52`. T2 stops until this is answered.
2. **Q2 Ship `other_conditions`?** It is legal-gated (risk K). Recommended: build it behind `SETUP_OTHER_CONDITIONS_ENABLED`, off until legal review.
3. **Q3 What replaces `call_insurer` on an unknown card?** Recommended: one `ask_followup` action ("Ask a related question") and the nearest answerable chips. Keep `grievance_path`? Recommended: yes, as a separate owner check (it names a grievance route, not "check with the insurer").
4. **Q4 Is `CHAT_DIGEST_ENABLED=true` on production?** If yes, the app BFF fails every digest-served turn today (section 10.2), and T7 is urgent.
5. **Q5 Shape of a suggestion chip.** It stays `string[]` (the app sends the text back), or becomes `{ id, text }` so the backend can match the bank entry exactly. Recommended: `{ id, text }`, decided before T9.
6. **Q6 Put a contract version on every wire payload** (holdings, facts, SSE)? Recommended: no. Keep doc-level ids plus the RM0.7 fixtures, and add on-wire versions only for setup and cover-profile.

### Owner decisions (2026-12-01, "I accept all your recommendations")
- Q1: one scope `{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }` on the `profile_intake` grant. Consent wording FOR LEGAL REVIEW; T2 proceeds.
- Q2: build `other_conditions` behind `SETUP_OTHER_CONDITIONS_ENABLED`, off until legal review.
- Q3: `call_insurer` replaced by one `ask_followup` action plus the nearest answerable chips; `grievance_path` kept.
- Q4: production `provider_calls` has no digest purpose since 2026-11-29, so digest turns are not served today; T7 stays first in the app lane but is not an incident.
- Q5: chips become `{ id, text }`, decided before T9.
- Q6: on-wire versions only for setup and cover-profile.
- Deadline: production-level system live by 2026-12-05.
