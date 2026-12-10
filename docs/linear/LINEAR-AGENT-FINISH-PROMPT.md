You are finishing the setup of the Linear workspace "knowvia", team KNO (CoverSaath). Free plan.
Goal: every issue and project is marked, tagged, synced and linked.

RULES
- Use only facts you can read in Linear or GitHub. Never invent a PR, date, status or number. If you cannot read something, leave it and list it in your report.
- Do not assign any issue to GitHub Copilot, Devin or any other app user (that starts a coding run). Mark agents with labels only.
- Do not delete issues or projects. Do not change existing due dates, priorities or assignees.
- Do not change GitHub integration or workspace settings. Do not write to GitHub.
- Post new comments as new top-level comments, not inside the thread synced with GitHub.
- Before adding anything, check it is not already there. No duplicates.
- Work in batches of 20 issues and report after each batch. If you hit a limit, say where you stopped.

TASK 1: PROJECTS
Lead for every project: the repo owner. Set the values below, then post one project update per project to set health.
- Launch 20 Dec: already done (In Progress, target 2026-12-20, health At risk). Only check it.
- Ledger 2027: status In Progress, target 2027-05-02, health On track.
- Multi-policy: status Planned, target 2027-01-27, health On track.
- Post-launch backlog: status Planned, target 2027-02-07, health On track.
- Release gates: it has 0 issues. Change nothing; report it.
Each update: 3 short lines covering progress count, next milestone with its date, and anything blocked. Plain words.

TASK 2: LABELS
- "agent:claude" (group Agent, label claude) belongs on: KNO-45, 49, 54, 64, 69, 79, 85, 123, 126, 127, 134, 136-144, 163-190, 192, 193. Add it where missing. Never remove it from these.
- "agent-copilot-docs" belongs on KNO-145-162. Check all 18.
- Owner items KNO-46, 84, 86, 96, 109, 110, 112, 121, 122, 125, 191: assignee must be the repo owner.
- The label "agent-claude" is a duplicate made by mistake. Report whether any issue has it. Do not use it.

TASK 3: GITHUB LINK-UP COMMENT ON EVERY ISSUE
For every issue that has a GitHub source link, add one comment starting "GitHub link-up". Skip an issue that already has one (KNO-143, 144, 145 do).
Comment format, plain text, one item per line:
GitHub link-up (<today>)
Source: <GitHub issue URL> (open or closed, with closed date)
Milestone: <GitHub milestone, or none>
GitHub Project: <project name and its field values, or "not readable">
PRs:
- #<number> <title> (merged <date> / open / closed) <URL>
(write "PRs: none linked yet" if there are none)

TASK 4: DONE WORK
- If a linked GitHub issue is closed and the Linear issue is not Done, move it to Done. List each one moved.
- Create one Linear document "CoverSaath done ledger" in project Launch 20 Dec: one row per closed issue with closed date, issue link, milestone and merged PR links. If the document exists, update it.

TASK 5: LINKS AND GAPS
- Every sub-issue must have its parent epic, and every issue a project. KNO-1, 64 and 224 have no project: propose one for each, do not move them.
- Report issues missing any of: label, priority, due date, project.

FINAL REPORT
A table with: task, done count, skipped count, reason. Then the list of items that need the owner.
