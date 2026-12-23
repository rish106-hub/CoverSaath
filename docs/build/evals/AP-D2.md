# AP-D2: a tagged model slot label always fits the 200-character bound (answer path, multi-policy)

Flag `CHAT_SLOT_LABEL_FIT_ENABLED`, off unless exactly `true`. Flag off: every prompt and answer byte-identical to today.

## 1. Why
In a household-wide turn over two or more holdings every model slot label gets a plan tag (` [plan: <name>]`, `planTagSuffix`, insurance-rules/plan-tag.js:66). The conditional insurer label is 178 characters (`INSURER_CONDITIONAL_MODEL_LABEL`, chat-v1-service.js:355), and the gateway refuses any label over 200 (ai-analysis/schemas.js:273, "fact label must be bounded text."). The whole model call is then refused before any provider is asked. Offline dev measure (counts only, answer-path MAP): 66 of 519 two-policy turns.

## 2. Rule `fitSlotLabel(base, suffix)` (pure, exported from chat-v1-service.js), `SLOT_LABEL_MAX = 200`
- F1 `base + suffix` length <= 200 -> exactly `base + suffix`.
- F2 else, base is `INSURER_CONDITIONAL_MODEL_LABEL` -> use `INSURER_CONDITIONAL_MODEL_LABEL_SHORT` = `Insurer wording for another plan option or add-on (applies only if the household's schedule lists that plan or add-on; general product text, not checked)` (153 chars, FOR LEGAL REVIEW); if that + suffix <= 200 -> it.
- F3 else, suffix has the form ` [plan: <inner>]` and room = 200 - base'.length - 10 >= 8 -> `base' + ' [plan: ' + inner.slice(0, room).trimEnd() + '…]'` (base' = the base after F2).
- F4 else -> `(base' + suffix).slice(0, 199) + '…'`.
- The base label is never clipped in F1-F3.
- Used for the three tagged labels: fact slot (:1030), insurer / digest passage slot (:1052), own passage slot (:1060), only when the flag is on. Flag off: today's template strings.

## 3. Rows (tests/chat-slot-label-fit-d2.test.mjs)
| Id | Setup | Expected |
|---|---|---|
| D2-01 | unit: base 110 chars, suffix ` [plan: Policy A]` | F1, unchanged |
| D2-02 | unit: conditional base, suffix ` [plan: Policy A; Policy B]` | F2 short label + suffix, length <= 200 |
| D2-03 | unit: conditional base, suffix with two 40-char names | F3, length <= 200, starts with the short label, ends with `…]` |
| D2-04 | unit: base of 195 chars, suffix ` [plan: Policy A]` | F4, length 200 |
| D2-05 | unit: every output of D2-01..04 has length <= 200 | true |
| D2-06 | service: two holdings, each linked to a pack whose matching line is conditional (add-on wording), tagged with both plans, stub model `insurer`, flag on | the model is called (stub sees the answer task), every slot label in the sent payload <= 200, no `chat_model_failed` event with code `invalid_schema` |
| D2-07 | as D2-06, flag off | today's behaviour: the answer call is refused (`invalid_schema` outcome / model not reached), answer = code text |
| D2-08 | single holding, same pack, flag on vs off | sent prompts identical (stub `sent` list deep-equal) and answers deep-equal |
| D2-09 | two holdings, labels already short (no conditional line), flag on vs off | sent prompts identical |
| D2-10 | declines, two holdings, flag on: personal data, medical advice, claim decision, product advice | each answer deep-equal to flag off |

## 4. Measure (main thread, counts only)
`measure.mjs` dev worlds, flag on: hash diffs only in `two_policies` and `two_policies_down`; gateway re-validation shows 0 "fact label must be bounded text."; strict_v3 and wrong_verdict_v3 not lower in any world. Flag off: 0 hash diffs.
