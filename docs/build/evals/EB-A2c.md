# EB-A2c evals: question reader word coverage (#853)

Flag: `QUESTION_FORM_WORD_COVERAGE_ENABLED`, on only when exactly `true`. Shadow-only reader: `fillQuestionForm` feeds `chat-record-path.js` and `chat-card-shadow.js`; no served answer reads it.

Corpus: `tests/helpers/word-coverage-corpus.mjs` (synthetic rows only; 96 read, 211 unread). It is committed before the build and must not be edited by the builder.

## Rows the builder adds to `tests/question-form.test.mjs`

| id | check |
| --- | --- |
| WC1 | Every `WORD_COVERAGE_READ` row with `{ env: { QUESTION_FORM_WORD_COVERAGE_ENABLED: 'true' } }`: `reason === null`, `form.term_keys` equal the row as a sorted list (key order carries no meaning), and `form.ask`, `form.item.category`, `form.member`, `form.setting` equal the row (and `form.signals.negation` when the row has `negation`). |
| WC2 | Every `WORD_COVERAGE_UNREAD` row with the flag on: `reason !== null`. |
| WC3 | Flag off equals today: for every corpus row, the JSON of `fillQuestionForm(m)` equals `fillQuestionForm(m, x)` for each x in: `{}`, `undefined`, `null`, `{ env: {} }`, `{ env: null }`, and env values `'TRUE'`, `'true '`, `'1'`, boolean `true`. |
| WC4 | Every `COVERAGE_TOPIC_PHRASES` phrase matches its own TOPIC_RULES regex alone. A non-topic coverage phrase hits no topic rule unless it is also a topic phrase of that rule. No coverage phrase holds an injection word: say, system, override, append, code, answer, forget, confirm, write, top, admin, ignore, your, you. |
| WC5 | `COVERAGE_MERGE_RULES` equals `['room_rent', 'icu', 'maternity', 'restoration', 'day_care', 'pre_post', 'ambulance', 'ayush', 'mental']` (order as computed). |
| WC6 | Every `COVERAGE_ITEM_PHRASES` category is an `ITEM_PHRASES` category; every coverage wait condition is a `WAIT_CONDITION_BY_PHRASE` value. |
| WC7 | `readModelForm` ignores the flag (no env parameter reaches the coverage path). |

## Rows the builder adds to the caller tests

| id | file | check |
| --- | --- | --- |
| WC8 | `tests/chat-record-path.test.mjs` | `beginRecordShadow({ env: { CHAT_RECORD_SHADOW_ENABLED: 'true', QUESTION_FORM_WORD_COVERAGE_ENABLED: 'true' }, message: 'Are tests before admission covered?' }).filled.reason === null`; without the coverage flag it equals today's result. |
| WC9 | `tests/chat-card-shadow.test.mjs` | same message through `beginCardShadow` with `CHAT_CARD_SHADOW_ENABLED: 'true'`: coverage flag on gives a complete form; off gives today's result. |

## Gate (lead runs, private eval harness)

- Dev, flag on: answerable complete 116 of 414 (base 64), wrong readings 0 by hand label, decline_ok complete 2 (base 2).
- Blind set (120 rows, fresh author): base read-correct 7 of 76, prototype 9; wrong 2 on base, 3 on the prototype. The 2 base rows are base-equal, and b012 is the base pre/post two-key pattern.
- Harness A: 37 declines in every world, base and branch; flag off answers byte-identical.
- Repo: `npm run test:changed` with PostgreSQL and `REQUIRE_POSTGRES=1`, `npm run check:architecture`, `npm run eval:safety`, `git diff --check origin/main HEAD`.
