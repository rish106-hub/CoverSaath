# EB-A5a: two schedule-reader errors (evidence bundle stage A5, study item 2)

Branch `fix/eb-a5a-reader-definitions`, base `origin/main` 7ae0449f. Design and adversarial review (Opus):
`CoverSaath.private/hub/plan/evidence-bundle/A5a-DESIGN.md`, `A5a-REVIEW.md` (section 5 holds the pinned source).

## Errors (reproduced on base)

- (a) `Specific waiting period: means a period up to 36 months ...` is read as `waiting_specific/specific_diseases` = 1095 days
  (colon, pipe and numbered-row paths). Same class: definition sentences read as grace, free look, PED wait, room-rent text.
- (b) `Cumulative bonus: 10% of sum insured for every claim-free year, up to 50%` is read as year 1 = 10%, year 2 = 50%,
  `ncb_max` 50% (also `scripts/fixtures/synthetic-eval-policy.mjs:38`).
- (c, same function, found in review) `Year 10%` / `1st year 10%` is read as year 1 = 0%.

## Pinned change (copy from A5a-REVIEW.md section 5, exact)

1. Rule A, `src/features/policy-facts/deterministic-extractors.js`: constants `DEFINITION_TEXT`, `DEFINITION_LEAD`, `PERIOD_LEAD`,
   `WAITING_BOUND` before `const MAX_LIMIT_TEXT = 60;`; one guard line in `readPair` right after `const { rest } = split;`.
2. Rule B, `src/features/policy-facts/normalisers.js`: constants `NCB_PERCENT`, `NCB_SEP`, `NCB_YEAR`, `NCB_PLAIN`, `NCB_LABELLED`
   before the `parseNcbTiers` JSDoc; two guard lines right after `const percents = ...`; JSDoc line updated.
3. Fix C, same file: the `labelled` regex separator between year number and percent becomes `(?:\s*[:\-]\s*|\s+)`.

Fail-safe: when unsure the reader yields no fact.

## Frozen corpus

`tests/helpers/schedule-reader-a5a-corpus.mjs` (committed with this file, before any code): 130 rows, `[id, set, text, expected,
twin]`; 69 `out`, 55 `in`, 5 `cost` (accepted refusals), 1 `residual` (known open leak, reads today and after). Each `out` row has
a correct twin sharing its opening words.

## Pass

- P1 new `tests/schedule-reader-definitions.test.mjs`: for every corpus row read from the helper, `extractFacts([chunk(text)])`
  formatted with the review's formatter (`A5a-REVIEW.md` section 6 head, verbatim) equals `expected`; row counts per set are
  69 / 55 / 5 / 1; every `out` and `cost` row expects `none`, except three rows that also hold a genuine row, which is still read: `A-O24` `grace_period/-=30`, `A-O40` `free_look_period/-=15`, `B-O24` `ncb_max/-=5000`.
- P2 `tests/policy-facts-normalisers.test.mjs:88` ("10%, 20%, 30%" -> years 1-3) and the labelled `Year N:` rows pass unchanged.
- P3 base-vs-branch probe (lead runs `probe2.mjs` base vs branch): every `out` row differs from base, every `in` row equals base,
  0 mismatches.
- P4 fixture sweep (lead runs `sweep.mjs` over every synthetic policy document in `scripts/fixtures/`): before 48 facts ->
  after 45. The only removed rows: eval schedule `ncb_tier/year_1` 10%, `ncb_tier/year_2` 50%, `ncb_max` 50%. Nothing added.
- P5 every file in `docs/build/evals/EB-A5a.files` (direct and transitive importers of both modules) passes with PG on:
  before (base) and now counts reported, 0 fail, 0 skipped; `npm run test:changed`, `npm run check:architecture`,
  `npm run eval:safety`, `git diff --check origin/main HEAD` exit 0.

## Fail

- Any `in` row changes, any fact added by the sweep, any test weakened, any file changed outside the two modules, the new test
  and this eval set.

## Open (reported, not built)

- Residual R-01: "Period of 36 months from inception during which ..." has no cue and still reads 36 months.
- A partial labelled list takes its maximum from the last printed tier.
- "Maximum cumulative bonus" does not match the `ncb_max` label; "As defined in Annexure" is read as room-rent text.
