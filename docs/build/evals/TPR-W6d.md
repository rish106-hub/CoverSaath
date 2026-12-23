# TPR-W6d evals: "which policy" question form for the comparison card (shadow only)

Parent epic #805. Branch `tpr/w6d-which-policy` off origin/main `95525f36`. Committed before any matcher code.

## Goal

Code recognises a question that asks which of the household's own policies covers, or is cashless for, one named treatment,
so the comparison card can answer it later. No other question changes its reading.

## Sets

- Fixed set: `tests/helpers/which-policy-corpus.mjs`, 35 `compare` rows and 56 `not` rows. Synthetic only.
- Held-out set: 100 rows written by a separate author who never saw the matcher or the fixed set. It is scored once on the design
  prototype and once on the built code, counts only, and is never used to tune word lists.

## Base (origin/main `95525f36`, `fillQuestionForm` called directly)

| set | rows | result |
| --- | --- | --- |
| compare | 35 | 0 recognised as a comparison; 33 `unaccounted_word`, 1 `bank_canonical_incomplete`, 1 complete as a single-policy question (P06) |
| not | 56 | 0 recognised as a comparison; 5 complete as single-policy questions (X02, X04, X06, X09, X10) |

## Pass

- E1: 0 of the 56 `not` rows are recognised as a comparison.
- E2: `fillQuestionForm` and `readModelForm` return the same value on base and branch for every row of the fixed set and of `tests/question-form.test.mjs`.
- E3: every existing decline matcher wins over the comparison reading: a message any of them accepts is never a comparison.
- E4: the recognised row names the right topic and the right asks (`cover`, `cashless`).
- E5: recognised counts are reported base -> branch for the fixed set and the held-out set; the gap between them is the headline.
- E6: held-out wrong readings (a `not` row recognised) are reported as they are, never hidden.
- E7: `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety` and `git diff --check` pass.

## Out of scope

Serving the card, wiring the caller, flag changes, migrations, `src/contracts/policy-compare-card.js`, `compare-card.js`, `decide.js` and their tests.
