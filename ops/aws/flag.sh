#!/bin/bash
# Turns one feature flag on or off and restarts the API. Run as root on the API host: flag.sh NAME_ENABLED=true|false
# It exists so a flag change never needs the secrets file opened by hand. It never prints a line from that file.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy-lib.sh
. "$here/deploy-lib.sh"

# The message never repeats the argument: someone may paste a secret here by mistake.
usage() {
  echo "usage: sudo flag.sh NAME_ENABLED=true|false" >&2
  exit 2
}

require_root
# Byte-wise ranges, so lowercase letters cannot slip into [A-Z] under another locale.
LC_ALL=C
[ "$#" = 1 ] || usage
[[ $1 =~ ^[A-Z][A-Z0-9_]*_ENABLED=(true|false)$ ]] || usage
name=${1%%=*}
value=${1#*=}

if [ ! -f "$SECRETS" ]; then
  echo "Database not connected yet. Run: sudo $APP_DIR/local-db.sh (local database) or sudo $APP_DIR/connect-db.sh (hosted database)" >&2
  exit 1
fi
# A mistyped name would otherwise be added silently and change nothing.
if ! grep -q "^$name=" "$SECRETS" && ! grep -rqwF -- "$name" "$APP_DIR/src/src" 2>/dev/null; then
  echo "Unknown flag: $name is not used by the deployed code. Nothing changed." >&2
  exit 1
fi
if [ "$(grep -c "^$name=" "$SECRETS" || true)" -gt 1 ]; then
  echo "$name is set more than once in the secrets file. Nothing changed." >&2
  exit 1
fi

take_lock
backup="$SECRETS.bak-$(date -u +%Y%m%dT%H%M%SZ)-flag"

# Runs in a subshell so the private umask does not reach start.sh.
(
  umask 077
  run cp -p "$SECRETS" "$backup"
  if is_dry_run; then
    echo "+ set $name=$value in $SECRETS"
  else
    # awk ends every line with a newline, so an appended flag cannot join a last line that had none.
    awk -v name="$name" -v value="$value" '
      index($0, name "=") == 1 { print name "=" value; found = 1; next }
      { print }
      END { if (!found) print name "=" value }
    ' "$SECRETS" > "$SECRETS.new"
    chmod 600 "$SECRETS.new"
    mv "$SECRETS.new" "$SECRETS"
  fi
)

completed=0
finish() {
  set +e
  print_timings
  if [ "$completed" != 1 ]; then
    echo "The flag change failed. Restore: sudo cp -p $backup $SECRETS && sudo $APP_DIR/start.sh" >&2
    exit 1
  fi
}
trap finish EXIT

phase start do_start
phase smoke do_smoke
completed=1
echo "Set $name=$value."
