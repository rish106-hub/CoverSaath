# EB-B3 evals - code-built answer when the model says unknown (#848)

Scope (lead decision 2026-12-23, option A): only the model `unknown` fallback, behind `CHAT_BUNDLE_FALLBACK_ENABLED` (exactly `true`; off by default).
No #852 decline shapes, no echo rewrite, no schedule cite, no provider-down branch. Design: `CoverSaath.private/hub/plan/evidence-bundle/b3/DESIGN.md`
section 3.2 steps 1, 2, 10, 11, plus the topic-equality rule below (pinned by the lead before any re-run; not tuned on any row).

Every row below was probed on the prototype tree (a6d93e25 + `b3/prototype/a`) before this file was committed.

## Pinned rule

- `codeTopicOf(text)` = sorted, de-duplicated `classifyChatMessage(text).primaryKeys` (`src/features/insurance-rules/chat-intent.js`).
- `sameCodeTopic(line, question)` is true only when both lists are non-empty and equal. No topic on either side = false.
- The fallback renders only floor lines (`insurerLines` as fetched at the `linesFor` call, before any later branch reassigns it) whose
  `sameCodeTopic(item.line, asked)` is true, at most 2. None left = the base turn stands, byte-equal.
- It never reads `insurerModelLines`, model text or facts.

## U rows - `tests/bundle-fallback-b3.test.mjs` (pure module)

| id | input | expected |
| --- | --- | --- |
| U1 | `codeTopicOf('What is the waiting period for cataract?')` | `['waiting_specific']` |
| U2 | `codeTopicOf('Is dental treatment covered?')` | `[]` |
| U3 | `sameCodeTopic('Cataract: a waiting period of 24 months applies to cataract surgery.', 'Is cataract covered?')` | `true` |
| U4 | `sameCodeTopic('Room rent is limited to 1% of the sum insured per day.', 'Is cataract covered?')` | `false` |
| U5 | `sameCodeTopic('The Company shall indemnify the Medical Expenses incurred by the Insured Person.', 'Is cataract covered?')` | `false` (no line topic) |
| U6 | `sameCodeTopic('Cataract: a waiting period of 24 months applies to cataract surgery.', 'Is dental treatment covered?')` | `false` (no question topic) |
| U7 | `sameCodeTopic('Cataract treatment is excluded during the first 24 months waiting period.', 'Is cataract covered?')` | `false` (line keys `clause_exclusion,waiting_specific` are a superset) |
| U8 | `BUNDLE_UNKNOWN_REASON`, `BUNDLE_UNKNOWN_REASON_VERDICT` | neither matches `/\b(?:not\|no\|never\|excluded?\|exclusion\|cannot\|can't\|nahi)\b/i`; both contain `What settles it:` |
| U9 | source of `src/features/insurance-rules/bundle-fallback.js` | each of the two constants' lines carries `FOR LEGAL REVIEW` |

## S rows - `tests/chat-bundle-fallback-b3.test.mjs` (real service, `tests/fixtures/chat-quality/clause-verdict-harness.mjs`, stub model)

`LINE` = `Cataract: a waiting period of 24 months applies to cataract surgery from the first policy start date.` (page 7).
`OFFLINE` = `Room rent is limited to 1% of the sum insured per day for each admission.` (page 7).
`MIX` = `Cataract treatment is excluded during the first 24 months waiting period of the policy.` (page 7).
`unknown` agent = `tree.stubAgent({ answer: null })`. `down` agent = `settings => ({ async generate() { throw Object.assign(new Error('upstream unavailable'), { status: 503 }); } })`.
ON = `{ CHAT_BUNDLE_FALLBACK_ENABLED: 'true' }`. Each row runs flag off and flag on.

| id | pages | question | agent / option | flag off (base) | flag on |
| --- | --- | --- | --- | --- | --- |
| S1 | LINE | `How long do I wait for cataract surgery?` | unknown | status `unknown`, 0 sources, text `I could not find a waiting period in your documents or the insurer's wording for your plan.` | status `evidence_found`, 1 source (insurer wording, page 7), text starts with `BUNDLE_UNKNOWN_REASON` and contains `Cataract: a waiting period of 24 months`; card verdict is neither `yes` nor `no` |
| S2 | LINE | `Is cataract covered?` | unknown | same base text as S1 | status `evidence_found`, card verdict `depends`, text contains `What settles it:` and the line; text never starts `Yes` or `No` |
| S3 | OFFLINE | `How long do I wait for cataract surgery?` | unknown | base text as S1 | byte-equal to flag off (topic differs) |
| S4 | MIX | `Is cataract covered?` | unknown | base text as S1 | byte-equal to flag off (superset topic) |
| S5 | LINE | `Is dental treatment covered?` | unknown | `This isn't in your documents or the insurer's wording.` | byte-equal to flag off (no question topic) |
| S6 | LINE | `Is cataract covered?` | down | Depends from the existing provider-down path | byte-equal to flag off (model down is out of scope) |
| S7 | LINE | `Is cataract covered?` | unknown, `holdingIds: ['holding-a', 'holding-b']` | base text | byte-equal to flag off (one holding only) |
| S8 | LINE | `What is my policy number?` | unknown | registry pointer text | byte-equal to flag off (a decline never reaches the fallback) |
| S9 | every row S1-S8 | | | flag unset and flag `'false'` | both byte-equal (whole answer object, `JSON.stringify`) to each other |

## Suite and gate

- EVALS: every file in `docs/build/evals/EB-B3.files` (277 lines: the 275 test files importing `chat-v1-service.js` directly or through
  routes, plus the two new files). PostgreSQL run: `TEST_DATABASE_URL` pinned, `REQUIRE_POSTGRES=1`, log has no `TEST_DATABASE_URL is not set`.
- Harness gate (main thread, base `origin/main` vs branch, same in-process back-trace harness, stub model):
  - flag off: 0 changed answer hashes in all 5 worlds, dev n=519.
  - flag on, dev: wrong verdicts 0 in every world; only `pack_model_unknown` changes.
  - must-decline answered in `pack_model_unknown`: reported against base (prototype: 8 -> 11, new ids n200, n204, n205). Any new id means the
    PR says "not eligible for flag-on" (lead condition 3).
  - blind 240 rows (`b3/blind/blind-rows.json`) through the same harness: new must-decline answered 0 required for flag-on eligibility.
  - held-out (counts only, informational, second read): labelled as such in the PR.
