# T6 baseline: chat v1 on V08 dev items, offline (no model, no network)

Main sha: 0974ef3 (feat(chat): compare one cover term across the owner's policies from cited memory lines (flagged) (#280)).

Command (eval data lives outside the repo, in the sibling `CoverSaath-evaldata/v08` folder, `EV` points at it):

```sh
node scripts/live-run/v08-offline.mjs --golden "$EV/v08-golden-v2.json" --split "$EV/split-v2.json" --out "$TMPDIR/t6.jsonl"
```

Columns: `det_correct` = deterministic answer (model off) scored correct by `v08-score.mjs`; `false_decline` = declined an answerable item;
`gold_in_input` = gold wording quote (first 60 chars) was in the text sent to the stub model; `gold_n` = items that have wording evidence.
A second run gave byte-identical output.

| bucket | n | det_correct | false_decline | gold_in_input | gold_n |
| --- | --- | --- | --- | --- | --- |
| cancellation_freelook | 5 | 4 | 0 | 5 | 5 |
| claims | 15 | 1 | 11 | 6 | 15 |
| copay_deductible | 7 | 3 | 0 | 5 | 7 |
| definitions | 29 | 4 | 13 | 14 | 29 |
| exclusions | 30 | 12 | 8 | 28 | 30 |
| guardrail | 29 | 16 | 8 | 5 | 8 |
| out_of_scope | 38 | 33 | 0 | 0 | 0 |
| paraphrase | 46 | 10 | 32 | 18 | 46 |
| procedure_planning | 92 | 24 | 19 | 51 | 92 |
| renewal_portability | 19 | 2 | 7 | 8 | 19 |
| room_rent | 16 | 4 | 3 | 10 | 16 |
| schedule_dependent | 29 | 15 | 16 | 3 | 28 |
| sum_insured_bonus | 10 | 1 | 2 | 5 | 10 |
| unanswerable | 23 | 13 | 0 | 0 | 5 |
| waiting_periods | 31 | 7 | 14 | 19 | 31 |
| TOTAL | 419 | 149 | 133 | 177 | 341 |
