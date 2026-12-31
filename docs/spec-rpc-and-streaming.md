# ConnectRPC and Multiplexed Transcript Streaming Specification

This document defines the northbound ConnectRPC surface, feature-gate bootstrap format, and `WatchGrokBotTranscripts` streaming protocol verified from `1.17.0` (`proto.cjs`, `main-app.cjs`, and `node-agent-coordinator/main.cjs`).

---

## 1. Activating Native Server Mode (`harness: "temporal"`)

In `OpenGrokBotService`, every managed agent and multi-bot room is advertised with **`harness: "temporal"`** (rather than legacy `harness: "box"`):

1. **Unconditional Server-Stream Activation:**
   In `node-agent-coordinator/main.cjs` (`KN()` and `uC()`), any agent in the roster with `harness === "temporal"` is added to `requiredAgents`. Whenever `requiredAgents.size > 0`, the coordinator activates `WatchGrokBotTranscripts` and `ListGrokBotTranscriptEntries` against `SAND_BACKEND_URL` **unconditionally**, even before Statsig gates finish hydrating.
2. **Advertised Runtime Capabilities (`GrokBotService/GetGrokBotRuntimeCapabilities`):**
   ```json
   {
     "capabilities": {
       "durableIdentityEnabled": true,
       "durableIdentityWritesEnabled": true,
       "temporalCreationEnabled": true,
       "agentMessagingEnabled": true,
       "serverRoomsEnabled": true,
       "helperAndDevCreationEnabled": false,
       "roomMemberRegistrationEnabled": false
     }
   }
   ```
   With `temporalCreationEnabled: true` and `serverRoomsEnabled: true`, the desktop client sends all agent creations (`CreateGrokBotTemporalAgent`), room creations (`CreateGrokBotRoom`), messages (`SendGrokBotUserMessage`), resets (`StartFreshGrokBotConversation`), rollbacks (`RollBackGrokBotConversation`), searches (`SearchGrokBotTranscripts`), and routine operations (`*GrokBotAgentAutomation*`) directly to `OpenGrokBotService` instead of calling `:1340` on the sandbox container.
3. **Statsig Bootstrap (`POST /aiserver.v1.AnalyticsService/BootstrapStatsig`):**
   Returns `{ "config": "<json_string>" }` compatible with `V1InitializeContainer`:
   ```json
   {
     "feature_gates": {
       "sand_transcript_server_tail": { "name": "sand_transcript_server_tail", "value": true, "rule_id": "default", "secondary_exposures": [] },
       "sand_user_form": { "name": "sand_user_form", "value": true, "rule_id": "default", "secondary_exposures": [] },
       "sand_widget_v0": { "name": "sand_widget_v0", "value": true, "rule_id": "default", "secondary_exposures": [] }
     },
     "dynamic_configs": {},
     "layer_configs": {}
   }
   ```

---

## 2. Core ConnectRPC Surface

All endpoints accept both `application/proto` / `application/json` (unary) and `application/connect+proto` / `application/connect+json` (5-byte Connect envelope framing: `1-byte flags + 4-byte BE length`, optional gzip when `flags & 0x01`).

### 2.1 Account, Access, and Settings
- `DashboardService/GetMe`, `GetUserPrivacyMode`, `GetSandAccessStatus` (`SAND_ACCESS_STATE_GRANTED`), `GetSandUsageStatus`, `RegisterSandMachine`, `ListSandMachines`
- `GrokBotService/GetGrokBotTermsSeen`, `MarkGrokBotTermsSeen`
- `GrokBotService/GetGrokBotUserRuntimeSettings`, `UpdateGrokBotUserRuntimeSettings`, `SetGrokBotMainAgent`, `EnsureGrokBotDefaultMainAgent`
- `GrokBotService/GetGrokBotUserMcpSettings`, `SetGrokBotUserMcpSettings`

### 2.2 Roster and Multi-Bot Rooms
- `GrokBotService/ListGrokBotAgents` — Returns agents (`GROK_BOT_AGENT_KIND_AGENT`) and rooms (`GROK_BOT_AGENT_KIND_ROOM` with `memberAgentIds` and `seatedBots`).
- `GrokBotService/CreateGrokBotTemporalAgent`, `CreateGrokBotAgent`, `UpdateGrokBotAgent`, `DeleteGrokBotAgent`
- `GrokBotService/CreateGrokBotRoom`, `SetGrokBotRoomMembers`
- `GrokBotService/SetGrokBotAgentClientState` — Persists read/unread cursor, `hiddenFromSidebar`, and notification toggles.

### 2.3 Turn Dispatch, Lifecycle, and Interactive Cards
- `GrokBotService/SendGrokBotUserMessage` — Idempotent on `(agent_id, message_id)`. Starts a new turn if idle, or enqueues into `SteerQueue` if a turn is already active (`delivery: GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL`).
- `GrokBotService/GetGrokBotSendStatus` — Returns acceptance state and `echoEntryId`.
- `GrokBotService/InterruptGrokBotAgentRun` — Aborts the in-flight turn (`AbortController` / ACP `session/cancel`).
- `GrokBotService/StartFreshGrokBotConversation` — Increments `(agent_id, session_id)` `generation` (`generation + 1`) and emits a `cleared` frame.
- `GrokBotService/RollBackGrokBotConversation` — Truncates entries from the target sequence, emits `deletes` in a `rows` frame, and resets conversation state to that point.
- `GrokBotService/ReactToGrokBotMessage`, `VoteGrokBotFeedback`, `RespondGrokBotWidget`, `DismissGrokBotWidget`, `SubmitGrokBotUserForm`, `DismissGrokBotUserForm`, `SubmitGrokBotSecret`, `SendGrokBotDraft`, `DiscardGrokBotDraft`, `ResolveGrokBotAutoReviewApproval`, `ResolveGrokBotLocalToolPermission`, `ResolveGrokBotConnectorGrant`.

### 2.4 Search, Automations, Attachments, Store, and Audio
- `GrokBotService/ListGrokBotTranscriptEntries` — Paginated historical reads (`agent_id`, `generation`, `before_seq`, `limit`, `session_id`).
- `GrokBotService/SearchGrokBotTranscripts` — SQLite FTS5 search over `MESSAGES` and `FILES`.
- `GrokBotService/ListGrokBotAgentAutomations`, `ListGrokBotAccountAutomations`, `SetGrokBotAgentAutomationEnabled`, `DeleteGrokBotAgentAutomation`, `RunGrokBotAgentAutomationNow`.
- `GrokBotService/BeginGrokBotAttachmentUpload` (`SINGLE_PUT`), `PresignGrokBotAttachmentUploadParts`, `CompleteGrokBotAttachmentUpload`, `AbortGrokBotAttachmentUpload`, `ResolveGrokBotAttachmentReads`.
- `AgentStoreService/ReadAgentStoreFile`, `ListAgentStoreDirectory`, `PresignAgentStoreReads`, `PresignAgentStoreWrites`.
- `GrokBotService/EnsureSandBox`, `GetSandBoxRunState`.
- `AiService/TranscribeAudio`, `TextToSpeech`, `ReportAgentFeedback`.

---

## 3. `WatchGrokBotTranscripts` Wire Contract

### 3.1 Request (`WatchGrokBotTranscriptsRequest`)
| Field No | Name | Type | Description |
| :--- | :--- | :--- | :--- |
| `1` | `cursors` | `repeated GrokBotTranscriptCursor` | `{ 1: agent_id, 2: generation (uint32), 3: after_updated_seq (uint64), 4: session_id }` |
| `2` | `include_unlisted_agents` | `optional bool` | Include unlisted/room agents owned by the user |
| `3` | `inline_body_max_bytes` | `uint32` | Max byte size of inline `entry.body` before setting `body_omitted = true` |
| `4` | `accept_reply_previews` | `optional bool` | Client accepts lightweight `reply_preview` frames |

### 3.2 Stream Frame (`GrokBotTranscriptWatchFrame`)
Verified from `node-agent-coordinator/main.cjs` (`offset 219587`), `GrokBotTranscriptWatchFrame` is a single `oneof frame` with 15 tags:

| Tag | Oneof Case | Message Type | Purpose |
| :--- | :--- | :--- | :--- |
| `1` | `connected` | `GrokBotTranscriptWatchConnected` | Sent immediately on open (`stream_id`, `server_time_ms`, `absolute_lifetime_ms`) |
| `2` | `rows` | `GrokBotTranscriptWatchRows` | Carries new/updated `entries` and rolled-back `deletes` for `(agent_id, generation, session_id)` |
| `3` | `cleared` | `GrokBotTranscriptWatchCleared` | Emitted on `StartFreshGrokBotConversation` (`agent_id`, `new_generation`, `session_id`) |
| `4` | `cursor_too_old` | `GrokBotTranscriptWatchCursorTooOld` | Forces client to rehydrate via `ListGrokBotTranscriptEntries` |
| `5` | `heartbeat` | `GrokBotTranscriptWatchHeartbeat` | Periodic keep-alive (`server_time_ms` every 15s) |
| `6` | `agent_state` | `GrokBotTranscriptWatchAgentState` | Live running/composing/tool-activity indicator (`live[]`) + unread/sidebar state (`client[]`) |
| `7` | `computer_actions` | `GrokBotTranscriptWatchComputerActions` | Live X11/browser pointer coordinates (`x`, `y`, `type`, `button`) |
| `8` | `agent_state_changed` | `GrokBotTranscriptWatchAgentStateChanged` | Invalidates side-panel families (`automations`, `skills`, `memoryFacts`, `libraryFiles`, `subagents`) |
| `9` | `turn_failed` | `GrokBotTranscriptWatchTurnFailed` | Surfaces LLM/provider/sandbox error banner on the active turn |
| `10` | `roster_changed` | `GrokBotTranscriptWatchRosterChanged` | Incremental agent/room upsert or removal |
| `11` | `box_state` | `GrokBotTranscriptWatchBoxState` | Sandbox worker run-state (`RUNNING`, `HIBERNATED`, `STARTING`, `ABSENT`) |
| `12` | `page_title_changed` | `GrokBotTranscriptWatchPageTitleChanged` | Updates conversation title |
| `13` | `client_event` | `GrokBotTranscriptWatchClientEvent` | Ephemeral UI notification |
| `14` | `reply_preview` | `GrokBotTranscriptWatchReplyPreview` | Sidebar typing/preview snippet |
| `15` | `remote_browser_egress` | `GrokBotTranscriptWatchRemoteBrowserEgress` | Unused in local deployment |

### 3.3 `GrokBotTranscriptEntry` and Streaming Token Updates
Verified from `decodeBody` (`ee` in `node-agent-coordinator/main.cjs`, `offset 328450`):

```text
GrokBotTranscriptEntry:
  1: seq (uint64)           — Immutable creation order index within (agent_id, session_id, generation)
  2: entry_kind (string)    — "message" | "tool-call" | "user-attachment" | "event"
  3: body (optional bytes)  — UTF-8 JSON bytes of a standard SandTranscriptEntry object
  4: blob_hash (opt string) — Optional content hash for oversized entries
  5: updated_seq (uint64)   — Strictly monotonic per-(agent_id, session_id, generation) mutation counter
  6: entry_id (opt string)  — Stable UUID matching JSON body.id
  7: body_omitted (bool)    — True when body.byteLength > inline_body_max_bytes (client re-fetches via List)
  8: task_numbers (uint32[])— Optional task references
```

- **Appending vs. Streaming Update:**
  - When a bubble is first created (e.g., assistant begins streaming), assign a new `seq` (e.g., `seq = 12`) and `updated_seq = 45`, with JSON `body` `{"id": "msg_1", "kind": "message", "role": "assistant", "type": "text", "content": "Hel", "isStreaming": true, "timestamp": ...}`.
  - As subsequent tokens arrive, **keep `seq = 12` and `id = "msg_1"` unchanged**, increment `updated_seq` (`46, 47, ...`), and emit a `rows` frame with the updated `body`. The coordinator detects `existingId === decodedBody.id` and emits an in-place `"updated"` event to the renderer.
  - On completion, emit one final update with `"isStreaming": false`.
