# EB-A5b: open the stored value in both record loaders (evidence bundle stage A5, study item 3)

Branch `fix/eb-a5b-loader-unwrap`, base `origin/main` after `git fetch`.

## Facts (read from code)

- `MemoryFactRepository.listCurrent` (`src/backend/repositories/memory-fact-repository.js:54`) returns `value` as the opened
  sealed JSON, unchanged.
- Two shapes are stored in `household_memory_facts.value_enc`:
  - pipeline rows seal an envelope `{ alternatives, value }` (`holding-pipeline-repository.js:473`, `:590`, `:635`);
  - `insertFact` / `resolveByUser` seal the bare value (`memory-fact-repository.js:130`; callers write `true`/`false`, strings,
    arrays, `{ text }`, and enum values `{ value: 'x' }`).
- `buildPolicyRecord` reads `row.value` as the value itself and `row.alternatives ?? []` (`build-record.js:36-39`).
- The two live loaders pass `listCurrent` rows straight in: `card-inputs.js:34` (`createCardInputs().load`) and
  `chat-record-path.js:70` (`loadByDefault`).

## Spec (pinned)

1. New pure module `src/backend/services/memory-fact-rows.js` exporting `openedMemoryFact(row)`:
   - when `row.value` is a plain object whose own keys are exactly `alternatives` and `value` and `Array.isArray(row.value.alternatives)`:
     returns `{ ...row, value: row.value.value, alternatives: row.value.alternatives }`;
   - otherwise returns `row` unchanged (same object).
2. `card-inputs.js:34-35` and `chat-record-path.js:70-72` pass `facts.map(openedMemoryFact)` as `memoryFacts`.
3. No other file changes; `listCurrent` and `holding-setup-service.js:104` are untouched.

## Pass

- P1 `tests/memory-fact-rows.test.mjs` (new): envelope with non-empty alternatives -> value opened and alternatives lifted;
  envelope with `value: null` -> value null; bare enum `{ value: 'monthly' }` -> same object, unchanged; bare `true`, bare string,
  bare array, bare `{ text }` -> unchanged; an object with keys `value`, `alternatives` and a third key -> unchanged;
  `alternatives` not an array -> unchanged; `null` value -> unchanged.
- P2 one row each through the real loaders with a stub `listCurrent` returning one envelope row and one bare enum row:
  `createCardInputs(...).load` and the default loader reached via `finishRecordShadow` (no `recordInputs`); the loaded
  `memoryFacts` hold the opened value and lifted alternatives, and the enum row unchanged.
- P3 before -> now on the study's trial (`hub/plan/evidence-bundle/scripts/loader-shape-probe.mjs`, extended to call the real
  loaders): schedule values in the record are `{ value, alternatives }` before and the bare value after; record verdicts for
  the three probed questions unchanged.
- P4 every test in `docs/build/evals/EB-A5b.files` (278 files: direct and transitive importers of the two loaders, plus the new
  test) runs with PG on and fails no test that passes on base (`origin/main` fails 7 restore-ledger script tests today);
  `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety`, `git diff --check origin/main HEAD` exit 0.

## Fail

- Any change to `listCurrent`, `chat-v1-service.js`, `memory-service.js`, contracts or migrations; an enum or bare row changed.
