#!/bin/sh
# Nightly database backup to the private S3 bucket (ADR 0043 addendum A6). Run as root by db-backup.timer.
# Usage: db-backup.sh <db-container> <db-user> <database> <s3-prefix>
#   API host: db-backup.sh coversaath-db coversaath coversaath_aws api
#   FSS host: db-backup.sh fss-db fss insurance_data fss
# The dump holds sealed columns as ciphertext; the encryption keys are NOT in the bucket (see runbook, "Back up the keys").
# The host role can put but not delete objects; a bucket lifecycle rule expires old backups.
set -eu
container="$1"; user="$2"; database="$3"; prefix="$4"
bucket="${BACKUP_BUCKET:-coversaath-data-659817810072-apse2}"
stamp="$(date -u +%Y-%m-%dT%H%MZ)"
dir=/var/backups/coversaath
mkdir -p "$dir"; chmod 700 "$dir"
file="$dir/$prefix-$database-$stamp.dump"
docker exec "$container" pg_dump -U "$user" -Fc --no-owner --no-privileges "$database" > "$file"
# A dump under 1 KB means pg_dump wrote nothing useful; fail loudly instead of uploading it.
[ "$(stat -c %s "$file")" -gt 1024 ] || { echo "backup too small: $file" >&2; exit 1; }
aws s3 cp "$file" "s3://$bucket/backups/daily/$prefix/$(basename "$file")" --only-show-errors
# Keep only the newest local copy so the disk does not fill.
ls -1t "$dir"/"$prefix"-*.dump | tail -n +2 | xargs -r rm -f
echo "backup ok: s3://$bucket/backups/daily/$prefix/$(basename "$file")"
