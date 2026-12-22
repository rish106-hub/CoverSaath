# TPR W3e evals: IRDAI standard exclusions give a code "No, excluded" (2026-12-22)

Scope: an exclusion clause printed word for word in the IRDAI 2019 standard text (Excl04 to Excl18) is stored with trust
`regulator_standard` (reader `irdai_match`). The engine may then answer "No, excluded", but only to an exclusion-level question.
FOR LEGAL REVIEW: regulator text as an answer, the user sentence, the guard word lists.

Committed before the build. The A rows fail on the prototype and must pass on the branch.

## Matcher, two directions
| Set | Rows | Direction | Pass |
| --- | --- | --- | --- |
| S rows (`tests/helpers/irdai-standard-match-corpus.mjs`) | 54 | 15 must_match, 39 must_stay_out | every `expect` holds |
| A rows (`tests/helpers/irdai-adversarial-corpus.mjs`) | 50 | must_stay_out (stories, negations, near modifiers, later items, waivers, near-synonyms, buy-backs, code tricks, two copies, schedule rows, cross-key) | 0 attacked code marked |
| Real wordings (private hub `W3e-corpus.json`, 12 wordings x 15 codes) | 180 | 44 exact, 136 out | 0 mismatch; marked = 8 (below) |

Accepted cautious refusals: A04 (Excl09 story that agrees with the exclusion) and A07 (Excl10 next to "nahi").
Documented residual, not a row: a pack that pays for an excluded item with no name word, no modifier and no model read (A33).

Real marks expected (strict normalisation): pilot HDFC ERGO 05, 07, 16; Niva Bupa 09, 10; Tata AIG 5057 10, 12, 14 = 8.
Lost from the earlier 11 by the cross-key check: Niva Bupa 05 (home care read as covered), Niva Bupa 13 and Tata AIG 13 (AYUSH read
as covered). The review's 20-row hand check agreed with every frozen real expectation.

## Engine and read path
| Id | Input | Expected |
| --- | --- | --- |
| F03 | ask is_covered, key excl.18, regulator term, no item | no / excluded / R5 |
| R5n | same with an item named | depends / category_not_item / R5n |
| R5r | same item on a reviewed excl.18 term | unchanged from v2 |
| F10, M11 | keys cover.daycare (yes) + excl.18 (regulator no) | depends / mixed_terms / H01 |
| E2a | regulator excl.18 + current read cover.maternity covered | term conflicting, answer depends |
| E2b | regulator excl.18 + reviewed row mapped to cover.maternity | term conflicting |
| M04 | is_covered gives no only as R5 excluded on a regulator term | holds over the whole decide suite |
| V | engineVersion decide/v3, tableVersion decision-table/v3 | pinned in decide and combine-word tests |

## Storage (migration 098) and write path
| Id | Input | Expected |
| --- | --- | --- |
| DB1 | regulator row, exact shape | accepted |
| DB2-9 | wrong reader, status covered, key cover.ayush, key excl.01, headline false, agree_count 2, a guard flag, a condition | refused by CHECK |
| DB10 | update of a stored regulator row other than superseded_at | refused (append-only) |
| W1 | `recordReads` with model reads + one irdai_match row in one group | stored; shared-trust and agree rules skip the irdai_match member |
| W2 | machine row claiming `regulator_standard` or reader `irdai_match` | `PRODUCT_TERMS_INVALID` trust |
| W3 | import dry run on a synthetic document with one exact clause | entry `regulator.marked` 1, outcome would_store |

## Gate
Migration = tier full: full suite on local PostgreSQL 17 with `REQUIRE_POSTGRES=1`, `npm run check:architecture`,
`npm run eval:safety`, `git diff --check`.
