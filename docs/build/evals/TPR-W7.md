# TPR-W7 evals - shadow hook (CHAT_RECORD_SHADOW_ENABLED)

Rows: 19 in tests/chat-record-path.test.mjs (PATH, U01-U19), 11 in tests/chat-record-shadow.test.mjs (SHADOW, S01-S11). Total 30.
Spec: CoverSaath.private/hub/plan/tpr/W7-design.md sections A, C (S1-S14), D, E. Synthetic data only. No provider call, no server, no npm test, no verify.sh, leave no background process.
Command key: `PATH#Uxx` = `node --test --test-name-pattern="^Uxx:" tests/chat-record-path.test.mjs`; `SHADOW#Sxx` = `node --test --test-name-pattern="^Sxx:" tests/chat-record-shadow.test.mjs`. Every test title starts with its id then a colon-style prefix as the pattern needs: `Uxx:`.
Pass for every row: the named test runs (count >= 1, not skipped) and exits 0.

## Unit rows (PATH)

| id | input | expected | command |
| --- | --- | --- | --- |
| U01 | env flag unset, `'false'`, `'TRUE'`, `'1'`, `' true'`; also `'true'` | `chatRecordShadowEnabled` false and `beginRecordShadow` returns null for the first five; only `'true'` is on (true, non-null) | PATH#U01 |
| U02 | `finishRecordShadow(null, args)` with spy `onEvent` and spy loader | resolves `undefined`; `onEvent` calls 0; loader calls 0 | PATH#U02 |
| U03 | one holding id, port returns valid inputs, flag on, `mayReadFacts` true | exactly one event; keys deep-equal in order: event, version, form, formReason, formPath, ask, termKeys, recordCode, holdings, recordComplete, newVerdict, newReason, newRow, newComplete, gaps, oldVerdict, oldSource, oldFallback, mismatch, ms (20 keys); `event` = `chat_record_shadow`; `version` = `shadow/v1`; `holdings` = 1; `recordCode` null | PATH#U03 |
| U04 | `mayReadFacts` false, otherwise valid | `recordCode` = `no_read_grant`; verdict fields null; loader calls 0 | PATH#U04 |
| U05 | `holdingIds` = `[]`, then null, then a string | each gives `recordCode` = `no_holdings`; loader calls 0 | PATH#U05 |
| U06 | no port, no `memoryFacts` (holdings present, grant true) | `recordCode` = `no_inputs` | PATH#U06 |
| U07 | no port; stub `memoryFacts.listCurrent` and `holdingMemberRepository.list`; N holdings | each stub called once per holding with exactly `{ householdId, adultId, holdingId }`; record built with `productTerms` null | PATH#U07 |
| U08 | port throws; port returns null; port returns array of wrong length | each gives `recordCode` = `inputs_failed`; the promise resolves (no rejection) | PATH#U08 |
| U09 | port never resolves, `recordInputs.capMs` = 20 | `recordCode` = `timeout`; resolves in under 500 ms; no timer left (test process exits without `--test-force-exit`) | PATH#U09 |
| U10 | `onEvent` throws | `finishRecordShadow` promise resolves; no rejection | PATH#U10 |
| U11 | `onEvent` undefined | promise resolves; no throw | PATH#U11 |
| U12 | 7 holding ids, counting port | loader receives 5 ids (the first 5); event `holdings` = 7 | PATH#U12 |
| U13 | `shadowMismatch` table: yes+covered, no+not_covered, depends+depends, depends+partly_covered; yes+not_covered, no+covered; yes+depends, yes+partly_covered, yes+unknown, no+depends, no+partly_covered, no+unknown; depends+covered, depends+not_covered; depends+unknown; stated+any, unknown token+any; any pair with `compared: false` | `same` x4; `opposite` x2; `new_only` x6; `old_only` x2; `both_open` x1; `not_compared` for stated/unknown token and for every `compared: false` pair. All 6 codes (same, opposite, new_only, old_only, both_open, not_compared) appear | PATH#U13 |
| U14 | `istCivilDate(new Date('2026-12-22T19:00:00Z'))` and `istCivilDate(new Date('2026-12-22T18:29:59Z'))` | `'2026-12-23'` and `'2026-12-22'` | PATH#U14 |
| U15 | message with a synthetic name, a 10-digit number and an e-mail; facts hold amount `987654` | `JSON.stringify(event)` contains none of the name, number, e-mail, `987654`; every string value matches `/^[A-Za-z0-9_.:\/-]{1,64}$/` | PATH#U15 |
| U16 | exported sanitiser on `'has space'`, `''`, a 65-char token | each returns `'invalid'` | PATH#U16 |
| U17 | `ITEM_CATEGORIES` vs `ROUTER_FORM_ITEMS`; `fillQuestionForm('Is maternity covered?')` | the two lists deep-equal; the returned form has exactly the `FORM_KEYS` as keys | PATH#U17 |
| U18 | source text of `src/backend/services/chat-record-path.js` | import specifiers only from question-form.js, build-record.js, decide.js, combine-holdings.js; no `process.env`; no `console.` | PATH#U18 |
| U19 | `beginRecordShadow` with message `''`, a 300-char string, a non-string | never throws; `finish` then emits `form` = `incomplete` and `mismatch` = `not_compared` | PATH#U19 |

## Service rows (SHADOW)

Setup shared by all rows: fixed clock, `createOfflineChat`, counting `recordInputs` port, `onEvent` collector. Question set Q has at least 8 synthetic questions: 2 cover questions the code path answers, 2 the model stub answers, 1 scope decline (medical advice), 1 personal-data decline, 1 member question (family mode), 1 two-holding question.

| id | input | expected | command |
| --- | --- | --- | --- |
| S01 | every Q, flag unset vs flag `'false'` | `JSON.stringify(events)` equal for each Q; no `chat_record_shadow` event; port calls 0 | SHADOW#S01 |
| S02 | every Q, flag `'true'` vs unset | stream events (`ask`) `JSON.stringify` byte-identical; stored exchange (`exchanges` option) deep-equal | SHADOW#S02 |
| S03 | every Q, flag `'true'` vs unset | `sent.length` equal on vs off, (equality only; no absolute count is pinned) | SHADOW#S03 |
| S04 | flag `'true'`; every Q, plus a turn that ends in an `error` event | exactly one `chat_record_shadow` event per Q that commits; zero for the error turn | SHADOW#S04 |
| S05 | port throws on every call, flag on | S02 and S03 hold for every Q; shadow event `recordCode` = the same code as with a working port when that code is `form_error`, `no_read_grant` or `no_holdings`, else `inputs_failed`; at least one Q gives `inputs_failed` | SHADOW#S05 |
| S06 | `onEvent` throws for the shadow event only | S02 holds; `ask` resolves with an answer | SHADOW#S06 |
| S07 | port hangs, `capMs` = 20 | `ask` resolves; S02 holds; `recordCode` = `timeout` | SHADOW#S07 |
| S08 | `mayReadFacts` false | port calls 0; `recordCode` = `no_read_grant`; S02 holds | SHADOW#S08 |
| S09 | the two decline Qs, flag on vs off | shadow event present; `mismatch` is one of the 6 closed codes and is not `opposite`; served decline text equals the flag-off text | SHADOW#S09 |
| S10 | whole run, flag on | no shadow event contains a word of length 6+ from any Q message unless it is a closed-list token or a family-fixture member name; no digit run of 5+ | SHADOW#S10 |
| S11 | `chat-v1-service.js` vs `git show origin/main:src/backend/services/chat-v1-service.js` | differs by one import line, the `recordInputs = null` token in the parameter list, insert A + comment, insert B + comment; added lines <= 6; removed lines <= 1 and the removed line is the parameter-list line | SHADOW#S11 |

## Questions (spec silent or contradictory, no guess made)

Lead rulings (2026-12-22): titles are `U01: ...` (id, colon, space). S03 checks on-vs-off equality only. U19 uses a valid port, grant true, one holding. Added rows U20-U22 below.

| id | input | expected | command |
|---|---|---|---|
| U20 | `finishRecordShadow({ startedMs: 0, filled: null }, valid args)` | one event; `form` `error`; `recordCode` `form_error`; loader calls 0; `mismatch` `not_compared` | PATH#U20 |
| U21 | valid shadow and port, `clock` throws | promise resolves; one event; `recordCode` `error`; verdict fields null | PATH#U21 |
| U22 | (a) `mayReadFacts` false and `holdingIds` `[]`; (b) `filled` null and `mayReadFacts` false | (a) `no_read_grant`; (b) `form_error`; loader calls 0 in both | PATH#U22 |

## Security and final checks

| id | input | expected | command |
| --- | --- | --- | --- |
| G1 | secret scan of the diff | no new lines mentioning secrets | `git diff origin/main -- . ':!docs/build/evals' \| grep -iE '^\+.*(secret\|password\|api_key)'` expect no output (exit 1 from grep) |
| G2 | whitespace | exit 0 | `git diff --check` |
| G3 | architecture fence | exit 0 | `npm run check:architecture` |
| G4 | safety evals | exit 0 | `npm run eval:safety` |

Gates note: G1-G4 are the section E gates plus the secret scan; they are not part of the 30 rows. Run the importer list of tests that import `chat-v1-service.js` or `chat-quality-harness.mjs` as saved by the lead (not re-derived here). Per repo rule, no `scripts/verify.sh` and no full `npm test` for this task.
