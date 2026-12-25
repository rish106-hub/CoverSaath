#!/bin/bash
# Deploys one shipped source directory on the API host: build, install, migrate, switch, start, smoke, prune.
# Run as root by deploy.sh: host-deploy.sh <src dir> <40-hex sha>
# It exists so a failed or repeated deploy stops at a known step and keeps the last good image.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy-lib.sh
. "$here/deploy-lib.sh"

usage() {
  echo "usage: host-deploy.sh <$APP_DIR/src.in-* directory> <40-hex commit sha>" >&2
  exit 2
}

LC_ALL=C
[ "$#" = 2 ] || usage
src=$1
sha=$2
[[ $sha =~ ^[0-9a-f]{40}$ ]] || usage
case $src in
  # One directory name only: a further slash could lead elsewhere through `..`.
  "$APP_DIR"/src.in-*/*) usage ;;
  "$APP_DIR"/src.in-*) ;;
  *) usage ;;
esac
# A dry run is run from a laptop, where the host directory does not exist.
if ! is_dry_run; then
  { [ -d "$src" ] && [ -f "$src/Dockerfile" ] && [ -f "$src/ops/aws/deploy-lib.sh" ]; } || usage
fi

# Before the trap: the waiting parent must not clean up what the unit is working on.
detach_self "$here/host-deploy.sh" "$@"

completed=0
release_text=""
finish() {
  local status=$?
  set +e
  [ -d "$src" ] && run rm -rf "$src"
  [ -n "$CURRENT_PHASE" ] && print_timings
  # Also when only the prune failed: the release is live and recorded.
  [ -n "$release_text" ] && echo "$release_text"
  # Printed after the timings: the lost-connection message of deploy.sh tells people to look for it as the last line.
  [ "$completed" = 1 ] && echo "Deployed ${sha:0:7}."
  if [ "$completed" != 1 ]; then
    # An interrupted run can reach here with status 0.
    [ "$status" = 0 ] && status=1
    case $CURRENT_PHASE in
      build | install | migrate)
        echo "Production still runs the old image. Cause: the $CURRENT_PHASE phase failed; its error is above the timing table." >&2
        status=1
        ;;
      switch | start | smoke)
        echo "Production may be on the new image and it failed. Roll back: sudo $APP_DIR/rollback.sh" >&2
        status=3
        ;;
      prune)
        echo "The deploy is live; only the clean-up failed." >&2
        status=4
        ;;
    esac
  fi
  exit "$status"
}
# Armed only after the path check, so an unvalidated path is never removed.
trap finish EXIT

require_root
take_lock
new_tag="pre-$(date -u +%Y-%m-%d-%H%M%S)"
# Decided once, before anything changes: the switch phase rewrites what this looks at.
if is_same_commit_redeploy "$sha"; then
  # shellcheck disable=SC2034 # read by deploy-lib.sh
  SAME_COMMIT=1
fi
# What runs now, for the release notes when the log has no earlier entry.
previous=$(cat "$DEPLOYED_SHA_FILE" 2>/dev/null) || previous=""
phase build do_build "$src" "$sha"
phase install do_install "$src"
phase migrate do_migrate
phase switch do_switch "$new_tag"
phase start do_start
phase smoke do_smoke
# Not a phase: the deploy is live, so nothing here may fail it.
release_text=$( (record_release "$sha" "$previous") 2>&1 ) || release_text="Could not record the release in $RELEASES_LOG."
phase prune do_prune
completed=1
