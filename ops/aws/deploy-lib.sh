#!/bin/bash
# Shared deploy logic, sourced on the API host by host-deploy.sh, rollback.sh, flag.sh and auto-deploy.sh, and on a
# laptop by deploy.sh for the CI check. Host steps and that check live here so there is one copy. Sourcing runs nothing.
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/coversaath}
SECRETS=${SECRETS:-/etc/coversaath/secrets.env}
LOCK_FILE=${LOCK_FILE:-/run/coversaath-deploy.lock}
UNIT_DIR=${UNIT_DIR:-/etc/systemd/system}
IMAGE=coversaath-api
SCANNER_IMAGE=coversaath-clamd
MARKER=$APP_DIR/deploy-unverified
DEPLOYED_SHA_FILE=$APP_DIR/DEPLOYED_SHA
# Commits that must never be deployed automatically again: they failed, or a person rolled away from them.
FAILED_FILE=${FAILED_FILE:-$APP_DIR/auto-deploy.failed}
# Not overridable: this is the repository whose CI verdict is trusted.
REPO=rish106-hub/CoverSaath

HOST_SCRIPTS=(start.sh migrate.sh connect-db.sh local-db.sh smoke.sh set-razorpay-webhook-secret.sh frontend.sh deploy-lib.sh host-deploy.sh rollback.sh flag.sh auto-deploy.sh)
HOST_FILES=(app.env init-db.mjs frontend.Dockerfile)

CURRENT_PHASE=""
# Set to 1 by host-deploy.sh when the commit being deployed is already live.
SAME_COMMIT=0
TIMING_ROWS=()
TIMING_TOTAL=0

is_dry_run() {
  [ "${DRY_RUN:-}" = 1 ]
}

# Every changing command goes through here, so a dry run can print it instead.
run() {
  if is_dry_run; then
    echo "+ $*"
    return 0
  fi
  "$@"
}

# Written through a temporary file so a reader never sees half a value.
write_line() {
  if is_dry_run; then
    echo "+ write $1"
    return 0
  fi
  printf '%s\n' "$2" > "$1.tmp"
  mv "$1.tmp" "$1"
}

require_root() {
  is_dry_run && return 0
  [ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
}

# The kernel drops the lock when the process ends, so a crash cannot leave it stuck.
take_lock() {
  [ "${DEPLOY_LOCK_HELD:-}" = 1 ] && return 0
  if is_dry_run; then
    echo "+ flock $LOCK_FILE"
    return 0
  fi
  exec 9>"$LOCK_FILE"
  flock -n 9 || { echo "Another deploy, rollback or flag change is running on this host." >&2; exit 75; }
  # Only after the lock, so a refused second run does not take the link away from the running one.
  if [ -n "${DEPLOY_LOG:-}" ]; then
    ln -sfn "$DEPLOY_LOG" "$APP_DIR/last-deploy.log"
  fi
}

# Runs a script again as a systemd unit, follows its log and exits with its status. Without this a lost ssh connection
# cuts a deploy: the next line of output fails once sshd closes the session, and SIGPIPE ends the script mid-phase.
# Returns at once when there is nothing to protect: a dry run, already inside the unit, or called by the automatic
# deploy (which holds the lock and already runs under systemd).
detach_self() {
  local script=$1 dir stamp log tail_pid status=0 logs
  shift
  if is_dry_run || [ "${DETACHED:-}" = 1 ] || [ "${DEPLOY_LOCK_HELD:-}" = 1 ]; then
    return 0
  fi
  dir=$APP_DIR/deploy-logs
  mkdir -p "$dir"
  chmod 750 "$dir"
  stamp=$(date -u +%Y%m%d%H%M%S)-$$
  log=$dir/$stamp.log
  : > "$log"
  chmod 640 "$log"
  # Names start with the UTC time, so the glob lists the oldest first.
  logs=("$dir"/*.log)
  while [ "${#logs[@]}" -gt 10 ]; do
    rm -f "${logs[0]}"
    logs=("${logs[@]:1}")
  done
  tail -n +1 -f "$log" &
  tail_pid=$!
  systemd-run --quiet --collect --wait --unit="coversaath-deploy-$stamp" \
    --property="StandardOutput=append:$log" --property="StandardError=append:$log" \
    --setenv=HOME=/root --setenv=DETACHED=1 --setenv="DEPLOY_LOG=$log" /bin/bash "$script" "$@" || status=$?
  # Time for the follower to print the last lines.
  sleep 1
  kill "$tail_pid" 2>/dev/null || true
  wait "$tail_pid" 2>/dev/null || true
  exit "$status"
}

# Call this as a plain command, never inside `if`, `||` or `&&`: bash switches `set -e` off there, also inside the
# subshell, and a half-failed phase would be reported as ok.
phase() {
  local name=$1 started seconds status result=ok
  shift
  # shellcheck disable=SC2034 # read by host-deploy.sh, which sources this file
  CURRENT_PHASE=$name
  echo "== $name"
  started=$(date +%s)
  set +e
  ( set -e; "$@" )
  status=$?
  set -e
  seconds=$(($(date +%s) - started))
  [ "$status" = 0 ] || result=FAILED
  TIMING_ROWS+=("$(printf '%-7s %-9s %s' "$name" "$seconds" "$result")")
  TIMING_TOTAL=$((TIMING_TOTAL + seconds))
  return "$status"
}

print_timings() {
  local row
  printf '%-7s %-9s %s\n' Phase Seconds Result
  for row in ${TIMING_ROWS[@]+"${TIMING_ROWS[@]}"}; do
    echo "$row"
  done
  printf '%-7s %s\n' total "$TIMING_TOTAL"
}

# Built as :next, so a failed build or migration leaves `latest`, which a reboot starts, untouched.
do_build() {
  # The scanner image is tagged on its own so start.sh can run it; its layers are reused by the API build below.
  run docker build --target scanner -t "$SCANNER_IMAGE:next" "$1"
  run docker build -t "$IMAGE:next" --label "org.opencontainers.image.revision=$2" "$1"
}

do_install() {
  local src=$1 name
  for name in "${HOST_SCRIPTS[@]}"; do
    run install -m 755 "$src/ops/aws/$name" "$APP_DIR/"
  done
  for name in "${HOST_FILES[@]}"; do
    run install -m 644 "$src/ops/aws/$name" "$APP_DIR/"
  done
  run install -m 644 "$src/ops/aws/coversaath.service" "$UNIT_DIR/"
  run systemctl daemon-reload
  run systemctl enable coversaath.service
  # Replaced whole, so files deleted in git do not stay on the host.
  run rm -rf "$APP_DIR/src"
  run mv "$src" "$APP_DIR/src"
}

do_migrate() {
  run env "IMAGE=$IMAGE:next" "$APP_DIR/migrate.sh"
}

# Prints the rollback tag of an earlier deploy that never passed its smoke test, or nothing. Never fails.
unproven_rollback_tag() {
  local kept
  [ -s "$MARKER" ] || return 0
  kept=$(cat "$MARKER")
  if docker image inspect "$IMAGE:$kept" >/dev/null 2>&1; then
    echo "$kept"
  fi
}

# True when this deploy puts the live, proven commit on the host again. Tagging `latest` for rollback would then replace
# the real older image with a copy of the live one. The image is asked too: the version file alone could be out of date.
# With no rollback image there is nothing to protect, so `latest` is tagged as usual: a rebuild of the same commit can
# still fail, and then the proven image is needed.
is_same_commit_redeploy() {
  local tags
  is_dry_run && return 1
  [ -f "$DEPLOYED_SHA_FILE" ] && [ "$(cat "$DEPLOYED_SHA_FILE")" = "$1" ] || return 1
  [ -z "$(unproven_rollback_tag)" ] || return 1
  [ "$(image_revision "$IMAGE:latest")" = "$1" ] || return 1
  # Stops the deploy: read as "no images", no answer from docker would lead to the older image being pruned.
  tags=$(rollback_tags) || { echo "Could not list the rollback images." >&2; exit 1; }
  [ -n "$tags" ]
}

# The marker names the rollback tag from the moment `latest` changes until a smoke test passes. Without it a second
# deploy after a bad one would tag the bad image for rollback and prune the good one.
do_switch() {
  local new_tag=$1 kept="" existing
  is_dry_run || kept=$(unproven_rollback_tag)
  if [ "$SAME_COMMIT" = 1 ]; then
    # The marker still has to exist until the smoke test passes. It names the newest existing rollback tag.
    existing=$(rollback_tags)
    existing=$(printf '%s\n' "$existing" | sort | tail -n 1)
    write_line "$MARKER" "$existing"
    echo "Same commit redeployed; rollback target unchanged"
  elif [ -n "$kept" ]; then
    echo "The last deploy never passed its smoke test; keeping rollback image $kept."
  else
    # A host from before the split has no scanner image yet. Tagged before the marker names this tag.
    if is_dry_run || docker image inspect "$SCANNER_IMAGE:latest" >/dev/null 2>&1; then
      run docker tag "$SCANNER_IMAGE:latest" "$SCANNER_IMAGE:$new_tag"
    fi
    run docker tag "$IMAGE:latest" "$IMAGE:$new_tag"
    write_line "$MARKER" "$new_tag"
  fi
  run docker tag "$SCANNER_IMAGE:next" "$SCANNER_IMAGE:latest"
  run docker tag "$IMAGE:next" "$IMAGE:latest"
  record_deployed_sha
}

# The commit an image was built from, or nothing. Never fails.
image_revision() {
  docker image inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$1" 2>/dev/null || true
}

# An image built by hand has no revision label. The file is then removed: an unknown version must not look known.
record_deployed_sha() {
  local label LC_ALL=C
  if is_dry_run; then
    echo "+ write $DEPLOYED_SHA_FILE"
    return 0
  fi
  label=$(image_revision "$IMAGE:latest")
  if [[ $label =~ ^[0-9a-f]{40}$ ]]; then
    write_line "$DEPLOYED_SHA_FILE" "$label"
  else
    rm -f "$DEPLOYED_SHA_FILE"
  fi
}

do_start() {
  run "$APP_DIR/start.sh"
}

do_smoke() {
  run "$APP_DIR/smoke.sh"
}

# One tag per line. Fails when docker cannot answer, so "no answer" is never read as "no images".
rollback_tags() {
  local image=${1:-$IMAGE} all tag
  all=$(docker image ls --format '{{.Tag}}' "$image") || return 1
  for tag in $all; do
    case $tag in
      pre-*) echo "$tag" ;;
    esac
  done
}

do_prune() {
  local keep="" tags tag
  if is_dry_run; then
    # A dry run wrote no marker and must not call docker.
    echo "+ docker rmi every $IMAGE:pre-* tag except the rollback tag"
    echo "+ docker rmi every $SCANNER_IMAGE:pre-* tag except the rollback tag"
  else
    [ -s "$MARKER" ] && keep=$(cat "$MARKER")
    if [ -z "$keep" ]; then
      echo "No rollback tag recorded in $MARKER; nothing removed." >&2
      return 1
    fi
    # The same commit again: this deploy made no rollback tag, so it removes none either.
    tags=""
    [ "$SAME_COMMIT" = 1 ] || tags=$(rollback_tags)
    for tag in $tags; do
      [ "$tag" = "$keep" ] || run docker rmi "$IMAGE:$tag"
    done
    # A running scanner can still use an old scanner image, so a refused removal is reported and does not fail the deploy.
    [ "$SAME_COMMIT" = 1 ] || tags=$(rollback_tags "$SCANNER_IMAGE")
    for tag in $tags; do
      [ "$tag" = "$keep" ] || run docker rmi "$SCANNER_IMAGE:$tag" \
        || echo "Could not remove $SCANNER_IMAGE:$tag; left in place." >&2
    done
  fi
  run docker rmi "$IMAGE:next"
  run docker rmi "$SCANNER_IMAGE:next" || echo "Could not remove $SCANNER_IMAGE:next; left in place." >&2
  run rm -f "$MARKER"
  # A cut upload leaves a partial source directory behind. The age limit spares one that is being filled now.
  run find "$APP_DIR" -maxdepth 1 -type d -name 'src.in-*' -mmin +60 -exec rm -rf {} +
}

# Prints the tag to roll back to. Read-only, so it also runs in a dry run.
pick_rollback_tag() {
  local tag=${1:-} tags
  if [ -z "$tag" ] && [ -s "$MARKER" ]; then
    tag=$(cat "$MARKER")
  fi
  if [ -z "$tag" ]; then
    tags=$(rollback_tags) || return 1
    if [ -z "$tags" ]; then
      echo "No rollback image ($IMAGE:pre-*) on this host." >&2
      return 1
    fi
    if [ "$(printf '%s\n' "$tags" | wc -l)" -gt 1 ]; then
      echo "Several rollback images:" >&2
      printf '%s\n' "$tags" >&2
      echo "Pass one of them as the argument." >&2
      return 1
    fi
    tag=$tags
  fi
  if ! docker image inspect "$IMAGE:$tag" >/dev/null 2>&1; then
    echo "No such image: $IMAGE:$tag" >&2
    return 1
  fi
  echo "$tag"
}

append_line() {
  printf '%s\n' "$2" >> "$1"
}

# Only a full commit id is recorded, once. The redirect sits inside append_line so a dry run does not perform it.
mark_failed_sha() {
  local sha=$1 LC_ALL=C
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || return 1
  if [ -f "$FAILED_FILE" ] && grep -qxF "$sha" "$FAILED_FILE"; then
    return 0
  fi
  run append_line "$FAILED_FILE" "$sha"
}

# Prints "green <run id>", red, pending, none or invalid for one commit from a saved GitHub workflow-runs answer. Only
# the newest push run on main of this repository's ci.yml counts, so a fork, a pull request or an older green run cannot
# vouch.
ci_verdict() {
  local verdict LC_ALL=C
  verdict=$(jq -r --arg sha "$2" --arg repo "$REPO" '
    if (.workflow_runs | type) != "array" then error("no runs list") else . end
    | [.workflow_runs[] | select(.head_sha == $sha and .event == "push" and .head_branch == "main"
        and .path == ".github/workflows/ci.yml" and .repository.full_name == $repo
        and .head_repository.full_name == $repo)]
    | if length == 0 then "none"
      else max_by(.id)
        | if .status != "completed" then "pending" elif .conclusion == "success" then "green \(.id)" else "red" end
      end' "$1" 2>/dev/null) || verdict=invalid
  # jq exits 0 and prints nothing for an empty file, so only the known answers pass. The id goes into a URL.
  if [[ $verdict =~ ^(green\ [0-9]+|red|pending|none)$ ]]; then
    echo "$verdict"
  else
    echo invalid
  fi
}

# Prints green when the job list of a run shows that the whole test suite ran and passed, else unproven. A green run
# alone does not say that tests ran: a run that skips every shard still concludes success.
ci_full_suite() {
  local proven
  proven=$(jq -r --arg sha "$2" '
    .jobs as $jobs
    | [$jobs[] | select(.name | test("^tests \\([0-9]+/[0-9]+\\)$"))] as $shards
    | [$shards[] | .name | capture("\\((?<index>[0-9]+)/(?<total>[0-9]+)\\)") | map_values(tonumber)] as $parts
    | ($jobs | type) == "array"
      and all($jobs[]; .head_sha == $sha)
      and .total_count == ($jobs | length)
      and ($shards | length) > 0
      and ([$parts[].total] | unique) == [$shards | length]
      and ([$parts[].index] | sort) == [range(1; ($shards | length) + 1)]
      and all($shards[]; .conclusion == "success")
      and ([$jobs[] | select(.name == "verify")] | length > 0 and all(.[]; .conclusion == "success"))
    ' "$1" 2>/dev/null) || proven=false
  if [ "$proven" = true ]; then
    echo green
  else
    echo unproven
  fi
}

# Saves one API answer of this repository to a file and prints ok, rate-limited or unreachable.
github_get() {
  local status
  # No -L: a redirect is not an answer about this repository.
  status=$(curl -sS --proto '=https' --max-time 20 --max-filesize 5000000 -o "$2" -w '%{http_code}' \
    -H 'User-Agent: coversaath-auto-deploy' -H 'Accept: application/vnd.github+json' -H 'Cache-Control: no-cache' \
    "https://api.github.com/repos/$REPO/$1" 2>/dev/null) || status=failed
  case $status in
    200) echo ok ;;
    403 | 429) echo rate-limited ;;
    *) echo unreachable ;;
  esac
}

# Asks GitHub for the CI result of one commit. Always prints one word and returns 0:
# green | red | pending | none | invalid | unproven | rate-limited | unreachable. Anything but green means "do not
# deploy". The body is a subshell so that its clean-up trap cannot replace the caller's EXIT trap.
ci_state() (
  sha=$1
  { command -v jq && command -v curl; } >/dev/null 2>&1 || { echo unreachable; exit 0; }
  answer=$(mktemp "${TMPDIR:-/tmp}/cs-ci.XXXXXX") || { echo unreachable; exit 0; }
  trap 'rm -f "$answer"' EXIT
  got=$(github_get "actions/workflows/ci.yml/runs?head_sha=$sha&event=push&branch=main&per_page=20" "$answer")
  [ "$got" = ok ] || { echo "$got"; exit 0; }
  verdict=$(ci_verdict "$answer" "$sha")
  case $verdict in
    "green "*) ;;
    *) echo "$verdict"; exit 0 ;;
  esac
  got=$(github_get "actions/runs/${verdict#green }/jobs?filter=latest&per_page=100" "$answer")
  [ "$got" = ok ] || { echo "$got"; exit 0; }
  ci_full_suite "$answer" "$sha"
  exit 0
)

# The commit the running API container was built from, or nothing when it is not running. Never fails.
running_revision() {
  docker inspect -f '{{ if .State.Running }}{{ index .Config.Labels "org.opencontainers.image.revision" }}{{ end }}' \
    coversaath-api 2>/dev/null || true
}

# Fails when the rollback image is the commit that already runs well, so a rollback that changes nothing is not reported
# as done. Let through, because the restart may be what brings the API back: an unfinished deploy (marker present), a
# stopped API, and an API that fails the smoke test, as after a rollback that failed (which leaves no marker).
require_older_rollback() {
  local target LC_ALL=C
  [ -s "$MARKER" ] && return 0
  target=$(image_revision "$IMAGE:$1")
  [[ $target =~ ^[0-9a-f]{40}$ ]] || return 0
  [ "$(image_revision "$IMAGE:latest")" = "$target" ] && [ "$(running_revision)" = "$target" ] || return 0
  echo "The rollback image is the commit that already runs; checking whether it is healthy."
  run "$APP_DIR/smoke.sh" || return 0
  echo "Nothing to roll back to: $IMAGE:$1 is commit ${target:0:7}, which is already running and healthy. To go further back, deploy an older main commit." >&2
  return 1
}

# Never touches the database: applied migrations stay.
do_rollback() {
  # The commit being left is recorded so the next automatic deploy does not put it back. It is read from the images,
  # before any tag moves: the version file can be behind `latest` after a cut, and a repeated rollback must not record
  # the good commit it already restored. A failed record (full disk) is reported but never stops the rollback itself.
  local leaving target LC_ALL=C
  leaving=$(image_revision "$IMAGE:latest")
  target=$(image_revision "$IMAGE:$1")
  if [[ $leaving =~ ^[0-9a-f]{40}$ ]] && [ "$leaving" != "$target" ]; then
    mark_failed_sha "$leaving" || echo "Could not record the rolled back commit in $FAILED_FILE." >&2
  fi
  # An API image from before the split has no scanner tag and starts its own clamd.
  if docker image inspect "$SCANNER_IMAGE:$1" >/dev/null 2>&1; then
    run docker tag "$SCANNER_IMAGE:$1" "$SCANNER_IMAGE:latest"
  fi
  run docker tag "$IMAGE:$1" "$IMAGE:latest"
  record_deployed_sha
  do_start
  do_smoke
  run rm -f "$MARKER"
}
