# T8 finding: the planned premise does not hold (closed without code)

Main 17556d5, offline V08 harness (model off for `det_correct`, stub model for `gold_in_input`), dev items in waiting_periods, claims and renewal_portability: 29 false declines.

None of the 29 goes through a facts-only short-circuit. The harness holds only sum insured, policy period and premium facts, and `beyondFacts` (chat-v1-service.js ~701) already sends a question that asks beyond a stored value to the insurer wording search. In all 29 the floor-mode wording lookup (~817) returned no line, so the model-off answer is the decline.

| group | items | cause | owner |
| --- | --- | --- | --- |
| A | 14 | The gold line is in the ranked model input, but code only quotes floor lines, and the floor matches the person's own words, which the policy text rarely repeats. Only the model can answer these. | model arm (Gemini on hold) |
| B | 12 | The gold line is not in the ranked list (vocabulary gap). | T9 |
| C | 2 | The gold line ranks 17-23, below the 16 lines that fit the model character budget. | T9 |
| D | 1 | The gold is an e-mail address, dropped on purpose by the contact filter. | none |

A code-only fix was measured: quoting up to 3 ranked lines that clear the floor on the synonym-widened query cuts total false declines 129 to 127, makes no item correct, and adds review cost. Quoting the top ranked line instead loses up to 40 correct answers or shows off-topic quotes. Neither ships. T8 is closed and the measurable work moves to T9 (groups B and C, gold-line-in-model-input).
