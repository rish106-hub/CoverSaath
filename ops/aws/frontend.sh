#!/bin/bash
# Starts the Knowvia Frontend app on the EC2 trial host, next to the API. Run as root:
#   sudo /opt/coversaath/frontend.sh
# The BFF calls the API on loopback (http://127.0.0.1:8080), so no backend secret or host list changes. The session
# cookie secret is generated here once; the bootstrap token is read from the API's own secrets file. Safe to run again.
set -euo pipefail

ENV_DIR=/etc/coversaath
SECRETS=$ENV_DIR/secrets.env
WEB_ENV=$ENV_DIR/frontend.env
IMAGE=coversaath-web

[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
[ -f "$SECRETS" ] || { echo "Set up the API database first (local-db.sh or connect-db.sh)." >&2; exit 1; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "Build the $IMAGE image first (docs/reference/runbooks/aws-ec2.md)." >&2; exit 1; }
umask 077

cookie_secret=$(grep '^SESSION_COOKIE_SECRET=' "$WEB_ENV" 2>/dev/null | cut -d= -f2- || true)
[ -n "$cookie_secret" ] || cookie_secret=$(openssl rand -hex 32)
{
  printf 'KNOWVIA_API_URL=http://127.0.0.1:8080\n'
  grep '^KNOWVIA_BOOTSTRAP_TOKEN=' "$SECRETS"
  printf 'SESSION_COOKIE_SECRET=%s\n' "$cookie_secret"
  # Google sign-in: keys live in the API secrets file; without these lines every run wiped them (2026-12-19).
  grep -E '^(GOOGLE_CLIENT_(ID|SECRET)|KNOWVIA_IDENTITY_TOKEN)=' "$SECRETS" || true
  printf 'NEXT_PUBLIC_GOOGLE_SIGNIN=1\n'
  printf 'APP_ORIGIN=https://app.13-236-62-19.sslip.io\n'
} > "$WEB_ENV.tmp"
mv "$WEB_ENV.tmp" "$WEB_ENV"

docker rm -f coversaath-web >/dev/null 2>&1 || true
docker run -d --name coversaath-web --restart unless-stopped --network host \
  --env-file "$WEB_ENV" --log-opt max-size=10m --log-opt max-file=3 "$IMAGE" >/dev/null

for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:3200/ || true)
  [ "$code" = 200 ] && { echo "Frontend up on loopback (200)."; exit 0; }
  sleep 2
done
echo "Frontend not answering. Check: sudo docker logs --tail 50 coversaath-web"
exit 1
