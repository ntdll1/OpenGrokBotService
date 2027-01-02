# OpenGrokBotService (`v0.5.0`)

`OpenGrokBotService` is a self-hosted, open-source reconstruction of the `GrokBotService` control-plane server for the official **Grok Bot** desktop application (`1.17.0+`).

It sits between an **unmodified** official Grok Bot desktop client and one or more **unmodified** official `sand` sandbox containers, replacing the proprietary cloud backend and inference layer with standard **OpenAI `/v1/chat/completions`** endpoints (Path A) or **ACP (Agent Client Protocol)** CLI agents (Path B) in a strict **zero-shared-disk** architecture.

---

## Milestone Capability Matrix (`v0.1.0` – `v0.5.0`)

| Version | Milestone | Delivered Control-Plane & Runtime Capabilities |
| :--- | :--- | :--- |
| **`v0.1.0`** | **M1 — Core Bundle, PKCE Auth & Watch Stream** | Deterministic `e4c9fc7` runtime core extraction (`tools/extract-e4c9fc7.mjs`, zero proprietary code in Git), 5-byte ConnectRPC binary/JSON + gzip framing, Mode A PKCE (`/loginDeepControl`) & Mode B OIDC JWKS auth (`auth.db`), authoritative monotonic `ServerTranscriptLedgerDb` (`transcript-ledger.db`), and live `WatchGrokBotTranscriptsHub` server-streaming push. |
| **`v0.2.0`** | **M2 — Native `SandAgentRunner` & OpenAI SSE (Path A)** | `OpenAIChatPromptExecutor` bridging `e4c9fc7` `SandAgentRunner`, `SendPipeline`, `SelfSummaryHandler`, and `SandSteerInbox` over standard `/v1/chat/completions` SSE; live token streaming, `clientNonce` deduplication, mid-turn steering, `InterruptGrokBotAgentRun`, `StartFreshGrokBotConversation`, and 3-layer `RollBackGrokBotConversation`. |
| **`v0.3.0`** | **M3 — Decoupled Multi-Worker Remote `sand` & VNC Proxy** | Zero-shared-disk remote sandbox execution over `:1337` (`exec-daemon`) and `:1339` (`sand-window-router`) for `Shell`, FS, X11 `Computer`, and Playwright browser tools; cross-host presigned attachment & `/cursor/stores` bridge (`AgentStoreService`); tenant-isolated `WorkerPoolRegistry`; same-origin `/box-vnc/*`, `/box-fork-vnc/*`, and `/box-gateway/*` proxying (`:6080`/`:6081`/`:1340`). |
| **`v0.4.0`** | **M4 — Four-CLI ACP Backend & Hook Steering (Path B)** | Dual-stack `RoutingTurnExecutionProvider` & 45+-method `AcpSandRunner` supervising **Claude Code** (`claude-agent-acp`), **Codex CLI** (`codex-acp`), **Antigravity** (`agy acp`), and **Cursor Agent** (`cursor-agent acp`) with optional `bwrap` isolation, fail-closed Host-A blocking, loopback `InternalMcpToolBridge`, and timer-free `bin/ogbs-steer-hook.mjs` `step_epoch` mid-turn steering. |
| **`v0.5.0`** | **M5 — Multi-Bot Rooms, Interactive Cards, Memory, FTS5, Routines, Audio & Docker** | Out-of-the-box production mounting of all M5 subsystems: Multi-Bot `@mention` Group Rooms (`GroupRoomsController`), Scheduled Cron Routines & Automations (`RoutinesController`), Interactive `UserForm` (Mode A + Mode B write-only) & `Widget` cards (`FormsWidgetsController`), Two-Stage Memory Synthesis + Skills/Files/Library side-panels (`MemoryController`), Multi-Tenant SQLite FTS5 `SearchGrokBotTranscripts` (`FtsSearchController`), AutoReview / ConnectorGrant / Outbound Drafts / Write-Only Secret Vault (`ApprovalsDraftsController`), Message Emoji Reactions & Feedback Voting (`ReactionsController`), `AiService` `TranscribeAudio` / `TextToSpeech` + `SetGrokBotAgentVoice` (`AiAudioController`), and zero-proprietary-layer Docker packaging. |

---

## Architecture Overview

1. **Desktop Client (`Grok Bot 1.17.0+`):** Unmodified official Electron desktop client. When launched with `SAND_ISOLATED_DEPLOYMENT=1` and `SAND_DEV_AUTH_FLOW=0`, its built-in guard blocks official Cursor/xAI/telemetry cloud domains and routes all ConnectRPC calls, PKCE browser sign-in, `WatchGrokBotTranscripts` streams, and same-origin VNC/attachment traffic to `OpenGrokBotService`.
2. **Control Plane (`OpenGrokBotService`):** Runs with `inBox = false` and manages SQLite state (`auth.db`, `transcript-ledger.db`, `fts-search.db`, `routines-automations.db`, and per-agent `store.db` / `memory` / `bot-skills` under `${DATA_DIR}`). Supports both **Path A** (`INFERENCE_PROVIDER=openai-chat`) and **Path B** (`INFERENCE_PROVIDER=acp`).
3. **Execution Sandbox (`sand` container):** Runs the unmodified official `public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest` container on the same host or a remote machine. `OpenGrokBotService` and `sand` share **zero disk volumes** and communicate strictly over authenticated HTTP/WebSocket (`:1337`, `:1339`, `:1340`, `:6080`, `:6081`).

---

## Production Deployment (Docker & Zero-Shared-Disk Compose)

The production `Dockerfile` bakes **zero proprietary runtime code** (`e4c9fc7-core.cjs`) into any image layer, runs as non-root `node` (Node.js 22 + `bubblewrap` + `ca-certificates`), and includes a built-in `/healthz` `HEALTHCHECK`.

### Option A: Two-Service Zero-Shared-Disk Compose (`docker-compose.example.yml`)

1. Extract the local runtime bundle once on the host from an official `sand-host` installation:
   ```bash
   E4C9FC7_SOURCE_DIR=/path/to/official/sand-host npm run extract:core
   ```
2. Launch both `opengrokbot-service` and the internal-only `sand-worker` (zero host ports published on `sand-worker`, zero shared volumes between containers):
   ```bash
   ADMIN_LOGIN_PASSWORD="change-me-strong-password" \
   OPENAI_API_KEY="sk-xxxx" \
   SAND_EXEC_PEER_TOKEN="change-me-peer-token" \
   SAND_GATEWAY_TOKEN="change-me-gateway-token" \
   docker compose -f docker-compose.example.yml up -d --build
   ```
   - **Mode 2 (Default in `docker-compose.example.yml`):** Mounts host-extracted `./src/ported:/app/src/ported:ro` read-only.
   - **Mode 1 (Automatic Startup Extraction):** Instead of mounting `./src/ported`, mount an official `sand-host` directory read-only (`-v /path/to/sand-host:/opt/sand/sand-host:ro -e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host`) and optional `ogbs-ported-cache:/app/ported-cache` volume; `ogbs-entrypoint.sh` extracts and caches the bundle automatically on container startup.

3. Verify control-plane health:
   ```bash
   curl -fsSL http://127.0.0.1:8443/healthz
   # {"ok":true,"service":"open-grokbot-service","version":"0.5.0","sandboxEnabled":true}
   ```

### Option B: Standalone `docker run` (Decoupled Hosts)

1. **On the Sandbox Host** (bind strictly to `127.0.0.1` or a private WireGuard/VLAN IP — never expose `1337..1340` or `6080..6081` publicly):
   ```bash
   docker run -d \
     --name grokbot-sand \
     --shm-size=2g \
     -p 127.0.0.1:1337:1337 \
     -p 127.0.0.1:1339:1339 \
     -p 127.0.0.1:1340:1340 \
     -p 127.0.0.1:6080:6080 \
     -p 127.0.0.1:6081:6081 \
     -e SAND_DISABLE_TELEMETRY=1 \
     -e SAND_BOX_AUTO_UPDATE=0 \
     -e SAND_EXEC_PEER_TOKEN=change-me-peer-token \
     -e SAND_GATEWAY_BIND_HOST=0.0.0.0 \
     -e SAND_GATEWAY_TOKEN=change-me-gateway-token \
     public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest
   ```

2. **On the Control-Plane Host:**
   ```bash
   docker build -t open-grokbot-service:0.5.0 .

   docker run -d \
     --name open-grokbot-service \
     -p 127.0.0.1:8443:8443 \
     -v ogbs-data:/data \
     -v "$(pwd)/src/ported:/app/src/ported:ro" \
     -e PUBLIC_BASE_URL=http://127.0.0.1:8443 \
     -e ADMIN_LOGIN_PASSWORD=change-me-strong-password \
     -e INFERENCE_PROVIDER=openai-chat \
     -e OPENAI_BASE_URL=https://api.openai.com/v1 \
     -e OPENAI_API_KEY=sk-xxxx \
     -e OPENAI_MODEL=gpt-4.1 \
     -e SANDBOX_EXEC_URL=http://10.0.0.20:1337 \
     -e SANDBOX_WINDOW_ROUTER_URL=http://10.0.0.20:1339 \
     -e SANDBOX_GATEWAY_URL=http://10.0.0.20:1340 \
     -e SANDBOX_VNC_URL=http://10.0.0.20:6080 \
     -e SANDBOX_FORK_VNC_URL=http://10.0.0.20:6081 \
     -e SANDBOX_EXEC_TOKEN=local \
     -e SANDBOX_EXEC_PEER_TOKEN=change-me-peer-token \
     -e SANDBOX_GATEWAY_TOKEN=change-me-gateway-token \
     open-grokbot-service:0.5.0
   ```

### Launching the Unmodified Official `Grok Bot 1.17.0+` Desktop Client

```bash
SAND_ISOLATED_DEPLOYMENT=1 \
SAND_DEV_AUTH_FLOW=0 \
SAND_BACKEND_URL="http://127.0.0.1:8443" \
SAND_CURSOR_WEBSITE_URL="http://127.0.0.1:8443" \
SAND_DISABLE_TELEMETRY=1 \
SAND_DISABLE_ANALYTICS=1 \
./Grok_Bot_1.17.0.AppImage
```

Click **Sign in** in the desktop client to open `${SAND_CURSOR_WEBSITE_URL}/loginDeepControl` and complete PKCE login.

---

## Environment Variables Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `LISTEN_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Bind address for the HTTP/ConnectRPC edge server. |
| `LISTEN_PORT` | `8443` | Northbound HTTP/WebSocket listen port (`0` selects an ephemeral port). |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:${LISTEN_PORT}` | External base URL embedded in PKCE redirects, presigned blob URLs, and VNC proxy links. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Durable control-plane directory (`auth.db`, `transcript-ledger.db`, `fts-search.db`, `routines-automations.db`, `blobs/`, `cursor-scratch/`). |
| `ADMIN_LOGIN_PASSWORD` | `admin` | Password required by Mode A PKCE `/loginDeepControl`. Always set explicitly on non-loopback deployments. |
| `JWT_SECRET` | Auto-generated in `${DATA_DIR}/.jwt-secret.key` | HMAC-SHA256 signing secret for access tokens, presigned blob URLs, VNC tokens, and FTS5 pagination cursors. |
| `OIDC_JWKS_MODE` | `false` | Enables Mode B RS256 OIDC discovery & `/.well-known/jwks.json` endpoints. |
| `OIDC_TOKEN_RELAY` | `false` | Enables Mode B OIDC token relay compatibility endpoints. |
| `INFERENCE_PROVIDER` | `openai-chat` | Primary turn backend: `openai-chat` (Path A native `SandAgentRunner`) or `acp` (Path B ACP CLI supervisor). |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Base URL for `/chat/completions`, `/audio/transcriptions` (STT), and `/audio/speech` (TTS). |
| `OPENAI_API_KEY` | `""` | API key for OpenAI-compatible chat completions and `AiService` STT/TTS audio forwarding. |
| `OPENAI_MODEL` | `gpt-4.1` | Default model identifier sent to `/v1/chat/completions`. |
| `MAX_VISUAL_STEPS` | `4` | Sliding window limit for injected multimodal tool screenshot turns on Path A. |
| `ACP_COMMAND` | `claude-agent-acp` | ACP CLI executable for Path B (`claude-agent-acp`, `codex-acp`, `agy`, `cursor-agent`). |
| `ACP_ARGS` | `""` | Whitespace-separated arguments passed to `ACP_COMMAND` (e.g. `acp`). |
| `ACP_STEERING_ENABLED` | `true` | Injects `bin/ogbs-steer-hook.mjs` lifecycle hooks for mid-turn `step_epoch` steering in ACP mode. |
| `ACP_USE_BWRAP` | `false` (`true` in Compose) | Wraps ACP CLI subprocesses inside `bubblewrap` (`bwrap`) filesystem/namespace confinement. |
| `SANDBOX_EXEC_URL` | `""` (disabled if unset) | Remote `sand` `:1337` `exec-daemon` URL (e.g. `http://sand-worker:1337`); enables remote sandbox integration when set. |
| `SANDBOX_WINDOW_ROUTER_URL` | Derived from `SANDBOX_EXEC_URL` (`:1339`) | Remote `sand` `:1339` `sand-window-router` URL for secondary X11/browser windows. |
| `SANDBOX_GATEWAY_URL` | Derived from `SANDBOX_EXEC_URL` (`:1340`) | Remote `sand` `:1340` desktop window status gateway URL. |
| `SANDBOX_VNC_URL` | Derived from `SANDBOX_EXEC_URL` (`:6080`) | Remote `sand` `:6080` primary noVNC/websockify upstream URL. |
| `SANDBOX_FORK_VNC_URL` | Derived from `SANDBOX_EXEC_URL` (`:6081`) | Remote `sand` `:6081` fork-window noVNC/websockify upstream URL. |
| `SANDBOX_WORKER_ID` | `worker-default` | Identifier of the default sandbox worker in `WorkerPoolRegistry`. |
| `SANDBOX_EXEC_TOKEN` | `local` | Bearer token for `sand` `:1337` / `:1339` `exec-daemon`. |
| `SANDBOX_EXEC_PEER_TOKEN` | `undefined` | Optional `x-exec-daemon-peer-token` shared secret matching `SAND_EXEC_PEER_TOKEN`. |
| `SANDBOX_GATEWAY_TOKEN` | `""` | Bearer token matching `SAND_GATEWAY_TOKEN` on `sand` `:1340`. |
| `SANDBOX_WORKERS_JSON` | `undefined` | Optional JSON array defining a multi-worker pool for multi-tenant isolation. |
| `E4C9FC7_SOURCE_DIR` | `undefined` | Container/host path to official `sand-host` files for `tools/extract-e4c9fc7.mjs`. |
| `OGBS_PORTED_CACHE_DIR` | `/app/ported-cache` | Persistent cache directory used by `ogbs-entrypoint.sh` in Docker Mode 1. |

---

## Local Development & Verification Commands

Requires **Node.js `>= 22.5.0`** (tested on Node 22 & Node 24 with native `node:sqlite` and `--experimental-transform-types`).

```bash
# 1. Install dependencies & extract local e4c9fc7 runtime core
npm ci
npm run extract:core

# 2. Strict TypeScript typecheck (0 errors)
npm run typecheck

# 3. Start OpenGrokBotService locally
npm start

# 4. Run test suites by milestone batch
node --experimental-transform-types --test test/m1-*.test.ts
node --experimental-transform-types --test test/m2-*.test.ts
node --experimental-transform-types --test test/m3-*.test.ts
node --experimental-transform-types --test test/m4-*.test.ts
node --experimental-transform-types --test test/m5-*.test.ts
```

Detailed architecture, binary wire specifications, and milestone plans are documented in:
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) & [`docs/IMPLEMENTATION_DESIGN.md`](docs/IMPLEMENTATION_DESIGN.md)
- [`docs/ROADMAP.md`](docs/ROADMAP.md)
- [`docs/spec-acp-and-steering.md`](docs/spec-acp-and-steering.md)
- [`docs/spec-m5-forms-widgets.md`](docs/spec-m5-forms-widgets.md), [`docs/spec-m5-memory.md`](docs/spec-m5-memory.md), [`docs/spec-m5-fts-search.md`](docs/spec-m5-fts-search.md), [`docs/spec-m5-audio.md`](docs/spec-m5-audio.md), [`docs/spec-m5-approvals-drafts.md`](docs/spec-m5-approvals-drafts.md), [`docs/spec-m5-reactions.md`](docs/spec-m5-reactions.md)

---

## Known Scope Boundaries

- **First-party cloud services remain out of scope:** Managed SaaS OAuth connector relays, proprietary shopping/travel/virtual-card widgets, enterprise multi-org directory sync, and Cursor `CloudAgent` remote clusters are intentionally excluded.
- **HTTP/1.1 BiDi streaming (`AiService/StreamStt`):** Returns deterministic `501 Unimplemented` over HTTP/1.1 so `Grok Bot 1.17.0` falls back cleanly to unary `AiService/TranscribeAudio`.
- **Multimodal tool screenshots on `/v1/chat/completions`:** Standard OpenAI `tool` messages do not carry raw image blocks; `OpenAIChatPromptExecutor` injects tool screenshots as follow-up user image content parts bounded by `MAX_VISUAL_STEPS`.

---

## License

MIT
