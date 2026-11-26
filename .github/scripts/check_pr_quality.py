#!/usr/bin/env python3
"""PR quality gate run by .github/workflows/pr-quality.yml.

Checks two things the owner wants on every PR:
1. The PR body has all seven sections, each with real content.
2. Code carries intent: new source files start with a header comment, and any
   added hunk of 15+ lines contains at least one comment explaining why.

Why a script and not an AI reviewer: deterministic, free, and never flaky, so
it can be a required check that auto-merge waits on.
"""
import os
import re
import subprocess
import sys

SECTIONS = ["What changed", "Change set", "Files affected", "Logic behind the change",
            "Approaches considered", "Tests", "Feedback"]
SOURCE_EXT = {".py": "#", ".ts": "//", ".tsx": "//", ".js": "//", ".jsx": "//",
              ".java": "//", ".kt": "//", ".go": "//", ".css": "/*", ".sql": "--"}
SKIP_PATH = re.compile(r"(^|/)(migrations?|generated|vendor|dist|build|tests?|e2e)/"
                       r"|\.(min|d)\.\w+$|[._-](test|spec)\.\w+$|(^|/)test_\w+\.py$")
BIG_HUNK = 15


def check_body(body):
    errors = []
    for name in SECTIONS:
        m = re.search(r"^##\s*" + re.escape(name) + r"\s*$(.*?)(?=^##\s|\Z)", body, re.M | re.S)
        if not m:
            errors.append("PR body missing section '## %s'" % name)
        elif len(re.sub(r"[\s|\-:]", "", m.group(1))) < 10:
            errors.append("PR body section '## %s' is empty" % name)
    return errors


def is_comment(line, marker):
    s = line.strip()
    return s.startswith(marker) or s.startswith(("/*", "*", "\"\"\"", "'''", "<!--"))


def check_code(base):
    errors = []
    diff = subprocess.run(["git", "diff", "-U0", "--no-color", base + "...HEAD"],
                          capture_output=True, text=True, check=True).stdout
    path, marker, new_file, hunk, first_lines = None, None, False, [], []

    def close_hunk():
        if marker and len(hunk) >= BIG_HUNK and not any(is_comment(l, marker) for l in hunk):
            errors.append("%s: %d-line added block has no intent comment" % (path, len(hunk)))

    for line in diff.splitlines():
        if line.startswith("diff --git"):
            close_hunk()
            if new_file and marker and not any(is_comment(l, marker) for l in first_lines[:5] if l.strip()):
                errors.append("%s: new file needs a header comment (what + why)" % path)
            path, marker, new_file, hunk, first_lines = None, None, False, [], []
        elif line.startswith("new file mode"):
            new_file = True
        elif line.startswith("+++ b/"):
            path = line[6:]
            ext = os.path.splitext(path)[1]
            marker = None if SKIP_PATH.search(path) else SOURCE_EXT.get(ext)
        elif line.startswith("@@"):
            close_hunk()
            hunk = []
        elif line.startswith("+") and not line.startswith("+++"):
            hunk.append(line[1:])
            if new_file:
                first_lines.append(line[1:])
    close_hunk()
    if new_file and marker and not any(is_comment(l, marker) for l in first_lines[:5] if l.strip()):
        errors.append("%s: new file needs a header comment (what + why)" % path)
    return errors


def main():
    errors = check_body(os.environ.get("PR_BODY", "")) + check_code(os.environ["BASE_SHA"])
    for e in errors:
        print("::error::" + e)
    print("pr-quality: %s (%d issues)" % ("FAIL" if errors else "PASS", len(errors)))
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
