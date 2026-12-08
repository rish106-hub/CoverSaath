# Board spec: CoverSaath B2C Ledger 2027 (pinned, 2026-12-08)

Ledger doc (Claude Doc mirror): https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg
Repo source of truth: `docs/ledger/` in rish106-hub/CoverSaath.
Full feature specs: plan Parts A-F (copied into `docs/ledger/1N-*.md`).

## 1. Project
- Owner: user `rish106-hub`. Title: `CoverSaath B2C Ledger 2027`.
- Short description: `B2C ledger: every feature, spec, rationale and work card. Review from 1 Jan 2027.`
- README: section 6 text below.
- Linked repos: `rish106-hub/CoverSaath`, `rish106-hub/CoverSaath-Frontend`.

## 2. Project fields
| Field | Type | Options |
|---|---|---|
| Status | single select (built-in; set options) | Backlog, Ready, In progress, Review, Done |
| Priority | single select | P0, P1, P2, P3 |
| Module | single select | M0 Interaction, M1 Auto-fetch, M2 Cover card, M3 Family card, M4 Memory dump, M5 Claim engine, M6 Gap finder, M7 Insurer rating, M8 Privacy |
| Estimate (h) | number | — |
| Agent | single select | Claude, Antigravity, Owner, Advisor |
| Model | single select | Opus, Sonnet, Haiku, Human |
| Worktree | text | — |
| Paid budget (INR) | number | — |
| Start | date | — |
| Target | date | — |

## 3. Labels (create in BOTH repos if missing; keep existing ones)
New: `module:m0` … `module:m8` (9), `type:research`, `type:eval`, `type:build`, `type:review`, `agent:claude`, `agent:antigravity`, `repo:backend`, `repo:frontend`, `risk:privacy`, `risk:money`, `risk:migration`, `P3`, `ledger-2027`.
Reuse existing: `type:epic`, `type:spec`, `risk:legal-review`, `P0`, `P1`, `P2`.
Every card gets `ledger-2027`.

## 4. Milestones (create in BOTH repos; due date = last day)
| Title | Start | Due | Content |
|---|---|---|---|
| `R · Sun 17 Jan · Ledger review` | 2027-01-01 | 2027-01-17 | Ledger review with agents + advisors; research; PROV sign-off list; engine specs/evals |
| `MS1 · Sun 7 Feb · Foundations` | 2027-01-18 | 2027-02-07 | M0 primitives, M1 auto-fetch + pre-fill, M8 consent, engine T9/T10/T1/T4/T6 |
| `MS2 · Sun 28 Feb · Report cards` | 2027-02-08 | 2027-02-28 | M2, M3 |
| `MS3 · Sun 21 Mar · Dump + decide` | 2027-03-01 | 2027-03-21 | M4; engine T3/T2/T5 and card in UI |
| `MS4 · Sun 11 Apr · Advisory` | 2027-03-22 | 2027-04-11 | M6 |
| `MS5 · Sun 2 May · MVP harden` | 2027-04-12 | 2027-05-02 | M7 data, release gates, residency (T12), gap facts (T11) |
Milestone description = Content column + `Ledger: <doc url>`.

## 5. Cards
Key → created issue number is recorded in `docs/ledger/91-board-created.md` (agent writes).
Columns: key | repo (B = CoverSaath, F = CoverSaath-Frontend) | title | labels (besides ledger-2027) | milestone | parent | blocked by | Priority | Module | Est h | Agent | Model | Worktree | Budget INR | Start | Target

### 5.1 Epics (type:epic). M5 reuses existing issue #492 (do not create; add to project, add labels `ledger-2027 module:m5`, set fields).
| key | repo | title | labels | ms | prio | module | Start | Target |
|---|---|---|---|---|---|---|---|---|
| EM0 | F | [Epic] M0 Single-input interaction system | type:epic module:m0 repo:frontend agent:antigravity | MS1 | P2 | M0 | 2027-01-18 | 2027-05-02 |
| EM1 | B | [Epic] M1 Auto-fetch and pre-filled onboarding | type:epic module:m1 repo:backend | MS1 | P0 | M1 | 2027-01-18 | 2027-02-07 |
| EM2 | B | [Epic] M2 Cover report card | type:epic module:m2 repo:backend | MS2 | P1 | M2 | 2027-02-08 | 2027-02-28 |
| EM3 | B | [Epic] M3 Family health report card | type:epic module:m3 repo:backend risk:privacy | MS2 | P1 | M3 | 2027-02-08 | 2027-02-28 |
| EM4 | B | [Epic] M4 Memory dump | type:epic module:m4 repo:backend risk:privacy risk:legal-review | MS3 | P1 | M4 | 2027-03-01 | 2027-03-21 |
| EM6 | B | [Epic] M6 Gap finder and premium justification | type:epic module:m6 repo:backend risk:legal-review | MS4 | P2 | M6 | 2027-03-22 | 2027-04-11 |
| EM7 | B | [Epic] M7 Insurer rating | type:epic module:m7 repo:backend risk:legal-review | MS5 | P3 | M7 | 2027-04-12 | 2027-05-02 |
| EM8 | B | [Epic] M8 Privacy, consent and residency | type:epic module:m8 repo:backend risk:privacy | MS1 | P0 | M8 | 2027-01-18 | 2027-05-02 |
Epic body: sections from §7 template; Work = the module's Feature + Specifics from `docs/ledger/1N-*.md` (copy verbatim; if ledger file absent, copy from plan file Part C); Success/Failure = module Pass/Fail lines verbatim.

### 5.2 Spec cards (type:spec, milestone R, Agent Owner, Model Human, Est 3, Budget 0, Start 2027-01-01, Target 2027-01-17). Parent = the module epic (M5 → #492). Same repo as parent.
Titles: `Ledger review: M<n> <module name>` for n = 0,1,2,3,4,5,6,7,8 (9 cards: SP0..SP8). Priority = epic priority. Labels: type:spec module:m<n>.
Work: "Review ledger file `docs/ledger/1<n>-m<n>-*.md` with advisors; mark each PROV value kept/changed; split into build cards (owner)." Success: "every requirement has pass/fail, every PROV has a decision in 99-review-log.md". Failure: "any pin left open at 17 Jan".

### 5.3 Research cards (type:research, milestone R, repo B, Start 2027-01-01, Target 2027-01-10 for RS1-RS5, 2027-01-14 RS6, 2027-01-17 RS7-RS8)
| key | title | parent | blocked by | Agent | Model | Est | Budget |
|---|---|---|---|---|---|---|---|
| RS1 | Research: IRDAI claim settlement by count and by value per insurer (3 years) | EM7 | — | Claude | Haiku | 2 | 0 |
| RS2 | Research: IRDAI and CIO complaints per 10k claims, ombudsman awards per insurer | EM7 | — | Claude | Haiku | 2 | 0 |
| RS3 | Research: Bima Bharosa grievance statistics | EM7 | — | Claude | Haiku | 1 | 0 |
| RS4 | Research: hospital cost bands, top 15 procedures by city tier (public price lists, CGHS) | EM6 | — | Claude | Haiku | 3 | 0 |
| RS5 | Research: 80D and 80DDB rule text and limits | EM6 | — | Claude | Haiku | 1 | 0 |
| RS6 | Extract research into docs/ledger/sources/*.md (claim, number, URL, date, bias note) | EM6 | RS1 RS2 RS3 RS4 RS5 | Claude | Sonnet | 3 | 0 |
| RS7 | Cross-check every PROV constant against 2+ sources; list disagreements | EM6 | RS6 | Claude | Opus | 3 | 0 |
| RS8 | Advisor review of Part B dimensions and engine factor table (T0c questions) | #492 | RS7 | Advisor | Human | 4 | 0 |
Priority P1 all. Labels type:research + module of parent.

### 5.4 Engine v2 task cards (children of #492, repo B, module:m5, label agent:claude unless Owner)
| key | title | ms | blocked by | prio | Est | Agent | Model | Worktree | Start | Target |
|---|---|---|---|---|---|---|---|---|---|---|
| T0a | T0a: engine v2 spec file + PLAN rows | R | — | P1 | 2 | Claude | Opus | none (main thread) | 2027-01-01 | 2027-01-02 |
| T0b | T0b: re-open every sourced claim, fix pairings | R | T0a | P1 | 3 | Claude | Sonnet | ../wt/CoverSaath-T0b | 2027-01-03 | 2027-01-06 |
| T0c | T0c: consultant interview (8 questions) | R | T0a | P1 | 2 | Owner | Human | none | 2027-01-03 | 2027-01-10 |
| T0d | T0d: scenarios S13-S19 + ADDED_REASON_CODES evals | R | T0a | P1 | 4 | Claude | Sonnet | ../wt/CoverSaath-T0d | 2027-01-03 | 2027-01-08 |
| T0e | T0e: blind held-out set, 10 families, 3+ insurers | R | T0a | P1 | 4 | Claude | Opus | ../wt/CoverSaath-T0e | 2027-01-03 | 2027-01-08 |
| T9 | T9: model deny list before fact slice | MS1 | T0a | P0 | 6 | Claude | Sonnet | ../wt/CoverSaath-T9 | 2027-01-18 | 2027-01-22 |
| T10 | T10: per-household claim-route and v2 flags | MS1 | T9 | P1 | 4 | Claude | Sonnet | ../wt/CoverSaath-T10 | 2027-01-23 | 2027-01-26 |
| T1 | T1: decision rules pack (PROV constants with sources) | MS1 | T0b | P1 | 3 | Claude | Sonnet | ../wt/CoverSaath-T1 | 2027-01-18 | 2027-01-21 |
| T4 | T4: insurer settlement FY26 table | MS1 | RS1 | P1 | 4 | Claude | Haiku | ../wt/CoverSaath-T4 | 2027-01-18 | 2027-01-22 |
| T6 | T6: decision_records table (migration 087) | MS1 | T0a | P0 | 10 | Claude | Sonnet | ../wt/CoverSaath-T6 | 2027-01-25 | 2027-02-05 |
| T3 | T3: engine v2 inputs (consumables, cover plans, age band) | MS3 | T9 | P1 | 10 | Claude | Sonnet | ../wt/CoverSaath-T3 | 2027-03-01 | 2027-03-06 |
| T2 | T2: engine v2 valuation, N+1, net-benefit floor | MS3 | T1 T3 T4 T0d | P1 | 12 | Claude | Sonnet | ../wt/CoverSaath-T2 | 2027-03-07 | 2027-03-14 |
| T5 | T5: N+1 card and decision record write | MS3 | T2 T6 T10 | P1 | 10 | Claude | Sonnet | ../wt/CoverSaath-T5 | 2027-03-14 | 2027-03-21 |
| T11 | T11: gap facts (after legal review) | MS5 | T5 | P2 | 8 | Claude | Sonnet | ../wt/CoverSaath-T11 | 2027-04-12 | 2027-04-20 |
| T12 | T12: Mumbai residency, decision_assist consent, crypto-shred, register | MS5 | T6 | P2 | 24 | Owner | Human | none | 2027-04-12 | 2027-05-02 |
Labels extra: T9/T3/T12 `risk:privacy`; T6 `risk:migration risk:privacy`; T2/T5 `risk:money`; T5/T11 `risk:legal-review`; T0d/T0e `type:eval`; T0b `type:research`; T0a `type:spec`; others `type:build`.
Budget INR: all 0 (no paid calls without owner go).
Work / Target files / Success / Failure for each T card: copy the row for that task from plan Part E §8 table (columns "Write files", "Pinned content", "PASS") verbatim; Failure = "any PASS item not met, or any file written outside Write files".

## 6. Project README (set exactly)
```
# CoverSaath B2C Ledger 2027

Ledger (full specs + consultant rationale): https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg
Source of truth in repo: docs/ledger/ (rish106-hub/CoverSaath)

Timeline: review 1-17 Jan 2027 -> MS1 Foundations (7 Feb) -> MS2 Report cards (28 Feb) -> MS3 Dump + decide (21 Mar) -> MS4 Advisory (11 Apr) -> MS5 MVP harden (2 May).

Agents: A1 board (Sonnet, gh only) | A2 backend (Claude: Sonnet builder + Opus reviewer, CoverSaath worktrees, ports 8790+) | A3 frontend (Antigravity, CoverSaath-Frontend worktrees, ports 3210+). Never share a worktree.
Rules: every build card runs as a pinned XML contract; no paid model call, deploy or prod write without the owner's go; B2B out of scope.
```

## 7. Card body template (every created issue; headings exact)
```
## Heading
<title>

## Work
<1-3 lines>

## Target files
<list or "n/a (spec/research)">

## Architecture
<file:line facts from the ledger file / plan; "see ledger" if none>

## Estimate
<h> h · Start <date> · Target <date>

## Agent and model
<Agent> · <Model> · worktree <path> · port <backend 8790+i / frontend 3210+i in creation order, or n/a>

## Depends on
<blocked-by keys resolved to #numbers, or none>

## Success metric
<text>

## Failure metric
<text>

## Evals
docs/build/evals/<key>.md (written before build) or n/a

## Engineering references
Ledger: https://claude.ai/artifact/SryM1esM7vcwR3rgGb9jtg · docs/ledger/ · AGENTS.md invariants

## Inspiration
<epics only: one line from the module's Rationale; others: n/a>

## Cost
Model tier <Model>; paid budget INR <n>; no paid run before stub proof; prompt caching on repeated contexts.
```
