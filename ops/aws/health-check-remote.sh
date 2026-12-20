#!/bin/sh
# Forced command for the GitHub health-check SSH key (#756). Installed as /opt/coversaath/health-check-remote.sh,
# owned by root, mode 755. The key's line in /home/ec2-user/.ssh/authorized_keys is:
#   restrict,command="sudo /opt/coversaath/health-check-remote.sh" ssh-ed25519 <public key> health-check@github
# sshd runs only this command for that key and ignores whatever the client asked to run, so the key can do nothing else.
# Read-only: the script sends SELECT statements and one GET /api/v1/health on loopback. Prints one JSON line.
# Exit code is the script's: 0 ok, 1 breach, 2 a check could not run.
set -eu
exec /usr/bin/docker exec coversaath-api node scripts/ops/health-check.mjs --base http://127.0.0.1:8080
