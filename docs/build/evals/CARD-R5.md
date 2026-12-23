# CARD-R5: cited standard-exclusion note in the covered_excluded cell (issue #827, child of #805)

Shadow only. Flag `CHAT_CARD_SHADOW_ENABLED` stays off. Card + contract only; the engine is not edited (it already returns `notes`, TPR W3e).

## 1. Meaning
- The engine's `notes` list carries `{kind:'standard_exclusion', termKey, code, page, quote, documentSha256}` when the policy prints an exclusion in the IRDAI standard words (W3e option b). It is a cited fact, never a verdict.
- The card puts at most one such note into the `covered_excluded` cell of that policy. The cell's state, reason, basis and citation never change because of a note.
- Reach today: `fillQuestionForm` never produces an `excl.*` term key, so a note only appears for a form that carries one (as the W3e tests build). The row is ready for when the question form learns exclusion topics.

## 2. Note rules N1-N6, new `noteOfResult(result, holdingId)` in compare-card.js, used by `cellFromDecide` only (first match wins)
| Rule | Condition | note |
|---|---|---|
| N1 | result not an object or holdingId mismatch | null |
| N2 | `result.row` matches `/^P0[1-6]$/`, or `result.ask !== 'is_covered'` | null |
| N3 | `result.notes` not an array | null |
| N4 | first entry that is an object with `kind === 'standard_exclusion'`, `termKey` in `result.termKeys`, integer `page >= 1` | that entry; none -> null |
| N5 | note = `{ kind: 'standard_exclusion', citation: cardCitation({ page, quote, documentSha256 }) }` (quote outside 12..160 code points -> quote null, quoteOmitted true; bad sha -> null) | the note |
| N6 | any throw | null |
- `cellFromDecide` sets `note` from `noteOfResult` on every cell it returns, including not_read cells, except the holding_mismatch cell (N1). Waiting, limit and share cells keep `note: null`.

## 3. Contract (flip I9)
- K1 a cell note is `null` or an object with exactly keys `kind, citation`, `kind` in `COMPARE_CARD_NOTE_KINDS`, and `citation` passing the same checks as a cell citation (`citationErrors`); else `cell_note`.
- K2 a non-null note on any row other than `covered_excluded` -> `cell_note`.
- K3 update the reserved-slot comment: "a cited standard-exclusion note may sit in a covered_excluded cell (CARD-R5); every other cell note is null".
- E27 changes: a forged `{kind:'standard_exclusion'}` note (no citation) still gives `cell_note`; a valid note now passes.

## 4. Test rows R5-01..
Engine-backed (FORM = the W3e form: ask is_covered, term_keys ['excl.18'], member self; record via productTerms.standardClauses; two-column card, second holding no clauses):
| Id | Clauses on the first holding | Expected first covered_excluded cell note |
|---|---|---|
| R5-01 | one clause excl.18, page 9, quote 'SYN maternity clause quote', sha 'a'x64 | {kind standard_exclusion, citation {page 9, quote, quoteOmitted false, documentSha256}} ; cell state/reason equal to R5-02's |
| R5-02 | none | null |
| R5-03 | clause termKey excl.05 (not asked) | null |
| R5-04 | clause page 0 | null |
| R5-05 | clause quote 200 chars | citation quote null, quoteOmitted true |
| R5-06 | clause sha 'xyz' | citation documentSha256 null |
| R5-07 | two clauses excl.18 pages 9 and 11 | page 9 |
| R5-08 | standardClauses 'x' (non-array) | null |
| R5-09 | second column of R5-01 | null |
| R5-10 | single mode R5-01 | note present on the single cell |
| R5-11 | R5-01 card: waiting_over, limit_payable, user_share cells | note null |
Forged: R5-12 `notes` getter throws -> note null, cell otherwise equal; R5-13 holdingId mismatch -> note null.
Contract: R5-14 note on a waiting_over cell -> cell_note; R5-15 note with extra key -> cell_note; R5-16 kind 'other' -> cell_note; R5-17 citation page 0 -> cell_note; R5-18 valid note -> valid.
- Lead and shadow event unchanged: R5-19 the lead of R5-01 equals the lead of R5-02.

## 5. Measurement (eval script), one new line after the user_share lines
- M1 over the 133 cases: every covered_excluded note null. Line: `standard_exclusion note: of 133 cases, 0 notes, 0 wrong`.
- M2 note grid: inputs R5-01..R5-08 (the clause lists of section 4) as first column x the same 8 as second column = 64 cards, 128 covered_excluded cells, all under FORM.
  Expected per cell from its own clause list: a note for R5-01, R5-05, R5-06, R5-07; null otherwise; and the note's citation as section 4 says. Count: 4 x 8 + 4 x 8 = 64.
  Line: `standard_exclusion note grid: of 64 cases, 64 notes of 128 cells, 0 wrong`. Exit 1 on any wrong note or any non-null note outside covered_excluded.
- Probed on origin/main 6082aeb0: every R5 input's covered_excluded cell is not_read / no_text (FORM has no term data); the engine returns the notes as section 4 lists (page 0 and the 200-char quote pass through raw, the card filters them).

## 6. Gates
- Engine untouched (empty diff on the engine file). Card cells other than `note` identical base vs branch over the 133 cases and every grid.
- Card test file + importers, check:architecture, eval:safety, diff --check; full suite on local PG (contracts change).
