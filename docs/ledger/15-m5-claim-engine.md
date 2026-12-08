# M5 — Claim-route decision engine v2

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

Claim-route decision engine v2. See `## Appendix: Part E engine v2 (pinned)` below.

## Specifics

Fully pinned in **Part E** (factor table F1-F22, decision rule, S13 trace, tasks T0-T12).

Ledger file: a copy of Part E §1.3-1.5 plus the template fields.

## Requirements

Open for review week R (1-17 Jan 2027).

## Build list

Open for review week R (1-17 Jan 2027).

## How it functions

See Requirements and Build list.

## How it performs

Open for review week R (1-17 Jan 2027).

## Pass

See the Appendix below: section 8 (pinned execution plan, PASS column) and Verification.

## Fail

Open for review week R (1-17 Jan 2027).

## Ideal output

Part E §3, step 5: the card with N+1 rows.

## Consultant rationale

Open for review week R (1-17 Jan 2027).

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m5)

## Appendix: Part E engine v2 (pinned)

Status note: code facts were re-read from `origin/main` e6d69cb (2026-12-08). From here on, tasks run as pinned contracts.

### Context
The product is not "chat over the policy you bought". It sits **inside the decision**. A family holds N covers (group, retail, top-up, govt). Something happens. Someone must pick from **N+1 options: claim on one cover (or a cover plus a balance cover), or pay cash.** A good consultant reasons across health now, health later, the exact clauses, money now, the bonus as future cover, tax, insurer behaviour and process risk. Today the engine (`claim-route.js`, #502) already does part of this. This plan sets out the full rationale model, what the engine lacks, and the pinned work to close the gap, with privacy built in.

Owner decisions so far (2026-12-08):
- **Scope:** USE decisions (claim route), plus CHANGE as gap facts only. No "buy or port X" until legal review.
- **Law:** India-only, DPDP.
- **Model:** Bedrock in ap-south-1.

(Renamed from D1/D2, because the answer key already uses D1, D2 and D4.)

---

### 1. The consultant's rationale, broken down

#### 1.1 The owner's anecdote as a process (2016-18)
1. **Health now:** current conditions per member.
2. **Health before:** past conditions, genetic and family history.
3. **Health later:** project each member 10-15 years out from age and history.
4. **Clause scan:** for each likely condition (skin, knee), read every cover's clauses: waits, sub-limits, exclusions.
5. **Cover mechanics:** waiting periods served, network hospitals, settlement ratio, TPA vs in-house.
6. **Bonus maths:** "if claim X is made we lose bonus Y". Compare X against Y.
7. **Tax:** the payer's deduction position.
8. **Process risk:** "settlement ratio looks fine but the claims process can be bad".
9. **Verdict:** cash. All 3 covers left unclaimed.

#### 1.2 Run against today's engine (why it fails)
- **Cash is not always an option.** It is a candidate only if the family stated a cash comfort limit and the bill is within it (`claim-route.js:350-352`). Otherwise the best cover route stands and `CASH_COMFORT` is added to `askFirst` (:377-382); cash is the route only when no cover pays. The N+1 rule needs cash priced on every decision.
- **Group covers cost nothing.** A group cover has no bonus (`cbLostOnClaim`, :229-231), so money cost is just what the cuts leave unpaid, and the engine says "claim group". The consultant said cash.
  - **Owner's answer:** the bill was small, and the group covers' limits (room cap, copay, sub-limits) would have cut the payout.
  - **So the missing rule is F22:** a claim must add enough, after the cuts and the bonus, to be worth making.
- **Bonus is treated as cash.** Lost bonus counts rupee for rupee (`money: oop + cbLost`, :264). "reduced" counts as 0 (:229). In reality bonus is extra **cover**, worth what this family is likely to need of it.
- **No health projection, tax, insurer behaviour, claim footprint or timing.**

#### 1.3 Full factor table (the spec)
Legend: HAVE = in the engine, PART = partly there, NEW = to build. PROV = provisional value, needs claims-expert/CA review before launch.

| # | Factor | Consultant question | Engine today | Plan |
|---|---|---|---|---|
| F1 | Member on cover | Is this person insured here? | HAVE `MEMBER_NOT_COVERED` | keep |
| F2 | Exclusions | Is this treatment excluded? | HAVE `EXCLUDED_ON_COVER` | keep |
| F3 | PED / specific waits | Waits served for this person and treatment? | HAVE | keep |
| F4 | Payout mechanics | Room cap proportional cut, copay, deductible, SI left | HAVE `payoutOn` | keep |
| F5 | Sub-limits per procedure | Cataract or knee capped at Rs X? | NEW | **not in v2**: fact `sub_limit` is one amount in paise with no category (`policy-facts.js:53`); needs a new fact shape first |
| F6 | Non-payables | Consumables and admin charges not paid | NEW | add `consumablesCovered`; if false, `nonPayablePct` PROV (rules pack) off payout |
| F7 | Top-up deductible basis | Per claim or aggregate per year, and how much already met | PART `deductibleInr` | add `deductibleBasis`, `deductibleMetInr` |
| F8 | Bonus lost, valued as cover | Is losing Y of extra cover worth avoiding claim X? | PART, rupee for rupee | `bonusCostInr = cbLostInr × bonusUseWeight(familyRisk)`; `cbReducedPct` for "reduced" |
| F9 | Group horizon | Will the group cover end (job)? | HAVE `GROUP_ENDS_SOON` | keep |
| F10 | Claim footprint | Later proposals and ports ask about past claims; a claim puts the condition on the insurer's record | NEW | flag only, never rupees: `CLAIM_ON_RECORD` when `plansNewCoverWithinMonths` ≤ 24 |
| F11 | Disclosure-challenge window | Is this cover past the moratorium (no non-disclosure challenge except fraud)? | NEW | `MORATORIUM_SAFE` / `DISCLOSURE_WINDOW_OPEN`; months PROV (rules pack, sources disagree: 36 vs 60) |
| F12 | Insurer cuts big claims | Settled by count vs by value gap (FY26 health: 89% vs 78%) | NEW | public per-insurer table; flag `VALUE_SETTLED_GAP` when gap ≥ 15 points and bill ≥ Rs 1 lakh; flag only |
| F13 | Process friction | TPA vs in-house, reimbursement, documents, settlement letter needed for the balance leg | PART `hassle` | add `tpa` bool; hassle += 1 if TPA |
| F14 | Cash comfort | Can the family pay without strain? | HAVE | cash always priced; comfort only sets whether it can be recommended |
| F15 | Tax | Owner: the consultant asked about **s.80D**, the premium deduction. A claim does not change 80D. Where 80D matters is F21: a higher premium the payer funds is partly offset by 80D. Separately, s.80DDB (listed illnesses, deduction on the unreimbursed part) can favour cash | NEW | **not in v2** (see 1.3b) |
| F21 | Group premium next year | Employee-paid group parts (parents, top-up) are priced on the group's claims, so a claim can raise next year's premium | NEW | **not in v2**, [I] unsourced |
| F22 | Worth claiming at all | After cuts (room cap, copay, sub-limit, non-payables), is what the cover adds worth the effort and the bonus? | NEW | see the "net benefit floor" in 1.5; reason `SMALL_NET_BENEFIT` |
| F16 | Health projection | Who in this family is likely to need big cover soon? | PART `FUTURE_HIGH_COST_RISK` | `familyRisk` band: age band + declared conditions (pinned in 1.5); family history in I2 |
| F17 | Floater protection | Claiming drains SI that others share | HAVE `PROTECT_FAMILY_FLOATER` | keep |
| F18 | Timing | Renewal date close; a lapse past the grace period kills the bonus; group port window 45-60 days | NEW | `RENEWAL_WITHIN_30D` info reason; no ranking effect in v2 |
| F19 | Govt scheme primary | Scheme rules first | HAVE | keep |
| F20 | Emergency | Cashless first | HAVE D4 | keep |

#### 1.3b Input source per new factor, and the v2 cut (pinned)
Existing fact keys come from `contracts/policy-facts.js` on main. A "new question" is a new owner question in the claim catalogue, stored as a sealed `user_declaration` under the existing setup grant (`SETUP_CONSENT_PURPOSE`, the same grant the cashless answers use).

| F | Input | Source | In v2? |
|---|---|---|---|
| F5 | `subLimits` | fact `sub_limit` is amount only (`policy-facts.js:53`), red-team checked | **no**, deferred |
| F6 | `consumablesCovered` | new question `claim_consumables_covered` (yes / no / unsure; unsure = no) | yes |
| F7 | deductible basis | — | **no**, deferred |
| F8 | `cbReducedPct` | fact `ncb_reduction_percent`; weight from F16 | yes |
| F10 | `coverPlans` | new question `claim_cover_plans` (none / within_12m / within_24m); not health data | yes, flag only |
| F11 | `continuousSince` | fact `continuous_coverage_since`, else `holding_members.insured_since_enc` | yes, flag only |
| F12 | insurer id | `holding_fss_links` → FSS insurer; table from T4 | yes, flag only |
| F13 | `tpa` | fact `tpa_name` present | yes |
| F15 | tax band | — | **no**: owner said 80D, which a claim doesn't change; 80DDB is unsourced (403 pages) |
| F16 | age band, conditions | `holding_members.age_band_enc` (mig 086), declarations. **Family history is not collected in v2** (sensitive, needs `decision_assist` consent, which comes in I2) | yes, without family history |
| F18 | `renewalDate` | fact `renewal_date` | yes, flag only |
| F21 | employee-paid premium | — | **no**, inferred and unsourced |
| F22 | — | computed | yes |

#### 1.4 Patterns nobody states outright
Source labels:
- **[S]** sourced from an opened page.
- **[S-1]** one source only.
- **[I]** inferred by us, needs confirmation from a claims expert.

Patterns:
- **#1** [I], partly backed by our own `declared_prior_claims` key (proposal forms ask about prior claims).
- **#2** [S] (Cafemutual FY26).
- **#3** [S] (Tata AIG, BankBazaar bonus rules); valuing the bonus by family risk is [I].
- **#4** [S-1] (CourtKutchehry; OneAssure 60 months).
- **#5** [S] (Bimabazaar).
- **#6** [S] (freefincal, Outlook / Insurance Samadhan, righttoinformation.wiki).
- **#7** [S] (ThePrint).
- **#8** [S] (ombudsman award blog, Ditto).
- **#9** [I].

1. **A claim is information, not just money.** It writes a condition into the insurer's record, and later proposals and ports ask about it. Part of why cash can win is that it avoids this. **Hard rule: CoverSaath never advises hiding a condition. Disclosure duties stay in every answer.** FOR LEGAL REVIEW.
2. **Big claims get cut more often than small ones.** Settlement by value trails settlement by count by about 11 points across the industry in FY26, and about 20 at some insurers. Payout on paper is more than payout in practice.
3. **Bonus is cover, not cash.** It is worth a lot to a family with a high-risk elder, and close to nothing to a young healthy couple.
4. **A new cover is fragile, an old cover is safe.** Inside the disclosure window a claim invites a declarations audit. Past the window it can be challenged only for fraud.
5. **Most rejections come from process, not cover:** unserved waits about 25%, OPD/daycare confusion about 25%, unanswered queries about 18%, hospitalisation called unnecessary about 16%. So the answer must ship a checklist: pre-authorisation, discharge-summary wording, query deadlines.
6. **The fight has a fixed ladder with timelines:** grievance officer (15 days), then Bima Bharosa, then Ombudsman (claims up to Rs 50 lakh, file within 1 year). Median resolution is about 27 days direct, about 6 months at the ombudsman, about 3 years in court. Name the insurer as respondent, not the TPA.
7. **Cashless has a regulated clock:** 1 hour at admission, 3 hours at discharge (IRDAI master circular, May 2024). The TPA recommends; the insurer decides.
8. **Room choice is a decision in itself.** A room above the cap cuts the whole bill proportionally, not just the room charge.
9. **Every source has a bias.** Agents earn renewal commission, so they lean towards keeping the retail cover clean. Insurer blogs say "claim group first". Headline settlement ratios are by count. The owner's memory is from 2016-18, and rules have changed since (moratorium 8 → 5 years). Our own engine was tuned on S1-S12. Each rule therefore carries a named source and a date, or a PROV mark.

#### 1.5 Decision rule v2 (pinned)
- **Options:** every eligible cover alone, every pair the engine builds today (first cover leaves an unpaid part, `claim-route.js:335`), and **cash always**. That is N+1 or more rows, all priced and all shown.
- **Per option:**
  - `oopInr` = bill − expected payout (F4, F6). **Cut order under v2, pinned:** non-payables (F6, `nonPayablePct` off the bill) → room-cap proportional factor (cap ÷ room rent) → copay → deductible → cap at SI left. Under v1 the order is unchanged (no non-payables step). A balance leg pays min(unpaid, its own payout on the bill), as today.
  - `bonusCostInr` (F8)
  - `moneyInr` = oopInr + bonusCostInr (no tax term in v2)
  - `hassle` (F13)
  - `flags[]` (F10, F11, F12, F18)
  - `future` = bonusCostInr
- **Ranking:** unchanged order (priority axis, then money, then group first, then fewer claims), on the v2 money.
- **Net benefit floor (the consultant's core rule, owner-confirmed: small bill, group limits cut the payout):**
  - **Net benefit of a claim route** = bill − oopInr − bonusCostInr.
  - **The floor** = max(`minBenefitInr` PROV 10,000, `minBenefitPct` PROV 10% of bill).
  - **Per claim:** a route clears the floor only if its net benefit ≥ floor × number of claims in it (a pair needs 2× the floor). Each claim must be worth its own effort. PROV.
  - **When it fires:** bill ≤ `cashComfortInr` AND **no** claim route clears the floor.
  - **What happens:** route = cash, reason `SMALL_NET_BENEFIT` (it replaces `UNDER_CASH_COMFORT`, never both; it is the deciding reason and is exempt from the drop order). The best-ranked claim route is shown as runner-up.
- **Can cash be recommended?** Only when `bill ≤ cashComfortInr`. Comfort unknown: cash is a row in `options[]` only; the best cover route stands and `CASH_COMFORT` goes into `askFirst`, as today (:377-382). Cash above comfort is shown as "possible, strains cash" and never recommended. Cash never joins `rankKey`; it wins only through the floor or through today's comfort rule.
- **"reduced" bonus:** cost = cbInr × `ncb_reduction_percent` (stored in basis points, ÷10,000) × weight. Fact missing: cost 0 as v1 and `cb_rule` goes into `askFirst`.
- **Risk flags are shown, but never re-rank.** A route that carries `CLAIM_ON_RECORD` or `DISCLOSURE_WINDOW_OPEN` shows them next to the money line. Expert review decides later whether they rank.
- **Rollout:** v2 sits behind `valuation: 'v2'` (default `'v1'`). v1 outputs stay byte-identical on S1-S12 (no-pass-drop rule).

**Further pins:**
- **`options[]`:** emitted **only** under v2. The v1 output object is unchanged.
- **Precedence, highest first:** govt-primary override → emergency → F22 net-benefit floor → priority-axis ranking. F22 never applies when the first two decide.
- **Chat flag:** `CHAT_DECISION_V2_ENABLED`, exactly `"true"`. It needs `CHAT_CLAIM_ROUTE_ENABLED` too. Off is byte-identical.
- **`familyRisk`:** worked out over the members on the cover whose bonus is at stake.
  - Computed **per cover**, over that cover's members (2+ bonus covers each get their own band).
  - Engine member gains one field `ageBand`: a string from `capture-registry.js:26` or null.
  - `high`: any member has a declared condition in `HIGH_COST_CATEGORIES` (`claim-route.js:27`), or `ageBand === '61+'`.
  - `medium`: `ageBand === '46-60'`, or any declared condition.
  - `low`: everything else, including all `ageBand` null.
- **New reason codes:** `SMALL_NET_BENEFIT`, `CONSUMABLES_CUT` (no `SUB_LIMIT_CAP`: F5 is out).
  - They are appended to `CLAIM_REASON_CODES` (`claim-route.js:14`) and get a `REASON_SENTENCES` entry (`claim-route-card.js`, in T2's files because `claim-route-card.test.mjs:34` needs one per code). Neither cites terms; `TERM_TOPICS` is unchanged.
  - Frozen `scenarios.mjs` is untouched. `scenarios-v2.mjs` exports `ADDED_REASON_CODES = ['SMALL_NET_BENEFIT','CONSUMABLES_CUT']`. The assert at `claims-expert-route-engine.test.mjs:18` becomes: `CLAIM_REASON_CODES` deep-equals `[...REASON_CODES, ...ADDED_REASON_CODES]`.
  - Tiers: tier 2 `CONSUMABLES_CUT`, tier 3 `SMALL_NET_BENEFIT`.
- **New risk flags** (a separate `flags[]` list, outside the 5-reason cap, never ranked): `CLAIM_ON_RECORD`, `DISCLOSURE_WINDOW_OPEN`, `MORATORIUM_SAFE`, `VALUE_SETTLED_GAP`, `RENEWAL_WITHIN_30D`. Each gets one card sentence. Insurer naming is FOR LEGAL REVIEW.
- **S13 hand trace (red-team checked the 50k case; the 20k case uses the pins above).**
  - Family: dad, `ageBand '61+'`, on all 3 covers. R retail SI 5L, bonus 1L, lost on claim. G1, G2 group SI 3L, copay 20%, room cap 3,000/day with proportional cut, consumables not covered. Room 6,000/day. Comfort 1L. Bill **20,000**, orthopaedic.
  - **v1:** G1 pays 20k × 0.5 × 0.8 = 8k; G2 balance min(12k, 8k) = 8k; oop 4k. R costs 1L bonus. Cash 20k. Route = `cover_then_balance [G1,G2]`.
  - **v2:** G1 pays 20k × 0.95 × 0.5 × 0.8 = 7.6k, below 10k. Pair [G1,G2] = 15.2k, below 2 × 10k. R: 20k − 1L × 1 = −80k. No route clears → **cash + `SMALL_NET_BENEFIT`**, runner-up [G1,G2].
  - **Same family at 50k does not flip** (G1 alone 19k ≥ 10k). So the anecdote fits v2 only for a small bill with heavy group cuts, which matches the owner's answer. The consultant interview (T0c) confirms or kills the per-claim floor.

---

### 2. Progress meter (evidence on main)
| Capability | State | Evidence |
|---|---|---|
| Many covers per household | DONE | mig 048; 1 free slot (`policy-slot-service.js:10`) |
| Cover kind, govt primary | DONE | mig 085, #501 |
| Family file: members, age band, conditions (sealed) | DONE | mig 047, 076, 086; `member_declarations` |
| Claim answers (cashless, comfort, priority) | DONE | #501 T2/T3, #556 |
| Route engine v1 (F1-F4, F9, F14 partial, F17, F19, F20) | DONE | `claim-route.js`, S1-S12 12/12 |
| Claim-route card in chat | FLAG-OFF | `CHAT_CLAIM_ROUTE_ENABLED` is a global switch (`chat-v1-service.js:473`) |
| Owner household on prod | MISSING | #504 open |
| Cash always priced (N+1) | MISSING | `claim-route.js:350-352` |
| F5-F8, F10-F13, F15, F16, F18 | MISSING | — |
| Decision records | MISSING | — |
| Health facts kept from the model | GAP (probe) | `chat-v1-service.js:1334` puts all remaining facts in the 25 slots (:740); `member_age`, `declared_ped`, `home_city` can enter (`policy-facts.js:88,113,122`) |
| India residency, model region, register | MISSING | ap-southeast-2; no region config; register dated 2026-11-07 |
| Guardian consent for minors | PARTIAL | guardian rules in `declaration-repository.js:9-45`; no DPDP s.9 consent record |

- **Factor coverage:** 9 of 22 factors HAVE, 3 PART, 10 NEW.
- **By 10 Dec, realistic:** T0 (spec, rules pack draft, scenarios S13-S20, held-out set) and T9 (leak probe and fix). #504 needs T10 plus a deploy go and a second real policy.

---

### 3. Journey (USE decision)
1. **Add covers.** Each gets a kind and a public plan label.
2. **Family file**, asked only when a decision needs it:
   - members on each cover, age band, conditions
   - cash comfort and priority
   - job horizon
   - **new in v2:** consumables covered per cover, plans for new cover or porting (none / 12 / 24 months). Family history comes in I2 under `decision_assist` consent. No tax data.
3. **Event.** "Mum's knee replacement at Apollo, about 3 lakh." Code turns this into `{member, category, hospital_ref, billInr, emergency}`.
4. **Code prices the N+1 options**: every cover, every first-then-balance pair, and cash.
5. **Card**, in this order:
   - a recommended line;
   - a compact table with one row per option, showing you pay now, bonus lost (as cover), tax relief, effort and risk flags;
   - one reason per line, each with the printed quote and page;
   - the process checklist (pre-authorisation, discharge summary, query deadlines);
   - the escalation ladder.
6. **Decision record** saved.
7. **After the claim:** "claimed Rs X on A" updates SI left and the bonus state.

---

### 4. Architecture
#### 4.1 Data layers
| Layer | What | Store | Protection |
|---|---|---|---|
| L0 Identity | names, contacts, DOB | `household_members` | sealed, RLS |
| L1 Health and family | conditions, declarations, age band, **family history (new)** | `holding_members`, `member_declarations`, memory facts | sealed, `decision_assist` consent, never sent to the model |
| L2 Public terms and rules | product terms; **rules pack** (F6, F11, F15, F16 constants with source and date); **insurer table** (F12) | FSS, `reviewed_product_terms`, code modules | public, unsealed |
| L3 Household cover facts | SI left, bonus, cashless answers, **consumables answer, cover plans (new)** | `household_memory_facts` sealed `user_declaration` rows (claim-inputs pattern) | sealed, erased on revoke |
| L4 Decisions (NEW) | full N+1 option table, chosen route, reasons, engine and rules-pack version | `decision_records` | see 4.2 |
| L5 Ops | provider call hashes and cost | `provider_calls` | no text |

#### 4.2 `decision_records` (pinned)
- **Plain columns:** `id, household_id, holding_ids text[], event_kind, engine_version, rules_pack_version, valuation, idempotency_key, created_at, supersedes`.
- **Constraint:** `UNIQUE(household_id, idempotency_key)`.
- **Sealed columns:** `subject_member_id_enc`, `options_enc` (the full N+1 table), `route_enc`, `reason_codes_enc`, `card_enc`.
- **Fingerprint:** `inputs_hmac` (HMAC-SHA256 with a dedicated key).
- **`idempotency_key` = `inputs_hmac` hex.** Same inputs give the same decision; insert is `ON CONFLICT DO NOTHING`. (A turn id would not dedupe: a retried message gets a new turn.)
- **Append-only:** a BEFORE UPDATE trigger that raises (pattern `002_baseline_triggers.sql:60`). DELETE stays allowed, or erasure breaks. The trigger gets a `proves()` row in `tests/postgres-triggers.test.mjs`. RLS on; `anon` and `authenticated` revoked (`rls-coverage.test.mjs` scans the schema; no list to edit).
- **Erasure:**
  - household: `eraseHousehold` (`erasure-repository.js:141`);
  - member: `eraseMember` (:93) decrypt-scans `subject_member_id_enc`;
  - holding and consent revoke: `memory-erasure.js` and `data-lifecycle.js:115-119`; a row naming several holdings is deleted whole when any one is erased.
  - Closed registries joined: `data-purposes.js`, `data-purpose-registry.js` (tests R2, R2b, R4), `data-lifecycle.js`. Erasure tests plus a raw-column test.

#### 4.3 Model boundary
- **Decision path:** code only. A model, if used at all, gets reason codes and cover labels and returns phrasing.
- **General chat:** pseudonymised. The text the user typed still goes out, with names, ids and contacts tokenised, and the register says so.
- **Pinned model-deny list of fact keys:** `member_age`, `declared_ped`, `declared_prior_claims`, `home_city`, `seller_name`, plus the new keys `claim_consumables_covered` and `claim_cover_plans`. The list lives in `src/contracts/model-deny-keys.js` (created by T9).
- **Fact cap:** stays 25. Deny keys are removed before `slice(0, 25)` at :740, so later facts move up. The filter sits on the model path only; `relevant` also feeds `buildDeterministicAnswer` (:1399, :1539), which keeps its input. A per-cover share is deferred until measured (it reshuffles slots for every 2+ holding household and has no fact-to-cover map).
- **Known residual:** `plan.checks`, passages and chat history reach the model outside this filter. They carry user-typed text, pseudonymised; the register says so. The `claim_*` keys are already kept out of fact lists (`policy-facts.js:161-162`); they stay on the deny list as plain strings for defence in depth.

#### 4.4 Scalability
- The engine is pure. Pairs grow as N²: at N=20 that is 380 pairs plus 21 rows, which is trivial for the CPU.
- The real hot spot is compose and digest reads (cap 5). Measure p95 at N = 2, 5 and 10 before changing caps.

### 5. Security and privacy (DPDP)
1. **Consent:** a new `decision_assist` purpose. Each adult consents for their own L1 data; a guardian consents for under-18s. Family history (I2) is optional and asked only when it changes the answer. **The `decision_assist` purpose ships in I2, before any family-history write.** v2 writes only non-health answers under the existing setup grant.
2. **Erasure that reaches backups:** one data key per household (crypto-shredding), so deleting the key makes the 35-day dumps unreadable. Design in I2.
3. **Minimisation:** age band instead of DOB; tax as a band, never income; family history as categories, never free text.
4. **Audit:** decision records and provider-call hashes.
5. **Processor register refresh:** AWS, Bedrock, Sarvam, Razorpay, Vercel, Sentry.
6. **Legal review:** all wording, F10 framing and F15.

### 6. Residency (Mumbai)
- **Region (owner checks first):** whether Mumbai needs a project, contact-address or support change is unknown. Check AWS Settings > View all projects > Overview > Additional Info > Region.
- **Move:** new hosts in Mumbai → read-only window → `pg_dump`/restore (ciphertext; keys moved separately) → smoke and erasure tests → DNS cutover → Sydney read-only for 7 days → owner confirms deletion of each Sydney host, bucket and backup. No cross-region replication.
- **Bedrock checks first:**
  1. `aws freetier get-account-plan-state` and the plan's service list.
  2. Is the model served in-Region in ap-south-1 (not only through a cross-Region profile)?
  3. New adapter in `src/integrations/`, then a paid re-measure on the owner's go.
  - Fallback: Vertex asia-south1.
- **OCR:** Sarvam's region, else Textract ap-south-1.

### 7. Sources
- **Engineering:** Stripe (idempotency, token vault: product guide), Hyperswitch locker, brandur.org idempotency keys, Modern Treasury immutability, the AWS Builder "deterministic decision boundary", Sahamati consent artefacts, Tines and ZITADEL region moves (Tines' Lambda@Edge is not allowed for us).
- **Domain:**
  - Cafemutual FY26 settlement by count vs value
  - Insurance Business Asia on IRDAI repudiation data
  - Outlook Money / Insurance Samadhan register
  - Bimabazaar FY24 rejection reasons
  - freefincal (corporate vs personal, super top-up, ombudsman wins)
  - Zerodha/Ditto (employer cover limits, multiple policies)
  - HDFC ERGO and Bajaj (claim order, 2013 contribution change)
  - Tata AIG and BankBazaar (bonus rules)
  - ThePrint (2024 master circular timelines)
  - righttoinformation.wiki (TPA rules)
  - CourtKutchehry (moratorium)
- **Limits:**
  - No Reddit, X or LinkedIn thread was reachable.
  - Several sources are insurer blogs, which carry the bias in 1.4 #9.
  - The 80D/80DDB pages returned 403 (search summary only).
  - The moratorium sources disagree (36 vs 60 months).
  - Every F6/F11/F15/F16 constant is PROV until a claims expert and a CA sign off.

---

### 8. Pinned execution plan (agents execute; no open choices)
**Rules for every task:**
- A fresh branch off `origin/main` after `git fetch`.
- One worktree per builder, with a `cp -cR` copy of `node_modules`.
- At most 4 agents at once.
- Graded tests: changed files plus importers.
- No paid model calls, no deploys, no prod writes without the owner's go.
- Each task's full XML contract is written at dispatch from this table and the T0 spec.

| Task | Agent | Write files | Pinned content | PASS |
|---|---|---|---|---|
| **T0a** spec | main thread | `docs/build/decision-engine-v2/spec.md` = §1.3-1.5 + §4.2-4.3 verbatim; `docs/PLAN.md` (RM7 row + I0-I3, new RM8) | — | docs PR: `git diff --check`, pr-quality |
| **T0b** research check | Sonnet general | `docs/build/decision-engine-v2/sources.md` | re-open every [S] URL in §7; fix the Q3/Q12 URL pairings; mark any it can't open | every [S] claim has an opened URL or is relabelled [I] |
| **T0c** consultant interview | owner, offline | owner answers in `docs/build/decision-engine-v2/consultant-notes.md` | 8 questions: real reason for cash in S13; claim-first rule group vs retail; how bonus is valued; claim-on-record worry; moratorium practice; non-payables %; net-benefit floor he uses; what he checks on a TPA | gates PROV → reviewed for F6, F8, F11, F22 |
| **T0d** scenarios | crew-evals (spec file only) | `tests/fixtures/claims-expert/scenarios-v2.mjs`; `docs/build/evals/DE2-*.md` | file owns `ADDED_REASON_CODES`; frozen `scenarios.mjs` untouched. **S13:** inputs and expected exactly as the §1.5 hand trace (bill 20k, `orthopaedic`; v1 `cover_then_balance [G1,G2]`; v2 cash + `SMALL_NET_BENEFIT`). **S13-50k:** same family, bill 50k; v2 does not flip (expected derived from spec). **S13b:** bill 4L; expected derived from spec, not pre-pinned. **S14-S19:** one each for F6, F8 (reduced bonus + `familyRisk`), F10, F11, F12, F18 | committed before T2 |
| **T0e** held-out | Opus, blind | `tests/fixtures/claims-expert/held-out-v2.mjs` | 10 families, 3+ insurers. Expected routes derived independently from the spec; never used to tune | a second blind derivation matches 10/10 |
| **T9** model-deny list | crew-builder → crew-reviewer (Opus) | new `src/contracts/model-deny-keys.js`; `chat-v1-service.js` (filter on the model path only, before `slice(0, 25)` at :740; `buildDeterministicAnswer` input unchanged); tests | plain string list: `member_age`, `declared_ped`, `declared_prior_claims`, `home_city`, `seller_name`, `claim_consumables_covered`, `claim_cover_plans`; no per-cover share | loop test over every key; offline payload diff base vs branch on synthetic households: deny keys gone, remaining slots = base order minus deny keys, refilled from the next-ranked facts; deterministic answers byte-identical; no paid run |
| **T10** per-household flag | crew-builder, **after T9 merges** (same file) | `chat-v1-service.js:473`; tests | `claimRouteOn(householdId)`. Value exactly `true` = all; else split on `,`, trim, drop empty entries, match household id. Same parser for `CHAT_DECISION_V2_ENABLED`; the claim-route list does not turn v2 on | off and `true` byte-identical to today; list rows: listed on, unlisted off, `" , "` = off |
| **T1** rules pack | crew-builder | `src/features/insurance-rules/decision-rules-pack.js` + test | `{version:'rp-2026-12-v1', nonPayablePct:{value:5,prov:true}, moratoriumMonths:{value:60,prov:true}, bonusUseWeight:{high:1,medium:0.5,low:0.25,prov:true}, minBenefitInr:{value:10000,prov:true}, minBenefitPct:{value:10,prov:true}, largeClaimInr:100000, valueGapPts:15}`; source URL per entry from T0b | every entry has `source` or `prov:true` |
| **T4** insurer table | crew-grunt collects → Sonnet checks | `src/features/insurance-rules/insurer-settlement-fy26.js` + test | `{insurerKey, countPct, valuePct, source, asOf}`, public FY26 data only | every row has source and asOf |
| **T3** inputs | crew-builder, **after T9** | `claim-route-inputs.js`, `claim-inputs.js` (`chatAnswersOf`, `buildScenario`, `FACT_TERM_TOPICS`), `claim-inputs-service.js`, `claim-route-port.js`, `contracts/policy-facts.js` (2 new keys, class `household_declaration`, plus `CLAIM_INPUT_FACT_KEYS` :163), `question-planner/claim-catalogue-v1.js`, `fact-answer-phrases.js`, `data-purpose-registry.js` (:217) + its tests, tests | §1.3b exactly. `claim_consumables_covered` is per cover (catalogue `memberScope` holding). F11 member = the event's subject member. Engine member field `ageBand`. `age_band_enc` gains purpose `claim_routing` (notice line FOR LEGAL REVIEW). Insurer for F12 via `holding_fss_links`; STOP-ON if no existing repository function reads it | erasure tests for the 2 new keys; both keys on the deny list; registry tests R2, R2b, R4 green |
| **T2** engine v2 | crew-builder → crew-reviewer | `claim-route.js`; `claim-route-card.js` (`REASON_SENTENCES` for the 2 new codes only); `tests/claims-expert-route-engine.test.mjs` (:18 assert per §1.5); tests | §1.5 + pins exactly (cut order, per-claim floor, cash outside `rankKey`, reduced bonus, `familyRisk` per cover); reads T1 and T4 | S1-S12 byte-identical under v1; S13-S19 under v2; held-out score reported, not tuned |
| **T5** N+1 card + record write | crew-builder | `claim-route-card.js`; `chat-v1-service.js` (after the turn is stored, :1998, the route turn writes one `decision_records` row, key = `inputs_hmac`; a failed write logs and never blocks or changes the answer); `logger.js` (:40, add `decision_record_failed`); tests | closed templates: option table, `flags[]` sentences, checklist, escalation ladder; all FOR LEGAL REVIEW; `CHAT_DECISION_V2_ENABLED` | guard grounds every number; decline order unchanged; off byte-identical |
| **T6** decision_records | crew-builder → crew-reviewer | migration `087_decision_records.sql`, repository, `erasure-repository.js`, `memory-erasure.js`, `data-lifecycle.js`, `data-purposes.js`, `data-purpose-registry.js`, `schema-expectations.js`, `tests/postgres-triggers.test.mjs`, tests | §4.2 exactly (UPDATE trigger only, DELETE allowed; multi-holding row deleted whole) | RLS coverage, raw-column, erasure, idempotency, duplicate; PG run with `REQUIRE_POSTGRES=1` |
| **T11** gap facts | after legal review | — | — | — |
| **T12** residency + `decision_assist` + crypto-shred + register | owner-gated, I2 | — | §5, §6 | — |

**Order:**
1. T0a first (crew-evals has no shell; it needs the spec file on disk).
2. T0b, T0d, T0e in parallel. T0c is the owner's, in parallel.
3. T9, T1 and T4 in parallel.
4. T10 (after T9; same file).
5. T3 (after T9).
6. T2 (after T1, T3, T4).
7. T6.
8. T5 (after T2, T6 and T10; T9, T10 and T5 all edit `chat-v1-service.js`).
9. #504 on the owner's deploy go.
10. I2.

**Dates:**
- 10 Dec: T0a, T0b, T0d, T0e, T9.
- 12 Dec: T1, T4, T10.
- 20 Dec: T3, T2, T6, T5, RM7 close.
- Jan: I2.

**Board:** issues T0-T10 under epic #492, with type, labels, milestone and blocked-by links.

### Verification
- T0 evals are committed before any builder starts. S1-S12 stay byte-identical under v1.
- The held-out score is reported as the headline, next to the fixed-set score.
- The leak is confirmed by an offline synthetic payload diff before T9 is called a fix (no paid run).
- Red-team (Opus, read-only) done 2026-12-08 against origin/main: 3 BLOCK, 6 MAJOR, all folded in (F5 out, real age bands, cut order, per-claim floor, S13 re-traced at 20k, trigger-based append-only, erasure paths, registries, T0a first, T5 after T10, `REASON_SENTENCES` in T2). The T2 reviewer re-traces S13 against the built code.
- Opus review on T6 and T9 (privacy and migration).
- Owner reading check of S13 (the anecdote) and the factor table. Claims-expert and CA review of every PROV value before the flag goes on for anyone except the owner.
