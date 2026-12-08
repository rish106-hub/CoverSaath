# M3 — Family health report card

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

each member's health picture, mapped against the covers that protect them.

## Specifics

- age band;
- declared conditions with since-date;
- waits per condition per cover (served or remaining);
- likely-cost horizon (familyRisk band, Part E §1.5);
- family history (I2 consent only);
- lifestyle flags the policy asks for (smoker);
- prior claims;
- upcoming planned events (planned surgery, pregnancy plan) that the user chooses to add.

## Requirements

1. A member × cover matrix: each cell is ✓ pays now / ⏳ wait ends <date> / ✗ excluded / ? unknown, for each declared condition plus the top 5 age-band conditions.
2. Health data is never sent to a model. All logic runs in code.
3. Each adult sees their own row in full; the account holder sees other adults' rows only with those adults' consent (DPDP); guardians see minors' rows.

## Build list

pure `familyHealthCard(members, holdings, rulesPack)`; the consent check per row; the matrix UI.

## How it functions

See Requirements and Build list.

## How it performs

p95 ≤ 300 ms; no model call.

## Pass

- S-set matrices match hand derivation 100%;
- a consent-off adult row renders "hidden: needs <name>'s OK";
- erasure of a member removes their row and all derived cells.

## Fail

any condition text in a provider-call payload (offline payload diff); any cell ✓ with an unserved wait.

## Ideal output

"Mother (61+): diabetes ✓ on Optima (PED wait served Mar 2026), ⏳ on group cover (no PED wait, but cover ends with job), knee replacement ⏳ specific wait ends Jun 2027 on Optima."

## Consultant rationale

steps 1-3 of the consultant (health now, before, later) made visible. Cover is bought for the health you *will* have; mapping waits to likely events shows the real exposure window.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m3)
