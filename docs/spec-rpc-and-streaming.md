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

### 2.1 Account, Access, Settings, and Idle `local-exec-daemon` Stubs
- `DashboardService/GetMe` (`user_id >= 1`, `auth_id` and `email` matching JWT claims), `GetTeams` (`{ teams: [] }`), `GetUserPrivacyMode`, `GetSandAccessStatus` (`SAND_ACCESS_STATE_GRANTED`), `GetSandUsageStatus`, `RegisterSandMachine`, `ListSandMachines`
- `GrokBotService/GetGrokBotTermsSeen`, `MarkGrokBotTermsSeen`
- `GrokBotService/GetGrokBotUserRuntimeSettings`, `UpdateGrokBotUserRuntimeSettings`, `SetGrokBotMainAgent`, `EnsureGrokBotDefaultMainAgent`
- `GrokBotService/GetGrokBotUserMcpSettings`, `SetGrokBotUserMcpSettings`
- **Stage-1 Background Stream & Idle Stubs:**
  - `GrokBotService/WatchSandBoxMigration` — Immediately flushes `HTTP 200` headers (`flushHeaders()`) and holds the Connect stream open quietly until client `AbortSignal` disconnect (emitting no non-terminal migration frames so `stallWatchdog` stays disarmed and `uot` in `main-app.cjs` never enters its 3-second reconnect loop or marks backend connectivity `"down"`).
  - `local-exec-daemon` idle stubs: `GrokBotService/IssueGrokBotUserComputerCredential` (non-empty `credential`, future `expires_at_ms`), `WatchGrokBotUserComputerRequests` (`connected { pending_request_count: 0 }` + 15s `heartbeat`), `PollGrokBotUserComputerRequests` (`{ requests: [] }`), `WithdrawGrokBotUserComputerPresence`, and `ReportGrokBotUserComputerStop`.
  - Pruned UI tab read-only stubs (returning valid empty proto3 `{}` messages—including a generic ConnectRPC fallback for any unlisted out-of-scope `GetGrokBot*` / `ListGrokBot*` read method—so unmodified `1.17.0` settings/detail tabs render clean empty lists instead of `Unimplemented` banners): `ListGrokBotAgentTasks`, `ListGrokBotConnections`, `ListGrokBotThirdPartyConnections`, `GetGrokBotAgentPlugins`, `ListGrokBotMcpTools`.

### 2.2 Roster and Multi-Bot Rooms
- `GrokBotService/ListGrokBotAgents` — Returns agents (`GROK_BOT_AGENT_KIND_AGENT`) and rooms (`GROK_BOT_AGENT_KIND_ROOM` with `memberAgentIds` and `seatedBots`).
- `GrokBotService/CreateGrokBotTemporalAgent`, `CreateGrokBotAgent`, `UpdateGrokBotAgent`, `DeleteGrokBotAgent`
- `GrokBotService/CreateGrokBotRoom`, `SetGrokBotRoomMembers`
- `GrokBotService/SetGrokBotAgentClientState` — Persists read/unread cursor, `hiddenFromSidebar`, and notification toggles.

### 2.3 Turn Dispatch, Lifecycle, and Interactive Cards
- `GrokBotService/SendGrokBotUserMessage` — Idempotent on `(agent_id, message_id)`:
  - Echoes the user entry onto `WatchGrokBotTranscripts` with **`clientNonce: request.message_id`** in its JSON `body` so the desktop UI merges its local optimistic bubble instead of rendering a duplicate user message.
  - Starts a new turn if idle, or enqueues into `SteerQueue` if a turn is already active.
  - Returns `{ dispatched: true, mode: GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE, delivery: GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL }` on first receipt, or `delivery: GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE` on idempotent retry.
- `GrokBotService/GetGrokBotSendStatus` — Returns `{ status: GROK_BOT_SEND_STATUS_ACCEPTED, accepted_at_ms, echo_entry_id }`.
- `GrokBotService/InterruptGrokBotAgentRun` — Aborts the in-flight turn (`AbortController` / ACP `session/cancel`).
- `GrokBotService/StartFreshGrokBotConversation` — Interrupts any active run, clears `SandAgentDb`, increments `(agent_id, canonical_session_id)` `generation` (`generation + 1`), and emits a `cleared` frame. *(All `session_id` inputs across RPCs normalize `undefined`, `""`, and `"default"` to canonical `""` in storage while echoing the subscriber cursor's requested `session_id` alias on `Watch` frames.)*
- `GrokBotService/RollBackGrokBotConversation` — Verified against `proto-cold.cjs` (`RollBackGrokBotConversationRequest { agent_id, session_id? }`, with no target sequence/entry parameter): interrupts any active run, locates the latest user message entry (`kind === "message" && role === "user"`), deletes that entry and all trailing entries (`seq >= lastUserSeq`), rewinds the persisted model conversation checkpoint, and emits `deletes` (`repeated GrokBotTranscriptEntryDelete { 1: seq, 2: updated_seq, 3: entry_id }`) in a `rows` frame with a **strictly increasing `updated_seq`** per delete record.
- `GrokBotService/ReactToGrokBotMessage`, `VoteGrokBotFeedback`, `RespondGrokBotWidget`, `DismissGrokBotWidget`, `SubmitGrokBotUserForm`, `DismissGrokBotUserForm`, `SubmitGrokBotSecret`, `SendGrokBotDraft`, `DiscardGrokBotDraft`, `ResolveGrokBotAutoReviewApproval`, `ResolveGrokBotLocalToolPermission`, `ResolveGrokBotConnectorGrant`.

### 2.4 Search, Automations, Attachments, Store, and Audio
- `GrokBotService/ListGrokBotTranscriptEntries` — Paginated historical reads (`agent_id`, `generation`, `before_seq`, `limit`, `session_id`):
  - **Ordering Contract (`seq DESC`):** Queries `seq < before_seq` (when `before_seq` is set) ordered **`ORDER BY seq DESC LIMIT limit` (newest-first)**. Client `Cx` slices the first `pageSize` entries, computes `nextBeforeSeq` from the smallest `seq`, and calls `.toReversed()` before rendering.
  - **Catch-Up Lock Flag:** Always sets **`updated_seq_locked: true`** and the current `generation` in `ListGrokBotTranscriptEntriesResponse` so reconnect catch-up (`g()`) succeeds.
- `GrokBotService/SearchGrokBotTranscripts` — SQLite FTS5 search over `MESSAGES` and `FILES`.
- `GrokBotService/ListGrokBotAgentAutomations`, `ListGrokBotAccountAutomations`, `SetGrokBotAgentAutomationEnabled`, `DeleteGrokBotAgentAutomation`, `RunGrokBotAgentAutomationNow`, **and `1.17.0` Routine aliases** `ListGrokBotAgentRoutines`, `SetGrokBotAgentRoutineEnabled`, `DeleteGrokBotAgentRoutine`, `SetGrokBotAgentRoutineForTeam` (both bridged to `AutomationStore`, populating `routine_id` and `automation_id`).
- **Side-Panel Queries Invalidated by `agent_state_changed` (Tag 8):** `GrokBotService/ListGrokBotUserBotMemories`, `ListGrokBotAgentFiles`, `ListGrokBotUserStoreFiles`, `ListGrokBotAgentSkills`, `ListGrokBotUserSkills`, `ListGrokBotSubagents`.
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

### 3.3 `GrokBotTranscriptEntry`, `SandTranscriptEntry` JSON, and Streaming Updates
Verified from `decodeBody` (`ee` in `node-agent-coordinator/main.cjs`, `offset 328450`) and renderer entry validators (`MU` / `s4e`):

```text
GrokBotTranscriptEntry:
  1: seq (uint64)           — Immutable creation order index within (agent_id, session_id, generation)
  2: entry_kind (string)    — "message" | "send-message" | "tool-call" | "user-attachment" | "event"
  3: body (optional bytes)  — UTF-8 JSON bytes of a standard SandTranscriptEntry object
  4: blob_hash (opt string) — MUST remain unset (undefined) in OpenGrokBotService (see rule below)
  5: updated_seq (uint64)   — Strictly monotonic per-(agent_id, session_id, generation) mutation counter
  6: entry_id (opt string)  — Stable UUID matching JSON body.id
  7: body_omitted (bool)    — True when body.byteLength > inline_body_max_bytes (client re-fetches via List)
  8: task_numbers (uint32[])— Optional task references
```

- **Oversized Body Rule (`body_omitted` vs. `blob_hash`):**
  - In `node-agent-coordinator/main.cjs` (`Ne()`), resolution branches as `row.body != null ? inline : row.blobHash != null ? readBlobs() : row.bodyOmitted && list()`.
  - Therefore, whenever `body.byteLength > inline_body_max_bytes` on `WatchGrokBotTranscripts`, `OpenGrokBotService` omits `body`, sets `body_omitted = true`, and **MUST leave `blob_hash` unset (`undefined`)**. The client immediately re-fetches the full inline `body` via `ListGrokBotTranscriptEntries({ before_seq: seq + 1, limit: 1 })` without calling `PresignSandBoxStoreReads`.
- **Verified `SandTranscriptEntry` JSON Payloads (`timestampMs` required on all entries):**
  - **User Echo (`entry_kind: "message"`):**
    ```json
    {
      "id": "entry_01...",
      "kind": "message",
      "role": "user",
      "content": "Hello",
      "clientNonce": "<SendGrokBotUserMessageRequest.message_id>",
      "timestampMs": 1767139200000
    }
    ```
    *(Note: `kind: "message"` uses `timestampMs` and has no top-level `"type"` field.)*
  - **Assistant Streaming Message (`entry_kind: "message"`):**
    Create with fixed `seq` and `id` (`"isStreaming": true`, `"timestampMs": ...`), emit in-place token updates by incrementing `updated_seq` while keeping `seq` and `id` constant, and finalize with `"isStreaming": false`.
  - **`SendMessage` & Interactive Cards (`entry_kind: "send-message"`):**
    Used for `SendMessage` replies (legacy `0.18` name: `SendToUser`; includes group-room posts and attachments), `RequestUserForm` (`user-form`), `widget`, drafts, and permission cards:
    ```json
    {
      "id": "entry_02...",
      "kind": "send-message",
      "timestampMs": 1767139201000,
      "requestId": "turn_01...",
      "streaming": false,
      "message": { "type": "text", "content": "Done." }
    }
    ```

### 3.4 `GrokBotAgentLiveState` (`agent_state`, Tag 6) Lifecycle
Verified from `node-agent-coordinator/main.cjs` (`A(E, C)` and `qF = 90000`, `offset 150701–156900`):

1. **Initial Snapshot:** Immediately after `connected`, emit an `agent_state` frame with `snapshot: true` containing current `live` and `client` state for all user agents/rooms.
2. **Strictly Monotonic `updated_at_ms`:** The client drops any `GrokBotAgentLiveState` where `incoming.updated_at_ms < previous.updated_at_ms`. Every emission MUST compute `updated_at_ms = Math.max(lastUpdatedAtMs + 1, Date.now())`.
3. **Relative `stale_after_ms` Duration & Heartbeat Renewal:** `stale_after_ms` is a **relative TTL in milliseconds** (set to `120000`, renewed every `30000` ms while `is_running: true`) — **never** an absolute epoch timestamp (passing an epoch ms timestamp overflows Node's 32-bit signed `setTimeout` delay and immediately expires the running indicator in `1ms`).
4. **Guaranteed Turn Settlement:** Every turn execution wraps its lifecycle in a `finally` block that emits `is_running: false` with `last_turn_settlement { turn_id, outcome, settled_at_ms, client_nonce }` so the UI never hangs in a perpetual spinner.
