# Production Dockerfile for OpenGrokBotService
# Zero proprietary code is baked into any default/public image layer:
#   Mode 1a (Single-Volume Cloud / Fly.io): Mount a single durable /data volume and pre-seed
#           /data/ported-cache/e4c9fc7-core.cjs (or raw host-main.cjs + companion workers);
#           ogbs-entrypoint.sh automatically hydrates /app/src/ported on startup without a second volume.
#   Mode 1b (Startup Extraction / Dedicated Cache): Mount read-only official sand-host source dir
#           (-e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host) and/or /app/ported-cache; extracted runtime
#           artifacts are automatically persisted to writable $OGBS_PORTED_CACHE_DIR and ${DATA_DIR}/ported-cache.
#   Mode 2 (Host-Extracted Read-Only Mount): Mount host-extracted src/ported read-only
#           (-v ./src/ported:/app/src/ported:ro).
#   Private Self-Hosted Build Option: Public/default builds enforce zero proprietary files in image layers
#           (.dockerignore excludes src/ported/* and RUN asserts ! -e /app/src/ported/e4c9fc7-core.cjs).
#           Operators building strictly private images with a local .dockerignore override may pass
#           --build-arg OGBS_ALLOW_PRIVATE_CORE_BAKE=1.

FROM node:22-bookworm-slim

ARG OGBS_ALLOW_PRIVATE_CORE_BAKE=0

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
COPY config ./config
COPY src ./src

# Enforce zero proprietary runtime bundle in default/public image layers, normalize file permissions
# regardless of host umask, prepare writable runtime directories for non-root user `node`, and install entrypoint.
RUN if [ "${OGBS_ALLOW_PRIVATE_CORE_BAKE}" != "1" ]; then test ! -e /app/src/ported/e4c9fc7-core.cjs; fi \
  && test -f /app/src/ported/e4c9fc7-core.d.ts \
  && test -f /app/src/ported/e4c9fc7-core.d.cts \
  && test -f /app/config/prompt-overrides.json \
  && test -f /app/config/managed-skills/box-desktop/SKILL.md \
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
    'DATA_ROOT="${DATA_DIR:-/data}"' \
    'DATA_CACHE_DIR="${DATA_ROOT%/}/ported-cache"' \
    '' \
    'sync_ported_bundle() {' \
    '  src_dir="$1"' \
    '  dst_dir="$2"' \
    '  if [ "$src_dir" = "$dst_dir" ]; then' \
    '    return 0' \
    '  fi' \
    '  mkdir -p "$dst_dir"' \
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
    'persist_ported_cache_dir() {' \
    '  target_dir="$1"' \
    '  if [ -z "$target_dir" ] || [ "$target_dir" = "$PORTED_DIR" ]; then' \
    '    return 0' \
    '  fi' \
    '  if [ -d "$target_dir" ] && [ -w "$target_dir" ]; then' \
    '    sync_ported_bundle "$PORTED_DIR" "$target_dir"' \
    '    return 0' \
    '  fi' \
    '  parent_dir="$(dirname "$target_dir")"' \
    '  if [ ! -e "$target_dir" ] && [ -d "$parent_dir" ] && [ -w "$parent_dir" ]; then' \
    '    if mkdir -p "$target_dir" 2>/dev/null && [ -w "$target_dir" ]; then' \
    '      sync_ported_bundle "$PORTED_DIR" "$target_dir"' \
    '    fi' \
    '  fi' \
    '}' \
    '' \
    'persist_all_caches() {' \
    '  persist_ported_cache_dir "$CACHE_DIR"' \
    '  if [ "$DATA_CACHE_DIR" != "$CACHE_DIR" ]; then' \
    '    persist_ported_cache_dir "$DATA_CACHE_DIR"' \
    '  fi' \
    '}' \
    '' \
    'hydrate_from_cache_dir() {' \
    '  candidate_dir="$1"' \
    '  if [ -z "$candidate_dir" ] || [ ! -d "$candidate_dir" ] || [ ! -w "$PORTED_DIR" ]; then' \
    '    return 1' \
    '  fi' \
    '  if [ -f "$candidate_dir/host-main.cjs" ] && { [ ! -s "$candidate_dir/e4c9fc7-core.cjs" ] || [ "$candidate_dir/host-main.cjs" -nt "$candidate_dir/e4c9fc7-core.cjs" ]; }; then' \
    '    E4C9FC7_SOURCE_DIR="$candidate_dir" node /app/tools/extract-e4c9fc7.mjs || exit $?' \
    '    persist_all_caches' \
    '    return 0' \
    '  elif [ -s "$candidate_dir/e4c9fc7-core.cjs" ]; then' \
    '    sync_ported_bundle "$candidate_dir" "$PORTED_DIR" || exit $?' \
    '    return 0' \
    '  fi' \
    '  return 1' \
    '}' \
    '' \
    'if [ -n "${E4C9FC7_SOURCE_DIR:-}" ] && [ -f "${E4C9FC7_SOURCE_DIR}/host-main.cjs" ]; then' \
    '  if [ -w "$PORTED_DIR" ]; then' \
    '    node /app/tools/extract-e4c9fc7.mjs' \
    '    persist_all_caches' \
    '  fi' \
    'elif [ ! -s "$CORE_FILE" ]; then' \
    '  if ! hydrate_from_cache_dir "$CACHE_DIR"; then' \
    '    if [ "$DATA_CACHE_DIR" != "$CACHE_DIR" ]; then' \
    '      hydrate_from_cache_dir "$DATA_CACHE_DIR" || true' \
    '    fi' \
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
    '  echo "[OpenGrokBotService] Supply one of:" >&2' \
    '  echo "  1) Single /data volume with pre-populated ${DATA_CACHE_DIR}/e4c9fc7-core.cjs (or host-main.cjs), e.g. Fly.io;" >&2' \
    '  echo "  2) Read-only sand-host source (-e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host) or pre-populated ${CACHE_DIR} volume; or" >&2' \
    '  echo "  3) Read-only host-extracted ported directory (-v /path/to/src/ported:/app/src/ported:ro)." >&2' \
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
