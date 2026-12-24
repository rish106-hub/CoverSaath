# CoverSaath images. Uploads are scanned before storage and the scanner must be on loopback.
# Stage "scanner" is clamd alone: the host runs it as a long-lived container, so an API restart does not reload signatures.
# Stage "api" adds the Node server on top and keeps ClamAV inside, for hosts without the host network and for rollback.
FROM node:26-bookworm-slim AS scanner

ENV NODE_ENV=production
RUN apt-get update \
 && apt-get install -y --no-install-recommends clamav clamav-daemon ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 # Bake the virus signatures in. The build fails if they cannot be fetched, so an image never ships
 # a scanner with an empty database.
 && (systemctl disable clamav-freshclam >/dev/null 2>&1 || true) \
 && freshclam --quiet \
 # Fail the build, not the first upload, if the database is missing or the scanner and config are unusable.
 && ls /var/lib/clamav/main.c?d /var/lib/clamav/daily.c?d >/dev/null \
 && clamd --version >/dev/null

# The runtime signature updater (docker/entrypoint.sh) runs as the clamav user and writes /var/lib/clamav.
# Kept above the application copies: chown writes a full copy of the signatures (113 MB) into its layer, so below them every
# code change would write it again.
RUN mkdir -p /data /run/clamav \
 && chown clamav:clamav /run/clamav \
 && chown -R clamav:clamav /var/lib/clamav

# Only the scanner's own files: its layers and config must stay the same across code deploys, or the running clamd is replaced.
COPY --chmod=755 docker/clamd-entrypoint.sh /app/docker/
COPY docker/clamd.conf docker/freshclam.conf /app/docker/
ENTRYPOINT ["/app/docker/clamd-entrypoint.sh"]

FROM scanner AS api
# ops/aws/start.sh reads this label: an older image without it starts its own clamd and must not get a second one.
LABEL coversaath.external-clamd=1

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY docker ./docker

RUN chmod +x docker/entrypoint.sh

ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
ENTRYPOINT ["/app/docker/entrypoint.sh"]
