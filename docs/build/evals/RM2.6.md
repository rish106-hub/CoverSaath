# RM2.6 evals - Setup view contract: T1 (RM2.1b uin null), T2 (RM2.6 consent + item fields), T3 (RM2.4 holding-setup/v2) (2026-12-01, deadline 2026-12-05)

Diff base: `git log -1 --format=%H -- docs/build/evals/RM2.6.md` (resolve at run time; commit this file before dispatch).
Test env: `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgres://coversaath@localhost:54329/postgres`.
Spec: `docs/build/fe-backend-contract-2026-12.md` sections 4.5, 6.1-6.5, 14 rows T1-T3, 15 owner decisions (Q1, Q2 accepted 2026-12-01).
Order: T1 (stack on #340, needs `holding-product-service.js` `profileUin`), then T2, then T3. Each task is checked against its own commit, not one shared diff.
Synthetic data only (L1 family: Ravi, Asha, Kabir, Sunita Verma; invented plan id). No server, no `npm test`, no `verify.sh`, no paid call, no background process.
Consent, health and legal strings are FOR LEGAL REVIEW (code comments only, never shown on screen).

## Pinned shapes (all from the contract; nothing left to decide)
- Consent request constant `SETUP_CONSENT_REQUEST` in `src/contracts/holding-setup.js`: `purpose: 'profile_intake'`, `evidenceMethod: 'typed'`, `noticeVersion` string, `scopes: [{ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null }]` (Q1).
- `consent` on every variant: `{ needed: boolean, purpose: 'profile_intake', grantRequest: <constant> | null }`; `grantRequest` is null exactly when `needed` is false.
- Item `page: number | null`, `suggestedRelation: Relation | null`, `ageBand: AgeBand | null` (null until RM2.3), `selfQuestion: string | null`; `uin: string | null` never `''`.
- `confirm_policy.edgeOptions: [{ value: 'something_else', label }]`.
- T2 is additive on `holding-setup/v1`. T3 bumps to `holding-setup/v2` and adds `declared_conditions` and `other_conditions` (sections 6.3 P3/P4, 6.4). Errors reuse `SETUP_STEP_INVALID`, `SETUP_REVISION_CONFLICT`, `SETUP_ANSWER_INVALID`, `CONSENT_REQUIRED`; no new error code.
- `SETUP_OTHER_CONDITIONS_ENABLED`: step exists only when the env value is exactly `true`.

## Owned files
T1: `src/backend/services/holding-product-service.js` (`candidates()` mapping only), `tests/holding-confirm-card-rm21.test.mjs`.
T2: `src/backend/services/holding-setup-service.js`, `src/features/holding-setup/index.js`, `src/contracts/holding-setup.js`, `tests/holding-setup-routes.test.mjs`, `tests/holding-setup-machine.test.mjs`, `tests/holding-setup-jobs-rm22.test.mjs`, new `tests/holding-setup-contract-rm26.test.mjs`, registry check on `src/contracts/data-purpose-registry.js` and `src/contracts/data-purposes.js`.
T3: T2 files plus `.env.example` (comment for `SETUP_OTHER_CONDITIONS_ENABLED`), `readySummary` exported from `holding-setup-service.js`, new `tests/holding-setup-v2-rm24.test.mjs`.
Fixtures: `tests/fixtures/fe-contract/holding-setup/v2/<case>.json`, written by `tests/fe-contract-fixtures.test.mjs` (T11) with `UPDATE_FE_FIXTURES=1`.
No migration, no new table, no schema change in any of T1-T3.

## Checks

### T1
1. T1 uin null — cmd: `REQUIRE_POSTGRES=1 node --test tests/holding-confirm-card-rm21.test.mjs` — expect: exit 0 — PASS if cases cover: raw UIN missing -> `uin === null`; raw `''` -> null; raw with lowercase, spaces, 7 chars, 25 chars, or punctuation -> null (never trimmed or partial); raw `AB12CD34EF` style synthetic value matching `^[A-Z0-9]{8,24}$` -> kept; `JSON.stringify` of the item never contains `"uin":""`. Red on T1 base (`''` returned today).
2. T1 fence — cmd: `git diff $(git log -1 --format=%H -- docs/build/evals/RM2.6.md) --stat -- src | cat` — expect: only `holding-product-service.js` listed, and `git diff` of it touches no line inside `confirmProduct` — PASS if so; S1/S2 routes still carry no UIN (existing route test green).

### T2
3. T2 consent flag — cmd: `REQUIRE_POSTGRES=1 node --test tests/holding-setup-contract-rm26.test.mjs` — expect: exit 0 — PASS if the new file covers: (a) no `profile_intake` grant for the acting adult -> every variant (wait, confirm_policy, confirm_people) has `consent.needed === true` and `grantRequest` deep-equals the Q1 scope above; (b) after a real `POST /api/v1/consents` with that body -> `needed === false`, `grantRequest === null`; (c) revoked grant -> `needed === true` again; (d) another adult's grant in the same household does not flip it; (e) `confirm_people` answer with no grant -> 403 `CONSENT_REQUIRED`, row count unchanged; (f) body `consentGrantId` belonging to another adult or household -> rejected (coded 4xx, nothing written), never accepted; (g) loop every step in the machine: each view has `holdingId` equal to the path id and the `consent` object with exactly keys `needed, purpose, grantRequest`; (h) item fields `page` (number or null), `suggestedRelation` (in `MEMBER_RELATIONSHIPS` or null), `ageBand` null, `selfQuestion` string only when `suggestedRelation === 'self'`; loop over every Relation value read from `member-relationships.js`; (i) `confirm_policy.edgeOptions` equals `[{ value:'something_else', label }]`; (j) `uin` appears only on `confirm_policy` `items[0]`: `JSON.stringify` of the confirm_people, wait and ready bodies matches no `^[A-Z0-9]{8,24}$` token from the stubbed UIN. Red on T2 base.
4. T2 ownership + registry — cmd: `REQUIRE_POSTGRES=1 node --test tests/tenant-isolation-matrix.test.mjs tests/holding-setup-routes.test.mjs` — expect: exit 0 — PASS if a non-owner and a foreign-household token get 404 `HOLDING_NOT_FOUND` on GET and POST setup, with no `consent`, `holdingId` or `jobs` in the body; and `data-purpose-registry.js` / `PURPOSES` already hold `profile_intake` and the `health_or_policy_content` category (test asserts it; builder STOPS if missing, never adds a purpose silently).

### T3
5. T3 v2 steps — cmd: `REQUIRE_POSTGRES=1 node --test tests/holding-setup-v2-rm24.test.mjs tests/holding-setup-machine.test.mjs` — expect: exit 0 — PASS if: every view has `version === 'holding-setup/v2'`; `declared_conditions` view has one `DeclaredItem` per confirmed member, `listed[]` with `conditionId`, `label`, `page`, buttons = 9 CONDITIONS plus `none`, edgeOptions `other` (typedInput `other_condition_label`) and `not_sure`; answer validation 400 `SETUP_ANSWER_INVALID` for each of: `keptListed` not subset of listed; empty `added`; `none` mixed with others; id in both `added` and listed; `otherLabel` missing when `other` added, present when not, 1 char, 61 chars; `notSure:true` with `added:['none']`; members not covering offered rowIds exactly (missing, duplicate, extra); `ifMatch` not an integer. Writes: kept listed stays `listed:true, declaredToInsurer:null`; dropped listed goes through the conflict path and no row is deleted; `added` ids become declarations with `declared_to_insurer` null when `notSure` else true; `conditions_answered_at` set. POST at `ready` -> 409 `SETUP_STEP_INVALID`; stale `ifMatch` -> 409 `SETUP_REVISION_CONFLICT`; no grant -> 403 `CONSENT_REQUIRED`. Red on T3 base.
6. T3 other_conditions flag — cmd: same file as check 5 — expect: exit 0 — PASS if: flag unset, `false`, `1`, `TRUE`, `yes` -> `other_conditions` never appears in any view and a POST for it gets 409 `SETUP_STEP_INVALID`; flag exactly `true` -> step appears after `declared_conditions` with buttons `save` and `skip`; `skip` and `save` both set `insurer_check_answered_at`; `save` writes `declared_to_insurer=false`, `conditions` may be empty, coversExactly enforced; a stub model/provider asserts zero calls from this step (privacy gate untouched).
7. T3 fixtures, erasure, security — cmd: `UPDATE_FE_FIXTURES=1 REQUIRE_POSTGRES=1 node --test tests/fe-contract-fixtures.test.mjs && REQUIRE_POSTGRES=1 node --test tests/fe-contract-fixtures.test.mjs && git status --porcelain tests/fixtures/fe-contract/holding-setup/v2` — expect: both runs exit 0; v2 dir holds one JSON per step and variant (wait queued, wait running, confirm_policy with uin, confirm_policy with null uin, confirm_people, declared_conditions, other_conditions with flag on, ready, consent needed true, consent needed false); second run writes nothing — PASS if fixtures hold only synthetic L1 values, a UIN only in the confirm_policy fixtures, and a deliberate field edit in the producer makes the compare run fail. Also PASS only if the erasure/revocation test in `tests/holding-setup-v2-rm24.test.mjs` shows: revoking the `profile_intake` grant erases or rejects the new answers per existing declaration erasure path (no new derived store may exist unerased); and `git diff $(git log -1 --format=%H -- docs/build/evals/RM2.6.md) | grep -iE 'secret|password|api_key'` shows nothing new, and a logger test confirms no condition label, `otherLabel` or UIN appears in logs.
8. verify — cmd: `grep -rlE "holding-product-service|holding-setup-service|holding-setup|insurer-slugs|chat-member-answers|ped-waiting-rule|household-memory-consistency|chat-family-pipeline" tests | xargs env REQUIRE_POSTGRES=1 node --test` then `REQUIRE_POSTGRES=1 node --test tests/rls-coverage.test.mjs tests/column-audit.test.mjs tests/p1a-error-codes.test.mjs tests/tenant-isolation-matrix.test.mjs` then `npm run check:architecture && git diff --check` — expect: exit 0, 0 fail, 0 skipped beyond clamd — PASS if so and the diff lists only owned files (per-task fence against its own commit). Main thread runs full `scripts/verify.sh`/`npm run check` and `npm run eval:safety`; builder does not.

## Gaps for the coordinator (STOP conditions, not decisions)
- `tests/fixtures/fe-contract/holding-setup/v1/` and `tests/fe-contract-fixtures.test.mjs` (T11) do not exist on this branch. Checks 7 needs T11 merged first; if absent the builder STOPS.
- Roadmap row RM2.4 is not in the contract; "conflict path for an unticked listed chip must fit, else STOP" is the contract fence and is kept as a STOP in check 5.
- T2 is "additive on v1" while the task brief asks for v2 fixtures: pinned here as T2 fixtures carry `holding-setup/v1`, T3 regenerates all as `v2`; only the v2 dir is committed after T3.
- Consent grant for `other_conditions`/`declared_conditions` reuses `profile_intake`; no second purpose is pinned.

## Coordinator resolutions (2026-12-01)
- T11 is merged on main (#354): `tests/fixtures/fe-contract/holding-setup/v1/` and `tests/fe-contract-fixtures.test.mjs` exist on the branch base. Check 7 runs.
- RM2.4 source row: `docs/exec-plans/active/roadmap-2026-12.md` line 291 (read it; it pins listed/unticked/added chips, `declared_to_insurer` true/false/null, the 076 completion columns, no migration). The unticked-listed-chip conflict path stays a STOP if `collate.js` / `memory_conflicts` cannot hold a member-level condition.
- Foreign or any `consentGrantId` in a setup answer body: the backend ignores it and uses the acting adult's own `profile_intake` grant (the app no longer sends one, FE #136). Check: a body with another adult's grant id writes only under the caller's own grant, or answers 409 `CONSENT_REQUIRED` when the caller has none; nothing is written under the foreign grant.
- T2 stays additive on v1; T3 bumps to `holding-setup/v2` and regenerates the setup fixtures with `UPDATE_FE_FIXTURES=1` (v2 directory), keeping v1 fixtures for v1 bodies.

## T3 design: listed-chip disagreement (2026-12-01, architect addendum; supersedes the conflict-path lines above)

Persona served: a family member who unticks a condition the schedule lists ("Mum doesn't have diabetes").
North star: the schedule reading is never deleted or turned into the person's statement; the disagreement is recorded, erasable, and shown to chat as conflicting, never silently resolved.

### Decision
Record the disagreement as **one member-scoped `user_declaration` row in `household_memory_facts`** under a new memory-only registry key `listed_condition_disputed`, with the fixed scope key `listed` and the disputed condition ids sealed in `value_enc`. Read it at answer time next to the listing in `holding_members.listed_conditions_enc`; when a disputed id is still listed, the PED rule returns a new closed state `conflicting` (verdict `depends`). `memory_conflicts` is not used.

**Migration: no.** No new table and no new column. `household_memory_facts` already has the member link (`subject_member_id`, 049:35), the holding link (049:33), a sealed value (049:43), the user tier with `capture_method` (049:76-80) and a one-current-row-per-slot index that includes member and scope (049:87-89). The same store already holds intake answers with no new table (`intake-questions-service.js:7-9`).

Why this is honest: the row is the person's own statement (tier `user_declaration`, status `user_confirmed`) about one member on one holding. The reading stays untouched in `holding_members`. Neither row overwrites the other, and the answer shows both.

### Options rejected (one line each)
- `memory_conflicts` (roadmap line 291 path): candidates must be 2-10 `household_memory_facts` ids of one key (050:22, 050:55-58), but a listing is not a fact. One pending row per holding and key (050:45) has no member, so the STOP was right.
- (a) a status column on `member_declarations`: needs a migration, and every current reader takes each row as "has the condition" (`member-answer.js:152`, `memory-document.js` "Declared conditions", `compose.js:216`), so a missed filter turns "Mum doesn't have diabetes" into "Mum: diabetes [owner statement]".
- (c) `member_declarations` with `declared_to_insurer=false`: that value means "has it, not declared" (`ped-waiting.js:50`), and the table has no JSON column to carry a flag (051:19-34). It would weaken the declaration rule, so it is out.
- (d') a flag inside the sealed `holding_members.listed_conditions_enc` JSON: the repository shape check and re-read compare (`holding-member-repository.js:33`, `:77`) would reject it or wipe it. The row's grant is the reading grant, so a `profile_intake` revocation would not erase it.
- A scope key per condition (`scope_key = 'diabetes'`): `scope_key` is a plain column (049:38), so this puts member plus condition in plaintext, against invariant 8.

### Pinned store shape (exact)
- Registry: append at the END of `POLICY_FACT_KEYS` in `src/contracts/policy-facts.js` (after `icu_limit_text`; never reorder, `tests/policy-facts-registry.test.mjs:23`): `memory('listed_condition_disputed', 'text', 'none', 'declarations', 'Which conditions printed on the schedule does this person say do not apply?', 'household_declaration')`. Add a `STATEMENT_STEM` entry in `src/features/insurance-rules/fact-answer-phrases.js:14`, because `tests/fact-answer-phrases.test.mjs:57-59` loops every key. FOR LEGAL REVIEW: the label and the stem.
- New pure module `src/features/holding-setup/listed-disputes.js`, exported from `src/features/holding-setup/index.js`:
  - `DISPUTE_FACT_KEY = 'listed_condition_disputed'` and `DISPUTE_SCOPE_KEY = 'listed'`.
  - `encodeDisputes(ids)` returns `{ value: { text }, alternatives: [] }`. `text` is the ids sorted and joined with `,`, or `'none'` when the list is empty.
  - `disputedIdsOf(fact)` returns a `Set`. It accepts `{ value: { text } }` or `{ text }`, keeps only ids in `CONDITIONS` or `'other'`, and treats `'none'` as empty.
  - Why the wrapper: `holding-pipeline-repository.js:377` reads `sealed.value` while `memory-fact-repository.js:54` returns the whole object. The wrapper keeps both readers consistent.
- Write (one row per holding and member), through `MemoryFactRepository.insertFact` (`memory-fact-repository.js:78-143`):
  - Arguments: `{ householdId, adultId, holdingId, memberId, memberScope: relationToOwner === 'self' ? 'policyholder' : 'dependent', factKey: DISPUTE_FACT_KEY, scopeKey: DISPUTE_SCOPE_KEY, tier: 'user_declaration', status: 'user_confirmed', value: encodeDisputes(dropped), consentGrantId: <acting adult's profile_intake grant>, captureMethod: 'box_confirm', provenance: { sourceDocumentId: row.documentId } }`.
  - `row.documentId` is the `holding_members` row whose listing was unticked (`holding-member-repository.js:60`). Owner-added rows have no listing (076:53-54), so they never produce a dispute.
  - `dropped` comes only from `keptListed`. `added: ['none']` means "no further conditions" and never touches the listing: a member with listed chips who answers "None" and keeps every chip writes no dispute.
  - When to write: when `dropped` (listed ids minus `keptListed`) is not empty, or when a current dispute row exists and `dropped` is now empty (writes `'none'`, which supersedes the old row). Nothing else writes the key.
  - The repository already checks the person, the `profile_intake` grant (`:105-111`) and the holding (`:112`). The 049 scope trigger accepts a `source_document_id` that is an active document of the household (049 trigger, `RAISE ... active document of its household`), which the listing's own document is. An identical rewrite is a no-op (`:117-119`), so a replayed answer writes nothing.
  - Guardian parity, which `insertFact` lacks: before the write, the setup service calls a new public `declarations.assertMemberWritable({ householdId, adultId, memberId, kind: 'pre_existing_disease' })`. It resolves `role` with `requirePerson(this.households, householdId, adultId, { write: true })` and then calls the existing private check `#member`, exactly as `create()` does (`declaration-repository.js:66-67`, `#member` at `:36-50`). It changes no rule.
  - The write runs inside the setup transaction that already holds `householdLock` (`holding-setup-service.js:429-457`). A nested `transaction()` is a savepoint (`db.js:14`), the same way `declarations.create` runs there today (`:357`).
- Readers that must not see it: every resolver, digest, embed and collate reader keeps only `scopeKey === ''` (`holdings-service.js:225-226`, `:295`, `:332`, `:356`, `memory-service.js:36`, `holding-pipeline-repository.js:452`, `:572`, `:614`), so the row never reaches the facts view, the digest, the embed passages or a model. The intake planner keys slots by key, scope and member and ignores keys outside its catalogue (`intake-questions-service.js:73-80`).

### How it is read (PED rule and chat)
- `src/features/insurance-rules/ped-waiting.js`: the `declaration` input gains `disputedListed: boolean` (default false). Add this check after line 49 and BEFORE the `!listed` branches at lines 50-52:
  - If `listed && disputedListed === true`: compute `days`, the start date and `coveredFrom` as today.
  - If the wait is already served: return the normal listed result (covered either way).
  - Otherwise return `{ ruleResultId, verdict: 'depends', state: 'conflicting', coveredFrom: null, values: Number.isInteger(days) && days >= 0 ? [{ kind: 'duration_days', value: days }] : [], inputs }`.
  - `disputedListed` with `listed` false changes nothing.
- Setup (`holding-setup-service.js`):
  - Dependencies: `loadState` (`:130-177`) also reads `memoryFacts.listCurrent({ householdId, adultId, holdingId, factKeys: [DISPUTE_FACT_KEY], tier: 'user_declaration' })` and keeps only rows with `scopeKey === 'listed'`. `memoryFacts` becomes a required dependency, checked at `:97` and wired at `backend-services.js:244`.
  - Data: each listed machine declaration (`:159-164`) gains `disputedListed: disputes(memberId).has(conditionId)`. `readySummary` passes it to `pedWaitingFor` (`:212-215`).
  - New ready wording, FOR LEGAL REVIEW:
    - Source `listedDisputed: 'listed in your policy, you said it does not apply'` at `:218`.
    - At `:217`, state `conflicting` reads `pedDepends`. With `days` null it is "waiting period depends on what the insurer has on record"; with `days` known it is "if the insurer has it on record, PED wait <days> days".
- Chat member answer (code only, no model):
  - `member-answer.js` `conditionsOf` (`:142-155`) takes `disputes` (Map memberId -> `{ ids: Set, factId }`).
  - A listed raw label counts as disputed when `parseListedConditions(label).ids.some(id => ids.has(id))` (import from `src/features/policy-members/index.js`). This joins the raw labels to setup ids; chat keys `heart` and setup `heart_disease` differ (`member-answer.js:43-51`, `contracts/holding-setup.js:58`).
  - `conditionLine` (`:208-228`) passes `disputedListed` and adds `trace.factIds.add(factId)`, so revocation erases citing threads (`memory-erasure.js:129`).
  - Chat phrase, FOR LEGAL REVIEW. A disputed condition ALWAYS starts with "listed on the policy schedule, but you said it does not apply - ", whatever the PED state, so the dispute is never hidden (also when the wait is served). After the prefix:
    - State `conflicting` adds "if the insurer has it on record, PED wait <days> days", or "waiting period depends on what the insurer has on record" when no days are known.
    - Every other state adds the existing phrase (`:222-224`).
    - The dispute fact id goes into the trace for every disputed line.
    - No "check with the insurer" anywhere.
  - `chat-v1-service.js:858-860` loads the dispute rows through a new `memoryFacts` dependency (signature `:360`, wiring `backend-services.js:208`) inside the existing try. If the load fails, `memberAnswer` is null (`:862`), so the turn never answers without the dispute.
- Chat memory lines that print listings today, `compose.js:216-217` (fed by `household-memory-service.js:124`) and `memory-document.js:220`: a disputed listed label is printed as `<label> (listed in the schedule; you said it does not apply)`, never as a plain condition. FOR LEGAL REVIEW.
  - Source of the dispute rows: both `createHouseholdMemoryService` and `createMemoryDocumentService` get a new required `memoryFacts` dependency, wired at `backend-services.js:238` and `:253`.
  - Where the join runs: in the service layer, never in a feature. A new pure helper `src/backend/services/listed-disputes-join.js` exports `disputesByMember(facts)` (returns Map memberId -> `{ ids, factId }`, scope `listed` rows only) and `isDisputedLabel(label, ids)` (`parseListedConditions(label).ids.some(id => ids.has(id))`). `member-answer.js`, `household-memory-service.js` and `memory-document.js` use it.
  - `household-memory-service.js:124` passes `disputedConditions` (labels) next to `listedConditions`; `compose.js` only prints them.
  - The memory-document prose pass (`memory-document.js:288-315`, model call behind `POLICY_DOC_PROSE_ENABLED`) must never send a people line that carries a dispute. The deterministic render keeps that line.

### Erasure path (all existing; nothing new to add)
- `profile_intake` revoke: `memory-erasure.js:121-122` (facts and conflicts), `:129` (threads citing the fact id), `:136` (delete).
- Member removal: `:147-152`, plus FK cascade 049:35.
- Document withdrawal: `:80`, `:105`, because `source_document_id` is set.
- Holding erase: FK cascade 049:33 and `:108`.
- Household: `:56`.
- Accepted gap: `unlinkDocument` (`holding-pipeline-repository.js:150-165`) keeps user rows by design, so a dispute of an unlinked reading stays. It is inert because no listing matches, and every erasure path above still removes it.

### Tests (names pinned; all synthetic L1)
- **Write** (`tests/holding-setup-v2-rm24.test.mjs`):
  - Unticking a listed id writes exactly one current row with key `listed_condition_disputed`, scope `listed`, tier `user_declaration`, `capture_method` `box_confirm`, the member, the holding and `source_document_id`.
  - `value_enc` starts with `enc2.` and the raw column holds no condition id.
  - `holding_members.listed_conditions_enc` is byte-identical before and after. No `member_declarations` row is created or deleted for a dropped listed id.
  - Replaying the same answer writes nothing. Re-ticking writes `'none'` and supersedes. Loop every `CONDITIONS` value plus `other`.
- **Read in PED rule** (`tests/ped-waiting-rule.test.mjs`):
  - listed + disputed + waiting gives `conflicting` / `depends` / `coveredFrom` null / duration only.
  - listed + disputed + served deep-equals the undisputed result.
  - listed + disputed with no `waiting_ped` gives `conflicting` with `values` empty.
  - Not listed + `disputedListed` deep-equals the result without the flag, for `declaredToInsurer` true, false and null.
  - Every existing case is unchanged.
- **Ready summary and chat**: `tests/holding-setup-v2-rm24.test.mjs` (ready line uses `listedDisputed` and `pedDepends`). `tests/chat-member-answers.test.mjs`:
  - The disputed prefix appears for every `CONDITIONS` id plus `other`, in both the `conflicting` and the `served` state. The raw printed labels are taken from the lexicon, never from `CONDITION_LABELS`: `diabetes`, `hypertension`, `heart`, `thyroid`, `asthma`, `kidney`, `cancer`, `depression`, and `synthetic rare condition` for `other` (`condition-lexicon.js:7-16`). `CONDITION_LABELS.mental_health` ("Mental health") parses to `other`.
  - The `not_declared` state is still answered.
  - The trace holds the dispute fact id.
  - A thrown dispute load gives `memberAnswer` null.
- **Chat memory lines**: `tests/household-memory-compose.test.mjs` and `tests/memory-document.test.mjs` show a disputed listed label with the suffix and never as a plain condition.
- **Erasure on revoke** (`tests/holding-setup-v2-rm24.test.mjs`):
  - Revoking the `profile_intake` grant leaves 0 dispute rows and 0 chat threads whose trace cites the fact.
  - Member removal, document withdrawal and household erasure each leave 0 rows.
  - The listed reading is gone only when its own document or holding goes.
- **Ownership** (`tests/tenant-isolation-matrix.test.mjs`): a foreign-household token or a non-owner POSTing `declared_conditions` gets 404 `HOLDING_NOT_FOUND` (as check 4), with 0 dispute rows. In `tests/holding-setup-v2-rm24.test.mjs`:
  - The owner unticks a listed chip for a member who is another active adult (`adult_user_id` set, not `invited`). The answer gets the same 403 `MEMBER_PROTECTED` an added chip gets today (`declaration-repository.js:39-42`), with 0 rows.
  - Another adult's grant id in the body never becomes the row's grant.
- **No model sees step-5 (or dispute) data** (`tests/chat-family-pipeline.test.mjs`, extending the stub pipeline assertion):
  - Setup: seed a step-5 declaration (`declared_to_insurer=false`, synthetic label) and a dispute row.
  - Run a chat turn and the embed pass with stub gateway and embedder that record every request body.
  - Pass only if no body contains the step-5 label, the string `listed_condition_disputed`, or the dispute suffix text.
  - Also run it once with `POLICY_DOC_PROSE_ENABLED=true` and the memory-document prose stub; the same rule applies to its bodies.
- **Registry** (run, no edits expected): `tests/policy-facts-registry.test.mjs`, `tests/fact-answer-phrases.test.mjs`, `tests/chat-answer-fact-lines.test.mjs`.
- **Logger**: setup and chat events carry no condition id, no `otherLabel` and no dispute text (extend the existing check 7 logger test).

### Supersedes in this file
- Check 5, "dropped listed goes through the conflict path": replaced by the store above. The STOP is lifted.
- Owned files T3: T2 files plus `.env.example`, plus these:
  - `src/contracts/policy-facts.js`
  - `src/features/insurance-rules/fact-answer-phrases.js`
  - `src/features/insurance-rules/ped-waiting.js`
  - `src/features/holding-setup/listed-disputes.js` (new) and `src/features/holding-setup/index.js`
  - `src/backend/repositories/declaration-repository.js` (`assertMemberWritable` only)
  - `src/backend/services/backend-services.js` (wiring at `:208`, `:238`, `:244` and `:253` only)
  - `src/backend/services/member-answer.js`, `src/backend/services/chat-v1-service.js` (`:360`, `:855-862` only)
  - `src/backend/services/household-memory-service.js`, `src/features/household-memory/compose.js`, `src/backend/services/memory-document.js`, `src/backend/services/listed-disputes-join.js` (new)
  - Every test that constructs `createHoldingSetupService`, `createChatV1Service`, `createHouseholdMemoryService` or `createMemoryDocumentService` directly (`grep -lE "create(HoldingSetup|ChatV1|HouseholdMemory|MemoryDocument)Service" tests`)
  - The tests named above
- Check 8 fence: the diff may list exactly the owned files above; the grep set in check 8 adds `member-answer|household-memory|memory-document|policy-facts|fact-answer|chat-v1-service|declaration-repository`.
- "No migration, no new table, no schema change in any of T1-T3" still holds.
- Roadmap row RM2.4 (`docs/exec-plans/active/roadmap-2026-12.md:291`) is stale on "through the existing own-document-versus-declaration conflict path (`collate.js`, `memory_conflicts`)". The coordinator updates it; this addendum is the source.

### Task
- [ ] T3 setup v2 with listed-chip disagreement | holding-setup + insurance-rules + chat member answer | files above | Sonnet build + Opus review (consent and health)

### Risks
- An old reader added later that reads every `user_declaration` row without the `scopeKey === ''` filter would see the row. The ids are sealed, but its meaning could be misread. Mitigation: the chat-family-pipeline assertion above.
- `memberScope` is informational only; nothing enforces it.
- The `'none'` sentinel is a closed word; `disputedIdsOf` treats any id outside `CONDITIONS` or `other` as absent (fail closed to "no dispute" only for junk; real ids always parse).
- Wording and the decision to store a family member's "does not apply" statement, children included: FOR LEGAL REVIEW.
