# OpenGrokBotService (`v0.5.1`)

`OpenGrokBotService` is a self-hosted, open-source reconstruction of the `GrokBotService` control-plane server for the official **Grok Bot** desktop application (`1.17.0+`).

It sits between an **unmodified** official Grok Bot desktop client and one or more **unmodified** official `sand` sandbox containers, replacing the proprietary cloud backend and inference layer with standard **OpenAI `/v1/chat/completions`** endpoints (Path A) or **ACP (Agent Client Protocol)** CLI agents (Path B) in a strict **zero-shared-disk** architecture.

---

## Milestone Capability Matrix (`v0.1.0` – `v0.5.1`)

| Version | Milestone | Delivered Control-Plane & Runtime Capabilities |
| :--- | :--- | :--- |
| **`v0.1.0`** | **M1 — Core Bundle, PKCE Auth & Watch Stream** | Deterministic `e4c9fc7` runtime core extraction (`tools/extract-e4c9fc7.mjs`, zero proprietary code in Git), 5-byte ConnectRPC binary/JSON + gzip framing, Mode A PKCE (`/loginDeepControl`) & Mode B OIDC JWKS auth (`auth.db`), authoritative monotonic `ServerTranscriptLedgerDb` (`transcript-ledger.db`), and live `WatchGrokBotTranscriptsHub` server-streaming push. |
| **`v0.2.0`** | **M2 — Native `SandAgentRunner` & OpenAI SSE (Path A)** | `OpenAIChatPromptExecutor` bridging `e4c9fc7` `SandAgentRunner`, `SendPipeline`, `SelfSummaryHandler`, and `SandSteerInbox` over standard `/v1/chat/completions` SSE; live token streaming, `clientNonce` deduplication, mid-turn steering, `InterruptGrokBotAgentRun`, `StartFreshGrokBotConversation`, and 3-layer `RollBackGrokBotConversation`. |
| **`v0.3.0`** | **M3 — Decoupled Multi-Worker Remote `sand` & VNC Proxy** | Zero-shared-disk remote sandbox execution over `:1337` (`exec-daemon`) and `:1339` (`sand-window-router`) for `Shell`, FS, X11 `Computer`, and Playwright browser tools; cross-host presigned attachment & `/cursor/stores` bridge (`AgentStoreService`); tenant-isolated `WorkerPoolRegistry`; same-origin `/box-vnc/*`, `/box-fork-vnc/*`, and `/box-gateway/*` handling (`:6080`/`:6081`/`:1340`). |
| **`v0.4.0`** | **M4 — Four-CLI ACP Backend & Hook Steering (Path B)** | Dual-stack `RoutingTurnExecutionProvider` & 45+-method `AcpSandRunner` supervising **Claude Code** (`claude-agent-acp`), **Codex CLI** (`codex-acp`), **Antigravity** (`agy acp`), and **Cursor Agent** (`cursor-agent acp`) with optional `bwrap` isolation, fail-closed Host-A blocking, loopback `InternalMcpToolBridge`, and timer-free `bin/ogbs-steer-hook.mjs` `step_epoch` mid-turn steering. |
| **`v0.5.0`** | **M5 — Multi-Bot Rooms, Interactive Cards, Memory, FTS5, Routines, Audio & Docker** | Out-of-the-box production mounting of all M5 subsystems: Multi-Bot `@mention` Group Rooms (`GroupRoomsController`), Scheduled Cron Routines & Automations (`RoutinesController`), Interactive `UserForm` (Mode A + Mode B write-only) & `Widget` cards (`FormsWidgetsController`), Two-Stage Memory Synthesis + Skills/Files/Library side-panels (`MemoryController`), Multi-Tenant SQLite FTS5 `SearchGrokBotTranscripts` (`FtsSearchController`), AutoReview / ConnectorGrant / Outbound Drafts / Write-Only Secret Vault (`ApprovalsDraftsController`), Message Emoji Reactions & Feedback Voting (`ReactionsController`), `AiService` `TranscribeAudio` / `TextToSpeech` + `SetGrokBotAgentVoice` (`AiAudioController`), and zero-proprietary-layer Docker packaging. |
| **`v0.5.1`** | **Cloud Hardening — Single-Volume Hydration, In-Process Gateway & Fly.io Guide** | Native single-volume `/data/ported-cache` startup hydration in `ogbs-entrypoint.sh` for single-volume cloud platforms (Fly.io), authoritative in-process `/box-gateway/*` responses with `SAND_SUPERVISOR_ENABLED=0` on `sand-worker`, Fly.io private 6PN / `flycast` two-app deployment reference, and isolated cross-platform desktop client launch guides. |

---

## Architecture Overview

1. **Desktop Client (`Grok Bot 1.17.0+`):** Unmodified official Electron desktop client. When launched with `SAND_ISOLATED_DEPLOYMENT=1` and `SAND_DEV_AUTH_FLOW=0`, its built-in guard blocks official Cursor/xAI/telemetry cloud domains and routes all ConnectRPC calls, PKCE browser sign-in, `WatchGrokBotTranscripts` streams, and same-origin VNC/attachment traffic to `OpenGrokBotService`.
2. **Control Plane (`OpenGrokBotService`):** Runs with `inBox = false` and manages SQLite state (`auth.db`, `transcript-ledger.db`, `fts-search.db`, `routines-automations.db`, and per-agent `store.db` / `memory` / `bot-skills` under `${DATA_DIR}`). In `v0.5.1+`, `OpenGrokBotService` also serves `/box-gateway/*` window/status endpoints authoritatively in-process alongside `/box-vnc/*` and `/box-fork-vnc/*` WebSocket proxying. Supports both **Path A** (`INFERENCE_PROVIDER=openai-chat`) and **Path B** (`INFERENCE_PROVIDER=acp`).
3. **Execution Sandbox (`sand` container):** Runs the unmodified official `public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest` container on the same host or a remote private network with `SAND_SUPERVISOR_ENABLED=0` (its default — do **not** launch a second `:1340` `sand-host` inside the sandbox container, preventing split-brain state). `OpenGrokBotService` and `sand` share **zero disk volumes** and communicate strictly over authenticated HTTP/WebSocket (`:1337`, `:1339`, `:6080`, `:6081`).

---

## Production Deployment (Docker, Compose & Fly.io)

The production `Dockerfile` bakes **zero proprietary runtime code** (`e4c9fc7-core.cjs`) into any default image layer, runs as non-root `node` (Node.js 22 + `bubblewrap` + `ca-certificates`), and includes a built-in `/healthz` `HEALTHCHECK`.

On startup, `/usr/local/bin/ogbs-entrypoint.sh` resolves `/app/src/ported/e4c9fc7-core.cjs` in the following order:
1. **Pre-mounted `/app/src/ported` (Mode 2):** Uses host-mounted `/app/src/ported:ro` directly if `e4c9fc7-core.cjs` is already present.
2. **Live extraction via `E4C9FC7_SOURCE_DIR` (Mode 1b):** Runs `tools/extract-e4c9fc7.mjs` against `${E4C9FC7_SOURCE_DIR}/host-main.cjs` and automatically caches the extracted bundle into writable `${OGBS_PORTED_CACHE_DIR:-/app/ported-cache}` **and** `${DATA_DIR:-/data}/ported-cache`.
3. **Single-Volume or Dedicated Cache Hydration (Mode 1a / Mode 1b):** Checks `${OGBS_PORTED_CACHE_DIR:-/app/ported-cache}` first and `${DATA_DIR:-/data}/ported-cache` second. If either contains `e4c9fc7-core.cjs` (or raw `host-main.cjs`), `ogbs-entrypoint.sh` idempotently hydrates `/app/src/ported` before starting Node.js—eliminating the need for a second persistent volume on single-volume cloud platforms like Fly.io.

> **Private Self-Hosted Registry Note:** Public and default builds strictly enforce zero proprietary files in image layers (`.dockerignore` excludes `src/ported/*` and `Dockerfile` asserts `! -e /app/src/ported/e4c9fc7-core.cjs`). Operators who maintain a strictly private container registry with a local `.dockerignore` override may optionally pass `--build-arg OGBS_ALLOW_PRIVATE_CORE_BAKE=1`, though seeding `/data/ported-cache` on the single `/data` volume is recommended so image builds remain clean and reproducible.

### Option A: Two-Service Zero-Shared-Disk Compose (`docker-compose.example.yml`)

1. Extract the local runtime bundle once on the host from an official `sand-host` installation:
   ```bash
   E4C9FC7_SOURCE_DIR=/path/to/official/sand-host npm run extract:core
   ```
2. Launch both `opengrokbot-service` and the internal-only `sand-worker` (zero host ports published on `sand-worker`, zero shared volumes between containers, `SAND_SUPERVISOR_ENABLED=0` on `sand-worker`):
   ```bash
   ADMIN_LOGIN_PASSWORD="<your-admin-password>" \
   OPENAI_API_KEY="<your-openai-api-key>" \
   SAND_EXEC_PEER_TOKEN="<your-peer-token>" \
   SAND_GATEWAY_TOKEN="<your-gateway-token>" \
   docker compose -f docker-compose.example.yml up -d --build
   ```
   - **Mode 2 (Default in `docker-compose.example.yml`):** Mounts host-extracted `./src/ported:/app/src/ported:ro` read-only, along with `./config/managed-skills:/app/config/managed-skills:ro` (all 19 official `SKILL.md` files, 100% unmodified out of the box) and `./config/prompt-overrides.json:/app/config/prompt-overrides.json:ro` (default no-op overrides). Editing any mounted `SKILL.md` or `prompt-overrides.json` on the host takes effect live on the next `Read` / `/v1/chat/completions` turn without restarting the container or triggering `:ro` `EBUSY` writes.
   - **Mode 1 (Automatic Startup Extraction / Single-Volume Cache):** Instead of mounting `./src/ported`, either pre-seed `/data/ported-cache` inside `ogbs-data`, or mount an official `sand-host` directory read-only (`-v /path/to/sand-host:/opt/sand/sand-host:ro -e E4C9FC7_SOURCE_DIR=/opt/sand/sand-host`).
   - **Web Terminal for Live Skill Editing (`skills-xterm`):** Starts an independent `tsl0922/ttyd:1.7.8-alpine` container at `http://127.0.0.1:7681` (`OGBS_XTERM_BIND` / `OGBS_XTERM_PORT`) with HTTP Basic Auth (`admin` / `ADMIN_LOGIN_PASSWORD`), auto-installed `bash` / `vim` / `nano`, and read-write shared mounts onto `./config/managed-skills` (`<id>/SKILL.md`) and `./config/prompt-overrides.json`. To launch it standalone via `docker run`:
     ```bash
     docker run -d --name ogbs-skills-xterm \
       -p 127.0.0.1:7681:7681 \
       -e ADMIN_LOGIN_PASSWORD="<your-admin-password>" \
       -e HOME=/tmp -e TERM=xterm-256color \
       -v "$(pwd)/config/managed-skills:/workspace/managed-skills" \
       -v "$(pwd)/config/prompt-overrides.json:/workspace/prompt-overrides.json" \
       tsl0922/ttyd:1.7.8-alpine /bin/sh -ec 'apk add --no-cache bash vim nano su-exec >/dev/null && mkdir -p /etc/vim && printf "set backupcopy=yes\n" >> /etc/vim/vimrc && umask 022 && exec su-exec "$(stat -c %u:%g /workspace/managed-skills)" ttyd -p 7681 -W -c "admin:${ADMIN_LOGIN_PASSWORD}" -w /workspace/managed-skills bash'
     ```

3. Verify control-plane health:
   ```bash
   curl -fsSL http://127.0.0.1:8443/healthz
   # {"ok":true,"service":"open-grokbot-service","version":"0.5.1","sandboxEnabled":true}
   ```

### Option B: Standalone `docker run` (Decoupled Hosts)

1. **On the Sandbox Host** (bind strictly to `127.0.0.1` or a private WireGuard/VLAN IP — never expose `1337..1340` or `6080..6081` publicly; keep `SAND_SUPERVISOR_ENABLED=0`):
   ```bash
   docker run -d \
     --name grokbot-sand \
     --shm-size=2g \
     -p 127.0.0.1:1337:1337 \
     -p 127.0.0.1:1339:1339 \
     -p 127.0.0.1:6080:6080 \
     -p 127.0.0.1:6081:6081 \
     -e SAND_SUPERVISOR_ENABLED=0 \
     -e SAND_DISABLE_TELEMETRY=1 \
     -e SAND_BOX_AUTO_UPDATE=0 \
     -e SAND_EXEC_PEER_TOKEN="<your-peer-token>" \
     -e SAND_GATEWAY_BIND_HOST=0.0.0.0 \
     -e SAND_GATEWAY_TOKEN="<your-gateway-token>" \
     public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest
   ```

2. **On the Control-Plane Host:**
   ```bash
   docker build -t open-grokbot-service:0.5.1 .

   docker run -d \
     --name open-grokbot-service \
     -p 127.0.0.1:8443:8443 \
     -v ogbs-data:/data \
     -v "$(pwd)/src/ported:/app/src/ported:ro" \
     -e PUBLIC_BASE_URL=http://127.0.0.1:8443 \
     -e ADMIN_LOGIN_PASSWORD="<your-admin-password>" \
     -e INFERENCE_PROVIDER=openai-chat \
     -e OPENAI_BASE_URL=https://api.openai.com/v1 \
     -e OPENAI_API_KEY="<your-openai-api-key>" \
     -e OPENAI_MODEL=gpt-4.1 \
     -e SANDBOX_EXEC_URL=http://10.0.0.20:1337 \
     -e SANDBOX_WINDOW_ROUTER_URL=http://10.0.0.20:1339 \
     -e SANDBOX_GATEWAY_URL=http://10.0.0.20:1340 \
     -e SANDBOX_VNC_URL=http://10.0.0.20:6080 \
     -e SANDBOX_FORK_VNC_URL=http://10.0.0.20:6081 \
     -e SANDBOX_EXEC_TOKEN=local \
     -e SANDBOX_EXEC_PEER_TOKEN="<your-peer-token>" \
     -e SANDBOX_GATEWAY_TOKEN="<your-gateway-token>" \
     open-grokbot-service:0.5.1
   ```

### Option C: Fly.io Deployment Guide (Two-App Private 6PN / `flycast` + Single `/data` Volume)

Fly.io enforces **at most 1 persistent volume per Machine**. Because `ogbs-entrypoint.sh` automatically hydrates `/app/src/ported` from `/data/ported-cache`, you can run a clean two-app zero-shared-disk topology on Fly.io using:
- **`ogbs-sand` (Private Sandbox App):** Exposes ports `1337`, `1339`, `6080`, `6081` **exclusively** on Fly.io's private IPv6 `flycast` network (`http://ogbs-sand.flycast:<port>`) with zero public IPv4/IPv6 addresses and `SAND_SUPERVISOR_ENABLED=0`.
- **`ogbs-svc` (Public Control-Plane App):** Exposes a single public TLS edge port (`443 -> 8443`) at `https://ogbs-svc.fly.dev` and mounts a **single** persistent volume at `/data` containing both SQLite state and `/data/ported-cache/e4c9fc7-core.cjs`.

#### 1. Deploy the Private `ogbs-sand` Worker App (`flycast` Internal Only)

Create `fly.sand.toml`:

```toml
app = "ogbs-sand"
primary_region = "iad"

[build]
  image = "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest"

[env]
  # Keep 0 (default): OpenGrokBotService v0.5.1+ handles /box-gateway/* in-process.
  # Do NOT start a second :1340 sand-host inside the sandbox container.
  SAND_SUPERVISOR_ENABLED = "0"
  SAND_DISABLE_TELEMETRY = "1"
  SAND_BOX_AUTO_UPDATE = "0"
  SAND_GATEWAY_BIND_HOST = "0.0.0.0"

[[services]]
  internal_port = 1337
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = true
  [[services.ports]]
    port = 1337

[[services]]
  internal_port = 1339
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = true
  [[services.ports]]
    port = 1339

[[services]]
  internal_port = 6080
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = true
  [[services.ports]]
    port = 6080

[[services]]
  internal_port = 6081
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = true
  [[services.ports]]
    port = 6081

[[vm]]
  size = "shared-cpu-2x"
  memory = "2048mb"
```

Provision `ogbs-sand` with **only** a private `flycast` IPv6 address (no public ingress):

```bash
fly apps create ogbs-sand
fly ips allocate-v6 --private -a ogbs-sand
fly secrets set \
  SAND_EXEC_PEER_TOKEN="<your-peer-token>" \
  SAND_GATEWAY_TOKEN="<your-gateway-token>" \
  -a ogbs-sand
fly deploy -c fly.sand.toml --no-public-ips
```

#### 2. Deploy the `ogbs-svc` Control-Plane App (Single `/data` Volume + Public `443 -> 8443`)

Create `fly.svc.toml` in the `OpenGrokBotService` repository root:

```toml
app = "ogbs-svc"
primary_region = "iad"

[build]
  dockerfile = "Dockerfile"

[env]
  LISTEN_HOST = "0.0.0.0"
  LISTEN_PORT = "8443"
  PUBLIC_BASE_URL = "https://ogbs-svc.fly.dev"
  DATA_DIR = "/data"
  INFERENCE_PROVIDER = "openai-chat"
  OPENAI_BASE_URL = "https://api.openai.com/v1"
  OPENAI_MODEL = "gpt-4.1"
  SANDBOX_WORKER_ID = "fly-sand-1"
  SANDBOX_EXEC_URL = "http://ogbs-sand.flycast:1337"
  SANDBOX_WINDOW_ROUTER_URL = "http://ogbs-sand.flycast:1339"
  SANDBOX_GATEWAY_URL = "http://ogbs-sand.flycast:1340"
  SANDBOX_VNC_URL = "http://ogbs-sand.flycast:6080"
  SANDBOX_FORK_VNC_URL = "http://ogbs-sand.flycast:6081"
  SANDBOX_EXEC_TOKEN = "local"

[mounts]
  source = "ogbs_data"
  destination = "/data"

[http_service]
  internal_port = 8443
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    interval = "15s"
    timeout = "5s"
    grace_period = "10s"
    method = "GET"
    path = "/healthz"

[[vm]]
  size = "shared-cpu-1x"
  memory = "1024mb"
```

Create the single `/data` volume, configure secrets, seed `/data/ported-cache`, and deploy:

```bash
fly apps create ogbs-svc
fly volumes create ogbs_data --region iad --size 10 -a ogbs-svc

fly secrets set \
  ADMIN_LOGIN_PASSWORD="<your-admin-password>" \
  OPENAI_API_KEY="<your-openai-api-key>" \
  SANDBOX_EXEC_PEER_TOKEN="<your-peer-token>" \
  SANDBOX_GATEWAY_TOKEN="<your-gateway-token>" \
  -a ogbs-svc

# Deploy the Machine (or boot once with `sleep infinity` if seeding before first boot),
# then upload your locally extracted src/ported bundle into /data/ported-cache on the single /data volume:
E4C9FC7_SOURCE_DIR=/path/to/official/sand-host npm run extract:core
tar -C src/ported -czf - \
  e4c9fc7-core.cjs \
  agent-isolation/agent-store-worker.cjs \
  extensions/content-search/search-index-worker.cjs \
  diff-worker.js diff-patch-worker.js unified-diff-worker.js pdf-worker.js pdf.worker.mjs \
  | fly ssh console -a ogbs-svc -C "sh -c 'mkdir -p /data/ported-cache && tar -xzf - -C /data/ported-cache && chown -R node:node /data/ported-cache'"

fly machine restart -a ogbs-svc
curl -fsSL https://ogbs-svc.fly.dev/healthz
```

Once `/data/ported-cache/e4c9fc7-core.cjs` resides on the `ogbs_data` volume, every subsequent `fly deploy -c fly.svc.toml` automatically hydrates `/app/src/ported` from `/data/ported-cache` on boot with zero manual steps. In single-volume mode (when `MANAGED_SKILLS_DIR` and `PROMPT_OVERRIDES_FILE` are not explicitly set), first boot also automatically seeds all 19 unmodified official `<id>/SKILL.md` files into `/data/managed-skills/` and a default no-op `/data/prompt-overrides.json` (existing files on `/data` are never overwritten across restarts or deploys, so live edits via `fly ssh console` persist and take effect immediately without restarting).

---

## Desktop Client Launch Guide (`Grok Bot 1.17.0+`)

Always launch the unmodified official desktop client in **isolated self-hosted mode** (`SAND_ISOLATED_DEPLOYMENT=1` and `SAND_DEV_AUTH_FLOW=0`) so all ConnectRPC, PKCE, `WatchGrokBotTranscripts`, and VNC calls point to your `OpenGrokBotService` URL (e.g. `https://ogbs-svc.fly.dev` or `http://127.0.0.1:8443`) while blocking first-party telemetry/cloud domains.

### 1. Linux (`AppImage`)

```bash
SAND_ISOLATED_DEPLOYMENT=1 \
SAND_DEV_AUTH_FLOW=0 \
SAND_BACKEND_URL="https://ogbs-svc.fly.dev" \
SAND_CURSOR_WEBSITE_URL="https://ogbs-svc.fly.dev" \
SAND_DISABLE_TELEMETRY=1 \
SAND_DISABLE_ANALYTICS=1 \
./Grok_Bot_1.17.0.AppImage --user-data-dir="$HOME/.config/GrokBot-OGBS"
```

- **PKCE Browser Launch Tip (Linux AppImage):** In some Linux desktop / FUSE AppImage environments, clicking **Sign in** may not automatically launch your system browser. Simply click **Copy link** in the client sign-in dialog, paste the `/loginDeepControl?...` URL into your browser, enter `<your-admin-password>`, and approve—the desktop client's background `/auth/poll` loop automatically completes the PKCE handshake.

### 2. Windows (PowerShell — Process-Scoped `APPDATA` & `LOCALAPPDATA` Isolation)

> **Important (Windows Account Isolation):** Passing `--user-data-dir` alone on Windows is **not sufficient**—the official Windows build still inspects `%APPDATA%` and `%LOCALAPPDATA%` of the current Windows user and can pick up an existing first-party account session. Always override `$env:APPDATA` and `$env:LOCALAPPDATA` inside the launching PowerShell process alongside `--user-data-dir` for a 100% clean, isolated login:

```powershell
$ProfileRoot = "$HOME\.ogbs-client-profile"
New-Item -ItemType Directory -Force -Path `
  "$ProfileRoot\AppData\Roaming", `
  "$ProfileRoot\AppData\Local", `
  "$ProfileRoot\UserData" | Out-Null

$env:APPDATA = "$ProfileRoot\AppData\Roaming"
$env:LOCALAPPDATA = "$ProfileRoot\AppData\Local"
$env:SAND_ISOLATED_DEPLOYMENT = "1"
$env:SAND_DEV_AUTH_FLOW = "0"
$env:SAND_BACKEND_URL = "https://ogbs-svc.fly.dev"
$env:SAND_CURSOR_WEBSITE_URL = "https://ogbs-svc.fly.dev"
$env:SAND_DISABLE_TELEMETRY = "1"
$env:SAND_DISABLE_ANALYTICS = "1"

& "$HOME\AppData\Local\Programs\Grok Bot\Grok Bot.exe" --user-data-dir="$ProfileRoot\UserData"
```

### 3. macOS

```bash
SAND_ISOLATED_DEPLOYMENT=1 \
SAND_DEV_AUTH_FLOW=0 \
SAND_BACKEND_URL="https://ogbs-svc.fly.dev" \
SAND_CURSOR_WEBSITE_URL="https://ogbs-svc.fly.dev" \
SAND_DISABLE_TELEMETRY=1 \
SAND_DISABLE_ANALYTICS=1 \
/Applications/Grok\ Bot.app/Contents/MacOS/Grok\ Bot --user-data-dir="$HOME/.ogbs-client-profile"
```

---

## Environment Variables Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `LISTEN_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Bind address for the HTTP/ConnectRPC edge server. |
| `LISTEN_PORT` | `8443` | Northbound HTTP/WebSocket listen port (`0` selects an ephemeral port). |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:${LISTEN_PORT}` | External base URL embedded in PKCE redirects, presigned blob URLs, and VNC proxy links. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Durable control-plane directory (`auth.db`, `transcript-ledger.db`, `fts-search.db`, `routines-automations.db`, `blobs/`, `cursor-scratch/`, `managed-skills/`, `prompt-overrides.json`, and optional `ported-cache/`). |
| `MANAGED_SKILLS_DIR` | `${DATA_DIR}/managed-skills` (`/app/config/managed-skills` in Compose) | Directory containing `<id>/SKILL.md` managed skills. Read-only safe when explicitly set (`:ro` bind-mount); when unset, missing builtin skills are auto-seeded once into `${DATA_DIR}/managed-skills` without overwriting user edits. |
| `PROMPT_OVERRIDES_FILE` | `${DATA_DIR}/prompt-overrides.json` (`/app/config/prompt-overrides.json` in Compose) | JSON file (`baseSystemPromptFile`, `appendSystemPrompt`, `replacements`) evaluated live per `/v1/chat/completions` turn; default empty values perform 0 modifications to system prompts or tool descriptions. |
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
| `SANDBOX_EXEC_URL` | `""` (disabled if unset) | Remote `sand` `:1337` `exec-daemon` URL (e.g. `http://sand-worker:1337` or `http://ogbs-sand.flycast:1337`); enables remote sandbox integration when set. |
| `SANDBOX_WINDOW_ROUTER_URL` | Derived from `SANDBOX_EXEC_URL` (`:1339`) | Remote `sand` `:1339` `sand-window-router` URL for secondary X11/browser windows. |
| `SANDBOX_GATEWAY_URL` | Derived from `SANDBOX_EXEC_URL` (`:1340`) | Configured `:1340` gateway URL (`v0.5.1+` responds to `/box-gateway/*` authoritatively in-process; keep `SAND_SUPERVISOR_ENABLED=0` on `sand-worker`). |
| `SANDBOX_VNC_URL` | Derived from `SANDBOX_EXEC_URL` (`:6080`) | Remote `sand` `:6080` primary noVNC/websockify upstream URL. |
| `SANDBOX_FORK_VNC_URL` | Derived from `SANDBOX_EXEC_URL` (`:6081`) | Remote `sand` `:6081` fork-window noVNC/websockify upstream URL. |
| `SANDBOX_WORKER_ID` | `worker-default` | Identifier of the default sandbox worker in `WorkerPoolRegistry`. |
| `SANDBOX_EXEC_TOKEN` | `local` | Bearer token for `sand` `:1337` / `:1339` `exec-daemon`. |
| `SANDBOX_EXEC_PEER_TOKEN` | `undefined` | Optional `x-exec-daemon-peer-token` shared secret matching `SAND_EXEC_PEER_TOKEN`. |
| `SANDBOX_GATEWAY_TOKEN` | `""` | Bearer token matching `SAND_GATEWAY_TOKEN` on `sand`. |
| `SANDBOX_WORKERS_JSON` | `undefined` | Optional JSON array defining a multi-worker pool for multi-tenant isolation. |
| `E4C9FC7_SOURCE_DIR` | `undefined` | Container/host path to official `sand-host` files for `tools/extract-e4c9fc7.mjs`; extracted artifacts are automatically cached into writable `OGBS_PORTED_CACHE_DIR` and `${DATA_DIR}/ported-cache`. |
| `OGBS_PORTED_CACHE_DIR` | `/app/ported-cache` | Primary runtime bundle cache directory checked by `ogbs-entrypoint.sh` before falling back to `${DATA_DIR:-/data}/ported-cache`. |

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
node --experimental-transform-types --test test/v051-*.test.ts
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
