#!/bin/bash
# Entrypoint of the scanner container (Dockerfile stage "scanner"): clamd on loopback and its signature updater.
# It is separate from the API container so that an API restart does not make clamd load its signatures again.
set -eu

log() { printf '{"event":"%s"}\n' "$1" >&2; }

# True when clamd answers PING on loopback. Pure bash (/dev/tcp), so the image needs no netcat.
clamd_ping() {
  local reply=""
  # The braces matter: redirecting stderr on the exec itself would keep it closed for every later log line.
  { exec 3<>"/dev/tcp/127.0.0.1/${CLAMD_PORT:-3310}"; } 2>/dev/null || return 1
  printf 'zPING\0' >&3
  IFS= read -r -d '' -t 3 reply <&3 || true
  exec 3>&-
  [ "$reply" = "PONG" ]
}

clamd_pid=""
updater_pid=""
# clamd removes its scan files on a clean stop; ending before it has would have it killed mid-scan.
trap 'kill ${clamd_pid:-} ${updater_pid:-} 2>/dev/null || true; [ -z "$clamd_pid" ] || wait "$clamd_pid" 2>/dev/null || true; exit 0' TERM INT

clamd --config-file=/app/docker/clamd.conf &
clamd_pid=$!
(
  # The updater starts after the first load: its database test would compete with that load for 2 cores and 1.8 GB.
  ready=false
  deadline=$((SECONDS + 180))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if clamd_ping; then ready=true; break; fi
    sleep 1
  done
  if [ "$ready" = true ]; then log clamd_ready; else log clamd_not_ready_after_180s; fi
  # Never fatal: if freshclam cannot reach its mirror, clamd keeps the signatures baked in at build.
  while true; do
    runuser -u clamav -- freshclam --config-file=/app/docker/freshclam.conf --daemon || true
    log freshclam_stopped
    sleep 300
  done
) &
updater_pid=$!

status=0
wait "$clamd_pid" || status=$?
# A scanner that ends on its own is a failure even with exit code 0, so that Docker starts it again.
if [ "$status" -eq 0 ]; then status=1; fi
log clamd_stopped
kill "$updater_pid" 2>/dev/null || true
exit "$status"
