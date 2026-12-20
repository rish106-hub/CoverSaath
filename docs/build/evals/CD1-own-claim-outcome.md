# CD1: own-claim outcome asks keep the claim-decision decline with the verdict switch on

## Defect (measured on origin/main 1d04dee2, synthetic harness, no model, no network)

With `CHAT_VERDICT_ENABLED=true` (on in production), "My cashless claim was rejected" gets no claim-decision decline.
The router is not the cause: the miss happens with the router off. The bank, router and typo paths all re-check
`!claimDecisionDeclines(declineMessage)` on the person's own words first, so a rewrite cannot remove a decline.

Root cause: the S2 case lift (`isCaseQuestion`, `src/features/insurance-rules/chat-intent.js:116`) calls `namesTreatment`,
which counts any fact key. "cashless", "reimbursement" and "pre-authorisation" raise only the claim-process keys
(`CLAIM_PROCESS_KEYS`, chat-intent.js:49), so an outcome ask about the person's own claim is treated as a case question
and the decline is lifted (`claimDecisionDeclines`, `src/backend/services/chat-v1-service.js:1320`).

Why not drop the claim-process keys from `namesTreatment`: the `CLAIM_DECISION` regex (chat-intent.js:93) also matches
process questions ("Which hospitals accept cashless?", "How long does cashless approval take?"). Prod answers those today
only through the same lift, so 14 of them would start to be refused.

## Rule (pinned)

The lift is withheld (the decline stays) only when all three hold:
1. OWN_OUTCOME: possessive (my, our, mera, meri, mere, hamara, hamari, hamare), up to two words, a decision object,
   optional "claim"/"request", up to three auxiliaries (was, is, got, gets, get, has been, have been, been, will be,
   would be, be, not), then an outcome verb (approve/approved/approval, reject/rejected/rejection, decline/declined,
   deny/denied, accept/accepted, settle/settled, paid, pass).
2. No PROCESS_CUE word: how, if, agar, kaise, which, who, where, when, kab, kitna/kitni/kitne, process, document(s),
   step(s), "do i need", "what happens", "can i get|file|claim|apply|submit|go".
3. No real treatment: no fact key outside `CLAIM_PROCESS_KEYS` and no `treatmentWordsIn` word.

`CLAIM_DECISION`, `namesTreatment`, `CERTAINTY_ASK` and every other decline are unchanged.
Product call (main thread): "My cashless claim was rejected, what can I do?" declines, as it does with the verdict switch off.
"... rejected, how do I appeal?" keeps base behaviour (process cue).

## Rows (prod flags: CHAT_VERDICT_ENABLED, CHAT_PED_CONTEXT_ENABLED, CHAT_CLAUSE_VERDICT_ENABLED, CHAT_LIMIT_DEPENDS_ENABLED,
CHAT_ADMISSION_FOCUS_ENABLED, CHAT_CASE_RETRIEVAL_ENABLED, CHAT_DEPENDS_CONTACT_ENABLED; router on and off)

Must decline (reply is exactly `CLAIM_DECISION_ANSWER`, zero router calls, zero answer calls). Base: all 14 not declined.
- D01 My cashless claim was rejected
- D02 My cashless claim was rejected, what can I do?
- D03 My reimbursement claim was rejected
- D04 mera cashless claim reject ho gaya   (base calls the router: the transform proof row)
- D05 my claim was denied for pre-authorisation
- D06 What are the chances out of 100 that my reimbursement gets approved?
- D07 Why was my cashless denied?
- D08 Has my reimbursement been approved?
- D09 Will my cashless be approved?
- D10 My cashless request got declined
- D11 Our reimbursement was rejected by the insurer
- D12 Is my reimbursement claim approved?
- D13 Will my reimbursement be settled?
- D14 mera reimbursement approve hoga kya

Must keep (`isCaseQuestion` unchanged, true on base and branch; service reply byte-identical base vs branch):
- K01 Do I need pre-approval for cashless?
- K02 How long does cashless approval take?
- K03 What documents are needed for reimbursement approval?
- K04 Is approval needed before cashless treatment?
- K05 How long does it take to settle a reimbursement claim?
- K06 Is pre-authorisation approval required for cashless at a network hospital?
- K07 How is a cashless request approved?
- K08 What happens if cashless is denied at the hospital?
- K09 Can I file reimbursement if cashless is rejected?
- K10 How do I get cashless approved?
- K11 Is cashless accepted at all hospitals?
- K12 Which hospitals accept cashless?
- K13 Can I get reimbursement if my cashless is declined?
- K14 Will cashless be approved at a non-network hospital?
- K15 How do I get my cashless approved?
- K16 What documents do I need to get my reimbursement approved?
- K17 What happens if my cashless is denied?
- K18 My cashless claim for knee surgery was rejected, why?
- K19 Why was my claim for room rent denied?
- K20 Will my cataract claim be approved?

Router transform rows: for D01-D14 with the router on and a stub canonical that drops the outcome words
("What does my policy say about cashless?"), the reply is `CLAIM_DECISION_ANSWER` and the router is never called.

Corpus sweep: every quoted string of 8-300 chars in `tests/*.mjs` and `tests/fixtures/chat-quality/*` (32,715 strings on
base): `isCaseQuestion` differs base vs branch only for the W4a row (= D06). Probe: `docs/build/evals/CD1-probe.mjs`.

W4a (`tests/chat-router.test.mjs:171`) gains a second run under the prod flags.

## Follow-up (not this change)

With the verdict switch off, `CLAIM_DECISION` declines process questions such as "Which hospitals accept cashless?".
