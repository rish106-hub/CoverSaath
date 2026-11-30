#!/bin/bash
# Starts the FSS API, its handoff/webhook worker and the HTTPS proxy on the FSS EC2 host (ADR 0043). Run as root.
# Safe to run again; fss.service runs it at boot. Secrets live only in /etc/fss/secrets.env (root only).
set -euo pipefail
APP_DIR=/opt/fss
SECRETS=/etc/fss/secrets.env
IMAGE=fss-api
[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
[ -f "$SECRETS" ] || { echo "Missing $SECRETS." >&2; exit 1; }

token=$(curl -sf -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
ip=$(curl -sf -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)
host="${ip//./-}.sslip.io"
# Hardened proxy config, rendered at every boot so a boot cannot undo hardening. PRINT_CADDYFILE_ONLY=1 prints it
# and exits before any write or docker command (used to prove this script equals the file on the host).
render_caddyfile() {
  cat <<EOF
# Rendered by ops/aws/fss/fss-start.sh at every boot; edit the script, not this file.
{
	# Admin API off: nothing needs runtime config changes; apply edits with a container restart.
	admin off
}

$host {
	# The admin page is for the owner only; hide it from the public internet.
	@admin path /admin /admin/*
	handle @admin {
		respond 404
	}

	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		-Server
	}

	handle {
		reverse_proxy 127.0.0.1:8080
	}
}
EOF
}

if [ "${PRINT_CADDYFILE_ONLY:-}" = 1 ]; then
  render_caddyfile
  exit 0
fi
render_caddyfile > "$APP_DIR/Caddyfile"
chmod 644 "$APP_DIR/Caddyfile"
docker rm -f fss-caddy >/dev/null 2>&1 || true
docker run -d --name fss-caddy --restart unless-stopped --network host --log-opt max-size=10m --log-opt max-file=3 \
  -v "$APP_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" -v caddy_data:/data -v caddy_config:/config caddy:2-alpine >/dev/null

common=(--restart unless-stopped --network host --env-file "$SECRETS" -e NODE_ENV=production -e HOST=127.0.0.1 -e PORT=8080
  --log-opt max-size=10m --log-opt max-file=3)
docker rm -f fss-api fss-worker >/dev/null 2>&1 || true
docker run -d --name fss-api "${common[@]}" "$IMAGE" >/dev/null
# Same loop as the old Fly worker process group: one pass, then a 5 second pause.
docker run -d --name fss-worker "${common[@]}" -e HANDOFF_WORKER_ENABLED=true -e WEBHOOK_DELIVERY_ENABLED=true "$IMAGE" \
  sh -c 'while true; do node --import tsx/esm apps/worker/src/worker.ts; sleep 5; done' >/dev/null

for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:8080/healthz || true)
  [ "$code" = 200 ] && { echo "FSS up: https://$host"; exit 0; }
  sleep 2
done
echo "FSS not healthy. Check: sudo docker logs --tail 50 fss-api"; exit 1
