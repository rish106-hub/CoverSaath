#!/bin/bash
# Applies the database migrations from the freshly built API image, then validates the schema. Run as root after
# `docker build -t coversaath-api .` and before start.sh: sudo /opt/coversaath/migrate.sh
# Why a separate step: /api/v1/ready answers 503 while any shipped migration is unapplied, so start.sh and smoke.sh
# fail on new code until this has run (#645). It is not part of start.sh on purpose: coversaath.service runs start.sh
# at every boot, and a migration must only run as a deliberate deploy step.
# Safe to run again: applied migrations are skipped. It reads the secrets file and never rewrites it (local-db.sh does).
# deploy-lib.sh passes IMAGE=coversaath-api:next, so migrations run before that image replaces the live one.
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/coversaath}
SECRETS=${SECRETS:-/etc/coversaath/secrets.env}
IMAGE=${IMAGE:-coversaath-api}

[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
if [ ! -f "$SECRETS" ]; then
  echo "Database not connected yet. Run: sudo $APP_DIR/local-db.sh (local database) or sudo $APP_DIR/connect-db.sh (hosted database)" >&2
  exit 1
fi

# Same network rule as start.sh: a database on this host's loopback is reached over the host network.
network=()
grep -q '@127.0.0.1:5432/' "$SECRETS" && network=(--network host)

echo "Applying migrations..."
docker run --rm ${network[@]+"${network[@]}"} --env-file "$APP_DIR/app.env" --env-file "$SECRETS" \
  -v "$APP_DIR/init-db.mjs:/app/ops-init-db.mjs:ro" \
  --entrypoint node "$IMAGE" /app/ops-init-db.mjs
echo "Migrations done."
