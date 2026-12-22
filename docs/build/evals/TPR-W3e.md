# TPR W3e evals: IRDAI standard exclusions add a cited note, never a verdict (2026-12-22, option b 2026-12-23)

Scope: an exclusion clause printed word for word in the IRDAI 2019 standard text (Excl04 to Excl18) is stored with trust
`regulator_standard` (reader `irdai_match`). The engine never changes a verdict for it; the answer gains one cited note (option b).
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

## Engine and read path (option b: a note, never a verdict)
Owner chose (b) on 2026-12-23: a regulator-standard match never makes or changes a verdict. It adds one cited note and nothing else.
The read-time rows of the earlier design are removed: F03 (regulator No), R5n, R5r, E2a and E2b no longer exist. Decision table back to
decision-table/v2 (no R5n); F10 and M11 stay skipped (no "no" verdict exists). FOR LEGAL REVIEW: the note sentence.
| Id | Input | Expected |
| --- | --- | --- |
| N1 | clause for excl.18, no term for that key | verdict, reason, row deepEqual to the same record without the clause; one note with its code |
| N2 | reviewed covered term plus a clause | yes / covered / R11 as without the clause, plus the note |
| N3 | model read not_covered (extracted_unverified) plus a clause | same output as without the clause (not a no), plus the note |
| N4 | all 15 regulator term keys, four term shapes each, with and without a clause | every output key except notes deepEqual; one note per key |
| N5 | a P05 stop; a clause for a key not asked; a non-array or malformed list | notes [] |
| RB1-RB5 | repository: a regulator row never becomes the term; regulator-only key gives no term and one standardClause; quote cut at 160; a malformed row is not listed; queries unchanged; truncated gives [] | `tests/irdai-regulator-standard.test.mjs`, B1 in `tests/product-term-reads.test.mjs` (PG) |
| RC1, RC2 | record carries `standardClauses`; engine output differs only in notes | `tests/irdai-regulator-standard.test.mjs` |
| RW1 | answer text gains one fact sentence per note (at most two); without notes the text is unchanged | `tests/irdai-regulator-standard.test.mjs` |
| V | engineVersion decide/v3, tableVersion decision-table/v2, notes key in the output | pinned in decide and combine-word tests, TPR-W5 O01 |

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
