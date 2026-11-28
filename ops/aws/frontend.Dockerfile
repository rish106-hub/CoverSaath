# Image for the Knowvia Frontend app (Next.js + its BFF) on the EC2 trial host (ADR 0043). Built on the host from a
# `git archive` of the frontend repository's main branch: docker build -f frontend.Dockerfile -t coversaath-web <dir>
# Runtime secrets come from /etc/coversaath/frontend.env (frontend.sh), never from the image.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# The host has 2 GB of memory shared with clamd; cap the build heap and lean on swap.
ENV NODE_OPTIONS=--max-old-space-size=1024 NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app ./
USER node
# Loopback only: Caddy is the single public entry.
CMD ["node_modules/.bin/next", "start", "-H", "127.0.0.1", "-p", "3200"]
