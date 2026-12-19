# Plan I504: autofill declared pre-existing conditions from the schedule, and let the owner review them after setup

Status: design, not built. Base: backend `origin/main` 21498b62, frontend `origin/main` (fetched 2026-12-19).
Evals: `docs/build/evals/I504-ped-autofill.md` (rows E1-E40).
Synthetic data only. Names such as ANITA RAO and VIKRAM RAO, and conditions such as Glimmerosis, Fernitis and Zarvox Syndrome, are made up.

## Outcome

When a schedule prints declared pre-existing diseases (PEDs), the setup "declared conditions" step shows them as ticked chips for the right member, with one chip per printed item. The owner can keep or untick each chip, and add conditions of their own. The owner can open the step again after answering it. A later re-read of the same document that finds new listed items opens the step again for that member. No model call and no new OCR run is involved.

Non-goals: changes to the CONDITIONS enum, model extraction, any change to the people step, OCR changes, deleting the owner's own declarations from the setup step (`/covers/declarations` already handles that), and a multi-policy view.

## Layout being targeted (from the brief, synthetic)

- Page 4 has a "Special Conditions/ Exclusions" table. Its headers are: `Plan/Add On name | Name of Insured Person | Exclusion/Exclusion Wavier ** | Loading Reason | Special Condition / Declared Pre-existing Disease`. The header can wrap over 2 rows. A row reads `<plan> <NAME> Pre Existing Disease Loading:<Condition>`. Plan names can wrap onto a stub row (`OptimaSecurePlu` / `s`). Only members with a condition have a row.
- Page 9 has "Annexures": `Member Name : <NAME>`, `Health Condition : Pre Existing Disease`, `Health Conditions Elaboration`, `ICD CODE Description`, then a run of N ICD codes, then a run of N descriptions.
- OPEN (probe skipped): production OCR comes as provider blocks. Whether page 4 arrives as a `table` block or as text lines, and which cell holds the condition word, is not confirmed. This design handles all three shapes (table with a 1-row header, table with a wrapped header, text lines).

## Root cause per gap (file:line on backend origin/main unless marked FE)

### Gap 1: the page 4 table adds nothing

BLOCKED_WORDS (`src/features/policy-members/extract-members.js:52`) is **not** the cause, because no header word is a party word. The table has a name header ("Name of Insured Person" is in NAME_LABELS at `:49`, kind name, insured) and a PED header ("... Declared Pre-existing Disease" becomes kind `ped` at `:72-73`). It has no relation header, so `processTable` finds no spec (`:411-414`) and falls through to `readMedicalTable` (`:389-404`). That path can still lose the rows in four ways:

- (a) **Wrapped header.** `readMedicalTable` runs `specFromRow` on one row at a time (`:390-392`). With the header split over two rows, "Declared Pre-" and "existing Disease" sit in different rows. No row holds the `pre existing` label, `spec.ped` stays null, and the table is skipped (`:449` returns false, and `readLabelFirstTable` at `:338` also needs a relation).
- (b) **Condition in the wrong column.** The printed text `Pre Existing Disease Loading:<X>` belongs to the "Loading Reason" column. `readMedicalTable` reads only `cells[spec.ped]` (`:398`), so when the declared-PED cell is empty, `pedText` is `''` and nothing is listed.
- (c) **Text lines.** If the block is text lines, `processLine` (`:516-517`) splits on the colon. The key `"<plan> <NAME> Pre Existing Disease Loading"` is kind `ped` (`:72`), but `kvRecord` is null, so `:506` writes nothing.
- (d) **Only one row per member.** Matching uses `!row.pedMatched` and `!target.pedText` (`:557-560`), so a member printed on two PED rows keeps only the first.

The name match itself is sound: `nameKey` lowercases (`:43`, `:218`), and the uppercase printed name matches the member read from the member table (`:559`).

### Gap 2: the "Loading:" prefix

`parseListedConditions` (`src/features/policy-members/condition-lexicon.js:27-41`) splits only on `, ; \n and / & +` (`:32`). The whole string `Pre Existing Disease Loading:Glimmerosis` becomes one raw item mapped to `other` (`:38`), and the chip would show the prefix. A bare `Pre Existing Disease` cell (the annexure "Health Condition" value, or a misread cell) would also become an `other` item, because NO_CONDITION (`:18`) does not hold it.

### Gap 3: the page 9 annexure is not read

`Member Name : X` opens a kv record (`:500-504`, NAME_LABELS `member name`), but the record has no relation, so it is dropped at `:534-536`. No code in the extractor recognises ICD codes or the "ICD CODE Description" heading. Each code line falls to `:521` (`section = null`). The annexure correctly adds no member, and it also attaches nothing.

### Gap 4: several `other` items collapse into one bare chip

- The extractor returns de-duplicated `ids` (`condition-lexicon.js:39`), so 3 unknown conditions become `ids: ['other']` plus `raw: [3 items]`.
- The setup service emits one machine declaration per id (`src/backend/services/holding-setup-service.js:210-216`). It labels the `other` one only when `listedRaw.length === 1` (`:212`), so 2 or more unknown items give one chip with the generic "Other" label.
- The machine keys listed chips and `keptListed` by `conditionId` (`src/features/holding-setup/index.js:122`, `:252-254`).
- Disputes are keyed by id: `encodeDisputes` keeps only CONDITIONS ids (`src/features/holding-setup/listed-disputes.js:15-20`), and `isDisputedLabel` matches through `parseListedConditions(label).ids` (`src/backend/services/listed-disputes-join.js:26-29`), so disputing `other` disputes every unknown item.
- FE: chips are keyed by `conditionId` (`src/components/covers/setup/ConditionCards.tsx:30,56,63`). The zod schema pins `listed[].conditionId` to the enum and `keptListed` to `z.array(condition)` (`src/adapters/setup-contract.ts:96,186`).

### Gap 5: an answered member never sees the step again

- `membersNeedingConditions` drops rows that have `conditionsAnsweredAt` (`src/features/holding-setup/index.js:32-34`). `nextStep` (`:47`) and `normaliseDeclared` (`:245`) use the same filter.
- No code clears `conditions_answered_at`. Only `markSetupAnswered` sets it (`src/backend/repositories/holding-member-repository.js:279-292`).
- `setupRevision` is a sum of counts (`index.js:56-61`). Clearing an answer would lower it and could repeat an older revision, which breaks the `ifMatch` stale check (`:309`).

### Gap 6: a free re-derive exists, but it cannot change confirmed rows

- `createHoldingMembersService().refresh({householdId, holdingId})` (`src/backend/services/holding-members-service.js:53-101`) re-reads the stored OCR pages through the stored-pages reader. It makes no OCR or model call (`:8`). It checks the reading grant (`:69`) and writes through `replaceRead`. Its only caller is collate (`src/backend/services/holdings-service.js:262`). No route or script calls it.
- `replaceRead` never updates a decided row: `if (existing && existing.state !== 'read') { rows.push(...); continue; }` (`holding-member-repository.js:143`, documented at `:85-86`). All 3 production rows are `confirmed`, so even after the extractor fix a refresh would leave `listed_conditions_enc` NULL.

## Pinned decisions

- **D1, page 4 in `readMedicalTable`** (extract-members.js only):
  - (i) Header merge. If no single row among the first 3 gives `spec.ped !== null` together with (`spec.name` or `spec.number`), try each pair of rows `(h, h+1)` within the first 3, joined cell by cell (`[a, b].filter(Boolean).join(' ')`). This is allowed only when both rows have the same cell count and the name cell of row `h+1` fails `looksLikeName` or is empty. The merged header is used only for `readMedicalTable`, never for `processTable` member specs. Data rows start at `h+2`.
  - (ii) Loading column. Inside `readMedicalTable` only, a header cell whose normalised text contains `loading` is the loading column. For each data row, `pedText` = the PED cell after `stripPedPrefix`, if that is non-empty and not generic. Otherwise it is the loading cell, but only when `PED_LOADING_LINE` (below) matches it, and then with `stripPedPrefix` applied. The Exclusion column is never read.
  - (iii) Stub rows. A row whose name cell fails `looksLikeName` is skipped. This is already true in effect, because `nameKey('')` is falsy and no member number is printed.
  - (iv) Multiple rows. Medical entries with the same `nameKey` (or member number) are joined with `'; '` before matching. The existing rule stays: a member-table `pedText` wins (`:560` `!target.pedText` is unchanged).
- **D2, page 4 as text lines.** In `processKeyValue` (`:468`), when there is no kvRecord and `PED_LOADING_LINE.test(key + ':')` holds, push `{ keyText: key, value }` to a new `pedLines` array. Do not change `section` or `kvRecord`. After the merge at `:552`, attach each `pedLines` entry to the one member whose `nameKey(printedName)` (at least 2 words) appears as a whole-word run inside `normalizeLabel(keyText)` before the words `pre existing`. Zero or 2+ matching members means it is dropped. It is appended to `pedText` with `'; '`.
- **D3, pinned regexes** (all in condition-lexicon.js, run against the eval rows by the architect):
  - `PED_PREFIX = /^\s*(?:pre[\s-]?existing\s+(?:disease|illness|condition)s?\s*)?(?:loading|special\s+condition)\s*[:：-]\s*/i`. `stripPedPrefix(text)` removes it once, per split item, inside `parseListedConditions`.
  - `PED_LOADING_LINE = /pre[\s-]?existing\s+(?:disease|illness|condition)s?\s+loading\s*[:：]/i`.
  - Exclusion is deliberately not in the prefix: an exclusion is not a declared condition.
  - `GENERIC_PED` = `{'pre existing disease','pre existing diseases','pre existing illness','pre existing condition','ped','loading'}` (after `normalize`) is treated like NO_CONDITION for one item.
- **D4, page 9 annexure.**
  - New pure file `src/features/policy-members/annexure-conditions.js` exporting `readAnnexureConditions(pages) -> [{ nameKey, details: [{ code, text }] }]`. It reads only non-table text lines, in page order.
  - State machine:
    1. A `Member Name : X` line starts a record.
    2. `Health Condition : <v>` marks it PED only if `v` normalises to a GENERIC_PED phrase.
    3. A line normalising to `icd code description` (or `icd code`, then `description` on the next line) opens collection.
    4. Lines matching `ICD = /^[A-Z]\d{2}(?:\.[0-9A-Z]{1,4})?$/` are codes.
    5. Then up to N following non-code, non-colon lines are descriptions.
    6. The record closes at the next `Member Name`, a line with a colon, or after N descriptions.
  - Codes and descriptions are paired only when the counts are equal. Otherwise codes are kept with `text: ''`, so nothing is misaligned. The record is used only when it is marked PED.
  - It is called from `extractInsuredMembers` after the merge and attached by `nameKey` equality. It never adds a member, and the existing member logic is unchanged.
- **D5, policy for labels and the enum** (CONDITIONS unchanged):
  - The page 4 condition words are the listed items (`raw`). Each unknown word is its own chip, labelled with the printed word after prefix stripping.
  - The page 9 ICD lines are extra detail (`listedConditions.details`, max 20, `code` up to 8 characters, `text` up to 160) and never their own chip when the member has a page 4 item.
  - If the member has no page 4 item but has a PED annexure record, each annexure description (or code if the description is empty) becomes a raw item. The annexure explicitly says "Pre Existing Disease", so this is a document reading.
  - Listed items stay `listed: true, declaredToInsurer: null`, as today.
- **D6, per-item chip keys.**
  - A listed item key is the condition id for a known id (de-duplicated, as today). For an unknown item it is `other:<slug>`, where `slug = normalize(item).slice(0, 40).trim()` and the key is validated by `OTHER_KEY = /^other:[a-z0-9][a-z0-9 ]{0,39}$/`.
  - The service gets each raw item's ids again by calling `parseListedConditions(item)` per item. There is no change to the stored `{ids, raw}` shape apart from the optional `details`.
  - The view item `listed[]` gains `key`, `kept` (`!disputed`), and an optional `detail` list on the member item (`listedDetail`).
  - `keptListed` accepts keys.
  - `encodeDisputes` and `disputedIdsOf` accept CONDITIONS ids plus `OTHER_KEY` matches. The value is sealed (it is a memory-fact value), and `scope_key` stays `'listed'`.
  - `isDisputedLabel(label, ids)` is true if the label's own `other:<slug>` key is in ids, or (legacy) any parsed known id is in ids, or (legacy) `'other'` is in ids and the label parses to `other`.
- **D7, review path: reopen the setup step** (rejected alternative: `/covers/declarations`).
  - New backend route `POST /api/v1/holdings/{id}/setup/reopen`, body `{ rowId, ifMatch }`. It needs a bearer owner, a household ownership check, `ifMatch === setupRevision`, and the row to be `confirmed` with `conditionsAnsweredAt` set. Otherwise it returns `SETUP_STEP_INVALID` or a revision conflict using the existing codes.
  - New repository method `reopenConditions({householdId, adultId, holdingId, rowId})` sets `conditions_answered_at = NULL, revision = revision + 1` under the household lock. It writes no consent, because no data is collected.
  - `setupRevision` adds the sum of `member.revision` (the repo row revision is monotonic). `loadState` passes `revision` through. A reopen therefore never repeats an older revision.
  - Pre-fill: listed chips start ticked unless they are disputed (`kept`). The member's own declarations are shown as `alreadyTold: [{conditionId, label}]` (read-only, with a link to `/covers/declarations` for edits and deletes). Own known ids are not offered again as chips.
  - The FE ReadySummary gets a "Review conditions" action per member line.
  - Why not `/covers/declarations`: listed readings and dispute writes live only in `applyDeclared` (`holding-setup-service.js:394-406`). A second writer would split one decision across two surfaces and two validators. The step already validates `keptListed`, `added`, `none` and `notSure` (`index.js:243-269`).
- **D8, a re-read updates confirmed rows' readings and auto-reopens.**
  - In `replaceRead`, a decided row (`state !== 'read'`) whose printed person is the same (`samePrintedPerson`, `:44-48`) and whose newly read `listedConditions` differs from the stored one updates **only** `listed_conditions_enc` (sealed through `sealJson`, AAD unchanged), plus `conditions_answered_at = NULL` and `revision + 1`.
  - Fail-safe: a new reading with `listedConditions === null`, or with fewer raw items, never replaces a stored non-empty listing on a decided row.
  - `state`, `member_id`, `relation_to_owner`, `insured_since_enc`, `age_band_enc` and `insurer_check_answered_at` are never touched. The doc comment at `:85-87` is updated to match.
  - Erasure is unchanged: same column, same table. Revocation already erases the rows.
- **D9, re-derive** is an owner-gated main-thread op, not a builder task. After T1-T3 are merged and deployed, call `holdingMembers.refresh({ householdId, holdingId })` once on the API host for the one test household. Print only `{status, documents, written, removed, skipped}`. It is free: stored pages, no OCR, no model. It needs an owner go (it is a production data write).
- **D10, no new table and no migration.** `details` lives inside the existing sealed `listed_conditions_enc` JSON. `checkReadMember` (`:34`) gains an optional `details` check (array of up to 20 `{code: /^[A-Z]\d{2}(\.[0-9A-Z]{1,4})?$/, text: string up to 160}`).

## Fit and alignment

| Invariant | How this plan keeps it |
| --- | --- |
| Household ownership on every read and write | The reopen route uses the existing owner check (`#owner(..., {write:true})`, as in `markSetupAnswered` `:286`). |
| Model output only extracted_unverified | No model call. Listed items are document readings with `declaredToInsurer: null`. |
| Consent re-checked before commit | `replaceRead` re-checks the reading grant inside the transaction (`:109-111`) and is unchanged. Reopen collects nothing. |
| Revocation erases derived data | Same sealed column; the existing erasure path applies. Dispute facts stay memory facts. |
| Sealed columns, never searched in SQL | `details` and `listed` stay inside `listed_conditions_enc`. The `other:<slug>` keys sit only in the sealed dispute value and in request bodies, never in `scope_key`. |
| No new table | Yes, so no RLS change is needed. |
| Logs | Events stay count-only. No name, condition word or code appears in any log. |
| CONDITIONS enum | Unchanged. |

## Task split

The EVALS for each task are every test importing the changed modules. Recompute the list at build time with the grep shown, take the union, and run the saved list. The counts below were measured on origin/main 21498b62. In zsh run `node --test ${=L}` with `REQUIRE_POSTGRES=1` and `TEST_DATABASE_URL` pinned. Never `npm test` or verify.sh. Leave no background process.

- [ ] T1 Extractor: page 4 header merge, loading column, text-line rows, prefix strip, generic PED, page 9 annexure details | policy-members | `src/features/policy-members/extract-members.js`, `src/features/policy-members/condition-lexicon.js`, `src/features/policy-members/annexure-conditions.js` (new), `src/features/policy-members/index.js`, `src/backend/services/holding-members-service.js` (`:76` map `details`), `tests/policy-members-extract.test.mjs`, `tests/fixtures/policy-members/party-guard-corpus.json` (read-only, must not change) | Sonnet
  - Change: D1, D2, D3, D4, D5. Member output adds `listedConditionsDetails`. `holding-members-service.js:76` writes `{ids, raw, details?}`, capped by `cappedItems`.
  - EVALS: `git grep -l -E "policy-members/|condition-lexicon|extract-members|holding-members-service|holding-member-repository" origin/main -- 'tests/*.test.mjs'` gives 23 files: chat-family-pipeline, chat-member-answers, chat-no-call-insurer-rm45, chat-ped-context-s7, chat-r3-fixes, chat-show-contact-i362, chat-stage-elapsed-rm45, claim-inputs-service, cover-profile-route, fe-contract-fixtures, holding-members-pipeline, holding-members-store, holding-setup-contract-rm26, holding-setup-display-text-onb, holding-setup-jobs-rm22, holding-setup-routes, holding-setup-v2-rm24, holdings-memory, memory-document, policy-members-extract, policy-members-match, review-accuracy-2026-12, setup-consent-scope-i358. Also add eval rows E1-E18 and E33-E36 to `tests/policy-members-extract.test.mjs`.
  - FENCE: no edit to classifyLabel or specFromRow member logic, BLOCKED_WORDS, or the `processTable` steps 1-8.
- [ ] T2 Repository: `details` validation, D8 decided-row listing refresh with auto-reopen, `reopenConditions` | backend repositories | `src/backend/repositories/holding-member-repository.js`, `tests/holding-members-store.test.mjs` | Sonnet
  - EVALS: `git grep -l -E "holding-member-repository|HoldingMemberRepository|holding-members-service" origin/main -- 'tests/*.test.mjs'` gives 20 files (the T1 list minus policy-members-extract, policy-members-match and review-accuracy-2026-12). Add rows E23-E28.
  - FENCE: no SQL search on sealed columns, no new column, no migration.
- [ ] T3 Setup machine, service, disputes, route | holding-setup | `src/features/holding-setup/index.js`, `src/features/holding-setup/listed-disputes.js`, `src/backend/services/listed-disputes-join.js`, `src/backend/services/holding-setup-service.js`, `src/server/routes/holding-setup-routes.js`, `src/contracts/holding-setup.js` (wording `reviewLabel`, `alreadyToldLabel`, marked FOR LEGAL REVIEW), `tests/fixtures/fe-contract/holding-setup/v2/declared-conditions.json`, `tests/fixtures/fe-contract/holding-setup/v2/ready.json`, `tests/holding-setup-machine.test.mjs`, `tests/holding-setup-routes.test.mjs` | Sonnet
  - Change: D6, D7.
  - The new route joins every closed registry. Before editing, the builder greps `rg -n "setup/answers" src tests scripts` and adds `setup/reopen` wherever `setup/answers` is listed (route-word sets, rate-limit maps, logger allow-lists, error-code lists, `tests/p1a-error-codes.test.mjs`).
  - EVALS: `git grep -l -E "holding-setup|listed-disputes|holding-setup-service|holding-setup-routes|listed-disputes-join|ped-context|member-answer|memory-document|household-memory-service" origin/main -- 'tests/*.test.mjs'`. The base list (first 4 patterns) is 18 files: ask-first-heldout-694, chat-member-answers, claim-answers-store, claim-inputs-map, claim-inputs-service, fe-contract-fixtures, holding-cashless-route, holding-cover-kind, holding-setup-contract-rm26, holding-setup-display-text-onb, holding-setup-jobs-rm22, holding-setup-machine, holding-setup-routes, holding-setup-v2-rm24, intake-answer-grant-rm25, p1a-error-codes, ped-context-s7, setup-consent-scope-i358. The dispute-reader patterns widen it, so take the union at build time. Add rows E19-E22 and E29-E32.
  - FENCE: no edit to consent purposes or scopes, no change to `applyOther` semantics, no change to the CONDITIONS enum.
- [ ] T4 Frontend counterpart | Knowvia Frontend | `src/adapters/setup-contract.ts` (`listed[]` gains `key` and `kept`, member `listedDetail` and `alreadyTold`, `keptListed` becomes `z.array(z.union([condition, otherKey]))`), `src/components/covers/setup/ConditionCards.tsx` (keyed by `key`, initial kept = `listed.filter(l => l.kept)`, detail line, alreadyTold list plus link), `src/components/covers/setup/ReadySummary.tsx` ("Review conditions" per member), `src/components/covers/setup/SetupSteps.tsx` (calls reopen then refetches), `src/server/backend/setup.ts` (`reopenSetup`), `src/app/api/app/covers/holdings/[id]/setup/reopen/route.ts` (new BFF POST), `src/adapters/mock/fixtures/holding-setup/v1/*.json` (declared-conditions plus ready, with 2 `other:` items using invented names) | Sonnet
  - EVALS: `git grep -l -E "setup-contract|ConditionCards|SetupSteps|ReadySummary|server/backend/setup|holding-setup|DeclarationsView" origin/main -- tests` gives 14 files: adapters/setup-adapter, adapters/setup-contract, adapters/setup-dto-allowlist, components/chat-setup-gate, components/declarations-field-errors, components/money-actions, components/remaining-states-112, components/setup-fixes-146, components/setup-rm3, components/setup-steps, components/today-focal, lib/pick-focal, server/covers-bff, server/setup-bff. Run the whole vitest suite before push (build lesson A5). Add rows E37-E40.
  - FENCE: frontend repo on a fresh branch from origin/main. Never check out the stale local branch.

Order: T1, then T2, then T3 (needs T2 for `revision` and `reopenConditions`), then T4 (needs the T3 fixture shape). Then D9 as a main-thread op with owner go.

## Rollback

Each task is a separate PR. D8 changes stored readings only on re-read. A revert of T2 restores "decided rows untouched", and readings already written stay valid `{ids, raw, details?}` JSON. Older readers ignore `details`, because `checkReadMember` only gains an optional key.

## OPEN

1. Production page 4 shape (table or lines, which column holds the word): the probe was skipped. D1 and D2 cover all three shapes. Confirm after D9 by checking the outcome counts only.
2. D9 re-derive on production needs an owner go after deploy.
3. The legal-review wording for "Review conditions" and "Already told us" strings is marked FOR LEGAL REVIEW. It does not block.
