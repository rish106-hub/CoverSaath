# CoverSaath B2C ledger — every feature, its spec, its rationale, its board

Ledger doc: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · Board: https://github.com/users/rish106-hub/projects/6 · Master plan: [plan-2027.md](plan-2027.md) · Status: for review 1-17 Jan 2027

Review 1-17 Jan 2027; milestones MS1 7 Feb, MS2 28 Feb, MS3 21 Mar, MS4 11 Apr, MS5 2 May.

| File | Part | Purpose |
|---|---|---|
| 00-index.md | Part F | This index: files, review schedule, board and agents |
| plan-2027.md | All | Approved master plan (Parts A-F), source for every file below |
| 01-facts-and-priorities.md | Part A | Facts vs priorities (from the owner's memory dump) |
| 02-rationale-framework.md | Part B | How the consultant decides: first-principles rationale |
| 10-m0-interaction.md | Part C | M0 — Single-input interaction system (cross-cutting) |
| 11-m1-auto-fetch.md | Part C | M1 — Auto-fetch + pre-filled onboarding |
| 12-m2-cover-card.md | Part C | M2 — Cover report card (one per holding, plus a household roll-up) |
| 13-m3-family-card.md | Part C | M3 — Family health report card |
| 14-m4-memory-dump.md | Part C | M4 — Memory dump |
| 15-m5-claim-engine.md | Part C / Part E | M5 — Claim-route decision engine v2 (Part E pinned as appendix) |
| 16-m6-gap-finder.md | Part C | M6 — Gap finder + premium justification (code-only advisory) |
| 17-m7-insurer-rating.md | Part C | M7 — Insurer rating (later, P3) |
| 18-m8-privacy.md | Part C | M8 — Privacy, consent, residency (cross-cutting) |
| 19-m9-provision-chain.md | Part C | M9 — Provision chain + IRDAI checks (Kulkarni reviewer); issues #706-#727 |
| 90-data-inventory.md | Part D | Data inventory + what auto-fetch can already read |
| 91-board-spec.md | Part F | GitHub Project board spec (F2) |
| 99-review-log.md | Part F | Owner and advisor notes by date, from 1 Jan |
| sources/README.md | Part B | Research sources list (B4), one file per source |

## Board and agents

### F1. Ledger layout (written after approval)
`docs/ledger/`:
- `00-index.md`
- `01-facts-and-priorities.md` (Part A)
- `02-rationale-framework.md` (Part B)
- `10-m0-interaction.md` … `19-m9-provision-chain.md`
- `m9-issues.json`: source bodies for M9 board issues #706-#727 ({{Tn}} = issue placeholders)
- `90-data-inventory.md` (Part D)
- `91-board-spec.md` (F2)
- `99-review-log.md`: owner and advisor notes by date, from 1 Jan
- `sources/` (B4)

**Claude Doc:** one doc, "CoverSaath B2C Ledger", with one section per file. The skeleton goes first, then a fill per section. The repo files stay the source of truth; the doc is re-synced at the end of each review week.

### F2. GitHub Project board (created now)
- **Project:** "CoverSaath B2C Ledger 2027" (user-level, linked to `CoverSaath` and `CoverSaath-Frontend`).
- **Fields:**
  - Status (Backlog / Ready / In progress / Review / Done);
  - Priority (P0-P3);
  - Module (M0-M8, E);
  - Estimate (hours);
  - Agent (Claude / Antigravity / Owner / Advisor);
  - Model (Opus / Sonnet / Haiku);
  - Worktree (text);
  - Paid budget (₹).
- **Labels:**
  - `module:m0…m8`;
  - `type:research|spec|eval|build|review`;
  - `risk:privacy|money|legal|migration`;
  - `agent:claude|antigravity`;
  - `repo:backend|frontend`.
- **Milestones (from 1 Jan 2027):**

  | Milestone | Dates | Content |
  |---|---|---|
  | R | 1-17 Jan | Ledger review with agents and advisors; B4 research; PROV sign-off list |
  | MS1 Foundations | 18 Jan-7 Feb | M0 primitives, M1 auto-fetch + pre-fill, M8 consent purposes |
  | MS2 Report cards | 8-28 Feb | M2, M3 |
  | MS3 Dump + decide | 1-21 Mar | M4; M5 card in UI |
  | MS4 Advisory | 22 Mar-11 Apr | M6 |
  | MS5 MVP harden | 12 Apr-2 May | M7 data collection, release gates, residency |

  The engine v2 track (Part E T0-T6, dated Dec 2026) is its own milestone, "E: engine v2", ahead of R.
- **Card body template** (every issue):
  - Heading;
  - Work (1-3 lines);
  - Target files;
  - Architecture (file:line facts);
  - Estimate;
  - Agent + model;
  - Worktree + port;
  - Depends on (blocked-by links);
  - Success metric;
  - Failure metric;
  - Evals file;
  - Engineering references;
  - Inspiration;
  - Cost note (model tier, paid ₹ cap, caching).
- **Seed cards now:** one epic per module (M0-M8 plus E). Under E, T0a-T12 as child issues. Under M0-M8, one `type:spec` card each ("expand ledger file to template"), plus one `type:research` card per B4 source. Build cards are created only after review week R ends: the owner splits them.
- **Worktree rule:** `../wt/<repo>-<card-id>`, one per builder, with its own dev port (backend 8790+, frontend 3210+). Claude gets backend and privacy/money cards. Antigravity gets frontend M0-M4 UI cards. They never share a worktree.

### F3. Three agents in tandem (from MS1)
| Agent | Role | Model | Lane |
|---|---|---|---|
| A1 Board | Creates and updates cards, labels, links, status; posts a weekly status update | Sonnet (crew-builder, `gh` only) | board only, no code |
| A2 Backend | Builds backend cards per XML contract | Claude (Sonnet builder + Opus reviewer) | `CoverSaath` worktrees |
| A3 Frontend | Builds UI cards per contract | Antigravity | `CoverSaath-Frontend` worktrees |

### F4. Execution after approval (this session)
1. **Ledger files** (`docs/ledger/`): written by the main thread from this plan; no commit unless asked.
2. **Claude Doc mirror:** load the docs guide; skeleton first, then fill.
3. **Board scaffold:** one Sonnet crew-builder with an XML contract: create the project, fields, labels and milestones, the 10 epics, the T0a-T12 children, the M0-M8 spec cards and the B4 research cards, with links. The contract pins every name above. No other repo writes.
4. **Memory:** save the lesson "plans = full per-feature ledgers with rationale" (feedback memory and a build-lessons line).
5. **Then:** Part E T0a starts per its own order. Engine work continues independently of the ledger review.
