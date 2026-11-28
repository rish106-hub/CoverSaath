#!/bin/bash
# Connects the EC2 host to its own database (ADR 0043). The owner runs it in a real terminal:
#   ssh -t coversaath sudo /opt/coversaath/connect-db.sh
# It asks for the connection string and password with hidden input, creates the encryption keys on the
# first run, applies the schema, saves the secrets for root only and starts the API. It always targets
# the database coversaath_aws, so the database of any other deployment is never touched.
set -euo pipefail

APP_DIR=/opt/coversaath
ENV_DIR=/etc/coversaath
SECRETS=$ENV_DIR/secrets.env

[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
[ -t 0 ] || { echo "Run in a real terminal (ssh -t)." >&2; exit 1; }

umask 077
mkdir -p "$ENV_DIR"

echo "1/2 Paste the Supabase 'Session pooler' connection string (port 5432). Nothing will show."
read -rsp "Connection string: " template
echo
echo "2/2 Type the database password. Nothing will show."
read -rsp "Password: " password
echo

build_url=$(cat <<'PY'
import re, sys
from urllib.parse import quote

lines = sys.stdin.read().split("\n")
template, password = lines[0].strip(), lines[1]
match = re.match(
    r"^postgres(?:ql)?://([A-Za-z0-9_.-]+)(?::.*)?@([A-Za-z0-9.-]+\.pooler\.supabase\.com):5432(?:/[^?#]*)?(?:\?.*)?$",
    template,
)
if not match:
    sys.exit("That is not a Supabase Session pooler string (host *.pooler.supabase.com, port 5432).")
if not password:
    sys.exit("The password is empty.")
print(f"postgresql://{match.group(1)}:{quote(password, safe='')}@{match.group(2)}:5432/coversaath_aws")
PY
)
url=$(printf '%s\n%s\n' "$template" "$password" | python3 -c "$build_url")

tmp=$(mktemp "$ENV_DIR/secrets.XXXXXX")
trap 'rm -f "$tmp"' EXIT

if [ -f "$SECRETS" ]; then
  # Keep the existing keys: new keys could not read data sealed with the old ones.
  grep -v '^DATABASE_URL=' "$SECRETS" > "$tmp"
else
  {
    printf 'DOCUMENT_ENCRYPTION_KEY_BASE64=%s\n' "$(openssl rand -base64 32)"
    printf 'DATA_ENCRYPTION_KEY_BASE64=%s\n' "$(openssl rand -base64 32)"
    printf 'KNOWVIA_BOOTSTRAP_TOKEN=%s\n' "$(openssl rand -hex 32)"
  } > "$tmp"
fi
printf 'DATABASE_URL=%s\n' "$url" >> "$tmp"

echo "Creating tables (this can take a few minutes over a long distance)..."
docker run --rm --env-file "$APP_DIR/app.env" --env-file "$tmp" \
  -v "$APP_DIR/init-db.mjs:/app/ops-init-db.mjs:ro" \
  --entrypoint node coversaath-api /app/ops-init-db.mjs

mv "$tmp" "$SECRETS"
trap - EXIT
echo "Saved. Back up the keys in your password manager: sudo cat $SECRETS"
echo "Run that only in your own terminal, and never paste the output into a chat."

exec "$APP_DIR/start.sh"
