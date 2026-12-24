# EB-A3 (#839): checked insurer terms loader

Flag `CHAT_CHECKED_TERMS_ENABLED`, on only at exactly `true`. Read side only: no table, no write, no model call. `chat-v1-service.js`,
`chat-router.js` and `src/features/evidence-bundle/` are not in the diff. All data is synthetic.

"Firm" = the bundle item has trust `reviewed`. "Depends only" = trust `extracted_unverified`.
Base row unless a row says otherwise: reviewed `waiting_ped` `{days:1095}`, headline true, page 7, quote "Pre-existing diseases are covered after 36 months of cover".

## A. Must return (`tests/checked-terms-loader.test.mjs`)
| id | planted | expected |
| --- | --- | --- |
| A1 | base row | firm item `wait.ped`, 1095 days, page 7, the quote |
| A2 | own schedule prints the same value | firm |
| A3 | "36 (Thirty six) months", 1095 days | firm |
| A4 | machine row, extracted_unverified | Depends only, source `term_read` |
| A5 | quote without number plus quote2 "36 months of continuous coverage" | firm, item quote holds both |
| A6 | reviewed `day_care_covered` true, "All day care treatments are covered" | firm |
| A7 | reviewed `copay_percent` `{bp:2000}`, "A co-payment of 20% applies" | firm, 2000 basis points |
| A8 | reviewed `room_rent_limit` 500000 paise, "Room rent up to Rs. 5,000 per day" | firm |

## B. Must not be firm
| id | planted | expected |
| --- | --- | --- |
| B1 | headline false with one condition | Depends only, condition kept |
| B2 | scope note "Silver plan only" | Depends only, note kept |
| B3 | own `waiting_ped` 730 | gap `conflicting`, no item |
| B4 | own `waiting_ped` status conflicting | gap `conflicting` |
| B5 | user declaration `waiting_ped` 730 | gap `conflicting` |
| B6 | reviewed `waiting_specific` 730, own `waiting_specific` scope `cataract` 365 | Depends only |
| B7 | own `addons_opted` row | Depends only |
| B8 | own `room_rent_text` beside reviewed `room_rent_limit` | Depends only |
| B9 | `{days:36}` with "after 36 months"; `{days:24}` with "within 24 hours"; `{days:180}` with "36 (Thirty six) months" | Depends only, each |
| B10 | `{amountMinor:100}` with "1% of the Sum Insured" | Depends only |
| B11 | quote with two different periods (36 months and 24 months) | Depends only |
| B12 | `maternity_covered` true with "Maternity expenses are not covered"; false with "Maternity expenses are covered" | Depends only, each |
| B13 | machine read of the term from another current document | Depends only |
| B14 | reviewed `maternity_covered` true beside standard clause `excl.18` | Depends only |
| B15 | copay value `{bp:2000, amountMinor:500000, currency:'INR'}` | item is 2000 basis points, never an amount |
| B16 | `{days:0}`, `{amountMinor:0}`, `{days:'x'}` shape that does not fit | no item, gap `unreadable` |
| B17 | blank quote; page 0; sha not 64 hex | no item, each |
| B18 | machine row claiming trust `reviewed` | no item |
| B19 | conflicting machine row | gap `conflicting`, no item |
| B20 | own row status `unknown`, or an `ida_wording` row with another value | does not block: firm |

## C. Must not be returned at all
| id | planted | expected |
| --- | --- | --- |
| C1 | link of another household | no product; pages, terms and own facts are not read |
| C2 | link confidence `medium` | no product |
| C3 | row of another product version (PostgreSQL) | absent |
| C4 | superseded row (PostgreSQL) | absent |
| C5 | row of a document sha that is no longer current (PostgreSQL) | absent |
| C6 | pages entry stale, or for another version | `{ failed: 'source_error' }`, gap `source_error` |
| C7 | reviewed key outside the map | absent |

## D. Flag, grant, failure, query count
| id | check | expected |
| --- | --- | --- |
| D1 | flag unset, `false`, `TRUE`, `1` | empty Map, 0 port calls |
| D2 | flag on, mayReadFacts false or missing | empty Map, 0 port calls |
| D3 | one of two holdings throws in each port | that one failed, the other served; load never throws |
| D4 | reviewed term present | link 1, pages 1, terms 1, own facts 1; ProductTermRepository 4 database queries (PostgreSQL) |
| D5 | no reviewed term | own facts read 0 times |
| D6 | own facts read | called with the caller's householdId and holdingId, and a key list that includes addons_opted |
| D7 | input rows | deep-equal before and after load |

## E. Callers
| id | check | expected |
| --- | --- | --- |
| E1 | `runBundleShadow` without `products` | event equal to today's |
| E2 | `runBundleShadow` with a loaded product and a `waiting_ped` ask | policyTerms `ok:1`, cited rises by 1 |
| E3 | loader with the flag off fed to the shadow | event equal to E1 |
| E4 | `tests/card-inputs.test.mjs` | unchanged and passing, including a `medium` confidence link still serving terms (new row) |
| E5 | every CHECKED_TERM_KEYS entry | 20 keys, a product_term registry key, termKeyFor gives the mapped term, no two keys share a term |

## F. Rows from the review of the built code

The quote check is default deny: after the one value is removed, every word must be on the closed list of that fact key (`checked-term-quote.js`).

| ID | Input | Expected |
|---|---|---|
| F1 | `tests/fixtures/checked-term-quotes.json`, rows with `stated: false` (163) | none is backed |
| F2 | the same file, rows with `stated: true` (72) | at least 42 are backed, including every row `r024` to `r035` |
| F3 | own `clause_exclusion` with scope `excl18` beside a firm `maternity_covered` true | Depends only |
| F4 | same-document machine read `cover.maternity` `not_covered` beside a firm `maternity_covered` true | Depends only |
| F5 | machine read `excl.18` `not_covered` (not a regulator row) beside a firm `maternity_covered` true | Depends only |
| F6 | control for F3 to F5: the same maternity row with none of them | firm |
| F7 | one row each with a single planted reason: `headline` false, one condition, one exception | Depends only, three separate asserts |
| F8 | a machine read of the same term from another document, status not `not_stated` (Depends only); the same read with `not_stated` (firm) | as given |
| F9 | a regulator standard clause unrelated to the term (firm); a related one (Depends only) | as given |
| F10 | `load(null)`, `load()`, `holdingIds: 5` with the flag on | an empty Map, 0 reads, no throw |
| F11 | linked pages with `documents` not a list, with no valid sha, and a terms read that is not an object | `{ failed: 'source_error' }` for that holding, the other holding still loads |
| F12 | quotes made only of known words that reverse the wait, print a bare number, use another basis, or state two things | not backed |
