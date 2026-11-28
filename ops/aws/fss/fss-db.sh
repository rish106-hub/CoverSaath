#!/bin/bash
# Starts PostgreSQL 17 for the FSS (insurance-data-api) on its own EC2 host, published on loopback only (ADR 0043).
# Run as root. Safe to run again: keeps the data volume and password.
set -euo pipefail
ENV_DIR=/etc/fss
PG_IMAGE=postgres:17-alpine
[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
umask 077
mkdir -p "$ENV_DIR"
[ -f "$ENV_DIR/pg-password" ] || openssl rand -hex 24 > "$ENV_DIR/pg-password"
pg_password=$(cat "$ENV_DIR/pg-password")
if ! docker ps --format '{{.Names}}' | grep -qx fss-db; then
  docker rm -f fss-db >/dev/null 2>&1 || true
  docker run -d --name fss-db --restart unless-stopped -p 127.0.0.1:5432:5432 \
    -e POSTGRES_USER=fss -e POSTGRES_PASSWORD="$pg_password" -e POSTGRES_DB=insurance_data \
    -v fss_pgdata:/var/lib/postgresql/data --log-opt max-size=10m --log-opt max-file=3 \
    "$PG_IMAGE" -c shared_buffers=128MB -c max_connections=50 >/dev/null
fi
for _ in $(seq 1 30); do docker exec fss-db pg_isready -q -U fss -d insurance_data && break; sleep 2; done
docker exec fss-db pg_isready -q -U fss -d insurance_data
echo "FSS database ready on 127.0.0.1:5432."
