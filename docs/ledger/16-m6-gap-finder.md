# M6 — Gap finder + premium justification (code-only advisory)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

1. **Gaps:** where the family is exposed.
2. **Premium justification:** whether each rupee of premium buys cover this family is likely to use.

## Specifics

- **Gap types:**
  - SI below the city-tier cost of the member's likely big event (D1);
  - a wait still running for a declared condition (D2);
  - a room cap below the local room rate (D3);
  - the group cover is the only cover for a 46+ member (D4);
  - a top-up deductible not reached by the base (M2);
  - no cover for a member;
  - an insurer value-gap flag (D5).
- **Premium lens:**
  - premium per member per lakh of effective SI (after cuts);
  - overlap waste (the same member on 2 covers with the same weakness);
  - the 80D benefit to the payer (shown, never optimised).

## Requirements

1. A gap is written as a *needed property* with a rupee exposure and a source, never as a product (A1.2).
2. Exposure = likely event cost − expected payout across all covers (Part E payout maths).
3. A "talk to a licensed adviser" exit shows text only until the partner exists.

## Build list

pure `gapReport(familyCard, coverCards, rulesPack)` → `{gaps[], premiumLines[]}`; UI.

## How it functions

See Requirements and Build list.

## How it performs

p95 ≤ 300 ms; no model call.

## Pass

- golden set of 12 families, gaps match the hand derivation;
- zero product or insurer recommendation strings (regex audit on output);
- each exposure figure reconciles to the payout maths.

## Fail

naming a product; showing an exposure without its formula inputs; an unsourced PROV constant shown as fact.

## Ideal output

"Father (61+): knee replacement in a Tier-1 city costs about ₹3.5-4.5L [PROV, source]. Your covers pay about ₹2.1L after the room cap and copay. Exposure ≈ ₹1.9L. Needs: no room cap OR SI ≥ ₹6L on a cover past its waits."

## Consultant rationale

a consultant justifies a premium by showing the event it pays for. Pricing premiums per lakh of *effective* SI exposes covers that look cheap but pay little. Naming products is regulated (IRDAI licence), so properties are the legal edge of advice.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m6)
