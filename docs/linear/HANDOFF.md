# Linear + GitHub handoff (2026-12-10)

Read this before doing project work through Linear.

## Rule
- GitHub (issues, PRs, GitHub Projects) is the record. Nothing may exist only in Linear.
- Linear is the working layer: views, cycles, project updates, documents, reviews, agent.
- Join key between the two: the GitHub issue URL on each Linear issue.
- Linear: workspace `knowvia`, team `KNO`, Free plan.

## Sync state (2026-12-10, after the re-import)
| Repo | Linear team | Direction |
| --- | --- | --- |
| CoverSaath | Knowvia (KNO) | two-way |
| CoverSaath-Frontend | Knowvia (KNO) | GitHub to Linear |
| insurance-data-api | FSS | two-way |

- Every open CoverSaath and Frontend issue is synced. Linear shows "Issue synced with GitHub #n".
- Closed issues are in Linear (archived) as copies. Search needs "Include archived".
- To link an old imported issue: run the importer with "Sync issues after import" (done 2026-12-10;
  duplicates are skipped), then change anything on the GitHub issue (add and remove a label).
- On a synced issue GitHub labels win. Linear-only labels are removed, so filter views on
  GitHub labels or on projects.
- CoverSaath is public: a new KNO issue becomes a public GitHub issue. Never put secrets or personal data in it.
- GitHub Project fields do not sync (https://linear.app/docs/github).
- Free plan: 2 teams (both used), 250 issues.

## GitHub Project fields (not synced by Linear)
| Project | Fields |
| --- | --- |
| #4 CoverSaath Launch | Status, Day, Phase, Owner, Priority, Area, Target date, Size, Blocked by, Linked PR, Workstream |
| #6 B2C Ledger 2027 | Status, Priority, Module, Estimate (h), Agent, Model, Worktree, Paid budget (INR), Start, Target |

Views: #4 has Kanban, Roadmap, Backlog. #6 has a table and a board.

## Release gates (GitHub issue per gate; state on GitHub 2026-12-10)
A closed issue does not prove the acceptance test passed. Check evidence before calling a gate passed.

| Gate | Issue | State |
| --- | --- | --- |
| G1 backend CI | #417 | closed |
| G2 chat strict fails | #400 | closed |
| G3 beyond one insurer | #418 (follow-ups #513 #579 #651 #652) | closed, follow-ups open |
| G4 FSS provenance | #419 | closed |
| G5 PED setup | #392 | closed |
| G6 real-policy run | #313 | open |
| G7 consent and privacy | #391 | closed |
| G8 legal wording review | #420 | closed |
| G9 payments | #421 | open |
| G10 account recovery | #382 | open |
| G11 restore drill | #422 | open |
| G12 frontend QA | #312 (#346 closed) | open |

Board trackers: #493, #522. Legal wording is never final.

## Linear state seen 2026-12-10
- `Launch 20 Dec`: 49 issues in scope, 28 done. Milestones CE-A, CE-B, CE-C hold 0 issues.
- `Release gates`: 0 issues, no lead, dates or milestones.
- Saved views: 15 personal issue views.
- A saved filter on the `agent-claude` label (duplicate of `agent:claude`) hides all team issues; clear it.

## Open work
1. Views fixed 2026-12-10: I1, I2 filter by project; I3 by `ledger-2027`; I4 by `area:ops`;
   `Needs owner go` also matches `blocked:owner`. Their descriptions still mention old labels.
2. One-way copy of GitHub Project fields into Linear.
3. `Release gates` has no health update; closed gates are archived and not in the project.
4. Finish the done ledger comments (`docs/linear/agent-export/`).
5. Board view, review-debt view and comments, KNO-191 assignee, KNO-1/20/21/64/224 placement.

## Files
- `docs/linear/agent-export/`: done ledger (113 closed) and 4 batches (80 open), 193 GitHub issues.
- `scripts/linear/build-agent-export.py`: rebuilds them. `harvest-issue-links.py`: PR links.
- `LINEAR-AGENT-FOLLOWUP-PROMPT.md` sections 5 and 7 are superseded by the new export.
- Linear Free: no comments on archived issues; the agent has a daily limit.
