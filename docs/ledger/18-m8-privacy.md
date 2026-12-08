# M8 — Privacy, consent, residency (cross-cutting)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

Open for review week R (1-17 Jan 2027).

## Specifics

Part E §4-§6, plus:
- new consent purposes `memory_dump` (M4) and `decision_assist` (I2);
- per-adult row visibility (M3);
- the user-only sealed store (M4);
- the deny list (T9) extended with M4 bucket keys.

Out of scope (B2B): employer dashboards, aggregated health data, group cover suggestions. They are listed so review weeks do not pull them in.

## Requirements

Open for review week R (1-17 Jan 2027).

## Build list

Open for review week R (1-17 Jan 2027).

## How it functions

See Requirements and Build list.

## How it performs

Open for review week R (1-17 Jan 2027).

## Pass

- offline payload diff per release, with zero denied keys and zero sealed-store text;
- erasure tests per store;
- RLS coverage;
- a DPDP register entry per purpose.

## Fail

Open for review week R (1-17 Jan 2027).

## Ideal output

Open for review week R (1-17 Jan 2027).

## Consultant rationale

Open for review week R (1-17 Jan 2027).

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m8)
