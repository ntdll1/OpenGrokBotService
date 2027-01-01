# Implementation Design: Porting and Integrating `sand-host` (`e4c9fc7`)

`OpenGrokBotService` is **not** a greenfield re-implementation of Grok Bot's agent harness. Instead, it directly ports and integrates the official pre-cloud **`sand-host` (`e4c9fc7`)** bundle—preserving its real classes, `node:sqlite` databases, system prompts, 115 tools, multi-bot room orchestrator, memory synthesizer, and transcript publisher—and attaches four thin integration seams to serve unmodified **`1.17.0+`** desktop clients and decoupled **`sand-box-latest` (`520daed+`)** worker containers.

---

## 1. Binary Baseline Verification: `0.18` vs. `e4c9fc7` vs. `520daed`

Direct inspection of the official container and desktop bundles establishes why **`e4c9fc7`** is the exact porting baseline and why it must be patched as a **single-closure bundle** rather than split into thousands of isolated files:

| Build / Generation | Bundle Footprint | What Exists in the Binary | Role in `OpenGrokBotService` |
| :--- | :--- | :--- | :--- |
| **Early `0.18`** *(blog / community reconstructions)* | Early local `host-main` | Older monolithic `GrokBotRunner` (`SendToUser`); lacks the 55-plugin `HostExtensions` graph, `TurnExecutionRegistry`, `PromptAcceptanceLedger`, `TranscriptEntryPublisher`, and `node:sqlite` `SandAgentDb` | Historical reference only; **not** used as code baseline because its internal APIs predate `1.17` server-mode contracts |
| **`e4c9fc7`** *(final un-neutered `sand-host`)* | `29.0 MB`, **754,760 lines unminified**, **4,005 `// <filepath>` markers** across **3,524 source files** + **7 worker scripts** | Complete, unminified `packages/grok-bot-harness`, `packages/agent`, `packages/chat-inference`, `packages/agent-exec`, and `src/host` (**55 `HostExtensions`**, `node:sqlite` `SandAgentDb`, `TranscriptEntryPublisher`, `LoopbackSandBox` + `BoxRemoteExecManager`) bundled by esbuild into one shared top-level lexical closure (`431` interleaved files, `2,527` bare top-level chunks, `1,683` deduplicated top-level bindings) | **Primary Ported Core:** deterministically patched in place into `src/ported/e4c9fc7-core.cjs` (+ companion worker scripts and TypeScript `.d.ts` facade) and executed on Host A |
| **`520daed`** *(`sand-box-latest` worker image)* | `6.4 MB` minified `host-main.cjs` + `/exec-daemon/index.js` + `sand-window-router.mjs` + `sand-browser-driver-source.cjs` | `SandAgentRunner`, `GroupChatOrchestrator`, `MemorySynthesisService`, `TranscriptEntryPublisher`, and `BasePromptExecutor` are **completely stripped out**; `:1337` `ExecService/Exec`, `:1339` `sand-window-router`, `:6080`/`:6081` noVNC, `:1340` `forever-box` window routes, `box-exec-peer-auth.sh`, and `SAND_BROWSER_VERIFIED_DRIVER` remain active | **Unmodified Remote Sandbox Worker:** runs on Host B; driven over `:1337`/`:1339` ConnectRPC and proxied on `:6080`/`:6081`/`:1340` |

### Four Native Decoupling Seams Preserved in `e4c9fc7`
Because `e4c9fc7` was built during the transition to `harness: "temporal"`, the four exact decoupling seams needed by `OpenGrokBotService` already exist inside `e4c9fc7`:
1. **Model Seam (`extensions/inference` & `BasePromptExecutor`):** Replacing `createCursorSandInference` with `createOpenHostInference()` (implementing the full 8-method inference port and returning `OpenAIChatPromptExecutor extends BasePromptExecutor` backed by `ProtoPromptBuilder`) keeps `SandAgentRunner`, `SelfSummaryHandler`, and `MemorySynthesisService` running natively.
2. **Runner Seam (`TurnExecutionRegistry` in `extensions/turn-execution`):** `TranscriptManager` and `RunnerRegistry` never instantiate `SandAgentRunner` directly; they call `TurnExecutionRegistry.createRunner(session, hooks)` and `createGroupMemberRunner(session, hooks, opts)`. Binding a composite `RoutingTurnExecutionProvider` once at `SandHost` startup routes Path A to `SandAgentRunner` and Path B to `AcpSandRunner` (implementing the full 45-method `SandAgentRunnerLike` contract).
3. **Server Transcript Seam (`TranscriptEntryPublisher` in `extensions/transcript-publish`):** `e4c9fc7` watches per-agent `node:sqlite` `SandAgentDb` (`store.db`) mutations and calls `deps.commit({ agentId, generation, entries, deletes })` and `deps.putBlob(blobHash, bytes)`. Replacing the `box-store-sync.isEnabled`-gated extension wrapper with an in-process commit sink feeds `ServerTranscriptLedgerDb` and `WatchGrokBotTranscriptsHub` directly.
4. **Remote Sandbox Seam (`LoopbackSandBox` + `BoxRemoteExecManager` in `src/host/box/`):** `LoopbackSandBox` already takes `{ host, authToken }` and executes tools over `http://${host}:1337` (`Authorization: Bearer ${authToken}`). Wrapping `forever-box.box` with a multi-worker `RoutingWorkerSandBox` and overriding the remaining local-FS helpers (`downloadFile`, `assertFileReadAllowed`, `listBoundForkWindows`, `:1339` `applyEnvironmentToLiveForkWindows`, and `TranscriptManager.createAttachmentIngestor`) achieves 100% zero-shared-disk cross-host execution.

---

## 2. Repository Layout: Patched Single-Closure Core + 24 Integration Files

### 2.1 Runtime Dependencies & Single-Closure Extraction (`tools/extract-e4c9fc7.mjs`)

Because `e4c9fc7/host-main.cjs` is an esbuild single-closure bundle where `2,527` chunks contain bare top-level statements and `431` source files are interleaved across non-contiguous line ranges sharing `1,683` renamed top-level identifiers, **splitting by `// <filepath>` into separate ES modules is structurally invalid**. Instead, `tools/extract-e4c9fc7.mjs` produces a deterministic, checksum-verified `src/ported/` runtime tree:

1. **Output Files in `src/ported/` (Preserving `__dirname`-Relative Worker Paths):**
   - `src/ported/e4c9fc7-core.cjs` & `src/ported/e4c9fc7-core.d.ts` — Patched `host-main.cjs` single-closure library + typed exports facade;
   - `src/ported/agent-isolation/agent-store-worker.cjs` — Required by `AgentWorkerPool` (`L673577`, uses `node:sqlite`);
   - `src/ported/extensions/content-search/search-index-worker.cjs` — Required by `SearchIndexService` (`L620439`, uses `node:sqlite`);
   - `src/ported/{diff-worker.js,diff-patch-worker.js,unified-diff-worker.js,pdf-worker.js,pdf.worker.mjs}` — Required by `Piscina` worker pools (`L560163`, `L562009`).
2. **npm & Native Addon Policy (Node.js `>= 22.5` with Built-In `node:sqlite`):**
   - **Dead Proprietary Addon Stripped:** `L563198` `require("@anysphere/tree-chunk-napi")` (an unused dead variable in `contextualize.js`) and the hardcoded `/opt/sand/deps` `NODE_PATH` preambles in `host-main.cjs` and `*-worker.cjs` are patched out.
   - **Required Pure-JS Packages:** `piscina`, `@bufbuild/protobuf`, `ws`.
   - **Optional Native Parser (`tree-sitter` & `tree-sitter-bash`):** Listed in `optionalDependencies`. `extract-e4c9fc7.mjs` wraps the top-level `require("tree-sitter")` and `require("tree-sitter-bash")` calls (`L497158`, `L563908`) in a lazy `try/catch` getter that throws `{ code: "CURSOR_TREE_SITTER_STUBBED" }` when native `.node` prebuilds are absent—activating `e4c9fc7`'s own built-in `isStubbedTreeSitterError` graceful fallback (`L497160`).
3. **Six Deterministic Bundle Patches Applied to `e4c9fc7-core.cjs`:**
   - Neutralize the bottom `runHostMain()` auto-execution entrypoint (`L754315+`) and append `module.exports = { SandHost, BasePromptExecutor, ProtoPromptBuilder, imageResizingWithContentHashMiddleware, ContinuationInjectorMiddleware, TrailingEmptyAssistantRemovalMiddleware, LoopbackSandBox, SharedDesktopSandBox, TranscriptEntryPublisher, TurnExecutionRegistry, ... }`;
   - Strip `e4c9fc7`'s embedded proprietary `sand_browser_driver_default` string (`L684094`, keeping 0 bytes of proprietary browser driver source in the repository) and hook `SandBrowserDriver.ensureUploaded` to materialize and invoke the remote `520daed+` container's `/opt/sand/sand-host/sand-browser-driver-source.cjs` over `:1337`;
   - Patch `shouldUseSandSelfSummary(modelId)` (`L712241`) to return `true` for configured external `OPENAI_MODEL` IDs (instead of only `"grok-4.5*"` / `"vega*"` / `"v9*"`);
   - Allow `SandHost.startWithLifecycle` (`L753848`) to accept an injected `TurnExecutionProvider` factory (preventing `TurnExecutionRegistry.bindExecutor`'s double-bind `invariant` at `L747333`);
   - Hook `TranscriptManager.createAttachmentIngestor` (`L745669`) and `loadSelectedImageInputs` (`L695772`) so sandbox-resident file paths (`/workspace`, `/home/box`, `/tmp`) are pulled via `remoteBox.downloadFile` over `:1337` instead of Host-A `node:fs`;
   - Disable `spill-dump-prune.ts` (`L644990`) when `environment.inBox === false` so Host A never runs background file deletion against `~/.cursor/projects` or `/workspace`.

### 2.2 Complete 55-Plugin `HostExtensions` Graph (`resolveHostExtensionBootOrder`-Safe)

`e4c9fc7` defines **55** `HostExtensions`. Because `resolveHostExtensionBootOrder` (`L427884`) throws `HostExtensionGraphError` if any declared dependency ID is missing—and `SandHost` / `createHostRunnerComposition` call `.api(id)` without optional chaining—**all 55 extension IDs remain registered** in `OpenHostExtensionRegistry`, partitioned into **18 Active Extensions** and **37 Local / No-Op Stubs**:

- **Retained Unmodified Active (15):** `session`, `transcript`, `turn-execution`, `memory`, `content-search`, `automations`, `attachments`, `auto-review`, `settings`, `secrets`, `user-form-vault`, `mcp`, `privacy-mode`, `trays`, `state-backstop`. *(Run with `environment.inBox = false`, `environment.cursorDataDir = "${DATA_DIR}/cursor-scratch"`, and an offline-blocking `environment.backend` transport so zero requests ever dial `api2.cursor.sh`.)*
- **Replaced In-Process Active (3):**
  - `inference` -> `createOpenHostInference()` (full 8-method port + `OpenAIChatPromptExecutor`, `isReady: async () => true`, configurable local/disabled `createWebSearch` & `createWebFetch`);
  - `forever-box` -> `createOpenForeverBoxExtension()` (wraps `new RoutingWorkerSandBox(workerPool)` inside `e4c9fc7`'s native `new HostBox(inner)` and `ForeverBoxService` with `inBox = false`, natively exposing all 12 `forever-box` APIs including `.box`, `diskPressureReminder.{enroll, forgetAgent}`, `subscribeToDiskPressure`, `isAutoUpdateEnabled`, `diskPressureLevel`, `getStatus`, `ensure`, `recreate`, `releaseAgent`, `captureScreenshot`, `setBusy`, and `subscribe`, while keeping Host-A `spill-dump-prune` inactive);
  - `transcript-publish` -> `createOpenTranscriptPublishExtension()` (instantiates `TranscriptEntryPublisher` wired directly to `ServerTranscriptLedgerDb`, bypassing the original wrapper's `if (!boxStoreSync.isEnabled) return "disarmed"` guard at `L747034`).
- **Registered Local / No-Op Stubs (37 — Zero Network, Zero Host-A `/workspace` Access):**
  - *10 Local Runtime Stubs:* `telemetry` (structured local logger), `experiments` (static feature gates), `auth` (returns non-null local token so `TurnExecutionRegistry.isRunReady()` is `true`), `agent-identity` (stamps `harness: "temporal"` locally), `managed-setup` (local skills only), `local-exec`, `local-tool-permission`, `messages-grants`, `browser-ua`, `cookie-origin-approval`.
  - *6 Demoted Host-A / Cloud-Sync Stubs:* `box-store-sync` (`{ isEnabled: false }`, preventing Host-A `/workspace` & `/home/box` scans), `user-skills-cache`, `feedback`, `action-audit`, `wallpaper`, `box-timezone`.
  - *21 Cloud-Only Contract Stubs (satisfying every dependency edge & `.api(id)` call):* `credential-provider` (`accessForAgentWindow -> empty`), `remote-agent-messaging`, `box-lifecycle`, `codebase-telemetry`, `notify-bus`, `team-admin-policy`, `source-map`, `chrome-cookie-import`, `host-upgrade` (`resolveHostBundleIdentityVersion`, `startSharedUpdateWatch`, `activateAfterHostIdentityReady`), `resume-ownership` (`resumeAtStartup`), `server-agent-proxy` (`bindGatewayEvents`), `teach-recording` (`subscribe`), `cloud-agents` (`isDisabledByTeamAdmin -> true`, `updates.subscribe`), `email` (`isEnabled -> false`), `cycle-usage` (`getCycleUsage -> null`), `bot-template-share`, `credential-fill`, `notifications`, `orbit`, `webauthn-proxy`, `working-state-export`.

### 2.3 Newly Written Integration & Adapter Files (24 Files Total)

| # | File Path | Exported Classes / Functions | Seam & Responsibility | Stage |
| :- | :--- | :--- | :--- | :-: |
| **1** | `tools/extract-e4c9fc7.mjs` | `buildPortedCoreBundle()` | Generates patched `src/ported/e4c9fc7-core.cjs` + `.d.ts` + 7 worker scripts with SHA-256 verification | 1 |
| **1b** | `tools/extract-117-protos.mjs` | `extract117ProtobufRegistry()` | Extracts and merges self-contained `@bufbuild/protobuf` v1 descriptors from `1.17.0` `proto*.cjs` & coordinator bundles | 1 |
| **1c** | `tools/render-stage-screenshot.mjs` | `captureUrlOnIsolatedXvfb()` | Captures deterministic stage & UI screenshots on isolated Xvfb displays (`>= :99`) via `ffmpeg -f x11grab` | 1–5 |
| **2** | `bin/ogbs-steer-hook.mjs` | `runHookCli()`, `checkLocalCliToolAllowlist()`, `drainLoopbackSteer()` | Zero-dep CLI hook script: **always `process.exit(0)`** with per-CLI explicit JSON `deny` (preventing `agy` non-zero fail-open) + Phase-2 steer drain | 4 |
| **3** | `src/ogbs/index.ts` | `bootOpenGrokBotService()`, `shutdownService()` | Entrypoint: enforces `inBox = false` & isolated `cursorDataDir`, boots `SandHost`, binds `HttpEdgeServer` | 1 |
| **4** | `src/ogbs/config.ts` | `OpenGrokBotConfig`, `loadOpenGrokBotConfig()` | Validates env config (Mode A/B auth, OpenAI vs. ACP, worker `:1337/:1339/:1340/:6080/:6081` & `SAND_EXEC_PEER_TOKEN`, `bwrap` policy) | 1 |
| **5** | `src/ogbs/host/open-extension-registry.ts` | `createOpenHostExtensionRegistry()` | Registers all **55** `HostExtensions` (`18` active + `37` safe stubs) and offline backend transport into `SandHost` | 1–2 |
| **6** | `src/ogbs/proto/connect-framing.ts` | `ConnectCodec`, `ConnectStreamWriter`, `ConnectRpcError` | 5-byte Connect envelope codec (`flags` + `4B BE length`, gzip, `application/proto` & `json`) | 1 |
| **7** | `src/ogbs/proto/aiserver-v1-descriptors.ts` | `AiserverV1Proto` | Full `1.17.0` `@bufbuild/protobuf` schemas merged from `electron-main/proto-cold.cjs`, `proto.cjs`, and `node-agent-coordinator/main.cjs` (692 schemas / 253 `GrokBotService` RPCs) | 1 |
| **8** | `src/ogbs/box/worker-pool-registry.ts` | `WorkerPoolRegistry` | Maps `agentId -> WorkerEndpoint`, verifies `userId` worker RBAC, mints/verifies HMAC `network_token`s | 3 |
| **9** | `src/ogbs/box/remote-worker-sand-box.ts` | `RemoteWorkerSandBox`, `RoutingWorkerSandBox` | Multi-worker `forever-box.box` router + `LoopbackSandBox` subclass overriding `:1337` `downloadFile`, `:1339` `applyEnvironmentToLiveForkWindows` (`x-sand-display` + `x-sand-window-owner`), and `520daed` browser driver bootstrap | 3 |
| **10** | `src/ogbs/box/remote-file-and-store-bridge.ts` | `RemoteFileAndStoreBridge` | Cross-host attachment staging (`uploadFileViaExecDaemon`), remote `SendMessage` attachment ingestion (`downloadFile` -> `ingestBytes`), pre-turn `SkillStore` sync, and confined `/cursor/stores` `:1337` reads | 3 & 5 |
| **11** | `src/ogbs/inference/openai-chat-prompt-executor.ts` | `OpenAIChatPromptExecutor` | `extends BasePromptExecutor` using `ProtoPromptBuilder` + image/continuation middlewares over `/v1/chat/completions` SSE | 2 |
| **12** | `src/ogbs/inference/open-host-inference.ts` | `createOpenHostInference()` | Full 8-method `inference` extension port (`createSession`, `resolvePrivacyMode`, `createWebSearch`, `createWebFetch`, labeling no-ops) | 2 |
| **13** | `src/ogbs/acp/acp-process-supervisor.ts` | `AcpProcessSupervisor`, `ManagedAcpSession` | 1-process-per-`(agentId, sessionId)` stdio supervisor, isolated `HOME`/`--gemini-dir`, dynamic `turn-toolset` hook allowlist generation, `bwrap` | 4 |
| **14** | `src/ogbs/acp/acp-steer-coordinator.ts` | `AcpSteerCoordinator` | Bridges `runner.steer` to `PENDING -> LEASED -> COMMITTED` hook leases with 4-signal timer-free `step_epoch` advancement | 4 |
| **15** | `src/ogbs/acp/internal-mcp-tool-bridge.ts` | `InternalMcpToolBridge` | Loopback MCP server (`/internal/mcp/:token`) exposing `e4c9fc7`'s actual `turn-toolset.ts` tools (`SendMessage`, `UpdateState`, `RequestUserForm`, `:1337` tools) + `/internal/acp-steer/drain` | 4 |
| **16** | `src/ogbs/acp/acp-sand-runner.ts` | `BaseSandRunnerAdapter`, `AcpSandRunner`, `RoutingTurnExecutionProvider` | Complete **45-method** `SandAgentRunnerLike` implementation + single-bind Path-A / Path-B `TurnExecutionProvider` router | 4 |
| **17** | `src/ogbs/transcript-watch/server-transcript-ledger-db.ts` | `ServerTranscriptLedgerDb`, `normalizeGrokBotSessionId()` | `node:sqlite` server ledger: authoritative monotonic `updated_seq`, in-memory `putBlob` re-inlining (`>1 MiB`), `session_id` normalization, `seq DESC` `ListGrokBotTranscriptEntries` | 1 |
| **18** | `src/ogbs/transcript-watch/watch-transcripts-hub.ts` | `WatchGrokBotTranscriptsHub` | Multiplexes all 15 `WatchGrokBotTranscripts` frames, `body_omitted` (`blob_hash = undefined`), cursor `session_id` echo, and `GrokBotAgentLiveState` (`120_000ms` relative TTL + 30s renewals) | 1 |
| **19** | `src/ogbs/edge/pkce-auth-controller.ts` | `PkceAuthController` | Mode A (`/loginDeepControl`, `/auth/poll`, `/oauth/token` 60s grace) + Mode B (`jwks.json`, `/oauth2/token` `"Bearer"`, relay), `/updates/*` `204` | 1 |
| **20** | `src/ogbs/edge/grokbot-service-adapter.ts` | `GrokBotServiceAdapter`, `AuxiliaryServiceAdapters` | Maps `1.17.0` ConnectRPCs (roster/rooms, turns, `SandAgentDb`-backed `StartFresh` & `RollBack`, `WatchSandBoxMigration`, `local-exec-daemon` idle stubs, interactive cards, and empty `{}` pruned tabs) | 1–5 |
| **20b** | `src/ogbs/edge/sidepanels-routines-ai.ts` | `SidepanelsRoutinesAiHandlers` | Disjoint Wave-1 M5 module for `MemorySynthesisService` Tag-8/RPCs, `SearchIndexService` FTS5, `*Automation*`/`*Routine*` CRUD/cron, and `AiService` STT/TTS | 5 |
| **21** | `src/ogbs/edge/box-vnc-gateway-proxy.ts` | `BoxVncGatewayProxy`, `HttpEdgeServer` | Main HTTP + WS server: `/box-vnc/*` (`:6080`), `/box-fork-vnc/*` (`:6081`), `/box-gateway/*` (`:1340` 6-route allowlist + header rewrite), root `WS /websockify`, `/blobs/*` | 1 & 3 |

---

## 3. Architecture and Class Relationship Diagrams

### 3.1 Patched `e4c9fc7` Core vs. `OpenGrokBotService` Seams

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
    LedgerDb["ServerTranscriptLedgerDb (authoritative updated_seq & putBlob re-inliner)"]
    WatchHub["WatchGrokBotTranscriptsHub (15 Frame Types & LiveState TTL)"]
  end

  subgraph PortedCore["Patched Single-Closure Core (src/ported/e4c9fc7-core.cjs + 7 workers)"]
    SH["SandHost (55 Registered HostExtensions: 18 Active + 37 Safe Stubs)"]
    TM["TranscriptManager, SendPipeline & PromptAcceptanceLedger"]
    Sched["SandRunScheduler, RunnerRegistry & RunLifecycle"]
    Group["GroupChatGlue & GroupChatOrchestrator"]
    TER["TurnExecutionRegistry (bound once to RoutingTurnExecutionProvider)"]
    SAR["SandAgentRunner, SandSteerInbox & turn-toolset (115 tools)"]
    AgentDb["SandAgentDb (per-agent store.db via node:sqlite + agent-store-worker)"]
    Pub["TranscriptEntryPublisher (in-process commit & putBlob)"]
    BgExt["MemorySynthesisService, SearchIndexDb & AutomationRuntime"]
    LoopBox["LoopbackSandBox, SharedDesktopSandBox & SandBrowserDriver"]
  end

  subgraph Seam2["Seam 2: Model & ACP Adapters (src/ogbs/inference/* & acp/*)"]
    OAI["createOpenHostInference & OpenAIChatPromptExecutor (ProtoPromptBuilder)"]
    ACPRun["RoutingTurnExecutionProvider, AcpSandRunner (45 methods) & InternalMcpToolBridge"]
    Steer["AcpSteerCoordinator & bin/ogbs-steer-hook.mjs (exit 0 JSON deny)"]
  end

  subgraph Seam1["Seam 1: Multi-Worker Remote Sandbox Adapter (src/ogbs/box/*)"]
    RemBox["RoutingWorkerSandBox, RemoteWorkerSandBox & RemoteFileAndStoreBridge"]
    Pool["WorkerPoolRegistry (agentId->workerId, RBAC & network_token)"]
  end

  Worker["Unmodified sand-box-latest Container (:1337 /exec-daemon, :1339 window-router, :1340 forever-box, :6080/:6081 VNC)"]

  Client --> HttpSrv
  HttpSrv --> Auth
  HttpSrv --> RpcAdapter
  HttpSrv --> VncProxy
  VncProxy --> Pool
  VncProxy --> Worker

  RpcAdapter --> TM
  RpcAdapter --> AgentDb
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
  TM --> AgentDb
  AgentDb --> Pub
  Pub --> LedgerDb
  LedgerDb --> WatchHub
  TM --> WatchHub

  SAR --> RemBox
  RemBox --> Pool
  RemBox --> LoopBox
  LoopBox --> Worker
```

### 3.2 Real `e4c9fc7` Classes and Verified Method Signatures

```mermaid
classDiagram
  class SandHost {
    +hostEvents SandHostEventBus
    +startWithLifecycle() Promise~void~
  }
  class TranscriptManager {
    +sendPrompt(prompt, opts) Promise~SendOutcome~
    +interruptAgentRun(agentId, reason) boolean
    +createAgent(profile, origin, opts) Promise~CreatedAgent~
    +updateAgent(agentId, patch) Promise~void~
    +deleteAgents(agentIds) Promise~void~
    +setGroupMembers(groupId, memberIds) Promise~void~
    +getAgentAutomations(agentId) Promise~Automation[]~
    +respondToWidget(args) Promise~void~
    +submitUserForm(args) Promise~void~
    +createAttachmentIngestor(session) AttachmentIngestor
  }
  class SandAgentDb {
    +clearConversation() boolean
    +deleteTranscriptEntry(id) boolean
    +runWrite(op, fn) T
    +recoverInPlace(cause) void
  }
  class RunnerRegistry {
    +getRunner(session) SandAgentRunnerLike
    +interruptRun(agentId, reason, report) boolean
    +wireRunnerLifecycle(runner, session, convId, room) void
  }
  class TurnExecutionRegistry {
    +bindExecutor(provider) void
    +createRunner(session, hooks) SandAgentRunnerLike
    +createGroupMemberRunner(session, hooks, opts) SandAgentRunnerLike
  }
  class RoutingTurnExecutionProvider {
    +isInferenceReady() Promise~boolean~
    +createRunner(session, hooks) SandAgentRunnerLike
    +createGroupMemberRunner(session, hooks, opts) SandAgentRunnerLike
  }
  class BaseSandRunnerAdapter {
    +run(prompt, opts) Promise~SandRunOutcome~
    +steer(prompt, opts) boolean
    +interrupt(reason, opts) boolean
    +interruptAll(reason, opts) boolean
    +reset() void
    +getTranscriptPath() string
    +hasRunningBackgroundShellWork() boolean
    +wouldRecoverViaPrepend(recent, curId, msgId) Promise~boolean~
    +runAutomationAsSubagent(args) Promise~SandRunOutcome~
    +getObservedToolCallCount() number
    +drainNavigationAudit() Promise~void~
    +drainBackgroundSubagents() Promise~void~
    +setFirstTokenHandler(fn) void
    +setSendDispatchHandler(fn) void
  }
  class AcpSandRunner {
    +run(prompt, opts) Promise~SandRunOutcome~
    +steer(prompt, opts) boolean
    +interrupt(reason, opts) boolean
  }
  class BasePromptExecutor {
    +builder ProtoPromptBuilder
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
    +downloadFile(ctx, agentId, boxPath, opts) Promise~Buffer~
  }
  class RemoteWorkerSandBox {
    +primaryEndpoint() BoxTransportEndpoint
    +ensureWindow(ctx, agentId, windowIndex, opts) Promise~BoxWindow~
    +downloadFile(ctx, agentId, boxPath, opts) Promise~Buffer~
    +assertFileReadAllowed(resolvedPath) Promise~void~
    +listBoundForkWindows() Promise~number[]~
    +applyEnvironmentToLiveForkWindows(ctx, update) Promise~void~
  }
  class RoutingWorkerSandBox {
    +forAgent(agentId) SharedDesktopSandBox
    +ensureReady(ctx, agentId) Promise~ReadyBox~
    +ensureWindow(ctx, agentId, windowIndex, opts) Promise~BoxWindow~
    +uploadFile(ctx, agentId, boxPath, data) Promise~void~
    +downloadFile(ctx, agentId, boxPath, opts) Promise~Buffer~
  }

  AcpSandRunner --|> BaseSandRunnerAdapter
  OpenAIChatPromptExecutor --|> BasePromptExecutor
  RemoteWorkerSandBox --|> LoopbackSandBox
  RoutingWorkerSandBox *-- RemoteWorkerSandBox
  SandHost *-- TranscriptManager
  TranscriptManager *-- RunnerRegistry
  TranscriptManager --> SandAgentDb
  RunnerRegistry --> TurnExecutionRegistry
  TurnExecutionRegistry --> RoutingTurnExecutionProvider
  RoutingTurnExecutionProvider --> AcpSandRunner : Path B
```

### 3.3 Monotonic `updated_seq` Pipeline for `SendGrokBotUserMessage` & `WatchGrokBotTranscripts`

```mermaid
sequenceDiagram
  participant App as Grok Bot 1.17+ Client
  participant Adapter as GrokBotServiceAdapter
  participant TM as TranscriptManager & SendPipeline
  participant AgentDb as SandAgentDb (store.db)
  participant Pub as TranscriptEntryPublisher
  participant Ledger as ServerTranscriptLedgerDb & WatchHub
  participant Runner as SandAgentRunner (Path A) / AcpSandRunner (Path B)

  App->>Adapter: SendGrokBotUserMessage(agent_id, session_id?, message_id, text)
  Adapter->>Adapter: normalizeGrokBotSessionId(session_id) -> canonical ""
  Adapter->>TM: sendPrompt(prompt, { clientNonce: message_id })
  alt Duplicate message_id in PromptAcceptanceLedger
    TM-->>Adapter: existing entry -> DELIVERY_DUPLICATE
  else First receipt
    TM->>AgentDb: insert user entry (clientNonce=message_id, timestampMs)
    AgentDb->>Pub: entries-upserted (>1 MiB staged in memory putBlob)
    Pub->>Ledger: commitFromPublisher (re-inlines putBlob; allocates monotonic updated_seq)
    Ledger-->>App: WatchFrame.rows (echoes subscriber cursor session_id; merges via clientNonce)
    Adapter-->>App: { dispatched: true, mode: LIVE, delivery: ACCEPTED_TEMPORAL }
  end

  alt Agent already active in SandRunScheduler
    TM->>Runner: automatic route to runner.steer(prompt)
  else Agent idle
    TM->>Runner: SandRunScheduler.enqueue -> runner.run(prompt)
    Runner->>Ledger: WatchFrame.agent_state(is_running=true, stale_after_ms=120000)
    loop Live Token & Tool Streaming
      Runner->>TM: hooks.transport.onUpdate({ streaming: true })
      TM->>Ledger: upsertLiveStreamingEntry (allocates next monotonic updated_seq)
      Ledger-->>App: WatchFrame.rows (in-place update, fixed seq & entryId)
    end
    Runner->>AgentDb: final durable entry (streaming: false)
    AgentDb->>Pub: flush("interactive") -> commitFromPublisher
    Ledger->>Ledger: updated_seq = allocateNextUpdatedSeq() (never regresses below streaming seq)
    Ledger-->>App: WatchFrame.rows (final streaming: false)
    Runner->>Ledger: finally -> WatchFrame.agent_state(is_running=false, last_turn_settlement)
  end
```

---

## 4. Verified `1.17.0` ConnectRPC to `e4c9fc7` Method Mapping

Every northbound `1.17.0` RPC (extracted from `proto-cold.cjs`, `proto.cjs`, and `node-agent-coordinator/main.cjs`) maps onto verified `e4c9fc7` methods, with `normalizeGrokBotSessionId(req.sessionId)` normalizing `undefined`, `""`, and `"default"` (`DEFAULT_GROK_BOT_SESSION_ID`) to `""`:

| `1.17.0` ConnectRPC Method | Verified `e4c9fc7` Class & Method | Adapter Orchestration Notes |
| :--- | :--- | :--- |
| `GrokBotService/ListGrokBotAgents` | `TranscriptManager.listAgents()` + `RosterProjection` | Maps agents (`KIND_AGENT`) and groups (`KIND_ROOM` + `seatedBots`), stamping `harness: "temporal"` |
| `CreateGrokBotTemporalAgent` / `CreateGrokBotAgent` | `TranscriptManager.createAgent(profile, "user", { agentId, harness: "temporal" })` | Emits `roster_changed` on `WatchGrokBotTranscriptsHub` |
| `UpdateGrokBotAgent` / `DeleteGrokBotAgent` | `TranscriptManager.updateAgent(id, patch)` / `deleteAgents([id])` | Cleans per-agent `SandAgentDb` directory and `ServerTranscriptLedgerDb` rows |
| `CreateGrokBotRoom` / `SetGrokBotRoomMembers` | `GroupChatGlue.createGroup(args)` / `TranscriptManager.setGroupMembers(id, ids)` | Uses `e4c9fc7`'s native room profile & `GroupStore` |
| `SendGrokBotUserMessage` | `TranscriptManager.sendPrompt(prompt, { clientNonce: req.messageId })` (or `GroupChatGlue.postToGroupWithStatus`) | `TranscriptManager.sendPrompt` (`L745782`) natively detects an active lane and forwards mid-turn messages to `runner.steer(...)` |
| `GetGrokBotSendStatus` | `SendPipeline.promptAcceptanceStatus({ agentId, clientNonce })` | Backed directly by `e4c9fc7` `PromptAcceptanceLedger` |
| `InterruptGrokBotAgentRun` | `TranscriptManager.interruptAgentRun(agentId, "user_interrupt")` (`L745806`) | Calls `RunnerRegistry.interruptRun` -> aborts Path-A `AbortController` or sends Path-B ACP `session/cancel` |
| `StartFreshGrokBotConversation` | `TranscriptManager.interruptAgentRun` + `session.db.clearConversation()` (`L676516`) + `workerPool.clearBlobs()` | Resets/evicts cached `RunnerRegistry.runners` entry (`runner?.reset()`), clears `store.db` (`transcript_entries` + `KV_METADATA.latestRootBlobId`) and `blobs.db` (`AgentWorkerPool.clearBlobs`), terminates any active `AcpProcessSupervisor` process for `(agentId, sessionId)`, increments `generation`, and emits `WatchFrame.cleared` |
| `RollBackGrokBotConversation` *(request has `{ agent_id, session_id? }` only)* | `TranscriptManager.interruptAgentRun` + `session.db.deleteTranscriptEntry(id)` (`L676432`) + `blobs.db` root rewind | Evicts cached `runner` from `RunnerRegistry.runners`, deletes the latest `role === "user"` row and all `seq >= lastUserSeq` rows in `store.db` (emitting monotonic `updated_seq` `deletes`), rewinds `ConversationStateStructure.turns` root blob in `store.db`/`blobs.db` (`clearStaleCheckpointRoots`), and terminates any active ACP process so the next turn rehydrates from rewound history |
| `ListGrokBotTranscriptEntries` | `ServerTranscriptLedgerDb.listEntriesDesc({ agentId, sessionId, generation, beforeSeq, limit })` | `WHERE seq < beforeSeq ORDER BY seq DESC LIMIT limit`, `updated_seq_locked: true` |
| `SearchGrokBotTranscripts` | `SearchIndexService` (`TranscriptManager.searchAgents` / `searchMedia`) | Powered by `e4c9fc7` `extensions/content-search/search-index-db.ts` + `search-index-worker.cjs` |
| `*GrokBotAgentAutomation*` **and** `*GrokBotAgentRoutine*` | `TranscriptManager.getAgentAutomations` / `listAllAutomations` / `setAgentAutomationEnabled` / `deleteAgentAutomation` / `runAgentAutomationNow` | Bridges both legacy `*Automation*` and `1.17.0` `ListGrokBotAgentRoutines`, `SetGrokBotAgentRoutineEnabled`, `DeleteGrokBotAgentRoutine`, `SetGrokBotAgentRoutineForTeam` onto `AutomationStore` (populating both `routine_id` and `automation_id`) |
| `Respond/DismissGrokBotWidget` & `Submit/DismissGrokBotUserForm` | `TranscriptManager.respondToWidget` / `dismissWidget` / `submitUserForm` / `dismissUserForm` | Resumes `WidgetResponses` and `RequestUserForm` (`user-form-remap-tool.ts`) wait promises |
| `SubmitGrokBotSecret` / `Send/DiscardDraft` / `React*` / `ResolveGrokBotAutoReviewApproval` | `TranscriptManager.submitSecret` / `sendDraft` / `discardDraft` / `reactToMessage` / `AutoReviewService` | Direct 1:1 passthrough |
| `ListGrokBotUserBotMemories` & Side-Panel Queries | `MemoryService`, `SkillStore`, `RemoteFileAndStoreBridge` | Serves Tag-8 `agent_state_changed` refreshes; unlisted pruned read-only `GetGrokBot*`/`ListGrokBot*` queries return empty proto3 `{}` |
| `AgentStoreService/Read*` & `List*` | `RemoteFileAndStoreBridge` + `agent-store-sand-files.ts` | Confines paths under `/cursor/stores` and reads live via `:1337` `readExecutorResource` / `lsExecutorResource` |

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
2. **Server Control-Plane & Authoritative Watch Ledger (`${DATA_DIR}/control-plane.db`):**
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

   CREATE TABLE IF NOT EXISTS server_transcript_streams (
     agent_id TEXT NOT NULL,
     session_id TEXT NOT NULL DEFAULT '', -- Canonical normalized session_id ("" for default)
     generation INTEGER NOT NULL DEFAULT 0,
     last_updated_seq INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (agent_id, session_id)
   ) STRICT;

   CREATE TABLE IF NOT EXISTS server_transcript_rows (
     agent_id TEXT NOT NULL,
     session_id TEXT NOT NULL DEFAULT '',
     generation INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     updated_seq INTEGER NOT NULL,
     entry_id TEXT NOT NULL,
     entry_kind TEXT NOT NULL,
     body BLOB NOT NULL,             -- Always inline in SQLite (>1 MiB re-inlined from putBlob staging map)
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

### 5.2 Seam 2A — `createOpenHostInference()` & `OpenAIChatPromptExecutor`

Verified against `ProtoPromptSession.getExecutor(state)` (`L571362–571366`), `imageResizingWithContentHashMiddleware` (`L455909`), `ContinuationInjectorMiddleware` (`L455320`), `TrailingEmptyAssistantRemovalMiddleware` (`L456094`), and `turn-run-shell.ts` (`L742385`):

```typescript
import {
  BasePromptExecutor,
  ProtoPromptBuilder,
  imageResizingWithContentHashMiddleware,
  ContinuationInjectorMiddleware,
  TrailingEmptyAssistantRemovalMiddleware,
} from "../../ported/e4c9fc7-core.cjs";

export interface OpenHostInferenceExtensionApi {
  isReady(): Promise<boolean>; // Returns true
  createWebSearch(opts: unknown): SandToolDefinition | undefined;
  createWebFetch(opts: unknown): SandToolDefinition | undefined;
  port: {
    createSession(onRequestId: (id: string) => void, opts?: { modelOverride?: string }): {
      /**
       * MUST accept `state` (`ProtoPromptBuilder(state)`) so `conversation-state.ts` (L712198),
       * `summarization-handler.js` (L463270), and `cursor-text-model.ts` preserve multi-turn history,
       * and wraps the executor (NOT the builder) in `e4c9fc7`'s `BaseMiddleware` chain.
       */
      getExecutor(state?: PromptMessage[]): BasePromptExecutor;
      getModelId(): string;
    };
    resolvePrivacyMode(): Promise<boolean>; // Required on every turn entry (turn-run-shell.ts:742385)
    getGeminiVideoAttachedMediaUrlProvider(): undefined;
    allExternalSendConnectors(): never[];
    externalSendConnectors(): never[];
    externalSendFirstPartyTools(): never[];
    recordPostTurnLabeling(): void;
    recordFollowupLabeling(): void;
  };
}

export class OpenAIChatPromptExecutor extends BasePromptExecutor {
  constructor(builder: ProtoPromptBuilder, private readonly cfg: OpenAIChatConfig) {
    super(builder);
  }

  override stream(
    ctx: SandContext,
    invocationId: string,
    tools: SandToolSchema[] | undefined,
    options?: { maxTokens?: number; acceptedUnadvertisedToolNames?: string[] },
  ): SandPromptStreamReturn;
}

export function buildWrappedOpenAIExecutor(state: PromptMessage[] | undefined, cfg: OpenAIChatConfig): BasePromptExecutor {
  const raw = new OpenAIChatPromptExecutor(new ProtoPromptBuilder(state), cfg);
  return new TrailingEmptyAssistantRemovalMiddleware(
    new ContinuationInjectorMiddleware(
      imageResizingWithContentHashMiddleware(raw),
    ),
  );
}
```

---

### 5.3 Seam 2B — `RoutingTurnExecutionProvider` & Full-Surface `AcpSandRunner`

Verified against `turn-execution-service.ts` (`L747332`), `runner-registry.ts` (`attachRunner` & `wireRunnerLifecycle` `L707067–707207`), `turn-runtime.ts` (`L696736`), `automation-run-path.ts` (`L700406–700420`), `background-wakes.ts` (`L703790`), `pending-wake-rearm.ts` (`L705889`), and `upgrade-recreate-resume.ts` (`L708892`):

```typescript
/**
 * Bound ONCE to TurnExecutionRegistry inside SandHost.startWithLifecycle (L753848),
 * avoiding TurnExecutionRegistry.bindExecutor's single-bind invariant while supporting
 * per-service or per-agent routing between Path A (native runnerComposition) and Path B (ACP).
 */
export class RoutingTurnExecutionProvider implements TurnExecutionProvider {
  isInferenceReady(): Promise<boolean>;
  createRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks): SandAgentRunnerLike;
  createGroupMemberRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks, opts?: { originRoomId?: string }): SandAgentRunnerLike;
}

/**
 * Complete drop-in `SandAgentRunnerLike` base adapter covering all lifecycle setters, store bindings,
 * background wake probes, automation subagent entrypoints, and teardown hooks called without optional chaining.
 */
export abstract class BaseSandRunnerAdapter implements SandAgentRunnerLike {
  protected handlers: Partial<WiredRunnerHandlers> = {};
  protected observedToolCallCount = 0;
  protected observedToolCallNames: string[] = [];

  // 16 lifecycle setters called synchronously by RunnerRegistry.wireRunnerLifecycle (L707120-707204)
  requestPauseForUpgrade(): boolean { return false; }
  cancelPauseForUpgrade(): void {}
  isPausingForUpgrade(): boolean { return false; }
  setBackgroundSubagentHandler(fn: unknown): void { this.handlers.backgroundSubagent = fn; }
  setBackgroundSubagentDispatchHandler(fn: unknown): void { this.handlers.backgroundSubagentDispatch = fn; }
  setSubagentStallHandler(fn: unknown): void { this.handlers.subagentStall = fn; }
  setComputerUseUsageHandler(fn: unknown): void { this.handlers.computerUseUsage = fn; }
  setSubagentEventHandler(fn: unknown): void { this.handlers.subagentEvent = fn; }
  setPersistedCheckpointHandler(fn: unknown): void { this.handlers.persistedCheckpoint = fn; }
  setAsyncTasksEventHandler(fn: unknown): void { this.handlers.asyncTasksEvent = fn; }
  setBackgroundShellHandler(fn: unknown): void { this.handlers.backgroundShell = fn; }
  setPendingWakeArmedHandler(fn: unknown): void { this.handlers.pendingWakeArmed = fn; }
  setPendingWakeDisarmedHandler(fn: unknown): void { this.handlers.pendingWakeDisarmed = fn; }
  setTurnAwaitHandler(fn: unknown): void { this.handlers.turnAwait = fn; }
  setFirstTokenHandler(fn: unknown): void { this.handlers.firstToken = fn; }
  setSendDispatchHandler(fn: unknown): void { this.handlers.sendDispatch = fn; }
  setTurnRetryHandler(fn: unknown): void { this.handlers.turnRetry = fn; }
  setToolCallDiagnosticHandler(fn: unknown): void { this.handlers.toolCallDiagnostic = fn; }

  // 12 store/persister setters on SandAgentRunner (attachRunner compatibility)
  setAgentStore(_store: unknown, _profileProvider?: unknown): void {}
  setMemoryStore(_store: unknown): void {}
  setUserMemory(_mem: unknown): void {}
  setMemorySnapshotStore(_store: unknown): void {}
  setProfilePromptSnapshotStore(_store: unknown): void {}
  setEpisodeProgress(_store: unknown): void {}
  setAutomationStore(_store: unknown): void {}
  setSkillStore(_store: unknown): void {}
  setChannelStore(_store: unknown): void {}
  setAttachmentIngestor(_fn: unknown): void {}
  setImagePersister(_fn: unknown): void {}
  setMediaBytesPersister(_fn: unknown): void {}
  setAgentIdProvider(_fn: () => string): void {}

  // Runtime, wake-rearm, roster-projection, and automation-run-path methods
  reset(): void {}
  getTranscriptPath(): string | undefined { return undefined; }
  async wouldRecoverViaPrepend(_recentMsgs: unknown, _currentMsgId: unknown, _msgId: unknown): Promise<boolean> { return false; }
  getObservedToolCallCount(): number { return this.observedToolCallCount; }
  getObservedToolCallNames(): string[] { return this.observedToolCallNames; }
  getActivitySnapshot(): Record<string, unknown> { return {}; }
  hasRunningBackgroundShellWork(): boolean { return false; }
  hasRunningSubagents(): boolean { return false; }
  hasRunningBackgroundWork(): boolean { return false; }
  async drainNavigationAudit(_timeoutMs?: number): Promise<unknown[]> { return []; }
  async drainBackgroundSubagents(): Promise<void> {}
  async drainBackgroundWork(): Promise<void> {}
  abortBackgroundWork(_reason: string): void {}
  cancelBackgroundShellRewatches(): void {}
  getPendingShellRewatchIds(): string[] { return []; }
  getPendingCloudAgentWatchBcIds(): string[] { return []; }
  watchCloudAgent(_bcId: string, _opts?: unknown): void {}
  watchBackgroundShell(_shellId: string, _opts?: unknown): void {}
  hasSubagent(_id: string): boolean { return false; }
  listSubagents(): unknown[] { return []; }
  listRunningSubagents(): unknown[] { return []; }
  listAsyncTasks(): unknown[] { return []; }
  async getSubagentOutline(_subagentAgentId: string): Promise<unknown[]> { return []; }
  beginAutoReviewUserMessageEpoch(): void {}
  expireAutoReviewApprovals(): void {}
  resolveAutoReviewApproval(_id: string, _decision: unknown): void {}
  enqueueAutomationCompletion(_completion: unknown): void {}
  interruptAll(reason: string, options?: { supersede?: boolean }): boolean { return this.interrupt(reason, options); }
  /** Matches `automation-run-path.ts:700406` single-object `{ subagentAgentId, runUuid, prompt, automationId, ... }` signature. */
  async runAutomationAsSubagent(args: {
    subagentAgentId: string;
    runUuid: string;
    prompt: string;
    automationId: string;
    automationName: string;
    [key: string]: unknown;
  }): Promise<SandRunOutcome> {
    return await this.run(args.prompt, { requestSource: "automation", hidden: true });
  }

  abstract run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;
  abstract steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;
  abstract interrupt(reason: string, options?: { supersede?: boolean; report?: string }): boolean;
}

export class AcpSandRunner extends BaseSandRunnerAdapter {
  override async run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;
  override steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;
  override interrupt(reason: string, options?: { supersede?: boolean; report?: string }): boolean;
}
```

---

### 5.4 Seam 1 — `RoutingWorkerSandBox` (Wrapped by Native `HostBox`) & `RemoteWorkerSandBox` (`:1337` + `:1339`)

Verified against `loopback-sand-box.ts` (`L643623–643926`), `host-box.ts` (`L644780–644985`), `forever-box/extension.ts` (`L645064`), and `520daed` `/usr/local/bin/sand-window-router.mjs` + `/usr/local/bin/box-exec-peer-auth.sh`:

```typescript
import { HostBox, LoopbackSandBox, SharedDesktopSandBox } from "../../ported/e4c9fc7-core.cjs";

export interface WorkerEndpoint {
  workerId: string;
  host: string;
  execPort: number;         // :1337 (/exec-daemon)
  windowRouterPort: number; // :1339 (sand-window-router for display >= 2)
  gatewayPort: number;      // :1340 (forever-box screen/window status)
  vncPort: number;          // :6080
  forkVncPort: number;      // :6081
  execToken: string;        // Authorization: Bearer <execToken> (default "local")
  execPeerToken?: string;   // x-exec-daemon-peer-token (enforced on BOTH :1337 & :1339 when SAND_EXEC_PEER_TOKEN is set)
  gatewayToken: string;     // Authorization: Bearer <gatewayToken> on :1340
}

export class RemoteWorkerSandBox extends LoopbackSandBox {
  private peerAuthHeaders(): Record<string, string> {
    return this.worker.execPeerToken ? { "x-exec-daemon-peer-token": this.worker.execPeerToken } : {};
  }

  /**
   * Overrides LoopbackSandBox.primaryEndpoint (L643711) so EVERY :1337 call (`ensureReady`, `uploadFile`,
   * `loadMcpServers`, `mcpResourceAccessor`, and `daemonWatchdog` pings) uses `worker.execPort` and attaches
   * `x-exec-daemon-peer-token` when `SAND_EXEC_PEER_TOKEN` is active.
   */
  override primaryEndpoint(): BoxTransportEndpoint {
    return {
      host: this.worker.host,
      port: this.worker.execPort,
      authToken: this.worker.execToken,
      headers: this.peerAuthHeaders(),
    };
  }

  /**
   * Overrides LoopbackSandBox.ensureWindow (L643782) so forked displays (`windowIndex >= 2`) dial
   * `worker.windowRouterPort` (:1339) with `x-sand-display`, `x-sand-window-owner`, AND `x-exec-daemon-peer-token`.
   */
  override async ensureWindow(ctx: SandContext, agentId: string, windowIndex: number, opts?: EnsureWindowOptions): Promise<SandBoxWindow>;

  /** Streams remote files over `:1337` `readExecutorResource` instead of Host-A `fs.promises.readFile`. */
  override async downloadFile(ctx: SandContext, agentId: string, boxPath: string, opts?: { maxBytes?: number }): Promise<Buffer>;
  override async assertFileReadAllowed(resolvedPath: string): Promise<void>;

  /** Lists `/tmp/sand-window-tokens.d/*` over `:1337` `lsExecutorResource` and caches display owner tokens. */
  override async listBoundForkWindows(): Promise<number[]>;

  /** Pushes env updates to live fork displays via `:1339` (`x-sand-display` + `x-sand-window-owner` + `peerAuthHeaders()`). */
  override async applyEnvironmentToLiveForkWindows(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
}

/**
 * Implements the complete inner `SandBox` contract consumed by `new HostBox(new RoutingWorkerSandBox(pool))`
 * (`L644780-644985`), routing every `agentId`-scoped call (`ensureReady`, `runState`, `ensureWindow`,
 * `releaseWindow`, `uploadFile`, `downloadFile`, `agentMcpHost`, `isPreparing`, `getAgentWindowIndex`)
 * to that agent's assigned `SharedDesktopSandBox<RemoteWorkerSandBox>`, while wrapping in `e4c9fc7`'s native
 * `HostBox` + `ForeverBoxService` so all 12 `forever-box` extension properties/methods work unmodified.
 */
export class RoutingWorkerSandBox implements InnerSandBoxContract {
  private readonly boxes = new Map<string, SharedDesktopSandBox>();
  forAgent(agentId: string): SharedDesktopSandBox;
  ensureReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection>;
  runState(ctx: SandContext, agentId: string): Promise<"running" | "hibernated" | "starting" | "absent">;
  ensureWindow(ctx: SandContext, agentId: string, windowIndex: number, opts?: EnsureWindowOptions): Promise<SandBoxWindow>;
  releaseWindow(ctx: SandContext, agentId: string): Promise<void>;
  uploadFile(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
  downloadFile(ctx: SandContext, agentId: string, boxPath: string, opts?: { maxBytes?: number }): Promise<Buffer>;
  agentMcpHost(ctx: SandContext, agentId: string): Promise<unknown>;
  applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown>;
  mcpResourceAccessor(ctx: SandContext): Promise<unknown>;
  listBoxes(): WorkerEndpoint[];
  maxWindows(): number;
}
```

---

### 5.5 Seam 3 — Authoritative `ServerTranscriptLedgerDb` & `TranscriptEntryPublisher` Sink

Verified against `transcript-entry-publisher.ts` (`L746548, L746944–747035`):

```typescript
export class ServerTranscriptLedgerDb {
  private readonly stagedBlobs = new Map<string, Uint8Array>();

  /** Wired to `TranscriptEntryPublisher.deps.putBlob` for entries > 1 MiB (`INLINE_BODY_MAX`). */
  async stagePublisherBlob(blobHash: string, bytes: Uint8Array): Promise<void>;

  /**
   * Wired to `TranscriptEntryPublisher.deps.commit`:
   * 1. Normalizes `sessionId` (`""` for default) and re-inlines any `entry.blobHash` from `stagedBlobs`
   *    into `server_transcript_rows.body` (`NOT NULL`), keeping `blob_hash` unset on Watch frames.
   * 2. Assigns authoritative monotonic `updated_seq = Math.max(entry.updatedSeq, this.nextUpdatedSeq(stream))`
   *    per `(agent_id, session_id, generation)` so post-stream commits NEVER regress below live streaming
   *    `upsertLiveStreamingEntry` sequence numbers and NEVER trigger `TranscriptEntryCommitRejectedError`.
   */
  commitFromPublisher(commit: PublisherCommitBatch): {
    committedCount: number;
    deletedCount: number;
    rejections: never[];
  };

  /** Fast-path live token/tool delta update (`updated_seq = this.nextUpdatedSeq(stream)`, fixed `seq` & `entryId`). */
  upsertLiveStreamingEntry(
    agentId: string,
    sessionId: string,
    generation: number,
    seq: number,
    entryId: string,
    entryKind: string,
    bodyBytes: Uint8Array,
  ): bigint;
}
```

---

## 6. Stage-by-Stage Porting & Integration Plan (Aligned with `ROADMAP.md`)

| Stage | Patched `e4c9fc7` Subsystems Activated | New `src/ogbs/*` Files Built | Count | Verification Target |
| :--- | :--- | :--- | :-: | :--- |
| **Stage 1** — Bundle Patching, Auth, ConnectRPC Edge & Roster | `e4c9fc7-core.cjs` (+ 7 worker scripts), `SandHost` (all 55 extension IDs registered), `SandAgentDb`, `TranscriptManager` (roster/groups CRUD), `TranscriptEntryPublisher`, `SettingsService` | `tools/extract-e4c9fc7.mjs`, `src/ogbs/{index,config}.ts`, `host/open-extension-registry.ts`, `proto/{connect-framing,aiserver-v1-descriptors}.ts`, `transcript-watch/{server-transcript-ledger-db,watch-transcripts-hub}.ts`, `edge/{pkce-auth-controller,grokbot-service-adapter}.ts` | **10** | `e4c9fc7-core.cjs` boots cleanly on Node 22 `node:sqlite` (`inBox=false`, zero `api2.cursor.sh` traffic); `1.17.0` client signs in (`SAND_DEV_AUTH_FLOW=0`), creates/lists `temporal` agents & rooms, holds `WatchGrokBotTranscripts`, `WatchSandBoxMigration`, and `local-exec-daemon` idle stubs open cleanly |
| **Stage 2** — `SandAgentRunner` + `OpenAIChatPromptExecutor` | `ProtoPromptBuilder` (+ image/continuation middlewares), `SandAgentRunner`, `SelfSummaryHandler`, `SandSteerInbox`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `RunnerRegistry`, `RunLifecycle` | `src/ogbs/inference/{openai-chat-prompt-executor,open-host-inference}.ts` | **2** | Full 1:1 `e4c9fc7` native agent loop over `/v1/chat/completions` SSE (`SendMessage`, `UpdateState`, `resolvePrivacyMode`, `SelfSummaryHandler` on custom models, `clientNonce` deduplication, `sendPrompt` mid-turn steering, `interruptAgentRun`, `SandAgentDb`-backed `StartFresh` & `RollBack`, crash recovery) |
| **Stage 3** — Decoupled Multi-Worker `sand` (`:1337/:1339` & VNC/Gateway) | `LoopbackSandBox`, `SharedDesktopSandBox`, `BoxRemoteExecManager`, `uploadFileViaExecDaemon`, `SandBrowserDriver`, `AttachmentsService`, `agent-store-sand-files.ts` | `src/ogbs/box/{worker-pool-registry,remote-worker-sand-box,remote-file-and-store-bridge}.ts`, `src/ogbs/edge/box-vnc-gateway-proxy.ts` | **4** | Multi-worker `RoutingWorkerSandBox` over `:1337` & `:1339` (`x-sand-display` + `x-sand-window-owner` + optional `SAND_EXEC_PEER_TOKEN`), `:1337` `downloadFile` & `SendMessage` remote attachment ingestion, `520daed` native browser driver bootstrap, `:6080/:6081` VNC + root `WS /websockify` + `:1340` 6-route proxy |
| **Stage 4** — 45-Method `AcpSandRunner` & `exit 0` Fail-Closed Hooks | `TurnExecutionRegistry` (`RoutingTurnExecutionProvider`), `RunnerRegistry.wireRunnerLifecycle`, `turn-toolset.ts` | `bin/ogbs-steer-hook.mjs`, `src/ogbs/acp/{acp-process-supervisor,acp-steer-coordinator,internal-mcp-tool-bridge,acp-sand-runner}.ts` | **5** | Claude Code, Codex CLI, Antigravity `agy`, and Cursor Agent running via 45-method `AcpSandRunner` with strict `exit 0` JSON-deny Host-A blocking, dynamic `turn-toolset` MCP bridge (`SendMessage`, `RequestUserForm`), and timer-free 4-signal `step_epoch` steering |
| **Stage 5** — Multi-Bot Rooms, Memory, Search, Routines & Packaging | `GroupChatOrchestrator`, `GroupChatGlue`, `MemoryService`, `MemorySynthesisService`, `SearchIndexService`, `AutomationStore` (`*Automation*` & `*Routine*`), `SkillStore`, `UserFormService`, `WidgetResponses`, `DraftSends`, `AutoReviewService` | Wire remaining `GrokBotServiceAdapter` routine/card/search/skill-sync/STT-TTS delegations + `Dockerfile` | *(0 new TS files; activates ported extensions)* | Multi-bot `@mention` rooms (`deliverableGroupPost` `SendMessage`-only), two-stage background memory synthesis, SQLite FTS search, `*Automation*` + `*Routine*` parity, pre-turn `:1337` `SkillStore` sync, interactive forms/widgets/approvals, and Docker image |
| **Total** | **Patched `e4c9fc7` Core (`src/ported/e4c9fc7-core.cjs` + 7 workers)** | **Custom Integration Layer (`tools/` + `bin/` + `src/ogbs/*`)** | **21 new files** | **Complete, binary-verified self-hosted reconstruction of `GrokBotService` + `sand-host`** |
