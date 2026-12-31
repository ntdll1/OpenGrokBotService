# ACP Integration and Optional Hook-Based Steering Specification

This document specifies how `OpenGrokBotService` drives subscription-based CLI coding agents over **ACP (Agent Client Protocol)** and how optional mid-turn steering (`turnSteer`) is implemented across all supported CLIs using **one unified mechanism: public CLI lifecycle hooks**.

---

## 1. Supported ACP CLI Targets

`OpenGrokBotService` supports four ACP CLI backends:

| Target | ACP Launch Command | Auth Source | Hook Config Location |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-agent-acp` | Claude Pro / Max / Team session | `<session_cwd>/.claude/settings.json` |
| **Codex CLI** | `codex-acp` | ChatGPT Plus / Pro (`~/.codex/auth.json`) | `<session_codex_home>/hooks.json` |
| **Antigravity CLI** | `agy acp --gemini-dir <session_gemini_dir> --app-data-dir <session_app_data_dir>` | Google / Antigravity login | `<session_gemini_dir>/config/hooks.json` |
| **Cursor Agent (Grok Build CLI)** | `cursor-agent acp` | Cursor / Grok Build login | `<session_cwd>/.cursor/hooks.json` |

---

## 2. Base ACP Turn Execution

For every turn routed to an ACP backend:

1. **One-Process-Per-Session Lifecycle:** `OpenGrokBotService` provisions a dedicated session directory (`<session_cwd>` plus CLI config dirs) and spawns a dedicated ACP stdio process per `(agent_id, conversation_id)` conversation (never sharing one `hooks.json` or running concurrent `session/prompt` calls against a single ACP `sessionId`). It sends `initialize` (`protocolVersion: 1`) and opens or resumes the session via `session/new` / `session/load`. For `claude-agent-acp` (which ignores CLI `--tools` flags), `session/new` passes `_meta.claudeCode.options: { tools: [], strictMcpConfig: true, settingSources: ["project"] }`.
2. **Internal MCP Tool Bridge:** `session/new` registers `OpenGrokBotService`'s internal loopback HTTP/SSE MCP server, exposing `e4c9fc7`'s actual `turn-toolset.ts` tools:
   - Grok Bot interaction and state tools (`SendMessage` [named `SendToUser` in early `0.18`], `UpdateState`, `RequestUserForm`, and interactive cards);
   - Remote `sand:1337` / `:1339` sandbox tools (`Shell`, `AwaitShell`, `Read`, `Write`, `StrReplace`, `Glob`, `Grep`, `Computer`, and `SandBrowserDriver` browser tools).
3. **Stream Translation:** Incoming ACP `session/update` notifications (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`) are translated into `WatchGrokBotTranscripts` frames in real time. Hard user interrupts (`InterruptGrokBotAgentRun`) map directly to ACP `session/cancel`.

---

## 3. Optional Mid-Turn Steering via Public Lifecycle Hooks

### 3.1 Why a Single Hook-Based Mechanism

- **Core ACP 1.0 has no steer RPC:** Standard ACP only defines `session/cancel`, which aborts the active turn.
- **No non-standard RPC or binary patching:** Relying on adapter-specific RPC extensions (such as `_session/steering`) works only on a subset of adapters, while patching stripped binaries (such as `agy` or `cursor-agent`) breaks on updates.
- **No MCP tool-result piggybacking:** Injecting user instructions inside `role: "tool"` outputs triggers indirect prompt-injection defenses in modern models and pollutes structured tool outputs.

All four target CLIs expose a public, synchronous command-hook system (`stdin` JSON -> `stdout` JSON) at step boundaries inside an active turn. `OpenGrokBotService` uses **only these public lifecycle hooks** when `ACP_STEERING_ENABLED=true` (optional; when disabled, mid-turn messages either queue for the next turn or cancel-and-reprompt).

### 3.2 Hook Interception Points in a Turn

```text
[Turn Start: session/prompt]
   │
   ▼
┌──► (A) Pre-Model Hook (`PreInvocation` on agy)
│        │
│        ├── Model finishes with no tool calls:
│        │      ▼
│        │   (D) Stop Hook (`Stop` / `stop`) ──► If steer pending: block stop & continue loop
│        │
│        └── Model emits tool call(s):
│               ▼
│            (B) Pre-Tool Hook (`PreToolUse` / `preToolUse`)
│               │  • If steer pending AND tool is mutating/slow (Shell, Write, Edit):
│               │    deny execution early so stale side effects do not run.
│               │  • Read-only fast tools proceed normally.
│               ▼
│            [Tool Executes]
│               ▼
│            (C) Post-Tool Hook (`PostToolUse` / `postToolUse` on Claude, Codex, Cursor)
│               │  • Drain pending steer queue and inject into active model context.
└───────────────┘
```

> **Note on `agy`:** `agy`'s `PostToolUse` hook only supports `overwriteResult` (which replaces the tool's output). Therefore, `agy` uses `(A) PreInvocation` (`injectSteps: [{"userMessage": "..."}]`) instead of `PostToolUse`, paired with `(B) PreToolUse` and `(D) Stop`.

### 3.3 Fail-Closed Helper Script & Step-Lease Steering State Machine

For every ACP session (regardless of whether `ACP_STEERING_ENABLED` is `true` or `false`), `OpenGrokBotService` writes a session-scoped hook config invoking `ogbs-steer-hook --cli <cli> --event <event> --ogbs-session <acp_session_id> --token <hmac>`. Baking `--ogbs-session` directly into the per-session hook command eliminates any reliance on CLI-internal `conversationId` field names.

`ogbs-steer-hook` executes in two strict phases:

1. **Phase 1 — Local Zero-Network Allowlist Check (`PreToolUse` / `preToolUse`):**
   - Before making any HTTP call, the script checks the requested tool against the exact per-CLI `ogbs` MCP allowlist (see **§5.1**).
   - Any non-`ogbs` host tool (as well as any malformed `stdin` JSON or top-level `uncaughtException`) is **denied immediately in-process** by writing the CLI-specific explicit `deny` JSON payload to `stdout` and calling **`process.exit(0)`** (`{"decision":"deny","reason":"..."}` on `agy`; `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}` on Claude/Codex; `{"permission":"deny","agent_message":"..."}` on Cursor). **Never exit with non-zero (`exit 2`)**: verified against `agy-customizations/docs/hooks.md`, `agy` treats any non-zero exit code in user/workspace `hooks.json` as a hook crash and **fails open**.
2. **Phase 2 — Step-Epoch Lease (`PENDING -> LEASED -> COMMITTED`) Drain Request:**
   - Only when `ACP_STEERING_ENABLED=true` (and Phase 1 passed on `PreToolUse`), the script posts `{ ogbsSessionId, cli, event, toolName }` to `POST http://127.0.0.1:<internal_port>/internal/acp-steer/drain` (falling back to `{}` if unreachable so allowed sandbox tools still proceed).
   - To prevent parallel tool-batch races without relying on wall-clock timers—and without tracking `toolUseId` sets (which fail when a CLI such as `cursor-agent` `inCallOrder` dispatches `preToolUse` serially within a single LLM step)—`OpenGrokBotService` tracks a monotonic **`step_epoch`** advanced strictly by **true LLM inference-step boundary signals**:
     - Incoming mid-turn user messages are immediately persisted + echoed on `WatchGrokBotTranscripts` (`clientNonce`) and queued with `{ steer_id, status: "PENDING", leased_epoch: null, text_delivered: false }`.
     - The first mutating `PreToolUse` transitions `PENDING -> LEASED` (`leased_epoch = current_step_epoch`) and sets `text_delivered = true` on Claude/Codex/Cursor (`text_delivered = false` on `agy`, where `PreInvocation` injects the user step).
     - Every subsequent mutating `PreToolUse` arriving in the **same `leased_epoch`** **also returns `deny`** with a short notice (`"Skipped due to new user message above. Output a brief text acknowledgement before calling tools."`) without duplicating `<user_query>`.
     - **True Model-Inference Boundary Signals Advancing `step_epoch`:** Once `leased_epoch` is active, `current_step_epoch` increments (and transitions all `LEASED` items with `text_delivered === true` to `COMMITTED`) only when **any** of the following step-boundary signals fires:
       1. `PreInvocation` hook (`agy`);
       2. ACP `session/update` `usage_update` notification (emitted at each new LLM inference round-trip in `claude-agent-acp` and `codex-acp` even on zero-text pure-`tool_use` responses, and never emitted mid-batch);
       3. `afterAgentThought` or `afterAgentResponse` hook (`cursor-agent`; note that Cursor's `generation_id` is turn-scoped `@anysphere/agent/turnId` and is therefore not used for step detection); or
       4. First `agent_message_chunk` or `agent_thought_chunk` on ACP `session/update` following tool activity (`PreToolUse` / `PostToolUse`).
     - To guarantee Signal #3 / #4 also fires on `cursor-agent` even when model thinking is disabled, the steering wrapper returned on `PreToolUse` / `preToolUse` denial requires a brief text acknowledgement before calling further tools (in 1:1 chats this renders naturally; in multi-bot rooms `agent_message_chunk` still arrives over ACP to advance `step_epoch` while remaining excluded from the public room transcript per **§5.2**).
     - Concurrent read-only `PostToolUse` callbacks check `text_delivered` permanently per `steer_id` (regardless of how long the read took) so `<user_query>` is injected **at most once**.
     - **Cancellation & Turn-Abort Safety (`InterruptGrokBotAgentRun` / `session/cancel`):** If the active turn is cancelled or crashes while items are `PENDING` or `LEASED`, `SteerQueue` is cleared for the aborted turn without re-injecting into a dead session; because the user's message was already persisted and echoed onto `WatchGrokBotTranscripts` on receipt, it remains intact in durable conversation history for subsequent turns.

Queued steer text is formatted with the standard `sand` steering prompt wrapper (appending the brief text-before-tools requirement whenever delivered via `PreToolUse` / `preToolUse` denial):

```text
The user sent a message while you were working:
<user_query>
{text}
</user_query>
If the user is asking for a response, address the user first. Before calling any further tools, emit a brief text acknowledgement addressing the user's new message. After replying, complete any unfinished tasks from previous turns, unless the user's message cancels or replaces them.
```

---

## 4. Per-CLI Hook Contracts

### 4.1 Claude Code (`claude-agent-acp`)
Config file: `<session_cwd>/.claude/settings.json` (`hooks` object).

- **`PreToolUse`** (when steer is `PENDING` / `LEASED` and tool is mutating/slow):
  ```json
  {
    "hookSpecificOutput": {
      "hookEventName": "PreToolUse",
      "permissionDecision": "deny",
      "permissionDecisionReason": "<formatted steer wrapper — tool skipped before execution>"
    }
  }
  ```
- **`PostToolUse`** (drains pending steer after tool completion):
  ```json
  {
    "hookSpecificOutput": {
      "hookEventName": "PostToolUse",
      "additionalContext": "<formatted steer wrapper>"
    }
  }
  ```
- **`Stop`** (drains trailing steer arriving during final response generation):
  ```json
  {
    "decision": "block",
    "reason": "<formatted steer wrapper>"
  }
  ```

### 4.2 Codex CLI (`codex-acp`)
Config file: `<session_codex_home>/hooks.json`.

Codex CLI implements the Claude-compatible hook contract (`PreToolUse`, `PostToolUse`, `Stop`) and consumes the exact same JSON output payloads shown in **§4.1**.

### 4.3 Antigravity CLI (`agy acp`)
Config file: `<session_gemini_dir>/config/hooks.json` (passed via `agy acp --gemini-dir <session_gemini_dir> --app-data-dir <session_app_data_dir>`, isolating both global hook discovery and OAuth state per session).

- **`PreToolUse`** (deny stale mutating tool when steer is `PENDING` / `LEASED`; `text_delivered` stays `false` for the immediately following `PreInvocation`):
  ```json
  {
    "decision": "deny",
    "reason": "Skipped because the user sent a new message; review the incoming user message before proceeding."
  }
  ```
- **`PreInvocation`** (`invocationNum >= 1`, drains pending steer as a native user message step before the next LLM call):
  ```json
  {
    "injectSteps": [
      {
        "userMessage": "<formatted steer wrapper>"
      }
    ]
  }
  ```
- **`Stop`** (when `SteerQueue` is non-empty at turn exit; forces continuation so `PreInvocation` injects the `userMessage`):
  ```json
  {
    "decision": "continue",
    "reason": "A new user message arrived while finishing the response."
  }
  ```

### 4.4 Cursor Agent / Grok Build CLI (`cursor-agent acp`)
Config file: `<session_cwd>/.cursor/hooks.json` (`{"version": 1, "hooks": { ... }}`, with `"failClosed": true` enabled on `preToolUse`), verified against `agent.v1` hook response validators:

- **`preToolUse`** (deny stale mutating tool and deliver steer message):
  ```json
  {
    "permission": "deny",
    "agent_message": "<formatted steer wrapper — tool skipped before execution>"
  }
  ```
- **`postToolUse`** (drain pending steer after tool completion):
  ```json
  {
    "additional_context": "<formatted steer wrapper>"
  }
  ```
- **`stop`** (drain trailing steer at turn exit and continue automatically):
  ```json
  {
    "followup_message": "<formatted steer wrapper>"
  }
  ```
- **`afterAgentThought` & `afterAgentResponse`** (registered to signal `step_epoch` advancement after a denied tool batch; return `{}`).

---

## 5. Built-In Host Tool Isolation and Reply Output Mapping

### 5.1 Host-A Isolation Threat Model and Defense-in-Depth
When `OpenGrokBotService` runs on Host A and the `sand` worker runs on Host B, ACP CLI subprocesses execute on Host A. Because CLI lifecycle hooks (`PreToolUse`) only intercept model-invoked tool calls—and **cannot** intercept CLI-internal pre-hook behaviors such as `@/path` prompt file expansion or binary bugs—`OpenGrokBotService` defines an explicit two-tier threat boundary rather than treating `PreToolUse` alone as an OS security sandbox:

1. **Mandatory Process, Config, and Environment Isolation (All Deployments):**
   - Each ACP process spawns with a strict **allowlist `env`** (`PATH`, `TMPDIR`, and session-isolated `HOME` / `CODEX_HOME` / `--gemini-dir` / `--app-data-dir`) with all `OpenGrokBotService` secrets (`ADMIN_LOGIN_PASSWORD`, JWT keys, `OPENAI_API_KEY`, `SANDBOX_EXEC_TOKEN`) stripped.
   - Isolating `HOME` per session (symlinking/copying only the CLI's OAuth auth token read-only) is **mandatory** so CLIs (especially `cursor-agent`, whose `MCP:<toolName>` hook format omits the MCP server name) cannot load stray host `~/.cursor/mcp.json`, `~/.cursor/hooks.json`, or `~/.claude/` user configs that would shadow tool names or bypass hooks.
   - `<session_cwd>` and all generated hook files are read-only to the CLI subprocess, and native tool-disable options are set wherever supported (`_meta.claudeCode.options: { tools: [], strictMcpConfig: true, settingSources: ["project"] }` on `claude-agent-acp`, and locked single-MCP config on `cursor-agent`, `codex-acp`, and `agy`).
2. **OS Mount/UID Sandbox Boundary (Required for Untrusted Inputs / Production Host A):**
   - Same-UID execution without OS sandboxing is permissible **only** for single-owner local development with trusted prompts.
   - Whenever `OpenGrokBotService` processes untrusted external content (webhooks, third-party web pages, shared rooms) or co-locates `/data` secrets on Host A, ACP subprocesses **MUST** run inside an OS mount/user boundary (`bwrap --unshare-all --share-net` on Linux or a dedicated unprivileged container/UID with zero filesystem visibility into `/data` and the service owner's real `$HOME`).
3. **Local Fail-Closed `PreToolUse` Allowlist per CLI:**
   Because the four CLIs expose MCP tool calls under different wire names, `ogbs-steer-hook` enforces an exact per-CLI local allowlist before any network operation:
   - **Claude Code & Codex CLI:** `tool_name` must match `^mcp__ogbs__[A-Za-z0-9_]+$`.
   - **Antigravity `agy`:** `toolCall.name` must match `^mcp_ogbs_[A-Za-z0-9_]+$` **or** `(toolCall.name === "call_mcp_tool" && toolCall.args?.ServerName === "ogbs")` (covering `agy`'s lazy-loaded MCP dispatcher, verified against `agy-contained/deny.mjs`).
   - **Cursor Agent:** With isolated `HOME` (only the `ogbs` MCP server registered) and `"failClosed": true` set on `preToolUse`, `AcpProcessSupervisor` exports the exact registered `InternalMcpToolBridge` tool names (`e4c9fc7` `turn-toolset.ts`) into the session's `^MCP:(SendMessage|UpdateState|RequestUserForm|Shell|AwaitShell|Read|Write|StrReplace|Glob|Grep|Computer|...)$` allowlist (matching `/exec-daemon/index.js` `transformToolMatcher`'s `MCP:<toolName>` format).

   Any other tool call returns an immediate local `deny` (`process.exit(0)`):
   > `"Local host tools are disabled. Use the ogbs MCP sandbox tools instead."`

### 5.2 Mapping Assistant Output vs. `SendMessage`
Native `e4c9fc7` prompts require the model to call `SendMessage` (called `SendToUser` in early `0.18`) to emit a visible chat bubble, whereas ACP CLIs naturally answer via direct assistant text (`agent_message_chunk`). `OpenGrokBotService` bridges this difference cleanly:

- **1:1 Direct Conversations:**
  - Streamed `agent_message_chunk` notifications are projected directly into a live streaming assistant bubble on `WatchGrokBotTranscripts` (`isStreaming: true` -> `false`).
  - Explicit `SendMessage` MCP tool calls are still supported for sending attachments or interactive cards; if `SendMessage` already delivered the response text in a turn, identical trailing plain-text confirmation is deduplicated.
- **Multi-Bot Rooms (`GroupChatOrchestrator`):**
  - Matching `e4c9fc7` `deliverableGroupPost`, **`SendMessage` is strictly the sole public speaking channel in multi-bot rooms**.
  - Raw `agent_message_chunk` text in room turns (whether `NO_REPLY`, `"NO_REPLY."`, or internal silence rationale) is recorded only in internal turn diagnostics and **never** posted to the shared room transcript, eliminating accidental chain-reply loops.

