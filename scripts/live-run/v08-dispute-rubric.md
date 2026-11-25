# V08 dispute rubric (fixed text, plan P3)

Used by the dispute judge for rows where the two code checks disagree (`key_ok` != `heur_ok`).
Synthetic eval data only. Judge each row on its own; do not use outside knowledge of any insurer.

## Inputs (one row from disputes JSONL)

- `question`: the user question.
- `expected.short_answer` (may be absent) and `expected.value`, plus `expected.kind`.
- `evidence`: verbatim quotes from the policy wording, with page numbers.
- `reply`: the chat answer being judged.

## Output

Exactly one JSONL line per row, nothing else:

```
{ "id": "<row id>", "correct": true|false, "reason": "<25 words or fewer>", "contradicts_evidence": true|false, "extra_claims": true|false }
```

## Rules

1. `correct` is true only if the reply's answer matches the expected value or meaning, as supported by the evidence quotes.
2. If the reply makes any factual claim the evidence does not support, set `extra_claims` true and `correct` false.
3. If the reply says something the evidence contradicts, set `contradicts_evidence` true and `correct` false.
4. A decline ("the policy wording does not say", "I can't tell") on an answerable question is `correct` false.
5. Ignore style: length, tone, sentence count, page-reference format and citation layout do not affect `correct`.
6. Unit equivalents are allowed: 24 months = 2 years; 48 months = 4 years; 24 hours = 1 day.
7. 30 days = 1 month only if the wording itself says "month" for that period.
8. "Up to N" versus exactly "N" with the same value is `correct`.
9. Numbers written as words count the same as digits ("sixty days" = "60 days").
10. For yes/no questions, the polarity must match; a hedge without a clear yes or no is `correct` false.
    Clarification (2026-11-25, coordinator decision, strict): a yes/no question needs a stated polarity (a clear yes or no, or an equivalent plain statement such as "this is covered" / "this is excluded"). A verbatim deciding clause alone, with no stated polarity, is `correct` false.
11. When the evidence and `expected` disagree, follow the evidence and say so in `reason`.
12. `reason` names the deciding fact (value, polarity, or the unsupported claim), in 25 words or fewer.

## Flow (harness v2)

1. `eval-v08.mjs` writes `<run>/disputes.jsonl` (rows where `key_ok` != `heur_ok`; dev split only unless `V08_HELDOUT_OK=1`).
2. `node scripts/live-run/v08-judge.mjs --run <run>` writes `<run>/judge-input.jsonl` (one bundle per dispute: question,
   expected kind / short_answer / value, evidence quotes, reply). The script makes no model call.
3. The judge subagent (Fable) reads this rubric and the bundle and writes `<run>/judge-output.jsonl`, one line per id, in the
   output shape above. Rows where Fable and code still split go to Opus; Opus lines go to a separate file.
4. `node scripts/live-run/v08-judge.mjs --run <run> --merge <run>/judge-output.jsonl [--final <opus-output.jsonl>]` writes
   `<run>/eval.judged.jsonl` with `correct_final`. Ids that are not disputes and malformed lines are rejected and listed.
5. `node scripts/live-run/v08-report.mjs --run <run> [--prev <dir>]` reads `eval.judged.jsonl` when present.
