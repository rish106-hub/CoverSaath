# I740 claim-after-wait evals: a planned-procedure claim ask whose answer is the specified-wait lead also gets the claim-process part

Base: origin/main 4394a193 (includes #765). Synthetic harness only (the `chatWith` ports of tests/chat-held-wait-p1.test.mjs), no database,
no network, no paid call.

## Defect (live, 2026-12-20 09:30 UTC, prod 4394a193; reproduced in the harness)

"Planned knee surgery next month, cashless or reimbursement?" on a policy whose wording lists joint replacement under the 24-month
specified-wait list: the F2b wait lead (#755, chat-v1-service.js `specLead`) answers alone ("Depends - check with your insurer. Not yet: joint
replacement is on your plan's list ... cover for it starts on <date> ..."). No cashless or reimbursement line. The #765 `claimLead` yields to
`specLead` by design. Harness on base: same text in all three setups below, 0 model calls.

## Fix (pinned)

`claimAfterWait`: `specLead` fired AND the turn is a whole planned-claim question (same word, yes/no, medical, one-policy and claim-key-first rules
as `claimLead`). Then after the wait lead text code appends `\n\nHow the claim works for your plan:\n` and one body:
1. own claim facts held: the code claim lines (the same lines code-only mode prints, claim keys only), facts added to facts_used;
2. else insurer wording lines that name cashless or reimbursement (not excluded, not add-on, at most 2): the insurer quote block, the lines added
   to the shown sources;
3. else the fixed line `I could not find how cashless or reimbursement claims work in your documents or the insurer's wording for your plan.`
The wait lead, its verdict (`depends`), its printed row and its date never change. No model call is added.

## Rows (new test file tests/chat-claim-after-wait-i740.test.mjs; harness today 2026-12-05, start 2026-12-01, member insured since 2026-12-01)

Q = "Planned knee surgery next month, cashless or reimbursement?". SPEC_PAGES and the setups as in chat-held-wait-p1.test.mjs S1.
CASHLESS_LINE = "Cashless facility is available only at network hospitals subject to pre-authorisation by the TPA; at other hospitals the claim is settled by reimbursement." (page 12).
CLAIM = network_type wide, cashless_non_network false, pre_authorisation_required true (own_pdf).

| id | setup | question | expected |
| --- | --- | --- | --- |
| W1 | own CLAIM facts + start | Q | starts with the S1 spec lead; then exactly `\n\nHow the claim works for your plan:\nHospital network: wide (from your policy schedule).\nCashless at non-network hospitals: no (from your policy schedule).\nApproval before a planned admission: yes (from your policy schedule).` (line texts as code-only mode prints them); facts_used 4; 0 model calls; status evidence_found |
| W2 | start only, CASHLESS_LINE on page 12 | Q | starts with the S1 spec lead; contains `How the claim works for your plan:` then `From the insurer's wording for your plan:` and a quote from CASHLESS_LINE; sources include page 12 and page 6; facts_used 1; 0 model calls |
| W3 | start only, no cashless line | Q | the S1 spec lead, then `\n\nHow the claim works for your plan:\nI could not find how cashless or reimbursement claims work in your documents or the insurer's wording for your plan.`; facts_used 1; 0 model calls |
| W4 | W1 setup | "Mum is booked for knee replacement next month, how do we intimate the insurer?" | if the spec lead fires, a claim body follows (any of 1-3); if it does not, byte-equal to base |
| K1 | each of W1/W2/W3 setups | "Knee replacement next month, covered?" | byte-equal to base |
| K2 | W1 setup | "Will my planned knee replacement be cashless?" | byte-equal to base |
| K3 | W1 setup | "Planned knee surgery next month, cashless or reimbursement? What documents do I need?" | byte-equal to base |
| K4 | W1 setup | "Should papa take painkillers before his planned knee surgery, is it cashless?" | byte-equal to base |
| K5 | W1 setup, holdingIds two entries | Q | byte-equal to base |
| K6 | W1 setup, start 2025-01-10 (no-lead window, S7) | Q | byte-equal to base |
| K7 | all of tests/chat-held-wait-p1.test.mjs, tests/chat-claim-process-i740.test.mjs | - | pass unchanged |
| K8 | `node docs/build/evals/I740-open6-probe.mjs` | - | 0 diffs vs base 4394a193 (all 256 rows) |

Base values for K rows are read by running the same rows on a clean 4394a193 snapshot; the test pins them literally.
