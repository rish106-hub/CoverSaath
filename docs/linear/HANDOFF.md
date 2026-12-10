# Linear + GitHub handoff (2026-12-10)

Read this before doing project work through Linear.

## Rule
- GitHub (issues, PRs, GitHub Projects) is the record. Nothing may exist only in Linear.
- Linear is the working layer: views, cycles, project updates, documents, reviews, agent.
- Join key between the two: the GitHub issue URL on each Linear issue.
- Linear: workspace `knowvia`, team `KNO`, Free plan.

## Sync state (set 2026-12-10)
- `CoverSaath`: two-way. `CoverSaath-Frontend`: GitHub to Linear only. Updates to synced issues flow both ways.
- Only issues created after 2026-12-10 sync. Older imported issues carry a link only.
- For an older issue, the PR body must name both ids: `Closes #<n>` and `Fixes KNO-<n>`.
- This repo is public: a Linear issue created in team KNO becomes a public GitHub issue, and
  "include issue descriptions in comments" is on. Never put secrets or personal data in Linear.
- GitHub Project fields do not sync (https://linear.app/docs/github).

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

## Linear state (2026-12-10, after cleanup)
- `Release gates`: In Progress, lead set, target 2027-01-17. Holds the open gates:
  KNO-46 (G6), KNO-84 (G9), KNO-69 (G10), KNO-85 (G11), KNO-45 (G12).
- Closed gates G1-G5, G7, G8 did not show in Linear search and are not in the project.
- `Launch 20 Dec`: CE-A has KNO-110 and KNO-112 (both overdue), CE-C has KNO-109 and KNO-121.
  CE-B issues are all closed on GitHub.

## Open work
1. Link or re-sync the older imported issues so the PR rule above is not needed.
2. One-way copy of GitHub Project fields into Linear (labels, estimate, due date).
3. Tidy the 15 saved views; delete the unused `agent-claude` label.
4. Finish the done ledger and open-issue batches in `docs/linear/agent-export/`.
5. Board view, review-debt view and comments, KNO-191 assignee, KNO-1/20/21/64/224 placement.

## Files
- `docs/linear/agent-export/`: done ledger (113 closed) and 4 batches (80 open), 193 GitHub issues.
- `scripts/linear/build-agent-export.py`: rebuilds them. `harvest-issue-links.py`: PR links.
- `LINEAR-AGENT-FOLLOWUP-PROMPT.md` sections 5 and 7 are superseded by the new export.
- Linear Free: no comments on archived issues; the agent has a daily limit.
