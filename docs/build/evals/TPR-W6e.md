# TPR-W6e evals: widen the "which policy" reader (#820, shadow only)

Parent epic #805. Branch `tpr/w6e-which-policy-recall` off origin/main `9bc5c990`. Committed before any matcher code.

## Goal

`readWhichPolicyQuestion` recognises many more real phrasings of "which of my policies covers X", in English and Hinglish, with still zero wrong recognitions.

## Sets

- Fixed set (W6d): `tests/helpers/which-policy-corpus.mjs`, 35 `compare`, 56 `not`.
- Adversarial set (W6d): `tests/helpers/which-policy-adversarial.mjs`.
- Development set (new): `tests/helpers/which-policy-dev.mjs`, 133 rows (78 `compare`, 55 `not`). Half of a 260-row pool written by a separate author
  from the label spec only (no code, no older sets), split by group with a seeded hash.
- Fresh blind set (new): the other half, 127 rows (72 `compare`, 55 `not`), kept outside the repo, sha256
  `b2629b35f8ffa0c645cee3bc1aecb273ef3e6841c6296381024d5abf9ef0e517`. Scored counts-only, once on the design prototype and once on the built code. Never used to tune.
- W6d held-out set: stays unread and is never used to tune.

## Base (origin/main `9bc5c990`)

| set | compare recognised | not recognised |
| --- | --- | --- |
| fixed | 34 / 35 | 0 / 56 |
| development | 27 / 78 | 0 / 55 |
| fresh blind | 22 / 72 | 0 / 55 |

Development refusals: shape 21, no which-policy phrase 15, no topic 13, bad character 2.

## Pass

- E1: 0 `not` rows recognised on the fixed, adversarial (old and new), development and fresh blind sets.
- E2: `fillQuestionForm` and `readModelForm` equal to base on every row of every set.
- E3: every existing decline wins over the comparison reading.
- E4: recognised rows give the right asks (`cover`, `cashless`) and a topic of the named treatment.
- E5: fresh blind compare recall at least 50%; counts base -> branch on every set, with the fixed vs blind gap as the headline.
- E6: `npm run test:changed`, `npm run check:architecture`, `npm run eval:safety` and `git diff --check` pass.

## Out of scope

Wiring the reader to the card, flags, migrations, deploy, `src/contracts/`, `compare-card.js`, `decide.js` and their tests.
