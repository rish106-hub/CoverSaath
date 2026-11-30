#!/bin/bash
# Starts the HTTPS proxy and, once the database is connected, the API on one EC2 host (ADR 0043).
# Run as root. Safe to run again; coversaath.service runs it at every boot because the public address
# changes after a stop and start.
set -euo pipefail

APP_DIR=/opt/coversaath
SECRETS=/etc/coversaath/secrets.env
IMAGE=coversaath-api
CADDY_IMAGE=caddy:2-alpine

public_hostname() {
  local token ip
  token=$(curl -sf -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
  ip=$(curl -sf -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)
  printf '%s.sslip.io' "${ip//./-}"
}

host=$(public_hostname)

# The API on the bare name; the frontend app (frontend.sh, loopback port 3200) on app.<name>. The frontend container
# restarts by itself through Docker, so this script only routes to it.
# Hardened proxy config, rendered at every boot so a boot cannot undo hardening. PRINT_CADDYFILE_ONLY=1 prints it
# and exits before any write or docker command (used to prove this script equals the file on the host).
render_caddyfile() {
  cat <<EOF
# Rendered by ops/aws/start.sh at every boot; edit the script, not this file.
{
	# Admin API off: nothing needs runtime config changes; apply edits with a container restart.
	admin off
}

$host {
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		X-Frame-Options DENY
		-Server
	}

	reverse_proxy 127.0.0.1:8080
}
app.$host {
	reverse_proxy 127.0.0.1:3200
}
EOF
}

if [ "${PRINT_CADDYFILE_ONLY:-}" = 1 ]; then
  render_caddyfile
  exit 0
fi
render_caddyfile > "$APP_DIR/Caddyfile"
chmod 644 "$APP_DIR/Caddyfile"
docker rm -f coversaath-caddy >/dev/null 2>&1 || true
docker run -d --name coversaath-caddy --restart unless-stopped --network host \
  --log-opt max-size=10m --log-opt max-file=3 \
  -v "$APP_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" -v caddy_data:/data -v caddy_config:/config \
  "$CADDY_IMAGE" >/dev/null
echo "Public address: https://$host (app: https://app.$host)"

if [ ! -f "$SECRETS" ]; then
  echo "Database not connected yet. Run: sudo $APP_DIR/connect-db.sh"
  exit 0
fi

# The port is published on loopback only: the proxy is the single public entry.
# With a local database (local-db.sh) the API uses the host network to reach it on loopback; HOST=127.0.0.1 from the
# secrets file keeps it off public interfaces. Otherwise it publishes its port on loopback only.
network=(-p 127.0.0.1:8080:8080)
grep -q '@127.0.0.1:5432/' "$SECRETS" && network=(--network host)
docker rm -f coversaath-api >/dev/null 2>&1 || true
docker run -d --name coversaath-api --restart unless-stopped "${network[@]}" \
  --env-file "$APP_DIR/app.env" --env-file "$SECRETS" -e "PUBLIC_HOSTS=$host" \
  --log-opt max-size=10m --log-opt max-file=3 "$IMAGE" >/dev/null

echo "Waiting for the API to be ready (up to 4 minutes)..."
body=""
for _ in $(seq 1 48); do
  body=$(curl -s -m 5 -H "Host: $host" http://127.0.0.1:8080/api/v1/ready || true)
  if grep -Eq '"status": ?"ready"' <<<"$body"; then
    echo "$body"
    exit 0
  fi
  sleep 5
done
echo "Not ready. Last answer: ${body:-none}"
echo "Check: sudo docker logs --tail 50 coversaath-api"
exit 1
