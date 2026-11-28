#!/bin/sh
# Points a laptop env file's S3 settings at the AWS document bucket and flags any
# setting that still names a retired provider (Fly, Supabase, Cloudflare R2).
# Run it yourself on the laptop:  sh ops/aws/local-env-to-aws.sh <env-file> [--s3]
# It prints setting names only, never values. --s3 rewrites the S3_* lines (backup kept).
set -eu
FILE=${1:?usage: local-env-to-aws.sh <env-file> [--s3]}
[ -f "$FILE" ] || { echo "no such file: $FILE"; exit 1; }

echo "Settings in $FILE that still name a retired provider:"
found=0
for name in $(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$FILE" | grep -iE 'fly\.dev|fly\.io|flycast|supabase|r2\.cloudflarestorage|cloudflare' | cut -d= -f1); do
  echo "  $name"; found=1
done
[ "$found" = 1 ] || echo "  none"

if [ "${2:-}" = "--s3" ]; then
  cp -p "$FILE" "$FILE.bak-$(date +%Y%m%d%H%M%S)"
  tmp="$FILE.tmp.$$"
  grep -v -E '^S3_(ENDPOINT|BUCKET|REGION|ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|CREDENTIALS)=' "$FILE" > "$tmp" || true
  {
    echo 'S3_ENDPOINT=https://s3.ap-southeast-2.amazonaws.com'
    echo 'S3_BUCKET=coversaath-fss-docs-659817810072-apse2'
    echo 'S3_REGION=ap-southeast-2'
  } >> "$tmp"
  mv "$tmp" "$FILE"
  echo "S3 settings now point at AWS. Keys are not stored: before a run, use"
  echo '  aws login && eval "$(aws configure export-credentials --format env)" \'
  echo '    && export S3_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY S3_SESSION_TOKEN=$AWS_SESSION_TOKEN'
fi

echo "A local DATABASE_URL stays on a local PostgreSQL. Never point it at production."
