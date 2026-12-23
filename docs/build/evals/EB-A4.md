# EB-A4: cited regulator rules (evidence bundle stage A4)

Branch `feat/eb-a4-regulator-rules`, base `origin/main` f94820b7.

## Spec (pinned by the lead thread)

1. `src/features/policy-record/product-read/irdai-standard-exclusions.js`: each of the 18 entries gets
   `source: 'IRDAI/HLT/REG/CIR/177/09/2019'`, `year: 2019` and `legalReview: 'FOR LEGAL REVIEW'`, added once in the freeze map
   (not 18 literals). `name`, `body` and `openList` are unchanged.
2. New pure data module `src/features/policy-record/product-read/irdai-process-rules.js`. It exports frozen data only, no function.
   - `IRDAI_HEALTH_MASTER_CIRCULAR`: `{ id: 'IRDAI/HLT/CIR/PRO/84/5/2024', title: 'Master Circular on Health Insurance Business',
     date: '2024-05-29', year: 2024, documentId: '4942918', sha256: 'fdc70264ce307e0c0ead2de442881c907a03a638477c03a7aaf473d3cc139134' }`.
   - `IRDAI_PROCESS_RULES`: frozen object keyed by rule id. Each rule: `{ id, topic, value, unit, sense, appliesWhen, startsFrom,
     note, source, paragraph, year, legalReview }`. `source` is the circular id, `year` 2024, `legalReview` `'FOR LEGAL REVIEW'`.
     `sense` is `'regulator_minimum'` (a plan may give more) or `'regulator_maximum'` (a plan may promise less time).
3. Values confirmed on the official English PDF (sha256 above, irdai.gov.in documentId 4942918), Chapter I:

| id | topic | value | unit | sense | paragraph |
|---|---|---|---|---|---|
| `free_look_period` | free_look | 30 | days | regulator_minimum | Chapter I para 5 |
| `grace_period_monthly` | grace_period | 15 | days | regulator_minimum | Chapter I para 8(a) |
| `grace_period_other` | grace_period | 30 | days | regulator_minimum | Chapter I para 8(a) |
| `moratorium_period` | moratorium | 60 | months | regulator_maximum | Chapter I para 13 |
| `cashless_decision_time` | cashless | 1 | hours | regulator_maximum | Chapter I para 15(b) |
| `discharge_authorisation_time` | cashless | 3 | hours | regulator_maximum | Chapter I para 16(a) |
| `portability_existing_insurer_reply` | portability | 72 | hours | regulator_maximum | Chapter I para 12(b) |
| `portability_acquiring_insurer_decision` | portability | 5 | days | regulator_maximum | Chapter I para 12(c) |

Not in the module (reported, not cited): the portability apply window (30 to 60 days before renewal), how early to ask
pre-authorisation, a claim intimation or submission deadline.

## Pass

- P1 `tests/irdai-process-rules.test.mjs` (new) passes:
  - loops over every entry of `IRDAI_STANDARD_EXCLUSIONS` read from code; count is 18; each has the source, year 2019 and marker.
  - loops over every rule of `IRDAI_PROCESS_RULES` read from code; each has source = circular id, year 2024, marker,
    `paragraph` matching `/^Chapter I para \d{1,2}(\([a-z]\))?$/`, finite positive `value`, unit in {days, hours, months},
    sense in {regulator_minimum, regulator_maximum}, `id` equal to its key, a non-empty `note` starting `FOR LEGAL REVIEW`.
  - the table above, exact (id, topic, value, unit, sense, paragraph), and exactly these 8 ids.
  - no export of the new module is a function, and a deep walk over every export finds no boolean, no function and no string
    equal to yes/no (any case), and no key named `verdict`, `covered` or `answer` (no export yields a Yes/No).
  - every export and every nested object is frozen.
- P2 existing eval files unchanged and green: `tests/irdai-standard-match.test.mjs`, `tests/irdai-adversarial-match.test.mjs`,
  `tests/product-terms-agent-read.test.mjs`. Base: 136 tests, 136 pass (PG on). Now: 136 + new rows, 0 fail, 0 skipped.
- P3 `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety`, `git diff --check origin/main HEAD` exit 0.
- P4 no file imports the new module (no caller in this PR): `rg -l irdai-process-rules src scripts` lists no file (the module does not name itself).

## Fail

- Any value or paragraph differs from the table, any extra rule, any function export, any new caller, any edit outside FILES.

## Pinned strings (appliesWhen / startsFrom)

| id | appliesWhen | startsFrom |
|---|---|---|
| `free_look_period` | policy term of one year or more | receipt of the policy document |
| `grace_period_monthly` | premium paid in monthly instalments | premium due date |
| `grace_period_other` | premium paid in quarterly, half-yearly or annual instalments | premium due date |
| `moratorium_period` | continuous coverage, ported and migrated credits counted | inception of the first policy |
| `cashless_decision_time` | cashless authorisation request | receipt of the request |
| `discharge_authorisation_time` | final authorisation for discharge | receipt of the discharge request from the hospital |
| `portability_existing_insurer_reply` | porting to another insurer | receipt of the acquiring insurer request through IIB |
| `portability_acquiring_insurer_decision` | porting to another insurer | receipt of information from the existing insurer |

Notes: `'FOR LEGAL REVIEW: '` + one sentence. regulator_minimum: "The regulator sets this as the least a plan must give; a plan may
give more." regulator_maximum: "The regulator sets this as the longest the insurer may take; a plan may promise less." Except
`moratorium_period`: "After this period of continuous coverage the regulator bars contesting a policy or claim for non-disclosure
or misrepresentation, except established fraud."
