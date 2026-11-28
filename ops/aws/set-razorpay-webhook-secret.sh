#!/bin/sh
# Asks for the Razorpay webhook secret with hidden input, stores it in the API secrets file and restarts the API.
# The secret is never echoed or logged.
set -eu
SECRETS=/etc/coversaath/secrets.env
printf 'Paste the Razorpay webhook secret (hidden), then Enter: '
stty -echo
read -r S
stty echo
echo
[ -n "$S" ] || { echo "empty, nothing changed"; exit 1; }
umask 077
cp -p "$SECRETS" "$SECRETS.before-webhook-$(date -u +%Y%m%dT%H%M%SZ)"
grep -v '^RAZORPAY_WEBHOOK_SECRET=' "$SECRETS" > "$SECRETS.new"
printf 'RAZORPAY_WEBHOOK_SECRET=%s\n' "$S" >> "$SECRETS.new"
chmod 600 "$SECRETS.new"
mv "$SECRETS.new" "$SECRETS"
echo "saved, restarting API..."
/opt/coversaath/start.sh | tail -1
