# CARD-R3: comparison card row `user_share` (issue #825, child of #805)

Shadow only. Flag `CHAT_CARD_SHADOW_ENABLED` stays off.

## Aliases used in the builder contract
- ENGINE = `src/features/policy-record/decide.js`; ENGINE_TEST = `tests/policy-record-decide.test.mjs`; VERSION_OLD = the string `decide/v4`; VERSION_NEW = `decide/v5`.

## 0. Why an engine trace
The engine's share `values` carry `confirmed` but no source, so a card cannot tell a user-confirmed co-payment (basis user_confirmed) from a reviewed
term (basis wording, needs a page). A verdict-neutral `shares` trace adds the source and citation, exactly like the CARD-R1 `waits` trace.

## 1. Engine trace (ENGINE = src/features/policy-record/decide.js)
- T1 `DECIDE_VERSION` -> `'decide/v5'`. Grep every test for `decide/v4` and its regex forms (`v[234]`) and widen to include v5.
- T2 `shell()` gains `shares: []` right after `waits: []`.
- T3 new `shareTrace(ctx)` placed after `waitTrace`, plus `safeShareTrace(ctx)` (try/catch -> []) next to `safeWaitTrace`.
  For each key of `SHARE_TERM_KEYS` in order: `info = analyse(ctx, key)`; `sources = [...info.scheduleSrcs, ...(info.productSrc ? [info.productSrc] : [])]`.
  - no sources -> one entry state `not_read`, source `none`.
  - else one entry per source, `reading = info.reading(src)`:
    conflicting (`src.entry.status === 'conflicting' || src.entry.trust === 'conflicting'`) -> `conflicting`;
    `reading.st === 'not_stated'` -> `not_stated`; `reading.st === 'covered'` -> `none`;
    `reading.nv.n > 0 && (kind === 'amount' || kind starts with 'percent')` -> `share`; anything else -> `unclear`.
  Entry keys exactly: `termKey, state, source (sourceLabel(src)), confirmed (reading.yn === true), kind (reading.nv.kind), n (safe integer or null),
  conditional (SHARE_MAY_KEYS.includes(key)), citation` where citation = for a product source with an object citation
  `{ page (pageNumber ?? page, safe integer or null), quote (string or null), documentSha256 (string or null) }`, else null.
- T4 `run()`: `shares: read.ask === 'is_covered' ? safeShareTrace(ctx) : []`, the LAST key of the shell overrides (after `waits`).
- T5 No other line of the engine changes. Gate G-a: full replay base vs branch shows every answer identical after deleting `shares`, `waits`
  (unchanged anyway) and `engineVersion`; any other diff = stop.

## 2. Cell rules U1-U11, `shareCellFromDecide(result, column, holdingId)` in compare-card.js (first match wins)
| Rule | Condition | Cell |
|---|---|---|
| U1 | not object / holdingId mismatch | holding_mismatch |
| U2 | stop row P01-P06 | result.reason |
| U3 | ask not is_covered | ask_not_cover |
| U4 | no terms or all sources none | no_text |
| U5 | NOT (verdict depends AND reason covered_with_share) | verdict yes -> `no_share_found` (a covered yes never proves "no share"); any other -> `cover_not_settled` |
| U6 | complete !== true | not_complete |
| U7 | shares entries (objects) with state conflicting or unclear exist | share_unclear |
| U8 | share-state entries empty | no_share_found |
| U9 | any share entry `confirmed !== true` | share_unverified |
| U10 | any share entry `conditional === true` | share_conditional |
| U10b | two share entries with the same termKey and a different kind or n | share_unclear |
| U11 | basis: every share entry source schedule_confirmed -> user_confirmed; else every one schedule_confirmed or reviewed and one reviewed entry has a citation with integer page >= 1 -> wording + `cardCitation`; else schedule_* mix -> basis_unknown; else no_citation | yes / share_applies |
- Never `no`, never `depends` (contract K2). Throw -> reason_unknown. Compare mode only. Lead and shadow event unchanged.

## 3. Contract `src/contracts/policy-compare-card.js`
- K1 `COMPARE_CARD_BUILT_ROWS` gains `user_share` as fourth entry; header comment names rows 1-4 as built.
- K2 a `user_share` cell in state `no` or `depends` -> errors add `cells` (next to the limit_payable rule).

## 4. Reference prototype
The exact engine change is pinned in the committed file `docs/build/evals/CARD-R3-engine.diff` (verdict-neutral, replay-proven). Apply it as is.

## 5. Test rows
Engine (tests/policy-record-decide.test.mjs), SH-01..SH-06:
| Id | Input ("Is ambulance covered?", confirmed ambulance_limit 300000 plus) | Expected `shares` |
|---|---|---|
| SH-01 | confirmed copay_percent {bp:2000} | one share.copay entry state share, source schedule_confirmed, confirmed true, kind percent_of_claim, n 2000, conditional false, citation null; other four keys state not_read |
| SH-02 | confirmed copay_percent {bp:0} | share.copay state none |
| SH-03 | confirmed copay_zone_percent {bp:1000} | share.copay_zone state share, conditional true |
| SH-04 | reviewed term share.copay {bp:2000} with citation pageNumber 4 | state share, source reviewed, confirmed true, citation {page 4, quote, documentSha256} |
| SH-05 | ask is not is_covered ("What is my co-pay?") | shares [] |
| SH-06 | analyse made to throw inside the trace only (stub one share source getter) | every verdict field equal to the no-throw run; shares [] |
- Widen every `decide/v[234]` regex and `decide/v4` literal in tests to include v5 (grep first).
Card (tests/policy-compare-card.test.mjs), two-column cards, second column a holding with no facts (expect no_text):
| Id | First column | Expected user_share cell |
|---|---|---|
| R3-01 | H01 | yes / share_applies / user_confirmed / citation null |
| R3-02 | H02 | not_read / no_share_found |
| R3-03 | H03 | share_unverified |
| R3-04 | H04 | no_share_found |
| R3-05 | H05 | yes / share_applies / user_confirmed |
| R3-06 | H06 | share_conditional |
| R3-07 | H07 | share_unverified |
| R3-08 | H08 | yes / share_applies / wording / citation page 4 |
| R3-09 | H09 | share_unverified |
| R3-10 | H10 | no_share_found |
| R3-11 | H11 | no_text |
| R3-12 | H12 | share_unclear |
| R3-13 | confirmed maternity_covered true + copay 2000, "Is maternity covered?" (engine depends wait_not_read) | cover_not_settled |
| R3-14 | single mode H01 | rows length 1 |
Forged (direct `shareCellFromDecide`, base = R3-01 result): R3-15 holding mismatch; R3-16 row P04 reason record_incomplete -> record_incomplete; R3-17 complete false -> not_complete;
R3-18 shares [] -> no_share_found; R3-19 one entry state unclear -> share_unclear; R3-20 entry source schedule_printed confirmed true -> basis_unknown;
R3-21 entry source reviewed, citation null -> no_citation; R3-22 shares getter throws -> reason_unknown.
Contract: R3-23 user_share cell `no` -> `cells`; R3-24 `depends` -> `cells`; R3-25 cashless_or_pay_first still row_not_built.
Existing edits allowed: E23 (`slice(3)` -> `slice(4)`, rows[3] from shareCellFromDecide), R1-20/R2 rows that pin BUILT_ROWS or probe `rows[3]` as closed (move probe to rows[4]).

## 6. Inputs H01-H12 (all asked "Is ambulance covered?"; all except H11 include confirmed ambulance_limit {amountMinor:300000})
H01 + confirmed copay_percent {bp:2000}; H02 + confirmed copay_percent {bp:0}; H03 + own_pdf extracted_unverified copay_percent {bp:2000};
H04 nothing else; H05 + confirmed deductible {amountMinor:2500000}; H06 + confirmed copay_zone_percent {bp:1000};
H07 + confirmed copay_percent {bp:2000} + own_pdf deductible {amountMinor:100}; H08 + reviewed term share.copay {bp:2000} (citation pageNumber 4);
H09 + machine-read term share.copay {kind:'percent_of_claim', n:2000, unit:'bp', per:null} (status covered_with_limit); H10 + user_declaration copay_percent {bp:2000} with status conflicting;
H11 no facts at all; H12 + confirmed copay_percent {bp:2000} + reviewed term share.copay {bp:1000}.

## 7. Measurement (scripts/eval-compare-card.mjs), two lines after the limit_payable lines
- M1 over the 133 cases: every user_share cell not_read (no share facts). Line: `user_share: of 133 cases, 0 rows filled, 0 wrong; cells 0 of 266 filled`.
- M2 share grid: H01-H12 x H01-H12 (first, second) = 144 cards, all under the same question. Expected per cell from its own input: yes for H01, H05, H08; not_read otherwise.
  Count: yes inputs 3 -> 3x12 + 3x12 = 72 cells; rows = 144 - 9x9 = 63. Line: `user_share share grid: of 144 cases, 63 rows filled, 0 wrong; cells 72 of 288 filled`.
- Exit 1 when any user_share cell is wrong; earlier lines unchanged.

## 8. Gates
- G-a replay: hub card-r3/replay.mjs base vs branch (13 share sets x 7 covers x 113 questions x 4 member sets x 2 dates = 82,264 checks): 0 diffs after removing shares, waits, engineVersion; --plant 1 diff. Prototype result: 0 diffs, 4,368 answers with a shares trace.
- G-b eval script lines above, 0 wrong. G-c card + engine test files, check:architecture, eval:safety, diff --check, full suite on local PG.
