# CoverSaath: the claims-expert engine (multi-cover route advice)

> Status 2026-12-06: draft, target launch 2026-12-20. Tracked on the CoverSaath Launch project as issues #492 to #504.
> This one file holds the priorities, wrap-ups, quick tests and the full engine plan.

## Immediate priorities (before the claims-expert build)
### Wrap up and complete
| # | Item | Done when | Time |
|---|---|---|---|
| W1 | Finish the single-policy weak-category fix (room rent, co-pay, waits, maternity), running in the other session | Merged, deployed, G3 rerun shows each category's before → after, 0 wrong verdicts kept | in flight |
| W2 | Settle the gate status for the 7 Dec launch. readiness-2026-12-04 says 0/8 P0, but STATE 12-05 says "legal gates closed" | One release board, G1-G12 each marked pass or fail, owner signs off | 1 h |
| W3 | Fix stale lines in `docs/PLAN.md`: the launch date 5 Dec → 7 Dec, RM5 marked cut, RM7 replaced by this plan, dead ADR 0041 citations | Docs-only PR merged | 30 min |
| W4 | Ship the 7 Dec launch on accurate single-policy chat | Prod live, smoke chat on 2+ insurers passes | per launch plan |

### Quick tests and probes (read-only, small, done before stage 1)
| # | Test | How | Why it matters | Time |
|---|---|---|---|---|
| Q1 | Prod counts only: `network_hospitals` rows, households with 2+ holdings, `PAYMENTS_ENABLED` value | Read-only SQL `count(*)` on `coversaath-syd`; no rows leave prod | Decides whether hospital wiring is possible and whether Rs 199 hits multi-cover users | 20 min |
| Q2 | A 2-holding synthetic household through the chat service (local test, stubs) | `node --test` with a scratch test that seeds 2 holdings and asks 5 cross-cover questions | Baseline of what breaks today (shared budget at `chat-v1-service.js:93-94`, dropped second citation) | 1 h |
| Q3 | How many FSS wording packs state CB/NCB terms and a "multiple policies" or contribution clause | `grep` over the local synthetic and FSS pack fixtures, count per insurer | Tells whether the engine's "future impact" input exists in data or needs taps | 30 min |
| Q4 | Does `member_declarations` (mig 051) hold conditions per member in a form the engine can read? | Read the migration, repository and one test | Decides whether the "future lens" needs a new field | 20 min |
| Q5 | Check the cash-versus-claim rules (CB raises sum insured or gives a premium discount; IRDAI on renewal loading; choice of policy, then balance on another) | Read the current IRDAI health master circular and 3 retail wordings | The engine's economics rest on these; verify before writing the answer key | 1 h |

### Then
Claims-expert stage 1, the answer key (below). Everything after it follows the stages.

---

## Context
Demand is validated by the owner. The single-policy weak-category fix is running in a separate session. This plan covers what comes next: a "claims expert" that reads every cover a family holds plus the family's medical history and gives a reasoned route. The route is cover A, cover B, a split, or cash.

## The reference case (owner, 2016, Vellore)
| Input | Value |
|---|---|
| Covers | 3: the father's PSU government cover, the PSU group private cover, and a family retail policy |
| Event | Mother, serious skin condition, treatment at Vellore |
| Network | The hospital was not cashless on either group cover (reimbursement only) |
| Retail extras | The retail policy also paid transport and flights |
| History | Father: genetic cholesterol (future cardiac risk). Son: healed fracture. |
| Money | The family could afford the bill |

**What the specialist said:** pay cash. Claim on none of the three.

**How he reached it:**
1. **Current cost.** The bill is affordable.
2. **Friction.** Both group covers meant a reimbursement claim, paperwork and wait time, for a busy man.
3. **Future risk.** The father may need cardiac care in 5-10 years. A claim-free retail policy builds its no-claim bonus (NCB) toward that day.
4. **The trade.** The specialist gave up money that could be reimbursed now, to get zero hassle and to protect the bonus.

## Hard observations
1. **His call depended on two inputs we don't hold: whether the family can afford it, and future risk.** Ask the user for both. Never infer them.
2. **He left money on the table, and that is where we can beat him.** A group reimbursement claim does not touch the retail bonus, so filing it was free money. The engine must show the trade in rupees: "Group reimbursement saves Rs X, needs N documents and about 30 days; cash costs Rs X and needs nothing." Then the user picks. The same judgment, but explicit and the same every time.
3. **"Cholesterol turns cardiac in 5-7 years" is a medical prognosis.** The product cannot say that. It can map user-declared conditions to future high-cost categories (cholesterol → cardiac) and ask which cover is ready for that claim. Mark this for legal review.
4. **The specialist's future reasoning skipped two points:**
   - While the father is employed, a cardiac event would likely go to group first, since PED is often waived there and the cover is cashless in network. So the retail bonus matters mostly after retirement or a job change, or if the group sum insured runs out.
   - The engine needs an employment horizon to know this.
5. **Never pad to "5 reasons each".** Show up to 5, and only the true ones, each tied to a clause or a declared fact.
6. **The no-rank rule (`cross-policy.js:1`, PLAN RM7.2) and chat's decline of claim decisions must flip.** That flip is the product itself. Owner decision, with a legal-review mark (this does not block, per the owner's rule).
7. **Code decides and the model writes the voice.** That keeps the output consistent: same family, same event, same answer.

## Architecture
```
FAMILY FILE (stored, sealed, erasable)
  covers: kind (retail|group|govt|top_up), members, SI left, CB/NCB terms, PED/waits per member,
          co-pay, room cap, sub-limits, add-ons (travel, OPD), network list or "cashless here? Y/N"
  members: declared conditions + history (member_declarations, mig 051), insured_since (076)
  household: cash-comfort limit, employment horizon (exit/retire year), priority (save money |
             least hassle | protect future)  -> profile_answers (mig 018)
EVENT (from chat): member, condition -> treatment category (model, unverified), hospital,
                   estimated bill (user or band), planned vs emergency
ROUTE ENGINE (pure code)
  routes = each cover alone + cover i then balance on j + CASH
  per route: eligible? | payout | out-of-pocket now | friction (cashless/reimb, docs, days)
             | future impact (CB headroom lost, group SI drained for others, continuity)
             | affordable? (cash route only)
FUTURE LENS (code table): declared condition -> future high-cost category -> which cover
             likely pays it then (PED status, employment horizon) -> headroom worth keeping
VERDICT POLICY (code): eligibility gate -> user priority -> lexicographic tie-breaks;
             output: chosen route, runner-up, the rupee/hassle/future trade between them
EXPERT VOICE (model): "relevant to your case", reasons for A, reasons for B, why cash or not,
             by what terms; validator rejects any number/reason not in engine output
```
- Missing input becomes a chat question ("Roughly what bill? Could you pay Rs 50k without strain?"), never a guess.
- Claim settlement ratio is shown only and never weighted.

## Scenario answer key (the spec; each row gives its expected route and reasons)
| # | Scenario | Expected route (draft) |
|---|---|---|
| S1 | Vellore case: affordable bill, group not cashless here, retail pays, future cardiac risk declared | Group reimbursement if user priority is money; cash if priority is hassle or future; retail last |
| S2 | Bypass for an employee's father, group covers parents, cashless, big bill | Group cashless first, balance on retail |
| S3 | Parents not on group, retail with PED wait not over | Cash or decline; show the wait end date |
| S4 | Under-26: parents' floater + group + own retail | Group first, then own retail; parents' floater last (protects family CB) |
| S5 | Group SI used up mid-year by another member | Retail; show the group SI left |
| S6 | Group room cap at a premium hospital (proportional deduction) | Retail, or group with room downgrade; show the rupee deduction |
| S7 | Job exit within 3 months, planned surgery | Group now, before exit |
| S8 | Maternity: group day 1, retail wait not over | Group |
| S9 | Small bill under the cash-comfort limit, retail CB high | Cash |
| S10 | Treatment excluded on all covers | Cash, with the exclusion lines quoted |
| S11 | Govt scheme + group + retail (3 covers, PSU) | Per network and rules; the govt scheme may be secondary |
| S12 | Emergency, no time | Whichever cover is cashless at this hospital; reimbursement balance afterwards |

## Stages (each ends in something visible)
1. **Answer key (2-3 days).**
   - Write S1-S12 as synthetic families. Each gets 2+ insurers, an expected route, and expected reasons with sources.
   - Owner gives a reading check; a blind model cross-checks the key.
   - File: `docs/build/evals/claims-expert-scenarios.md`.
2. **Family file data (4-5 days).**
   - Replace the retail hardcode at `backend-services.js:126` with a real kind (adds group and govt).
   - Group, govt and missing facts come from 6-8 confirmed taps, reusing the buckets in `src/agents/group-health-agent.js`.
   - Add CB/NCB terms, a travel add-on and a "cashless here?" answer.
   - Add cash-comfort, employment-horizon and priority as profile answers.
   - Sealed, with RLS and erasure tests.
3. **Route engine + future lens + verdict policy (5-6 days).**
   - A pure module under `src/features/insurance-rules/` (beside `ped-waiting.js`).
   - It reuses `pedWaitingFor` and `differences.js`, and computes on demand with no new store.
   - Pass: 12/12 scenario routes and reasons match the key.
4. **Expert answer card + chat wiring (3-4 days).**
   - A whole-question intent "which cover / claim or cash" goes to the engine, after every existing decline. Its adversarial rows keep the old answers.
   - The model writes the voice, and a validator checks every number against the engine.
   - The no-rank and claim-decision decline flip behind a flag, marked for legal review.
   - Pass: the 12 scenarios end to end through the service.
5. **Real family on prod.** The owner's real covers, on prod only, with the flag on for the owner's household first.

## Verification
- The scenario key runs base vs branch at stages 3 and 4.
- Targeted `node --test` runs on the changed modules plus their importers, `npm run eval:safety`, `git diff --check`, and raw-column and erasure tests for the new sealed fields.
- Stage 5 is the only real-data check, and it runs on prod.

## Owner decisions needed
- Flip no-rank and claim-decision declines behind the flag (recommended yes, legal mark).
- The default priority when the user doesn't pick: money first (recommended), or hassle first.
- Whether the cash route needs a cash-comfort answer before it can be recommended (recommended yes).
