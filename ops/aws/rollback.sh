#!/bin/bash
# Puts the previous API image back and restarts it. Run as root on the API host: rollback.sh [pre-tag]
# It exists so a bad deploy is undone with one command. It does not undo database migrations.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy-lib.sh
. "$here/deploy-lib.sh"

usage() {
  echo "usage: sudo rollback.sh [pre-<tag>]" >&2
  exit 2
}

LC_ALL=C
[ "$#" -le 1 ] || usage
if [ "$#" = 1 ]; then
  [[ $1 =~ ^pre-[A-Za-z0-9._-]+$ ]] || usage
fi

require_root
detach_self "$here/rollback.sh" "$@"
take_lock
tag=$(pick_rollback_tag "${1:-}")
require_older_rollback "$tag"
# Before any tag moves, while `latest` still names what is being left.
announce_rollback "$tag"

completed=0
finish() {
  set +e
  print_timings
  if [ "$completed" != 1 ]; then
    echo "Rollback failed. Check: sudo docker logs --tail 50 coversaath-api" >&2
    exit 1
  fi
}
trap finish EXIT

phase rollback do_rollback "$tag"
( record_rollback "$(image_revision "$IMAGE:$tag")" ) || echo "Could not record the rollback in $RELEASES_LOG." >&2
completed=1
echo "Rolled back to $IMAGE:$tag."
