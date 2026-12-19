# Plan I742: a structuring run-cap refusal gets its own code; size the per-call reservation from the payload

Base: origin/main 21498b62 (fetched 2026-12-19). Every file:line below was read with `git show origin/main:<path>`.
Issue: #742. Evals: `docs/build/evals/I742.md`. EVALS list: `docs/build/evals/I742-tests.txt` (228 test files).
No migration. No prompt change. No route change. No frontend change (see "BFF counterpart").
Risk class: AI cost path plus a job status code. The `src/features/ai-analysis/` change puts the PR in the full-suite CI tier.

## Root cause (traced on base)

1. Refusal: `src/features/ai-analysis/model-gateway.js:173-176`. `budget.reserve(reservationUsd)` returns null, the gateway emits
   `budget_refused` and throws `{ code: 'budget_refused' }`.
2. The extractor swallows it: `src/features/policy-structuring/extractor.js:116-119`. It catches the error, marks the batch
   `skipped / budget_stop` and sets `stop = 'budget_stop'`. Every later batch is then skipped with reason `budget_stop` (line 104).
   It returns `budgetStopped: true` (line 131). Nothing is thrown, so the service's `.catch` (which already maps
   `budget_refused` to `STRUCTURING_BUDGET_REFUSED`, `policy-structuring-service.js:32-36`) is never reached.
3. The outcome becomes `failed`: `src/features/policy-structuring/outcome.js:41-44` (`budget_stop_before_half` and/or
   `skipped_share_above_maximum`). `structurePolicyDocument` returns `{ outcome, extraction, ... }` (`index.js:114-124`).
   `result.extraction.budgetStopped` is exposed.
4. Wrong code: `src/backend/services/policy-structuring-service.js:222-223` sees any `evidenceOutcome === 'failed'` and stores
   `STRUCTURING_EVIDENCE_INSUFFICIENT`.
5. Reservation: `src/features/ai-analysis/structuring-runtime.js:21` sets
   `reservationUsd = (maxInputBytes * inputRate + maxOutputTokens * outputRate) / 1e6` with defaults 64_000 and 16_000 (line 12).
   Line 69 passes that same fixed amount on every call. The payload never enters the sum.
   - 108_000 micro-USD = 64_000·a + 16_000·b, so 4a + b = 6.75 (a, b = $/M input and output rates).
   - Every rate pair that fits puts the output term (16_000·b) between 44_000 and 108_000 micro-USD. Twice the actual cost is
     50_000 micro-USD.
   - So sizing only the input term cannot reach the 2x target. The output cap sent to the provider must also come down, and
     that needs a measurement (Step 0).

## Decisions (pinned)

- D1 Code: reuse the existing `STRUCTURING_BUDGET_REFUSED`. No new name.
  - It is already in every closed registry:
    - `STRUCTURING_FAILURE_CODES` (policy-structuring-service.js:28-31)
    - `GATEWAY_CODE_MAP` (line 33)
    - the route code list (v1-backend-routes.js:179)
    - the `priorErrorCode` pattern pass-through (v1-backend-routes.js:224-225)
    - the logger level for gateway code `budget_refused` = info (logger.js:77)
    - the BFF `whyFromBackendCode` → `"budget"` (Knowvia Frontend `src/adapters/documents-contract.ts:51`)
    - the BFF test (`tests/server/documents-bff.test.ts:509`)
  - A new `STRUCTURING_BUDGET_EXHAUSTED` would need edits to 4 closed lists across 2 repos for the same user meaning.
    Override is open question Q1.
- D2 Condition: `result.outcome.evidenceOutcome === 'failed' && result.extraction?.budgetStopped === true` → budget code.
  - Any other failed outcome keeps `STRUCTURING_EVIDENCE_INSUFFICIENT`.
  - A `partial_review_required` run that was budget-stopped still commits as today (unchanged).
  - Reconcile budget stops do not change the outcome (reconciler.js:185-188 only skips). They are out of scope.
- D3 Shape: the budget branch stores `{ status: 'failed', errorCode: 'STRUCTURING_BUDGET_REFUSED' }` with **no** `evidenceOutcome`.
  - This is the same shape as the existing thrown-budget path (service line 230).
  - `jobBody` (line 85-92) then reports `failed_processing`: processing did not finish, and the evidence was not judged.
  - `start()` still answers 409 `STRUCTURING_RESTART_REQUIRED` with `priorErrorCode: 'STRUCTURING_BUDGET_REFUSED'` (line 182-183).
- D4 Log: the budget branch also calls `onError({ code: 'STRUCTURING_BUDGET_REFUSED', gatewayCode: 'budget_refused' })`
  (info level, logger.js:77), so the stop is visible in logs.
- D5 Reservation per extract or reconcile call, computed in `structuring-runtime.js` from the exact contract the gateway builds:
  - `inputUnits = bytes(contract.system) + bytes(contract.evidence) + bytes(JSON.stringify(TASK_OUTPUT_SCHEMAS[task] ?? {})) + DISPATCH_CEILING_OVERHEAD_BYTES`
    - `contract = buildPromptContract(task, input)` from `./prompts.js`, pure.
    - `DISPATCH_CEILING_OVERHEAD_BYTES` (512) from `./ai-sdk-runner.js:37`.
  - `reservationUsd = min(config.reservationUsd, (inputUnits * inputRate + config.maxOutputTokens * outputRate) / 1e6)`.
  - Bytes are at least tokens (the same worst case as today), and the provider is sent exactly `config.maxOutputTokens`
    (gateway line 193 `bounded.maxOutputTokens`). So the estimate stays a hard upper bound.
  - `config.reservationUsd` stays the gateway `maxReservationUsd` and the startup check against the run budget (line 22-24),
    unchanged.
  - The `min` only bites when evidence is close to 64 KB, where it equals today's amount (no regression). The largest real
    batch is 3 chunks under the 16 KB privacy gate each (`policy-structuring/index.js:23`) plus the catalog, well below.
- D6 Output cap: lower the code default `STRUCTURING_GATEWAY_LIMITS.maxOutputTokens` (structuring-runtime.js:12) from 16_000
  to N, with N from Step 0. The env override `STRUCTURING_MAX_OUTPUT_TOKENS` stays.
  - No gateway change. No per-call output parameter.
  - Thinking (Gemini 3.x, structuring gets no thinking option, prompt-pack.js:571-577) counts inside `maxOutputTokens`.
  - If thinking were billed outside the cap, the gateway already books the reservation and stops the run with
    `reservation_exceeded` (gateway line 223-231, 242). That is the fail-safe direction.
- D7 Health alert (issue fix 3): follow-up task T4, not this PR. It needs T1 merged. Smallest place: `scripts/ops/health-check.mjs`.
  - Add a `QUERIES.structuringBudget` SELECT over the last hour:
    `SELECT COUNT(*) AS refused_count FROM policy_structuring_jobs WHERE error_code = 'STRUCTURING_BUDGET_REFUSED' AND finished_at >= ?`
    - Plain columns only. `finished_at` is ISO text (migration 010 line 55), so compare it with an ISO string param.
    - Not `app_events.outcome = 'budget_refused'`: that also counts routine chat per-household cap refusals (noisy), and the task
      is in the sealed `payload_enc`.
    - Known gap: a budget-stopped run that still commits as partial is not counted.
  - Add a `checkStructuringBudget` in the loop (line 54) that gives breach `STRUCTURING_BUDGET_STOP` when the count is above 0.
  - Add a row in `tests/ops-health-check.test.mjs`. That file already asserts that every query is a SELECT naming no sealed column.

## Step 0 (main thread, read-only prod, before T2): measure N

- On the API host, read-only: the max and p50 `outputTokens` of `policy_structuring_extract` provider calls that ended `ok` over
  the last 30 days. Source: `logger.provider` lines (create-server.js:154-155 log `task`, `outcome`, `inputTokens`,
  `outputTokens`) in the API container log. Counts only, nothing copied off the host.
- Also read (names and values of rates only, no keys) `LLM_INPUT_USD_PER_MILLION`, `LLM_OUTPUT_USD_PER_MILLION`,
  `STRUCTURING_MAX_OUTPUT_TOKENS`, `STRUCTURING_MAX_INPUT_BYTES`.
- Reasoning tokens: usage comes from `result.totalUsage.outputTokens` (ai-sdk-runner.js:135). Before pinning N, check in the
  installed `@ai-sdk/google` whether Gemini `thoughtsTokenCount` is included in `outputTokens`.
  - If it is not included, the measure is output plus reasoning tokens (also the logged cost would undercount; report it as
    its own bug).
  - The cap must cover thinking: prompt-pack.js:560 notes that a low cap cuts the JSON short.
- Rule: `N = max(8_192, roundUp1024(1.5 * maxObserved))`, capped at 16_000.
  - If N comes out at 16_000, the 2x target is not reachable without truncation risk. Report it and ship T1 plus the D5 input
    sizing only (the Q2 fallback).
- Pin the measured p50 output tokens as `P50_OUT` in evals row R4.

## Task split

- [ ] T1 Budget-stop code | backend structuring service | `src/backend/services/policy-structuring-service.js`, `tests/structuring-failure-code.test.mjs`, `tests/policy-structuring-jobs.test.mjs`, `tests/structuring-budget-i742.test.mjs` (new, pipeline-level rows) | Sonnet
  - Export a pure `finishFieldsFor(result)` next to `clientCode`. It returns the object passed to `finish(...)`:
    - replay: unchanged, stays in the caller because it awaits `getStructuringRun`. The helper covers only the non-replay branches.
    - failed + `extraction.budgetStopped === true` → `{ status: 'failed', errorCode: 'STRUCTURING_BUDGET_REFUSED' }`
    - failed otherwise → `{ status: 'failed', evidenceOutcome: 'failed', errorCode: 'STRUCTURING_EVIDENCE_INSUFFICIENT' }`
    - else → `{ status: 'committed', evidenceOutcome, structuringRunId }` exactly as line 225.
  - Lines 222-226 call it.
  - When the result has `errorCode === 'STRUCTURING_BUDGET_REFUSED'`, also call
    `onError({ code: 'STRUCTURING_BUDGET_REFUSED', gatewayCode: 'budget_refused' })`.
  - Rows: evals A1-A4, B1-B3.
- [ ] T2 Payload-sized reservation | ai-analysis structuring runtime | `src/features/ai-analysis/structuring-runtime.js`, `tests/structuring-budget-i742.test.mjs` | Sonnet
  - Export a pure `structuringReservationUsd({ task, input, config })` per D5.
  - It never throws. If `!isSealedModelInput(input, task)` (from `./privacy-evidence-gate.js`) or anything inside throws, it returns
    `config.reservationUsd`. The gateway then refuses an unsealed input in its usual order, so the code stays `ungated_model_input`
    and the event stays `[ungated_model_input, false]` (`tests/gated-text-builders.test.mjs:11-28`, must not change; evals C6).
  - Line 69 passes `reservationUsd: structuringReservationUsd({ task, input, config })`.
  - New imports: `buildPromptContract` from `./prompts.js`, `TASK_OUTPUT_SCHEMAS` from `./schemas.js`,
    `DISPATCH_CEILING_OVERHEAD_BYTES` from `./ai-sdk-runner.js`.
  - Change the default per D6 with the pinned N (blocked on Step 0).
  - Update the comment on line 20 ("Bytes stand in for input tokens").
  - Rows: evals C1-C5.
- [ ] T3 Docs | docs | `docs/STATE.md` (one line under the structuring ops flags: the per-call reservation is payload-sized and the default output cap is N) | Haiku, after T2 merges
- [ ] T4 Health alert (follow-up PR) | ops script | `scripts/ops/health-check.mjs`, `tests/ops-health-check.test.mjs` | Sonnet | per D7. EVALS for T4 = `tests/ops-health-check.test.mjs` only (the reverse-import closure of the script).

Sequencing: T1 ships alone first. It is the user-facing fix and needs no prod data. CI tier: backend (`npm run test:changed`).
- T1 EVALS = `docs/build/evals/I742-tests.txt` minus these 10 files (218 files, the closure of `policy-structuring-service.js` plus the new test):
  `tests/ai-analysis.test.mjs`, `tests/check-architecture.test.mjs`, `tests/gated-text-brand.test.mjs`,
  `tests/gated-text-builders.test.mjs`, `tests/gemini-live-prep.test.mjs`, `tests/gemini-thinking-t38f.test.mjs`,
  `tests/model-boundary-scripts.test.mjs`, `tests/model-gateway-brand.test.mjs`, `tests/model-gateway-busy.test.mjs`,
  `tests/policy-evidence-budget.test.mjs`.
- In T1 the new file `tests/structuring-budget-i742.test.mjs` holds only rows B1. T2 adds the C rows to it.
T2 follows on its own branch off fresh origin/main after Step 0 pins N. It runs the full 228-file list; the CI tier is the full
suite (ai-analysis).

## BFF counterpart (Knowvia Frontend, read on origin/main)

None needed with D1.
- The BFF re-calls `startStructuring` while `e.t` is running (`src/server/backend/documents.ts:870`).
- A failed job answers 409 `STRUCTURING_RESTART_REQUIRED` with `priorErrorCode` (backend v1-backend-routes.js:224-225).
- The BFF maps that through `whyFromBackendCode` (documents.ts:135, documents-contract.ts:51) to `e.f = "budget"`
  (documents.ts:880).
- `deriveView` then shows `STRUCTURING_PROVIDER_DOWN`: "...not available right now. Check back in a little while."
  (documents-contract.ts:126, `PROVIDER_DOWN` set line 41). This is the "try later" copy.
- After 10 minutes (`PROVIDER_RECHECK_AFTER_MS`) it falls back to the retry note.
- Already covered by `tests/server/documents-bff.test.ts:509`. If Q1 picks a new name, the BFF needs a `case` in
  `whyFromBackendCode` plus that test row, and the backend route list (v1-backend-routes.js:179) and
  `STRUCTURING_FAILURE_CODES` need the name.

## Fit and alignment

| Invariant | Effect |
|---|---|
| Deterministic code decides | The code choice is from counts (`budgetStopped`), never model output. |
| Client-safe codes | Only an existing pattern-valid code is stored. No message or provider text is stored. |
| Consent / privacy gate | Untouched. The reservation helper reads the already-sealed input through `buildPromptContract`. It is pure, sends nothing, logs nothing. |
| Budget safety | The estimate is at least bytes x rate + the sent output cap x rate. The worst case and the startup check are unchanged. |
| New tables / sealed columns | None. |
| Synthetic data | Test text is synthetic (sample policy lines, Devanagari filler). |

## Verify

- Builder:
  - Run `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=<local pg17> node --test ${=L}` with `L=$(cat docs/build/evals/I742-tests.txt)`
    (T1: the 218-file subset).
  - PASS needs all of these:
    - `wc -l` of the list = 228 (T1: 218)
    - `# fail 0`
    - `# tests` = the base count plus the new rows. The builder records the base count on origin/main first, with the same list
      minus the new file.
    - No "TEST_DATABASE_URL is not set" line.
  - Then `npm run check:architecture`, `npm run eval:safety`, `git diff --check`.
  - No `npm test` or verify.sh. Leave no background process.
- CI: full suite (an ai-analysis change).
- Not provable offline: the real per-call cost on prod. Do one owner-approved re-run after deploy and compare the reserved and
  actual micro-USD per call from `model_budget_reservations` (counts only).

## Open questions for the main thread

- Q1 The contract asked for a new code name. The plan reuses `STRUCTURING_BUDGET_REFUSED` (D1). Override to
  `STRUCTURING_BUDGET_EXHAUSTED`?
- Q3 Does `@ai-sdk/google` include thinking tokens in `totalUsage.outputTokens`? This decides what Step 0 measures (and whether
  logged cost undercounts).
- Q2 Step 0 needs read-only prod access (the log grep for output tokens and the rate values). If N would be 16_000, accept
  "input sized only" (about 2.5-3x actual, not 2x) for this PR?
