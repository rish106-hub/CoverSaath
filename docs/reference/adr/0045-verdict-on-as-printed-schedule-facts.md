# ADR 0045: Chat verdicts from code, and "Yes / No, as printed on your schedule"

- Status: Proposed (2026-12-02). Owner decisions D1 and D4 taken (`docs/exec-plans/active/chat-verdict-2026-12-02.md` section 6). Not yet reviewed. Needs an independent read-only security review of the guard change (C9) before the S1 build merges. FOR LEGAL REVIEW: every user-facing string named here (the three verdict leads, the source sentences, the fixed claim line).
- Supersedes, for the cases named in D3 and D4 only: ADR 0036 D6 ("never a verdict") and its last sentence ("The card `verdict` stays `unknown`"). Everything else in ADR 0036 stands.
- Design and task split: `docs/exec-plans/active/chat-verdict-S1-design.md`.

## Context

Two live production runs on 2026-12-01 (22 questions, English and Hinglish, the owner's own uploaded policy) showed that chat answers stored facts well and fast but never gives a verdict. Run 1 had 5 of 10 answers usable, run 2 had 4 of 12, and not one answer led with yes or no (plan section 2, cause F1). The owner's example: "Rs 9,000 a day room for 2 days, is it fully paid?" returns "room rent at actuals". The owner wants "Yes. Your room rent is covered at actuals, so there is no per-day cap on the room. Your policy schedule, page 6."

What the code does today:

- The answer card already has a verdict with a closed set: `covered | not_covered | partly_covered | depends | unknown` (`src/contracts/answer-card.js:5`). Code sets it only from a rule result (`src/backend/services/chat-answer-card.js:140-150`). Chat passes rule results only from the member path (`src/backend/services/chat-v1-service.js:1328`), so every other card says `unknown`. An offline replay of the 44-row S0 corpus (`scripts/eval-chat-paths.mjs`, stub model, 2026-12-02) gives `unknown` on all 44 cards.
- Guard check C9 (`src/features/chat-answer-guard/index.js:182-203`) turns any `covered`, `not_covered` or `partly_covered` card into `depends` unless every input of the backing rule result is `user_confirmed` or `reviewed_reference`. A fact read from the household's own uploaded schedule is `extracted_unverified` until the owner confirms it, so the owner's example could only ever be `depends`.
- ADR 0036 D6 keeps every `extracted_unverified` fact, of any tier, out of rules and verdicts (`src/features/insurance-rules/procedure-planning.js:13-16`).
- The model's `chat_answer` schema has no verdict field, and the project invariant says model output is only `extracted_unverified`, `conflicting` or `unknown` (AGENTS.md, project invariants).

Owner decisions:

- **D1**: the verdict is about what the policy says, never about the claim outcome. Every case answer ends with "The final claim decision is your insurer's." (draft wording, FOR LEGAL REVIEW).
- **D4**: a fact read from the household's own uploaded schedule and not yet confirmed may back a verdict "Yes, as printed on your schedule (page N)". This needs this ADR and a security re-review of C9.

## Decision

D1. **Code derives the verdict. The model never does.** For a chat answer, the card verdict comes from a rule result that deterministic code builds from cited evidence (a new pure module, `src/features/insurance-rules/fact-verdict.js`). The verdict uses the existing enum unchanged. The words shown to the person map from it as follows (FOR LEGAL REVIEW):

| Card verdict | Lead shown first in the answer |
|---|---|
| `covered` | `Yes.` |
| `not_covered` | `No.` |
| `depends`, `partly_covered` | `Depends - check with your insurer.` |
| `unknown` | no lead (today's not-found or value answer) |

The lead is added by the card builder from the final card verdict, so the lead and the verdict cannot disagree. If the guard downgrades the verdict, it rewrites the lead in the same step. The model schema, prompt (`chat_answer@grounded-v7`) and output statuses do not change. A model answer gets a lead only from code: it is always `depends` (D3), and any leading "yes" or "no" word in the model text is removed before the code lead is added.

D2. **Where a verdict applies.** Only to a question shaped as a coverage yes/no question (English opener or Hinglish marker, a cover or pay word, no value word such as "what", "kitna" or "kab", no limitation word such as co-pay, waiting or limit, no "excluded" inversion). The closed rule lives in `src/features/insurance-rules/verdict-question.js`. Value questions ("What is my sum insured?") keep their value-first answer and get no lead. When the shape is unclear there is no lead: no lead is better than a wrong lead.

D3. **What may back each verdict.**

| Evidence | May back |
|---|---|
| A fact the owner confirmed (`user_confirmed`) or an insurer fact reviewed by FSS (`reviewed_reference`) | `Yes` / `No` (no change from today) |
| **A fact read from the household's own uploaded schedule** (`own_pdf`, `extracted_unverified`) that meets every D4 condition | `Yes` / `No`, labelled as printed on the schedule with its page (new) |
| An unchecked insurer fact (`ida_wording`, `extracted_unverified`) | at most `Depends` |
| Insurer wording lines, own wording passages and any model-written answer | at most `Depends` |
| Conflicting facts, an open conflict on the key, the same key with different values on two holdings, or a condition that changes the answer (a waiting period not yet served, a co-payment or deductible on a "fully paid" question, a cap below the amount asked, a category fact asked about a named treatment) | `Depends - check with your insurer.`, with the condition named in the reason |
| Nothing found | no verdict (`unknown`), today's not-found text |

Why insurer wording stops at `Depends`, with no exception: an unchecked insurer fact is a model's reading of public product text (ADR 0036), and the extraction gate still allows up to 2% wrong values. Insurer lines are general product text: a list item loses its lead-in, and an optional cover on the person's schedule can buy back an exclusion. None of this is the person's own contract, and the person cannot check it against a page they hold. The existing code-owned "No" for an IRDAI-coded exclusion on an insurer line (B6, `src/features/insurance-rules/yes-no-polarity.js:16-17`) becomes a `Depends` reason ("The insurer's wording lists this as an exclusion (page N)"). Whether to keep it as a card `No` is open question 2 in the design doc; the C9 change it would need is written there. Once FSS reviews an insurer fact (`reviewed_reference`), it backs `Yes` / `No` with no change to this ADR.

D4. **"As printed on your schedule".** An `own_pdf` `extracted_unverified` fact may back `covered` or `not_covered` only when all of these hold:

1. It comes from the household's own document through the existing owner-only path (`gatherContext` with `mayReadFacts`, `chat-v1-service.js:430-447`).
2. It has a page (integer, 1 or more) and a verbatim quote (`holdingRepository.ownFactSources`), and the quote holds the value. For numbers this is the existing `quoteHoldsValue` check (moved from `chat-v1-service.js:390-405` to a shared module, unchanged). For a text fact, the quote must contain the matched phrase (for example "actuals"). For a yes/no fact, the quote must contain the topic word.
3. It has no open conflict, and no other holding in scope holds a different value for the same key. `checkWithInsurer` is true for every unreviewed product_term (collate.js:193), so as-printed own readings are exempt; insurer-tier facts still need it false.
4. The fact type is in the closed derivation table of the design doc. Every other type gives at most `Depends`.
5. The card cites it as a source with tier `own_pdf`, status `extracted_unverified`, that page, and the existing chip "Read from your policy schedule, not yet confirmed by you" (`src/features/insurance-rules/fact-source-label.js:38`).
6. The answer ends with the code-written source sentence "As printed on your policy schedule, page N." The card keeps the one-tap "Is this right?" action for that fact, so the owner can confirm the reading and turn it into `user_confirmed`.

D5. **Guard C9 change** (`src/features/chat-answer-guard/index.js:182-203`). Today an input passes C9 only when its status is `user_confirmed` or `reviewed_reference`. After this ADR, an input also passes when **all** of these hold:

- the rule result id starts with `fact_verdict:` (only `fact-verdict.js` builds those);
- the input says `basis: 'as_printed'`, `tier: 'own_pdf'`, `status: 'extracted_unverified'`, and has a non-empty `factId` and an integer `page` of 1 or more;
- the card verdict is `covered` or `not_covered` (never `partly_covered`);
- the card carries a source whose `factIds` include that `factId`, with tier `own_pdf`, status `extracted_unverified`, the same page, a non-empty quote (already checked exact by C2) and the label "Read from your policy schedule, not yet confirmed by you".

When such an input passes, the verdict stays, and the guard adds the "Is this right?" action for the fact, as the downgrade path does today.

C9 still downgrades to `depends`:

- any `ida_wording` input, whatever its basis;
- any `conflicting` or `unknown` input;
- an `own_pdf` input with no basis, no page, no matching card source, a different page, or a different label;
- a rule result with missing or empty `inputs`;
- an as-printed input on a `partly_covered` verdict;
- a rule result whose id is not `fact_verdict:`, for example the member-path PED rule (`ped-waiting.js`), so the member path behaves exactly as today.

On a downgrade, the guard also replaces the lead at the start of `card.answer`. C9 stays a downgrade and never a drop. No new guard check id is added, so `GUARD_CHECK_IDS` and the pinned `RETRYABLE_GUARD_CHECKS` copy do not change.

D6. **Claim-shaped questions.** When a verdict question also names a claim, payment or reimbursement (closed regex in `verdict-question.js`), code adds the fixed line "The final claim decision is your insurer's." (FOR LEGAL REVIEW). It goes at the end of the answer text and in a new optional card field `claimNote`, whose only valid value is that constant. The field means the 280-character explanation cut (`chat-answer-card.js:63`) can never drop the line from the card. S2, which will answer claim-shaped questions instead of declining them, reuses this field unchanged.

D7. **Switch.** All of this runs only when `CHAT_VERDICT_ENABLED` is exactly `"true"` (default off). With the switch off, every answer and card is byte-identical to today. The C9 relaxation is pure and has no switch, but only `fact-verdict.js` can produce an input it accepts, and that module runs only under the switch.

## What stays

- Model output is only `extracted_unverified`, `conflicting` or `unknown`. There is no verdict field in the model schema. The prompt version stays `grounded-v7`, and its rule that model text never says "check with your insurer" stays: that phrase appears only as the code-written `Depends` lead.
- Procedure planning, computed checks and the member-path PED rule still read only `user_confirmed` and `reviewed_reference` facts. ADR 0036 D6 holds for them unchanged.
- An unchecked insurer fact is still never promoted, still shows "From the insurer's wording, not checked", and still never backs `Yes` / `No`.
- Declines (claim decision, personal data, scope, medical, schedule pointer) run first and are unchanged in S1. S2 narrows the claim-decision decline separately.
- The guard's number, quote, citation, outcome-promise, advice, identifier and contact checks run on every card, the lead and the claim line included.

## Options considered

- **The model writes the verdict** (a `verdict` field in `chat_answer`, prompt v8): rejected. It breaks the authority invariant. The exact-key validator (`src/features/ai-analysis/schemas.js:300` area) and about 28 stub-based tests would need changes, and C4 would still refuse a verdict that no rule backs.
- **Keep ADR 0036 D6 as it is** (an unconfirmed schedule fact gives at most "Depends: your schedule reads X; confirm it"): safe, but the owner rejected it (D4). Almost every real answer would read "Depends", because few households confirm their readings.
- **Let insurer wording back "Yes"**: rejected for the reasons in D3.

## Consequences

- An answer from the household's own schedule can say "Yes" or "No", and every such answer shows the page, the quote, the "not yet confirmed by you" chip and the confirm action. A wrong extraction is now a wrong "Yes" rather than a hedged "Depends". The containment is the narrow fact table, the quote-holds-value check, the visible page and chip, the confirm action, and the claim line.
- Answers that rest only on wording or a model reading will usually say "Depends - check with your insurer." That is honest, but the owner may find it frequent. Many "Yes" / "No" answers depend on S3 (better retrieval) and on FSS reviewing insurer facts.
- Residual risk: a room-rent "Yes" does not look at whether the stay itself is excluded or still in a waiting period. The claim line and S3 contain this. It is named in the design doc.
- The "no hedge" tests stay as they are, because they run with the switch off. New tests pin that "check with your insurer" appears only as the exact `Depends` lead.
- FE: the card gains one optional field (`claimNote`) and an exported lead map. The verdict pill belongs to the website repository.
- Rollback: set `CHAT_VERDICT_ENABLED` to anything but `"true"`. No data migration and no stored-state change.
