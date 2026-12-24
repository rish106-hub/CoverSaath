#!/bin/bash
# Starts the HTTPS proxy and, once the database is connected, the virus scanner and the API on one EC2 host.
# Run as root. Safe to run again; coversaath.service runs it at every boot because the public address
# changes after a stop and start.
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/coversaath}
SECRETS=${SECRETS:-/etc/coversaath/secrets.env}
IMAGE=coversaath-api
SCANNER_IMAGE=coversaath-clamd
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

# clamd runs in its own container only when the API can reach it on the host's loopback and the API image knows not to
# start a second one. An older image (after a rollback) has no label and listens on the same port itself.
scanner_id=$(docker image inspect -f '{{.Id}}' "$SCANNER_IMAGE:latest" 2>/dev/null) || scanner_id=""
external_label=$(docker image inspect -f '{{ index .Config.Labels "coversaath.external-clamd" }}' "$IMAGE" 2>/dev/null) || external_label=""
scanner_env=()
if [ "${network[*]}" = "--network host" ] && [ -n "$scanner_id" ] && [ "$external_label" = 1 ] \
  && grep -qx 'DOCUMENT_SCAN_MODE=clamd' "$APP_DIR/app.env"; then
  scanner_env=(-e CLAMD_IN_CONTAINER=false)
  # Kept when it already runs this image: replacing it means loading the signatures again.
  scanner_state=$(docker container inspect -f '{{.State.Running}} {{.Image}}' coversaath-clamd 2>/dev/null) || scanner_state=""
  if [ "$scanner_state" != "true $scanner_id" ]; then
    docker rm -f coversaath-clamd >/dev/null 2>&1 || true
    docker run -d --name coversaath-clamd --restart unless-stopped --network host \
      --log-opt max-size=10m --log-opt max-file=3 "$SCANNER_IMAGE" >/dev/null
  fi
else
  docker rm -f coversaath-clamd >/dev/null 2>&1 || true
fi

# The ${array[@]+...} form lets an empty array pass `set -u` on bash 3.2.
docker run -d --name coversaath-api --restart unless-stopped "${network[@]}" ${scanner_env[@]+"${scanner_env[@]}"} \
  --env-file "$APP_DIR/app.env" --env-file "$SECRETS" -e "PUBLIC_HOSTS=$host" \
  --log-opt max-size=10m --log-opt max-file=3 "$IMAGE" >/dev/null

echo "Waiting for the API to be ready (up to 4 minutes)..."
body=""
deadline=$((SECONDS + 240))
while [ "$SECONDS" -lt "$deadline" ]; do
  body=$(curl -s -m 5 -H "Host: $host" http://127.0.0.1:8080/api/v1/ready || true)
  if grep -Eq '"status": ?"ready"' <<<"$body"; then
    echo "$body"
    exit 0
  fi
  sleep 1
done
echo "Not ready. Last answer: ${body:-none}"
echo "Check: sudo docker logs --tail 50 coversaath-api"
exit 1
