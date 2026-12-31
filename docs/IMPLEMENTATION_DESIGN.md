# Implementation Design: Porting and Integrating `sand-host` (`e4c9fc7`)

`OpenGrokBotService` is **not** a greenfield re-implementation of Grok Bot's agent harness. Instead, it directly ports and integrates the official pre-cloud **`sand-host` (`e4c9fc7`)** codebase—preserving its real classes, `node:sqlite` databases, prompts, 115 tools, multi-bot room orchestrator, memory synthesizer, and transcript publisher—and wraps it with four thin integration seams to serve unmodified **`1.17.0+`** desktop clients and decoupled **`sand-box-latest` (`520daed+`)** worker containers.

---

## 1. Binary Baseline Verification: `0.18` vs. `e4c9fc7` vs. `520daed`

Direct inspection of the official container bundles establishes why **`e4c9fc7`** is the exact porting baseline:

| Build / Generation | Bundle Footprint | What Exists in the Binary | Role in `OpenGrokBotService` |
| :--- | :--- | :--- | :--- |
| **Early `0.18`** *(blog / community reconstructions)* | Early local `host-main` | Older monolithic `GrokBotRunner`; lacks the 56-plugin `HostExtensions` graph, `TurnExecutionRegistry`, `PromptAcceptanceLedger`, `TranscriptEntryPublisher`, and `node:sqlite` `SandAgentDb` | Historical reference only; **not** used as code baseline because its internal APIs predate `1.17` server-mode contracts |
| **`e4c9fc7`** *(final un-neutered `sand-host`)* | `29.0 MB`, **754,759 lines unminified**, **2,082 `// <filepath>` module headers** | Complete, unminified `packages/grok-bot-harness` (508 modules), `packages/agent` (386 modules), `packages/chat-inference` (14 modules), `packages/agent-exec` (54 modules), and `src/host` (615 modules, 56 `HostExtensions`, `node:sqlite` `SandAgentDb`, `TranscriptEntryPublisher`, `LoopbackSandBox` + `BoxRemoteExecManager`) | **Primary Ported Core:** extracted along `// <filepath>` boundaries and run inside `OpenGrokBotService` on Host A |
| **`520daed`** *(`sand-box-latest` worker image)* | `6.4 MB` minified `host-main.cjs` + `/exec-daemon/index.js` + `sand-browser-driver-source.cjs` | `SandAgentRunner`, `GroupChatOrchestrator`, `MemorySynthesisService`, `TranscriptEntryPublisher`, and `BasePromptExecutor` are **completely stripped out**; `:1337` `ExecService/Exec`, `:6080`/`:6081` noVNC, `:1340` `forever-box` window routes, and `SAND_BROWSER_VERIFIED_DRIVER` remain active | **Unmodified Remote Sandbox Worker:** runs on Host B; driven over `:1337` ConnectRPC and proxied on `:6080`/`:6081`/`:1340` |

### Key Architectural Discovery in `e4c9fc7`
Because `e4c9fc7` was built during the transition to `harness: "temporal"`, **the four exact decoupling seams needed by `OpenGrokBotService` already exist inside `e4c9fc7`:**
1. **Model Seam (`extensions/inference` & `BasePromptExecutor`):** `createHostInference` returns `createSession(onRequestId, opts) -> { getExecutor: () => BasePromptExecutor, getModelId }`. Replacing `ProtoPromptExecutor` with `OpenAIChatPromptExecutor extends BasePromptExecutor` keeps 100% of `SandAgentRunner` working unchanged.
2. **Runner Seam (`TurnExecutionRegistry` in `extensions/turn-execution`):** `TranscriptManager` and `RunnerRegistry` never instantiate `SandAgentRunner` directly; they call `TurnExecutionRegistry.createRunner(session, hooks)` and `createGroupMemberRunner(session, hooks, opts)`. Binding `AcpSandRunner` here plugs in ACP CLIs without modifying `SendPipeline`, `SandRunScheduler`, or `GroupChatGlue`.
3. **Server Transcript Seam (`TranscriptEntryPublisher` in `extensions/transcript-publish`):** `e4c9fc7` already watches per-agent `node:sqlite` `SandAgentDb` (`store.db`) mutations, allocates `{ generation, seq, updatedSeq, entryId, entryKind, body }`, and calls `deps.commit({ agentId, generation, entries, deletes })`. Wiring `deps.commit` in-process feeds `WatchGrokBotTranscripts` directly.
4. **Remote Sandbox Seam (`LoopbackSandBox` + `BoxRemoteExecManager` in `src/host/box/`):** `LoopbackSandBox` already takes `{ host, authToken, createRemoteAccessor }` in its constructor and executes tools over `http://${host}:1337` via `BoxRemoteExecManager` (`Authorization: Bearer ${authToken}`). Only two remaining local-FS helpers (`listBoundForkWindows` and attachment/store file staging) require redirection over `:1337`.

---

## 2. Repository Layout: Ported `e4c9fc7` Core + 21 Integration Files

Runtime uses **Node.js `>= 22.5`** with built-in **`node:sqlite` (`DatabaseSync`)**—matching `e4c9fc7`'s own `require("node:sqlite")` in `SandAgentDb`, `TranscriptEntryPublisher`, and `SearchIndexDb` (zero native C++ addon dependencies).

### 2.1 Ported `e4c9fc7` Packages (`src/ported/`, extracted via `tools/extract-e4c9fc7.mjs`)

| Ported Tree (Original `e4c9fc7` Paths Preserved) | Key Original Classes / Functions Retained | Porting Treatment |
| :--- | :--- | :--- |
| `src/ported/packages/chat-inference/*` | `BasePromptBuilder`, `BasePromptExecutor`, `BaseMiddleware`, `renderStepScopedSystemMessages`, `createStringResult`, `createImageResult` | Retained verbatim (`14` modules); `ProtoPromptExecutor` (`chat-inference-proto`) replaced by `OpenAIChatPromptExecutor` |
| `src/ported/packages/agent-exec/*` | `RemoteResourceAccessor`, `CombinedResourceAccessor`, `shellExecutorResource`, `readExecutorResource`, `writeExecutorResource`, `lsExecutorResource`, `grepExecutorResource`, `computerUseExecutorResource` | Retained verbatim (`54` modules); speaks `:1337` `agent.v1.ExecService/Exec` |
| `src/ported/packages/agent/*` | `TurnRuntime`, `SessionRuntime`, `AgentLifecycle`, `AgentLoopDetector`, `SelfSummaryHandler`, tool timeout & context middlewares | Retained verbatim (`386` modules) |
| `src/ported/packages/grok-bot-harness/*` | `SandAgentRunner`, `SandSteerInbox`, `GroupChatOrchestrator`, `deliverableGroupPost`, `SandBrowserDriver`, `turn-toolset.ts` (115 tools, prompts, skills, automations) | Retained (`477` modules); `src/cloud-agents/*` (`31` cloud-VM modules) disabled |
| `src/ported/host/*` & `src/ported/shared/*` | `SandHost`, `SandHostEventBus`, `createHostRunnerComposition`, `TranscriptManager`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `RunnerRegistry`, `RunLifecycle`, `GroupChatGlue`, `SandAgentDb`, `SandAgentSessionStore`, `TranscriptEntryPublisher`, `LoopbackSandBox`, `BoxRemoteExecManager`, `uploadFileViaExecDaemon`, `MemoryService`, `MemorySynthesisService`, `SearchIndexService`, `SearchIndexDb`, `AutomationStore`, `AutomationRuntime`, `SandTriggerHub`, `UserFormService`, `WidgetResponses`, `DraftSends`, `AutoReviewService`, `SettingsService`, `SecretsService` | Retained core host & active extensions; cloud-only extensions disabled in `OpenHostExtensionRegistry` (see **§2.2**) |

### 2.2 Disposition of All 56 `HostExtensions` (`extension-ids.generated.ts`)

- **Retained Active (24):** `session`, `transcript`, `turn-execution`, `transcript-publish`, `inference`, `forever-box`, `memory`, `content-search`, `automations`, `attachments`, `box-store-sync`, `auto-review`, `settings`, `secrets`, `user-form-vault`, `user-skills-cache`, `mcp`, `action-audit`, `privacy-mode`, `feedback`, `trays`, `wallpaper`, `box-timezone`, `state-backstop`.
- **Retained as Safe No-Op / Local Stubs (10):** `telemetry` (local structured console logger, zero outbound network), `experiments` (static local feature gates), `auth` (returns static local service principal inside `SandHost`), `agent-identity` (stamps `harness: "temporal"` locally without calling `api2.cursor.sh`), `managed-setup` (local builtin skills only), `local-exec` & `local-tool-permission` & `messages-grants` (parked idle in v1; ready for opt-in activation), `browser-ua`, `cookie-origin-approval`.
- **Pruned / Disabled Cloud-Only (22):** `cloud-agents`, `host-upgrade`, `chrome-cookie-import`, `team-admin-policy`, `bot-template-share`, `box-lifecycle`, `codebase-telemetry`, `credential-fill`, `credential-provider`, `cycle-usage`, `email`, `notifications`, `notify-bus`, `orbit`, `remote-agent-messaging`, `resume-ownership`, `server-agent-proxy`, `source-map`, `teach-recording`, `webauthn-proxy`, `working-state-export`.

### 2.3 Newly Written Integration & Adapter Files (21 Files Total)

| # | File Path | Exported Classes / Functions | Seam & Responsibility | Stage |
| :- | :--- | :--- | :--- | :-: |
| **1** | `tools/extract-e4c9fc7.mjs` | `extractBundleModules()` | Splits `e4c9fc7/host-main.cjs` by `// <filepath>` markers into `src/ported/*` and rewrites bundle-internal `init_*` bindings | 1 |
| **2** | `bin/ogbs-steer-hook.mjs` | `runHookCli()`, `checkLocalCliToolAllowlist()`, `drainLoopbackSteer()` | Standalone zero-dep CLI hook executable: Phase-1 local fail-closed per-CLI MCP allowlist (`exit 2` / `deny`) + Phase-2 steer drain | 4 |
| **3** | `src/ogbs/index.ts` | `bootOpenGrokBotService()`, `shutdownService()` | Entrypoint: loads config, boots `SandHost` with `OpenHostExtensionRegistry`, binds `HttpEdgeServer` | 1 |
| **4** | `src/ogbs/config.ts` | `OpenGrokBotConfig`, `loadOpenGrokBotConfig()` | Validates env config (Mode A/B auth, OpenAI vs. ACP provider, remote `sand` worker endpoints/tokens, `bwrap` policy) | 1 |
| **5** | `src/ogbs/host/open-extension-registry.ts` | `createOpenHostExtensionRegistry()` | Wires the 24 active + 10 local-stub `HostExtensions` into `SandHost`, injecting Seams 1–3 | 1–2 |
| **6** | `src/ogbs/proto/connect-framing.ts` | `ConnectCodec`, `ConnectStreamWriter`, `ConnectRpcError` | 5-byte Connect envelope codec (`flags` + `4B BE length`, gzip, `application/proto` & `json`) | 1 |
| **7** | `src/ogbs/proto/aiserver-v1-descriptors.ts` | `AiserverV1Proto` | `1.17.0` `@bufbuild/protobuf` schemas extracted from `asar-1.17/dist/electron-main/proto.cjs` | 1 |
| **8** | `src/ogbs/box/worker-pool-registry.ts` | `WorkerPoolRegistry` | Maps agents to remote `sand` workers, verifies `userId` worker RBAC, mints/verifies HMAC `network_token`s | 3 |
| **9** | `src/ogbs/box/remote-worker-sand-box.ts` | `RemoteWorkerSandBox` | Subclasses `e4c9fc7` `LoopbackSandBox`: targets remote `<worker_ip>:1337`, lists fork windows over `:1337` `Ls`, bootstraps `sand-browser-driver-source.cjs` | 3 |
| **10** | `src/ogbs/box/remote-file-and-store-bridge.ts` | `RemoteFileAndStoreBridge` | Zero-shared-disk attachment staging (`uploadFileViaExecDaemon` with `posix.basename`) and confined `/cursor/stores` reads over `:1337` | 3 |
| **11** | `src/ogbs/inference/openai-chat-prompt-executor.ts` | `OpenAIChatPromptExecutor` | `extends BasePromptExecutor`: `/v1/chat/completions` SSE -> `{ fullStream, response, usage, extendedUsage }`, post-batch screenshot `user` parts + sliding window | 2 |
| **12** | `src/ogbs/inference/open-host-inference.ts` | `createOpenHostInference()` | Drop-in replacement for `createCursorSandInference` (`extensions/inference`), powering `SandAgentRunner`, `SelfSummaryHandler`, and `MemorySynthesisService` | 2 |
| **13** | `src/ogbs/acp/acp-process-supervisor.ts` | `AcpProcessSupervisor`, `ManagedAcpSession` | 1-process-per-`(agentId, sessionKey)` stdio supervisor (`claude-agent-acp`, `codex-acp`, `agy acp`, `cursor-agent acp`), isolated `HOME`/`--gemini-dir`, `bwrap` | 4 |
| **14** | `src/ogbs/acp/acp-steer-coordinator.ts` | `AcpSteerCoordinator` | Bridges `SandSteerInbox` to `PENDING -> LEASED -> COMMITTED` hook leases with 4-signal timer-free `step_epoch` advancement | 4 |
| **15** | `src/ogbs/acp/internal-mcp-tool-bridge.ts` | `InternalMcpToolBridge` | Loopback MCP server (`/internal/mcp/:token`) exposing `e4c9fc7`'s actual `turn-toolset.ts` tools (`SendMessage`, `UpdateState`, `UserForm`, `:1337` tools) + `/internal/acp-steer/drain` | 4 |
| **16** | `src/ogbs/acp/acp-sand-runner.ts` | `AcpSandRunner`, `createAcpTurnExecutionProvider()` | Implements `SandAgentRunner`'s runner interface for `TurnExecutionRegistry`, emitting `hooks.transport.onUpdate(...)` into `TranscriptManager` | 4 |
| **17** | `src/ogbs/transcript-watch/server-transcript-ledger-db.ts` | `ServerTranscriptLedgerDb` | `node:sqlite` server ledger receiving `TranscriptEntryPublisher` commits + live streaming deltas; serves `seq DESC` `ListGrokBotTranscriptEntries` (`updated_seq_locked: true`) | 1 |
| **18** | `src/ogbs/transcript-watch/watch-transcripts-hub.ts` | `WatchGrokBotTranscriptsHub` | Multiplexes all 15 `WatchGrokBotTranscripts` frames, `body_omitted` (`blob_hash = undefined`), and `GrokBotAgentLiveState` (`120_000ms` relative TTL + 30s renewals) | 1 |
| **19** | `src/ogbs/edge/pkce-auth-controller.ts` | `PkceAuthController` | `node:sqlite` `auth.db`; Mode A (`/loginDeepControl`, `/auth/poll`, `/oauth/token` 60s grace) + Mode B (`jwks.json`, `/oauth2/token` `"Bearer"`, relay), `/updates/*` `204` | 1 |
| **20** | `src/ogbs/edge/grokbot-service-adapter.ts` | `GrokBotServiceAdapter`, `AuxiliaryServiceAdapters` | Maps all `1.17.0` ConnectRPC calls onto `TranscriptManager`, `MemoryService`, `SearchIndexService`, `SettingsService`, `WatchSandBoxMigration`, `local-exec-daemon` idle stubs, and empty `{}` pruned tabs | 1–5 |
| **21** | `src/ogbs/edge/box-vnc-gateway-proxy.ts` | `BoxVncGatewayProxy`, `HttpEdgeServer` | Main HTTP + WS server: `/box-vnc/*` (`:6080`), `/box-fork-vnc/*` (`:6081`), `/box-gateway/*` (`:1340` 6-route allowlist + header rewrite), root `WS /websockify`, `/blobs/*` | 1 & 3 |

---

## 3. Architecture and Class Relationship Diagrams

### 3.1 Ported `e4c9fc7` Core vs. `OpenGrokBotService` Seams

```mermaid
flowchart TD
  Client["Unmodified Grok Bot 1.17+ Desktop App (SAND_ISOLATED_DEPLOYMENT=1, SAND_DEV_AUTH_FLOW=0)"]

  subgraph Seam4["Seam 4: Northbound 1.17 Edge (src/ogbs/edge/*)"]
    HttpSrv["HttpEdgeServer & ConnectCodec"]
    Auth["PkceAuthController (Mode A & Mode B)"]
    RpcAdapter["GrokBotServiceAdapter & AuxiliaryServiceAdapters"]
    VncProxy["BoxVncGatewayProxy (/box-vnc, /box-fork-vnc, /box-gateway, WS /websockify)"]
  end

  subgraph Seam3["Seam 3: In-Process Watch Sink (src/ogbs/transcript-watch/*)"]
    LedgerDb["ServerTranscriptLedgerDb (node:sqlite)"]
    WatchHub["WatchGrokBotTranscriptsHub (15 Frame Types & LiveState TTL)"]
  end

  subgraph PortedCore["Ported e4c9fc7 sand-host Core (src/ported/*)"]
    SH["SandHost & SandHostEventBus"]
    TM["TranscriptManager, SendPipeline & PromptAcceptanceLedger"]
    Sched["SandRunScheduler, RunnerRegistry & RunLifecycle"]
    Group["GroupChatGlue & GroupChatOrchestrator"]
    TER["TurnExecutionRegistry"]
    SAR["SandAgentRunner, SandSteerInbox & turn-toolset (115 tools)"]
    AgentDb["SandAgentDb (per-agent store.db via node:sqlite)"]
    Pub["TranscriptEntryPublisher (generation & writerSeq)"]
    BgExt["MemorySynthesisService, SearchIndexDb & AutomationRuntime"]
    LoopBox["LoopbackSandBox, BoxRemoteExecManager & SandBrowserDriver"]
  end

  subgraph Seam2["Seam 2: Model & ACP Adapters (src/ogbs/inference/* & acp/*)"]
    OAI["OpenAIChatPromptExecutor (extends BasePromptExecutor)"]
    ACPRun["AcpSandRunner & InternalMcpToolBridge"]
    Steer["AcpSteerCoordinator & bin/ogbs-steer-hook.mjs"]
  end

  subgraph Seam1["Seam 1: Remote Sandbox Adapter (src/ogbs/box/*)"]
    RemBox["RemoteWorkerSandBox & RemoteFileAndStoreBridge"]
    Pool["WorkerPoolRegistry (RBAC & network_token)"]
  end

  Worker["Unmodified sand-box-latest Container (:1337 /exec-daemon, :1340 forever-box, :6080/:6081 VNC)"]

  Client --> HttpSrv
  HttpSrv --> Auth
  HttpSrv --> RpcAdapter
  HttpSrv --> VncProxy
  VncProxy --> Pool
  VncProxy --> Worker

  RpcAdapter --> TM
  RpcAdapter --> BgExt
  RpcAdapter --> LedgerDb
  RpcAdapter --> WatchHub

  SH --> TM
  TM --> Sched
  TM --> Group
  Group --> Sched
  Sched --> TER
  TER -->|"Path A (openai-chat)"| SAR
  TER -->|"Path B (acp)"| ACPRun
  SAR --> OAI
  ACPRun --> Steer
  ACPRun --> SAR
  TM --> AgentDb
  AgentDb --> Pub
  Pub --> LedgerDb
  LedgerDb --> WatchHub
  TM --> WatchHub

  SAR --> RemBox
  RemBox --> LoopBox
  LoopBox --> Worker
```

### 3.2 Real `e4c9fc7` Classes and Adapter Inheritance / Composition

```mermaid
classDiagram
  class SandHost {
    +hostEvents SandHostEventBus
    +start(hooks) Promise~void~
  }
  class TranscriptManager {
    +sendPrompt(prompt, opts) Promise~SendOutcome~
    +steerTurn(agentId, prompt, opts) Promise~boolean~
    +interruptRun(agentId, reason) boolean
    +resetConversation(agentId) Promise~void~
    +rollBackConversation(agentId, entryId) Promise~void~
    +createAgent(profile, origin, opts) Promise~CreatedAgent~
    +createGroup(args) Promise~CreatedGroup~
    +setGroupMembers(groupId, memberIds) Promise~void~
    +getAgentAutomations(agentId) Promise~Automation[]~
    +respondToWidget(args) Promise~void~
    +submitUserForm(args) Promise~void~
  }
  class SendPipeline {
    +promptAcceptanceStatus(args) AcceptanceStatus
    +sendPrompt(prompt, opts) Promise~SendOutcome~
  }
  class PromptAcceptanceLedger {
    +lookup(args) AcceptanceEntry
    +admitSend(args) Admission
    +markAccepted(args) void
  }
  class SandRunScheduler {
    +enqueue(agentId, task, opts) Promise~T~
    +getActiveLane(agentId) ActiveLane
  }
  class RunnerRegistry {
    +getRunner(session) SandAgentRunnerLike
    +interruptRun(agentId, reason, report) boolean
    +wireRunnerLifecycle(runner, session, convId, room) void
  }
  class TurnExecutionRegistry {
    +bindExecutor(executor) void
    +createRunner(session, hooks) SandAgentRunnerLike
    +createGroupMemberRunner(session, hooks, opts) SandAgentRunnerLike
  }
  class SandAgentRunner {
    +run(prompt, opts) Promise~RunResult~
    +steer(prompt, opts) boolean
    +interrupt(reason, supersede) boolean
    +reset() void
  }
  class AcpSandRunner {
    +run(prompt, opts) Promise~RunResult~
    +steer(prompt, opts) boolean
    +interrupt(reason, supersede) boolean
    +reset() void
  }
  class BasePromptExecutor {
    +builder BasePromptBuilder
    +appendMessages(msgs) this
    +requestMessages(opts) Message[]
    +stream(ctx, invocationId, tools, opts) StreamResult
  }
  class OpenAIChatPromptExecutor {
    +stream(ctx, invocationId, tools, opts) StreamResult
  }
  class LoopbackSandBox {
    +host string
    +authToken string
    +ensureReady(ctx, agentId) Promise~ReadyBox~
    +ensureWindow(ctx, agentId, windowIndex, opts) Promise~BoxWindow~
  }
  class RemoteWorkerSandBox {
    +listBoundForkWindows() Promise~number[]~
    +ensureBrowserDriverStaged(ctx) Promise~void~
  }
  class SandAgentDb {
    +runWrite(op, fn) T
    +recoverInPlace(cause) void
  }
  class TranscriptEntryPublisher {
    +applyMutation(mutation) void
    +flush(scope) Promise~void~
    +flushAgent(agentId) Promise~boolean~
  }
  class GrokBotServiceAdapter {
    +sendGrokBotUserMessage(req, principal) Promise~SendGrokBotUserMessageResponse~
    +listGrokBotTranscriptEntries(req, principal) Promise~ListEntriesResponse~
    +watchGrokBotTranscripts(req, writer, principal, signal) Promise~void~
  }

  OpenAIChatPromptExecutor --|> BasePromptExecutor
  RemoteWorkerSandBox --|> LoopbackSandBox
  SandHost *-- TranscriptManager
  TranscriptManager *-- SendPipeline
  SendPipeline *-- PromptAcceptanceLedger
  TranscriptManager *-- SandRunScheduler
  TranscriptManager *-- RunnerRegistry
  RunnerRegistry --> TurnExecutionRegistry
  TurnExecutionRegistry --> SandAgentRunner : Path A
  TurnExecutionRegistry --> AcpSandRunner : Path B
  SandAgentRunner --> BasePromptExecutor
  SandAgentRunner --> LoopbackSandBox
  TranscriptManager --> SandAgentDb
  SandAgentDb --> TranscriptEntryPublisher
  GrokBotServiceAdapter --> TranscriptManager
  GrokBotServiceAdapter --> TranscriptEntryPublisher
```

### 3.3 Native `e4c9fc7` Pipeline Flow for `SendGrokBotUserMessage` & `WatchGrokBotTranscripts`

```mermaid
sequenceDiagram
  participant App as Grok Bot 1.17+ Client
  participant Adapter as GrokBotServiceAdapter
  participant Pipeline as SendPipeline & PromptAcceptanceLedger
  participant TM as TranscriptManager & SandAgentDb (store.db)
  participant Pub as TranscriptEntryPublisher
  participant Hub as ServerTranscriptLedgerDb & WatchHub
  participant Runner as SandAgentRunner (Path A) / AcpSandRunner (Path B)

  App->>Adapter: SendGrokBotUserMessage(agent_id, message_id, text)
  Adapter->>Pipeline: admitSend(agent_id, clientNonce = message_id)
  alt Duplicate message_id
    Pipeline-->>Adapter: existing entry -> DELIVERY_DUPLICATE
  else First receipt
    Pipeline->>TM: append user message (clientNonce=message_id, timestampMs) into SandAgentDb
    TM->>Pub: subscribeTranscriptMutations("entries-upserted")
    Pub->>Hub: in-process deps.commit(seq, updatedSeq, body)
    Hub-->>App: WatchFrame.rows (merges optimistic bubble via clientNonce)
    Adapter-->>App: { dispatched: true, mode: LIVE, delivery: ACCEPTED_TEMPORAL }
  end

  alt Agent already running in SandRunScheduler
    Pipeline->>Runner: runner.steer(prompt) -> SandSteerInbox / AcpSteerCoordinator
  else Agent idle
    Pipeline->>Runner: SandRunScheduler.enqueue -> runner.run(prompt)
    Runner->>Hub: RunLifecycle -> WatchFrame.agent_state(is_running=true, stale_after_ms=120000)
    loop Token & Tool Streaming
      Runner->>TM: hooks.transport.onUpdate({ type: "send-message" | "tool-call", streaming: true })
      TM->>Hub: immediate streaming upsert (fixed seq & entryId, updatedSeq++)
      Hub-->>App: WatchFrame.rows (live token-by-token update)
    end
    Runner->>TM: final checkpoint persisted in SandAgentDb (streaming: false)
    TM->>Pub: flush("interactive") -> ServerTranscriptLedgerDb
    Runner->>Hub: finally -> WatchFrame.agent_state(is_running=false, last_turn_settlement)
  end
```

---

## 4. 1-to-1 Northbound ConnectRPC to `e4c9fc7` Method Mapping

Every northbound `1.17.0` RPC delegates directly to an existing `e4c9fc7` service method instead of reimplementing business logic:

| `1.17.0` ConnectRPC Method | Delegated `e4c9fc7` Class & Method | Adapter Translation Notes |
| :--- | :--- | :--- |
| `GrokBotService/ListGrokBotAgents` | `TranscriptManager.listAgents()` + `RosterProjection` | Maps agents (`KIND_AGENT`) and groups (`KIND_ROOM` + `seatedBots`), stamping `harness: "temporal"` |
| `CreateGrokBotTemporalAgent` / `CreateGrokBotAgent` | `TranscriptManager.createAgent(profile, "user", { agentId, harness: "temporal" })` | Emits `roster_changed` on `WatchGrokBotTranscriptsHub` |
| `UpdateGrokBotAgent` / `DeleteGrokBotAgent` | `TranscriptManager.updateAgent(id, patch)` / `deleteAgent(id)` | Cleans per-agent `SandAgentDb` directory and `ServerTranscriptLedgerDb` rows |
| `CreateGrokBotRoom` / `SetGrokBotRoomMembers` | `GroupChatGlue.createGroup(args)` / `TranscriptManager.setGroupMembers(id, ids)` | Uses `e4c9fc7`'s native room profile & `GroupStore` |
| `SendGrokBotUserMessage` | `SendPipeline.sendPrompt(prompt, { clientNonce: req.messageId })` (or `GroupChatGlue.postToGroupWithStatus`) | Routes mid-turn messages automatically to `TranscriptManager.steerTurn` -> `SandAgentRunner.steer` / `AcpSandRunner.steer` |
| `GetGrokBotSendStatus` | `SendPipeline.promptAcceptanceStatus({ agentId, clientNonce })` | Directly backed by `e4c9fc7` `PromptAcceptanceLedger` |
| `InterruptGrokBotAgentRun` | `RunnerRegistry.interruptRun(agentId, "user_interrupt", "user")` | Cancels `AbortController` (Path A) or sends ACP `session/cancel` + `abortTurnQueue` (Path B) |
| `StartFreshGrokBotConversation` | `TranscriptManager.resetConversation(agentId)` | Increments `generation` in `TranscriptEntryPublisher` ledger and emits `WatchFrame.cleared` |
| `RollBackGrokBotConversation` | `TranscriptManager.rollBackConversation(agentId, targetEntryId)` | Emits `entry-deleted` mutations -> `TranscriptEntryPublisher` allocates monotonic `updatedSeq` `deletes` |
| `ListGrokBotTranscriptEntries` | `ServerTranscriptLedgerDb.listEntriesDesc({ agentId, generation, beforeSeq, limit })` | `WHERE seq < beforeSeq ORDER BY seq DESC LIMIT limit`, `updated_seq_locked: true` |
| `SearchGrokBotTranscripts` | `SearchIndexService` (`TranscriptManager.searchAgents` / `searchMedia`) | Powered directly by `e4c9fc7`'s `extensions/content-search/search-index-db.ts` |
| `List/Set/Delete/Run*Automation*` | `TranscriptManager.getAgentAutomations` / `listAllAutomations` / `setAgentAutomationEnabled` / `deleteAgentAutomation` / `runAgentAutomationNow` | Powered directly by `e4c9fc7`'s `AutomationStore` & `AutomationRuntime` |
| `Respond/DismissGrokBotWidget` | `TranscriptManager.respondToWidget` / `dismissWidget` (`WidgetResponses`) | Resumes suspended tool/widget state inside `TranscriptManager` |
| `Submit/DismissGrokBotUserForm` | `TranscriptManager.submitUserForm` / `dismissUserForm` (`UserFormService`) | Resumes `user-form-tool.ts` wait promise in `SandAgentRunner` / `InternalMcpToolBridge` |
| `SubmitGrokBotSecret` / `Send/DiscardDraft` / `React*` | `TranscriptManager.submitSecret` / `sendDraft` / `discardDraft` / `reactToMessage` | Direct 1:1 passthrough |
| `ResolveGrokBotAutoReviewApproval` | `SandAgentRunner.resolveAutoReviewApproval(id, res)` (`AutoReviewService`) | Direct 1:1 passthrough |
| `ListGrokBotUserBotMemories` | `MemoryService` (`extensions/memory/memory-service.ts`) | Reads `MEMORY.md` / synthesized facts produced by `MemorySynthesisService` |
| `AgentStoreService/Read*` & `List*` | `RemoteFileAndStoreBridge` + `agent-store-sand-files.ts` | Confines paths under `/cursor/stores` and reads live via `:1337` `RemoteResourceAccessor` |

---

## 5. Exact `node:sqlite` Schemas and Seam TypeScript Contracts

### 5.1 Two-Layer `node:sqlite` Storage Layout

1. **Per-Agent Native `SandAgentDb` (`${DATA_DIR}/agents/<agent_id>/store.db` — Unchanged from `e4c9fc7` `agent-db-schema.ts`):**
   ```sql
   CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS transcript_entries (
     seq   INTEGER PRIMARY KEY,
     id    TEXT NOT NULL UNIQUE,
     entry TEXT NOT NULL -- Raw SandTranscriptEntry JSON ("message", "send-message", "tool-call", ...)
   ) STRICT;
   CREATE TABLE IF NOT EXISTS automation_completion_inbox (
     seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, text TEXT NOT NULL,
     attribution TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0
   ) STRICT;
   ```
2. **Server Control-Plane & Watch Ledger (`${DATA_DIR}/control-plane.db` — Added by `OpenGrokBotService`):**
   ```sql
   CREATE TABLE IF NOT EXISTS auth_users (
     user_id INTEGER PRIMARY KEY AUTOINCREMENT,
     auth_id TEXT NOT NULL UNIQUE,
     email TEXT NOT NULL,
     terms_seen INTEGER NOT NULL DEFAULT 0,
     created_at_ms INTEGER NOT NULL
   ) STRICT;

   CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
     token_hash TEXT PRIMARY KEY,
     family_id TEXT NOT NULL,
     user_id INTEGER NOT NULL,
     expires_at_ms INTEGER NOT NULL,
     superseded_at_ms INTEGER,       -- 60_000ms grace window for multi-process client refresh races
     replacement_json TEXT,
     revoked INTEGER NOT NULL DEFAULT 0
   ) STRICT;

   -- Populated in-process by e4c9fc7 TranscriptEntryPublisher.deps.commit() + live streaming updates
   CREATE TABLE IF NOT EXISTS server_transcript_rows (
     agent_id TEXT NOT NULL,
     session_id TEXT NOT NULL DEFAULT '',
     generation INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     updated_seq INTEGER NOT NULL,
     entry_id TEXT NOT NULL,
     entry_kind TEXT NOT NULL,
     body BLOB NOT NULL,
     PRIMARY KEY (agent_id, session_id, generation, seq)
   ) STRICT;
   CREATE INDEX IF NOT EXISTS idx_server_rows_updated
     ON server_transcript_rows(agent_id, session_id, generation, updated_seq);

   CREATE TABLE IF NOT EXISTS server_transcript_deletes (
     agent_id TEXT NOT NULL,
     session_id TEXT NOT NULL DEFAULT '',
     generation INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     updated_seq INTEGER NOT NULL,
     entry_id TEXT,
     PRIMARY KEY (agent_id, session_id, generation, seq)
   ) STRICT;
   ```

---

### 5.2 Seam 2A — `OpenAIChatPromptExecutor` (`extends e4c9fc7 BasePromptExecutor`)

Verified directly against `../packages/chat-inference/dist/base.js`, `mock-prompt-executor.js`, and `ProtoPromptExecutor` (`../packages/chat-inference-proto/dist/client.js`):

```typescript
import { BasePromptBuilder, BasePromptExecutor } from "../../ported/packages/chat-inference/dist/base.js";

export type SandFullStreamPart =
  | { type: "text-delta"; textDelta: string }
  | { type: "reasoning"; textDelta: string; signature?: string }
  | { type: "tool-call-streaming-start"; toolCallId: string; toolName: string }
  | { type: "tool-call-delta"; toolCallId: string; toolName: string; argsTextDelta: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: "error"; error: Error }
  | {
      type: "finish";
      finishReason: "stop" | "tool-calls" | "length" | "content-filter" | "error";
      usage: { promptTokens: number; completionTokens: number; totalTokens: number };
      response: { id: string; timestamp: Date; modelId: string };
    };

export interface SandPromptStreamReturn {
  fullStream: AsyncIterable<SandFullStreamPart>;
  response: Promise<{
    id: string;
    modelId: string;
    timestamp: Date;
    messages: Array<{ role: "assistant"; content: unknown; id: string }>;
    error?: Error;
  }>;
  usage: Promise<{ promptTokens: number; completionTokens: number; totalTokens: number }>;
  extendedUsage: Promise<{
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  }>;
  providerMetadata: Promise<Record<string, unknown> | undefined>;
  invocationId: Promise<string>;
}

export class OpenAIChatPromptExecutor extends BasePromptExecutor {
  constructor(builder: BasePromptBuilder, private readonly cfg: OpenAIChatConfig) {
    super(builder);
  }

  /**
   * 1. Calls `this.requestMessages({ nativeStepScopedSystemMessages: false })` from `BasePromptExecutor`
   *    so step-scoped system reminders (`SendMessageReminderMiddleware`, etc.) render automatically.
   * 2. Strips proprietary historical thinking signatures/redacted blobs.
   * 3. Converts tool results so ALL `role: "tool"` messages in a parallel batch appear before any
   *    synthetic `role: "user"` screenshot `image_url` part, pruning screenshots older than `maxVisualSteps`.
   */
  override stream(
    ctx: SandContext,
    invocationId: string,
    tools: SandToolSchema[] | undefined,
    options?: { maxTokens?: number; acceptedUnadvertisedToolNames?: string[] },
  ): SandPromptStreamReturn;
}
```

---

### 5.3 Seam 2B — `AcpSandRunner` (`TurnExecutionRegistry` Provider)

Verified directly against `src/host/extensions/turn-execution/turn-execution-service.ts` and `src/host/extensions/transcript/runner-registry.ts`:

```typescript
export interface TurnExecutionProvider {
  isInferenceReady(): Promise<boolean>;
  createRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks): SandAgentRunnerLike;
  createGroupMemberRunner(
    session: SandAgentSession,
    hooks: RunnerLifecycleHooks,
    options?: { originRoomId?: string },
  ): SandAgentRunnerLike;
}

export class AcpSandRunner implements SandAgentRunnerLike {
  constructor(
    private readonly session: SandAgentSession,
    private readonly hooks: RunnerLifecycleHooks,
    private readonly supervisor: AcpProcessSupervisor,
    private readonly mcpBridge: InternalMcpToolBridge,
    private readonly steerCoordinator: AcpSteerCoordinator,
    private readonly opts: { groupMemberTurn: boolean; originRoomId?: string },
  ) {}

  /**
   * - Acquires isolated per-`(session.id, conversationScope)` ACP process (`HOME`, `--gemini-dir`, `bwrap`).
   * - Registers `e4c9fc7`'s actual `turn-toolset.ts` tools (`SendMessage`, `UpdateState`, `UserForm`,
   *   `RemoteWorkerSandBox` `:1337` tools) onto `InternalMcpToolBridge` for this turn.
   * - Translates `agent_message_chunk` into `hooks.transport.onUpdate` in 1:1 turns, while enforcing
   *   `SendMessage`-only public output when `opts.groupMemberTurn === true` (matching `deliverableGroupPost`).
   * - Advances `AcpSteerCoordinator.advanceStepEpoch()` on `PreInvocation` (`agy`), ACP `usage_update`
   *   (`claude`/`codex`), `afterAgentThought`/`afterAgentResponse` (`cursor`), or post-tool text/thought chunk.
   */
  async run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;

  /** Called by `TranscriptManager.steerTurn` when a mid-turn user message arrives. */
  steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;

  /** Called by `RunnerRegistry.interruptRun` -> sends ACP `session/cancel` and aborts `SteerQueue`. */
  interrupt(reason: string, supersede?: boolean): boolean;

  reset(): void;
}
```

---

### 5.4 Seam 1 — `RemoteWorkerSandBox` (`extends e4c9fc7 LoopbackSandBox`)

Verified directly against `src/host/box/loopback-sand-box.ts` and `src/host/box/box-remote-accessor.ts`:

```typescript
import { LoopbackSandBox } from "../../ported/host/box/loopback-sand-box.js";

export class RemoteWorkerSandBox extends LoopbackSandBox {
  constructor(private readonly worker: WorkerEndpoint, options?: LoopbackSandBoxOptions) {
    super({
      ...options,
      host: worker.execHost,       // Remote Host-B IP/hostname (port 1337)
      authToken: worker.execToken, // Sent as `Authorization: Bearer <execToken>` by createBoxTransport()
    });
  }

  /** Overrides local `fs.readdir(this.windowTokenDir)` in `LoopbackSandBox` to query via `:1337` `lsExecutorResource`. */
  override async listBoundForkWindows(): Promise<number[]>;

  /**
   * Ensures `/opt/sand/sand-host/sand-browser-driver-source.cjs` inside the unmodified `520daed+`
   * container is materialized into `/tmp/.sand-browser/driver-<hash>.mjs` before `SandBrowserDriver` connects.
   */
  async ensureRemoteBrowserDriverMaterialized(ctx: SandContext): Promise<string>;
}
```

---

### 5.5 Seam 3 — In-Process `TranscriptEntryPublisher` Commit Hook & `WatchGrokBotTranscriptsHub`

Verified directly against `src/host/extensions/transcript-publish/extension.ts` (`TranscriptEntryPublisher`):

```typescript
export interface InProcessTranscriptCommitArgs {
  agentId: string;
  sessionId?: string;
  generation: number;
  entries: Array<{
    seq: number;
    updatedSeq: number;
    entryId: string;
    entryKind: string;
    body: Uint8Array; // Always stored inline in ServerTranscriptLedgerDb; never sets blobHash on Watch frames
  }>;
  deletes: Array<{ seq: number; updatedSeq: number; entryId?: string }>;
}

export class ServerTranscriptLedgerDb {
  /** Wired directly into `new TranscriptEntryPublisher({ commit: (c) => ledgerDb.commitAndFanOut(c), ... })`. */
  commitFromPublisher(commit: InProcessTranscriptCommitArgs): {
    committedCount: number;
    deletedCount: number;
    rejections: Array<{ seq: number; currentUpdatedSeq: number }>;
  };

  /** Fast-path in-place streaming update from `hooks.transport.onUpdate` (`updated_seq++`, same `seq` & `entryId`). */
  upsertLiveStreamingEntry(agentId: string, sessionId: string, generation: number, seq: number, entryId: string, entryKind: string, bodyBytes: Uint8Array): bigint;

  /** Serves `GrokBotService/ListGrokBotTranscriptEntries` (`seq < beforeSeq ORDER BY seq DESC`, `updated_seq_locked: true`). */
  listEntriesDesc(query: { agentId: string; sessionId?: string; generation?: number; beforeSeq?: bigint; limit: number }): {
    generation: number;
    entries: GrokBotTranscriptEntryProto[];
    updatedSeqLocked: true;
  };
}
```

---

## 6. Stage-by-Stage Porting & Integration Plan (Aligned with `ROADMAP.md`)

| Stage | Ported `e4c9fc7` Modules Activated | New `src/ogbs/*` Files Built | Count | Verification Target |
| :--- | :--- | :--- | :-: | :--- |
| **Stage 1** — Extraction, Auth, ConnectRPC Edge & Roster | `SandHost`, `SandAgentDb`, `SandAgentSessionStore`, `TranscriptManager` (roster/groups CRUD), `TranscriptEntryPublisher`, `SettingsService` | `tools/extract-e4c9fc7.mjs`, `src/ogbs/{index,config}.ts`, `host/open-extension-registry.ts`, `proto/{connect-framing,aiserver-v1-descriptors}.ts`, `transcript-watch/{server-transcript-ledger-db,watch-transcripts-hub}.ts`, `edge/{pkce-auth-controller,grokbot-service-adapter}.ts` | **10** | `e4c9fc7` extracted & booting cleanly on Node 22 `node:sqlite`; unmodified `1.17.0` client signs in (`SAND_DEV_AUTH_FLOW=0`), creates/lists `temporal` agents & rooms, holds `WatchGrokBotTranscripts`, `WatchSandBoxMigration`, and `local-exec-daemon` idle stubs open with zero errors |
| **Stage 2** — `SandAgentRunner` + `OpenAIChatPromptExecutor` | `packages/chat-inference`, `packages/agent`, `SandAgentRunner`, `SandSteerInbox`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `RunnerRegistry`, `RunLifecycle` | `src/ogbs/inference/{openai-chat-prompt-executor,open-host-inference}.ts` | **2** | Full 1:1 `e4c9fc7` native agent loop running over `/v1/chat/completions` SSE (`SendMessage`, `UpdateState`, `clientNonce` deduplication, `SandSteerInbox` mid-turn steering, `Interrupt`, `resetConversation`, `rollBackConversation`, startup `SandAgentDb` crash recovery) |
| **Stage 3** — Decoupled Remote `sand` Worker (`:1337` & VNC/Gateway) | `packages/agent-exec`, `LoopbackSandBox`, `SharedDesktopSandBox`, `BoxRemoteExecManager`, `uploadFileViaExecDaemon`, `SandBrowserDriver`, `AttachmentsService`, `agent-store-sand-files.ts` | `src/ogbs/box/{worker-pool-registry,remote-worker-sand-box,remote-file-and-store-bridge}.ts`, `src/ogbs/edge/box-vnc-gateway-proxy.ts` | **4** | Cross-host `:1337` `Shell`/FS/X11/`SandBrowserDriver` against unmodified `520daed+` container, zero-shared-disk attachment & `/cursor/stores` sync, `:6080`/`:6081` VNC + root `WS /websockify` + `:1340` 6-route `forever-box` proxy |
| **Stage 4** — ACP Runner & Hook-Based `step_epoch` Steering | `TurnExecutionRegistry` (`createRunner` / `createGroupMemberRunner`), `turn-toolset.ts` | `bin/ogbs-steer-hook.mjs`, `src/ogbs/acp/{acp-process-supervisor,acp-steer-coordinator,internal-mcp-tool-bridge,acp-sand-runner}.ts` | **5** | Claude Code, Codex CLI, Antigravity `agy`, and Cursor Agent running through `TurnExecutionRegistry` with fail-closed Host-A tool blocking, loopback MCP bridging `e4c9fc7` tools, and timer-free 4-signal `step_epoch` steering |
| **Stage 5** — Multi-Bot Rooms, Memory, Search, Cron & Packaging | `GroupChatOrchestrator`, `GroupChatGlue`, `MemoryService`, `MemorySynthesisService`, `SearchIndexService`, `SearchIndexDb`, `AutomationStore`, `AutomationRuntime`, `SandTriggerHub`, `UserFormService`, `WidgetResponses`, `DraftSends`, `AutoReviewService` | Wire remaining `GrokBotServiceAdapter` side-panel/card/search/STT-TTS delegations + `Dockerfile` | *(0 new TS files; activates ported extensions)* | Multi-bot `@mention` rooms (`deliverableGroupPost` `SendMessage`-only), two-stage background memory synthesis, SQLite FTS search, cron routines, interactive forms/widgets/approvals, and Docker deployment |
| **Total** | **Ported `e4c9fc7` Core (`src/ported/*`)** | **Custom Integration Layer (`tools/` + `bin/` + `src/ogbs/*`)** | **21 new files** | **Faithful self-hosted reconstruction of `GrokBotService` + `sand-host`** |
