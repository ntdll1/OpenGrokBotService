# Roadmap

Implementation is divided into five incremental stages by extracting and porting the final un-neutered `sand-host` bundle (`e4c9fc7`, 754k unminified lines on `node:sqlite`) and wrapping it with four thin adapters for the `1.17+` desktop client, remote `sand-box-latest` (`520daed+`) workers, OpenAI `/chat/completions`, and ACP CLIs (see [`docs/IMPLEMENTATION_DESIGN.md`](IMPLEMENTATION_DESIGN.md)).

## Stage 1 — `e4c9fc7` Single-Closure Patching, PKCE Sign-In, ConnectRPC Edge, and Roster
- Deterministically patch `e4c9fc7` into `src/ported/e4c9fc7-core.cjs` (+ 7 companion worker scripts and `.d.ts`), boot `SandHost` with all 55 extension IDs registered (`18` active + `37` local/no-op stubs, `inBox = false`, offline backend transport), and wire `1.17+` ConnectRPC descriptors (`proto-cold.cjs` + `proto.cjs` + `node-agent-coordinator`).
- Self-hosted PKCE browser sign-in (**Mode A** default: `/auth/use-mc-auth-sot`, `/loginDeepControl`, `/auth/poll`, `/oauth/token` with 60s rotation grace window, `/auth/logout`; optional Mode B OIDC/JWKS), `/updates/*` `204` neutralization, and `DashboardService/GetMe` + `GetTeams`.
- Safe idle ConnectRPC stubs for background client streams and out-of-scope read-only UI tabs: `GrokBotService/WatchSandBoxMigration` (held open quietly), `local-exec-daemon` (`RegisterSandMachine`, `IssueGrokBotUserComputerCredential`, `WatchGrokBotUserComputerRequests`, `PollGrokBotUserComputerRequests`, `WithdrawGrokBotUserComputerPresence`, `ReportGrokBotUserComputerStop`), and empty proto3 `{}` responses for pruned read-only queries (`ListGrokBotAgentTasks`, `ListGrokBotConnections`, `ListGrokBotThirdPartyConnections`, `GetGrokBotAgentPlugins`, `ListGrokBotMcpTools`).
- SQLite storage for accounts, agents, rooms, runtime settings, and ordered transcript entries (`seq DESC` pagination, `clientNonce` echo deduplication, and `GrokBotAgentLiveState` TTL renewals).
- `WatchGrokBotTranscripts` multiplexed stream and basic roster/room CRUD.

## Stage 2 — Ported `SandAgentRunner` and `OpenAIChatPromptExecutor`
- Activate `e4c9fc7`'s native `SandAgentRunner`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `RunnerRegistry`, `SelfSummaryHandler`, and `SandSteerInbox` (including `SendMessage`, `UpdateState`, `TranscriptManager.sendPrompt` / `interruptAgentRun`, `SandAgentDb`-backed conversation reset/rollback, and startup crash recovery).
- Implement `createOpenHostInference()` (full 8-method port) and `OpenAIChatPromptExecutor extends BasePromptExecutor` (backed by `ProtoPromptBuilder` + image/continuation middlewares) over `/v1/chat/completions` SSE.

## Stage 3 — Decoupled Multi-Worker `sand` Integration (`:1337/:1339` & VNC/Gateway)
- Multi-worker `RoutingWorkerSandBox` and `RemoteWorkerSandBox` over remote `sand:1337` (`ExecService/Exec`) and `:1339` (`sand-window-router` with `x-sand-display` + `x-sand-window-owner` + optional `SAND_EXEC_PEER_TOKEN`), overriding `downloadFile` and sandbox `SendMessage` attachment ingestion for zero-shared-disk operation.
- Remote Playwright browser automation (`520daed` `sand-browser-driver-source.cjs` materialized over `:1337`) and confined `/cursor/stores` reads.
- `EnsureSandBox` and same-origin `/box-vnc/*`, `/box-fork-vnc/*`, `/box-gateway/*`, and root `WS /websockify` reverse proxy.

## Stage 4 — ACP Backend Support
- 45-method `AcpSandRunner` (`RoutingTurnExecutionProvider`) and 1-process-per-session ACP stdio supervisor (`initialize`, `session/new`, `session/prompt`, `session/cancel`).
- Internal loopback MCP server exposing `e4c9fc7`'s `turn-toolset` tools (`SendMessage`, `UpdateState`, `RequestUserForm`, and remote `sand:1337` tools) with strict `exit 0` JSON-deny `ogbs-steer-hook.mjs` Host-A isolation and timer-free 4-signal `step_epoch` steering.

## Stage 5 — Multi-Bot Rooms, Memory Synthesis, Routines, and Packaging
- Multi-bot `GroupChatOrchestrator` (`@mention` routing, `deliverableGroupPost` `SendMessage`-only enforcement, and chain limits).
- Two-stage background `MemorySynthesisService`, side-panel queries (`ListGrokBotUserBotMemories`, files, skills, subagents), pre-turn `:1337` `SkillStore` directory sync, and server-side `Automation` / `Routine` (`*GrokBotAgentAutomation*` + `*GrokBotAgentRoutine*`) scheduler.
- Interactive cards (forms, widgets, drafts, approvals), FTS search, optional STT/TTS forwarding, and standalone Docker images.
