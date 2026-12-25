# syntax=docker/dockerfile:1.7
# ---------------------------------------------------------------
# Paper Worker – Weboberfläche + REST-API + MCP-Server in einem Container.
# Alle Daten (SQLite + PDFs mit lesbaren Dateinamen) liegen unter /data → Volume.
# ---------------------------------------------------------------

# ---------- 1) Build: Frontend bündeln, Typen prüfen ----------
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY . .
RUN npm run build \
 && npm prune --omit=dev --no-audit --no-fund

# ---------- 2) Tectonic (LaTeX-Engine, statisch gelinkt) ----------
FROM debian:stable-slim AS tectonic
ARG TARGETARCH
ARG TECTONIC_VERSION=0.17.0
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* \
 && case "$TARGETARCH" in arm64) ARCH=aarch64 ;; *) ARCH=x86_64 ;; esac \
 && curl -fsSL "https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%40${TECTONIC_VERSION}/tectonic-${TECTONIC_VERSION}-${ARCH}-unknown-linux-musl.tar.gz" \
    | tar -xz -C /usr/local/bin tectonic \
 && /usr/local/bin/tectonic --version

# ---------- 3) Laufzeit: nur das Nötigste, ohne Root ----------
FROM node:26-slim AS runtime
LABEL org.opencontainers.image.title="Paper Worker" \
      org.opencontainers.image.description="Read, annotate and cite research papers locally – fully usable by AI agents via MCP"

# Zertifikate für HTTPS (Kataloge, PDF-Downloads, Tectonic-Paketbündel)
# git: Abgleich von Projekten mit GitHub, GitLab & Co.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
COPY --from=tectonic /usr/local/bin/tectonic /usr/local/bin/tectonic

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    PAPER_WORKER_IN_DOCKER=1 \
    INBOX_DIR=/inbox \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
# vom Server mitgenutzte Module (Datenmodell, Zitieren, Sprache, Import …)
COPY --from=build --chown=node:node /app/src/*.ts ./src/
# Absicherung: alle Server-Module müssen sich laden lassen (fehlende Datei → Build bricht hier ab)
RUN DATA_DIR=/tmp/importcheck node -e "Promise.all(['./server/mcp.ts','./server/ingest.ts','./server/latex.ts','./server/gitsync.ts'].map((m)=>import(m))).then(()=>console.log('Server-Module ok')).catch((e)=>{console.error(e.message);process.exit(1)})" && rm -rf /tmp/importcheck

RUN mkdir -p /data /inbox && chown node:node /data /inbox
USER node
VOLUME ["/data", "/inbox"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# SIGTERM → SQLite sauber schließen (siehe server/index.ts)
STOPSIGNAL SIGTERM
CMD ["node", "server/index.ts"]
