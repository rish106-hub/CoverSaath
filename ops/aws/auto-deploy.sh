#!/bin/bash
# Automatic deploy on the API host, run by auto-deploy.timer: puts the tip of main into production when GitHub reports a
# green CI push run on main for that exact commit. It exists so merged code goes live without a key or secret in GitHub.
# It runs as root and pulls code from the internet, so every doubt means "not yet" and the last good version stays.
# Usage: sudo auto-deploy.sh   (DRY_RUN=1 only decides). Each run prints why it did or did not deploy.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy-lib.sh
. "$here/deploy-lib.sh"

REPO_URL=https://github.com/$REPO.git
KILL_SWITCH=${KILL_SWITCH:-/etc/coversaath/auto-deploy.off}
GIT_DIR_PATH=${GIT_DIR_PATH:-$APP_DIR/repo.git}
MIGRATIONS=src/backend/database/postgres/migrations/
# How many times a run asks again, a minute apart, while CI has not finished.
CI_WAITS_LEFT=${CI_WAITS_LEFT:-15}
[[ $CI_WAITS_LEFT =~ ^[0-9]{1,2}$ ]] || CI_WAITS_LEFT=0

say() {
  echo "auto-deploy: $1"
}

# A decision not to deploy is a normal outcome, so the unit stays green.
stop() {
  say "$1"
  exit 0
}

fail() {
  say "$1"
  exit 1
}

# No prompt and no host or user git settings, so nothing can redirect the fetch or make it wait for input.
remote_git() {
  local seconds=$1
  shift
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null timeout "$seconds" git "$@"
}

repo_git() {
  git --git-dir="$GIT_DIR_PATH" "$@"
}

# Stops unless one folder is the same in both commits. A git error stops too: it must never be read as "no change".
# --no-renames so that a file moved out of the folder still counts.
require_unchanged() {
  local changes
  changes=$(repo_git diff --no-renames --name-only "$1" "$2" -- "$3") || stop "$4"
  [ -z "$changes" ] || stop "$4"
}

# Fails when the new source cannot be laid out; production is untouched at that point.
unpack_source() {
  mkdir -m 755 "$1" && repo_git archive "$2" | tar -xf - -C "$1" || return 1
  # Only the release notes need it, so a failure here does not stop the deploy.
  repo_git "${RELEASE_LOG_ARGS[@]}" "$2" > "$1/$RELEASE_COMMITS" || true
}

record_failure() {
  # The record must never stop what follows it, above all the rollback.
  mark_failed_sha "$1" || echo "Could not record $1 in $FAILED_FILE." >&2
}

deploy_commit() {
  local tip=$1 short=$2 src status=0
  src=$APP_DIR/src.in-$(date -u +%Y%m%d%H%M%S)-$short
  if unpack_source "$src" "$tip"; then
    # The new tree's own script, exactly as deploy.sh runs it.
    bash "$src/ops/aws/host-deploy.sh" "$src" "$tip" || status=$?
  else
    # host-deploy.sh never ran, so its clean-up did not either.
    rm -rf "$src"
    status=1
  fi
  case $status in
    0) say "deployed $short" ;;
    4) fail "deployed $short, clean-up failed" ;;
    3)
      record_failure "$tip"
      # The marker is written before `latest` moves, so without it production never changed and there is nothing to undo.
      [ -s "$MARKER" ] || fail "$short failed before the switch, production unchanged"
      bash "$APP_DIR/rollback.sh" || fail "$short failed and the rollback failed, needs a person now"
      fail "$short failed, rolled back"
      ;;
    *)
      record_failure "$tip"
      fail "$short failed before the switch, production unchanged"
      ;;
  esac
}

main() {
  local LC_ALL=C deployed="" answer pattern tip short state tool
  [ "$#" = 0 ] || { echo "usage: sudo auto-deploy.sh   (env: DRY_RUN=1)" >&2; exit 2; }
  require_root
  # Before anything else, so switching automatic deploys off needs neither network nor a healthy host.
  [ ! -e "$KILL_SWITCH" ] || stop "off (kill switch $KILL_SWITCH)"
  # A missing tool would otherwise look like an everyday "not yet" for ever.
  for tool in git jq curl tar timeout flock; do
    command -v "$tool" >/dev/null 2>&1 || fail "missing tool $tool"
  done
  [ -f "$DEPLOYED_SHA_FILE" ] && deployed=$(cat "$DEPLOYED_SHA_FILE")
  [[ $deployed =~ ^[0-9a-f]{40}$ ]] || stop "deployed version unknown, needs one manual deploy"

  # Not take_lock: a busy host is a normal outcome here, not a failure. host-deploy.sh and rollback.sh inherit fd 9.
  if ! is_dry_run; then
    exec 9>"$LOCK_FILE"
    flock -n 9 || stop "another deploy is running"
    export DEPLOY_LOCK_HELD=1
  fi

  # deploy-lib.sh keeps the marker from the switch until smoke and clean-up pass. With the lock free, a marker means a
  # deploy was cut off (time limit, power off, failed smoke test) and the live version is unproven. This comes after the
  # lock because a running deploy has the marker too.
  [ ! -s "$MARKER" ] || fail "the last deploy did not finish, needs a person: deploy.sh or rollback.sh"

  answer=$(remote_git 30 ls-remote "$REPO_URL" refs/heads/main 2>/dev/null) || answer=""
  # Anchored over the whole answer, so a second line or any other text is refused.
  pattern=$'^([0-9a-f]{40})\trefs/heads/main$'
  [[ $answer =~ $pattern ]] || stop "cannot read origin/main, not yet"
  tip=${BASH_REMATCH[1]}
  short=${tip:0:7}
  [ "$tip" != "$deployed" ] || stop "nothing new ($short)"
  if [ -f "$FAILED_FILE" ] && grep -qxF "$tip" "$FAILED_FILE"; then
    stop "$short failed before, not retried"
  fi

  state=$(ci_state "$tip")
  case $state in
    green) ;;
    rate-limited) stop "GitHub rate limit, not yet" ;;
    unreachable) stop "CI state unknown, not yet" ;;
    pending | none | cancelled)
      # The timer fires only twice a day, so a merge from a few minutes earlier would otherwise wait for the next one.
      if ! is_dry_run && [ "$((10#$CI_WAITS_LEFT))" -gt 0 ]; then
        say "CI $state for $short, asking again in 60 s ($CI_WAITS_LEFT left)"
        # The lock is released so a manual deploy can run during the wait. The whole script then starts again, so the
        # kill switch, lock, marker and tip of main are all checked afresh.
        exec 9>&-
        unset DEPLOY_LOCK_HELD
        sleep 60
        exec env CI_WAITS_LEFT="$((10#$CI_WAITS_LEFT - 1))" bash "$here/auto-deploy.sh"
      fi
      stop "CI $state for $short, not yet"
      ;;
    *) stop "CI $state for $short, not yet" ;;
  esac

  if [ ! -f "$GIT_DIR_PATH/HEAD" ]; then
    git init --quiet --bare "$GIT_DIR_PATH" >/dev/null 2>&1 || stop "fetch failed, not yet"
  fi
  # fd 9 is closed for the fetch: a background git gc would otherwise keep the deploy lock after this script ends.
  remote_git 120 --git-dir="$GIT_DIR_PATH" fetch --quiet --no-tags "$REPO_URL" "+refs/heads/main:refs/heads/main" \
    >/dev/null 2>&1 9>&- || stop "fetch failed, not yet"
  # The commit that will be deployed must be the one CI was checked for.
  [ "$(repo_git rev-parse --verify 'refs/heads/main^{commit}' 2>/dev/null)" = "$tip" ] \
    || stop "main moved during the check, not yet"
  repo_git merge-base --is-ancestor "$deployed" "$tip" 2>/dev/null \
    || stop "deployed version is not behind main, needs a manual deploy"
  require_unchanged "$deployed" "$tip" "$MIGRATIONS" "migration batch, needs a manual deploy"
  # A deploy replaces the host's scripts and app.env, and a rollback restores images only, so a person ships these.
  require_unchanged "$deployed" "$tip" ops/aws/ "host scripts changed, needs a manual deploy"

  say "deploying ${deployed:0:7} -> $short"
  is_dry_run && return 0
  deploy_commit "$tip" "$short"
}

# Everything runs from a function read in full first, because the deploy replaces this file while it runs.
main "$@"
exit 0
