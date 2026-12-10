#!/usr/bin/env python3
"""Read-only: for each GitHub issue in docs/linear/github-issue-index.csv, collect state, milestone,
labels, GitHub Project (v2) field values, linked and cross-referenced PRs. Writes docs/linear/issue-links.json.
Uses only `gh api graphql` (no writes)."""
import csv, json, subprocess, sys
REPO_OWNER, REPO = "rish106-hub", "CoverSaath"
nums = [int(r["number"]) for r in csv.DictReader(open("docs/linear/github-issue-index.csv"))]
FRAG = """i%d: issue(number:%d){number title state closedAt url milestone{title dueOn}
 labels(first:30){nodes{name}} assignees(first:5){nodes{login}}
 closedByPullRequestsReferences(first:10,includeClosedPrs:true){nodes{number title state mergedAt url}}
 timelineItems(first:50,itemTypes:[CROSS_REFERENCED_EVENT,CONNECTED_EVENT]){nodes{__typename
  ... on CrossReferencedEvent{source{__typename ... on PullRequest{number title state mergedAt url} ... on Issue{number title state url}}}
  ... on ConnectedEvent{subject{__typename ... on PullRequest{number title state mergedAt url}}}}}
 projectItems(first:10){nodes{project{title number} fieldValues(first:30){nodes{__typename
  ... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}
  ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{name}}}
  ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{name}}}
  ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{name}}}
  ... on ProjectV2ItemFieldIterationValue{title field{... on ProjectV2FieldCommon{name}}}}}}}}"""
out = {}
for k in range(0, len(nums), 12):
    chunk = nums[k:k+12]
    q = "query{repository(owner:\"%s\",name:\"%s\"){%s}}" % (REPO_OWNER, REPO, " ".join(FRAG % (n, n) for n in chunk))
    r = subprocess.run(["gh","api","graphql","-f","query="+q], capture_output=True, text=True)
    if r.returncode and not r.stdout:
        print("ERR", chunk, r.stderr[:200], file=sys.stderr); continue
    data = json.loads(r.stdout)["data"]["repository"]
    for n in chunk:
        d = data.get("i%d" % n)
        if not d: continue
        prs = {}
        for p in d["closedByPullRequestsReferences"]["nodes"]:
            prs[p["number"]] = {**p, "how": "closes"}
        for t in d["timelineItems"]["nodes"]:
            s = t.get("source") or t.get("subject") or {}
            if s.get("__typename") == "PullRequest":
                prs.setdefault(s["number"], {**s, "how": "mentions"})
        proj = []
        for it in d["projectItems"]["nodes"]:
            fv = {}
            for v in it["fieldValues"]["nodes"]:
                f = (v.get("field") or {}).get("name")
                val = v.get("name") or v.get("text") or v.get("number") or v.get("date") or v.get("title")
                if f and val is not None: fv[f] = val
            proj.append({"project": it["project"]["title"], "fields": fv})
        out[n] = {"number": n, "title": d["title"], "state": d["state"], "closedAt": d["closedAt"], "url": d["url"],
                  "milestone": d["milestone"], "labels": [x["name"] for x in d["labels"]["nodes"]],
                  "assignees": [x["login"] for x in d["assignees"]["nodes"]], "prs": sorted(prs.values(), key=lambda p: p["number"]), "projects": proj}
json.dump(out, open("docs/linear/issue-links.json","w"), indent=1)
print(len(out), "issues;", sum(1 for v in out.values() if v["prs"]), "with PRs;", sum(1 for v in out.values() if v["projects"]), "in a project")
