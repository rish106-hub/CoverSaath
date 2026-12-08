# M7 — Insurer rating (later, P3)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

a transparent per-insurer score from public data.

## Specifics

- settlement % by count and by value (3 years);
- complaints per 10k claims (IRDAI, Bima Bharosa);
- ombudsman awards against the insurer;
- years in business;
- share of claims handled by a TPA versus in-house;
- cashless TAT compliance where published;
- later, an opt-in in-app NPS after a claim (verified via a decision record + "claimed" event).

## Requirements

1. Every component is shown with its source and year. The weights are published and are PROV until advisor review.
2. There is no single opaque number without its breakdown.
3. In-app NPS is never shown below n = 30 per insurer.

## Build list

Open for review week R (1-17 Jan 2027).

## How it functions

See Requirements and Build list.

## How it performs

Open for review week R (1-17 Jan 2027).

## Pass

every score is reproducible from the published table plus the weights; zero rows without source and year.

## Fail

any component scraped from a non-public source; NPS shown below n = 30.

## Ideal output

Open for review week R (1-17 Jan 2027).

## Consultant rationale

settlement by count hides the cuts on big claims (Part E §1.4 #2). Complaints and ombudsman data show what happens in a fight. Consultants carry this as memory; we make it explicit and dated.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Legal: comparative naming of insurers is FOR LEGAL REVIEW before launch.

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m7)
