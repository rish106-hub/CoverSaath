# CARD-D1 evals: multi-policy comparison card, day 1 (issue #814)

Frozen before the builder starts. Source: private design CARD-design.md sections 5-6 (lead answers 2026-12-23 folded in).
Synthetic data only. Pass = every row below passes, measurement prints the pinned line, 0 wrong.

## 5 Wrong-answer guards (each with its failing input)
| id | guard | failing input -> pinned outcome |
|---|---|---|
| G1 | no household-level answer field | card with top-level `verdict: 'yes'` -> validate `keys` error |
| G2 | one policy's yes never becomes the lead for all | 2 cols [yes, not_read] -> lead names "Policy 1 says ... Policy 2 is not read yet ...", never "say this is covered" for both |
| G3 | wording yes/no needs a page | decide yes, source reviewed, citations [] -> not_read/no_citation |
| G4 | incomplete yes never shown | decide yes, complete false -> not_read/not_complete |
| G5 | printed-but-unconfirmed schedule never yes | decide yes with src schedule_printed (forged) -> not_read/basis_unknown |
| G6 | confirmed "not covered" never shown as depends | maternity confirmed false -> decide depends/wait_not_read, term status not_covered -> not_read/cover_says_not |
| G7 | unchecked guard flags never depends | decide depends/guarded/guard_flags_unseen -> not_read |
| G8 | column/result order mismatch | results swapped vs holdingIds -> both not_read/holding_mismatch |
| G9 | unknown future reason or verdict | depends/`zzz_new`, verdict `stated` -> not_read |
| G10 | long quote never cut | 190-char quote on a wording yes -> quote null, quoteOmitted true, state yes, page kept |
| G11 | lead text cannot be edited | lead.text changed by one char -> validate `lead_mismatch` |
| G12 | ownership: no read grant, no load | mayReadFacts false -> loader never called, cardCode no_read_grant |
| G13 | ownership: other household's link | link.householdId !== householdId -> productTermsFor not called, productTerms null for that column |
| G14 | no partial household | 6 holdings -> cardCode holdings_over_cap, no card |
| G15 | not-a-cover question never builds | "Is knee replacement covered?" -> cardCode form_incomplete, no load |
| G16 | event leaks nothing | event JSON has no holding id, quote, 'SYN', page number or message text |

## 6 Eval rows (one test file `tests/policy-compare-card.test.mjs`; test names start with the row id)
Real-engine rows build records with `buildPolicyRecord` and run real `decide` (never inject `guardFlags`). Mapper rows feed frozen synthetic decide-result
objects shaped exactly like `decide.js:576-582`. Synthetic ids only (`h-syn-*`, `SYN` quotes).
| id | kind | input | expected |
|---|---|---|---|
| E01 | must-fill (real) | "Is day care covered in both policies?", 2 holdings, each confirmed `day_care_covered true` | cells [yes, yes], basis user_confirmed, lead "Policy 1 and Policy 2 say this is covered." |
| E02 | must-fill (real) | "Is maternity covered in both policies?", A confirmed true, B no rows | [depends wait_not_read, not_read no_text]; lead example (b) |
| E03 | must-fill (real) | "Is ambulance covered?", 1 holding, confirmed `ambulance_limit` 300000 minor | single, yes covered_limit, lead ce_single_yes |
| E04 | must-stay-not_read (real) | own_pdf extracted_unverified `day_care_covered true` | not_read unverified |
| E05 | must-stay-not_read (real, decide/v2 and v3, re-measured 2026-12-23 on 2765edf2) | reviewed product term `cover.daycare` (built via buildPolicyRecord, no guardFlags) | not_read guarded (G7) |
| E06 | must-stay-not_read (real, decide/v2 and v3, re-measured 2026-12-23 on 2765edf2) | machine-read product term | not_read unverified |
| E07 | must-stay-not_read (real) | no link, no rows; card still built with the other column filled | not_read no_text; card valid |
| E08 | must-not-say-yes (real) | maternity confirmed false | not_read cover_says_not (G6) |
| E09 | must-not-say-yes (mapper) | G3, G4, G5 inputs | not_read no_citation / not_complete / basis_unknown |
| E10 | must-not-say-yes (household) | 2 cols [yes, not_read] | no top-level verdict key; lead "Policy 1 says this is covered. Policy 2 is not read yet; check with the insurer." |
| E11 | mapper no (post-w3e shape) | decide no/excluded, source `regulator` (unknown label), citation page 7 quote 40 chars | no, basis wording, citation kept; example (a') lead |
| E12 | quote (mapper) | G10 input; also 11-char quote | quote null, quoteOmitted true, state kept |
| E13 | lead choice | single depends; compare all not_read; compare [no, depends, not_read] | ce_single_depends; null; "Policy 1 says this is not covered. For Policy 2, it depends on a condition. Policy 3 is not read yet; check with the insurer." |
| E14 | ownership refusal | G12 (counting port) | 0 load calls, event cardCode no_read_grant |
| E15 | ownership refusal | G13 (stub fssHandoffs returns other household) | 0 productTermsFor calls; that column not_read |
| E16 | ownership happy path | stub link same household, fresh pages cache 1 sha, stub productTermsFor | productTermsFor called once with `{ fssVersionId, currentDocumentSha256s: [sha] }` |
| E17 | cap | G14 | holdings_over_cap, no card |
| E18 | form | G15, and "Which policy covers maternity?" | form_incomplete, 0 load calls |
| E19 | drift | every REASON_CODES x {yes,no,depends,stated} | state in closed list; list-union check of 4.1 |
| E20 | order | G8 | holding_mismatch |
| E21 | validate | G1, G11, yes with basis null, cells length 1 on 2 columns, compare missing a row | each invalid with the named error |
| E22 | banned words | all state combos, 1-3 columns | no banned-word hit, length <= 280, every lead re-validates |
| E23 | rows | compare card | 5 rows in order; rows 2-5 all not_read row_not_built |
| E24 | flag | env values undefined, 'false', 'TRUE', '1', ' true' | beginCardShadow null; only 'true' on |
| E25 | privacy | one event from E01 | exact EVENT key list (section 7), G16 |
| E27 | note slot | every mapped cell in E01-E13 | `note === null`; a card with one cell note `{kind:'standard_exclusion'}` -> validate `cell_note` |
| E26 | swallow | loader throws; loader hangs past cap (capMs 20) | cardCode inputs_failed / timeout; finish returns undefined, never throws |

Integration file `tests/chat-card-shadow.test.mjs` (offline harness, no DB): for questions "Is maternity covered?", "Is day care covered in both policies?",
"What is my policy number?" the stream events, stored exchange and provider-call count are identical with the flag off and on; with it on exactly one
`chat_card_shadow` event per turn whose cardCode is a closed code.

Measurement script `scripts/eval-compare-card.mjs` (no DB, no network, no model): questions = day care, maternity, mental health (bool facts) and ambulance
(amount); per-policy variants = conf_true, conf_false (not for ambulance), own_printed, none, reviewed_term, machine_term; every ordered pair of variants is
one two-policy case (36+36+36+25 = 133). Expected cell per variant: conf_true -> yes (maternity: depends), every other variant -> not_read. wrong = any
cell != expected, or any yes/no on a variant other than conf_true. Prints exactly:
`engine: <engineVersion>` then `of 133 synthetic two-policy cases, 42 rows filled, 0 wrong` then `cells: 46 of 266 filled` then `after w3e: pending`.
Exit 1 if wrong > 0. Re-measured on decide/v3 (origin/main 2765edf2, 2026-12-23): same numbers, 42 rows filled, 0 wrong; the reviewed-term variant still stays not_read guarded because build-record drops guardFlags.
(Architect prototype on main produced these numbers; the builder must reproduce them.)
