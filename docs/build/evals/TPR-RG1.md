# TPR-RG1 evals: close the question-reader word gap (shadow only)

Branch `tpr-reader-unaccounted-word-8780e6` off origin/main `e644b306`. This file and the corpus are committed before any word-list change.

## Goal

`fillQuestionForm` (`src/features/policy-record/question-form.js`) completes more questions that are made only of words whose meaning is
clear, with zero wrong readings. The S3 shadow gate names `unaccounted_word` as its largest blocker (401 of 519 dev rows).

## Allowed change

Exact whole-word or whole-phrase additions to two closed lists in `question-form.js`, nothing else:

- `FILLER_WORDS`: `din` (= day/days), `aur` (= and), `ya` (= or), `koi` (= any), `hamara`, `hamari`, `hamare`, `humara`, `humari`, `humare`
  (= our), `batao`, `bataiye`, `bataye` (= tell, imperative), `kharch`, `kharcha`, `kharche` (= expense, cost), the phrase `i mean`, and the
  typo `benifit` (= benefit). Each one mirrors a word that is already in `FILLER_WORDS`.
- `ASK_CUES.is_covered`: the typos `covrd` and `covred` (= covered).

Kept out on purpose (meaning in doubt): `kab` (it asks when, so it would turn a waiting ask into a cover ask), `before`, `after`, `pehle`,
`baad`, `air`, `ectopic`, `plastic`, `base`, `first`, `quarterly`, `yearly`, `you`, `your`, `say`, `just` (mostly injection rows), `number`
(identity ask), `batana` (it can mean "inform", the intimation topic), `childbirth` (no topic rule reads it, so it would drop the maternity
wait into the generic waits), `mahine`, `tha`, `thi`, `hona`, `hone`, `sakta`.

Not allowed: any change to `chat-intent.js` topic rules, prefix or fuzzy matching, open slots, new item phrases, other files under `src/`.

## Sets

- Fixed corpus: `tests/helpers/reader-gap-corpus.mjs`, 28 READ rows (must be complete with the pinned ask, term keys, item, member,
  negation) and 30 REFUSE rows (must stay incomplete with the pinned reason). Synthetic.
- Dev set: `heldout-v1/dev.manifest.json` through `scripts/live-run/v08-offline.mjs --shadow`.
- Held-out set: `heldout-v1/heldout.manifest.json`, counts only through the same harness, run once on the prototype and once on the
  built code. Its question text is never opened or printed.

## Base (origin/main `e644b306`)

| set | result |
| --- | --- |
| corpus READ | 0 / 28 |
| corpus REFUSE | 28 / 30 hold their pinned reason (N26, N28 refuse as `unaccounted_word` on base; both still refuse) |
| dev form+record complete | 64 / 414 |
| held-out form+record complete | 15 / 232 |

## Pass

- P1 corpus READ 28 / 28 and REFUSE 30 / 30 (`tests/question-form.test.mjs`, new block `QF-RG`).
- P2 every existing test in `tests/question-form.test.mjs` passes unchanged.
- P3 shadow gate: `old_path_identical` yes, `wrong_verdicts` 0, opposite 0, errors 0 on dev and held-out.
- P4 dev form+record complete does not drop; held-out form+record complete does not drop.
- P5 the only `src/` file changed is `src/features/policy-record/question-form.js`, and only the two lists above.

## Fail

- Any READ row incomplete or with another field value, any REFUSE row complete or with another reason.
- Any word outside the allowed list added, or any word removed from a list.
- Held-out wrong verdict or opposite verdict above 0, or held-out gap (dev gain minus held-out gain) above 15 points.
