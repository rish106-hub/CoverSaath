#!/usr/bin/env bash
# Single completion gate for CoverSaath, local and CI.
# Runs the checks AGENTS.md requires before any change is called done:
# architecture + all tests + entry point (npm run check), safety evals, whitespace.
# Local runs: export TEST_DATABASE_URL (see docs/reference/runbooks/local-postgres.md);
# REQUIRE_POSTGRES=1 is set whenever a URL is present, so DB tests fail instead of skipping.
set -euo pipefail

[ -d node_modules ] || npm ci

if [ -n "${TEST_DATABASE_URL:-}" ]; then
  export REQUIRE_POSTGRES=1
else
  echo "verify: WARNING TEST_DATABASE_URL unset, PostgreSQL tests will skip (not a full proof)"
fi

echo "::group::npm run check"; npm run check; echo "::endgroup::"
echo "::group::eval:safety"; npm run eval:safety; echo "::endgroup::"
echo "::group::chat quality (offline)"; node scripts/eval-chat-quality.mjs; echo "::endgroup::"
echo "::group::git diff --check"; git diff --check; echo "::endgroup::"

echo "verify: PASS"
