# Part B — How the consultant decides: first-principles rationale

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

This framework is shared by M2, M3, M5 and M6. Every recommendation the product makes traces back to these dimensions, each with a named source and a date, or a PROV mark.

## B1. What a health cover is worth, from first principles
- **Cover value for this family** = Σ over likely events E: P(E for this member, within the horizon) × expected payout(E on this cover, after every cut) − premium − friction cost − continuity risk.
- **A over B** means A's value is higher for *this family's* likely events, not that A has the bigger sum insured or the cheaper premium.
- **Why insure at all:** to cap a loss you cannot absorb. Small, certain costs are cheaper paid in cash; that is the F22 floor in Part E. Insurance earns its premium on the rare, large and uncertain events.

## B2. The seven dimensions (the consultant's checklist, made explicit)
| D | Dimension | Question the consultant asks | Data needed | Why it matters (first principle) | Source class |
|---|---|---|---|---|---|
| D1 | Fit | Who is covered, and is the SI enough for the likely big events at hospitals in this city? | members, SI, bonus, restore, city tier, the hospital cost band for the member's likely conditions | An SI below one big event's cost leaves the family's own money exposed exactly when the loss is largest | wording + public cost benchmarks [PROV] |
| D2 | Certainty | Will it pay *now* for this member and this condition? | waits (initial, PED, specific) and the months served; exclusions; moratorium position | A cover that is still in its wait period is worth zero for that condition today | wording, holding dates |
| D3 | Payout mechanics | How much of a bill does it actually pay? | room cap and proportional cut, copay, deductible, sub-limits, non-payables, consumables cover | Paper SI ≠ payout; the cuts compound | wording; F4/F6 in Part E |
| D4 | Continuity | Will it still be there and cheap when the member is older and sicker? | renewal age cap, bonus rules, portability, step-up by age band, group cover end | Health risk rises with age, while the chance to buy a new cover falls (underwriting); continuity is worth more than price | wording; IRDAI portability rules |
| D5 | Insurer behaviour | Does this insurer pay big claims, quickly, without a fight? | settlement % by count and by value, complaints per 10k claims, ombudsman awards, TPA vs in-house, cashless TAT | Settlement by value trails settlement by count; big claims are where it matters | IRDAI annual report, Cafemutual FY26, CIO data |
| D6 | Cost | What does each member's slice cost, and is it priced fairly for their age band? | premium per member, premium per lakh SI, 80D effect for the payer, the loading on a declared PED | Premium is certain, payout is not; overpaying for overlapping cover is pure waste | schedule; 80D rules |
| D7 | Friction | How hard is it to use? | network hospitals near home, reimbursement share, documents, claim intimation window | Friction turns covered events into unpaid ones (≈25% of rejections are process: Bimabazaar FY24) | FSS network, wording |

## B3. Rules the framework enforces
1. **Every claim names its source:** the wording page, an IRDAI document, or a public dataset with its date. With no source it is marked PROV and is never shown as fact.
2. **Code computes, the model phrases.** Scores, gaps and money are deterministic functions of facts.
3. **Bias register** (Part E §1.4 #9): agent commissions, insurer blogs and count-based ratios are all named next to any rule they shaped.
4. **Never advise hiding a condition.** Disclosure duties go in every answer that touches declarations. FOR LEGAL REVIEW.
5. **No product names** in any advice until there is a licensed partner (A1.2). Gaps are stated as *properties* ("needs: no room cap, SI ≥ ₹15L, PED wait served by 2028"), never as products.

## B4. Research to finish in review weeks (agents)
- **Haiku (collect only):**
  - the IRDAI annual report tables (settlement by count and by value, per insurer);
  - IRDAI and CIO complaint data;
  - Bima Bharosa statistics;
  - hospital cost bands for the top 15 procedures by city tier (public price lists and CGHS rates);
  - 80D and 80DDB rule text.
- **Sonnet:** extract each source into `docs/ledger/sources/*.md` (claim, number, URL, date, bias note).
- **Opus:** cross-check each PROV constant against at least 2 sources and list the disagreements for the owner and advisors.
- **Human:** 2-3 insurance advisors review B2 and Part E §1.3, using the 8 questions in T0c plus the per-module "advisor questions" below.
