#!/bin/bash
# One-command production deploy, run on a laptop: bash ops/aws/deploy.sh (DRY_RUN=1 only prints).
# It ships the committed HEAD of a clean checkout to the API host and runs host-deploy.sh there, so that nobody types
# the deploy steps by hand. A commit without a green CI run on main is refused.
set -euo pipefail

if [ "$#" != 0 ]; then
  echo "usage: bash ops/aws/deploy.sh   (env: DRY_RUN=1, DEPLOY_HOST, DEPLOY_WITHOUT_GREEN_CI=1)" >&2
  exit 2
fi
host=${DEPLOY_HOST:-coversaath-syd}

refuse() {
  echo "Refusing to deploy: $1" >&2
  exit 1
}

root=$(git rev-parse --show-toplevel)
cd "$root"
# shellcheck source=deploy-lib.sh
. "$root/ops/aws/deploy-lib.sh"
changes=$(git status --porcelain)
[ -z "$changes" ] || refuse "the working tree has uncommitted changes."
if [ "${DRY_RUN:-}" = 1 ]; then
  echo "+ git fetch --quiet origin main"
else
  git fetch --quiet origin main
fi
git merge-base --is-ancestor HEAD origin/main || refuse "HEAD is not on origin/main."

sha=$(git rev-parse HEAD)
short=$(git rev-parse --short HEAD)
echo "Deploying $short $(git log -1 --format=%s)"
ahead=$(git rev-list --count HEAD..origin/main)
[ "$ahead" = 0 ] || echo "Note: origin/main is $ahead commits ahead."

if [ "${DRY_RUN:-}" = 1 ]; then
  echo "+ check that CI is green for $sha"
else
  ci=$(ci_state "$sha")
  if [ "$ci" != green ]; then
    # Only the exact value 1 overrides, for an emergency such as GitHub itself being down.
    [ "${DEPLOY_WITHOUT_GREEN_CI:-}" = 1 ] \
      || refuse "CI is $ci for $short. Wait for a green run on main, or set DEPLOY_WITHOUT_GREEN_CI=1 in an emergency."
    echo "WARNING: deploying $short although CI is $ci." >&2
  fi
fi

# A fresh directory per deploy, so files deleted in git do not stay on the host.
in=/opt/coversaath/src.in-$(date -u +%Y%m%d%H%M%S)-$short
unpack="sudo mkdir -p $in && sudo tar -xzf - -C $in"
remote="sudo bash $in/ops/aws/host-deploy.sh $in $sha"

# One shared connection: each new one costs about 4 s.
ssh_options() {
  opts=(-o ControlMaster=auto -o "ControlPath=$1/s" -o ControlPersist=60 -o ConnectTimeout=15 -o ServerAliveInterval=15)
}

if [ "${DRY_RUN:-}" = 1 ]; then
  ssh_options /tmp/cs-deploy.XXXXXX
  echo "+ git archive --format=tar.gz HEAD | ssh ${opts[*]} $host \"$unpack\""
  echo "+ ssh -n ${opts[*]} $host \"$remote\""
  DRY_RUN=1 bash ops/aws/host-deploy.sh "$in" "$sha"
  exit 0
fi

ctl=$(mktemp -d /tmp/cs-deploy.XXXXXX)
ssh_options "$ctl"
close_connection() {
  ssh "${opts[@]}" -O exit "$host" >/dev/null 2>&1 || true
  rm -rf "$ctl"
}
trap close_connection EXIT

started=$(date +%s)
if ! git archive --format=tar.gz HEAD | ssh "${opts[@]}" "$host" "$unpack"; then
  echo "Production still runs the old image." >&2
  exit 1
fi
echo "Shipped in $(($(date +%s) - started)) s"

status=0
ssh -n "${opts[@]}" "$host" "$remote" || status=$?
case $status in
  3) echo "Roll back: ssh $host sudo /opt/coversaath/rollback.sh" >&2 ;;
  255)
    echo "Lost the connection. The deploy goes on on the host." >&2
    echo "See how it ended: ssh $host sudo tail -n 40 /opt/coversaath/last-deploy.log" >&2
    echo "It worked when the last line is: Deployed ${sha:0:7}." >&2
    ;;
esac
exit "$status"
