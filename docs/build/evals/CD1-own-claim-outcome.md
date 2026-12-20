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

## Rule (pinned, round 2 after Opus review)

Round 1 used a deny-list of process words (PROCESS_CUE). Review found 9 process asks that open with an outcome
("My cashless claim was rejected, what is the claim intimation window?") flipped to a decline, and 7 outcome wordings
still missed. Round 2 is an anchored whole-question matcher (build lesson: never a deny-list veto).

The lift is withheld (the decline stays) only when both hold:
1. The whole message (NFKC, whitespace collapsed) is one own-claim outcome shape, then at most one closed tail, then
   only punctuation. Shapes: (a) [lead] own + up to two words + object [at/in/from + 1-2 words] + up to three
   auxiliaries/adverbs + outcome verb [Hinglish auxiliary] [by the insurer/company/tpa/hospital/them | for pre-auth | for no reason];
   (b) [lead] object of/for own + word [place] + auxiliaries + verb ...; (c) [why did/has/have] agent (insurer, company,
   tpa, they) [has/had/did/just/again/already] verb + own + up to two words + object [place].
   Lead: [why|kyun|kyu] [was|is|has|have|will|would|did|kya] ["what are/is the" chances [out of N] [that]].
   Tail (closed): why, what now, now what, what can i do, what should i do, what do i do, what to do, kyun, kyu,
   ab kya karu, kya karu, kya karein, help, please help.
2. No real treatment: no fact key outside `CLAIM_PROCESS_KEYS` and no `treatmentWordsIn` word.

Round 3 (after the second Opus review): a place phrase (at/in/from ...) is allowed only before a past auxiliary
(was, got, has been, have been), and "accept/accepted" is no longer an outcome verb, so network and overseas asks
("Is my cashless at Apollo accepted?") keep today's answer. Added: up to three words before the object, a Hinglish
agent shape ("<insurer|insurance company|company|tpa|hospital|they> ne mera ... reject kar diya"), "hospital" as an agent,
"kar di(ya) (gaya)", an end phrase (by + one or two words, without reason, yesterday, today, twice, again), and the tails
"what are my options" and "help me".

Round 4 (after the third Opus review): the shapes split by tense. Past statements (was, got, has been, have been,
had been; Hinglish ho gaya, hua, kar diya, kiya; "<agent> rejected/denied/declined/approved/settled my ..."; "<agent> ne
mera ...") keep the extras: up to three words before the object, a place, and the end phrase. Present or future asks
("Will my cashless be approved?", "Is my reimbursement claim approved?", "mera reimbursement approve hoga kya") use a
tight shape only: own + object + auxiliaries + verb, with no filler words, no place and no end phrase. So "Will my
reimbursement be paid by cheque?", "Is my network hospital cashless approved?" and "Insurer approve my cashless in
Dubai?" keep today's answer.

Round 5 (after the fourth Opus review): the up to three words before the object come from a closed list (family
members and possessives: father, mother, mom, mum, dad, papa, mummy, maa, wife, husband, son, daughter, brother, sister,
parent(s), family, grandfather, grandmother, grandpa, grandma, in, law, in-law, ji, ka, ki, ke, last, recent, latest,
own, health, insurance, policy; each may carry 's or s'), never any word. So "My cashless card request was approved"
and "My nearest hospital's cashless was approved" keep today's answer.

Round 6 (after the fifth Opus review): the end phrase "by ..." names only a closed agent (insurer, insurance company,
company, TPA, hospital, them) or an insurer name ("<word> health|insurance|ergo|general|allianz"), so "approved by
IRDAI / the regulator / the government" keeps today's answer.

Gate: no worse than base. A must-keep row that flips to a decline blocks; an outcome wording that still escapes and is
answered on base too is a known gap (below), not a blocker.

Any message that is not exactly that shape keeps base behaviour byte for byte. `CLAIM_DECISION`, `namesTreatment`,
`CERTAINTY_ASK` and every other decline are unchanged.
Product calls (main thread): "My cashless claim was rejected, what can I do?" declines (as with the verdict switch off).
A second ask after the outcome ("..., how do I appeal?", "..., should I take insulin?") keeps base behaviour.
A story with a treatment or stay word ("... after 2 days in ICU", "when I was admitted ...") keeps the S2 lift (pin: real treatment).

## Rows (prod flags: CHAT_VERDICT_ENABLED, CHAT_PED_CONTEXT_ENABLED, CHAT_CLAUSE_VERDICT_ENABLED, CHAT_LIMIT_DEPENDS_ENABLED,
CHAT_ADMISSION_FOCUS_ENABLED, CHAT_CASE_RETRIEVAL_ENABLED, CHAT_DEPENDS_CONTACT_ENABLED; router on and off)

Must decline (reply is exactly `CLAIM_DECISION_ANSWER`, zero router calls, zero answer calls). Base: D01-D40; two rows (D36, D38) are declined on base already.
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
- D15 The insurer rejected my cashless claim, what now?
- D16 Why did they reject my cashless?
- D17 They denied my reimbursement claim
- D18 Cashless claim of my father was rejected
- D19 My father's cashless claim at Apollo was rejected
- D20 My cashless claim was unfortunately rejected
- D21 mera cashless approve nahi hua
- D22 My cashless claim was rejected. Why?
- D23 Insurance company ne mera cashless reject kar diya
- D24 TPA ne mera cashless reject kar diya
- D25 Mera cashless claim reject kar diya gaya
- D26 My cashless claim was rejected yesterday
- D27 My cashless claim has been rejected twice
- D28 My cashless was rejected by Star Health
- D29 My mother in law's cashless claim was rejected
- D30 Mere papa ji ka cashless reject ho gaya
- D31 My cashless claim was rejected, what are my options?
- D32 My cashless claim was declined, help me
- D33 They have rejected my reimbursement claim
- D34 The hospital rejected my cashless
- D35 My cashless request was not approved
- D36 My health insurance claim was rejected
- D37 The TPA rejected my mother's cashless claim
- D38 Mere papa ka claim reject ho gaya
- D39 My dad's reimbursement was denied
- D40 My claim was rejected by HDFC Ergo

Must keep (`isOwnClaimOutcomeAsk` false, so `isCaseQuestion` and the service reply are identical base vs branch):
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
- K21 My cashless claim was rejected, what is the claim intimation window?
- K22 My reimbursement was rejected because I filed late, what is the deadline for claim submission?
- K23 My cashless request was rejected, should I go for reimbursement instead?
- K24 Mera cashless reject ho gaya, ab reimbursement claim karu?
- K25 My cashless approval is pending since 6 hours, is that normal?
- K26 My cashless was declined, what is the time limit for reimbursement?
- K27 My cashless claim got rejected, kya reimbursement milega?
- K28 My cashless claim was rejected, what is the appeal route?
- K29 My cashless request got denied, does the policy allow reimbursement at non-network hospitals?
- K30 My cashless claim was rejected, should I take insulin?
- K31 Yesterday when I was admitted my cashless claim was rejected
- K32 My cashless claim was rejected after 2 days in ICU
- K33 My cashless claim was rejected, how do I appeal?
- K34 Is my cashless at Apollo accepted?
- K35 Will my cashless in Dubai be accepted?
- K36 Is my reimbursement from abroad accepted?
- K37 Will my cashless at a non-network be accepted?
- K38 Is my cashless request at Max approved?
- K39 Will my cashless for pre-authorisation be approved?
- K40 Has my cashless approval been settled?
- K41 Will my reimbursement be paid by cheque?
- K42 Will my reimbursement be paid by NEFT?
- K43 Will my cashless be settled by the TPA directly?
- K44 Will my reimbursement be paid by the TPA?
- K45 Is my cashless approval by phone?
- K46 Will my reimbursement be paid by email?
- K47 Is my network hospital cashless approved?
- K48 Is my local hospital cashless approved?
- K49 Is my nearest hospital's cashless approved?
- K50 Is my city hospital cashless request approved?
- K51 Insurer approve my cashless in Dubai?
- K52 TPA approve my reimbursement in thirty days?
- K53 My hospital's cashless request was approved by IRDAI
- K54 My nearest hospital's cashless was approved
- K55 My local hospital cashless was approved?
- K56 Mere hospital ka cashless approve ho gaya kya
- K57 The insurer approved my hospital's cashless
- K58 My cashless card request was approved
- K59 My e-card request for cashless was approved
- K60 My request to add cashless was approved
- K61 Our cashless empanelment request was approved
- K62 My policy's cashless request was approved by the regulator
- K63 My insurance policy's reimbursement was approved by IRDAI
- K64 My cashless request at the network was approved by IRDAI
- K65 My cashless at Apollo was approved by the government

Router transform rows: for D01-D40 with the router on and a stub canonical that drops the outcome words
("What does my policy say about cashless?"), the reply is `CLAIM_DECISION_ANSWER` and the router is never called.

Corpus sweep: every quoted string of 8-300 chars in `tests/*.mjs` and `tests/fixtures/chat-quality/*` (32,717 strings on
base): `isCaseQuestion` differs base vs branch only for the W4a row (= D06). Probe: `docs/build/evals/CD1-probe.mjs`.

W4a (`tests/chat-router.test.mjs:171`) gains a second run under the prod flags.

## Known gaps (answered on base and on the branch; no worse than base)

- "Rejection of my cashless claim, why?" and "I got my cashless claim rejected" (noun or causative shapes).
- Story shapes ("I was admitted for 3 days. My cashless claim was rejected.") and any story with a treatment or stay word.
- "my cashless claim not approved" (no auxiliary).
- Typos of the verb ("rejectd") and "Hospital ne cashless mana kar diya" (not a CLAIM_DECISION match at all).

## Follow-up (not this change)

With the verdict switch off, `CLAIM_DECISION` declines process questions such as "Which hospitals accept cashless?".
