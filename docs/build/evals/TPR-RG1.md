# TPR-RG1 evals: close the question-reader word gap (shadow only)

Branch `tpr-reader-unaccounted-word-8780e6` off origin/main `e644b306`. This file and the corpus are committed before any word-list change.

## Goal

`fillQuestionForm` (`src/features/policy-record/question-form.js`) completes more questions that are made only of words whose meaning is
clear, with zero wrong readings. The S3 shadow gate names `unaccounted_word` as its largest blocker (401 of 519 dev rows).

## Allowed change

Exact whole-word additions to one closed list in `question-form.js`, nothing else:

- `FILLER_WORDS`: `koi` (= any), `hamara`, `hamari`, `hamare`, `humara`, `humari`, `humare` (= our). Each one mirrors a word already in
  `FILLER_WORDS` (`any`, `our`).

Kept out on purpose:

| Word or phrase | Why |
| --- | --- |
| `din`, `i mean`, `childbirth` | W6b adversarial pass (hub `W6b-adversarial.md` section 3): a days question completes as an amount, a correction merges two topics, the maternity wait falls into generic waits |
| exact typos `covrd`, `covred`, `benifit` | W6b design G5: exact dev strings overfit the dev set |
| `kharch`, `kharcha`, `kharche` | "kitna kharcha lagta hai" asks the cost to the person, not the policy limit |
| `aur` | next to an address word ("papa aur bhai") the form completes with the second person lost |
| `ya` | flips three W6b must-refuse rows (A17, A25, A50) |
| `batao`, `bataiye`, `bataye` | the W6 oracle rows use "room rent batao" as the message code cannot read (model-hint tests) |
| `kab`, `before`, `after`, `pehle`, `baad`, `air`, `ectopic`, `plastic`, `base`, `first`, `quarterly`, `yearly`, `you`, `your`, `say`, `just`, `number`, `batana`, `mahine`, `tha`, `thi`, `hona`, `hone`, `sakta` | meaning in doubt (timing, a different benefit, injection rows, identity asks, "inform" = intimation) |

Not allowed: any change to `chat-intent.js` topic rules, prefix or fuzzy matching, open slots, new item phrases, other files under `src/`.

## Sets

- Fixed corpus: `tests/helpers/reader-gap-corpus.mjs`, 14 READ rows (must be complete with the pinned ask, term keys, item, member,
  negation) and 46 REFUSE rows (must stay incomplete with the pinned reason). Synthetic. Revised once before any builder: the first
  version (commit b6581a14) relied on the words in the first two rows of the table above.
- Dev set: `heldout-v1/dev.manifest.json` through `scripts/live-run/v08-offline.mjs --shadow`.
- Held-out set: `heldout-v1/heldout.manifest.json`, counts only through the same harness. Its question text is never opened or printed.
  Prototype runs (counts only): a first list with `din`, `i mean`, `kharch*`, the typos, `aur`, `ya` and `batao` gave dev 66, held-out 18;
  a second list gave dev 64, held-out 16. Both lists were cut for the dev-side reasons in the table, not for held-out numbers. The next
  held-out run is on the built code only.

## Base (origin/main `e644b306`)

| set | result |
| --- | --- |
| corpus READ | 0 / 14 |
| corpus REFUSE | 44 / 46 hold their pinned reason (N26, N27 refuse as `unaccounted_word` on base; both still refuse) |
| dev form+record complete | 64 / 414 |
| held-out form+record complete | 15 / 232 |

## Pass

- P1 corpus READ 14 / 14 and REFUSE 46 / 46 (`tests/question-form.test.mjs`, new block `QF-RG`).
- P2 every existing test in `tests/question-form.test.mjs` passes unchanged.
- P3 shadow gate: `old_path_identical` yes, `wrong_verdicts` 0, opposite 0, errors 0 on dev and held-out.
- P4 dev form+record complete does not drop; held-out form+record complete does not drop.
- P5 the only `src/` file changed is `src/features/policy-record/question-form.js`, and only `FILLER_WORDS`, with exactly the seven words above.

## Fail

- Any READ row incomplete or with another field value, any REFUSE row complete or with another reason.
- Any word outside the allowed list added, or any word removed from a list.
- Held-out wrong verdict or opposite verdict above 0, or held-out gap (dev gain minus held-out gain) above 15 points.
