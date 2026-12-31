# OpenGrokBotService

An open-source, self-hosted control plane and agent orchestration backend for the official **Grok Bot** desktop client (`1.17+`).

`OpenGrokBotService` implements the `aiserver.v1.GrokBotService` ConnectRPC protocol suite and the built-in isolated-deployment OIDC contract (`SAND_ISOLATED_DEPLOYMENT=1`). It allows **unmodified** official Grok Bot desktop builds (macOS, Windows, Linux) to run 100% privately against your own LLM endpoints and **unmodified** official `sand` sandbox containers—with zero traffic sent to `cursor.sh`, `cursor.com`, `x.ai`, or third-party telemetry endpoints.

> **Status:** Architecture & Design Phase (pre-implementation specification). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the deep-dive protocol and subsystem design.

---

## Why OpenGrokBotService?

Starting around `0.7x` through `1.17+`, Grok Bot migrated its agent loop, multi-bot group chat orchestration, long-term memory synthesis, and scheduled automations out of the local `sand-host` (`:1340`) container into a proprietary cloud Temporal control plane (`GrokBotService`). Meanwhile, the official `sand` container image became a stateless, passive execution worker (`exec-daemon` on `:1337` + X11/Chromium VNC on `:6080`).

While the official desktop client includes a first-party enterprise air-gap flag (`SAND_ISOLATED_DEPLOYMENT=1`), no self-hosted server implementation has been publicly released.

**`OpenGrokBotService` fills that missing server piece:**

- **Zero Client Patching:** Works with unmodified, Apple-notarized / signed official `Grok Bot 1.17+` desktop apps using native `SAND_ISOLATED_DEPLOYMENT=1` environment variables and standard OIDC/PKCE browser sign-in.
- **Zero Sandbox Image Patching:** Drives unmodified official `public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-*` containers remotely over `:1337` (`agent.v1.ExecService` / `ControlService`).
- **Independent Decoupled Deployment:** `OpenGrokBotService` (the stateful control plane & agent brain) and `sand` workers (the stateless execution sandboxes) **do not require shared disk volumes** and can be deployed on completely separate servers, VMs, or networks.
- **Full Local Agent Brain:**
  - **1:1 Agent Loop & Live Turn Steering (`turnSteer`):** Multi-step tool execution (`Shell`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Computer` X11 GUI, `Playwright` browser automation) plus mid-turn user interjection without aborting in-progress work.
  - **Multi-Bot Collaboration Rooms:** `GroupChatOrchestrator` with `@mention` routing, peer-to-peer turn handoffs, and anti-loop turn budgets.
  - **Two-Stage LLM Memory Synthesis:** Debounced background memory extraction (`profile` & `log` facts) paired with an independent LLM prompt-injection / hallucination verification pass.
  - **Always-On Automations:** Server-hosted Cron, interval, and webhook triggers that fire reliably even while sandbox workers are idle or restarted.
  - **Bring Your Own Models:** Pluggable OpenAI-compatible chat/tool-calling streaming providers (OpenAI, xAI Grok, Anthropic gateways, DeepSeek, vLLM, Ollama) plus optional Whisper STT and TTS endpoints.

---

## High-Level Architecture

```text
┌────────────────────── Unmodified Desktop Client (Mac / Win / Linux) ─────────────────────┐
│  Grok Bot 1.17+                                                                          │
│  Env: SAND_ISOLATED_DEPLOYMENT=1                                                         │
│       SAND_BACKEND_URL=https://bot.internal.example                                      │
│       SAND_CURSOR_WEBSITE_URL=https://bot.internal.example                               │
└────────────────────────────────────────────┬─────────────────────────────────────────────┘
                                             │ Single HTTPS / HTTP Endpoint
                                             │ (ConnectRPC + OIDC + Multiplexed Stream + VNC Proxy)
                                             ▼
┌──────────────────────────── Host A: OpenGrokBotService (Control Plane) ──────────────────┐
│                                                                                          │
│  1. Protocol & Auth Edge                                                                 │
│     • OIDC / OAuth2 PKCE + JWKS (/.well-known/*, /login, /oauth2/token)                  │
│     • Auto-update neutralizer (/updates/* -> 204 No Content)                             │
│     • ConnectRPC Services: GrokBotService, DashboardService, AgentStoreService, AiService│
│     • Multiplexed Stream: WatchGrokBotTranscripts (12 frame types, monotonic seq/gen)    │
│     • Same-Origin Authenticated Proxy: /box-vnc/* & /box-gateway/*                       │
│                                                                                          │
│  2. Agent Harness (Stateful Brain)                                                       │
│     • AgentTurnRunner + SteerQueue (live mid-turn user interjection)                     │
│     • GroupChatOrchestrator (multi-bot room speaker selection & @mention handoff)        │
│     • MemorySynthesisService (15s debounce + 2-stage LLM proposal & verification)        │
│     • AutomationScheduler (cron / webhook / manual triggers)                             │
│                                                                                          │
│  3. Persistence & Model Providers                                                        │
│     • SQLite / PostgreSQL (accounts, agents, rooms, transcripts + FTS, memories, jobs)   │
│     • Blob Store (local disk or S3/MinIO for attachments & AgentStore files)             │
│     • OpenAI-compatible Chat / Tool-Stream, Whisper STT, TTS, and WebSearch adapters     │
└───────────────────┬──────────────────────────────────────────────────┬───────────────────┘
                    │ Network RPC over LAN / VPN / mTLS                │ HTTPS
                    │ (:1337 ExecService, :6080 VNC, :1340 Helper)     ▼
                    ▼                                         [Your LLM / STT / TTS API]
┌───────────────────┴───────────────────────┐
│  Host B (or Pool): Unmodified `sand` VM/Pod│
│  Image: universal:sand-box-latest         │
│  • :1337 /exec-daemon (Shell, FS, X11,    │
│          Playwright driver execution)     │
│  • :6080 noVNC virtual desktop            │
│  • :1340 sand-host (cookie/media helper)  │
│  * Zero shared host volumes required *    │
└───────────────────────────────────────────┘
```

---

## Flexible Deployment Topologies

`OpenGrokBotService` is explicitly designed so the **Control Plane (`service`)** and the **Execution Sandbox (`sand`)** can be deployed independently or together.

### Topology A: Distributed / Independent Deployment (Recommended for Production)

Run `OpenGrokBotService` on a lightweight, always-on server (e.g., 1 vCPU / 1 GB RAM) where your SQLite/Postgres database and memories live, and run one or more heavy `sand` containers on separate worker machine(s) (e.g., dedicated Linux box or cloud VM with abundant CPU/RAM for browsers and builds).

1. **On Worker Host B (`sand` node):**
   ```bash
   docker run -d \
     --name grokbot-sand-worker-01 \
     --restart unless-stopped \
     --shm-size=2g \
     -p 10.0.0.20:1337:1337 \
     -p 10.0.0.20:1340:1340 \
     -p 10.0.0.20:6080:6080 \
     -e SAND_DISABLE_TELEMETRY=1 \
     -e SAND_BOX_AUTO_UPDATE=0 \
     -e SAND_GATEWAY_BIND_HOST=0.0.0.0 \
     -e SAND_BACKEND_URL=https://bot.internal.example \
     --add-host api2.cursor.sh:127.0.0.254 \
     --add-host api3.cursor.sh:127.0.0.254 \
     --add-host api.cursor.com:127.0.0.254 \
     --add-host statsigapi.net:127.0.0.254 \
     public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-latest
   ```
   *(Bind `1337/1340/6080` only to your private LAN / WireGuard / Tailscale IP `10.0.0.20` so only `OpenGrokBotService` can reach the worker.)*

2. **On Control-Plane Host A (`OpenGrokBotService`):**
   ```bash
   docker run -d \
     --name open-grokbot-service \
     --restart unless-stopped \
     -p 8443:8443 \
     -v ./data:/data \
     -e PUBLIC_BASE_URL=https://bot.internal.example \
     -e ADMIN_LOGIN_PASSWORD=change-me \
     -e LLM_BASE_URL=https://api.openai.com/v1 \
     -e LLM_API_KEY=sk-xxxx \
     -e LLM_DEFAULT_MODEL=gpt-4.1 \
     -e SANDBOX_MODE=remote-static \
     -e SANDBOX_NODES='[{"id":"worker-01","execUrl":"http://10.0.0.20:1337","execToken":"local","gatewayUrl":"http://10.0.0.20:1340","vncUrl":"http://10.0.0.20:6080"}]' \
     ghcr.io/your-org/open-grokbot-service:latest
   ```
   All file transfers, attachment staging, shell execution, X11 computer use, Playwright browser sessions, and VNC WebSocket proxying occur purely over the network between Host A and Host B. Restarting or wiping Host B never affects conversations, memories, or scheduled automations on Host A.

### Topology B: Single-Host Docker Compose

Deploy both `open-grokbot-service` and `sand-box` on a single machine over an internal Docker bridge network, exposing only port `8443` externally (see `deploy/docker-compose.all-in-one.yml`).

### Topology C: Headless / No-Sandbox Mode (`SANDBOX_MODE=disabled`)

Run `OpenGrokBotService` purely as a lightweight chat, memory, multi-bot room, web-search, and MCP orchestration backend without any `sand` container attached. Sandbox-dependent tools (`Shell`, `Computer`, `Playwright`) are automatically omitted from the toolset until a `sand` worker is registered.

---

## Connecting the Official Desktop App

No modification to `app.asar` or OS keychains is required. Launch official **Grok Bot `1.17.0+`** with the built-in isolated deployment variables pointing to your `PUBLIC_BASE_URL`:

**macOS:**
```bash
export SAND_ISOLATED_DEPLOYMENT=1
export SAND_BACKEND_URL="https://bot.internal.example"
export SAND_CURSOR_WEBSITE_URL="https://bot.internal.example"
export SAND_DISABLE_TELEMETRY=1
export SAND_DISABLE_ANALYTICS=1
"/Applications/Grok Bot.app/Contents/MacOS/Grok Bot"
```

**Linux:**
```bash
SAND_ISOLATED_DEPLOYMENT=1 \
SAND_BACKEND_URL="https://bot.internal.example" \
SAND_CURSOR_WEBSITE_URL="https://bot.internal.example" \
SAND_DISABLE_TELEMETRY=1 \
SAND_DISABLE_ANALYTICS=1 \
./Grok_Bot_1.17.0.AppImage
```

**Windows (PowerShell):**
```powershell
$env:SAND_ISOLATED_DEPLOYMENT = "1"
$env:SAND_BACKEND_URL = "https://bot.internal.example"
$env:SAND_CURSOR_WEBSITE_URL = "https://bot.internal.example"
$env:SAND_DISABLE_TELEMETRY = "1"
$env:SAND_DISABLE_ANALYTICS = "1"
& "$env:LOCALAPPDATA\Programs\Grok Bot\Grok Bot.exe"
```

> **TLS Note:** Standard `http://` works out of the box on private IPs/LANs. For `https://` with a public certificate (Let's Encrypt / Caddy / Cloudflare), no client certificate setup is needed. For private self-signed `https://`, install your Root CA into the OS system trust store once (Grok Bot spawns Node utility processes with `NODE_USE_SYSTEM_CA=1`).

Click **Sign in** inside the app: your browser opens `${PUBLIC_BASE_URL}/login`, authenticates against your self-hosted OIDC endpoint, and stores the session natively in macOS Keychain / Windows DPAPI / Linux Secret Service.

---

## Planned Repository Directory Structure

The codebase is organized as a clean, modular TypeScript project (`Node.js 22+`), strictly separating protocol transport, authentication, stateful agent orchestration, model providers, persistence, and remote sandbox execution:

```text
OpenGrokBotService/
├── README.md
├── LICENSE
├── package.json
├── tsconfig.json
├── .env.example
│
├── docs/
│   ├── ARCHITECTURE.md              # Protocol specification, state machines & dataflows
│   ├── DEPLOYMENT.md                # Distributed, single-host, TLS & multi-worker guides
│   └── PROTOCOL_COMPATIBILITY.md    # Client version matrix (1.17.x+) & RPC coverage table
│
├── deploy/
│   ├── Dockerfile                   # Lightweight Node.js 22 image for OpenGrokBotService
│   ├── docker-compose.service.yml   # Standalone control-plane deployment (Host A)
│   ├── docker-compose.sandbox.yml   # Standalone official sand-box worker deployment (Host B)
│   ├── docker-compose.all-in-one.yml# Co-located single-host deployment
│   └── Caddyfile.example            # Optional automatic HTTPS & WebSocket reverse proxy
│
├── proto/                           # Protobuf / ConnectRPC descriptors & generated types
│   ├── aiserver/v1/
│   │   ├── grok_bot_service.proto   # Roster, rooms, turns, WatchGrokBotTranscripts, cards, routines
│   │   ├── dashboard_service.proto  # Account profile, access gates, quota & machine registration
│   │   ├── agent_store_service.proto# Persistent agent files, presigned reads/writes & canvases
│   │   └── ai_service.proto         # TranscribeAudio (STT), TextToSpeech (TTS) & feedback
│   └── agent/v1/
│       └── exec_service.proto       # Remote :1337 ExecService, ControlService, Pty & Tmux schemas
│
├── src/
│   ├── index.ts                     # Process bootstrap & graceful shutdown
│   ├── config/
│   │   ├── env.ts                   # Typed environment & configuration loader (Zod)
│   │   └── capabilities.ts          # Runtime capability flags advertised to desktop clients
│   │
│   ├── server/                      # HTTP/1.1 & HTTP/2 Server + Same-Origin Reverse Proxy
│   │   ├── http-server.ts           # Main request router (ConnectRPC, OIDC, Updates, Proxy)
│   │   ├── connect-framing.ts       # Unary & ServerStreaming Connect envelope codec (proto/json/gzip)
│   │   ├── updates-handler.ts       # /api/update & /updates/* -> 204 No Content neutralizer
│   │   └── sandbox-proxy.ts         # Authenticated HTTP + WS reverse proxy (/box-vnc, /box-gateway)
│   │
│   ├── auth/                        # Self-Hosted OIDC / OAuth2 PKCE Identity Provider
│   │   ├── jwks.ts                  # Auto-generated RSA/ES256 signing keypair & /.well-known/jwks.json
│   │   ├── oidc-discovery.ts        # /.well-known/openid-configuration for SAND_ISOLATED_DEPLOYMENT
│   │   ├── login-portal.ts          # Minimal /login HTML UI (password / 1-click / upstream SSO hook)
│   │   ├── oauth-token.ts           # /oauth2/token, /auth/poll & refresh token rotation
│   │   └── auth-middleware.ts       # Bearer JWT & sandbox peer-credential verification
│   │
│   ├── rpc/                         # ConnectRPC Service Implementations
│   │   ├── grok-bot/
│   │   │   ├── roster-handlers.ts   # List/Create/Update/Delete agents, main-agent & client state
│   │   │   ├── room-handlers.ts     # CreateGrokBotRoom, SetGrokBotRoomMembers & seatedBots projection
│   │   │   ├── turn-handlers.ts     # SendGrokBotUserMessage, Interrupt, StartFresh & RollBack
│   │   │   ├── watch-stream.ts      # WatchGrokBotTranscripts 12-frame account multiplexer
│   │   │   ├── card-handlers.ts     # Widget, UserForm, Draft, Secret & Tool/AutoReview approvals
│   │   │   ├── routine-handlers.ts  # Agent & account-wide Automations CRUD + RunNow + Webhooks
│   │   │   ├── attachment-handlers.ts# Begin/Presign/Complete attachment uploads & presigned reads
│   │   │   ├── search-handlers.ts   # SearchGrokBotTranscripts (messages & files FTS)
│   │   │   └── sandbox-handlers.ts  # EnsureSandBox & GetSandBoxRunState lease/URL issuer
│   │   ├── dashboard-handlers.ts    # GetMe, GetSandAccessStatus, GetSandUsageStatus, PrivacyMode
│   │   ├── agent-store-handlers.ts  # ReadAgentStoreFile, ListAgentStoreDirectory, Presign*
│   │   └── ai-handlers.ts           # TranscribeAudio, TextToSpeech & ReportAgentFeedback
│   │
│   ├── harness/                     # Core Agent Brain (Adapted from grok-bot-harness / host)
│   │   ├── runner/
│   │   │   ├── agent-turn-runner.ts # Multi-step ReAct / tool-calling execution loop
│   │   │   ├── steer-queue.ts       # Mid-turn user message injection (turnSteer) & slow-tool release
│   │   │   ├── prompt-assembler.ts  # Persona, memory facts, room context & reminder composition
│   │   │   ├── context-compactor.ts # Token window tracking & episode self-summarization
│   │   │   └── subagent-manager.ts  # Delegated background Task / executor subagent lifecycle
│   │   ├── rooms/
│   │   │   ├── group-orchestrator.ts# Multi-bot speaker scheduling, @mention priority & wind-down
│   │   │   └── room-transcript.ts   # Shared room view -> per-member perspective formatter
│   │   ├── memory/
│   │   │   ├── memory-service.ts    # Explicit UpdateState tool + profile/log memory CRUD
│   │   │   └── memory-synthesis.ts  # 15s debounced LLM extraction + independent verification pass
│   │   ├── automations/
│   │   │   ├── cron-scheduler.ts    # Persistent cron & interval scheduler
│   │   │   └── webhook-runner.ts    # Inbound webhook credential check & turn trigger
│   │   └── tools/
│   │       ├── tool-registry.ts     # Dynamic per-turn toolset assembly
│   │       ├── messaging-tools.ts   # SendToUser, React, AskUserForm, ShowWidget, DraftMessage
│   │       ├── memory-tools.ts      # UpdateState / RecallMemory
│   │       ├── web-tools.ts         # WebFetch & pluggable WebSearch
│   │       └── sandbox-tools.ts     # Shell, AwaitShell, Read, Write, StrReplace, Glob, Grep,
│   │                                # Computer (X11), Playwright Browser & GenerateImage
│   │
│   ├── sandbox/                     # Decoupled Remote `sand` Worker Subsystem (Zero Shared Disk)
│   │   ├── sandbox-registry.ts      # Static remote worker pool, health checks & agent-to-box leases
│   │   ├── docker-provisioner.ts    # Optional dynamic Docker/K8s on-demand container lifecycle
│   │   ├── exec-daemon-client.ts    # ConnectRPC client for remote :1337 (ExecService/ControlService)
│   │   ├── browser-driver-bridge.ts # Remote Playwright driver staging & stdio IPC over :1337
│   │   └── remote-file-sync.ts      # Network attachment staging & bot artifact pull over :1337/:1340
│   │
│   ├── providers/                   # External AI & Search Integrations
│   │   ├── llm-provider.ts          # Streaming OpenAI-compatible Chat Completions / Responses adapter
│   │   ├── audio-provider.ts        # OpenAI-compatible Whisper STT & TTS synthesis (+ WAV fallback)
│   │   ├── image-provider.ts        # OpenAI-compatible / custom image generation adapter
│   │   └── search-provider.ts       # Tavily / SearXNG / Brave / DuckDuckGo WebSearch adapters
│   │
│   └── storage/                     # Durable State & Persistence Layer
│       ├── db.ts                    # SQLite (WAL + FTS5) / PostgreSQL connection & migrations
│       ├── repositories/
│       │   ├── agent-repo.ts        # Agents, rooms, memberships & runtime settings
│       │   ├── transcript-repo.ts   # Ordered entries, monotonic updated_seq, generations & rollback
│       │   ├── memory-repo.ts       # Explicit & synthesized profile/log memory records
│       │   └── automation-repo.ts   # Scheduled routines, webhook tokens & run history
│       └── blob-store.ts            # Local filesystem or S3-compatible object store for attachments
│
└── tests/
    ├── protocol/                    # ConnectRPC wire framing & WatchGrokBotTranscripts stream tests
    ├── harness/                     # Turn runner, turnSteer, group chat & memory synthesis unit tests
    └── integration/                 # End-to-end tests against a live remote `sand` container (:1337)
```

---

## Code Heritage & Clean-Room Design Strategy

Rather than lifting the monolithic 0.18 `sand-host` bundle wholesale (which was tightly coupled to a local loopback container, legacy `:1340` SSE RPCs, and 30+ telemetry/upgrade/Statsig extensions), `OpenGrokBotService` combines the strongest parts of three sources:

1. **Modern `1.17+` ConnectRPC & OIDC Edge (New Clean Implementation):**
   Built directly against the `1.17+` protobuf descriptors (`GrokBotService`, `WatchGrokBotTranscripts` multiplexed streaming, `AgentStoreService`, and `SAND_ISOLATED_DEPLOYMENT=1` OIDC/JWKS).
2. **Agent Brain Domain Logic (Selectively Adapted from `grok-bot-harness` & `0.18-reconstructed/source/host`):**
   Reuses the proven prompt contracts, tool schemas, `GroupChatOrchestrator` speaker-arbitration rules, two-stage `MemorySynthesisService` prompts (`<<GROK_BOT_MEMORY_SYNTHESIS_V1>>` + verification), and `Automation` cron triggers—rewritten as clean, telemetry-free TypeScript services backed by SQLite/PostgreSQL.
3. **Network-First Sandbox Execution (`:1337` `ExecService`):**
   Adapts `box-remote-accessor` to communicate strictly over ConnectRPC (`http(s)://worker:1337`) with network-based attachment staging (`remote-file-sync.ts`), ensuring `OpenGrokBotService` and `sand` workers remain 100% decoupled.

---

## Implementation Roadmap

- **Milestone 1 — Core Server, OIDC Auth & Persistence:**
  Project scaffolding, protobuf generation, `SAND_ISOLATED_DEPLOYMENT=1` OIDC/JWKS login flow, `/updates` neutralizer, SQLite repositories, agent/room CRUD, and `WatchGrokBotTranscripts` real-time stream multiplexer.
- **Milestone 2 — 1:1 Agent Turn Runner & OpenAI-Compatible Streaming:**
  `SendGrokBotUserMessage` -> `AgentTurnRunner` loop, OpenAI-compatible streaming tool-call adapter, `StartFreshGrokBotConversation` / `RollBackGrokBotConversation` (generation increment), and live `turnSteer` mid-turn user interjection.
- **Milestone 3 — Decoupled Remote `sand` Worker Integration (`:1337` + VNC Proxy):**
  `ExecDaemonClient` (`Shell`, `Read`, `Write`, `StrReplace`, `Glob`, `Grep`, `Computer`), remote `Playwright` browser driver bridge, network attachment sync, `EnsureSandBox`, and same-origin `/box-vnc` WebSocket proxy.
- **Milestone 4 — Multi-Bot Rooms, Memory Synthesis, Automations & Cards:**
  `GroupChatOrchestrator` multi-bot rooms, 2-stage background `MemorySynthesisService`, persistent `AutomationScheduler`, FTS transcript/file search, interactive approval/form/widget/draft cards, and STT/TTS audio endpoints.
- **Milestone 5 — Container Packaging & Multi-Node Provisioning:**
  Production `Dockerfile`, standalone `service` vs standalone `sandbox` Compose manifests, and optional dynamic Docker worker pool provisioner.

---

## License

MIT
