# EB-A6 evals: claim-route trace, intimation reader, depends contact read side (#842, part 1)

Synthetic data only. No chat file changes in part 1, so every chat answer stays byte-identical.

## Row 1: line ids (tests/claim-route-trace.test.mjs)
- 1a. Every line of every card has a non-empty unique `id` and a non-empty `templateIds` array of strings.
- 1b. The same template gives the same id whatever else is on the card: `question_cashless_here` keeps its id with 1 or 5 questions; a second cover with the same key gets `question_cashless_here_2`.
- 1c. The `why` line lists one `reason.<CODE>` per sentence shown, in order. The `money` line lists one `money.<key>` per phrase shown, in order.
- 1d. No `id` or `templateIds` entry holds a cover id, a label or an amount.
- 1e. The `text` of every line equals base for all 12 scenarios, the questions card and the single-cover card.

## Row 2: computed-number trace
- 2a. For all 12 scenarios, `ruleResult.traces` has one entry per `ruleResult.values` entry, same order, each `{ key, rule: 'claim_route.<key>', computedFrom }` with at least one id.
- 2b. Every `computedFrom` id resolves to a non-null field of the scenario (`event.*`, `covers.<id>.*`).
- 2c. Changing a listed input can change the number; an input that is null or took no part (no room deduction, 0% co-pay, zero deductible) is not listed.
- 2d. The engine output of all 12 scenarios is deep-equal to base. `ruleResult.values` and `inputs` are unchanged.
- 2e. A hand-made result the engine did not produce gets `traces: []` (never an invented source).

## Row 3: intimation line reader (tests/claim-intimation-line.test.mjs)
- 3a. All MUST_READ and MUST_STAY_OUT rows of `tests/fixtures/claim-intimation/dev-corpus.mjs` pass.
- 3b. Six synthetic products: icici 3 days, niva 7, star 7, held-out hdfc 2, held-out royal 2; bajaj (table column) unknown.
- 3c. The result quotes the exact printed line with its page and ref. Two different values on two pages give `two_values`.
- 3d. The blind set result (dev vs blind) is reported on the issue.

## Row 4: depends contact read side (tests/depends-contact-read.test.mjs)
- 4a. Only a valid claims or service contact is returned; untagged, grievance, other, a mobile number, a wrong kind or null gives null.
- 4b. The holding is the one cited; two cited holdings, an unknown cited holding, or no cite with two holdings gives null.
- 4c. The reason line names the contact by its fixed label only, never its value, and names none when none is held.
- 4d. The line is not doubled when the text already says what settles it.
- 4e. The line passes the answer guard on a Depends card, with and without a contact.
