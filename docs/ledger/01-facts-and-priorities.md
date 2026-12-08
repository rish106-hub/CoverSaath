# Part A — Facts vs priorities (from the owner's memory dump)

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Status: for review 1-17 Jan 2027

## A1. Facts (fixed, not up for review)
| # | Fact | Source |
|---|---|---|
| A1.1 | B2C only now. B2B (employer dashboards, aggregated employee health, group cover suggestions) is the first revenue model but is **out of scope** | owner 2026-12-08 |
| A1.2 | Advisory that names products needs a licensed partner: "Possibly an integration with registered insurance provider, not in immediate pipeline" | owner AUQ answer |
| A1.3 | Admissions of hidden facts are **sealed, user-only and erasable**; after the first model pass they are never sent to a model again | owner AUQ answer |
| A1.4 | Ledger home: repo `docs/ledger/` plus a Claude Doc mirror (owner copies it to Google Docs) | owner AUQ answer |
| A1.5 | Board created now; milestones dated from 1 Jan 2027 | owner AUQ answer |
| A1.6 | Laptop first, mobile later. Interaction is clicks, touches and swipes; free text only where nothing can be picked | owner |
| A1.7 | Single input source: a keyboard user can do 80-90% of a flow by keyboard, a pointer user 80-90% by pointer | owner |
| A1.8 | Infer first, ask last: whatever the policy holds is pre-filled; only the gaps (for example relationship) are asked | owner |
| A1.9 | Engine facts from 2026-12-08: India-only DPDP; Bedrock ap-south-1; residency move to Mumbai; tax = 80D (a claim does not change it) | earlier answers |
| A1.10 | Builders: Claude agents and Antigravity agents on separate worktrees; three agents work in tandem; one (Sonnet) runs the board | owner |
| A1.11 | Frontend app = `rish106-hub/CoverSaath-Frontend` (Next.js 16, React 19, in-house UI kit, cmdk palette, `src/lib/shortcuts.ts` key map, Gnani voice with browser fallback, BFF-only backend calls). The local checkout is 289 commits behind origin/main | frontend map |

## A2. Priorities (ranked; review weeks may reorder)
1. **P0 Trust core:** privacy boundary (T9 deny list), consent per purpose, decision records. Nothing else ships without it.
2. **P0 Auto-fetch + pre-filled onboarding (M1).** This is the first touch; asking for what the PDF already says loses the user.
3. **P1 Cover report card (M2) + family health report card (M3).** These are the core "where do I stand" screens.
4. **P1 Claim-route engine v2 (M5, Part E).** This is the product's reason to exist.
5. **P1 Memory dump (M4).** It captures the anxiety and what the agent told the user, which feed M2, M3 and M5.
6. **P2 Gap finder + premium justification (M6)**, code-only, with no products named.
7. **P2 Single-input interaction system (M0).** It runs through every milestone, so it is a cross-cutting gate, not a phase.
8. **P3 Insurer rating (M7)**, after enough public data is collected.
9. **Later:** voice for the memory dump, mobile, licensed-partner advisory, B2B.
