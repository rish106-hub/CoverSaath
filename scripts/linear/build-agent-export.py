#!/usr/bin/env python3
"""Render docs/linear/issue-links.json into paste-sized batch files for Linear Agent.
Local files only. Run after harvest-issue-links.py."""
import json, pathlib, datetime
TODAY = datetime.date.today().isoformat()
SIZE = 20
data = sorted(json.load(open("docs/linear/issue-links.json")).values(), key=lambda v: v["number"])
out = pathlib.Path("docs/linear/agent-export")
out.mkdir(exist_ok=True)
for old in out.glob("*.md"):
    old.unlink()

def day(s):
    return s[:10] if s else ""

def pr_line(p):
    state = "merged " + day(p["mergedAt"]) if p.get("mergedAt") else p["state"].lower()
    note = "" if p["how"] == "closes" else ", mentions only"
    return f"- #{p['number']} {p['title']} ({state}{note}) {p['url']}"

def project(v):
    return "; ".join(
        x["project"] + ": " + ", ".join(f"{k}={val}" for k, val in x["fields"].items() if k != "Title")
        for x in v["projects"]) or "none"

def comment(v):
    state = "closed " + day(v["closedAt"]) if v["closedAt"] else "open"
    proj = project(v)
    prs = [pr_line(p) for p in v["prs"]] or []
    return "\n".join([
        f"GitHub link-up ({TODAY})",
        f"Source: {v['url']} ({state})",
        f"Milestone: {(v['milestone'] or {}).get('title', 'none')}",
        f"GitHub Project: {proj}",
        *(["PRs:", *prs] if prs else ["PRs: none linked yet"])])

# Linear rejects comments on archived issues, so closed issues go in the ledger only.
opened = [v for v in data if v["state"] == "OPEN"]
chunks = [opened[i:i + SIZE] for i in range(0, len(opened), SIZE)]
for n, chunk in enumerate(chunks, 1):
    parts = [f"GITHUB DATA, BATCH {n} of {len(chunks)}. {len(chunk)} issues. "
             "Match each to the Linear issue by the Source URL. Post the block between the lines exactly as written."]
    for v in chunk:
        parts.append(f"=== {v['url']} | {v['state']} ===\n{comment(v)}")
    (out / f"batch-{n:02d}.md").write_text("\n\n".join(parts) + "\n")

closed = sorted((v for v in data if v["state"] == "CLOSED"), key=lambda v: (v["closedAt"], v["number"]))
rows = []
for v in closed:
    merged = ", ".join(f"[#{p['number']}]({p['url']})" for p in v["prs"] if p.get("mergedAt")) or "none"
    title = v["title"].replace("|", "/")
    rows.append(f"| {day(v['closedAt'])} | [#{v['number']}]({v['url']}) {title} | "
                f"{(v['milestone'] or {}).get('title', 'none')} | {project(v).replace('|', '/')} | {merged} |")
(out / "done-ledger.md").write_text("\n".join([
    "# CoverSaath done ledger", "",
    f"Generated {TODAY} from GitHub (read-only). {len(closed)} closed issues. "
    "PR column lists merged PRs that close or mention the issue.", "",
    "| Closed | Issue | Milestone | GitHub Project | Merged PRs |", "|---|---|---|---|---|", *rows]) + "\n")
print(len(data), "issues,", len(opened), "open in", len(chunks), "batches,", len(closed), "closed")
