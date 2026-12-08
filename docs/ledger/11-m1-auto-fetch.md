# M1 — Auto-fetch + pre-filled onboarding

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

upload the policy and see the family and the cover already filled in; confirm, and add only what is missing.

## Specifics

- from the schedule plus the UIN: insurer, product, UIN, plan variant, kind, SI, bonus, policy dates, renewal date, members (name token, age/DOB → age band, gender if printed), per-member premium, total premium, declared PEDs, nominee (sealed), riders and top-ups by UIN;
- from FSS by UIN: waits, caps, copay, sub-limits, exclusions, network.

## Requirements

1. Every pre-filled value shows its source (page plus a quote of at most 160 characters, as in `read-facts`) and a state: `extracted_unverified` until the user confirms.
2. The user confirms by section: one keypress or click confirms a whole section.
3. Asked only when missing:
   - relationship to the account holder;
   - who pays the premium (for 80D);
   - city;
   - cash comfort;
   - job horizon (group).
4. Top-ups and riders are linked by exact UIN to the base cover. An unknown UIN is shown as "we could not read this add-on", never guessed.

## Build list

- reuse what already exists (Part D): the member extractor, the deterministic facts, the FSS link and `planNextQuestions`;
- build what is new:
  - per-member premium;
  - wiring for `extractIdentifiers`;
  - a rider and top-up extractor plus a `holding_addons` table;
  - fact keys `insurer_id` and `product_uin`;
- a pre-fill API that returns `{field, value, source, state}`;
- a confirm-by-section UI;
- a "missing only" question planner (reuses `question-planner/claim-catalogue-v1.js`).

## How it functions

See Requirements and Build list.

## How it performs

- extraction runs async; p95 ≤ 60 s per policy;
- the pre-filled screen renders in ≤ 1 s once it is ready;
- questions asked after the upload: median ≤ 4.

## Pass

- On a synthetic golden set (10 schedules, 4+ insurers), field accuracy ≥ 95% on insurer/UIN/SI/dates/members and ≥ 90% on per-member premium and PEDs.
- Zero fields shown as confirmed without user action.
- Zero invented riders.

## Fail

- any field shown without its source;
- any guessed UIN;
- asking for a value that was extracted with confidence;
- DOB stored raw (it must become an age band).

## Ideal output

a card "HDFC ERGO Optima Secure, UIN …, SI ₹10L + bonus ₹2L, renews 14 Mar 2027, 4 members: Self 30-45, Spouse 30-45, Mother 61+, Father 61+ (PED: diabetes declared p.2). 2 things we need: Mother's relation ✓ picked, who pays premium?"

## Consultant rationale

an advisor's first 10 minutes is reading the schedule. Copying it back to the user proves comprehension and builds trust. Asking for what is printed signals "this tool didn't read my policy".

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

members, PEDs and the nominee are sealed (L0/L1). The model is used only inside the existing extraction privacy gate under the `document_processing` purpose.

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m1)
