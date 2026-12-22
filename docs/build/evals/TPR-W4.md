# TPR-W4 evals: S2 holding record behind POLICY_RECORD_ENABLED

Source: W4-spec.md sections 1-8 and W4-pins.md P1-P18 (pins win). Synthetic values only. Row ids are the spec's own ids.
Row file mapping follows the spec header: R* and K4 in policy-record-build; S*, C1-C6, K2 in holding-record-scopes; C7 in postgres-triggers; C8 and E* in holdings-memory; K1, K3 in the registry tests.

Command legend (exact forms, nothing else is used):
- PB = `node --test tests/policy-record-build.test.mjs`
- HRS = `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test tests/holding-record-scopes.test.mjs`
- HM = `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test tests/holdings-memory.test.mjs`
- TRG = `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test tests/postgres-triggers.test.mjs`
- PTC = `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test tests/policy-terms-contract.test.mjs`
- CQ = `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test tests/claim-questions.test.mjs`

Every row passes only if the named test row for that id exists, runs (not skipped), and passes; the command exits 0 with no "TEST_DATABASE_URL is not set" line.

Base schedule (own-document readings): `sum_insured/''` Rs 5,00,000; `copay_percent/''` 10%; `sub_limit/cataract` Rs 40,000; `sub_limit/cardiac` Rs 1,00,000; `waiting_specific/hernia` 730 days; `ncb_tier/year_2` 10%; `member_age/member_1` 41; `member_age/member_2` 38. Household also has claim answer (`claim_priority`, scope `claim`, user) and listed dispute (`listed_condition_disputed`, scope `listed`, user).

## 1. Registry (K)

| id | input | expected | command |
| --- | --- | --- | --- |
| K1 | the fact key list | 95 keys; last four in order `plan_variant` (text), `addons_opted` (text), `addons_section_read` (yes/no), `si_basis` (`individual`/`floater`); `claim_cashless_here` still index 90 (position 91); first 91 keys unchanged in name and order; each new key in family `holding`, maps to no term key (pin P1: they are `memory()` keys, `fact-types.js` untouched) | PTC and CQ |
| K2 | holding with no reading of the four new keys, flag off and flag on | facts view "not yet known" list equals the pre-W4 list (75 keys minus keys the holding has), never names the four new keys; policy memory document lists no new "unknown" label | HRS |
| K3 | each new key | one-line statement, no question mark: `Plan variant`, `Add-ons bought`, `Add-on section read in full`, `Sum insured basis`; each marked for legal review | CQ |
| K4 | allow-list of spec section 2, every example per key | allowed accepted: `sub_limit` cataract/cardiac/knee_replacement; `waiting_specific` hernia/specific_diseases; `clause_exclusion` excl08/war; `member_age` `''`; `ncb_tier` year_2; `sum_insured` `''`. Refused: `sub_limit` xyz_procedure/ravi/diabetes; `waiting_specific` diabetes/asthma; `clause_exclusion` excl01/excl02/excl03/excl19/cosmetic; `member_age` member_1/member_2/member_50/member_0/member_77/member_a/ravi (P3: any non-empty scope refused); `ncb_tier` year_0/year_x; `sum_insured` foo. Also all 8 sub_limit categories, all listed sub_limit words, all waiting_specific words, excl04..excl18, and year_1..year_50 accepted | PB |

## 2. Collate (S), flag both ways

| id | input | expected | command |
| --- | --- | --- | --- |
| S1 | flag unset, base schedule, collate | stored: `sum_insured` and `copay_percent` at `''` only, each `own_pdf` `extracted_unverified` with printed value; no scoped stored reading; same as base | HRS |
| S2 | flag `false`, `TRUE`, `1`, ` true` (one run each), base schedule | each exactly S1 (only exact `true` is on) | HRS |
| S3 | flag off, on, off; three collates of base schedule | `sum_insured` and `copay_percent` keep identity and value through all three; run 2 adds the four scoped readings of S4 and no `member_age`; run 3 writes nothing, removes nothing | HRS |
| S4 | flag on, base schedule | stored = S1 plus `sub_limit/cataract` Rs 40,000, `sub_limit/cardiac` Rs 1,00,000, `waiting_specific/hernia` 730 days, `ncb_tier/year_2` 10%, each `own_pdf` `extracted_unverified`; no `member_age` at any scope; `scopesDropped: 2` | HRS |
| S5 | on; base schedule plus `waiting_specific/diabetes` 90 days, `sub_limit/xyz_procedure` Rs 10,000, `member_age/member_77` 30, `sum_insured/foo` Rs 1 | none of the four stored; `scopesDropped: 6`; S4 readings stored as in S4 | HRS |
| S6 | on; S4 then build record from stored readings, members, no product terms | schedule holds `sub_limit/cataract` -> `sublimit.ophthalmic`, `sub_limit/cardiac` -> `sublimit.cardiac`, `waiting_specific/hernia` -> `wait.specific.hernia`, `ncb_tier/year_2` -> `cover.bonus`; no `member_age` entry at any non-empty scope; member ages only as members' age bands | HRS |
| S7 | on; S6 | record's unscoped entries with status `extracted_unverified`/`user_confirmed`/`reviewed_reference` equal chat's fact list for the holding (same key, status, value, source) | HRS |
| S8 | on; two own readings `sub_limit/cataract` from one schedule (positions 0 and 1) Rs 40,000 and Rs 50,000 | one stored reading `sub_limit/cataract` status `conflicting`, both values as alternatives; no conflict record; holding status unchanged | HRS |
| S9 | on; `sub_limit/cataract` Rs 40,000 and `sub_limit/cardiac` Rs 1,00,000 | two separate stored readings, no conflict | HRS |
| S10 | on; S4 then collate again, same schedule | nothing written, retired, opened or closed | HRS |
| S11 | on; S4, then `waiting_specific/hernia` replaced by newer reading of same document (old marked superseded), collate | `waiting_specific/hernia` no longer current; all other stored readings keep identity | HRS |
| S12 | on; S4 and S11 | claim answer and listed dispute keep identity and stay current through every collate | HRS |
| S13 | base schedule plus typed declaration `sum_insured` Rs 4,00,000 (unscoped conflict both runs); flag-on run also writes C2 scoped conflicts after collate; compare views vs flag-off collate on a fresh copy | identical: facts view (facts and not-yet-known list), dashboard summary, cover profile inputs, renewal date, conflicts view, pending-conflict list and count read by chat and holding status, holding status, chat fact list, digest input and fingerprint. Scoped readings and scoped conflict appear in none | HRS |
| S14 | base schedule, flag on then off | result has `scopesDropped` only when flag on; flag off result has exactly the pre-W4 fields | HRS |

## 3. Record, pure (R)

| id | input | expected | command |
| --- | --- | --- | --- |
| R1 | the 11-reading worked example (includes `ncb_tier/year_2`, dropped `member_age/member_1`, `conflicting` `sub_limit/cardiac`; 1 member, 1 product term) | no `member_age` entry; `counts.scopesDropped` = 1; the scoped entries the spec names present (`ncb_tier/year_2` -> `cover.bonus`, `sub_limit/cardiac` status `conflicting`); output deep-equals the worked example. Full fixture: worked example in W4-design.md section 4 C7, copied by the builder into the test | PB |
| R2 | R1 input built twice | deep-equal outputs; caller's input objects unchanged (deep-equal to a pre-build clone) and not frozen afterwards | PB |
| R3 | R1 output | every object and array frozen (`Object.isFrozen` recursively); assigning any field fails | PB |
| R4 | readings `claim_priority/claim`, `listed_condition_disputed/listed`, `declared_ped/conditions` | none in schedule; `counts.declarationSkipped` = 3 | PB |
| R5 | reading with key `not_a_key` | not in schedule; `counts.unknownKeySkipped` = 1 | PB |
| R6 | reading with no scope field; reading with source `other` | neither in schedule; `counts.malformedRows` = 2 | PB |
| R7 | two own `sum_insured/''` readings, ids `hmf-b` (Rs 2) and `hmf-a` (Rs 1) | schedule uses `hmf-a` (Rs 1); `counts.duplicateRows` = 1 | PB |
| R8 | only own `copay_percent` with status `unknown` | no `copay_percent` entry; `counts.unknownStatusSkipped` = 1 | PB |
| R9 | `si_basis` value `family` | `holdingFacts.siBasis` status `extracted_unverified`, value none; `counts.invalidHoldingValues` = 1; schedule entry still shows stored value | PB |
| R10 | `plan_variant` values `'   '`, 61 chars, `'Gold\u0007'` (three runs); and `'  Silver Plus '` | first three: `holdingFacts.planVariant.value` none, `invalidHoldingValues` = 1 each; last gives `Silver Plus` | PB |
| R11 | `addons_opted` values `none`; `b_cover,a_cover,a_cover`; `a_cover,,b_cover`; `A_cover`; `room upgrade` | `[]`; `['a_cover','b_cover']`; none (+1 invalid); none (+1); none (+1) (pin P7: `none` = empty list; value is sorted comma-joined slugs) | PB |
| R12 | `addons_section_read` own `yes` and typed declaration `no` | `holdingFacts.addOnsSectionRead` status `conflicting`, value none | PB |
| R13 | no `holding` facts | all four `holdingFacts` fields status `unknown`, value none | PB |
| R14 | no product terms; then product terms marked truncated with 2 terms | first: `product.linked` false, `terms` empty, `complete` true; second: `product.linked` true, `truncated` true, `terms` empty, `complete` false | PB |
| R15 | product terms `cover.maternity`, `bogus.key`, `admin.grace` | terms `admin.grace`, `cover.maternity` sorted; `counts.unknownTermSkipped` = 1; trust and status exactly as given (machine term never shown as reviewed) | PB |
| R16 | members: one with printed name and raw condition text; one with no id | one member output with exactly `id, memberId, state, source, relationPrinted, relationToOwner, insuredSince, ageBand, listedConditionIds, page` (pin P8); no printed name, no raw condition text anywhere in the record (serialise and search) | PB |
| R17 | holding with no id; then `memoryFacts` not a list | error code `POLICY_RECORD_INPUT_INVALID` each time | PB |
| R18 | `sub_limit/knee_replacement`, `waiting_specific/''`, `clause_exclusion/excl08`, `clause_exclusion/excl02`, `ncb_tier/year_2` | term keys `sublimit.joint_replacement`, `wait.specific`, `excl.08`, none (family `excl`), `cover.bonus` | PB |
| R19 | `copay_percent` own 10% + insurer `reviewed_reference` 10%; second run own `conflicting` alt 10% + insurer `conflicting` alt 20% | first: status `reviewed_reference`, source `ida_wording`, `checkWithInsurer` false; second: status `conflicting`, alternatives 10% then 20%, `checkWithInsurer` true | PB |
| R20 | own `member_age/member_1` 41, own `member_age/member_2` 38, typed declaration `member_age/member_2` 39 | no `member_age` entry; `counts.scopesDropped` = 3; nothing else changes | PB |

## 4. Conflicts (C)

Scoped conflicts are written straight to the store after a flag-on collate of the base schedule (spec section 6; pin P5).

| id | input | expected | command |
| --- | --- | --- | --- |
| C1 | on; base schedule, insurer `sub_limit/cataract` Rs 50,000, pending conflict `sub_limit` scope `cataract` (own vs insurer, citing both `cataract` readings) | conflict stored at scope `cataract`; holding status, conflicts view, facts view, chat pending-conflict list and count equal the no-conflict case (hidden) | HRS |
| C2 | on; C1 plus same for `sub_limit/cardiac` (insurer Rs 1,50,000) | two pending conflicts on `sub_limit` at once, scopes `cataract` and `cardiac`; both hidden from views and counts | HRS |
| C3 | off; C2, then flag-off collate of base schedule | both scoped conflicts stay pending, unchanged; none opened or closed (pin P12) | HRS |
| C4 | on; C2, then flag-on collate of base schedule | both scoped conflicts closed by rule; none opened | HRS |
| C5 | on; C2, owner resolves the `cardiac` conflict by id | answered "not found"; nothing written | HRS |
| C6 | off; `sum_insured` own Rs 5,00,000 + typed declaration Rs 4,00,000 | as before W4: one pending conflict at `''`, shown in conflicts view and chat, status `conflicts`, owner can resolve, resolution stored at `''` | HRS |
| C7 | direct database writes | refused: conflict at scope `cataract` citing two readings at `''`; refused: second pending conflict on same holding, key and scope; accepted: pending conflicts on one key at `cataract` and `cardiac` together; refused: changing a pending conflict's scope (pin P2: 097 replaces `memory_conflicts_scope_fn` body, trigger bindings and error texts unchanged; pin P9: index `memory_conflicts_one_pending` rebuilt with `scope_key`) | TRG |
| C8 | memory store: open conflict on `sub_limit` scope `cataract` (citing own and insurer `cataract` readings) twice; then resolve with a stated value | second open returns the same conflict; resolution is a new user reading at scope `cataract` | HM |

## 5. Erasure (E)

Seed for households A and B: own readings `plan_variant`, `addons_opted`, `addons_section_read`, `si_basis` at `''`; `sub_limit/cataract`, `sub_limit/cardiac`, `waiting_specific/hernia`, `ncb_tier/year_2` (coverage grant); `waiting_specific/cataract` linked to a household member; resolution statement `sub_limit/cardiac` (profile grant); one pending conflict `sub_limit/cardiac` citing the own `cardiac` reading and that statement. No `member_age` seeded (pin P3).

| id | input | expected | command |
| --- | --- | --- | --- |
| E1 | revoke A's profile grant | A's declaration and A's scoped conflict gone; A's own readings stay; B unchanged | HM |
| E2 | remove member linked to `waiting_specific/cataract` | that reading gone; all other A readings stay; B unchanged | HM |
| E3 | erase A's holding document | 0 rows of the four new keys and 0 scoped rows for A; 0 conflicts for A; B unchanged | HM |
| E4 | household erasure of B | 0 readings and 0 conflicts for B, every key and scope | HM |
| E5 | revoke A's coverage grant (fresh seed) | every own reading of A (scoped and new keys) gone, and every conflict citing one | HM |
| E6 | delete A's holding (fresh seed) | readings and conflicts gone through the store's own cascade | HM |

## 6. Must-not-change (M)

Flag off unless stated.

| id | input | expected | command |
| --- | --- | --- | --- |
| M1 | existing collate, holding facts, chat fact, conflict, reading-confirm and digest tests | pass with no edit; only the registry count assertions change (pin P4: T1 `91 -> 95`, T2 `.at(-1)` -> index 90) | HM, PTC, CQ (and the whole-list gate below) |
| M2 | reading of a non-scoped key | stored once per key at `''`, same status rules as before | HRS |
| M3 | own reading equal to reviewed insurer value; then different values | equal gives `reviewed_reference`; different gives pending `own_vs_insurer` conflict and holding status `conflicts` | HRS |
| M4 | confirm a printed reading, scoped then unscoped | scoped refused "not found"; unscoped accepted | HM |
| M5 | user resolution of an unscoped conflict | stored at `''`, conflict closed | HM |
| M6 | "not yet known" list for any holding | equals pre-W4 list (same as K2) | HRS |
| M7 | digest input, fingerprint, digest-rebuild queued or not, flag off and on | unchanged | HRS |
| M8 | analytics `parse_completed` fact count, flag off | unchanged (pin P10) | HRS |
| M9 | claim answers (`claim`) and listed disputes (`listed`) | never retired, rewritten or shown as facts | HRS |
| M10 | collate and record build | no model or network call (stubbed fetch and provider adapters record zero calls) | HRS and PB |

## Whole-list gate

| id | input | expected | command |
| --- | --- | --- | --- |
| G1 | every file in `W4-evals.txt` (zsh `${=L}`), then checks | every file passes, failures a subset of base failures (known base gaps per pin P15: 7 rows of `tests/erasure-restore-ledger.test.mjs`, no pgvector); log total equals the architect's count; then `npm run check:architecture`, `npm run eval:safety`, `git diff --check` all exit 0; no new secret lines: `git diff origin/main | grep -iE 'secret\|password\|api_key'` prints nothing new | `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgresql://localhost:5432/postgres node --test ${=L}` with L = contents of W4-evals.txt; `npm run check:architecture`; `npm run eval:safety`; `git diff --check` |
