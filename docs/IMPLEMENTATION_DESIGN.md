# Implementation Design Blueprint

This document translates the binary-verified architecture and wire specifications into a concrete code-level blueprint: package boundaries, file and class inventory, dependency and sequence diagrams, SQLite schema, and core TypeScript interfaces and method signatures.

No application source code is required to understand this blueprint, and implementation proceeds strictly according to the stage mapping in **§5**.

---

## 1. Runtime Stack and Architectural Invariants

- **Runtime & Language:** Node.js `>= 22.0` with TypeScript `5.x` (`"type": "module"`, `"strict": true`).
- **HTTP, ConnectRPC & WebSocket Stack:** Native `node:http` (with optional `node:https` TLS) + `ws` (`WebSocketServer({ noServer: true })` for `Upgrade: websocket` proxying on `/box-vnc/*`, `/box-fork-vnc/*`, and `/websockify`) + `@bufbuild/protobuf` v2 for binary/JSON protobuf serialization inside a lightweight 5-byte Connect envelope codec.
- **Storage Engine:** `better-sqlite3` running in `WAL` mode (`synchronous = NORMAL`, `foreign_keys = ON`) with `FTS5` for transcript/file search, paired with a content-addressed filesystem `BlobStore` under `${DATA_DIR}/blobs`. Synchronous SQLite transactions guarantee gap-free, race-free allocation of `seq` and `updated_seq` counters across concurrent streams.
- **Codebase Footprint:** **38 source files** (`37` TypeScript files under `src/` across `9` packages + `1` zero-dependency standalone hook script `bin/ogbs-steer-hook.mjs`), defining **29 classes** and **14 core interfaces**.
- **Unidirectional Dependency Rule (Strict DAG):**
  ```text
  config / proto ──► storage ──► streaming ──► sandbox ──► tools ──► inference ──► orchestration ──► edge ──► index.ts
  ```
  Lower packages never import higher packages. Upward notifications (for example, `SendToUser` appending a `send-message` bubble or `Computer` broadcasting cursor coordinates) flow through narrow injected sink interfaces (`TurnOutputSink`, `InteractionWaiter`).

---

## 2. Complete File and Class Inventory (38 Files)

| # | File Path | Exported Classes / Interfaces / Functions | Primary Responsibility | Stage |
| :- | :--- | :--- | :--- | :-: |
| **1** | `bin/ogbs-steer-hook.mjs` | `runHookCli()`, `checkLocalCliToolAllowlist()`, `drainLoopbackSteer()` | Standalone zero-dep CLI lifecycle hook: Phase-1 local fail-closed MCP tool allowlist (`exit 2` / `deny`) + Phase-2 loopback steer drain | 4 |
| **2** | `src/index.ts` | `bootstrapService()`, `gracefulShutdown()` | Process entrypoint, dependency wiring, startup crash recovery, and `SIGTERM`/`SIGINT` teardown | 1 |
| **3** | `src/config/env.ts` | `ServiceConfig`, `WorkerNodeConfig`, `loadServiceConfig()` | Parses and validates environment variables (auth mode, OpenAI/ACP provider, sandbox URLs/tokens, `bwrap` policy) | 1 |
| **4** | `src/proto/connect-codec.ts` | `ConnectCodec`, `ConnectStreamWriter`, `ConnectError` | Unary & streaming ConnectRPC framing (`1B flags + 4B BE length`, gzip compression, `application/proto` & `json`) | 1 |
| **5** | `src/proto/grokbot-schemas.ts` | `GrokBotProtoRegistry` | `@bufbuild/protobuf` schemas for `GrokBotService`, `DashboardService`, `AgentStoreService`, `AiService`, `AnalyticsService` | 1 |
| **6** | `src/proto/exec-daemon-schemas.ts` | `ExecDaemonProtoRegistry` | `@bufbuild/protobuf` schemas for `agent.v1.ExecService` (`ExecServerMessage`, `ExecStreamElement`) & `ControlService` | 3 |
| **7** | `src/proto/transcript-types.ts` | `SandTranscriptEntry` unions, `validateTranscriptEntryBody()` | TypeScript types and validators for UTF-8 JSON `entry.body` (`message`, `send-message`, `tool-call`, `user-attachment`, `event`) | 1 |
| **8** | `src/storage/sqlite-db.ts` | `SqliteDatabase` | Opens SQLite in WAL mode, runs schema migrations, exposes `transaction<T>(fn)` | 1 |
| **9** | `src/storage/auth-store.ts` | `AuthStore` | Persists signing keys, pending `/loginDeepControl` PKCE challenges, and refresh token families with 60s rotation grace window | 1 |
| **10** | `src/storage/roster-store.ts` | `RosterStore` | CRUD for users, runtime/MCP settings, `temporal` agents, rooms, `room_members`, and `agent_client_states` | 1 |
| **11** | `src/storage/transcript-store.ts` | `TranscriptStore` | Monotonic `(seq, updated_seq)` allocation, `seq DESC` pagination (`updated_seq_locked: true`), generation reset, rollback deletes, FTS5 | 1 & 5 |
| **12** | `src/storage/blob-store.ts` | `BlobStore` | Content-addressed file storage, single/multipart upload assembly, and signed same-origin upload/download tokens | 3 |
| **13** | `src/storage/memory-automation-store.ts` | `MemoryAutomationStore` | Persists synthesized agent/user memories, skill/file metadata, and cron/webhook automation specs | 5 |
| **14** | `src/streaming/live-state-tracker.ts` | `LiveStateTracker` | Tracks `GrokBotAgentLiveState` per agent with monotonic `updatedAtMs`, `120_000ms` relative `staleAfterMs`, and 30s renewals | 1 |
| **15** | `src/streaming/transcript-watch-hub.ts` | `TranscriptWatchHub`, `WatchSubscriber` | Multiplexes all 15 `GrokBotTranscriptWatchFrame` variants, cursor catch-up, `body_omitted` (`blob_hash = undefined`), and 15s heartbeats | 1 |
| **16** | `src/sandbox/sandbox-registry.ts` | `SandboxRegistry` | Maps agents to `sand` workers, verifies worker RBAC ownership, and mints/verifies HMAC-signed `network_token`s | 3 |
| **17** | `src/sandbox/exec-daemon-client.ts` | `ExecDaemonClient` | Bidirectional ConnectRPC client for `:1337` `agent.v1.ExecService/Exec` (`Shell`, FS ops, X11 `ComputerUse`) | 3 |
| **18** | `src/sandbox/playwright-session-client.ts` | `PlaywrightSessionClient` | Materializes `SAND_BROWSER_DRIVER_SOURCE` inside `:1337` `/tmp/.sand-browser/` and drives `--stdin --session` JSON protocol | 3 |
| **19** | `src/sandbox/file-staging-service.ts` | `FileStagingService` | Sanitizes filenames (`posix.basename`), stages user attachments to `/workspace/.attachments`, confines `/cursor/stores` reads | 3 |
| **20** | `src/tools/tool-types.ts` | `AgentToolDefinition`, `ToolExecutionContext`, `TurnOutputSink`, `InteractionWaiter` | Shared tool execution contracts decoupled from both OpenAI `/chat/completions` and ACP MCP transport | 2 |
| **21** | `src/tools/interaction-tools.ts` | `InteractionToolSet` | Implements `SendToUser`, `UpdateState`, and interactive cards (`AskUserForm`, `ShowWidget`, `ProposeDraft`, `RequestSecret`, `RequestApproval`) | 2 & 5 |
| **22** | `src/tools/sandbox-tools.ts` | `SandboxToolSet` | Wraps `ExecDaemonClient` & `PlaywrightSessionClient` as agent tools and emits live Tag-7 `computer_actions` frames | 3 |
| **23** | `src/inference/prompt-executor.ts` | `PromptExecutor`, `PromptStreamRequest`, `PromptStreamEvent` | Abstract token/tool streaming contract (`BasePromptExecutor` equivalent from pre-cloud `sand-host`) | 2 |
| **24** | `src/inference/openai-chat-executor.ts` | `OpenAIChatExecutor` | `/v1/chat/completions` SSE adapter with history artifact stripping, post-batch `user` screenshot injection, and sliding-window pruning | 2 |
| **25** | `src/inference/acp-process-supervisor.ts` | `AcpProcessSupervisor`, `ManagedAcpProcess` | Spawns 1 ACP CLI process per `(agentId, sessionKey)` with sanitized `env`, isolated `HOME`/`--gemini-dir`, read-only hooks, and `bwrap` | 4 |
| **26** | `src/inference/acp-steer-coordinator.ts` | `AcpSteerCoordinator` | Manages `PENDING -> LEASED -> COMMITTED` steer leases, 4-signal `step_epoch` advancement, `text_delivered` idempotency, and turn abort | 4 |
| **27** | `src/inference/internal-mcp-server.ts` | `InternalMcpServer` | Loopback HTTP/SSE MCP server (`/internal/mcp/:token`) exposing `InteractionToolSet` + `SandboxToolSet`, plus `/internal/acp-steer/drain` | 4 |
| **28** | `src/inference/acp-turn-adapter.ts` | `AcpTurnAdapter` | Runs ACP `session/new` (`_meta.claudeCode.options`), `session/prompt`, `session/cancel`, and 1:1 vs. room `SendToUser` output rules | 4 |
| **29** | `src/orchestration/interaction-wait-registry.ts` | `InteractionWaitRegistry` | Suspends/resumes awaits on interactive cards until resolved or dismissed by client ConnectRPC calls | 2 & 5 |
| **30** | `src/orchestration/system-prompt-builder.ts` | `SystemPromptBuilder` | Constructs 1:1 and multi-bot room system prompts, memory context blocks, and tool-usage directives | 2 |
| **31** | `src/orchestration/conversation-turn-runner.ts` | `ConversationTurnRunner` | Coordinates idempotent `SendGrokBotUserMessage`, `clientNonce` echo, native tool loop vs. ACP turn, steer routing, reset/rollback, crash recovery | 2 |
| **32** | `src/orchestration/group-chat-orchestrator.ts` | `GroupChatOrchestrator` | Per-room mutex, `roundEpoch` human preemption (`isCurrentRound`), `@mention` priority, perspective history, and `SendToUser`-only filter | 5 |
| **33** | `src/orchestration/background-services.ts` | `MemorySynthesisService`, `AutomationScheduler` | Two-stage background memory extraction/verification and cron/manual routine execution with Tag-8 `agent_state_changed` broadcasts | 5 |
| **34** | `src/edge/auth-controller.ts` | `AuthController` | Mode A (`/loginDeepControl`, `/auth/poll`, `/oauth/token`, `/auth/logout`) + Mode B (`jwks.json`, `/oauth2/token`, relay), `/updates/*` `204`, JWT verifier | 1 |
| **35** | `src/edge/connect-router.ts` | `ConnectRouter` | Routes `/aiserver.v1.*` ConnectRPC calls, enforces auth middleware, and returns empty proto3 `{}` for pruned read-only UI queries | 1 |
| **36** | `src/edge/grokbot-rpc-handler.ts` | `GrokBotServiceHandler` | Implements all `GrokBotService` methods, `WatchGrokBotTranscripts`, `WatchSandBoxMigration` quiet stream, and 5 `local-exec-daemon` idle stubs | 1–5 |
| **37** | `src/edge/auxiliary-rpc-handlers.ts` | `DashboardServiceHandler`, `AgentStoreServiceHandler`, `AiServiceHandler`, `AnalyticsServiceHandler` | Implements account/machine RPCs, confined `/cursor/stores` RPCs, optional STT/TTS forwarding, and `BootstrapStatsig` | 1, 3, 5 |
| **38** | `src/edge/sandbox-edge-proxy.ts` | `SandboxEdgeProxy`, `HttpEdgeServer` | Main HTTP + WS server; proxies `/box-vnc/*` (`:6080`), `/box-fork-vnc/*` (`:6081`), `/box-gateway/*` (`:1340` 6-route allowlist), root `WS /websockify`, and `/blobs/*` | 1 & 3 |

---

## 3. Architecture and Class Relationship Diagrams

### 3.1 Package Dependency DAG

```mermaid
flowchart TD
  Index["src/index.ts (Bootstrap & Shutdown)"]
  Edge["src/edge/* (Auth, ConnectRPC, VNC/Gateway Proxy)"]
  Orch["src/orchestration/* (TurnRunner, RoomOrchestrator, Memory, Cron)"]
  Inf["src/inference/* (OpenAIChatExecutor, AcpTurnAdapter, InternalMcpServer)"]
  Tools["src/tools/* (InteractionToolSet, SandboxToolSet)"]
  Sandbox["src/sandbox/* (SandboxRegistry, ExecDaemonClient, Playwright, FileStaging)"]
  Stream["src/streaming/* (TranscriptWatchHub, LiveStateTracker)"]
  Store["src/storage/* (SqliteDatabase, Auth, Roster, Transcript, Blob, Memory)"]
  Proto["src/proto/* & src/config/* (ConnectCodec, Schemas, EnvConfig)"]
  HookBin["bin/ogbs-steer-hook.mjs (Standalone CLI Hook Script)"]

  Index --> Edge
  Index --> Orch
  Edge --> Orch
  Edge --> Sandbox
  Edge --> Stream
  Edge --> Store
  Orch --> Inf
  Orch --> Tools
  Orch --> Sandbox
  Orch --> Stream
  Orch --> Store
  Inf --> Tools
  Inf --> Stream
  Inf --> Store
  Tools --> Sandbox
  Tools --> Stream
  Tools --> Store
  Sandbox --> Store
  Sandbox --> Proto
  Stream --> Store
  Stream --> Proto
  Store --> Proto
  HookBin -. "HTTP POST /internal/acp-steer/drain" .-> Inf
```

### 3.2 Core Class Relationships

```mermaid
classDiagram
  class HttpEdgeServer {
    +start(port: number) Promise~void~
    +stop() Promise~void~
  }
  class AuthController {
    +handleHttp(req, res) Promise~boolean~
    +verifyBearerToken(header) AuthPrincipal
  }
  class ConnectRouter {
    +registerUnary(service, method, handler) void
    +registerServerStream(service, method, handler) void
    +handleConnectRequest(req, res) Promise~boolean~
  }
  class SandboxEdgeProxy {
    +handleHttpProxy(req, res) Promise~boolean~
    +handleWebSocketUpgrade(req, socket, head) Promise~void~
  }
  class GrokBotServiceHandler {
    +listAgents(req, ctx) Promise~ListAgentsRes~
    +sendUserMessage(req, ctx) Promise~SendMsgRes~
    +watchTranscripts(req, writer, ctx) Promise~void~
    +ensureSandBox(req, ctx) Promise~EnsureBoxRes~
  }
  class GroupChatOrchestrator {
    +dispatchRoomUserMessage(roomId, req) Promise~SendMsgRes~
    -runRoomRound(roomId, roundEpoch) Promise~void~
  }
  class ConversationTurnRunner {
    +recoverInterruptedTurnsOnStartup() void
    +dispatchDirectUserMessage(agentId, req) Promise~SendMsgRes~
    +executeBotTurn(params) Promise~TurnOutcome~
    +interruptRun(agentId, sessionId) Promise~void~
    +startFreshConversation(agentId, sessionId) Promise~number~
    +rollBackConversation(agentId, sessionId, seq) Promise~void~
  }
  class PromptExecutor {
    <<interface>>
    +stream(req, signal) AsyncIterable~PromptStreamEvent~
  }
  class OpenAIChatExecutor {
    +stream(req, signal) AsyncIterable~PromptStreamEvent~
  }
  class AcpTurnAdapter {
    +runTurn(params, signal) Promise~TurnOutcome~
    +cancelTurn(agentId, sessionKey) Promise~void~
  }
  class AcpProcessSupervisor {
    +acquireSession(spec) Promise~ManagedAcpProcess~
    +releaseSession(sessionKey) Promise~void~
  }
  class AcpSteerCoordinator {
    +enqueueSteer(sessionKey, item) void
    +handleHookDrain(req) HookDrainResult
    +advanceStepEpoch(sessionKey, reason) void
    +abortTurnQueue(sessionKey) void
  }
  class InternalMcpServer {
    +registerSessionTools(token, tools, ctx) void
    +handleLoopbackHttp(req, res) Promise~void~
  }
  class TranscriptWatchHub {
    +subscribe(req, writer, userId) Promise~void~
    +publishEntryUpsert(scope, row) void
    +publishDeletes(scope, deletes) void
    +publishCleared(scope) void
    +publishLiveState(userId, state) void
  }
  class LiveStateTracker {
    +markTurnRunning(scope, turnId, nonce) AgentLiveState
    +renewHeartbeats() void
    +settleTurn(scope, settlement) AgentLiveState
  }
  class TranscriptStore {
    +appendEntry(scope, kind, body) StoredEntry
    +updateEntryBody(scope, seq, body) StoredEntry
    +listEntriesDesc(query) PaginatedEntries
    +incrementGeneration(scope) number
    +rollbackFromSeq(scope, targetSeq) EntryDeleteRecord[]
  }
  class SandboxRegistry {
    +resolveWorker(agentId) WorkerEndpoint
    +verifyUserOwnsWorker(userId, workerId) boolean
    +mintNetworkToken(userId, workerId) string
    +verifyNetworkToken(token) NetworkTokenClaims
  }
  class ExecDaemonClient {
    +execShell(worker, cmd, opts, signal) Promise~ShellResult~
    +readFile(worker, path) Promise~Uint8Array~
    +writeFile(worker, path, bytes) Promise~void~
    +computerUse(worker, action) Promise~ComputerResult~
  }
  class PlaywrightSessionClient {
    +runBrowserCommand(worker, sessionKey, cmd) Promise~BrowserResult~
  }

  HttpEdgeServer *-- AuthController
  HttpEdgeServer *-- ConnectRouter
  HttpEdgeServer *-- SandboxEdgeProxy
  ConnectRouter --> GrokBotServiceHandler
  SandboxEdgeProxy --> SandboxRegistry
  GrokBotServiceHandler --> ConversationTurnRunner
  GrokBotServiceHandler --> GroupChatOrchestrator
  GrokBotServiceHandler --> TranscriptWatchHub
  GrokBotServiceHandler --> SandboxRegistry
  GroupChatOrchestrator --> ConversationTurnRunner
  ConversationTurnRunner --> PromptExecutor
  ConversationTurnRunner --> AcpTurnAdapter
  ConversationTurnRunner --> TranscriptStore
  ConversationTurnRunner --> TranscriptWatchHub
  ConversationTurnRunner --> LiveStateTracker
  OpenAIChatExecutor ..|> PromptExecutor
  AcpTurnAdapter *-- AcpProcessSupervisor
  AcpTurnAdapter *-- AcpSteerCoordinator
  AcpTurnAdapter *-- InternalMcpServer
  TranscriptWatchHub --> TranscriptStore
  TranscriptWatchHub --> LiveStateTracker
  ExecDaemonClient --> SandboxRegistry
  PlaywrightSessionClient --> ExecDaemonClient
```

### 3.3 1:1 Turn Dispatch, Streaming, and Mid-Turn Steering Sequence

```mermaid
sequenceDiagram
  participant App as Desktop Client (1.17+)
  participant Handler as GrokBotServiceHandler
  participant Runner as ConversationTurnRunner
  participant Store as TranscriptStore (SQLite)
  participant Hub as TranscriptWatchHub
  participant ACP as AcpTurnAdapter / OpenAIChatExecutor
  participant Hook as ogbs-steer-hook & AcpSteerCoordinator
  participant Box as Remote sand:1337

  App->>Handler: SendGrokBotUserMessage(agent_id, message_id, text)
  Handler->>Runner: dispatchDirectUserMessage(agent_id, req)
  Runner->>Store: appendEntry(kind="message", role="user", clientNonce=message_id)
  Store-->>Runner: StoredEntry(seq=10, updated_seq=21)
  Runner->>Hub: publishEntryUpsert(seq=10, updated_seq=21)
  Hub-->>App: WatchFrame.rows (merges optimistic bubble via clientNonce)
  Runner-->>App: { dispatched: true, mode: LIVE, delivery: ACCEPTED_TEMPORAL }

  Runner->>Hub: publishLiveState(is_running=true, stale_after_ms=120000)
  Runner->>Store: appendEntry(kind="message", role="assistant", isStreaming=true)
  ACP-->>Runner: text delta / agent_message_chunk
  Runner->>Store: updateEntryBody(seq=11, isStreaming=true) -> updated_seq=23
  Runner->>Hub: publishEntryUpsert(seq=11, updated_seq=23)
  Hub-->>App: WatchFrame.rows (in-place token stream)

  Note over App,Hook: User sends a mid-turn follow-up while model is calling tools
  App->>Handler: SendGrokBotUserMessage(agent_id, message_id_2, steer_text)
  Handler->>Runner: active run detected -> persist + echo user bubble + enqueue SteerQueue(PENDING)
  ACP->>Hook: CLI invokes PreToolUse(mcp__ogbs__Shell)
  Hook->>Hook: Phase 1 local allowlist PASS -> Phase 2 POST /internal/acp-steer/drain
  Hook-->>ACP: PENDING->LEASED(epoch=k), deny stale Shell with <user_query>
  ACP-->>Runner: Next step signal (PreInvocation / usage_update / afterAgentThought / text chunk)
  Runner->>Hook: advanceStepEpoch(k -> k+1, LEASED -> COMMITTED)
  ACP->>Box: MCP tool call -> ExecService/Exec (:1337)
  Box-->>ACP: ExecStreamElement stdout/screenshot
  Runner->>Store: updateEntryBody(seq=11, isStreaming=false)
  Runner->>Hub: finally -> publishLiveState(is_running=false, last_turn_settlement)
```

### 3.4 Multi-Bot Room Arbitration and Same-Origin VNC / Gateway Proxy Flow

```mermaid
sequenceDiagram
  participant App as Desktop Client (1.17+)
  participant Proxy as SandboxEdgeProxy
  participant Room as GroupChatOrchestrator
  participant Runner as ConversationTurnRunner
  participant BotA as Seated Bot A (ACP / OpenAI)
  participant Box as Remote sand (:1337 / :1340 / :6080 / :6081)

  App->>Room: SendGrokBotUserMessage(room_id, "@BotA check the browser")
  Room->>Room: Increment roundEpoch, persist & echo human message, prioritize @BotA
  Room->>Runner: executeBotTurn(BotA, sessionKey=room_id, speakingMode="SEND_TO_USER_ONLY")
  BotA->>Box: Playwright / Computer action via :1337 ExecService/Exec
  BotA->>Runner: SendToUser("Page loaded, login form is visible.")
  Runner-->>App: WatchFrame.rows (entry_kind="send-message", senderAgentId=BotA)
  Note over BotA,Runner: Raw trailing agent_message_chunk / NO_REPLY discarded from room transcript

  App->>Proxy: EnsureSandBox(agent_id=BotA)
  Proxy-->>App: { networkToken, vncUrl: ".../box-vnc/w1/vnc.html?path=box-vnc/w1/websockify&network_token=...", forkVncBaseUrl, gatewayUrl }
  App->>Proxy: GET /box-gateway/w1/api/getForeverBoxStatus (Bearer user_jwt)
  Proxy->>Box: Allowlisted route -> strip Origin, rewrite Host & Authorization: Bearer SANDBOX_GATEWAY_TOKEN (:1340)
  App->>Proxy: GET /box-vnc/w1/app/ui.js (no query param; Kit() sends cached x-anyrun-network-token)
  Proxy->>Box: Verify userId owns path worker "w1" -> proxy static asset (:6080)
  App->>Proxy: WS Upgrade /websockify?token=2&network_token=<w1_token> (forked window)
  Proxy->>Box: Resolve worker "w1" from query network_token -> proxy WebSocket (:6081)
```

---

## 4. SQLite Schema and Core TypeScript Interfaces

### 4.1 SQLite Schema Summary (`src/storage/sqlite-db.ts`)

```sql
-- Accounts & PKCE / Refresh Token Families (60s rotation grace window)
CREATE TABLE users (
  user_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  auth_id        TEXT NOT NULL UNIQUE,   -- e.g. "github|user_01LOCALOWNER..."
  email          TEXT NOT NULL,
  terms_seen     INTEGER NOT NULL DEFAULT 0,
  main_agent_id  TEXT,
  runtime_json   TEXT NOT NULL DEFAULT '{}',
  mcp_json       TEXT NOT NULL DEFAULT '{}',
  created_at_ms  INTEGER NOT NULL
);

CREATE TABLE refresh_tokens (
  token_hash            TEXT PRIMARY KEY,
  family_id             TEXT NOT NULL,
  user_id               INTEGER NOT NULL REFERENCES users(user_id),
  expires_at_ms         INTEGER NOT NULL,
  superseded_at_ms      INTEGER,         -- Non-null once rotated; valid for 60_000ms grace replay
  replacement_pair_json TEXT,            -- Cached new { accessToken, refreshToken } during grace window
  revoked               INTEGER NOT NULL DEFAULT 0
);

-- Agents, Multi-Bot Rooms, and Per-User Client Sidebar State
CREATE TABLE agents (
  agent_id       TEXT PRIMARY KEY,
  owner_user_id  INTEGER NOT NULL REFERENCES users(user_id),
  kind           TEXT NOT NULL CHECK (kind IN ('AGENT', 'ROOM')),
  harness        TEXT NOT NULL DEFAULT 'temporal',
  name           TEXT NOT NULL,
  persona        TEXT NOT NULL DEFAULT '',
  model_profile  TEXT,
  worker_id      TEXT,
  topic          TEXT,
  created_at_ms  INTEGER NOT NULL,
  updated_at_ms  INTEGER NOT NULL
);

CREATE TABLE room_members (
  room_id        TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  member_agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  seat_order     INTEGER NOT NULL,
  PRIMARY KEY (room_id, member_agent_id)
);

CREATE TABLE agent_client_states (
  user_id             INTEGER NOT NULL,
  agent_id            TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  last_read_seq       INTEGER NOT NULL DEFAULT 0,
  hidden_from_sidebar INTEGER NOT NULL DEFAULT 0,
  notifications_muted INTEGER NOT NULL DEFAULT 0,
  updated_at_ms       INTEGER NOT NULL,
  PRIMARY KEY (user_id, agent_id)
);

-- Transcript Generations, Monotonic Sequences, Entries, Rollback Deletes, and FTS5
CREATE TABLE transcript_scopes (
  agent_id         TEXT NOT NULL,
  session_id       TEXT NOT NULL DEFAULT '',
  generation       INTEGER NOT NULL DEFAULT 1,
  last_seq         INTEGER NOT NULL DEFAULT 0,
  last_updated_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, session_id)
);

CREATE TABLE transcript_entries (
  agent_id       TEXT NOT NULL,
  session_id     TEXT NOT NULL DEFAULT '',
  generation     INTEGER NOT NULL,
  seq            INTEGER NOT NULL,
  updated_seq    INTEGER NOT NULL,
  entry_id       TEXT NOT NULL,
  entry_kind     TEXT NOT NULL,          -- 'message' | 'send-message' | 'tool-call' | 'user-attachment' | 'event'
  client_nonce   TEXT,                   -- Indexed for SendGrokBotUserMessage idempotency
  is_streaming   INTEGER NOT NULL DEFAULT 0,
  body_json      TEXT NOT NULL,          -- Raw UTF-8 SandTranscriptEntry JSON
  created_at_ms  INTEGER NOT NULL,
  PRIMARY KEY (agent_id, session_id, generation, seq),
  UNIQUE (agent_id, session_id, generation, entry_id)
);
CREATE UNIQUE INDEX idx_transcript_nonce
  ON transcript_entries(agent_id, client_nonce) WHERE client_nonce IS NOT NULL;
CREATE INDEX idx_transcript_updated
  ON transcript_entries(agent_id, session_id, generation, updated_seq);

CREATE TABLE transcript_deletes (
  agent_id       TEXT NOT NULL,
  session_id     TEXT NOT NULL DEFAULT '',
  generation     INTEGER NOT NULL,
  seq            INTEGER NOT NULL,
  updated_seq    INTEGER NOT NULL,
  entry_id       TEXT NOT NULL,
  PRIMARY KEY (agent_id, session_id, generation, seq)
);

CREATE VIRTUAL TABLE transcript_fts USING fts5(
  agent_id UNINDEXED,
  session_id UNINDEXED,
  entry_id UNINDEXED,
  source_kind UNINDEXED,                 -- 'MESSAGES' | 'FILES'
  searchable_text
);

-- Blobs, Synthesized Memories, and Scheduled Automations
CREATE TABLE blobs (
  blob_id        TEXT PRIMARY KEY,
  owner_user_id  INTEGER NOT NULL,
  sha256_hex     TEXT NOT NULL,
  filename       TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  byte_length    INTEGER NOT NULL,
  disk_path      TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL
);

CREATE TABLE memories (
  memory_id      TEXT PRIMARY KEY,
  user_id        INTEGER NOT NULL,
  agent_id       TEXT,                   -- NULL for user-wide memory facts
  fact_text      TEXT NOT NULL,
  confidence     REAL NOT NULL,
  updated_at_ms  INTEGER NOT NULL
);

CREATE TABLE automations (
  automation_id  TEXT PRIMARY KEY,
  agent_id       TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  cron_expr      TEXT NOT NULL,
  timezone       TEXT NOT NULL DEFAULT 'UTC',
  prompt_text    TEXT NOT NULL,
  enabled        INTEGER NOT NULL DEFAULT 1,
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER
);
```

---

### 4.2 Storage and Streaming Contracts (`src/storage/*`, `src/streaming/*`)

```typescript
export interface TranscriptScopeKey {
  agentId: string;
  sessionId: string; // "" for primary thread
}

export interface StoredTranscriptEntry {
  agentId: string;
  sessionId: string;
  generation: number;
  seq: bigint;
  updatedSeq: bigint;
  entryId: string;
  entryKind: "message" | "send-message" | "tool-call" | "user-attachment" | "event";
  clientNonce?: string;
  isStreaming: boolean;
  bodyBytes: Uint8Array;
}

export interface EntryDeleteRecord {
  seq: bigint;
  updatedSeq: bigint;
  entryId: string;
}

export class TranscriptStore {
  getCurrentGeneration(scope: TranscriptScopeKey): { generation: number; lastUpdatedSeq: bigint };
  findByClientNonce(agentId: string, clientNonce: string): StoredTranscriptEntry | undefined;
  appendEntry(scope: TranscriptScopeKey, kind: StoredTranscriptEntry["entryKind"], body: Record<string, unknown>, opts?: { clientNonce?: string; isStreaming?: boolean }): StoredTranscriptEntry;
  updateEntryBody(scope: TranscriptScopeKey, seq: bigint, body: Record<string, unknown>, opts?: { isStreaming?: boolean }): StoredTranscriptEntry;
  /** Enforces `seq < beforeSeq ORDER BY seq DESC LIMIT limit` and sets `updatedSeqLocked = true`. */
  listEntriesDesc(params: { scope: TranscriptScopeKey; generation?: number; beforeSeq?: bigint; limit: number }): {
    generation: number;
    entries: StoredTranscriptEntry[];
    updatedSeqLocked: true;
  };
  listCatchUpAfterUpdatedSeq(scope: TranscriptScopeKey, generation: number, afterUpdatedSeq: bigint): {
    entries: StoredTranscriptEntry[];
    deletes: EntryDeleteRecord[];
  };
  incrementGeneration(scope: TranscriptScopeKey): { newGeneration: number };
  /** Deletes rows `seq >= fromSeq` and allocates a strictly increasing `updated_seq` per deleted row. */
  rollbackFromSeq(scope: TranscriptScopeKey, fromSeq: bigint): { generation: number; deletes: EntryDeleteRecord[] };
  closeDanglingStreamingEntriesOnStartup(): number;
}

export class LiveStateTracker {
  markTurnStarted(userId: number, scope: TranscriptScopeKey, turnId: string, clientNonce?: string): GrokBotAgentLiveState;
  updateActivity(userId: number, scope: TranscriptScopeKey, activityLabel: string): GrokBotAgentLiveState;
  /** Guarantees `updatedAtMs = Math.max(prev + 1, Date.now())` and emits `is_running: false`. */
  settleTurn(userId: number, scope: TranscriptScopeKey, settlement: TurnSettlementInfo): GrokBotAgentLiveState;
  getSnapshotForUser(userId: number): { live: GrokBotAgentLiveState[]; client: GrokBotAgentClientState[] };
}

export class TranscriptWatchHub {
  subscribe(req: WatchGrokBotTranscriptsRequest, writer: ConnectStreamWriter, userId: number, signal: AbortSignal): Promise<void>;
  /** Sets `body_omitted = true` and leaves `blob_hash = undefined` whenever `bodyBytes.byteLength > sub.inlineBodyMaxBytes`. */
  publishRows(userId: number, scope: TranscriptScopeKey, generation: number, entries: StoredTranscriptEntry[], deletes?: EntryDeleteRecord[]): void;
  publishCleared(userId: number, scope: TranscriptScopeKey, newGeneration: number): void;
  publishLiveState(userId: number, liveStates: GrokBotAgentLiveState[], snapshot?: boolean): void;
  publishComputerActions(userId: number, actions: ComputerPointerAction[]): void;
  publishAgentStateChanged(userId: number, agentId: string, families: Array<"automations" | "skills" | "memoryFacts" | "libraryFiles" | "subagents">): void;
  publishRosterChanged(userId: number, change: RosterChangePayload): void;
  publishTurnFailed(userId: number, scope: TranscriptScopeKey, errorBanner: string): void;
}
```

---

### 4.3 Sandbox, Edge Proxy, and Unified Tool Contracts (`src/sandbox/*`, `src/tools/*`, `src/edge/sandbox-edge-proxy.ts`)

```typescript
export interface WorkerEndpoint {
  workerId: string;
  execUrl: string;        // e.g. "http://10.0.0.20:1337"
  execToken: string;      // Bearer token for :1337
  gatewayUrl: string;     // e.g. "http://10.0.0.20:1340"
  gatewayToken: string;   // Bearer token injected on /box-gateway/*
  vncUrl: string;         // e.g. "http://10.0.0.20:6080"
  forkVncUrl: string;     // e.g. "http://10.0.0.20:6081"
}

export interface NetworkTokenClaims {
  userId: number;
  workerId: string;
  expMs: number;
}

export class SandboxRegistry {
  resolveWorkerForAgent(agentId: string): WorkerEndpoint;
  verifyUserOwnsWorker(userId: number, workerId: string): boolean;
  mintNetworkToken(userId: number, workerId: string, ttlMs?: number): string;
  verifyNetworkToken(token: string): NetworkTokenClaims | null;
  buildEnsureSandBoxUrls(userId: number, workerId: string): {
    networkToken: string;
    vncUrl: string;         // "${PUBLIC_BASE_URL}/box-vnc/${id}/vnc.html?path=box-vnc/${id}/websockify&network_token=${tok}"
    forkVncBaseUrl: string; // "${PUBLIC_BASE_URL}/box-fork-vnc/${id}"
    gatewayUrl: string;     // "${PUBLIC_BASE_URL}/box-gateway/${id}"
  };
}

export class ExecDaemonClient {
  execShell(worker: WorkerEndpoint, req: { command: string; cwd?: string; timeoutMs?: number; background?: boolean }, signal?: AbortSignal): Promise<ShellExecOutput>;
  awaitShell(worker: WorkerEndpoint, jobId: string, timeoutMs?: number, signal?: AbortSignal): Promise<ShellExecOutput>;
  readFile(worker: WorkerEndpoint, absPath: string, range?: { offset?: number; limit?: number }): Promise<{ content: Uint8Array; totalBytes: number }>;
  writeFile(worker: WorkerEndpoint, absPath: string, content: Uint8Array): Promise<void>;
  deleteFile(worker: WorkerEndpoint, absPath: string): Promise<void>;
  listDir(worker: WorkerEndpoint, absPath: string): Promise<DirEntryInfo[]>;
  grep(worker: WorkerEndpoint, req: GrepQuery): Promise<GrepMatch[]>;
  computerUse(worker: WorkerEndpoint, action: X11ComputerAction): Promise<{ screenshotPng?: Uint8Array; cursor?: { x: number; y: number } }>;
}

export class FileStagingService {
  /** Validates `entryId` (`^[A-Za-z0-9_-]{1,64}$`) and `path.posix.basename(filename)` before writing over `:1337`. */
  stageUserAttachmentsToSandbox(worker: WorkerEndpoint, entryId: string, attachments: AttachmentRef[]): Promise<StagedSandboxFile[]>;
  captureSandboxArtifactToBlobStore(userId: number, worker: WorkerEndpoint, sandboxPath: string): Promise<BlobMetadata>;
  /** Confines realpath strictly under `/cursor/stores` (rejecting `..` and symlink escapes). */
  readConfinedStoreFile(worker: WorkerEndpoint, storeRelPath: string): Promise<Uint8Array>;
  listConfinedStoreDir(worker: WorkerEndpoint, storeRelPath: string): Promise<DirEntryInfo[]>;
}

export interface TurnOutputSink {
  readonly speakingMode: "DIRECT_1ON1" | "ROOM_SEND_TO_USER_ONLY";
  emitSendToUserMessage(payload: SendMessagePayload): Promise<{ entryId: string }>;
  emitToolCallLifecycle(toolCallId: string, toolName: string, state: "running" | "completed" | "failed", summary?: Record<string, unknown>): void;
  emitComputerPointer(action: ComputerPointerAction): void;
}

export interface AgentToolDefinition<TArgs = Record<string, unknown>> {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
  mutating: boolean;
  execute(args: TArgs, ctx: ToolExecutionContext): Promise<ToolExecutionResult>;
}
```

---

### 4.4 Dual Inference and Hook-Steering Contracts (`src/inference/*`, `bin/ogbs-steer-hook.mjs`)

```typescript
export type PromptStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call"; toolCallId: string; name: string; argumentsJson: string }
  | { type: "usage"; inputTokens: number; outputTokens: number }
  | { type: "finish"; stopReason: "stop" | "tool_calls" | "length" | "cancelled" };

export interface PromptExecutor {
  stream(req: PromptStreamRequest, signal: AbortSignal): AsyncIterable<PromptStreamEvent>;
}

export class OpenAIChatExecutor implements PromptExecutor {
  /**
   * Strips proprietary historical signatures, emits all `role: "tool"` messages for a parallel
   * `tool_calls` batch first, then appends synthetic `role: "user"` screenshot image parts
   * (pruned to the most recent `maxVisualSteps` turns).
   */
  buildWireMessages(history: CanonicalTurnMessage[], systemPrompt: string): OpenAIChatMessage[];
  stream(req: PromptStreamRequest, signal: AbortSignal): AsyncIterable<PromptStreamEvent>;
}

export type AcpCliKind = "claude" | "codex" | "agy" | "cursor";

export interface SteerItem {
  steerId: string;
  userText: string;
  status: "PENDING" | "LEASED" | "COMMITTED";
  leasedEpoch: number | null;
  textDelivered: boolean;
}

export class AcpSteerCoordinator {
  enqueueSteer(ogbsSessionId: string, steerId: string, userText: string): void;
  /**
   * Advances `currentStepEpoch` and transitions `LEASED (textDelivered === true) -> COMMITTED`
   * on: `PreInvocation` (agy), ACP `usage_update` (claude/codex), `afterAgentThought` /
   * `afterAgentResponse` (cursor), or first post-tool `agent_message_chunk` / `agent_thought_chunk`.
   */
  advanceStepEpoch(ogbsSessionId: string, signalSource: "pre_invocation" | "usage_update" | "cursor_after_hook" | "post_tool_chunk"): void;
  handleHookDrain(req: {
    ogbsSessionId: string;
    hmacToken: string;
    cli: AcpCliKind;
    event: string;
    toolName?: string;
    invocationNum?: number;
  }): Record<string, unknown>;
  abortTurnQueue(ogbsSessionId: string): void;
}

export class AcpProcessSupervisor {
  /**
   * Creates per-`(agentId, sessionKey)` isolated `HOME`, `<session_cwd>`, `--gemini-dir` +
   * `--app-data-dir` / `CODEX_HOME`, writes read-only hook config invoking `ogbs-steer-hook`,
   * strips all service env secrets, and wraps in `bwrap --unshare-all --share-net` when required.
   */
  ensureSessionProcess(params: {
    agentId: string;
    sessionKey: string;
    cli: AcpCliKind;
    mcpServerUrl: string;
  }): Promise<ManagedAcpProcess>;
  terminateSessionProcess(sessionKey: string): Promise<void>;
}
```

---

### 4.5 Orchestration and Northbound Edge Contracts (`src/orchestration/*`, `src/edge/*`)

```typescript
export class ConversationTurnRunner {
  /** Scans SQLite at boot: marks dangling `is_streaming = 1` rows false and synthesizes aborted tool results. */
  recoverInterruptedTurnsOnStartup(): void;
  /**
   * Idempotent on `(agentId, req.messageId)`:
   * - Returns `DELIVERY_DUPLICATE` if `client_nonce` already exists;
   * - Persists & echoes user entry (`clientNonce: req.messageId`);
   * - Starts a new turn if idle, or pushes into native/ACP `SteerQueue` if an active turn is running.
   */
  dispatchDirectUserMessage(userId: number, agentId: string, req: SendGrokBotUserMessageRequest): Promise<SendGrokBotUserMessageResponse>;
  executeBotTurn(params: {
    userId: number;
    agentId: string;
    transcriptScope: TranscriptScopeKey;
    acpSessionKey: string;
    speakingMode: "DIRECT_1ON1" | "ROOM_SEND_TO_USER_ONLY";
    promptOverride?: CanonicalTurnMessage[];
    roundPreemptedCheck?: () => boolean;
  }): Promise<{ spokeViaSendToUser: boolean }>;
  interruptRun(userId: number, scope: TranscriptScopeKey): Promise<void>;
  startFreshConversation(userId: number, scope: TranscriptScopeKey): Promise<{ newGeneration: number }>;
  rollBackConversation(userId: number, scope: TranscriptScopeKey, fromSeq: bigint): Promise<void>;
}

export class GroupChatOrchestrator {
  /**
   * Acquires per-room scheduling state, increments `roundEpoch` (preempting any in-flight prior
   * bot queue via `isCurrentRound()`), echoes the human message, orders candidate bots (`@mention`
   * first, then seated members), caps chained bot replies at `GROUP_MAX_MEMBER_TURNS`, and enforces
   * `ROOM_SEND_TO_USER_ONLY` so raw `agent_message_chunk` / `NO_REPLY` never leaks into the room.
   */
  dispatchRoomUserMessage(userId: number, roomId: string, req: SendGrokBotUserMessageRequest): Promise<SendGrokBotUserMessageResponse>;
  formatPerspectiveTranscript(roomId: string, targetBotId: string, entries: StoredTranscriptEntry[]): CanonicalTurnMessage[];
}

export class AuthController {
  handleAuthRoute(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  verifyBearerJwt(authHeader: string | undefined, opts?: { allowExpiredForXaiRelay?: boolean }): AuthPrincipal;
}

export class SandboxEdgeProxy {
  /**
   * Handles:
   * - `/box-vnc/<worker_id>/*` -> `<worker>:6080` (query `?network_token=` worker check OR authenticated `userId` RBAC ownership of `<worker_id>`);
   * - `/box-fork-vnc/<worker_id>/*` -> `<worker>:6081` (same RBAC immunity against `Kit()` host-cached headers);
   * - `/box-gateway/<worker_id>/*` -> `<worker>:1340` (strict 6-route allowlist: `/health`, `/events`, `/events/echo`, and `/api/(getForeverBoxStatus|ensureForeverBox|handBackForeverBox|setScreenSeat|getHostSettings|setHostSettings)`; strips `Origin`, `x-sand-gateway-credential`, `x-sand-gateway-token`; rewrites `Host` and `Authorization: Bearer ${SANDBOX_GATEWAY_TOKEN}`);
   * - `/blobs/*` -> same-origin signed attachment/store upload & download handlers.
   */
  handleProxyHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Routes `/box-vnc/<worker_id>/websockify` and pathless root `/websockify` (via `?network_token=` + `?token=<windowIndex>`). */
  handleWebSocketUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
}
```

---

## 5. Stage-by-Stage File Build Plan (Mapped to `ROADMAP.md`)

| Stage | Files Introduced / Completed | File Count | Milestone Verification Target |
| :--- | :--- | :-: | :--- |
| **Stage 1** — Protocol Skeleton, PKCE Sign-In & Roster | `src/index.ts`, `src/config/env.ts`, `src/proto/{connect-codec,grokbot-schemas,transcript-types}.ts`, `src/storage/{sqlite-db,auth-store,roster-store,transcript-store}.ts`, `src/streaming/{live-state-tracker,transcript-watch-hub}.ts`, `src/edge/{auth-controller,connect-router,grokbot-rpc-handler,auxiliary-rpc-handlers}.ts` | **15** | Unmodified `1.17.0` client signs in via `/loginDeepControl` (`SAND_DEV_AUTH_FLOW=0`), hydrates roster/rooms, opens `WatchGrokBotTranscripts` & `WatchSandBoxMigration`, parks `local-exec-daemon` quietly with zero background errors |
| **Stage 2** — Native Turn Runner & OpenAI Adapter | `src/tools/{tool-types,interaction-tools}.ts`, `src/inference/{prompt-executor,openai-chat-executor}.ts`, `src/orchestration/{interaction-wait-registry,system-prompt-builder,conversation-turn-runner}.ts` | **7** | End-to-end 1:1 streaming chat over `/v1/chat/completions`, `clientNonce` deduplication, `turnSteer`, `Interrupt`, `StartFresh`, `RollBack`, and restart crash recovery |
| **Stage 3** — Decoupled Remote `sand` (`:1337` & VNC) | `src/proto/exec-daemon-schemas.ts`, `src/storage/blob-store.ts`, `src/sandbox/{sandbox-registry,exec-daemon-client,playwright-session-client,file-staging-service}.ts`, `src/tools/sandbox-tools.ts`, `src/edge/sandbox-edge-proxy.ts` | **8** | Cross-host `:1337` `Shell`/FS/X11/Playwright tools, zero-shared-disk attachment & `/cursor/stores` sync, primary `:6080` + forked `:6081` VNC + `:1340` `forever-box` window preview |
| **Stage 4** — ACP Adapter & Hook-Based Steering | `bin/ogbs-steer-hook.mjs`, `src/inference/{acp-process-supervisor,acp-steer-coordinator,internal-mcp-server,acp-turn-adapter}.ts` | **5** | Claude Code, Codex CLI, Antigravity `agy`, and Cursor Agent turns with fail-closed Host-A tool blocking, loopback MCP sandbox tools, and timer-free `step_epoch` mid-turn steering |
| **Stage 5** — Multi-Bot Rooms, Memory, Cron & Cards | `src/storage/memory-automation-store.ts`, `src/orchestration/{group-chat-orchestrator,background-services}.ts` (+ FTS5, interactive card resolvers, STT/TTS, Dockerfile) | **3** *(+ extensions)* | Multi-bot `@mention` rooms (`SendToUser`-only), two-stage background memory synthesis, cron routines, interactive forms/widgets/approvals, FTS5 search, and Docker deployment |
| **Total** | **All packages (`bin/` + `src/`)** | **38** | **Complete self-hosted `OpenGrokBotService`** |
