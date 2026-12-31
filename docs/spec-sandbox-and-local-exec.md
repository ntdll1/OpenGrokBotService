# Sandbox Execution (`:1337`) and Reverse `local-exec-daemon` Specification

This document specifies how `OpenGrokBotService` executes tools against decoupled remote `sand` containers over `:1337` and documents the reverse NAT-traversal protocol used by the desktop client's bundled `local-exec-daemon` (`asar-1.17/dist/local-exec-daemon/main.cjs`).

---

## 1. Remote `sand` Container Execution (`:1337`)

### 1.1 Exposed Services and Authentication inside Official `sand` Images
Unmodified official `universal:sand-box-*` containers run `/exec-daemon/index.js` on port `:1337` (`--auth-token local`, `--pty-websocket-port 1338`) and noVNC on `:6080` (`:6081` for forked windows).
- **Bearer Authentication:** Every ConnectRPC call to `:1337` carries `Authorization: Bearer ${SANDBOX_EXEC_TOKEN}` (`local` by default in official images; cross-host deployments MUST either isolate `:1337` / `:6080` on a private WireGuard/VLAN interface or override `--auth-token` with a high-entropy secret).
- **Single Multiplexed `Exec` Stream:** `:1337` exposes `agent.v1.ExecService`, `agent.v1.ControlService`, `agent.v1.PtyHostService`, and `agent.v1.TmuxSessionService`. Verified against `host-main.cjs` (`p5n`), `agent.v1.ExecService` exposes a single bidirectional streaming RPC — **`Exec` (`ExecServerMessage` <-> `ExecStreamElement`)** — where `Shell` (foreground & background jobs), `Read`, `Write`, `Delete`, `Ls`, `Grep`, `RequestContext`, and X11 `ComputerUse` actions are `oneof` message variants inside `ExecServerMessage`.

### 1.2 Playwright Browser Automation Over `:1337`
Official `sand` images include Chromium with local CDP debugging (`:9222..9400`) and `/opt/sand/sand-host/sand-browser-driver-source.cjs`.
- `OpenGrokBotService` does **not** connect directly to `:9222` or `:1340`, nor does it bundle proprietary driver code in its repository.
- Verified against `/opt/sand/sand-host/sand-browser-driver-source.cjs` (which is a CommonJS module exporting `SAND_BROWSER_DRIVER_SOURCE` and `SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND` rather than a standalone CLI entrypoint), `OpenGrokBotService` runs a one-line `:1337` bootstrap command inside the container that imports `/opt/sand/sand-host/sand-browser-driver-source.cjs`, materializes `SAND_BROWSER_DRIVER_SOURCE` into `/tmp/.sand-browser/driver-<hash>.mjs`, and `exec`s `SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND` (`--stdin --session`), exchanging JSON commands over stdio framed by `__SAND_BROWSER_READY__`, `__SAND_BROWSER_ACK__`, `__SAND_BROWSER_RESULT__`, and `__SAND_BROWSER_END__`.

### 1.3 Cross-Host File Staging and Path Sanitization (Zero Shared Disk)
Because `OpenGrokBotService` (Host A) and `sand` (Host B) share no filesystem:
- **User Attachments -> Sandbox:** Desktop uploads attachments to `OpenGrokBotService` (`BeginGrokBotAttachmentUpload` -> `BlobStore`, issuing same-origin `PUBLIC_BASE_URL` URLs). Before running a turn referencing an attachment, `OpenGrokBotService` validates `entry_id` (`^[A-Za-z0-9_-]{1,64}$`), sanitizes `safeName = path.posix.basename(filename)`, enforces a streaming byte cap, and writes `/workspace/.attachments/<entry_id>/<safeName>` over `:1337` `ExecService/Exec`.
- **Sandbox Artifacts & `/cursor/stores` -> User UI:** Files attached to `SendToUser` are fetched over `:1337` into `BlobStore` and served via `ResolveGrokBotAttachmentReads`. For `AgentStoreService` (`ReadAgentStoreFile`, `ListAgentStoreDirectory`), `OpenGrokBotService` canonicalizes and confines the target path under `/cursor/stores` (rejecting `..` and symlink escapes outside `/cursor/stores`) and reads directly through `:1337` so files produced by arbitrary `Shell` scripts are immediately visible without requiring the `Write` tool.

### 1.4 `EnsureSandBox` and Same-Origin VNC Reverse Proxy
Verified against `main-app.cjs` (`cle()`, `iot()`, `bPn()`, and `Kit()`, `offset 2108150–2210500`):

1. **Mandatory `network_token` & `?path=` Query Contract:**
   - The desktop client disables `vncProxy` (`iot()` returns `undefined`) unless `EnsureSandBoxResponse` returns non-empty `network_token`, `vnc_url`, `fork_vnc_base_url`, and `gateway_url`.
   - Standard noVNC and `bPn(vncUrl)` resolve `url.searchParams.get("path") || "websockify"` relative to **`url.origin` root** (which would hit `/websockify` and lose `/box-vnc/<worker_id>/`), and Electron's `BOX_VNC_PARTITION` header hook (`Kit()`) specifically extracts the `network_token` query parameter into `x-anyrun-network-token` (plus `Authorization: Bearer`).
   - Therefore, `EnsureSandBoxResponse` returns a short-lived HMAC-signed `network_token` binding `{ userId, workerId, exp }` and formats URLs as:
     - `networkToken`: `<signed_worker_token>`
     - `vncUrl`: `${PUBLIC_BASE_URL}/box-vnc/<worker_id>/vnc.html?path=box-vnc/<worker_id>/websockify&network_token=<signed_worker_token>`
     - `forkVncBaseUrl`: `${PUBLIC_BASE_URL}/box-fork-vnc/<worker_id>`
     - `gatewayUrl`: `${PUBLIC_BASE_URL}/box-gateway/<worker_id>`
2. **Worker-Bound Token Verification on HTTP & WebSocket Upgrade:**
   - `OpenGrokBotService`'s `/box-vnc/<worker_id>/*` and `/box-fork-vnc/<worker_id>/*` HTTP and WebSocket (`Upgrade: websocket`) proxy extracts `?network_token=` (highest priority on initial navigation), `x-anyrun-network-token`, or `Authorization: Bearer`, verifies signature + expiry + `token.workerId === <worker_id>`, and proxies over the private backend network to `<worker_ip>:6080` / `:6081`.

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
