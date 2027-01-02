# Production Dockerfile for OpenGrokBotService
# Zero proprietary code is baked into any image layer:
#   Mode 1: Mount read-only official sand-host source dir (-e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host)
#           or a pre-populated /app/ported-cache volume for automatic idempotent extraction on startup.
#   Mode 2: Mount host-extracted src/ported read-only (-v ./src/ported:/app/src/ported:ro).

FROM node:22-bookworm-slim

LABEL org.opencontainers.image.title="OpenGrokBotService" \
      org.opencontainers.image.description="Self-hosted GrokBotService control plane for Grok Bot 1.17+ clients and decoupled sand workers" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production \
    LISTEN_HOST=0.0.0.0 \
    LISTEN_PORT=8443 \
    DATA_DIR=/data \
    OGBS_PORTED_CACHE_DIR=/app/ported-cache

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force \
  && rm -rf /root/.npm

COPY tsconfig.json ./
COPY bin ./bin
COPY tools ./tools
COPY src ./src

# Enforce zero proprietary runtime bundle in image layers, normalize file permissions regardless
# of host umask, prepare writable runtime directories for non-root user `node`, and install entrypoint.
RUN test ! -e /app/src/ported/e4c9fc7-core.cjs \
  && test -f /app/src/ported/e4c9fc7-core.d.ts \
  && test -f /app/src/ported/e4c9fc7-core.d.cts \
  && mkdir -p /app/src/ported /app/ported-cache /data \
  && chmod -R u+rwX,go+rX /app \
  && chmod 0755 /app/bin/ogbs-steer-hook.mjs /app/tools/extract-e4c9fc7.mjs \
  && chown -R node:node /app/src/ported /app/ported-cache /data \
  && printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    '' \
    'PORTED_DIR="/app/src/ported"' \
    'CORE_FILE="$PORTED_DIR/e4c9fc7-core.cjs"' \
    'CACHE_DIR="${OGBS_PORTED_CACHE_DIR:-/app/ported-cache}"' \
    '' \
    'sync_ported_bundle() {' \
    '  src_dir="$1"' \
    '  dst_dir="$2"' \
    '  for rel in \' \
    '    "e4c9fc7-core.cjs" \' \
    '    "e4c9fc7-core.d.cts" \' \
    '    "agent-isolation/agent-store-worker.cjs" \' \
    '    "extensions/content-search/search-index-worker.cjs" \' \
    '    "diff-worker.js" \' \
    '    "diff-patch-worker.js" \' \
    '    "unified-diff-worker.js" \' \
    '    "pdf-worker.js" \' \
    '    "pdf.worker.mjs"' \
    '  do' \
    '    if [ -f "$src_dir/$rel" ]; then' \
    '      mkdir -p "$(dirname "$dst_dir/$rel")"' \
    '      cp -f "$src_dir/$rel" "$dst_dir/$rel"' \
    '    fi' \
    '  done' \
    '}' \
    '' \
    'if [ -n "${E4C9FC7_SOURCE_DIR:-}" ] && [ -f "${E4C9FC7_SOURCE_DIR}/host-main.cjs" ]; then' \
    '  if [ -w "$PORTED_DIR" ]; then' \
    '    node /app/tools/extract-e4c9fc7.mjs' \
    '    if [ -d "$CACHE_DIR" ] && [ -w "$CACHE_DIR" ]; then' \
    '      sync_ported_bundle "$PORTED_DIR" "$CACHE_DIR"' \
    '    fi' \
    '  fi' \
    'elif [ ! -s "$CORE_FILE" ]; then' \
    '  if [ -f "$CACHE_DIR/host-main.cjs" ] && [ -w "$PORTED_DIR" ]; then' \
    '    E4C9FC7_SOURCE_DIR="$CACHE_DIR" node /app/tools/extract-e4c9fc7.mjs' \
    '  elif [ -s "$CACHE_DIR/e4c9fc7-core.cjs" ] && [ -w "$PORTED_DIR" ]; then' \
    '    sync_ported_bundle "$CACHE_DIR" "$PORTED_DIR"' \
    '  fi' \
    'fi' \
    '' \
    'requires_core=0' \
    'for arg in "$@"; do' \
    '  case "$arg" in' \
    '    src/ogbs/index.ts|./src/ogbs/index.ts|/app/src/ogbs/index.ts)' \
    '      requires_core=1' \
    '      ;;' \
    '  esac' \
    'done' \
    '' \
    'if [ "$requires_core" -eq 1 ] && [ ! -s "$CORE_FILE" ]; then' \
    '  echo "[OpenGrokBotService] ERROR: Missing extracted runtime core ($CORE_FILE)." >&2' \
    '  echo "[OpenGrokBotService] Supply either:" >&2' \
    '  echo "  1) Read-only sand-host source (-e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host) or pre-populated /app/ported-cache volume; or" >&2' \
    '  echo "  2) Read-only host-extracted ported directory (-v /path/to/src/ported:/app/src/ported:ro)." >&2' \
    '  exit 1' \
    'fi' \
    '' \
    'exec "$@"' \
    > /usr/local/bin/ogbs-entrypoint.sh \
  && chmod 0755 /usr/local/bin/ogbs-entrypoint.sh

USER node

EXPOSE 8443

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.LISTEN_PORT||8443;fetch('http://127.0.0.1:'+p+'/healthz').then(r=>r.ok?r.json():Promise.reject(r.status)).then(j=>process.exit(j&&j.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/ogbs-entrypoint.sh"]
CMD ["node", "--experimental-transform-types", "src/ogbs/index.ts"]
