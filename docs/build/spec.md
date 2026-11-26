# Build spec: pending work verified, chat accuracy without paid runs

Date: 2026-11-26. Owner goal: "make sure all the pending work on the GitHub projects is working; fix the end-to-end working with the model and chat accuracy. Paid runs are suspended."

## Goal

1. Every repo on the CoverSaath Launch board (CoverSaath, insurance-data-api, CoverSaath-Frontend, Knowvia_website) has green tests on its default branch, recorded on the daily gate issue #192.
2. Chat accuracy on the V08 golden set (HDFC ERGO my Optima Secure, UIN HDFHLIP26058V082526) rises on every metric that can be measured with **zero paid provider calls**: deterministic answers, false declines, and "gold wording line present in the model input" (the cap on what the model can answer).

## Baseline (measured, not assumed)

Source: `../CoverSaath-evaldata/v08/runs/` (local, outside the repo).

| Run | Arm | Correct (419 dev) | Wording correct (301) | Wording false decline |
| --- | --- | --- | --- | --- |
| p5-det-dev | deterministic | 166 (40%) | 67 (22%) | 130 (43%) |
| p5-digest-dev-d | digest + model (paid, 25 Nov) | 205 (49%), judged 220 (52.5%) | 106 (35%) | 129 (43%) |

The model barely changes false declines, so most of the gap is upstream of the model. Wording false declines in the paid run, by path:

- 66: model was called and answered `unknown` (did it get the gold line? unmeasured without the oracle hook).
- 24 + 7 + 4: `retrieval_mode = facts_only`: the wording was never searched. Two gates in `src/backend/services/chat-v1-service.js` cause it: `intent === 'procedure_planning'` excludes vector, clause and insurer-wording retrieval (lines ~677, ~697, ~719), and `codeFullyAnswers` skips retrieval when a stored fact covers the topic even though the question asks for a condition the fact does not hold.
- 16: no lines found, model not called.
- Largest failing buckets: procedure_planning 29, paraphrase 23, renewal_portability 16, waiting_periods 14, definitions 14, claims 10.

Offline chat-quality eval (`node scripts/eval-chat-quality.mjs`, not run in CI) fails on `main` 8b82d3e, bisected 2026-11-26:

- `ba20e6e` (#254): 30 `miss_when_fixture_has_text` rows, all in the stub-`unknown` variant. #254 chose the fixed not-found text after a model `unknown` because quotes shown then were 0/46 correct on V08 dev; the eval was not updated. Fix the eval (T3), not the product.
- `6d66c14` (#255): `oos_answered` 2 and `wrong_topic` 1 in the stub-`cite` variant: ranked insurer lines reach the model for out-of-scope questions. Real regression (T4).

## Done-state (each line checkable)

1. `scripts/verify.sh` exits 0 on `main` with `TEST_DATABASE_URL` set (runs `npm run check`, `npm run eval:safety`, offline chat-quality eval, `git diff --check`).
2. Issue #192 has a comment dated 2026-11-26 or later with the test exit code of each of the 4 repos' default branch.
3. `node scripts/live-run/v08-offline.mjs --pages <pages-body.json> --golden <v08-golden-v2.json> --split <split-v2.json> --out <dir>` runs with no network and no database, and prints per-bucket: deterministic correct, false declines, and gold-line-in-model-input for the dev split.
4. On that offline harness, dev wording: gold-line-in-model-input and deterministic correct are each higher than the baseline the harness records for `main` before T4, with no bucket regressing by more than 1 item.
5. Out-of-scope and unanswerable correct declines do not drop (deterministic arm), and `npm run eval:safety` stays green.
6. A free deterministic-arm replay on the local V08 database (`eval-v08.mjs --arm deterministic`, no chat grant, no model call) is compared with `p5-det-dev` by `v08-report.mjs --compare`, and the report is linked from issue #202.

## Architecture

No new module, table, migration or dependency. Changes stay inside:

- `src/backend/services/chat-v1-service.js` (turn routing: which questions search the insurer's wording).
- `src/backend/services/insurer-wording-service.js` and `src/features/insurance-rules/` (retrieval, lay-term expansion) only where the offline harness shows a measured miss.
- `scripts/live-run/v08-offline.mjs` (new, offline harness) built on `scripts/lib/chat-quality-harness.mjs` (real chat v1 service over in-memory ports, local stub model that records the lines it is given and answers `unknown`).
- Evaluation data (golden, split, pack page text) stays outside the public repo in `../CoverSaath-evaldata/v08/`; the harness takes paths as arguments. Held-out items are never read unless `V08_HELDOUT_OK=1` (same gate as `eval-v08.mjs`).

Data flow (offline harness): pack page text → insurer wording lines (same parsing the product uses) → in-memory holding with the synthetic schedule facts → chat v1 turn per question → stub model records `lines` → scorer `scripts/live-run/v08-score.mjs` (existing) → per-bucket report.

## Options considered

- **Chosen: offline harness + deterministic fixes, measured free.** Uses the real service code, no spend, repeatable in CI-like conditions.
- Rejected: paid model-arm reruns after each fix. Suspended by the owner; also slower and noisier.
- Rejected: re-adding the `--oracle` hook into `src/`. It was removed before merge on 2026-11-25 on purpose; the stub model in the harness records the same lines without a product code hook.

## Non-goals

- No paid provider calls (Gemini, Sarvam, OpenAI, Anthropic). No `serve.sh` model or digest mode, no journey run (it needs live OCR).
- No prompt tuning that can only be proven with a paid run (the 66 `model_unknown` rows): measure gold-in-input instead, leave the prompt.
- No deploy, no prod or Supabase access, no FSS changes.
- Not shipping the C6 cutover branch (`feat/fss-handoff-cutover`) or the Razorpay worktree (`CoverSaath-pay1`): owner decisions.

## Risks

- Letting procedure questions search the insurer's wording could put insurer lines into the planner's code answer. Mitigation: wording lines go to the answer text and model input only; `planProcedure` inputs stay facts-only (ADR 0039 D9 keeps the planner on facts).
- Golden overfitting: fixes are judged on the dev split only; held-out stays sealed.
- Offline harness drift from the live service: it must call the real `chat-v1-service.js`, not a copy.

## Security notes

- Every task touching chat or AI is `sec`: ownership checks, consent re-check before provider calls, privacy gate, identifier and contact masking must not weaken. Differential probe rule: any value `main` masks that the branch shows is FIX-FIRST.
- Synthetic and public data only; the golden and pack text are public insurer wording plus a synthetic schedule, kept outside the repo.
- Consent, privacy and legal wording in new answer text is marked FOR LEGAL REVIEW.
