# CARD-R1 evals: comparison card row 2, "waiting period over" (waiting_over)

Task: fill the `waiting_over` row of the comparison card (contract `policy-compare-card/v1`) from a new, verdict-neutral wait trace in the verdict
engine. Shadow only: `CHAT_CARD_SHADOW_ENABLED` stays off; the shadow event (`src/backend/services/chat-card-shadow.js`) is not changed.
Parent: CARD-D1 (issue #814, PR #816). Base: origin/main 95525f36.

Rule of the card (unchanged): a cell is yes or no only from a user-confirmed fact or a `reviewed` term with a page; anything else is not_read.
A missing member date, an unread wait, a Nil cell or a zero wait is never a yes and never a no.

## 1 Engine trace (`src/features/policy-record/decide.js`)

T1. `DECIDE_VERSION` becomes `'decide/v4'`. No other constant changes.
T2. Every answer gets one new key `waits` (an array; `[]` in `shell()` defaults, so stop rows and every non-`is_covered` ask carry `waits: []`).
T3. `waits` is computed in `run()` after every verdict field, by a new function `waitTrace(ctx, termKeys)`, only when `read.ask === 'is_covered'`.
    It feeds no verdict, reason, row, detail, complete, values, gaps, citations, pages, quotes or notes. `evaluateWaits` and every predicate stay
    byte-identical (no refactor of existing functions; helpers `applicableWaits`, `analyse`, `anchorDate`, `waitEnd`, `parseIso`, `sourceLabel`,
    `citationsOf` are called, not changed).
T4. For each key of `termKeys` in order, for each wait of `applicableWaits(ctx, key)` in order, with `info = analyse(ctx, wait)`:
    | order | condition (first match) | entries |
    |---|---|---|
    | a | `info.D === null` | one, state `not_read` |
    | b | `info.st === 'not_stated'` | one, state `not_stated` |
    | c | conflicting (same test as decide.js:326) or `info.st !== 'covered_after_wait'` or length not days/months with n >= 0 | one, state `length_unknown` |
    | d | `info.nv.n === 0` | one, state `none` |
    | e | `ctx.members.length === 0` | one, state `anchor_missing` |
    | f | per member of `ctx.members`: `parseIso(member.insuredSince) === null` | one per such member, state `anchor_missing` |
    | g | per member otherwise: anchor and anchorConfirmed exactly as decide.js:342-343, `end = waitEnd(anchor, info.nv)` | one per member, `ended` when `ctx.today > end`, else `running` |
T5. Entry keys, exactly: `termKey` (the cover key), `waitKey`, `state`, `source` (`sourceLabel(info.D)`), `lengthConfirmed` (`info.yn`), `kind`
    (`info.nv.kind`), `n` (`info.nv.n`, null when not a safe integer), `end` (ISO string in g, else null), `anchorConfirmed` (boolean in g, else null),
    `citation` (`citationsOf(info)[0] ?? null`, same object shape). The answer stays deep-frozen. Entries carry no member id, no insuredSince.

## 2 Card cell (`src/features/policy-record/compare-card.js`, new export `waitCellFromDecide(result, column, holdingId)`)

First matching line wins. Pure, never throws (any throw -> not_read `reason_unknown`).
| # | condition | state | reason |
|---|---|---|---|
| W1 | result not an object, or `result.holdingId !== holdingId` | not_read | holding_mismatch |
| W2 | `result.row` matches `/^P0[1-6]$/` | not_read | result.reason (token, else reason_unknown) |
| W3 | `result.ask !== 'is_covered'` | not_read | ask_not_cover |
| W4 | `result.waits` not an array, or no object entry | not_read | no_wait_found |
| W5 | first object entry whose state is not `running`/`ended` | not_read | not_read -> wait_not_read; not_stated -> wait_not_stated; length_unknown -> wait_length_unknown; none -> wait_none_unclear; anchor_missing -> anchor_missing; anything else -> reason_unknown |
| W6 | any entry `lengthConfirmed !== true` | not_read | wait_unverified |
| W7 | any entry `anchorConfirmed !== true` | not_read | anchor_printed |
| W8 | every entry source `schedule_confirmed` | basis user_confirmed, citation null | (go to W10) |
| W9 | every entry source in {schedule_confirmed, reviewed}: first `reviewed` entry whose citation has an integer page >= 1, mapped by the same rule as `citationOf` (quote kept at 12..160 code points, else quote null + quoteOmitted true; sha kept only if 64 hex) | basis wording | (go to W10); no such citation -> not_read `no_citation`; any other source -> not_read `basis_unknown` |
| W10 | any entry `running` | no | wait_running |
| W11 | otherwise (every entry `ended`) | yes | wait_ended |
Cell keys unchanged (`column, state, reason, basis, citation, note`; note null). No end date is shown in the cell (no date field in v1).
`buildCompareCard`: the `waiting_over` row (compare mode only; single mode keeps one row) uses `waitCellFromDecide(results[i], i, holdingIds[i])`.
Rows `limit_payable`, `user_share`, `cashless_or_pay_first` stay `not_read`/`row_not_built`. The lead still reads only covered_excluded.

## 3 Contract (`src/contracts/policy-compare-card.js`)

K1. New export `COMPARE_CARD_BUILT_ROWS = Object.freeze(['covered_excluded', 'waiting_over'])`.
K2. Invariant I7 becomes: a cell of a row outside COMPARE_CARD_BUILT_ROWS must be not_read/row_not_built (error `cells`); a `waiting_over` cell may be
    yes, no or not_read but never depends (error `cells`). covered_excluded unchanged. The file header comment says rows 1 and 2 are built.

## 4 Eval rows (tests in `tests/policy-compare-card.test.mjs`, prefix R1; engine rows in `tests/policy-record-decide.test.mjs`, prefix WT)

Fixture for the cover: `maternity_covered {value:true}` user_confirmed. Member self, insuredSince 2020-01-01. today 2026-12-22.
`conf(fk, value)` = user_declaration/user_confirmed row; `anchor(iso)` = confirmed `continuous_coverage_since {iso}`.
| id | input | pinned waiting_over cell |
|---|---|---|
| R1-01 | conf(waiting_maternity, {days:730}) + anchor 2026-01-01 | no / wait_running / user_confirmed / citation null |
| R1-02 | conf(waiting_maternity, {days:730}) + anchor 2020-01-01 | yes / wait_ended / user_confirmed |
| R1-03 | no wait fact, no term (wait unread) | not_read / wait_not_read (must stay distinguishable from R1-02) |
| R1-04 | R1-02 with member insuredSince null | not_read / anchor_missing (never a no) |
| R1-05 | conf(waiting_maternity, {days:730}), no anchor fact (printed date only) | not_read / anchor_printed |
| R1-06 | waiting_maternity {days:730} own_pdf extracted_unverified + anchor 2020 | not_read / wait_unverified |
| R1-07 | conf(waiting_maternity, {value:false}) (Nil cell) + anchor 2020 | not_read / wait_length_unknown |
| R1-08 | conf(waiting_maternity, {days:0}) + anchor 2020 | not_read / wait_none_unclear |
| R1-09 | conf(waiting_maternity, {days:730}) + anchor 2019-01-01 (before insuredSince) | not_read / anchor_printed |
| R1-10 | reviewed term wait.maternity {days:730}, page 7, quote 24 chars + anchor 2020 | yes / wait_ended / wording / page 7, quote kept |
| R1-11 | R1-10 with anchor 2026-01-01 | no / wait_running / wording / page 7 |
| R1-12 | machine-read term wait.maternity (trust extracted_unverified) + anchor 2020 | not_read / wait_unverified |
| R1-13 | R1-10 with citation page 0 | not_read / no_citation |
| R1-14 | R1-10 with a 190-char quote | yes, quote null, quoteOmitted true, page kept |
| R1-15 | day care confirmed covered, no wait data | not_read / no_wait_found |
| R1-16 | two members (self 2020-01-01, spouse 2025-06-01) + conf {days:730} + anchor 2020 | not_read / anchor_printed (spouse anchor not confirmed) |
| R1-17 | forged: result with waits entry state `ended`, lengthConfirmed true, anchorConfirmed true, source `read` | not_read / basis_unknown |
| R1-18 | forged: waits entry state `zzz` | not_read / reason_unknown |
| R1-19 | results swapped vs holdingIds | both waiting_over cells not_read / holding_mismatch |
| R1-20 | validator: waiting_over cell `depends` -> `cells`; limit_payable cell `yes` -> `cells`; waiting_over yes with basis wording and no citation -> `cell_citation` |
| R1-21 | E23 updated: rows 3 to 5 not built; waiting_over cells from the mapper |
| R1-22 | lead unchanged: R1-02 + R1-03 card lead equals the lead of the same card with the waiting_over row all not_read |
| WT-01 | O01 updated: OUTPUT_KEYS gains `waits`; engineVersion `decide/v4` (and combine-word test line 54) |
| WT-02 | every R1 input: verdict, reason, row, detail, values, gaps, citations equal to the same input on decide/v3 (pinned literals from base) |
| WT-03 | `waits` is `[]` for ask how_much / waiting / cost_share and for every stop row |
| WT-04 | `waits` entries have exactly the T5 keys and no `insuredSince`, member id or holding id |
| WT-05 | R1-02 trace: one entry {termKey cover.maternity, waitKey wait.maternity, state ended, source schedule_confirmed, lengthConfirmed true, kind days, n 730, end '2022-01-01' (later of day and calendar end per waitEnd), anchorConfirmed true, citation null} — the builder pins the end value it reads from `waitEnd`, after checking it against waitEnd by hand |

## 5 Gates

G-a. Replay `hub/plan/tpr/card-r1/replay.mjs <base> <branch>`: 284,760 checks, 0 diffs with only `waits` and `engineVersion` removed; `--plant` shows 1 diff.
G-b. `node scripts/eval-compare-card.mjs`: covered_excluded line unchanged (133 cases, 42 rows, 46 of 266 cells, 0 wrong); new waiting_over lines over the
     133 cases (0 filled, 0 wrong) and over a 12-variant wait grid (two-policy pairs, expected states fixed in the script independent of the mapper:
     yes only for R1-02/R1-10 shapes, no only for R1-01/R1-11 shapes); exit 1 on any wrong cell.
G-c. Card test files, `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety`, `git diff --check`, full suite on local PostgreSQL with
     `REQUIRE_POSTGRES=1` (contracts tier).

## 6 Measurement script (`scripts/eval-compare-card.mjs`)

M1. Keep the four existing lines with the same values (133 cases, 42 rows filled, 0 wrong; 46 of 266 cells). Header comment says six lines.
M2. Line 5: `waiting_over: of 133 cases, <r> rows filled, <w> wrong; cells <c> of 266 filled` over the original case set (expected: every cell not_read).
M3. Line 6: `waiting_over wait grid: of 144 cases, <r> rows filled, <w> wrong; cells <c> of 288 filled` over all ordered pairs of 12 maternity wait
    variants shaped as R1-01..R1-12. Expected table fixed in the script: R1-01 no, R1-02 yes, R1-10 yes, R1-11 no, every other variant not_read.
    A cell is wrong on any state mismatch, and also when yes/no comes from any variant other than those four.
M4. Exit 1 on any wrong cell in any set.
