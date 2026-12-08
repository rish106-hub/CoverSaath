# Part D — Data inventory + what auto-fetch can already read

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

Read from `origin/main` after `git fetch` (2026-12-08). Paths are under `src/`.

| Field | Card | Today on main | Gap / card |
|---|---|---|---|
| Members, relation, listed PED, insured-since, age band (DOB → band, then DOB dropped) | Family | DONE, deterministic: `features/policy-members/extract-members.js:275`; stored sealed in `holding_members` (mig 076) | none |
| Per-member premium | Cover | **MISSING**: the premium column counts only as member evidence (`extract-members.js:152,160`) | M1 card: add `premiumInr` per member row |
| Premium total, base and GST; dates; waits; copay; payments; seller; member_age | Cover | DONE, deterministic: `features/policy-facts/deterministic-extractors.js:216` | none |
| UIN, insurer, plan, form number | Cover | Extractor exists (`features/policy-identification/extract-identifiers.js:74`) but **has no caller**. Insurer and plan come from `insurer-detection/detect.js:73` as candidates the owner confirms | M1 card: wire `extractIdentifiers` into pre-fill as `extracted_unverified`; the confirmed UIN then drives FSS |
| Riders, add-ons, top-ups by UIN | Cover | **MISSING**: no extractor; `addOn` flag only at chat time (`chat-v1-service.js:246`) | M1 card: rider/top-up extractor (UIN pattern + "rider"/"add-on" sections) + a `holding_addons` sealed table + a link to its own FSS pack |
| Waits, room rent, copay, day care, AYUSH, pre/post days from public wording | Cover | DONE via FSS: `holding_fss_links` (mig 068) + `fss-fact-map.js:52` (11 names) | M2 card: widen `FSS_FACT_MAP` for sub-limits, consumables, restoration |
| Insurer and UIN as fact keys | Cover | **MISSING**: no `POLICY_FACT_KEYS` entry | M1 card: keys `insurer_id`, `product_uin` (PV) |
| Declarations (PED, prior claims, other cover, employer cover, city) | Family | DONE as HD keys (`policy-facts.js:113-125`) + `member_declarations` (mig 051) | none |
| Free notes | Family | `person_records` `member_note` (200 characters), `health_context` | M4 reuses none: its own sealed table (user-only visibility does not exist today) |
| Ask-only-missing | both | DONE: `question-planner/index.js:26` asks only unknown or conflicting slots, skips answered ones, holds "not sure" back for 30 days, max 2 before the card | M1 onboarding reuses `planNextQuestions` with a separate cap (the onboarding flow is not chat) |

**Consent registry:** `data-purpose-registry.js:14` `CONSENT_PURPOSES`. M4 adds `memory_dump`; I2 adds `decision_assist`. Each one also joins `data-purposes.js` `PURPOSES` (notice FOR LEGAL REVIEW) and an `ERASE` path.

Rest of inventory (needed, regardless of source):
- **Family card:**
  - member token, relation, age band, gender (only if the policy prints it);
  - declared conditions with since-date;
  - smoker flag;
  - prior claims;
  - family history (I2);
  - planned events;
  - who pays the premium;
  - city tier;
  - cash comfort;
  - job horizon.
- **Cover card:**
  - insurer, product, UIN, variant, kind;
  - SI, bonus accrued, restore;
  - members covered;
  - per-member and total premium;
  - start, renewal and continuous-since dates;
  - waits per member (initial, PED, specific) and served status;
  - room cap, copay, deductible and basis, sub-limits, consumables;
  - riders and top-ups by UIN;
  - TPA;
  - network near home;
  - portability window;
  - 80D use.
- **Derived:**
  - overlap map;
  - effective SI after cuts;
  - premium per lakh effective SI;
  - gap list;
  - renewal calendar.
