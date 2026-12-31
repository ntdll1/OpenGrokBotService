# Architecture Overview

`OpenGrokBotService` does not invent a custom agent protocol. Instead, it reconstructs the missing server-side piece of Grok Bot's own architecture by combining evidence from two generations of official binaries:

- **Desktop Client (`1.17+`) and latest `sand` image:** Define the current northbound ConnectRPC/OIDC contract and the southbound `:1337` sandbox execution contract.
- **Pre-cloud `sand-host` (`0.18` through `e4c9fc7`):** Contains the complete, unminified reference logic for the agent loop, multi-bot room arbitration, background memory synthesis, and routine scheduling before those components were moved to the cloud.

---

## 1. How Official `sand` Evolved

### Early Local `box` Architecture (`0.18` – `0.6x`)
In early versions, almost all logic lived inside the `sand` VM/container on port `:1340` (`sand-host`).
- The desktop app sent commands (`sendPrompt`, `createGroup`, `getAgentAutomations`) directly to `sand-host:1340` and read updates over `/events` SSE.
- `sand-host:1340` ran the agent brain (`grok-bot-harness`), called `:1337` (`/exec-daemon`) over local ConnectRPC to run shell/file/GUI tools, and called `api2.cursor.sh` (`InferenceService/Stream`) only for raw LLM token streaming.

### Current Cloud Architecture (`0.7x` – `1.17+`)
In current versions, the brain was lifted out of `sand-host:1340` into a cloud `GrokBotService` backed by Temporal:
- The desktop app talks to `GrokBotService` for authentication, roster, rooms, message dispatch, multiplexed streaming (`WatchGrokBotTranscripts`), search, and automations.
- The `sand` container is now a passive, stateless worker. Its `:1340` bot RPCs are stubbed out; actual execution happens when the server calls `:1337` (`/exec-daemon`) remotely, while `:6080` serves noVNC.

---

## 2. Reconstructed System Topology

`OpenGrokBotService` restores self-hosted operation by placing the pre-cloud `grok-bot-harness` orchestration logic behind the modern `1.17+` `GrokBotService` interface, while keeping `OpenGrokBotService` and `sand` completely decoupled over the network.

```text
[Grok Bot 1.17+ Desktop App]  (unmodified, SAND_ISOLATED_DEPLOYMENT=1)
            │
            │  1. OIDC Login (/.well-known/*, /login, /oauth2/token)
            │  2. ConnectRPC (GrokBotService, DashboardService, AgentStoreService, AiService)
            │  3. Same-origin reverse proxy (/box-vnc/* -> sand:6080)
            ▼
  [OpenGrokBotService]        (stateful control plane, deployable on Host A)
     ├─ Protocol & Auth Edge
     ├─ Reconstructed `sand` Brain (1:1 Runner, Room Orchestrator, Memory Synthesis, Cron)
     ├─ Durable Storage (SQLite/Postgres + Attachment/Store Blobs)
     └─ Inference Adapter ──────► OpenAI `/chat/completions` (SSE)  OR  ACP CLI Process
            │
            │  Network ConnectRPC (agent.v1.ExecService / ControlService)
            ▼
   [Official `sand` Worker]   (unmodified container, deployable independently on Host B)
     ├─ :1337 /exec-daemon    (Shell, FS, X11 Computer Use, staged Playwright driver)
     └─ :6080 noVNC           (virtual desktop stream)
```

Because `:1337` (`ExecService`) was already a network RPC boundary even in early `sand-host` (`remoteBoxResourceAccessor`), separating `OpenGrokBotService` and `sand` onto different machines requires no changes to the `sand` container. Attachments uploaded to `OpenGrokBotService` and files produced inside `sand` are transferred on demand over `:1337`, avoiding any shared disk requirement.

---

## 3. Core Subsystems

1. **Northbound Client Edge:**
   - Serves OIDC discovery + JWKS required by `1.17+` when `SAND_ISOLATED_DEPLOYMENT=1` is set, returns `204` on `/updates/*`, and implements the `GrokBotService` ConnectRPC methods and the `WatchGrokBotTranscripts` multiplexed event stream.
   - Proxies `/box-vnc/*` (and optional `/box-gateway/*` helpers) under the same origin so the desktop client only connects to a single `BASE_URL`.
2. **Orchestration Core (Derived from `sand-host`):**
   - **Turn Runner:** Manages 1:1 conversations, tool execution, conversation reset/rollback (`generation` increments), and mid-turn user message injection (`turnSteer`).
   - **Room Orchestrator:** Schedules multi-bot turns in shared rooms using `@mention` priority, perspective-formatted transcripts, and chain limits.
   - **Memory & Automations:** Runs debounced two-stage LLM memory extraction/verification and persistent cron/webhook routines independent of sandbox uptime.
3. **Southbound Sandbox Client:**
   - Connects to one or more static or dynamically provisioned `sand` workers on `:1337` for shell, file, X11, and Playwright browser execution.

---

## 4. Model Adaptation: OpenAI `/chat/completions` vs. ACP

In `0.18` and `e4c9fc7`, `sand`'s runner talks to models through an internal `BasePromptExecutor.stream(messages, tools)` interface that yields an `AsyncIterable` of text deltas, reasoning deltas, and tool calls. Supporting both API keys and CLI subscriptions requires hooking in at two distinct levels:

### Path A: OpenAI `/chat/completions` (Hooked at `PromptExecutor`)
- Used for standard API accounts, local inference servers (OpenAI, xAI, DeepSeek, OpenRouter, vLLM, Ollama), and subscription-to-API OAuth proxies (such as `sub2api` or `CLIProxyAPI`).
- `OpenAIChatExecutor` implements `BasePromptExecutor.stream()` directly over HTTP SSE (`POST /v1/chat/completions` with `stream: true`).
- `OpenGrokBotService` retains full control over the native `sand` agent loop, system prompts, `turnSteer` mid-turn injection, and tool dispatch.
- Historical artifacts specific to proprietary protocols (such as signed/redacted reasoning blocks) are stripped on replay, and tool-returned screenshots are appended as user image parts (following the approach proven by `grok-bot-switch`).

### Path B: ACP — Agent Client Protocol (Hooked at Turn Execution + Internal MCP)
- Used for CLI-based subscription agents (Claude Code, Codex CLI, Gemini CLI, OpenCode) speaking JSON-RPC over stdio.
- Because an ACP agent runs its own internal reasoning and tool loop rather than acting as a stateless token completion endpoint, it cannot simply be wrapped as a raw single-step `PromptExecutor`.
- Instead, `OpenGrokBotService` delegates the turn via ACP (`session/new` / `session/prompt`), attaches an internal loopback **MCP server** exposing Grok Bot's tools (`SendToUser`, `UpdateState`, interactive cards, and remote `sand:1337` tools), and translates ACP `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`) directly into `WatchGrokBotTranscripts` frames.
- Although core ACP 1.0 only defines `session/cancel`, non-destructive mid-turn steering (`turnSteer`) is achieved without patching CLI binaries through a three-tier mechanism: (1) calling `_session/steering` on adapters that implement it (`codex-acp`, `claude-agent-acp`), (2) mounting isolated CLI lifecycle hooks (`PreInvocation` + `Stop` on `agy`, `PreToolUse`/`PostToolUse` + `Stop` on Claude/Codex/Gemini CLIs) to drain pending user messages before the next model call, and (3) piggybacking `<user_steer>` blocks onto internal MCP tool responses.

---

## 5. Planned Sub-Documents

Detailed wire schemas and edge cases (derived directly from inspecting client `app.asar` and `sand` bundles) will be documented separately as implementation progresses:

- `docs/spec-auth-and-isolation.md` — `SAND_ISOLATED_DEPLOYMENT=1` URL rules, OIDC/JWKS endpoints, and token lifecycle.
- `docs/spec-rpc-and-streaming.md` — Required `GrokBotService` RPC subset and `WatchGrokBotTranscripts` frame transitions.
- `docs/spec-sandbox-bridge.md` — `:1337` `ExecService` calls, cross-host attachment staging, Playwright driver execution, and VNC proxying.
- `docs/spec-inference-adapters.md` — OpenAI `/chat/completions` message/image normalization and ACP + internal MCP session bridging.
