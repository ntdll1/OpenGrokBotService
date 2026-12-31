# ACP Integration and Optional Hook-Based Steering Specification

This document specifies how `OpenGrokBotService` drives subscription-based CLI coding agents over **ACP (Agent Client Protocol)** and how optional mid-turn steering (`turnSteer`) is implemented across all supported CLIs using **one unified mechanism: public CLI lifecycle hooks**.

---

## 1. Supported ACP CLI Targets

`OpenGrokBotService` supports four ACP CLI backends:

| Target | ACP Launch Command | Auth Source | Hook Config Location |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-agent-acp` | Claude Pro / Max / Team session | `<session_dir>/.claude/settings.json` |
| **Codex CLI** | `codex-acp` | ChatGPT Plus / Pro (`~/.codex/auth.json`) | `<CODEX_HOME>/hooks.json` |
| **Antigravity CLI** | `agy acp` | Google / Antigravity login | `<app_data_dir>/config/hooks.json` |
| **Cursor Agent (Grok Build CLI)** | `cursor-agent acp` | Cursor / Grok Build login | `<session_cwd>/.cursor/hooks.json` |

---

## 2. Base ACP Turn Execution

For every turn routed to an ACP backend:

1. **Process & Session Lifecycle:** `OpenGrokBotService` spawns (or reuses) the configured ACP stdio process, sends `initialize` (`protocolVersion: 1`), and opens or resumes a session via `session/new` / `session/load`.
2. **Internal MCP Tool Bridge:** `session/new` registers `OpenGrokBotService`'s internal loopback HTTP/SSE MCP server, exposing:
   - Grok Bot interaction and state tools (`SendToUser`, `UpdateState`, interactive cards);
   - Remote `sand:1337` sandbox tools (`Shell`, `AwaitShell`, `Read`, `Write`, `StrReplace`, `Glob`, `Grep`, `Computer`, `Playwright`).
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

### 3.3 Loopback Drain Endpoint & Helper Script

When `ACP_STEERING_ENABLED=true`, `OpenGrokBotService` provisions an isolated session config directory containing the CLI's hook file pointing to a minimal helper script (`ogbs-steer-hook <cli> <event>`).

The script reads the CLI's hook JSON from `stdin`, forwards `{ sessionId, cli, event, toolName }` to `POST http://127.0.0.1:<internal_port>/internal/acp-steer/drain`, and prints the CLI-specific JSON response returned by `OpenGrokBotService` to `stdout` (or `{}` when no steer message is pending).

Queued steer text is formatted with the standard `sand` steering prompt wrapper:

```text
The user sent a message while you were working:
<user_query>
{text}
</user_query>
If the user is asking for a response, address the user first. After replying, complete any unfinished tasks from previous turns, unless the user's message cancels or replaces them.
```

---

## 4. Per-CLI Hook Contracts

### 4.1 Claude Code (`claude-agent-acp`)
Config file: `<session_dir>/.claude/settings.json` (`hooks` object).

- **`PreToolUse`** (when steer is pending and tool is mutating/slow; leaves steer queued if `PostToolUse` won't fire, or consumes and attaches reason):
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
Config file: `<CODEX_HOME>/hooks.json`.

Codex CLI implements the Claude-compatible hook contract (`PreToolUse`, `PostToolUse`, `Stop`) and consumes the exact same JSON output payloads shown in **§4.1**.

### 4.3 Antigravity CLI (`agy acp`)
Config file: `<app_data_dir>/config/hooks.json` (passed via `agy acp --app-data-dir <app_data_dir>`).

- **`PreToolUse`** (deny stale mutating tool when steer is pending; steer remains queued for the immediately following `PreInvocation`):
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
Config file: `<session_cwd>/.cursor/hooks.json` (`{"version": 1, "hooks": { ... }}`), verified against `agent.v1` hook response validators:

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

---

## 5. Built-In Host Tool Isolation and Reply Output Mapping

### 5.1 Blocking Built-In Host-A Tools
When `OpenGrokBotService` runs on Host A and the `sand` worker runs on Host B, ACP CLI subprocesses run on Host A. Left unrestricted, a CLI's built-in tools (`Bash`, `Read`, `Edit`, `Write`, `run_command`, etc.) would execute on Host A rather than inside the remote `sand:1337` container.

`OpenGrokBotService` enforces isolation in two layers:
1. **CLI Launch Flags & Empty Working Directory:** Each ACP process runs inside an empty, read-only scratch directory (`/tmp/ogbs-acp-empty`) and passes native tool-restriction flags where supported (for example, `--tools ""` and `--strict-mcp-config` on Claude Code).
2. **Mandatory `PreToolUse` Namespace Guard:** Even when `ACP_STEERING_ENABLED=false`, the session's `PreToolUse` / `preToolUse` hook denies any tool call whose name is outside `OpenGrokBotService`'s internal MCP namespace (`mcp__ogbs__*` / `mcp_ogbs_*`), returning:
   > `"Local host tools are disabled. Use the mcp__ogbs__* tools to operate inside the sandbox."`

### 5.2 Mapping Assistant Output vs. `SendToUser`
Native `sand` prompts require the model to call `SendToUser` to emit a visible chat bubble, whereas ACP CLIs naturally answer via direct assistant text (`agent_message_chunk`). `OpenGrokBotService` bridges this difference cleanly:

- **1:1 Direct Conversations:**
  - Streamed `agent_message_chunk` notifications are projected directly into a live streaming assistant bubble on `WatchGrokBotTranscripts` (`isStreaming: true` -> `false`).
  - Explicit `mcp__ogbs__SendToUser` calls are still supported for sending attachments or interactive cards; if `SendToUser` already delivered the response text in a turn, identical trailing plain-text confirmation is deduplicated.
- **Multi-Bot Rooms (`GroupChatOrchestrator`):**
  - Because seated bots in a room must be able to stay silent, room turns instruct the ACP session to speak exclusively through `mcp__ogbs__SendToUser` and to reply with `NO_REPLY` when staying silent. Raw `agent_message_chunk` text in room turns is treated as internal reasoning unless `SendToUser` was not called and the output is neither empty nor `NO_REPLY`.

