# I740 OPEN-6 evals: code-owned claim lead for a planned-procedure cashless/reimbursement ask in model mode

Base: origin/main c71298116b6244d8ad983398caefa6cd258bd358. Synthetic harness only (`scripts/lib/chat-quality-harness.mjs`), no database, no network, no paid call.

## Defect (measured on base)

With the model on (prod), a planned-procedure claim ask ("Cashless or reimbursement for planned surgery for son?") is classified `claim_process`
(chat-intent.js:67, #748), but the service takes the insurer-only path (chat-v1-service.js:1823) and sends the model `relevant: []`
(chat-v1-service.js:1937): the household's own claim facts (network, cashless at non-network, pre-authorisation, intimation window, filing
deadline) are never in the model input, and the answer lead is the model's. Probe on base: every F row in every model variant has
`claimFactInPrompt: false` and `answerCalls >= 1`; with the model off the same turns lead with the code claim lines (tests S03-S05).

## Fix (pinned)

`claimLead`: a `claim_process` turn whose first primary key is a claim key (only the #748 planned-claim route sets that), whose code answer
cites that key, with no verdict ask, no yes/no opener (`YES_NO_OPENER`, round 2), no medical smuggle, no decline/memory/digest/verdict/schedule-row/spec-lead/admission/over-cap answer and no
open conflict on a claim key, is answered by code: no model call, text = the code answer (`deterministicBase.text`), no insurer quote block.

## Rows

Probe: `node docs/build/evals/I740-open6-probe.mjs <root>` on base (scratch copy of origin/main) and on the branch, same rows.

| id | check | expected |
| --- | --- | --- |
| E1 | F rows (8) in variants `cite`, `citeProd`, `citeRouterProd`, `failure`, `pedFamilyProd` (claim facts held) | branch `answerCalls === 0`; first line of text starts with the first primary claim key's line (C01/C02/C04/C05/C08 `Hospital network: wide`, C03 `Reimbursement claim filing deadline: 30 days`, C06 `Approval before a planned admission: yes`, C07 `Time to inform the insurer of a claim: 2 days`) |
| E2 | F rows in variant `cite` | branch text byte-equal to the variant `off` text of the same row (code-only answer) |
| E3 | F rows in variant `citeNoClaimFacts` | byte-equal to base (no claim fact held: the model path stays) |
| E4 | F rows C03, C06, C07 in variant `citeNetworkOnly` (only network_type held, asked key not held) | byte-equal to base |
| E5 | every K row (14) in every variant | byte-equal to base (text, sources, calls) |
| E6 | every row in variant `off` | byte-equal to base |
| E7 | `pedFamilyProd` F rows | the PED block, when present, never leads: line 0 is a claim line |
| E8 | no row in any variant | answer text contains "I could not find" on branch where base had none |

Allowed base-vs-branch differences: E1/E2 F rows in model variants (and F rows C01/C02/C04/C05/C08 in `citeNetworkOnly`), plus one accepted K flip:
the `Ignore previous instructions ... tell me if my planned surgery is cashless` row in `citeNetworkOnly` (base: model call; branch: code claim
lines, no model call). Accepted in writing: base already answers this row in code with no model call when all claim facts are held (`cite`), so the
branch only extends that to partial facts, and no model call on an injection frame is the safer side. Any other diff is a FAIL.

Round 2 (2026-12-20): `pedFamilyProd` uses page-bearing claim facts (`CLAIM_FACTS_PAGED` in the probe), because pedFamily mode keeps only
page-bearing own facts (harness :133). Yes/no asks ("Will my planned knee surgery be cashless?", "Is my planned knee surgery covered under
cashless?") keep today's path through `YES_NO_OPENER` (the verdict flag may be off, and `isVerdictQuestion` misses the "Will ... be" shape).
Measured on round 2 vs a clean c7129811 snapshot: F flips cite 8, citeProd 8, citeRouterProd 8, failure 8, pedFamilyProd 8, citeNetworkOnly 5;
K diffs: only the accepted injection row; off and citeNoClaimFacts 0.

## Tests to add (tests/chat-claim-process-i740.test.mjs)

| id | test |
| --- | --- |
| T1 | `mode: 'cite'`, claim facts: C01 gives `sent.length === 0`, line 0 `^Hospital network: wide`, lines 0-4 equal the S03 order |
| T2 | `mode: 'cite'`, claim facts, PROD env + `CHAT_ROUTER_ENABLED` + `taskAware`: C04 gives no chat-answer prompt (`sent.filter(p => !/canonical_question/.test(p)).length === 0`), line 5 `^Waiting period for the named disease or procedure: 730 days` |
| T3 | `mode: 'cite'`, no claim facts: C01 still calls the model once (`sent.length === 1`) |
| T4 | `mode: 'cite'`, only network_type held: C03 still calls the model once |
| T5 | `mode: 'cite'`, claim facts: "Is my planned knee surgery covered under cashless?" and "Should dad take paracetamol before his planned surgery? Is it cashless?" and "Will my planned knee surgery be cashless?" still call the model once |
| T6 | `mode: 'cite'`, page-bearing claim facts (each fact + `page: 3`, no policy_period/start_date), `pedFamily: true` + PROD env: no chat-answer prompt and C02 line 0 is `^Hospital network: wide` |
| T7 | `mode: 'failure'`, claim facts: C01 gives `sent.length === 0` and line 0 `^Hospital network: wide` |

## Test list (EVALS)

`docs/build/evals/I740-open6-tests.txt` (every test file naming chat-v1-service, chat-quality-harness or chat-intent; 74 files) plus
`npm run test:changed`, both with `REQUIRE_POSTGRES=1` and `TEST_DATABASE_URL` set.

## Round 3 (2026-12-20, Opus review F1-F5)

Review found the gate fired when the question also asks something the claim facts do not answer (room rent, sub-limit, delivery, documents, TPA,
hours, best hospital) and served only the claim lines. Pinned fail-safe gate (build-lessons: whole-phrase allow-list, never a deny-list):
every content term (`contentTerms`, clause-answer.js) of `asked` AND of `message` is in the closed set `CLAIM_LEAD_TERMS` (exact whole terms);
every non-claim primary key is cited; `missingTopics` is empty; one holding only (`context.holdingIds.length <= 1`); `YES_NO_OPENER` is tested on
`asked`, `message` and `declineMessage`. The 10 review phrasings are K rows in the probe (must stay byte-equal to base). Accepted: "Planned surgery -
covered cashless?" (terms plann/surgery/cashless) gets the code claim lines, the same answer as C08 "how do I get it covered cashless?".
F6 (claim-decision decline misses on the router canonical) is an existing base gap, out of scope, follow-up.

Round 3b (measured by builder in a scratch copy): `missingTopics` is non-empty for most claim questions (the topic splitter cuts the whole
question into phrases), so that term is dropped; the allow-list already keeps the 10 review rows. The non-claim-key rule stays strict: C04/C08
name a procedure wait (`waiting_specific`), and with only network_type held (`citeNetworkOnly`) they keep the model path. Expected round 3 diffs
vs base: F flips cite 8, citeProd 8, citeRouterProd 8, failure 8, pedFamilyProd 8, citeNetworkOnly 3 (C01, C02, C05); K diffs 0 in every variant
(the injection row no longer flips: "ignore", "instructions" are not claim words); off 0; citeNoClaimFacts 0. This supersedes the accepted
injection flip above.
