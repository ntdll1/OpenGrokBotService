# Sandbox Execution (`:1337`) and Reverse `local-exec-daemon` Specification

This document specifies how `OpenGrokBotService` executes tools against decoupled remote `sand` containers over `:1337` and documents the reverse NAT-traversal protocol used by the desktop client's bundled `local-exec-daemon` (`asar-1.17/dist/local-exec-daemon/main.cjs`).

---

## 1. Remote `sand` Container Execution (`:1337`)

### 1.1 Exposed Services and Authentication inside Official `sand` Images
Unmodified official `universal:sand-box-*` containers (`520daed+`) run `/exec-daemon/index.js` on port `:1337` (`--auth-token local`, `--pty-websocket-port 1338`), `/usr/local/bin/sand-window-router.mjs` on port `:1339` (multiplexing secondary X11/browser display `:14000 + display` daemons), `sand-host` desktop status on `:1340`, and noVNC on `:6080` (`:6081` for forked windows).
- **Bearer & Built-In Peer-Token Authentication:** Every ConnectRPC call to `:1337` and `:1339` carries `Authorization: Bearer ${SANDBOX_EXEC_TOKEN}` (`local` by default). In addition, official `520daed+` images include `/usr/local/bin/box-exec-peer-auth.sh`: passing `-e SAND_EXEC_PEER_TOKEN=<secret>` seals its SHA-256 digest in `/run/sand-exec-peer-auth/token.sha256` (unsetting the env var before user code runs) and enforces `x-exec-daemon-peer-token: <secret>` on every non-local connection to `:1337` and `:1339`. Secondary-window requests on `:1339` (`display >= 2`) MUST also include **both** `x-sand-display: <display>` and `x-sand-window-owner: <boundOwnerToken>` (matching `/tmp/sand-window-tokens.d/<display>`, never dialing container-internal `:14001+` ports directly).
- **Single Multiplexed `Exec` Stream:** `:1337` and `:1339` expose `agent.v1.ExecService`, `agent.v1.ControlService`, `agent.v1.PtyHostService`, and `agent.v1.TmuxSessionService`. Verified against `host-main.cjs` (`p5n`), `agent.v1.ExecService` exposes a single bidirectional streaming RPC — **`Exec` (`ExecServerMessage` <-> `ExecStreamElement`)** — where `Shell` (foreground & background jobs), `Read`, `Write`, `Delete`, `Ls`, `Grep`, `RequestContext`, and X11 `ComputerUse` actions are `oneof` message variants inside `ExecServerMessage`.

### 1.2 Playwright Browser Automation Over `:1337`
Official `sand` images include Chromium with local CDP debugging (`:9222..9400`) and `/opt/sand/sand-host/sand-browser-driver-source.cjs`.
- `OpenGrokBotService` does **not** connect directly to `:9222` or `:1340`, nor does it bundle proprietary driver code in its repository.
- Verified against `/opt/sand/sand-host/sand-browser-driver-source.cjs` (which is a CommonJS module exporting `SAND_BROWSER_DRIVER_SOURCE` and `SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND` rather than a standalone CLI entrypoint), `OpenGrokBotService` runs a one-line `:1337` bootstrap command inside the container that imports `/opt/sand/sand-host/sand-browser-driver-source.cjs`, materializes `SAND_BROWSER_DRIVER_SOURCE` into `/tmp/.sand-browser/driver-<hash>.mjs`, and `exec`s `SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND` (`--stdin --session`), exchanging JSON commands over stdio framed by `__SAND_BROWSER_READY__`, `__SAND_BROWSER_ACK__`, `__SAND_BROWSER_RESULT__`, and `__SAND_BROWSER_END__`.

### 1.3 Cross-Host File Staging and Path Sanitization (Zero Shared Disk)
Because `OpenGrokBotService` (Host A) and `sand` (Host B) share no filesystem:
- **User Attachments & Skills -> Sandbox:** Desktop uploads attachments to `OpenGrokBotService` (`BeginGrokBotAttachmentUpload` -> `BlobStore`, issuing same-origin `PUBLIC_BASE_URL` URLs). Before running a turn, `OpenGrokBotService` stages referenced attachments (`entry_id` validated against `^[A-Za-z0-9_-]{1,64}$`, `safeName = path.posix.basename(filename)`, byte-capped) into `/workspace/.attachments/<entry_id>/<safeName>` via `:1337` `uploadFileViaExecDaemon`, and syncs any changed `SkillStore` directories (including helper scripts) when `fingerprintUserSkillsLibrary` changes.
- **Sandbox Artifacts, Screenshots & `/cursor/stores` -> Host A / User UI:** Browser screenshots (`/tmp/.sand-browser/...`), `readBoxFile` reads, and files attached to `SendMessage` (legacy `SendToUser`) under `/workspace`, `/home/box`, or `/tmp` are streamed back over `:1337` `readExecutorResource` (`RemoteWorkerSandBox.downloadFile`) and ingested via `AttachmentsService.ingestBytes` / served via `ResolveGrokBotAttachmentReads`. For `AgentStoreService` (`ReadAgentStoreFile`, `ListAgentStoreDirectory`), `OpenGrokBotService` canonicalizes and confines the target path under `/cursor/stores` (rejecting `..` and symlink escapes outside `/cursor/stores`) and reads directly through `:1337` so files produced by arbitrary `Shell` scripts are immediately visible without requiring the `Write` tool.

### 1.4 `EnsureSandBox` and Same-Origin VNC / Box-Gateway Reverse Proxy
Verified against `main-app.cjs` (`cle()`, `iot()`, `bPn()`, `Kit()`, `offset 2108150–2210500`) and `node-agent-coordinator/main.cjs` (`fg()`, `xv()`, `mg()`, `offset 472200–474200`):

1. **Container `:1340` / `:6081` Setup and Mandatory `EnsureSandBoxResponse` Fields:**
   - Even when agents use `harness: "temporal"`, the desktop coordinator queries `EnsureSandBoxResponse.gateway_url` for live virtual-desktop window metadata (`getForeverBoxStatus`, `ensureForeverBox`, and `/events` `forever-box` channel on `:1340`).
   - Verified against `/opt/sand/sand-host/host-main.cjs` (`CNn()`), `sand-host:1340` defaults to `127.0.0.1` inside the container and generates a random 32-byte token when bound to `0.0.0.0` unless `SAND_GATEWAY_TOKEN` is set. Therefore, `sand` workers start with `-e SAND_GATEWAY_BIND_HOST=0.0.0.0 -e SAND_GATEWAY_TOKEN=<secret>` and expose `1337`, `1340`, `6080`, and `6081` only on loopback or a private backend network.
   - `iot()` disables `vncProxy` unless `EnsureSandBoxResponse` returns non-empty `network_token`, `vnc_url`, `fork_vnc_base_url`, and `gateway_url`.
   - For the primary `:6080` desktop, `xv()` uses `vnc_url` verbatim, whereas `bPn(vncUrl)` and noVNC resolve `?path=` relative to **`url.origin` root**.
   - For `:6081` forked Chromium windows, `mg()` in `node-agent-coordinator/main.cjs` constructs `${forkBaseUrl}/vnc.html?network_token=<token>&...&path=websockify%3Ftoken%3D<windowIndex>%26network_token%3D<token>`, which noVNC resolves to **root `ws(s)://${PUBLIC_BASE_URL}/websockify?token=<windowIndex>&network_token=<token>`**.
   - Therefore, `EnsureSandBoxResponse` mints a short-lived HMAC-signed `network_token` binding `{ userId, workerId, exp }` and returns:
     - `networkToken`: `<signed_worker_token>`
     - `vncUrl`: `${PUBLIC_BASE_URL}/box-vnc/<worker_id>/vnc.html?path=box-vnc/<worker_id>/websockify&network_token=<signed_worker_token>`
     - `forkVncBaseUrl`: `${PUBLIC_BASE_URL}/box-fork-vnc/<worker_id>`
     - `gatewayUrl`: `${PUBLIC_BASE_URL}/box-gateway/<worker_id>`
2. **Auth Precedence and `Kit()` Host-Cache Immunity Across HTTP & WebSocket Endpoints:**
   - In `main-app.cjs` (`Kit()`), relative noVNC ES module/CSS subresources (`GET /box-vnc/<worker_A>/app/ui.js`) carry no `?network_token=` query string; instead, `Kit()` injects a single host-scoped `x-anyrun-network-token` header (which may reference `worker_B` if the user switched between two workers on the same `PUBLIC_BASE_URL` host) alongside `Authorization: Bearer <user_jwt>`.
   - To avoid false `403` errors on static subresources while maintaining strict tenant/worker isolation:
     - **Path-Prefixed Routes (`/box-vnc/<worker_id>/*`, `/box-fork-vnc/<worker_id>/*`, `/box-gateway/<worker_id>/*`):** If `?network_token=` is present in the URL query, verify `query_token.workerId === <worker_id>` and `query_token.userId`. If `?network_token=` is absent, authenticate `userId` from `Authorization: Bearer <user_jwt>` or `x-anyrun-network-token` and verify that **`userId` is authorized to access `<worker_id>`** named in the URL path.
     - **Gateway Header Rewriting & Subpath Allowlist (`/box-gateway/<worker_id>/*` -> `<worker_ip>:1340`):** Verified against `host-main.cjs` (`IZo()`, `CZo()`, `kZo()`, `YBt()`, `KZo()`), `OpenGrokBotService` restricts forwarded paths strictly to `/health`, `/events`, `/events/echo`, and `/api/(getForeverBoxStatus|ensureForeverBox|handBackForeverBox|setScreenSeat|getHostSettings|setHostSettings)` (blocking `:1340`'s `/local-exec`, `/webauthn`, and retired bot-harness `/api/*` routes), rewrites `Host` to the upstream `<worker_host>:1340` (`changeOrigin: true`), strips incoming `Origin`, `x-sand-gateway-credential`, and `x-sand-gateway-token` headers, and overwrites `Authorization: Bearer ${SANDBOX_GATEWAY_TOKEN}` so `:1340` authenticates cleanly without leaking the user's control-plane JWT into the container.
     - **Pathless Root `WS /websockify`:** Because `vnc_url` and `mg()` always embed that window's exact `?network_token=` in the WebSocket query string, `OpenGrokBotService` resolves `<worker_ip>` directly from `query_token.workerId`, forwarding to `:6081/websockify?token=<windowIndex>` when `?token=` is present and `:6080/websockify` otherwise.

---

## 2. How the Desktop App's Bundled `local-exec-daemon` Works (Reference Architecture)

> **Scope Note:** `local-exec-daemon` is **already bundled** inside the official Grok Bot desktop app (`dist/local-exec-daemon/main.cjs`) and is spawned automatically as a child utility process on the user's Mac/Windows/Linux computer. In `OpenGrokBotService` Stage 1–5, reverse execution on the user's personal machine is **disabled by default** for safety (all tools target `sand:1337`). The exact protocol is documented below so it can be enabled cleanly as an opt-in feature later.

### 2.1 Why a Reverse Notification + Poll Queue Is Used
Unlike a `sand` container on a server network, the user's laptop sits behind NAT/firewalls with no inbound port reachable by `OpenGrokBotService`. Therefore, all connections originate **outbound from `local-exec-daemon` to `GrokBotService`** over HTTPS/HTTP ConnectRPC.

### 2.2 Step-by-Step Reverse Invocation Protocol

```text
[OpenGrokBotService]                                  [User Laptop: local-exec-daemon]
         │                                                           │
         │◄── 1. RegisterSandMachine + IssueUserComputerCredential ──┤ (on app login)
         │                                                           │
         │◄── 2. WatchGrokBotUserComputerRequests (ServerStream) ────┤ (persistent outbound stream;
         ├────── event: connected { stream_id, pending_count } ─────►│  sends GrokBotUserComputerHello)
         │                                                           │
   [Agent calls tool with machineId = <laptop_id>]                   │
   (Enqueue RequestFrame; if needed, await user                      │
    ResolveGrokBotLocalToolPermission card first)                    │
         │                                                           │
         ├────── 3. event: notify {} ───────────────────────────────►│ (lightweight wake-up signal)
         │                                                           │
         │◄── 4. PollGrokBotUserComputerRequests({ ack_ids }) ───────┤ (unary pull of queued frames)
         ├────── returns [{ id, frame: { exec / file / mcp ... } }] ►│
         │                                                           │  Executes locally via
         │◄── 5. SubmitGrokBotUserComputerResponses({ frames[] }) ───┤  @anysphere/agent-exec runtime
         │       (streams stdout/stderr ExecClientMessage frames)    │
         │                                                           │
         │◄── 6. Next PollGrokBotUserComputerRequests({ ack_ids }) ──┤ (acknowledges processed ids)
```

### 2.3 Key Wire Details Verified from `local-exec-daemon/main.cjs`

1. **Bootstrap & Presence:**
   - `DashboardService/RegisterSandMachine` registers the laptop's `machine_id`.
   - `GrokBotService/IssueGrokBotUserComputerCredential` mints `{ credential, expires_at_ms, server_authoritative }`.
   - `local-exec-daemon` opens `GrokBotService/WatchGrokBotUserComputerRequests({ machine_id, credential, hello, presence_token })`. `hello` (`GrokBotUserComputerHello`) declares OS capabilities (`shell`, `desktop_mcp`, macOS `messages_op`, `screen_locked`, `local_root`, `terminals_folder`).
2. **Protocol Reuse Inside `GrokBotUserComputerRequestFrame` (`offset 305900`):**
   - `GrokBotUserComputerRequestFrame` is a `oneof` supporting `exec`, `upload`, `download`, `put_file_to_url`, `get_file_from_url`, `local_tool`, `desktop_mcp_op`, `messages_op`, `cancel`, `retire_approval`, and `stop_computer_use`.
   - Crucially, **`exec` (`GrokBotUserComputerExec.server_message_json`) wraps the JSON representation of the exact same `agent.v1.ExecServerMessage` protobuf used by `sand:1337`!**
   - `handleExecRequest` (`offset 244750`) deserializes `server_message_json` back into binary `ExecServerMessage`, executes it against the local `@anysphere/agent-exec` runtime (`shell-exec.cjs` / `computer-use-runtime.cjs`), and streams back `ExecClientMessage` and control frames inside `SubmitGrokBotUserComputerResponsesRequest.frames` (`client.message_json` / `control.message_json`).
3. **Permission Enforcement:**
   - Each request carries `approval_id`, `authorized_by_standing`, and `authorized_by_approval`. Before dispatching a non-standing action to the user's laptop, the server emits a `GrokBotLocalToolPermission` card into `WatchGrokBotTranscripts` and waits for `ResolveGrokBotLocalToolPermission` (`approved` / `always` / `denied`).
4. **Safe Idle Behavior When Disabled (Default v1 — Included in Stage 1):**
   - Implementing lightweight Stage-1 stubs for `DashboardService/RegisterSandMachine`, `GrokBotService/IssueGrokBotUserComputerCredential` (valid `credential` + future `expires_at_ms`), `WatchGrokBotUserComputerRequests` (single `connected { pending_request_count: 0, stream_id, server_time_ms }` frame + 15s `heartbeat { pending_request_count: 0 }`), `PollGrokBotUserComputerRequests` (`{ requests: [] }`), `WithdrawGrokBotUserComputerPresence` (`{}`), and `ReportGrokBotUserComputerStop` (`{}`) satisfies `local-exec-daemon` cleanly on startup and logout with zero reconnect errors, zero CPU/network churn, and zero access to the user's host machine.
