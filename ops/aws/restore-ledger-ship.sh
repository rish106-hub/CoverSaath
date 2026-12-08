#!/bin/sh
# Ships the erasure restore-ledger outbox to the private S3 bucket. Run as root by restore-ledger-ship.timer.
# Usage: restore-ledger-ship.sh <db-container> <db-user> <database>
#   API host: restore-ledger-ship.sh coversaath-db coversaath coversaath_aws
# Why: a backup restore must not bring erased households back. Each row holds a keyed hash, never an id or text.
# A row is deleted from the database only after its upload succeeded. The host role may only put under erasure-ledger/api/.
set -eu
container="$1"; user="$2"; database="$3"
bucket="${BACKUP_BUCKET:-coversaath-data-659817810072-apse2}"
shipped=0; failed=0

rows=$(docker exec "$container" psql -U "$user" -d "$database" -At -F '|' \
  -c "SELECT id, kind, id_hash, reason, occurred_at FROM erasure_restore_outbox ORDER BY occurred_at, id LIMIT 500" </dev/null)

matches() { printf '%s' "$2" | grep -Eq "$1"; }

# Here-document, not a pipe, so the counters survive the loop.
while IFS='|' read -r id kind hash reason at; do
  [ -n "$id" ] || continue
  if ! matches '^rledger-[0-9a-f-]{36}$' "$id" || ! matches '^[a-z_]{1,20}$' "$kind" || ! matches '^[0-9a-f]{64}$' "$hash" \
    || ! matches '^(data_subject_request|retention_expired)$' "$reason" || ! matches '^[0-9T:.Z+-]{10,40}$' "$at"; then
    echo "restore-ledger: skipped a row that failed validation" >&2
    failed=$((failed + 1)); continue
  fi
  if printf '{"v":1,"kind":"%s","idHash":"%s","reason":"%s","at":"%s"}\n' "$kind" "$hash" "$reason" "$at" \
    | aws s3 cp - "s3://$bucket/erasure-ledger/api/$id.json" --only-show-errors --content-type application/json; then
    docker exec "$container" psql -U "$user" -d "$database" -c "DELETE FROM erasure_restore_outbox WHERE id = '$id'" </dev/null >/dev/null
    shipped=$((shipped + 1))
  else
    failed=$((failed + 1))
  fi
done <<EOF_ROWS
$rows
EOF_ROWS

echo "restore-ledger ok: shipped=$shipped failed=$failed"
[ "$failed" -eq 0 ]
