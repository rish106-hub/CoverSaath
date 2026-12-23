# CARD-R2: comparison card row `limit_payable` (issue: child of #805)

Shadow only. Flag `CHAT_CARD_SHADOW_ENABLED` stays off. Card-only change: the decide engine is NOT edited (no version bump).

## 1. Meaning of the cell
- Row question: "Is there a limit on what this policy pays for it?"
- `yes` = a limit applies, and the limit value itself is confirmed (user-confirmed schedule fact, or a reviewed term with a page).
- The cell never shows `no` (we never infer "no limit") and never `depends`. Every other case is `not_read` with a closed reason.
- The amount is not in the cell (v1 cell has no value field); the reason is `limit_confirmed`.

## 2. Cell rules L1-L10 (first match wins), new export `limitCellFromDecide(result, column, holdingId)` in `src/features/policy-record/compare-card.js`
| Rule | Condition | Cell |
|---|---|---|
| L1 | result not an object, or `result.holdingId !== holdingId` | not_read / holding_mismatch |
| L2 | `result.row` matches `/^P0[1-6]$/` | not_read / result.reason (token, else reason_unknown) |
| L3 | `result.ask !== 'is_covered'` | not_read / ask_not_cover |
| L4 | no terms, or every term source `none` | not_read / no_text |
| L5 | NOT (`verdict === 'yes'` and `reason === 'covered_limit'`) | not_read / `limit_vs_amount` when reason is limit_vs_amount; the reason itself when it starts with `limit_needs_`; else `no_limit_found` |
| L6 | `result.complete !== true` | not_read / not_complete |
| L7 | values with `role === 'limit'` (objects only) is empty | not_read / limit_value_missing |
| L8 | any such value has `confirmed !== true` | not_read / limit_unverified |
| L9 | any such value has kind not in `['amount','percent_of_si']`, or `n` not a positive safe integer | not_read / limit_value_unclear |
| L10 | basis, same as `cellFromDecide`: every term source `schedule_confirmed` -> basis user_confirmed, citation null; else any source starting `schedule_` -> not_read / basis_unknown; else first citation with integer page >= 1 (via `citationOf`) -> basis wording with that citation; none -> not_read / no_citation | yes / limit_confirmed |
- Any throw inside -> not_read / reason_unknown. `note` is always null.
- Mapped in compare mode only (single mode keeps one row). Lead and shadow event unchanged (row 0 only).

## 3. Contract `src/contracts/policy-compare-card.js`
- K1: `COMPARE_CARD_BUILT_ROWS = ['covered_excluded','waiting_over','limit_payable']`; header comment names row 3 as built.
- K2: a `limit_payable` cell with state `no` or `depends` -> errors add `cells` (same place as the waiting_over depends rule).

## 4. Test rows (tests/policy-compare-card.test.mjs), each fails on base
Engine-backed (build the record, run decide, build a two-column card; second column = holding with no facts):
| Id | Input (first column) | Expected limit_payable cell |
|---|---|---|
| R2-01 | confirmed `ambulance_limit` {amountMinor:300000}, "Is ambulance covered?" | yes / limit_confirmed / user_confirmed / citation null |
| R2-02 | confirmed amountMinor 0 | not_read (engine depends no_rule -> no_limit_found) |
| R2-03 | own_pdf printed 300000 (extracted_unverified) | not_read / no_limit_found |
| R2-04 | reviewed term {amountMinor:300000} with citation | not_read (engine guarded) / no_limit_found |
| R2-05 | machine-read term kind amount | not_read / no_limit_found |
| R2-06 | "Is ambulance covered in full?" + confirmed 300000 | not_read / limit_vs_amount |
| R2-07 | confirmed `day_care_covered` true | not_read / no_limit_found |
| R2-08 | confirmed 300000 plus reviewed term 500000 | not_read / no_limit_found |
| R2-09 | second column (no facts) of any card above | not_read / no_text (L4: every term source none) |
| R2-10 | single mode card (one holding, R2-01 input) | rows length 1, row id covered_excluded |
Forged results (direct call of `limitCellFromDecide`, base = R2-01 result, one field changed):
| Id | Change | Expected |
|---|---|---|
| R2-11 | holdingId other | holding_mismatch |
| R2-12 | row 'P03', reason 'no_holding' | not_read / no_holding |
| R2-13 | ask 'what_limit' | ask_not_cover |
| R2-14 | complete false | not_complete |
| R2-15 | values [] | limit_value_missing |
| R2-16 | values[0].confirmed false | limit_unverified |
| R2-17 | values[0].kind 'days' | limit_value_unclear |
| R2-18 | values[0].n 0 | limit_value_unclear |
| R2-19 | terms sources ['reviewed'], citations [{page:4, quote 'SYN quote text twelve+ chars', documentSha256 'a'x64}] | yes / limit_confirmed / wording / citation page 4 |
| R2-20 | sources ['reviewed'], citations [] | no_citation |
| R2-21 | sources ['schedule_confirmed','schedule_printed'] | basis_unknown |
| R2-22 | verdict 'depends', reason 'limit_needs_si_band' | not_read / limit_needs_si_band |
| R2-23 | result whose `values` getter throws | reason_unknown |
| R2-24 | percent_of_si n 1000 | yes / limit_confirmed |
Contract:
| Id | Input | Expected |
|---|---|---|
| R2-25 | valid compare card with a limit_payable cell state `no` | validate errors include `cells` |
| R2-26 | same with `depends` | errors include `cells` |
| R2-27 | R2-01 card | valid; row 2 cells unaffected; user_share and cashless rows still not_read / row_not_built |
- Existing rows to update (only these): E23 (`card.rows.slice(2)` -> `slice(3)`, and assert `card.rows[2].cells` deep-equals `limitCellFromDecide` per column); R1-20 (`COMPARE_CARD_BUILT_ROWS` list gains `limit_payable`; the `filledOther` probe moves from `rows[2]` to `rows[3]`). No other existing assert changes.

## 5. Measurement (scripts/eval-compare-card.mjs), two new lines after the waiting_over lines
- M1 over the existing 133 cases: expected limit_payable state = `yes` only for (ambulance, conf_true); every other cell `not_read`; any `no`/`depends` is wrong. Line: `limit_payable: of 133 cases, 9 rows filled, 0 wrong; cells 10 of 266 filled`.
- M2 limit grid: the 12 inputs G01-G12 below, each paired (first column) with every one of the 12 (second column) = 144 cards, 288 cells. Expected: a cell is yes only when its holding's facts are exactly the confirmed 300000 ambulance limit (G01 and G08 build the same facts) AND the pair's question is the plain "Is ambulance covered?" (first column not G08/G09); every other cell not_read. Count: first column G01 = 12 cells; second column G01 or G08 under the 10 plain questions = 20 cells; 32 cells; rows = 12 + 9x2 = 30. Line: `limit_payable limit grid: of 144 cases, 30 rows filled, 0 wrong; cells 32 of 288 filled`.
  G01 confirmed 300000; G02 confirmed 0; G03 printed 300000; G04 reviewed {amountMinor:300000} cited; G05 same, citation null; G06 machine-read kind amount;
  G07 reviewed kind none; G08 "Is ambulance covered in full?" + confirmed 300000; G09 confirmed day_care true ("Is day care covered?");
  G10 reviewed {bp:100}; G11 confirmed 300000 + reviewed 500000; G12 no facts.
  Each pair uses one question: the first column's question; the second column's facts are built under that same question (facts are keyed by factKey, so mismatched facts read as no_text / no_limit_found).
- Exit 1 when any limit cell is wrong. Existing lines unchanged.

## 6. Gates
- G-a replay: decide.js and every engine file untouched -> `git diff --stat origin/main -- src/features/policy-record/decide.js` empty. Card-level: every covered_excluded and waiting_over cell over the 133 cases and the CARD-R1 wait grid is identical base vs branch.
- G-b: eval script prints the two lines above with 0 wrong; earlier lines unchanged.
- G-c: card test file + importers, check:architecture, eval:safety, diff --check; full suite on local PG (contracts change = tier full).
