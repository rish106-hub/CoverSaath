# Project tracking on GitHub (the Jira-style view)

Status: set up on 2026-12-08. Board views, field values, milestones MP1 to MP5 (issues #628 to #632) and the board readme are live.

## 1. Jira to GitHub

| Jira / Atlassian | GitHub here | State today |
| --- | --- | --- |
| Roadmap / release | Milestone with due date + Roadmap view | In use |
| Epic | Issue labelled `type:epic` with sub-issues | In use |
| Story / task | Sub-issue, one PR each | In use |
| Priority | `P0`..`P3` label and Priority field | In use |
| Assignee / delegation | `Owner` field plus `owner:*` label | In use |
| Board | Kanban view | In use |
| Confluence status report | Project status update, one per day | In use |
| Burnup / velocity | Project Insights charts | Missing |
| Automation rules | Project workflows plus GitHub Actions | Partly on |

## 2. What the project manager reads

1. **Morning:** last night's status update: progress to 20 Dec, what closed, what is still open.
2. **Roadmap view:** which milestone is due next and what is late.
3. **Blocked view:** what needs an owner decision.
4. **Insights:** is the closed line catching the total line before the target.

## 3. Daily status update

- One post per IST day, posted at 00:15 IST for the day that just ended.
- Generator: `scripts/status/daily-status.mjs`. Nightly job: `.github/workflows/daily-status.yml`.
- Progress = closed / all issues labelled `release:2026-12-20`.
- Status colour is computed: `AT_RISK` when a launch issue is still open at the end of its milestone due date, or later.
- Commits pushed without a pull request are listed too, dated by commit date.
- History since the first commit: `docs/status/pr-log.md`.
- Existing status updates stay as they are.

Token (done 2026-12-08): create a **classic** personal access token with the `project` scope and save it as the repository secret `PROJECT_STATUS_TOKEN`. GitHub's documentation lists user-owned projects as a gap for fine-grained tokens (checked 2026-12-08). Claude does not create or enter tokens. The workflow must also be on `main` before the schedule fires; until then each day is posted by hand.

## 4. Rules that keep the numbers true

1. Every launch task is an issue with `release:2026-12-20`, a milestone, a priority and an owner.
2. Every PR body says `Closes #N`. Only 49 of 448 CoverSaath PRs had a linked issue on 2026-12-08, so most history shows "no linked issue".
3. A task is at most 1 day of work and 1 PR. Larger tasks are split into sub-issues.
4. New scope added to the launch label lowers the percentage. That is intended.

Suggested check: `pr-quality` fails a PR with no `Closes #N` or `No-issue:` line. Not built.

## 5. Workflows

Built-in project workflows (Project, then Workflows). Already on: item added, item closed, PR merged, PR linked, auto-close issue, auto-add sub-issues.

- **Auto-add to project** for `CoverSaath` (UI only), filter `is:issue,pr -label:ledger-2027`, so ledger work stays on its own project.

## 6. Insights charts (UI only, no API)

Project, then Insights, then New chart.

| Chart | Settings | Filter |
| --- | --- | --- |
| Launch burnup | Historical, Burn up | `label:release:2026-12-20 is:issue` |
| Open by priority | Column, X = Priority | `is:issue is:open` |
| Open by owner | Column, X = Owner | `is:issue is:open` |
| Milestone progress | Stacked column, X = Milestone, group = Status | `is:issue` |

Views created by API: Today, Launch 20 Dec, Roadmap, PR reviews. The Roadmap date field and grouping are set in the web page: date field `Target date`, group by Milestone.

## 7. Milestones

### Launch, 20 Dec 2026

10 of 14 launch issues were closed on 2026-12-08. All 4 open ones are owned by the repository owner.

| Issue | Task | Priority | Due |
| --- | --- | --- | --- |
| #495 | Production counts, read-only (~20 min) | P1 | 9 Dec |
| #493 | One G1-G12 release board, signed (~1 h) | P0 | 9 Dec |
| #504 | Real family on production, flag on | P0 | 20 Dec |
| #492 | Claims-expert epic, closes last | P0 | 20 Dec |

### Multiple policies + multi-chat window, 1 Jan to 27 Jan 2027

| Milestone | Due | Priority | Exit condition |
| --- | --- | --- | --- |
| MP1 Spec and acceptance rows | Sun 3 Jan | P0 | Multi-chat window defined; tasks split into 1-day issues |
| MP2 Multiple policies in one household | Sun 10 Jan | P0 | "Which policy covers X" answered on two synthetic policies |
| MP3 Multi-chat window | Sun 17 Jan | P0 | Meets the MP1 acceptance rows, backend and frontend |
| MP4 Feature complete | Wed 20 Jan | P0 | Integration and evals pass |
| MP5 Buffer, fixes only | Wed 27 Jan | P1 | Released |

Task cards below milestone level are written in MP1: the multi-chat window has no spec yet. Multiple policies has one line in `docs/PLAN.md` (RM7).

Overlap to watch: the ledger review (1 to 17 Jan, project 6) runs in the same weeks as MP1 to MP3.
