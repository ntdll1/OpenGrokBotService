# Roadmap

Implementation is divided into five incremental stages by extracting and porting the final un-neutered `sand-host` bundle (`e4c9fc7`, 754k unminified lines on `node:sqlite`) and wrapping it with four thin adapters for the `1.17+` desktop client, remote `sand-box-latest` (`520daed+`) workers, OpenAI `/chat/completions`, and ACP CLIs (see [`docs/IMPLEMENTATION_DESIGN.md`](IMPLEMENTATION_DESIGN.md)).

## Stage 1 — `e4c9fc7` Core Extraction, PKCE Sign-In, ConnectRPC Edge, and Roster
- Extract `e4c9fc7` modules into `src/ported/*`, boot `SandHost` (`SandAgentDb` on Node 22 `node:sqlite`, `TranscriptManager`, `TranscriptEntryPublisher`), and set up `1.17+` ConnectRPC framing.
- Self-hosted PKCE browser sign-in (**Mode A** default: `/auth/use-mc-auth-sot`, `/loginDeepControl`, `/auth/poll`, `/oauth/token` with 60s rotation grace window, `/auth/logout`; optional Mode B OIDC/JWKS), `/updates/*` `204` neutralization, and `DashboardService/GetMe` + `GetTeams`.
- Safe idle ConnectRPC stubs for background client streams and out-of-scope read-only UI tabs: `GrokBotService/WatchSandBoxMigration` (held open quietly), `local-exec-daemon` (`RegisterSandMachine`, `IssueGrokBotUserComputerCredential`, `WatchGrokBotUserComputerRequests`, `PollGrokBotUserComputerRequests`, `WithdrawGrokBotUserComputerPresence`, `ReportGrokBotUserComputerStop`), and empty proto3 `{}` responses for pruned read-only queries (`ListGrokBotAgentTasks`, `ListGrokBotConnections`, `ListGrokBotThirdPartyConnections`, `GetGrokBotAgentPlugins`, `ListGrokBotMcpTools`).
- SQLite storage for accounts, agents, rooms, runtime settings, and ordered transcript entries (`seq DESC` pagination, `clientNonce` echo deduplication, and `GrokBotAgentLiveState` TTL renewals).
- `WatchGrokBotTranscripts` multiplexed stream and basic roster/room CRUD.

## Stage 2 — Ported `SandAgentRunner` and `OpenAIChatPromptExecutor`
- Activate `e4c9fc7`'s native `SandAgentRunner`, `SendPipeline`, `PromptAcceptanceLedger`, `SandRunScheduler`, `RunnerRegistry`, and `SandSteerInbox` (including `SendMessage`, `UpdateState`, `resetConversation`, `rollBackConversation`, and `SandAgentDb` crash recovery).
- Implement `OpenAIChatPromptExecutor extends BasePromptExecutor` over `/v1/chat/completions` SSE, yielding `e4c9fc7` `fullStream` parts with post-batch multimodal screenshot `user` message injection and sliding-window pruning.

## Stage 3 — Decoupled Remote `sand` Integration (`:1337` & VNC)
- ConnectRPC client for remote `sand:1337` (`agent.v1.ExecService` and `ControlService`: `Shell`, file operations, and `Computer` X11 control).
- Remote Playwright browser automation (`sand-browser-driver-source.cjs` over `:1337`) and cross-host attachment transfers.
- `EnsureSandBox` and same-origin `/box-vnc/*` WebSocket reverse proxy.

## Stage 4 — ACP Backend Support
- ACP stdio client (`initialize`, `session/new`, `session/prompt`, `session/cancel`).
- Internal loopback MCP server exposing `SendToUser`, memory, cards, and remote `sand:1337` tools to ACP CLI sessions, mapping `session/update` events to `WatchGrokBotTranscripts`.

## Stage 5 — Multi-Bot Rooms, Memory Synthesis, Automations, and Packaging
- Multi-bot `GroupChatOrchestrator` (`@mention` routing and chain limits).
- Two-stage background `MemorySynthesisService`, side-panel queries (`ListGrokBotUserBotMemories`, files, skills, subagents), and server-side `Automation` scheduler.
- Interactive cards (forms, widgets, drafts, approvals), FTS search, optional STT/TTS forwarding, and standalone Docker images.
