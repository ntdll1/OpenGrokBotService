# Message Emoji Reactions (`ReactToGrokBotMessage`) and Feedback Voting (`VoteGrokBotFeedback`) Specification

This document specifies the binary-verified wire protocol, `SandTranscriptEntry` JSON storage schemas, `WatchGrokBotTranscripts` `updated_seq` real-time mutation rules, dual user/agent reaction execution paths, and single-responsibility edge controller contract (`src/ogbs/edge/reactions-controller.ts`) for Milestone 5 (`M5-R6`).

All contracts below are verified directly against:
- `src/ogbs/proto/aiserver-v1-descriptors.ts` and `tools/extract-117-protos.mjs`
- Unpacked `Grok Bot 1.17.0` (`asar-1.17/dist/electron-main/proto-cold.cjs`, `asar-1.17/dist/electron-main/main-app.cjs`, `asar-1.17/dist/node-agent-coordinator/main.cjs`, and `asar-1.17/dist/renderer/assets/*`)
- Ported `e4c9fc7-core.cjs` (`init_aiserver_pb`, `SandFeedbackService`, `FeedbackEntries`, `WidgetResponseManager`, `TurnRuntime`, `GroupChatGlue`, and `createReactToMessageTool`)

---

## 1. Binary-Verified Protobuf & ConnectRPC Schemas

All three RPCs below are **Unary** ConnectRPC endpoints accepting `application/proto`, `application/json`, `application/connect+proto`, and `application/connect+json`.

### 1.1 `aiserver.v1.GrokBotService/ReactToGrokBotMessage`

Verified identically across `src/ogbs/proto/aiserver-v1-descriptors.ts:3097-3098, 4282`, `asar-1.17/dist/electron-main/proto-cold.cjs@720328`, `asar-1.17/dist/electron-main/main-app.cjs@2054579`, and `e4c9fc7-core.cjs:258071-258115, 265429`.

#### `aiserver.v1.ReactToGrokBotMessageRequest`
| Field No | Proto Name | JSON Name | Wire / Scalar Type (`@bufbuild/protobuf`) | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`, `LengthDelimited`) | implicit proto3 | Target 1:1 agent ID or multi-bot room ID. Non-empty; tenant ownership enforced. |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`, `LengthDelimited`) | implicit proto3 | Target `SandTranscriptEntry.id` (e.g. `t0u`, `t0s0`, `t0a0`, `t0ua0`, or UUID). |
| `3` | `emoji` | `emoji` | `string` (`T: 9`, `LengthDelimited`) | implicit proto3 | Native Unicode emoji grapheme string (trimmed; `1..16` UTF-16 code units). |
| `4` | `session_id` | `sessionId` | `string` (`T: 9`, `LengthDelimited`) | implicit proto3 | Session alias (`""` or `"default"` normalized via `normalizeGrokBotSessionId`). `1.17.0` `main-app.cjs@2054579` populates `...Ir(args.sessionId)`; `0.18` `e4c9fc7-core.cjs:669322` omits it (defaults to `""`). |

#### `aiserver.v1.ReactToGrokBotMessageResponse`
| Field No | Proto Name | JSON Name | Wire / Message Type | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `refusal` | `refusal` | `aiserver.v1.GrokBotHarnessRefusal` | `optional` (`opt: true`) | Unset (`{}`) when accepted. When populated, desktop `main-app.cjs` (`Ji(s.refusal, "reactToMessage")`) treats the RPC as a structured harness refusal and triggers `reactionSends` rollback. |

#### `aiserver.v1.GrokBotHarnessRefusal` (`aiserver-v1-descriptors.ts:2408`, `e4c9fc7-core.cjs:257389`)
| Field No | Proto Name | JSON Name | Wire / Scalar Type | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `failure_code` | `failureCode` | `string` (`T: 9`) | implicit proto3 | Machine-readable refusal code (e.g. `"entry_not_found"`, `"invalid_reaction_target"`, `"invalid_emoji"`). |
| `2` | `message` | `message` | `string` (`T: 9`) | implicit proto3 | Human-readable refusal explanation. |

---

### 1.2 `aiserver.v1.GrokBotService/VoteGrokBotFeedback`

Verified identically across `src/ogbs/proto/aiserver-v1-descriptors.ts:390, 3795-3796, 4451`, `asar-1.17/dist/electron-main/proto-cold.cjs@537935, @720666`, `asar-1.17/dist/electron-main/main-app.cjs@2038737, @2055700`, and `e4c9fc7-core.cjs:258117-258162, 265440`.

#### `aiserver.v1.GrokBotFeedbackAction`
| Enum No | Proto Enum Name | `localName` | Client IPC String (`uvn` in `main-app.cjs`) | Semantics |
| :--- | :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_FEEDBACK_ACTION_UNSPECIFIED` | `UNSPECIFIED` | — | Invalid / unset action. |
| `1` | `GROK_BOT_FEEDBACK_ACTION_UP` | `UP` | `"up"` | Positive thumbs-up vote (`state -> "voted"`, `sentiment -> "up"`). |
| `2` | `GROK_BOT_FEEDBACK_ACTION_DOWN` | `DOWN` | `"down"` | Negative thumbs-down vote (`state -> "improve"`, `sentiment -> "down"`). |
| `3` | `GROK_BOT_FEEDBACK_ACTION_SUBMIT` | `SUBMIT` | `"submit"` | Follow-up detail submission (`categories` + `comment`; `state -> "voted"`, `sentiment -> "down"` or preserved). |
| `4` | `GROK_BOT_FEEDBACK_ACTION_REVERT` | `REVERT` | `"revert"` | Dismisses/undoes vote (`state -> "prompt"`, deletes `sentiment`). |

#### `aiserver.v1.VoteGrokBotFeedbackRequest`
| Field No | Proto Name | JSON Name | Wire / Scalar Type | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | implicit proto3 | Target agent ID. Non-empty; tenant ownership enforced. |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | implicit proto3 | Target `SandTranscriptEntry.id` where `entry.kind === "feedback"` (e.g. `fb-${requestId}`). |
| `3` | `action` | `action` | `enum GrokBotFeedbackAction` | implicit proto3 | One of `UP (1)`, `DOWN (2)`, `SUBMIT (3)`, `REVERT (4)`. |
| `4` | `categories` | `categories` | `repeated string` (`T: 9`, `repeated: true`) | repeated | Optional feedback issue tags supplied with `SUBMIT` (or `UP`/`DOWN`). |
| `5` | `comment` | `comment` | `string` (`T: 9`) | `optional` (`opt: true`) | Optional free-form user comment (sent on `SUBMIT` and on `1.17.0` meeting feedback `UP`/`DOWN`). |
| `6` | `session_id` | `sessionId` | `string` (`T: 9`) | implicit proto3 | Session alias normalized via `normalizeGrokBotSessionId`. |

#### `aiserver.v1.VoteGrokBotFeedbackResponse`
| Field No | Proto Name | JSON Name | Wire / Message Type | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `refusal` | `refusal` | `aiserver.v1.GrokBotHarnessRefusal` | `optional` (`opt: true`) | Unset (`{}`) on success. Populated with `{ failureCode: "feedback_target_unavailable", message: "Feedback prompt is no longer available" }` if `entry_id` does not exist or `entry.kind !== "feedback"`. |

---

### 1.3 `aiserver.v1.AiService/ReportAgentFeedback` & M1 Descriptor Alignment Requirement

#### Caller Topology
- **`asar-1.17` Desktop Client:** Contains **zero** references to `ReportAgentFeedback` across `proto.cjs`, `proto-cold.cjs`, `main-app.cjs`, `node-agent-coordinator/main.cjs`, and renderer bundles. Desktop clients exclusively invoke `GrokBotService/VoteGrokBotFeedback`.
- **`e4c9fc7-core.cjs` Host Backend (`createSandFeedbackReporter`, lines `640182-640198`):** Forwards settled feedback votes (`UP`, `DOWN`, `SUBMIT`) to `aiserver.v1.AiService/ReportAgentFeedback` with `source = SAND (3)` and `variant = PROMINENT (1)`.

#### Authoritative Binary Schema (`e4c9fc7-core.cjs:53060-53107, 237202-237207`)

Compact descriptor string in `e4c9fc7-core.cjs:53081`:
```text
ReportAgentFeedbackRequest|1 request_id 9|2 sentiment #0|3 categories 9*|4 comment 9?|5 canonical_model_name 9?|6 source #1?|7 variant #2?
```

| Field No | Proto Name | JSON Name | Wire / Scalar or Enum Type | Presence | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `request_id` | `requestId` | `string` (`T: 9`) | implicit proto3 | Correlated turn/generation `requestId` from `SandFeedbackTranscriptEntry.requestId`. |
| `2` | `sentiment` | `sentiment` | `enum ReportAgentFeedbackRequest.Sentiment` | implicit proto3 | `0 = UNSPECIFIED`, `1 = UP`, `2 = DOWN`, `3 = RETRACTED`. |
| `3` | `categories` | `categories` | `repeated string` (`T: 9`, `repeated: true`) | repeated | Selected feedback category tags. |
| `4` | `comment` | `comment` | `string` (`T: 9`) | `optional` (`opt: true`) | User free-text comment. |
| `5` | `canonical_model_name` | `canonicalModelName` | `string` (`T: 9`) | `optional` (`opt: true`) | Optional canonical model identifier for the rated turn. |
| `6` | `source` | `source` | `enum ReportAgentFeedbackRequest.Source` | `optional` (`opt: true`) | `0 = UNSPECIFIED`, `1 = IDE`, `2 = GLASS`, `3 = SAND`. |
| `7` | `variant` | `variant` | `enum ReportAgentFeedbackRequest.Variant` | `optional` (`opt: true`) | `0 = UNSPECIFIED`, `1 = PROMINENT`, `2 = INLINE`. |

`aiserver.v1.ReportAgentFeedbackResponse` is an empty message (`[]`, 0 fields).

> [!WARNING]
> **Mandatory M5 Descriptor Fix (`src/ogbs/proto/aiserver-v1-descriptors.ts:3183` & `tools/extract-117-protos.mjs`):**
> Because `asar-1.17` does not bundle `ReportAgentFeedbackRequest`, M1's `tools/extract-117-protos.mjs` injected a synthetic 5-field stub (`1: agent_id (string?)`, `2: entry_id (string?)`, `3: request_id (string?)`, `4: rating (int32?)`, `5: comment (string?)`).
> That stub has **incompatible protobuf wire types** on Field `2` (`Varint` enum `sentiment` vs stub `LengthDelimited` string `entry_id`) and Field `4` (`LengthDelimited` string `comment` vs stub `Varint` int32 `rating`), causing binary `application/proto` decoding of `e4c9fc7`'s `ReportAgentFeedbackRequest` to throw an invalid wire-type exception.
> During M5 implementation, `tools/extract-117-protos.mjs` and `src/ogbs/proto/aiserver-v1-descriptors.ts` **MUST** be updated to the exact 7-field `ReportAgentFeedbackRequest` schema and three nested enums (`ReportAgentFeedbackRequest_Sentiment`, `ReportAgentFeedbackRequest_Source`, `ReportAgentFeedbackRequest_Variant`) above.

---

## 2. Frontend UI Behavior (`asar-1.17`) & Dual User/Agent Reaction Flows

### 2.1 Desktop Message Bubble Emoji Tapback Component (`asar-1.17/dist/renderer/assets/`)

1. **Quick-Reaction Palette & Full Picker (`index.eager-platform-2-C-agkni6.js@895992, @940800-952200`):**
   - Hovering or opening the context menu on any message-family bubble (`entry.kind` in `"message" | "send-message" | "user-attachment"`, verified via `r0(e)` in `index.eager-app-1-CWloFoK6.js@83310`) exposes the `Add reaction` trigger (`WU` / `GU`).
   - Clicking opens `quick-reaction-row` (`wU`) pre-populated with the 5 default emojis:
     ```ts
     export const DEFAULT_QUICK_REACTION_EMOJIS = ["👍", "👎", "❤️", "😂", "🎉"] as const;
     ```
     plus a `More emoji` button that lazy-loads the searchable catalog (`chunk-EmojiPickerBody-BV20So4c.js` + `chunk-emoji-dataset-mqj7CWxb.js`).
2. **Reactor Identity Attribution (`index.eager-app-2-sXLeiStB.js@46446-51455, @59767`):**
   - Viewer ownership check: `r6(viewer) = viewer === undefined || (viewer.viewerOwnsChat ?? viewer.viewerIsOwner)`.
   - `isMine` check: `i6(by, viewer) = (by === "me" ? r6(viewer) : by === viewer?.viewerAuthId)`.
   - Outbound optimistic `reactor.by`: `"me"` (`SAND_REACTION_SELF`) when the viewer owns the conversation (`r6(viewer) === true`), or `viewer.viewerAuthId` (`principal.authId`) when a non-owner human reacts in a shared room.
   - Pill tooltip label resolution (`ab` + `o6`): resolves `isMine -> "You"`, else `reaction.name`, else `agentsById.get(reaction.by)?.name` (matching bot `agentId` in 1:1 or multi-bot rooms), else `"Bot"` (`by === "agent"`).
3. **Single-Slot-Per-Reactor Optimistic Reconciler (`reactionSends` in `index.eager-platform-1-DcSrUdKo.js@146500-153200` & `EU`/`DU` in `index.eager-platform-2-C-agkni6.js@942300`):**
   - Both the pill aggregator `EU(reactions, isMine)` and the optimistic state reducer `d_(entry, reactor, desiredEmoji)` enforce **at most one active reaction per reactor (`by`) on a given message**:
     - `u_(reactions, isMine)` scans `entry.reactions` and returns the last `r.emoji` matching `isMine(r.by)` (or `null`).
     - If the user taps the **same** emoji currently active for them (`current === tapped`), `desired = null`, and the client sends **one** `ReactToGrokBotMessage({ agentId, entryId, emoji: tapped, sessionId })` expecting `u_(echo.reactions, isMine) === null`.
     - If the user taps a **different** emoji while already having an active reaction (`current = "👍"`, `tapped = "❤️"`), `desired = "❤️"`, `d_` strips all existing `isMine(r.by)` entries and appends `{ emoji: "❤️", by }`, and the client sends **only one** `ReactToGrokBotMessage({ agentId, entryId, emoji: "❤️", sessionId })` expecting `u_(echo.reactions, isMine) === "❤️"`.
   - `reactionSends` arms a `10_000 ms` `reaction-send-echo-wait` timer (`p_ = 1e4`; `m_ = 3_000 ms` failed rollback wait; `h_ = 10_000 ms` `reaction-held-reread` with up to 6 `resyncEntry` re-reads) until `WatchGrokBotTranscripts` delivers an `updated` entry matching `expected`.

> [!IMPORTANT]
> **`1.17.0` Single-Slot Toggle-or-Replace Requirement vs. `0.18` `toggleReaction`:**
> In `0.18` (`e4c9fc7-core.cjs:690665`), `toggleReaction` only removed `(r.emoji === emoji && r.by === by)` without clearing prior emojis from the same `by`. Under `1.17.0`'s single-RPC switch (`"👍"` -> `"❤️"`) followed by removal of `"❤️"`, leaving `"👍"` in `entry.reactions` causes `u_(reactions, isMine)` to evaluate to `"👍"` instead of `null`, failing `reactionSends` echo verification for 10 seconds and snapping `"👍"` back onto the bubble as an unremovable ghost reaction.
> Therefore, `OpenGrokBotService` **MUST** implement **single-slot-per-reactor toggle-or-replace**:
> 1. Check whether the acting reactor already has `r.emoji === emoji`.
> 2. Filter out **all** existing reactions belonging to that reactor.
> 3. If step 1 was `false` (adding or switching emoji), append `{ emoji, by, ...(name ? { name } : {}) }`.
> 4. If the resulting array is empty, **delete** the `reactions` key from the JSON `body` object (`"reactions" in body === false`).

---

### 2.2 User Reaction Hidden Wake Prompt (`e4c9fc7-core.cjs:690696-690707, 742094-742115, 700701`)

When a human user **adds or switches to** an emoji (`isAddingOrSwitching === true`) on a **non-user** entry (`!isUserMessageEntry(before)` — e.g. an assistant `message` or `send-message`) in a **1:1 agent chat** (`!isGroupSession`):
1. `buildReactionWakePrompt({ entry, emoji })` formats a hidden system cue:
   ```text
   [The user reacted <emoji> to your message: "<quote_max_80_chars>". You don't need to reply; act on it only if it's useful (e.g. acknowledge, adjust, or continue).]
   ```
   where `<quote_max_80_chars>` collapses whitespace on `entry.content` (`kind === "message"`), `entry.message.content` (`kind === "send-message" && message.type === "text"`), or `entry.message.widget.prompt` (`message.type === "widget"`), truncating at 80 characters with `"…"` (or falling back to `entry.id` when empty).
2. In `OpenGrokBotService`, `ReactionsControllerOptions.enableReactionWakePrompt` (default `false` when an active turn is already running or in multi-bot rooms; opt-in `true` for idle 1:1 agents) dispatches `tm.boxHandoff.resumeWithHiddenPrompt(agentId, prompt, "resume_after_reaction_failed")` asynchronously (`void ...`) **after** the updated transcript row is committed and broadcast, never delaying `ReactToGrokBotMessageResponse`.

---

### 2.3 Agent `ReactToMessage` Tool Flow (Path A Native & Path B ACP MCP Bridge)

Verified from `e4c9fc7-core.cjs:692045-692048, 692979-693030, 694025-694039, 702406-702422, 709496-709577` and `src/ogbs/acp/acp-steer-coordinator.ts:90, 259`.

1. **Tool Definition (`SAND_REACT_TO_MESSAGE_TOOL_NAME = "ReactToMessage"`):**
   - Input JSON Schema:
     ```json
     {
       "type": "object",
       "properties": {
         "message_address": {
           "type": "string",
           "minLength": 1,
           "description": "The [t0u]-style address tag of the target message (or entryId). In 1:1 chats, only user messages; in multi-bot rooms, any user or other bot message."
         },
         "emoji": {
           "type": "string",
           "minLength": 1,
           "maxLength": 16,
           "description": "A single common Unicode emoji to react with, e.g. 👍, ❤️, 😂, 🎉, ✅."
         },
         "end_turn": {
           "type": "boolean",
           "description": "Optional. Set true when this reaction is your entire reply and no further tools or SendMessage calls are needed."
         }
       },
       "required": ["message_address", "emoji"],
       "additionalProperties": false
     }
     ```
   - Address Normalization & Resolution:
     - Native `e4c9fc7` `nextEntryId()` mints deterministic turn addresses matching `MESSAGE_ADDRESS_EXACT = /^t(?:\d+u(?:a\d+)?|(?:\d+|b)[as]\d+)$/` (`t0u`, `t1u` for user messages; `t1ua0` for user attachments; `t0a0` / `tba0` for assistant messages; `t0s0` / `tbs0` for `send-message` entries). Because LLMs frequently wrap the tag in brackets (e.g. `"[t0u]"`), `normalizeMessageAddress(raw)` strips optional surrounding `[...]` whitespace before lookup, and accepts either a valid `MESSAGE_ADDRESS_EXACT` address or an existing ledger `entryId`.
   - Target & Attribution Rules:
     - **1:1 Agent Turn (`TurnRuntime`, `e4c9fc7-core.cjs:694025`):** Target entry **MUST** satisfy `isUserMessageEntry(target)` (`(target.kind === "message" && target.role === "user") || target.kind === "user-attachment"`). Reacting to the agent's own assistant/`send-message` entries is rejected with an informative tool result string. `by` is set to `agentId` (fallback `"agent"` / `SAND_REACTION_AGENT`).
     - **Multi-Bot Room Turn (`GroupChatGlue.applyGroupMemberReaction`, `e4c9fc7-core.cjs:702406`):** Target entry in `roomSession` may be a user entry **or** another bot member's `send-message`, but **MUST NOT** be the reacting member's own message (`!(target.kind === "send-message" && target.author?.id === memberAgentId)`). `by` is set to `memberAgentId` (with optional `name: memberDisplayName`).
   - Tool Execution Return String:
     ```text
     Reacted <emoji> on <address>. (Reactions toggle: react the same emoji again to take it back.)
     ```
   - **Path A vs. Path B Wiring:**
     - **Path A (`SandAgentRunner`):** `createReactToMessageTool` invokes `d.react({ messageAddress, emoji })`, emitting transport update `{ type: "react-to-message", messageAddress, emoji }` into `TurnRuntime` / `GroupChatGlue`, which mutates `SandAgentDb` and flushes via `TranscriptEntryPublisher` -> `ServerTranscriptLedgerDb` -> `WatchGrokBotTranscriptsHub` (upgraded to `1.17.0` single-slot toggle-or-replace via `ReactionsController`).
     - **Path B (`AcpSandRunner` + `InternalMcpToolBridge`):** `ReactToMessage` is mounted in `buildTurnToolsetMcpTools` (already classified in `MUTATING_OR_SLOW_TOOL_NAMES` in `src/ogbs/acp/acp-steer-coordinator.ts:259` so `PreToolUse` drains pending user steers before reacting). Calling `ReactToMessage` over loopback MCP delegates to `ReactionsController.applyAgentReaction(...)` (and emits `{ type: "react-to-message", messageAddress, emoji }` when running under `TranscriptManager`).

---

### 2.4 Desktop Feedback Card Components (`asar-1.17/dist/renderer/assets/chunk-view-DT1znqyM.js`)

1. **Feature Gate Check:** `chunk-view-DT1znqyM.js@3457` checks `s("feedbackVotes", agentId)` (wired in `index.eager-platform-0-BxY9CWix.js@194939` to capability `transcript.voteFeedback`, which is unconditionally enabled for `temporal` agents).
2. **Standard Turn Feedback Prompt (`entry.kind === "feedback" && entry.type !== "meeting"`):**
   - When `entry.state === "prompt"`, component `M` renders `"What did you think of this reply?"` (`id: "q09Ig0"`) alongside thumbs-up (`action: "up"`) and thumbs-down (`action: "down"`) icon buttons (`E`).
   - On click, `M` optimistically sets `untilEntryLeaves` (`"voted"` for `"up"`, `"improve"` for `"down"`) and calls `voteFeedback({ agentId, entryId: entry.id, action, sessionId })`.
   - Once `entry.state` transitions to `"voted"` or `"improve"`, `1.17.0` renders `"Thanks for the feedback!"` (`id: "LvdLef"`). (Older/extended `improve` flows may subsequently send `GROK_BOT_FEEDBACK_ACTION_SUBMIT` with `categories` + `comment`, or `GROK_BOT_FEEDBACK_ACTION_REVERT` to return `state` to `"prompt"`.)
3. **Meeting / Voice-Call Feedback Card (`entry.kind === "feedback" && entry.type === "meeting"`):**
   - Component `O` delegates to `chunk-voice-call-feedback-card-cNVfS9Vi.js`, opening an inline comment tray on thumbs-up/down and calling `voteFeedback({ agentId, entryId: entry.id, action: "up" | "down", ...(comment ? { comment } : {}), sessionId })`.

---

## 3. `SandTranscriptEntry` JSON `body` Schemas & `updated_seq` Refresh Rules

### 3.1 `reactions` Property on Message-Family Entries

Verified from `asar-1.17/dist/node-agent-coordinator/main.cjs@284450-284515` (`QH` & `eV`) and `e4c9fc7-core.cjs:671235-671270, 690665`.

- **Permitted `entry_kind` (`body.kind`) Values:** `"message"`, `"send-message"`, `"user-attachment"`.
- **Coordinator Validator (`QH`):** Every element in `body.reactions` must be a plain JSON object where `typeof r.emoji === "string" && r.emoji.length > 0` and `typeof r.by === "string" && r.by.length > 0` (`ho(r, ["emoji", "by"])`). Invalid elements are stripped by `H_(e.reactions, QH)`.
- **Empty-Array Omission Invariant:** When an entry has zero reactions, the `"reactions"` property **MUST be omitted** from the serialized JSON `body` (never `"reactions": []`), matching both `e4c9fc7-core.cjs:742127` and `asar-1.17` `d_()` (`delete o.reactions`).

```ts
export const SAND_REACTION_SELF = "me" as const;
export const SAND_REACTION_AGENT = "agent" as const;

export interface SandMessageReaction {
  /** Non-empty trimmed Unicode emoji grapheme string (1..16 UTF-16 code units). */
  emoji: string;
  /**
   * Reactor key:
   * - `"me"` when the conversation owner reacts;
   * - `<principal.authId>` when a non-owner human collaborator reacts;
   * - `<agentId>` (or `"agent"` fallback) when an agent reacts via `ReactToMessage`.
   */
  by: string;
  /** Optional display name for tooltips when `by` is not in client `agentsById`. */
  name?: string;
}
```

#### Example A — User `message` Entry with Agent Reaction (`entry_kind: "message"`)
```json
{
  "id": "t0u",
  "kind": "message",
  "role": "user",
  "content": "Ship the release notes!",
  "clientNonce": "b5a1e8f0-4c3a-4b9e-9c1a-2f6d8e1a4b2c",
  "timestampMs": 1767139200000,
  "reactions": [
    { "emoji": "👍", "by": "agent_01JXYZ..." }
  ]
}
```

#### Example B — Assistant / Multi-Bot Room `send-message` Entry with Owner + Peer Bot Reactions (`entry_kind: "send-message"`)
```json
{
  "id": "t0s0",
  "kind": "send-message",
  "timestampMs": 1767139202000,
  "requestId": "turn_01JXYZ...",
  "streaming": false,
  "author": { "id": "agent_coder", "name": "Coder" },
  "message": { "type": "text", "content": "Release notes published." },
  "reactions": [
    { "emoji": "🎉", "by": "me" },
    { "emoji": "❤️", "by": "agent_reviewer", "name": "Reviewer" }
  ]
}
```

---

### 3.2 `feedback` Transcript Entry Schema & 4-Action State Machine

Verified from `e4c9fc7-core.cjs:640203-640246, 671262, 688835-688868` and `asar-1.17/dist/node-agent-coordinator/main.cjs@279624`.

- **`GrokBotTranscriptEntry` Envelope Fields:**
  - `entry_kind`: `"feedback"`
  - `entry_id`: `body.id` (conventionally `` `fb-${requestId}` ``; deduplicated per `(agent_id, session_id, generation)`).
- **Coordinator Validator (`main.cjs@279624`):**
  `typeof e.id === "string" && e.id.length > 0 && typeof e.requestId === "string" && (e.type !== "meeting" || typeof e.meetingId === "string") && (e.type !== "page" || typeof e.canvasId === "string")`.
  *(Note: `type === "page"` is filtered out of the chat timeline by `Tx` / `Gi`; standard turn feedback omits `type`; meeting feedback sets `type: "meeting"` + `meetingId`.)*

```ts
export type SandFeedbackEntryState = "prompt" | "improve" | "voted";
export type SandFeedbackSentiment = "up" | "down";

export interface SandFeedbackTranscriptEntry {
  id: string;
  kind: "feedback";
  requestId: string;
  state: SandFeedbackEntryState;
  /** Present when `state` is `"voted"` or `"improve"`; MUST be omitted when `state === "prompt"`. */
  sentiment?: SandFeedbackSentiment;
  type?: "meeting" | "page";
  meetingId?: string;
  canvasId?: string;
  timestampMs: number;
}
```

#### Example JSON `body` Lifecycle (`entry_kind: "feedback"`)
1. **Initial Prompt (`appendFeedbackPrompt`):**
   ```json
   {
     "id": "fb-turn_01JXYZ",
     "kind": "feedback",
     "requestId": "turn_01JXYZ",
     "state": "prompt",
     "timestampMs": 1767139205000
   }
   ```
2. **After `VoteGrokBotFeedback(action = GROK_BOT_FEEDBACK_ACTION_DOWN)`:**
   ```json
   {
     "id": "fb-turn_01JXYZ",
     "kind": "feedback",
     "requestId": "turn_01JXYZ",
     "state": "improve",
     "sentiment": "down",
     "timestampMs": 1767139205000
   }
   ```
3. **After `VoteGrokBotFeedback(action = GROK_BOT_FEEDBACK_ACTION_UP)` (or `SUBMIT` following `DOWN`):**
   ```json
   {
     "id": "fb-turn_01JXYZ",
     "kind": "feedback",
     "requestId": "turn_01JXYZ",
     "state": "voted",
     "sentiment": "up",
     "timestampMs": 1767139205000
   }
   ```

#### State Transition Table (`VoteGrokBotFeedbackRequest.action`)
| `GrokBotFeedbackAction` | Resulting `body.state` | Resulting `body.sentiment` | Recorded `FeedbackAuditRecord` (`ReportAgentFeedback` parity) |
| :--- | :--- | :--- | :--- |
| `GROK_BOT_FEEDBACK_ACTION_UP` (`1`) | `"voted"` | `"up"` | `{ requestId, sentiment: "UP", categories, comment?, source: "SAND", variant: "PROMINENT" }` |
| `GROK_BOT_FEEDBACK_ACTION_DOWN` (`2`) | `"improve"` *(or `"voted"` when `entry.type === "meeting"` with final submission, though `"improve"` also renders `"Thanks"` on non-meeting cards; keep `e4c9fc7` canonical `"improve"` for normal entries and `"voted"` when `entry.type === "meeting"`)* | `"down"` | `{ requestId, sentiment: "DOWN", categories, comment?, source: "SAND", variant: "PROMINENT" }` |
| `GROK_BOT_FEEDBACK_ACTION_SUBMIT` (`3`) | `"voted"` | `prev.sentiment ?? "down"` | `{ requestId, sentiment: prev.sentiment === "up" ? "UP" : "DOWN", categories, comment?, source: "SAND", variant: "PROMINENT" }` |
| `GROK_BOT_FEEDBACK_ACTION_REVERT` (`4`) | `"prompt"` | *omitted (`delete body.sentiment`)* | `{ requestId, sentiment: "RETRACTED", categories: [], source: "SAND", variant: "PROMINENT" }` |
| `GROK_BOT_FEEDBACK_ACTION_UNSPECIFIED` (`0`) | *rejected* | *unchanged* | Throws `ConnectRpcError.invalidArgument("VoteGrokBotFeedback requires a valid action")` |

---

### 3.3 `updated_seq` Real-Time Refresh & Dual-Store Consistency Rules

Verified directly from `Ue()` in `asar-1.17/dist/node-agent-coordinator/main.cjs@330950-331650`, `src/ogbs/transcript-watch/server-transcript-ledger-db.ts:993`, and `src/ogbs/transcript-watch/watch-transcripts-hub.ts:386`:

1. **Immutable `seq` & `entry_id`, Strictly Monotonic `updated_seq`:**
   - In `node-agent-coordinator/main.cjs` (`Ue`), `he = Fr(state, row.seq)` tracks the highest `updated_seq` seen for `row.seq`. Any incoming row with `row.updated_seq <= he` is **silently dropped**.
   - When `row.updated_seq > he` and `existingIdAtSeq === decodedBody.id` (or `row.seq < state.windowFloorSeq` for an older message scrolled above the initial tail window), `Ue` emits `{ type: "updated", entry: decodedBody, agentId }` to the renderer without disturbing scroll position or component keys, and `sSe` immediately settles `reactionSends.reconcile(...)` or re-renders the `feedback` entry (`["fb", e.id, e.state, e.sentiment ?? "", e.timestampMs ?? ""].join("|")` in `index.eager-app-2-sXLeiStB.js@643376`).
   - Therefore, every reaction or feedback mutation **MUST**:
     - Keep `seq`, `entry_kind`, `entry_id` (`body.id`), and `timestampMs` **strictly identical** to the existing row;
     - Commit through `ledgerDb.appendOrUpdateEntry({ agentId, sessionId: canonicalSessionId, generation, seq: existing.seq, entryId: existing.entryId, entryKind: existing.entryKind, body: nextBodyBytes, taskNumbers: existing.taskNumbers })`, which atomically allocates `nextUpdatedSeq = stream.last_updated_seq + 1` inside a SQLite transaction.
2. **Synchronous Commit Before Unary Response & Live `WatchGrokBotTranscripts` Fan-Out:**
   - `ledgerDb.appendOrUpdateEntry(...)` synchronously invokes `WatchGrokBotTranscriptsHub`'s `onMutation` listener, pushing a `GrokBotTranscriptWatchFrame { rows: { agent_id, generation, session_id: cursorAlias, entries: [updatedRecord], deletes: [] } }` to all subscribed clients while echoing each subscriber's requested `session_id` alias (`""` vs `"default"`).
   - Oversized Body Rule: if `nextBodyBytes.byteLength > subscriber.inlineBodyMaxBytes`, `WatchGrokBotTranscriptsHub` automatically omits `body`, sets `body_omitted = true`, and keeps `blob_hash = undefined` so `coordinator` `Ne()` re-fetches via `ListGrokBotTranscriptEntries({ before_seq: seq + 1, limit: 1 })`. Because the SQLite write commits **before** the unary `ReactToGrokBotMessage` / `VoteGrokBotFeedback` HTTP 200 returns, any client `resyncEntry` or reconnect catch-up (`after_updated_seq`) is guaranteed read-after-write consistency.
3. **Dual-Store (`SandAgentDb` + `ServerTranscriptLedgerDb`) Synchronization:**
   - When the target agent has a local `e4c9fc7` `SandAgentDb` session (`tm.sessions`), `SandAgentDb` (`session.db.updateTranscriptEntry(entryId, mutator)`, plus active in-memory transcript cache if `activeSession?.id === agentId`) **MUST** be mutated with the exact same pure transformation function **before** committing to `ServerTranscriptLedgerDb` (and draining/advancing `TranscriptEntryPublisher` for `agentId`).
   - This prevents a subsequent `TranscriptEntryPublisher` sweep, `ProtoPromptBuilder` turn read, or `RollBackGrokBotConversation` scan from reading stale pre-reaction / pre-vote JSON from `SandAgentDb` and overwriting `ServerTranscriptLedgerDb` with a higher `updated_seq`.
   - For ledger-only entries (e.g. standalone tests or synthetic feedback entries not mirrored in `SandAgentDb`), `ServerTranscriptLedgerDb` is mutated directly as the single source of truth.
4. **Per-`(agentId, entryId)` Serialization:**
   - Concurrent reaction toggles on the same `(agentId, canonicalSessionId)` are serialized through an in-process per-agent async mutex (or synchronous SQLite transaction read-modify-write) so rapid double-clicks cannot suffer lost-update races.

---

## 4. Single-Responsibility Edge Module: `src/ogbs/edge/reactions-controller.ts`

To keep `src/ogbs/edge/grokbot-service-adapter.ts` modular and free of cross-task merge conflicts in Milestone 5, all reaction, `ReactToMessage` agent-tool mutation, feedback voting, feedback prompt injection, and `AiService/ReportAgentFeedback` logic resides in a dedicated single-responsibility controller module: **`src/ogbs/edge/reactions-controller.ts`**.

### 4.1 Exact Exported TypeScript Signatures

```ts
import type { BridgeRegistrableTool } from "../acp/internal-mcp-tool-bridge.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import type { ConnectHandlerContext } from "../proto/connect-framing.ts";
import type {
  LedgerTranscriptEntryRecord,
  ServerTranscriptLedgerDb,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

export const SAND_REACTION_SELF = "me" as const;
export const SAND_REACTION_AGENT = "agent" as const;
export const SAND_REACT_TO_MESSAGE_TOOL_NAME = "ReactToMessage" as const;

export const REACTABLE_TRANSCRIPT_ENTRY_KINDS = Object.freeze([
  "message",
  "send-message",
  "user-attachment",
] as const);

export type ReactableTranscriptEntryKind = (typeof REACTABLE_TRANSCRIPT_ENTRY_KINDS)[number];

export interface SandMessageReaction {
  readonly emoji: string;
  readonly by: string;
  readonly name?: string;
}

export type SandFeedbackEntryState = "prompt" | "improve" | "voted";
export type SandFeedbackSentiment = "up" | "down";

export interface SandFeedbackTranscriptEntry {
  readonly id: string;
  readonly kind: "feedback";
  readonly requestId: string;
  readonly state: SandFeedbackEntryState;
  readonly sentiment?: SandFeedbackSentiment;
  readonly type?: "meeting" | "page";
  readonly meetingId?: string;
  readonly canvasId?: string;
  readonly timestampMs: number;
}

export interface FeedbackReportAuditRecord {
  readonly reportId: string;
  readonly userId: number;
  readonly authId: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  readonly entryId?: string;
  readonly requestId: string;
  readonly sentiment: "UNSPECIFIED" | "UP" | "DOWN" | "RETRACTED";
  readonly categories: readonly string[];
  readonly comment?: string;
  readonly canonicalModelName?: string;
  readonly source: "UNSPECIFIED" | "IDE" | "GLASS" | "SAND";
  readonly variant: "UNSPECIFIED" | "PROMINENT" | "INLINE";
  readonly recordedAtMs: number;
}

/**
 * Minimal unary route registrar matching `GrokBotServiceAdapter.createDispatcher()`'s `registerUnary`.
 */
export type RegisterConnectUnaryMethod = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { allowUnauthenticated?: boolean },
) => void;

export interface ReactionsControllerDeps {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub?: WatchGrokBotTranscriptsHub;
  readonly host?: BootedOpenSandHost;
  /**
   * Enforces tenant RBAC for `agentId` (throws `ConnectRpcError.permissionDenied` or `notFound`).
   * Also returns whether the caller is the primary owner of `agentId` (`true` -> `by = "me"`,
   * `false` -> `by = principal.authId`).
   */
  readonly assertAgentAccess: (
    agentId: string,
    principal: AuthenticatedPrincipal,
  ) => { isOwner: boolean } | void;
  /**
   * Optional hook to drain `TranscriptEntryPublisher` after mutating `SandAgentDb`
   * (wired to `GrokBotServiceAdapter.flushAgentPublisherDrained`).
   */
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  /**
   * Optional check returning `true` when `agentId` is a multi-bot room (`GROK_BOT_AGENT_KIND_ROOM`).
   */
  readonly isRoomAgent?: (agentId: string) => boolean;
  /**
   * When `true` (default `false`), adding a user reaction to an assistant message on an idle 1:1
   * agent triggers `e4c9fc7`'s hidden reaction wake prompt (`resumeWithHiddenPrompt`).
   */
  readonly enableReactionWakePrompt?: boolean;
  /** Optional sink notified whenever a `VoteGrokBotFeedback` or `ReportAgentFeedback` record is stored. */
  readonly onFeedbackReport?: (record: FeedbackReportAuditRecord) => void | Promise<void>;
  /** Optional deterministic clock for unit tests. */
  readonly now?: () => number;
  /** Cap on retained in-memory `FeedbackReportAuditRecord` entries (default `500`). */
  readonly maxAuditRecords?: number;
}

export interface ApplyAgentReactionInput {
  /** Target conversation ID (1:1 `agentId` or multi-bot `roomId`). */
  readonly conversationAgentId: string;
  /** Reacting bot's `agentId` (used for `reaction.by` and room self-reaction guard). */
  readonly actorAgentId: string;
  /** Optional reacting bot display name (populated onto `reaction.name` in multi-bot rooms). */
  readonly actorDisplayName?: string;
  /** `[t0u]`-style message address (with or without brackets) or exact `entryId`. */
  readonly messageAddress: string;
  /** Unicode emoji string (`1..16` UTF-16 code units after trimming). */
  readonly emoji: string;
  /** Optional session alias (`""` / `"default"`). */
  readonly sessionId?: string;
  /** Whether the turn is executing inside a multi-bot room (`false` = 1:1 user-entry-only rule). */
  readonly isGroupRoom?: boolean;
}

export type ApplyAgentReactionResult =
  | {
      readonly ok: true;
      readonly added: boolean;
      readonly entryId: string;
      readonly normalizedAddress: string;
      readonly emoji: string;
      readonly record: LedgerTranscriptEntryRecord;
      readonly toolResultText: string;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_address" | "invalid_emoji" | "entry_not_found" | "forbidden_target";
      readonly toolResultText: string;
    };

export interface AppendFeedbackPromptInput {
  readonly agentId: string;
  readonly requestId: string;
  readonly sessionId?: string;
  readonly entryId?: string;
  readonly type?: "meeting" | "page";
  readonly meetingId?: string;
  readonly canvasId?: string;
  readonly timestampMs?: number;
}

export interface BuildReactToMessageMcpToolOptions {
  readonly conversationAgentId: string;
  readonly actorAgentId: string;
  readonly actorDisplayName?: string;
  readonly sessionId?: string;
  readonly isGroupRoom?: boolean;
  readonly offerEndTurn?: boolean;
  readonly onEndTurnRequested?: () => void;
  readonly getBlockReason?: () => string | undefined;
}

export interface ReactionsController {
  /** Unary ConnectRPC handler for `aiserver.v1.GrokBotService/ReactToGrokBotMessage`. */
  handleReactToGrokBotMessage(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<{ refusal?: { failureCode: string; message: string } }>;

  /** Unary ConnectRPC handler for `aiserver.v1.GrokBotService/VoteGrokBotFeedback`. */
  handleVoteGrokBotFeedback(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<{ refusal?: { failureCode: string; message: string } }>;

  /** Unary ConnectRPC handler for `aiserver.v1.AiService/ReportAgentFeedback`. */
  handleReportAgentFeedback(
    req: unknown,
    principal: AuthenticatedPrincipal,
    ctx?: ConnectHandlerContext,
  ): Promise<Record<string, never>>;

  /**
   * Programmatic entry point for Agent `ReactToMessage` tool calls (both Path B `InternalMcpToolBridge`
   * and Path A transport hooks), enforcing 1:1 user-only vs. room non-self target rules and `1.17.0`
   * single-slot-per-reactor toggle-or-replace semantics.
   */
  applyAgentReaction(input: ApplyAgentReactionInput): Promise<ApplyAgentReactionResult>;

  /**
   * Builds a `BridgeRegistrableTool` (`name: "ReactToMessage"`) ready to be mounted in
   * `InternalMcpToolBridge` / `AcpSandRunner` per-turn toolsets.
   */
  createReactToMessageMcpTool(options: BuildReactToMessageMcpToolOptions): BridgeRegistrableTool;

  /**
   * Appends an initial `kind: "feedback"` (`state: "prompt"`, `id: fb-${requestId}`) entry into
   * `SandAgentDb` (when present) and `ServerTranscriptLedgerDb` (idempotent on `entryId`).
   */
  appendFeedbackPrompt(
    input: AppendFeedbackPromptInput,
  ): Promise<LedgerTranscriptEntryRecord | undefined>;

  /** Returns recorded feedback audit records (newest last) for diagnostics and E2E assertions. */
  listFeedbackAuditRecords(filter?: {
    agentId?: string;
    requestId?: string;
  }): readonly FeedbackReportAuditRecord[];
}

/**
 * Pure helper implementing `1.17.0` single-slot-per-reactor toggle-or-replace semantics.
 * Returns `undefined` when no reactions remain so callers omit `"reactions"` from JSON `body`.
 */
export function applySingleSlotReactionToggle(
  existing: readonly SandMessageReaction[] | undefined,
  input: {
    readonly emoji: string;
    readonly by: string;
    readonly name?: string;
    readonly matchesReactor?: (candidateBy: string) => boolean;
  },
): { readonly next: SandMessageReaction[] | undefined; readonly added: boolean };

/**
 * Strips optional surrounding `[...]` brackets and whitespace from an LLM-supplied message address.
 */
export function normalizeMessageAddress(rawAddress: string): string;

/**
 * Instantiates `ReactionsController` and registers:
 * - `aiserver.v1.GrokBotService/ReactToGrokBotMessage`
 * - `aiserver.v1.GrokBotService/VoteGrokBotFeedback`
 * - `aiserver.v1.AiService/ReportAgentFeedback`
 * onto the edge `registerUnary` router (overriding the generic `Report*` no-op fallback for `ReportAgentFeedback`).
 */
export function registerReactionsController(
  registerUnary: RegisterConnectUnaryMethod,
  deps: ReactionsControllerDeps,
): ReactionsController;
```

---

### 4.2 Validation, Error, and Refusal Semantics

| Endpoint / Operation | Condition | Response / Error Behavior |
| :--- | :--- | :--- |
| `ReactToGrokBotMessage` | Missing/blank `agent_id` or `entry_id` | `ConnectRpcError.invalidArgument(...)` (`HTTP 400`) |
| `ReactToGrokBotMessage` | `agent_id` owned by another user | `ConnectRpcError.permissionDenied(...)` (`HTTP 403`) |
| `ReactToGrokBotMessage` | Blank `emoji` (`emoji.trim().length === 0`) or `emoji.trim().length > 32` | `{ refusal: { failureCode: "invalid_emoji", message: "Emoji must be a non-empty emoji string" } }` |
| `ReactToGrokBotMessage` | `entry_id` not found in current `(agent_id, canonicalSessionId, generation)` | `{ refusal: { failureCode: "entry_not_found", message: "Target message entry was not found" } }` |
| `ReactToGrokBotMessage` | Target `entry_kind` not in `["message", "send-message", "user-attachment"]` | `{ refusal: { failureCode: "invalid_reaction_target", message: "Reactions are only supported on message entries" } }` |
| `ReactToGrokBotMessage` | Valid toggle / switch / remove | Commits updated JSON `body` (`updated_seq = last + 1`), broadcasts `rows` frame, returns `{}` (`refusal: undefined`) |
| `VoteGrokBotFeedback` | Missing/blank `agent_id`, `entry_id`, or `action === UNSPECIFIED (0)` | `ConnectRpcError.invalidArgument(...)` (`HTTP 400`) |
| `VoteGrokBotFeedback` | `agent_id` owned by another user | `ConnectRpcError.permissionDenied(...)` (`HTTP 403`) |
| `VoteGrokBotFeedback` | `entry_id` missing or `entry.kind !== "feedback"` | `{ refusal: { failureCode: "feedback_target_unavailable", message: "Feedback prompt is no longer available" } }` |
| `VoteGrokBotFeedback` | Valid `UP` / `DOWN` / `SUBMIT` / `REVERT` | Updates `state` + `sentiment`, commits `updated_seq = last + 1`, broadcasts `rows` frame, records `FeedbackReportAuditRecord`, returns `{}` |
| `AiService/ReportAgentFeedback` | Unauthenticated caller | `ConnectRpcError.unauthenticated(...)` (`HTTP 401`) |
| `AiService/ReportAgentFeedback` | Valid binary/JSON `ReportAgentFeedbackRequest` (`request_id`, `sentiment`, `categories`, `comment?`, `canonical_model_name?`, `source?`, `variant?`) | Appends `FeedbackReportAuditRecord` (zero outbound `cursor.sh` traffic), invokes `onFeedbackReport`, returns `{}` |

---

### 4.3 Downstream M5 Verification Checklist

1. **Binary Protobuf Round-Trip:** Encode/decode `ReactToGrokBotMessageRequest`, `VoteGrokBotFeedbackRequest` (all 4 `GrokBotFeedbackAction` values), and the 7-field `ReportAgentFeedbackRequest` (`Sentiment`, `Source.SAND`, `Variant.PROMINENT`) over `application/proto` and `application/connect+proto`.
2. **`1.17.0` Single-Slot Toggle & Emoji Switch:**
   - User reacts `"👍"` on `t0s0` -> `reactions: [{ emoji: "👍", by: "me" }]`, `updated_seq` increments, `seq` & `entry_id` unchanged.
   - User switches to `"❤️"` in one RPC -> `reactions: [{ emoji: "❤️", by: "me" }]` (`"👍"` replaced, not duplicated).
   - User clicks `"❤️"` again -> `"reactions"` key completely deleted from JSON `body`.
   - Agent reacts `"🎉"` alongside user `"❤️"` -> `reactions` holds both `{ emoji: "❤️", by: "me" }` and `{ emoji: "🎉", by: "<agentId>" }` without clobbering each other.
3. **Agent `ReactToMessage` Tool Guardrails:**
   - 1:1 agent reacts to `[t0u]` (`role: "user"`) -> succeeds; 1:1 agent attempts to react to `[t0s0]` (its own `send-message`) -> rejected cleanly without mutating ledger.
   - Multi-bot room member `bot_b` reacts to `[t0u]` (user) and `[t0s0]` (`author.id === "bot_a"`) -> succeeds with `by: "bot_b"`; `bot_b` attempts to react to its own `send-message` -> rejected.
4. **`VoteGrokBotFeedback` Lifecycle & Live `WatchGrokBotTranscripts` Push:**
   - `appendFeedbackPrompt` emits `id: "fb-<requestId>"`, `kind: "feedback"`, `state: "prompt"`.
   - `DOWN` -> `state: "improve", sentiment: "down"`; `SUBMIT` (`categories: ["inaccurate"], comment: "Missed edge case"`) -> `state: "voted", sentiment: "down"`, audit record persisted; `REVERT` -> `state: "prompt"`, `"sentiment" in body === false`; `UP` -> `state: "voted", sentiment: "up"`.
   - Voting on a non-existent or non-`feedback` entry returns `{ refusal: { failureCode: "feedback_target_unavailable", message: "Feedback prompt is no longer available" } }`.
