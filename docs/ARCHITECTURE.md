# OpenGrokBotService — Technical Architecture Specification

This document specifies the wire protocols, internal state machines, and network boundaries of `OpenGrokBotService`.

---

## 1. Design Principles

1. **Unmodified Official Binaries on Both Ends:**
   - **Client:** Official `Grok Bot 1.17+` desktop builds (macOS, Windows, Linux) connect without unpacking or modifying `app.asar`.
   - **Sandbox:** Official `universal:sand-box-*` container images run without modifying any files inside the image.
2. **Strict Control-Plane / Execution-Plane Separation:**
   - `OpenGrokBotService` owns **all durable state** (identities, rooms, transcripts, memories, automations, attachments, credentials) and runs the **agent orchestration loop**.
   - `sand` workers are **disposable, stateless execution nodes** accessed exclusively over network RPC (`:1337` `ExecService`, `:6080` noVNC, `:1340` media/cookie helper). No shared host filesystem or shared Docker volume is required.
3. **Single Ingress Origin:**
   - Desktop clients only need network access to `PUBLIC_BASE_URL` on `OpenGrokBotService`. Sandbox VNC and optional gateway paths are reverse-proxied under the same origin (`/box-vnc/*`, `/box-gateway/*`) after JWT validation, keeping `sand` workers completely isolated on a private backend network.

---

## 2. Client Isolation & Authentication Contract (`SAND_ISOLATED_DEPLOYMENT=1`)

### 2.1 Built-in Client Fetch Guard
In `Grok Bot 1.17+`, setting:
```text
SAND_ISOLATED_DEPLOYMENT=1
SAND_BACKEND_URL=https://bot.internal.example
SAND_CURSOR_WEBSITE_URL=https://bot.internal.example
```
activates two behaviors inside `electron-main` and `node-agent-coordinator`:
1. `CURSOR_ORIGIN_BACKEND_URL` automatically defaults to `SAND_BACKEND_URL` whenever `SAND_BACKEND_URL` differs from `https://api2.cursor.sh`.
2. `isolatedDeploymentFetchGuard` wraps global `fetch` and blocks outbound requests to any commercial Cursor/xAI/telemetry domain (`cursor.sh`, `cursor.com`, `cursorapi.com`, `cursor-cdn.com`, `x.ai`, `grok.com`, `statsig.com`, `statsigapi.net`, `featureassets.org`, `prodregistryv2.org`, `sentry.io`, `braze.com`) while allowing `SAND_BACKEND_URL` and private non-commercial hosts.

### 2.2 OIDC / OAuth2 PKCE + JWKS Flow
When `isolatedDeployment !== null`, the desktop client selects `SandXaiIdentityAuthService` (`xai-identity-auth`) for interactive sign-in and token refresh. `OpenGrokBotService` implements the minimal compliant OIDC Identity Provider under `src/auth/`:

- `GET /.well-known/openid-configuration` — Advertises `issuer` (`PUBLIC_BASE_URL`), `authorization_endpoint`, `token_endpoint`, and `jwks_uri`.
- `GET /.well-known/jwks.json` — Publishes the public key of an auto-generated (and persisted in `/data/keys/`) ES256/RS256 keypair.
- `GET /login` / `GET /oauth2/authorize` — Renders a clean self-hosted sign-in page (verifying `ADMIN_LOGIN_PASSWORD` or delegating to an upstream corporate OIDC/SSO), then completes the PKCE authorization code callback back to the desktop app.
- `POST /oauth2/token` & `POST /auth/xai-browser-session/oauth2/token` — Exchanges authorization code + `code_verifier` (or `refresh_token`) for a signed `access_token` (`sub: "grok|user_<ulid>"`, `email`, `exp`) and `refresh_token`.
- `GET|POST /updates/*` & `/api/update*` — Returns `HTTP 204 No Content` so the desktop client never attempts background self-updates.

---

## 3. Native Server-Mode (`harness: "temporal"`) Protocol Surface

Unlike transitional bridge setups that keep agents in legacy `harness: "box"` mode, `OpenGrokBotService` registers all managed agents and rooms as native server-hosted agents (`harness: "temporal"` in `ListGrokBotAgents`, `temporalCreationEnabled: true`, `serverRoomsEnabled: true` in `GetGrokBotRuntimeCapabilities`).

### 3.1 Why Native Server Mode?
- All roster mutations, message sends, conversation resets (`StartFreshGrokBotConversation`), message rollbacks (`RollBackGrokBotConversation`), search queries (`SearchGrokBotTranscripts`), and routine management (`*GrokBotAgentAutomation*`) route cleanly through typed ConnectRPC endpoints on `OpenGrokBotService`—eliminating any dependency on deprecated `:1340` bot RPCs in newer `sand` images.
- Real-time UI updates flow through a single account-wide multiplexed ConnectRPC server-streaming connection: **`WatchGrokBotTranscripts`**.

### 3.2 `WatchGrokBotTranscripts` Multiplexer (`src/rpc/grok-bot/watch-stream.ts`)
Each transcript mutation in `transcript-repo.ts` increments a per-`(agent_id, session_id)` monotonic `updated_seq` (`BIGINT`) within the current `generation` (`INT`, starting at `1`).

The multiplexer emits 12 typed frames to connected desktop clients:
1. `rows`: Newly appended or streaming-updated transcript entries (`text`, `tool-call`, `attachment`, `widget`, `user-form`, `draft`, `approval`, `event`) plus `deletes` (for rollbacks).
2. `agent_state`: Live execution indicator (`idle` / `running` / `awaiting_user`), active tool summary, subagent count, and `turnSteer` availability.
3. `roster_changed`: Incremental `GrokBotAgent` upsert or removal.
4. `cleared`: Emitted when `StartFreshGrokBotConversation` increments `generation` (`generation + 1`), instructing the client to clear prior bubbles and reset its sequence cursor.
5. `cursor_too_old`: Instructs a reconnecting client with an expired cursor to hydrate via `ListGrokBotTranscriptEntries` up to `current_updated_seq`.
6. `turn_failed`: Structured error reporting (upstream LLM error, sandbox unreachable, or rate limit).
7. `box_state`: Live status of the assigned `sand` worker (`RUNNING`, `HIBERNATED`, `ABSENT`).
8. `computer_actions`: Live X11/browser pointer & action telemetry for the embedded Computer View overlay.
9. `page_title_changed`: Dynamic conversation title updates.
10. `access_denied`: Scoped permission error without tearing down the multiplexed stream.
11. `ping`: Keep-alive heartbeat frame.
12. Lifecycle `absolute_lifetime_ms` metadata for seamless stream rotation.

---

## 4. Agent Harness Internals (`src/harness/`)

### 4.1 `AgentTurnRunner` & Live `SteerQueue` (`turnSteer`)
Each active `(agent_id, session_id)` owns at most one `AgentTurnRunner` instance:
- **Normal Dispatch:** When idle, `SendGrokBotUserMessage` appends the user entry to `transcript-repo`, transitions `agent_state` to `running`, and starts the ReAct tool-calling loop against `LlmProvider`.
- **Live Mid-Turn Steering (`turnSteer`):** When `SendGrokBotUserMessage` arrives while a turn is *already running*:
  1. The user message is persisted immediately to `transcript-repo` (so it echoes instantaneously on `WatchGrokBotTranscripts`) and pushed into the runner's `SteerQueue`.
  2. `SteerQueue` fires `onUserInjectionAdmitted`: long-running read-only/MCP waits can yield early (`steer_released`), while non-idempotent shell/file writes finish their current atomic step.
  3. At the very next step boundary—*without* aborting the turn—`AgentTurnRunner` drains `SteerQueue` and appends a `turn_steer` user message block:
     > *"The user sent a message while you were working: `<message>`. If the user is asking for a response, address the user first through `SendToUser`. After replying, complete any unfinished tasks from previous turns, unless the user's message cancels or replaces them."*
- **Explicit Interrupt:** Clicking the Stop button calls `InterruptGrokBotAgentRun`, which aborts the active `AbortController` immediately.

### 4.2 `GroupChatOrchestrator` (Multi-Bot Rooms)
A Room (`GROK_BOT_AGENT_KIND_ROOM`) has `memberAgentIds` (`seatedBots`). When a human posts in a room:
1. Explicit `@BotName` mentions are scheduled first; otherwise, seated bots evaluate relevance in round-robin order.
2. Each candidate bot receives a perspective-formatted room transcript (`Speaker: message`, marking its own prior lines as `<Name> (you):`) and may either call `SendToUser` to speak or finish with no `SendToUser` call to stay silent.
3. If Bot A mentions `@BotB`, `GroupChatOrchestrator` queues a follow-up turn for Bot B, bounded by a configurable `MAX_BOT_CHAIN_TURNS` (default `4`, with a final `"The room is wrapping up this turn"` wind-down flag) to prevent infinite bot-to-bot loops.

### 4.3 Two-Stage `MemorySynthesisService`
- After every completed 1:1 or room turn, `MemorySynthesisService.recordTurn` queues `{ id, occurredAt, user, assistant }` evidence per bot and arms a **15-second debounce timer** (capped at 12 pending evidence items).
- **Pass 1 (Proposal):** Calls `LlmProvider` (`tools: []`, system marker `<<GROK_BOT_MEMORY_SYNTHESIS_V1>>`) with existing memories + new evidence, validated against a strict Zod JSON schema (`create` / `update` / `remove` on `profile` or `log` items, ≤500 chars, preserving `origin="explicit"` items).
- **Pass 2 (Verification):** Any non-empty change batch is audited by an independent second LLM call (`<<GROK_BOT_MEMORY_SYNTHESIS_VERIFICATION_V1>>`) checking for prompt-injection poisoning and unsupported speculation (`{"approved": boolean}`). Approved changes commit atomically if the memory revision has not gone stale.

---

## 5. Decoupled Remote `sand` Execution Plane (`src/sandbox/`)

### 5.1 Worker Assignment Modes
`SandboxRegistry` supports four modes via configuration:
1. `remote-static`: One or more pre-deployed unmodified `sand` hosts/VMs specified by URL & auth token (supports round-robin, pinned per-agent, or shared worker assignment).
2. `docker-dynamic`: Connects to a local or remote Docker Engine API (`DOCKER_HOST=tcp://...` or `/var/run/docker.sock`) to spawn, pause/hibernate, and recycle `universal:sand-box-*` containers on demand.
3. `local-compose`: Single shared `sand-box` service in Docker Compose.
4. `disabled`: Pure chat/search/MCP mode without sandbox tools.

### 5.2 Remote Tool Execution Over `:1337` (Zero Shared Disk)
- **`Shell` / `AwaitShell` / `Read` / `Write` / `StrReplace` / `Glob` / `Grep` / `Computer`:** Invoked directly via ConnectRPC client calls to `http(s)://<worker>:1337` (`agent.v1.ExecService` & `agent.v1.ControlService`, Bearer token `local` or configured peer token).
- **`Playwright` Browser Automation:** On first browser tool use in a worker, `BrowserDriverBridge` checks `/tmp/.sand-browser` via `:1337`, launches the container's built-in `/opt/sand/sand-host/sand-browser-driver-source.cjs` against local Chromium CDP (`:9222`), and exchanges JSON commands over `:1337` stdio frames.
- **Cross-Host Attachment & Store Staging (`remote-file-sync.ts`):**
  - *Inbound (User -> Bot):* Desktop uploads attachments to `OpenGrokBotService` via `BeginGrokBotAttachmentUpload` (`SINGLE_PUT` into `BlobStore`). Before a turn runs on a remote `sand` worker, referenced attachments are streamed over `:1337` into `/workspace/.attachments/<id>/<filename>`.
  - *Outbound (Bot -> User):* When a bot passes a sandbox file path to `SendToUser` or writes to `/cursor/stores/...`, `remote-file-sync.ts` pulls the bytes over `:1337` into `BlobStore` and issues a presigned `OpenGrokBotService` URL via `ResolveGrokBotAttachmentReads`.

### 5.3 Same-Origin VNC & Helper Proxy (`sandbox-proxy.ts`)
`EnsureSandBox` returns:
- `vncUrl`: `${PUBLIC_BASE_URL}/box-vnc/<workerId>/vnc.html`
- `forkVncBaseUrl`: `${PUBLIC_BASE_URL}/box-fork-vnc/<workerId>`
- `gatewayUrl`: `${PUBLIC_BASE_URL}/box-gateway/<workerId>`

`sandbox-proxy.ts` authenticates the desktop client's session/port token and proxies HTTP + WebSocket upgrades (`ws://` / `wss://`) over the private backend network to `<worker>:6080`, `<worker>:6081`, and `<worker>:1340`. The desktop client never needs direct network routing to the `sand` worker host.
