#!/bin/bash
# End-to-end smoke test of the EC2 trial host through its public HTTPS address: health, readiness, a new
# synthetic household, a case, document-processing consent, a synthetic PDF upload, the ClamAV scan result, closing its own case, and,
# when the frontend runs, a sign-up through its BFF.
# Run on the host as root (the bootstrap token never leaves the machine): sudo /opt/coversaath/smoke.sh
# Synthetic data only. Calls no model; the upload carries only document_processing consent, so it is scanned but not read
# by OCR (0 provider calls on the 2026-11-28 run with the Fly feature flags on).
set -euo pipefail

SECRETS=/etc/coversaath/secrets.env
[ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
token=$(grep '^KNOWVIA_BOOTSTRAP_TOKEN=' "$SECRETS" | cut -d= -f2-)
base="https://$(grep -oE '^[0-9][0-9a-z.-]*\.sslip\.io' /opt/coversaath/Caddyfile | head -1)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

step() { printf '%-28s' "$1"; }
call() { # method path bearer [curl args...] -> body in $work/out, prints status
  local method=$1 path=$2 bearer=$3; shift 3
  curl -s -m 30 -o "$work/out" -w '%{http_code}' -X "$method" "$base$path" -H "Authorization: Bearer $bearer" "$@"
}
field() { python3 -c "import json,sys; d=json.load(open('$work/out')); print(eval('d'+sys.argv[1]))" "$1"; }
expect() { [ "$1" = "$2" ] && echo "ok ($1)" || { echo "FAIL (got $1, want $2): $(head -c 300 "$work/out")"; exit 1; }; }

step "health"; expect "$(curl -s -m 15 -o "$work/out" -w '%{http_code}' "$base/api/v1/health")" 200
step "ready"; expect "$(curl -s -m 15 -o "$work/out" -w '%{http_code}' "$base/api/v1/ready")" 200

step "create household"
expect "$(call POST /api/v1/households "$token" -H 'Content-Type: application/json' \
  -d '{"displayName":"Smoke household","owner":{"displayName":"Smoke owner","contactEmail":"smoke@example.test"}}')" 201
session=$(field "['session']['token']"); household=$(field "['household']['id']")
adult=$(field "['owner']['id']"); member=$(field "['ownerMember']['id']")

step "auth rejects bad token"; expect "$(call GET "/api/v1/households/$household/holdings" "not-a-real-token")" 401

step "create case"
expect "$(call POST /api/v1/cases "$session" -H 'Content-Type: application/json' \
  -d "{\"householdId\":\"$household\",\"subjectMemberId\":\"$member\",\"triggerType\":\"planned_care\"}")" 201
case_id=$(field "['id']")
case_rev=$(field "['revision']")

step "attest adult"
expect "$(call POST /api/v1/notice-acceptances "$session" -H 'Content-Type: application/json' \
  -d '{"kind":"adult_attestation","version":"adult-v1","surface":"signup"}')" 200

step "grant consent"
expect "$(call POST /api/v1/consents "$session" -H 'Content-Type: application/json' \
  -d "{\"householdId\":\"$household\",\"subjectAdultId\":\"$adult\",\"purpose\":\"document_processing\",\"noticeVersion\":\"draft-v0-needs-legal-review\",\"evidenceMethod\":\"typed\",\"scopes\":[{\"resourceType\":\"document\",\"action\":\"collect\",\"dataCategory\":\"insurance_document\"}]}")" 201
consent=$(field "['id']")

# A tiny valid PDF with synthetic text only.
python3 - "$work/smoke.pdf" <<'PY'
import sys
text = b"BT /F1 12 Tf 72 720 Td (Synthetic smoke test policy schedule) Tj ET"
objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(text) + text + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
out, offsets = bytearray(b"%PDF-1.4\n"), []
for i, body in enumerate(objs, 1):
    offsets.append(len(out)); out += b"%d 0 obj\n" % i + body + b"\nendobj\n"
xref = len(out)
out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offsets)
out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
open(sys.argv[1], "wb").write(out)
PY

step "upload synthetic PDF"
expect "$(call POST "/api/v1/cases/$case_id/documents" "$session" -H 'Content-Type: application/pdf' \
  -H "Idempotency-Key: smoke-$(date +%s)" -H 'X-Document-Kind: policy_schedule' -H "X-Consent-Grant-Id: $consent" \
  -H 'X-Filename: smoke.pdf' --data-binary "@$work/smoke.pdf")" 201
document=$(python3 -c "import json; d=json.load(open('$work/out')); print(d.get('id') or d['document']['id'])")

step "virus scan"
# Reading a document back needs a field grant the owner has not given, so the scan result is read from this host's own
# database (local-db.sh): one status column of one synthetic row, no document content.
state=unknown
for _ in $(seq 1 30); do
  state=$(docker exec coversaath-db psql -U coversaath -d coversaath_aws -tAc \
    "select malware_status from document_uploads where id = '$document'" | tr -d '[:space:]')
  [ "$state" = "pending" ] || [ -z "$state" ] || break
  sleep 2
done
expect "$state" clean

# #511: close the smoke case so each smoke run leaves the active-case count unchanged (the cap is global).
step "close case"
expect "$(call POST "/api/v1/cases/$case_id/transitions" "$session" -H 'Content-Type: application/json' \
  -d "{\"toStatus\":\"closed\",\"expectedRevision\":\"$case_rev\"}")" 200
# Frontend app (frontend.sh), when it runs: sign up through the BFF and read the household back from the API.
if docker ps --format '{{.Names}}' | grep -qx coversaath-web; then
  app="https://app.${base#https://}"
  step "app page"; expect "$(curl -s -m 30 -o "$work/out" -w '%{http_code}' "$app/")" 200
  step "app sign-up via BFF"
  expect "$(curl -s -m 30 -c "$work/jar" -o "$work/out" -w '%{http_code}' -X POST "$app/api/app/access" -H 'Content-Type: application/json' \
    -H 'x-knowvia-app: 1' -H "Origin: $app" -d '{"name":"Smoke Tester","email":"smoke-web@example.test"}')" 200
  step "app reads household"
  expect "$(curl -s -m 30 -b "$work/jar" -o "$work/out" -w '%{http_code}' "$app/api/app/me")" 200
  [ "$(field "['source']")" = backend ] || { echo "FAIL: household not read from the API"; exit 1; }
  step "app blocks foreign origin"
  expect "$(curl -s -m 30 -o "$work/out" -w '%{http_code}' -X POST "$app/api/app/access" -H 'Content-Type: application/json' \
    -H 'x-knowvia-app: 1' -H 'Origin: https://evil.example' -d '{"name":"X","email":"x@example.test"}')" 403
fi
echo "Smoke test passed against $base"
