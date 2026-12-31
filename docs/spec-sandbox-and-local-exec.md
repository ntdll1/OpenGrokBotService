# Sandbox Execution (`:1337`) and Reverse `local-exec-daemon` Specification

This document specifies how `OpenGrokBotService` executes tools against decoupled remote `sand` containers over `:1337` and documents the reverse NAT-traversal protocol used by the desktop client's bundled `local-exec-daemon` (`asar-1.17/dist/local-exec-daemon/main.cjs`).

---

## 1. Remote `sand` Container Execution (`:1337`)

### 1.1 Exposed Services inside Official `sand` Images
Unmodified official `universal:sand-box-*` containers run `/exec-daemon/index.js` on port `:1337` (`--auth-token local`, `--pty-websocket-port 1338`) and noVNC on `:6080` (`:6081` for forked windows). `:1337` exposes four ConnectRPC services:
- `agent.v1.ExecService` — Unary and bidirectional streaming execution for `Shell` (foreground & background jobs), `Read`, `Write`, `Delete`, `Ls`, `Grep`, `RequestContext`, and X11 `ComputerUse` actions (screenshots, mouse, keyboard).
- `agent.v1.ControlService` — Process health, cancellation, and capability checks.
- `agent.v1.PtyHostService` & `agent.v1.TmuxSessionService` — Interactive terminal management.

### 1.2 Playwright Browser Automation Over `:1337`
Official `sand` images include Chromium with local CDP debugging (`:9222..9400`) and `/opt/sand/sand-host/sand-browser-driver-source.cjs`.
- `OpenGrokBotService` does **not** connect to `:9222` or `:1340` for browser tool calls.
- Instead, matching `host-main.cjs` (`SAND_BROWSER_DRIVER_BOX_DIR = "/tmp/.sand-browser"`), `OpenGrokBotService` invokes `sand-browser-driver-source.cjs` inside the container via `:1337` `ExecService` shell stdio, exchanging JSON commands framed by `__SAND_BROWSER_READY__`, `__SAND_BROWSER_ACK__`, and `__SAND_BROWSER_RESULT__`.

### 1.3 Cross-Host File Staging (Zero Shared Disk)
Because `OpenGrokBotService` (Host A) and `sand` (Host B) share no filesystem:
- **User Attachments -> Sandbox:** Desktop uploads attachments to `OpenGrokBotService` (`BeginGrokBotAttachmentUpload` -> `BlobStore`). Before running a turn that references an attachment, `OpenGrokBotService` streams the file into `/workspace/.attachments/<entry_id>/<filename>` over `:1337` `ExecService`.
- **Sandbox Artifacts -> User UI:** Files attached to `SendToUser` or written under `/cursor/stores/...` are read back over `:1337` into `BlobStore` and served to the desktop UI via `ResolveGrokBotAttachmentReads` / `AgentStoreService`.

### 1.4 Same-Origin VNC Reverse Proxy
`GrokBotService/EnsureSandBox` returns same-origin URLs on `OpenGrokBotService`:
- `vncUrl`: `${PUBLIC_BASE_URL}/box-vnc/<worker_id>/vnc.html`
- `forkVncBaseUrl`: `${PUBLIC_BASE_URL}/box-fork-vnc/<worker_id>`
- `gatewayUrl`: `${PUBLIC_BASE_URL}/box-gateway/<worker_id>`

`OpenGrokBotService` validates the short-lived token and reverse-proxies HTTP and WebSocket (`Upgrade: websocket`) connections over the private backend network to `<worker_ip>:6080`, `:6081`, and `:1340`.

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
4. **Safe Idle Behavior When Disabled (Default v1):**
   - Keeping `WatchGrokBotUserComputerRequests` open after emitting a single `connected { pending_request_count: 0, stream_id }` frame (plus periodic `heartbeat { pending_request_count: 0 }`) and returning `{ requests: [] }` on initial `PollGrokBotUserComputerRequests` satisfies `local-exec-daemon` cleanly with zero CPU/network churn and zero access to the user's host machine.
