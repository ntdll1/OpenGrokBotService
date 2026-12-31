# Roadmap

Implementation is divided into five incremental stages. Whenever protocol behavior is ambiguous, ground truth is taken from the `1.17+` desktop `app.asar` (`proto.cjs`, `main-app.cjs`, `node-agent-coordinator`) and the pre-cloud `sand-host` bundle (`e4c9fc7` / `0.18`).

## Stage 1 — Protocol Skeleton, PKCE Sign-In, and Roster
- TypeScript project setup and ConnectRPC framing using `1.17+` protobuf definitions.
- Self-hosted PKCE browser sign-in (**Mode A** default: `/auth/use-mc-auth-sot`, `/loginDeepControl`, `/auth/poll`, `/oauth/token` with 60s rotation grace window, `/auth/logout`; optional Mode B OIDC/JWKS), `/updates/*` `204` neutralization, and `DashboardService/GetMe` + `GetTeams`.
- Safe idle ConnectRPC stubs for background client streams and out-of-scope read-only UI tabs: `GrokBotService/WatchSandBoxMigration` (held open quietly), `local-exec-daemon` (`RegisterSandMachine`, `IssueGrokBotUserComputerCredential`, `WatchGrokBotUserComputerRequests`, `PollGrokBotUserComputerRequests`, `WithdrawGrokBotUserComputerPresence`, `ReportGrokBotUserComputerStop`), and empty proto3 `{}` responses for pruned read-only queries (`ListGrokBotAgentTasks`, `ListGrokBotConnections`, `ListGrokBotThirdPartyConnections`, `GetGrokBotAgentPlugins`, `ListGrokBotMcpTools`).
- SQLite storage for accounts, agents, rooms, runtime settings, and ordered transcript entries (`seq DESC` pagination, `clientNonce` echo deduplication, and `GrokBotAgentLiveState` TTL renewals).
- `WatchGrokBotTranscripts` multiplexed stream and basic roster/room CRUD.

## Stage 2 — Native Runner and OpenAI `/chat/completions` Adapter
- Reconstruct the 1:1 `sand` turn runner (`BasePromptExecutor` contract) with `SendToUser`, `UpdateState`, conversation reset/rollback, `turnSteer` queue, and startup crash recovery (closing interrupted streaming entries and orphaned tool calls).
- Implement `OpenAIChatExecutor` over `/v1/chat/completions` SSE, including tool-call streaming and post-batch multimodal screenshot `user` message injection with sliding-window pruning.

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
