# M4 — Memory dump

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## Feature

the user types everything on their mind; the product sorts it into what needs action now and what is context.

## Specifics

the buckets are pinned, in this order:
1. `urgent_decision` (claim soon, renewal lapse risk, planned procedure);
2. `forgotten_declaration` (a condition not declared, said in passing);
3. `hidden_admission` (the user says they hid something);
4. `agent_said` (a claim made by an agent or bank, to verify against the wording);
5. `question`;
6. `worry`;
7. `understanding` (what the user believes the cover does);
8. `context`.

## Requirements

1. One model call per dump, behind the privacy gate and a new consent purpose `memory_dump`. Names and ids are tokenised before the call.
2. The output is a list of `{bucket, text_paraphrase, member_ref, holding_ref, confidence}` and is always `extracted_unverified`.
3. The user sees cards and picks keep / edit / drop with one key or click each.
4. `hidden_admission` and `forgotten_declaration` items:
   - stored sealed, **user-only** (never shown to other household adults);
   - never sent to a model again;
   - erasable at any time, one tap.
   - The product shows the factual disclosure position (moratorium state from M3/Part E F11, and that non-disclosure can void claims) with no advice to hide or to stay silent. FOR LEGAL REVIEW.
5. `agent_said` items create a check task: code looks the claim up against the wording facts (FSS) and shows matches / contradicts / not found, with the quote.
6. Urgent items surface on Home within the same session.
7. The raw dump text is sealed and deleted as soon as the cards are confirmed, or after 24 h, whichever comes first.

## Build list

- text box (free text is allowed here);
- `memory-dump-service` (classify → cards);
- sealed `memory_dump_items` table (RLS, erasure, raw-column test);
- `agent_said` verifier (code);
- consent purpose registry entries.
- Voice input later reuses `voice-gnani.ts`.

## How it functions

See Requirements and Build list.

## How it performs

- one call, p95 ≤ 8 s;
- cost ≤ ₹0.50 per dump of ≤ 1,500 words;
- dumps above 1,500 words are split in code at sentence boundaries, at most 3 calls.

## Pass

- a 40-dump synthetic set (Hinglish, typos, stories, mixed buckets) reaches bucket accuracy ≥ 85% and `urgent_decision` recall ≥ 95%;
- a held-out set of 15 is reported;
- zero hidden-admission text in any later provider payload (diff test);
- erasure removes the items and the raw text.

## Fail

- any card auto-confirmed;
- any hidden item visible to another adult;
- any wording that advises hiding;
- the raw dump surviving past 24 h.

## Ideal output

from "agent said knee is covered from day 1, mom's sugar wasn't declared I think, renewal is March, scared we'll be rejected", the product returns:
- ① **urgent:** renewal in March, keep it alive;
- ② **forgotten declaration** (sealed): mother's diabetes may not be declared;
- ③ **agent said:** knee covered from day 1, which **contradicts** the wording (specific wait 24 months, p.14);
- ④ **worry:** rejection fear, with a link to the claim checklist.

## Consultant rationale

a consultant's first meeting is a listening session. What families fear and what agents told them predicts the mistakes: undeclared PEDs are a leading cause of repudiation, and agent mis-selling claims are common in the ombudsman records. Capturing them early lets M2, M3 and M5 correct them before the claim.

## Data it needs

Open for review week R (1-17 Jan 2027).

## Privacy class

Open for review week R (1-17 Jan 2027).

## Advisor questions

Open for review week R (1-17 Jan 2027).

## Cards

Board: see docs/ledger/91-board-spec.md (module:m4)
