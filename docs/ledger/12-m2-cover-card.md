# M2 — Cover report card (one per holding, plus a household roll-up)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

a one-screen "what this cover really does for my family".

## Specifics

grades on D1-D7 (B2) for each holding, plus a roll-up across holdings:
- overlap (the same member on 2+ covers);
- stacking order;
- top-ups and their deductible versus the base SI;
- renewal calendar.

## Requirements

1. Each dimension shows a band (Strong / OK / Weak / Unknown), the one fact that drove it, and its source.
2. Unknown is never scored as Strong.
3. Top-up rows show whether the base SI actually reaches the top-up deductible. If it does not, that is a gap.

## Build list

- pure `coverReportCard(holding, facts, rulesPack)` → `{dimensions[], gaps[], overlaps[], calendar[]}`;
- BFF route;
- report card UI (M0 primitives).

## How it functions

See Requirements and Build list.

## How it performs

compute p95 ≤ 300 ms for N ≤ 10 holdings (pure code); no model call.

## Pass

- a golden set of 12 synthetic holdings with hand-derived bands matches 100%;
- a held-out set of 6 is reported, not tuned;
- every band has a source.

## Fail

- any band without a source;
- a product named;
- an Unknown rendered as a grade.

## Ideal output

- "**Payout mechanics: Weak**: room cap ₹5,000/day; at a ₹9,000 room every bill is cut by about 44% (p.7)."
- "**Continuity: Strong**: lifelong renewal, 6 years continuous (past the 5-year moratorium)."

## Consultant rationale

this is the consultant's clause scan (Part E §1.1, step 4) applied to every cover, not only at claim time. Most families learn the room cap at discharge.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m2)
