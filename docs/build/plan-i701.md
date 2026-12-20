# Plan i701: honest "can't answer right now" on provider failure, plus a 429 alert

Issue: rish106-hub/CoverSaath#701. Base: origin/main c7129811.

## Repro on base (offline harness, stub agent, no provider call)
- `createOfflineChat({ mode: 'cite', agent })` with an agent whose `generate` throws `{ statusCode: 429 }`:
  - "Does my policy cover robotic surgery?" -> status `unknown`, `model_status: provider_failure`, `model_error_class: http_429`,
    2 calls, answer "This isn't in your documents or the insurer's wording." (the bug).
  - "Is hair transplant covered?" -> 0 model calls, the same not-found text (a real not-found: must stay).
  - "Is dialysis covered?" -> `evidence_found`, insurer quote answer (must stay).

## Facts read from code
- `src/features/ai-analysis/provider-error-class.js:3` closed classes; 429 -> `http_429`, >=500 -> `http_5xx`, `TimeoutError` -> `timeout`, `ECONNRESET` -> `network`.
- `src/backend/services/chat-v1-service.js:980-999` modelAnswer returns `{ failed: 'provider_failure', errorClass }` on a provider failure.
- `chat-v1-service.js:1644,1667` `digestErrorClass` is set when the digest call failed.
- `chat-v1-service.js:1930` `let model = null;` ; `1935` non-digest branch ; `2332-2359` guard ; `2360` closes the branch ; `2379` `turnOutcome(...)`.
- `status === 'unknown'` is the not-found turn (`chat-turn-outcome.js:23`).
- `chat_model_failed` already logs at warn (not in `EXPECTED_SERVICE_EVENTS`, `src/shared/logging/logger.js:27`). A new event name logs at warn too; `code` is an allowed field.
- `provider_calls.status` holds `provider_<class>` for a failed call (`model-gateway.js:225`), `created_at` is ISO text (migration 056).
- Health check pattern: `scripts/ops/health-check.mjs:38,126-131,144` (structuringBudget, #742).

## Changes (pinned)
1. `src/features/insurance-rules/chat-answer.js`, after `NOT_FOUND_TEXT` (line 41):
   `export const PROVIDER_UNAVAILABLE_TEXT = "I can't answer this right now because the answer service is not responding. Please try again in a few minutes.";`
   with a one-line comment `// #701: shown when the model provider failed (quota, server error, timeout, network); never the not-found text.`
2. `src/backend/services/chat-v1-service.js`:
   - import `PROVIDER_UNAVAILABLE_TEXT` in the existing `chat-answer.js` import (line 10).
   - module-level `export const PROVIDER_DOWN_CLASSES = Object.freeze(['http_408', 'http_429', 'http_5xx', 'timeout', 'network']);` with a comment that `http_4xx`, `schema`, `aborted` and `unknown` are not "provider down" and keep today's answer.
   - next to `let model = null;` (line 1930): `let providerDown = false;`
   - inside the non-digest branch, after line 2359 and before the branch closes (line 2360):
     ```js
     // #701: the provider was down and the turn would show the not-found text. That text is false (the model never read the documents),
     // so code shows the honest retry text. A turn that made no model call and had no failed digest call (a real not-found) is unchanged.
     const providerDownClass = model?.failed === 'provider_failure' ? model.errorClass : model === null ? digestErrorClass : undefined;
     if (status === 'unknown' && declineKind === null && PROVIDER_DOWN_CLASSES.includes(providerDownClass)) {
       providerDown = true;
       clarifications = null; sources = []; usedFacts = [];
       guarded = guardTurnAnswer({ ...guardTurn, status, text: PROVIDER_UNAVAILABLE_TEXT, headline: null, verdictLead: false, claimNote: false, caseQuestion: false, wording: [], facts: [], actions: [], codeRuleId: null, ruleResults: [], conditions: [], choices: [], clarifications: null }, { contacts: {} });
       text = guarded.card.answer;
       assistantMeta = { ...assistantMeta, modelStatus: 'provider_failure', modelErrorClass: providerDownClass };
       try { onEvent?.({ event: 'chat_provider_unavailable', code: providerDownClass, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
     }
     ```
   - line 2379: `model: digestAnswer ? null : model ?? (providerDown ? { failed: 'provider_failure' } : null)`.
3. `scripts/ops/health-check.mjs`:
   - `QUERIES.providerQuota: SELECT COUNT(*) AS quota_count FROM provider_calls WHERE status = 'provider_http_429' AND created_at >= ?` with comment `// Provider 429s (#701): a dead model balance or quota. created_at is ISO text (migration 056).`
   - `checkProviderQuota` copying `checkStructuringBudget`: last hour, breach `PROVIDER_QUOTA` when count > 0, detail `{ quotaLastHour }`.
   - add `['providerQuota', checkProviderQuota]` at the end of the loop list (line 144).
4. `docs/reference/runbooks/monitoring.md`: one table row for `PROVIDER_QUOTA` after the `FAILED_JOBS` row, same columns: meaning "A model provider answered HTTP 429 (quota or balance) at least once in the last hour; chat shows the can't-answer-right-now reply." action "Check the provider balance and quota; `provider_calls.status = 'provider_http_429'` rows show when it started."

## Eval rows (new file `tests/chat-provider-unavailable-i701.test.mjs`, offline harness, no PG needed)
Agent stub: `() => ({ async generate() { calls++; throw <error>; } })`; `createOfflineChat({ mode: 'cite', agent, onEvent })`.
| id | input | expected |
| --- | --- | --- |
| R1 | 429 `{statusCode:429}`, "Does my policy cover robotic surgery?" | answer === PROVIDER_UNAVAILABLE_TEXT; card.answer === same; status unknown; model_status provider_failure; model_error_class http_429; sources []; facts_used []; exactly one `chat_provider_unavailable` event with code http_429; answer does not include NOT_FOUND_TEXT |
| R2 | 503 `{statusCode:503}`, same question | as R1 with http_5xx |
| R3 | `Object.assign(new Error('x'), { name: 'TimeoutError' })` | as R1 with timeout |
| R4 | `Object.assign(new Error('x'), { code: 'ECONNRESET' })` | as R1 with network |
| R5 | 429 agent, "Is hair transplant covered?" | answer === NOT_FOUND_TEXT; 0 agent calls; no `chat_provider_unavailable` event |
| R6 | 400 `{statusCode:400}`, robotic surgery | answer === NOT_FOUND_TEXT (4xx keeps today's answer); no unavailable event |
| R7 | `createOfflineChat({ mode: 'unknown' })`, robotic surgery | answer === NOT_FOUND_TEXT; no unavailable event |
| R8 | 429 agent, "Is dialysis covered?" | status evidence_found; answer matches /dialysis/i; no unavailable event |
| R9 | 429 error whose message is `'BODY user secret text'` and `responseBody: 'BODY user secret text'` | no event (JSON.stringify of every event) and no answer field contains `BODY user secret` |
| R10 | `PROVIDER_DOWN_CLASSES` | frozen, deepEqual the 5 pinned classes, each in PROVIDER_ERROR_CLASSES |

## Eval rows (`tests/ops-health-check.test.mjs`, PG)
| id | input | expected |
| --- | --- | --- |
| H1 | green path test | `report.checks.providerQuota.quotaLastHour === 0` |
| H2 | provider_calls rows: `provider_http_429` 180 min ago, `provider_http_5xx` 5 min ago | exit 0, quotaLastHour 0 |
| H3 | then one `provider_http_429` row 5 min ago | exit 1, breaches deepEqual ['PROVIDER_QUOTA'], quotaLastHour 1 |
| H4 | the file's existing "every query is a SELECT and names no sealed column" test | still passes with the new query |

Rows R1-R4 and H1, H3 fail on base.

## Fix round 1 (Opus review, FIX-FIRST)
1. MAJOR: a code-built claim-route / needs_answers memory answer has status `unknown` and was replaced on a 429. Condition becomes
   `status === 'unknown' && declineKind === null && memoryAnswer === null && clarifyResult?.source !== 'checklist' && PROVIDER_DOWN_CLASSES.includes(providerDownClass)`.
   The `clarifyResult?.source !== 'checklist'` part keeps the code-built #694 checklist ask (needs no provider).
2. Digest branch dropped (no offline digest harness; a digest 429 runs the fallback model, which the model path covers; a skipped fallback is a code not-found):
   `const providerDownClass = model?.failed === 'provider_failure' ? model.errorClass : undefined;`
   Remove `let providerDown`, the `providerDown = true;` line, and restore line 2379 to base: `model: digestAnswer ? null : model`.
   Update the block comment's second sentence to: "A turn whose model call did not fail (a real not-found), a code memory answer and a code checklist ask are unchanged."
3. NIT: also reset `factIds = [];` with sources and usedFacts.
4. monitoring.md PROVIDER_QUOTA row, append to the action cell: "Only chat calls write provider_calls rows, so structuring and OCR 429s are not counted; one 429 in the hour breaches, even if a retry recovered."
New rows in tests/chat-provider-unavailable-i701.test.mjs:
| R11 | the setup of tests/chat-claim-route-i503.test.mjs (its env and createOfflineChat options, lines 14-60) with an agent that throws `{statusCode:429}`, question "Which policy should I claim from for mum's surgery, bill 2 lakh?" | answer !== PROVIDER_UNAVAILABLE_TEXT; answer deepEqual the same turn's answer text with the file's default (non-failing) setup; no `chat_provider_unavailable` event. Must fail on commit 5519c745. |
| R12 | a case question that gets the #694 checklist (copy one from tests/chat-case-questions-s2.test.mjs with its env/options) with a 429 agent | answer includes the checklist intro the same question gets with mode 'ok'; no `chat_provider_unavailable` event |

## Fix round 1, re-pin (R11 premise did not reproduce)
- R11 premise: chat-v1-service.js:2126 marks a claim_route memory answer with no wording as `unknown`, but no harness input was found where that turn also
  runs a failing model call (SCENARIOS[0] makes 0 model calls). Item 1's `memoryAnswer === null` stays as a defensive guard (a code memory answer
  never depends on the provider). R11 stays as a keep-old row (passes before and after), named "R11 keep-old: claim-route card unchanged on a 429".
- R12 concrete: chat-clarify D9a setup (CLARIFY_FLAGS, family: true), question "Mum is admitted for knee surgery, will the claim be paid?", mode 'cite'.
  Run A: agent throws {statusCode:400}. Run B: agent throws {statusCode:429}. Assert Run A `answer.card.clarifications` is set (else STOP),
  and Run B `answer.card.clarifications` deepEqual Run A's, Run B answer !== PROVIDER_UNAVAILABLE_TEXT, no `chat_provider_unavailable` event in Run B.
  Must fail on 5519c745 (if it passes there, keep it as a keep-old row and say so).
