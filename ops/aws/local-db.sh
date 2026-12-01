#!/bin/bash
# Gives the EC2 trial host its own PostgreSQL 17 with pgvector (migration 053) in a container on the same machine (ADR 0043), so the API runs
# without any external database secret. Lean MVO choice: no managed database cost, but no automatic backups;
# use connect-db.sh instead to move to Supabase. Run as root: sudo /opt/coversaath/local-db.sh
# Safe to run again: it keeps the existing data, password and encryption keys.
set -euo pipefail

APP_DIR=/opt/coversaath
ENV_DIR=/etc/coversaath
SECRETS=$ENV_DIR/secrets.env
# Same pinned image and C locale as CI and docs/reference/runbooks/local-postgres.md (schema validation requires the C collation).
PG_IMAGE=pgvector/pgvector:0.8.6-pg17@sha256:cf134a767f474095eeba57e0117be8e568e011a63f33fbf252f14c9b760f8e6f

[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
umask 077
mkdir -p "$ENV_DIR"

if [ -f "$SECRETS" ] && ! grep -q '@127.0.0.1:5432/' "$SECRETS"; then
  echo "This host already uses another database (connect-db.sh). Nothing changed." >&2
  exit 1
fi

if [ ! -f "$ENV_DIR/pg-password" ]; then
  openssl rand -hex 24 > "$ENV_DIR/pg-password"
fi
pg_password=$(cat "$ENV_DIR/pg-password")

# Published on loopback only: the database is never reachable from outside this machine, and the API (host network)
# reaches it at 127.0.0.1, where the pool allows plain TCP. Small memory settings leave room for clamd (about 1.2 GB)
# on a 2 GB host.
if ! docker ps --format '{{.Names}}' | grep -qx coversaath-db; then
  docker rm -f coversaath-db >/dev/null 2>&1 || true
  docker run -d --name coversaath-db --restart unless-stopped -p 127.0.0.1:5432:5432 \
    -e POSTGRES_USER=coversaath -e POSTGRES_PASSWORD="$pg_password" -e POSTGRES_DB=postgres \
    -e 'POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C' \
    -v coversaath_pgdata:/var/lib/postgresql/data \
    --log-opt max-size=10m --log-opt max-file=3 \
    "$PG_IMAGE" -c shared_buffers=64MB -c max_connections=40 -c work_mem=4MB >/dev/null
fi

echo "Waiting for PostgreSQL..."
for _ in $(seq 1 30); do
  docker exec coversaath-db pg_isready -q -U coversaath && break
  sleep 2
done

tmp=$(mktemp "$ENV_DIR/secrets.XXXXXX")
trap 'rm -f "$tmp"' EXIT
if [ -f "$SECRETS" ]; then
  # Keep the existing keys: new keys could not read data sealed with the old ones.
  grep -v -e '^DATABASE_URL=' -e '^DATABASE_SSL_CA_PATH=' -e '^HOST=' "$SECRETS" > "$tmp"
else
  {
    printf 'DOCUMENT_ENCRYPTION_KEY_BASE64=%s\n' "$(openssl rand -base64 32)"
    printf 'DATA_ENCRYPTION_KEY_BASE64=%s\n' "$(openssl rand -base64 32)"
    printf 'KNOWVIA_BOOTSTRAP_TOKEN=%s\n' "$(openssl rand -hex 32)"
  } > "$tmp"
fi
# The database is on loopback, so no TLS CA: the empty value overrides the Supabase CA path in app.env. The API then
# runs on the host network (start.sh), so it listens on loopback only and the proxy stays the single public entry.
printf 'DATABASE_URL=postgresql://coversaath:%s@127.0.0.1:5432/coversaath_aws\n' "$pg_password" >> "$tmp"
printf 'DATABASE_SSL_CA_PATH=\nHOST=127.0.0.1\n' >> "$tmp"

echo "Creating tables..."
docker run --rm --network host --env-file "$APP_DIR/app.env" --env-file "$tmp" \
  -v "$APP_DIR/init-db.mjs:/app/ops-init-db.mjs:ro" \
  --entrypoint node coversaath-api /app/ops-init-db.mjs

mv "$tmp" "$SECRETS"
trap - EXIT
echo "Saved. The keys are in $SECRETS (root only)."

exec "$APP_DIR/start.sh"
