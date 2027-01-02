# M5 Approvals, Permissions, Drafts, and Secret Cards Protocol & Controller Specification

This specification defines the binary-verified ConnectRPC wire protocol, `SandTranscriptEntry` JSON `body` schemas, state-transition lifecycles, fail-closed security invariants, and the single-responsibility edge controller interface (`src/ogbs/edge/approvals-drafts-controller.ts` -> `registerApprovalsDraftsController`) for **permission approvals, outbound drafts, and secret-submission cards** in `OpenGrokBotService`.

---

## 1. Scope, Boundaries, and Ground-Truth Provenance

### 1.1 Subdomain Scope (`M5-R5`)

This specification covers **only** the six approval, permission, grant, draft, and secret card RPCs on `aiserver.v1.GrokBotService`:

1. **`ResolveGrokBotAutoReviewApproval`** — Resolves in-turn Auto-Review tool/command/MCP-elicitation approval cards (single card or batched group).
2. **`ResolveGrokBotLocalToolPermission`** — Resolves local-computer / desktop-MCP permission ask cards under `OpenGrokBotService`'s fail-closed Host-A isolation model.
3. **`ResolveGrokBotConnectorGrant`** — Resolves per-turn or standing MCP connector grant cards in 1:1 and multi-bot room conversations.
4. **`SendGrokBotDraft`** — Validates, dispatches, and settles outbound draft cards (`email`, `slack`, `meeting_chat`, `imessage`, `android_sms`) and server-tokenized rich-text X post drafts (`x_press_token`).
5. **`DiscardGrokBotDraft`** — Marks an unsent draft card `"discarded"` (or records an `x_press_token` discard).
6. **`SubmitGrokBotSecret`** — Validates, routes, and applies user-supplied secret values (`box-env`, `bot-secret`, `bot-plugin-variable`, `channel-credential`) without ever exposing plaintext values in transcript entries or model prompts.

**Explicit Non-Goals (Covered by Sibling Specs):**
- `UserForm` and `Widget` cards (`SubmitGrokBotUserForm`, `DismissGrokBotUserForm`, `RespondGrokBotWidget`, `DismissGrokBotWidget`) are out of scope for this document.
- Message emoji reactions and feedback votes (`ReactToGrokBotMessage`, `VoteGrokBotFeedback`) are out of scope for this document.

### 1.2 Verified Binary & Source Ground-Truths

Every field number, enum value, JSON property, failure code, and Connect error translation below is cross-verified against three sources:

1. **Protobuf Descriptors (`src/ogbs/proto/aiserver-v1-descriptors.ts`):** Extracted from Grok Bot `1.17.0` (`electron-main/proto.cjs`, `electron-main/proto-cold.cjs`, `node-agent-coordinator/main.cjs`).
2. **Desktop Client `1.17.0` (`asar-1.17`):**
   - `dist/electron-main/main-app.cjs` (`rrt` IPC-to-ConnectRPC bridge at offsets `2053244–2062900`; `Ji`, `ale`, `pvn`, `za` ConnectError/refusal translators at offsets `2039567–2049500`; `nvn`, `hvn`, `Svn`, `Lvn` request encoders).
   - `dist/node-agent-coordinator/main.cjs` (`is`, `Wh`, `nu`, `tu` `1.17.0` draft payload validators at offsets `31500–39200`; `gateway` IPC schemas at offsets `93371–107500`).
   - `dist/renderer/assets/index.eager-common-2-1hVkLBWx.js` (`Pr`, `Vr`, `zr`, `Kr`, `Jr` transcript entry JSON validators and normalizers at offsets `406500–411800`).
   - Renderer React card views:
     - `chunk-auto-review-approval-BVtGAQsa.js` & `chunk-view-CaJ7FYvq.js` (`auto-review-approval` single card, `mcp_elicitation` form, and group pager `allowAll` / `denyAll`),
     - `chunk-view-BAc6NjFg.js` (`local-tool-permission` & `desktopMcp` ask card),
     - `chunk-view-BoYc49RZ.js` (`connector-grant` card),
     - `chunk-view-BG0fehsc.js` (`secret-request` card),
     - `chunk-view-BF1TnKM3.js` (`slack-draft`), `chunk-view-DCeqC0cA.js` / `chunk-draft-send-error-63BmOJyb.js` (`email-draft`), `chunk-view-B_aCE53N.js` (`meeting-chat-draft`), `chunk-view-D_Pb7byK.js` (`imessage-draft`), `chunk-view-Bqq4R13q.js` (`android-sms-draft`), and `chunk-x-draft-card-DFC8gRUF.js` (`x-draft` `xPressToken`).
3. **Ported Host Core (`src/ported/e4c9fc7-core.cjs` & `src/ported/e4c9fc7-core.d.ts`):**
   - `src/shared/transcript/transcript.ts` (`lines 441173–441500`),
   - `src/host/extensions/auto-review/{sand-auto-review-awaiting,auto-review-service,extension}.ts` & `SandAutoReviewController` (`lines 577700–578345`),
   - `src/shared/permissions/local-tool-permission.ts` (`lines 442184–442250`) & `src/host/extensions/local-tool-permission/{local-tool-permission-controller,local-tool-permission-resolution,extension}.ts` (`lines 650876–651480`),
   - `src/host/extensions/messages-grants/extension.ts` (`lines 660825–660995`),
   - `src/shared/agents/grok-bot-secrets.ts` & `src/host/extensions/secrets/{secrets-service,extension}.ts` (`lines 666366–666805`),
   - `src/host/extensions/transcript/drafts/{draft-send-mcp-adapter,draft-sends}.ts` (`lines 688378–688710`, `701122–701600`),
   - `src/host/extensions/transcript/widget-responses.ts` (`submitSecret`, `collectUnansweredQuestionPrompts`, `settleStale*Card` at `lines 741180–742140`).

---

## 2. Northbound ConnectRPC Wire Schemas

All six methods are **Unary** RPCs on **`aiserver.v1.GrokBotService`** (`POST /aiserver.v1.GrokBotService/<MethodName>`), accepting `application/proto`, `application/json`, `application/connect+proto`, and `application/connect+json`, and requiring a valid `Authorization: Bearer <jwt>` owner session.

### 2.1 Shared `GrokBotHarnessRefusal` & Desktop `main-app.cjs` Error-Mapping Rules

#### `aiserver.v1.GrokBotHarnessRefusal`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `failure_code` | `failureCode` | `string` (`T: 9`) | scalar | Machine-readable domain refusal code (see table below) |
| `2` | `message` | `message` | `string` (`T: 9`) | scalar | Human-readable explanation shown in card error notes / tray alerts |

#### Verified Domain `failure_code` Constants & Client Error Translation (`main-app.cjs`)

In `asar-1.17/dist/electron-main/main-app.cjs` (`Ji`, `ale`, `pvn`, `za`), the desktop client translates server responses and `ConnectError` codes into renderer IPC `{ status: "refused", failureCode, message }` results according to strict per-method rules:

| RPC Method | Has `refusal` Field on Response? | Domain `failure_code` | How `OpenGrokBotService` MUST Signal Domain Refusal / Stale State |
| :--- | :--- | :--- | :--- |
| `ResolveGrokBotAutoReviewApproval` | **No** | `"auto-review/stale"` | Throw **`ConnectRpcError.notFound("The Auto-review request is stale, expired, or not authorized.")`** (`ConnectCode.NotFound`). `main-app.cjs` (`pvn.resolveAutoReviewApproval = "auto-review/stale"` inside `za()`) maps `Code.NotFound` to `{ status: "refused", failureCode: "auto-review/stale", message }`, causing the renderer to transition the card cleanly to `"expired"`. *(Never include `x-sand-unimplemented-scope: agent` metadata, which `za()` treats as `"unimplemented"`.)* |
| `ResolveGrokBotLocalToolPermission` | **Yes** (`no: 3`) | `"local-tool-permission/stale"` or `""` | Return HTTP 200 `{ dispatched: false, refusal: { failureCode: "local-tool-permission/stale", message: "That local-tool permission request is no longer waiting for an answer." } }` when unresolvable and not idempotently settled. |
| `ResolveGrokBotConnectorGrant` | **Yes** (`no: 3`) | `"connector-grant/stale"` | Return HTTP 200 `{ dispatched: false, refusal: { failureCode: "connector-grant/stale", message: "The connector grant request is stale, expired, or not authorized." } }` (also mapped by `za()` if `ConnectCode.NotFound` is thrown). |
| `SendGrokBotDraft` | **Yes** (`no: 2`) | `"draft-send/refused"` (or `accepted: false`) | Return `{ accepted: false }` for unverified/already-settled drafts (or `{ accepted: false, refusal: { failureCode, message } }` for explicit policy refusals). **Special rule for `x_press_token`:** when `x_press_token` is unrecognized, return `{ accepted: false }` **without** `refusal` so `chunk-x-draft-card-DFC8gRUF.js` invokes its built-in `useAskAgent` chat-prompt fallback. |
| `DiscardGrokBotDraft` | **Yes** (`no: 2`) | `"draft-discard/refused"` (or `accepted: false`) | Return `{ accepted: true }` when stamped `"discarded"`, or `{ accepted: false }` (without `refusal`) when already settled / unrecognized `x_press_token`. |
| `SubmitGrokBotSecret` | **Yes** (`no: 2`) | `"secret-request/save-refused"` / `"secret-request/save-unconfirmed"` | Return HTTP 200 `{ accepted: false, refusal: { failureCode: "secret-request/save-refused", message: "<reason>" } }`. In `main-app.cjs`, `ale(s.refusal)` forces `failureCode = "secret-request/save-refused"` and surfaces `s.refusal.message` directly inside the card's inline `saveError` alert (`za()` also maps `InvalidArgument` and `FailedPrecondition` to `ale`). |

---

### 2.2 `ResolveGrokBotAutoReviewApproval`

#### Enum `aiserver.v1.GrokBotAutoReviewApprovalResolution`
| Value | Proto Enum Name | Local Name | Client String (`nvn`) | Card Settled `approval.status` |
| :--- | :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_AUTO_REVIEW_APPROVAL_RESOLUTION_UNSPECIFIED` | `UNSPECIFIED` | — | Invalid (`ConnectCode.InvalidArgument`) |
| `1` | `GROK_BOT_AUTO_REVIEW_APPROVAL_RESOLUTION_APPROVED` | `APPROVED` | `"approved"` | `"approved"` |
| `2` | `GROK_BOT_AUTO_REVIEW_APPROVAL_RESOLUTION_DENIED` | `DENIED` | `"denied"` | `"denied"` |
| `3` | `GROK_BOT_AUTO_REVIEW_APPROVAL_RESOLUTION_ALWAYS` | `ALWAYS` | `"always"` | `"always"` |

#### `aiserver.v1.ResolveGrokBotAutoReviewApprovalRequest`
*(Note: Field tag `7` is intentionally absent in `1.17.0`.)*

| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent ID |
| `2` | `request_id` | `requestId` | `string` (`T: 9`) | scalar | Primary `approval.requestId` UUID |
| `3` | `resolution` | `resolution` | `enum GrokBotAutoReviewApprovalResolution` | enum | `APPROVED` (1), `DENIED` (2), or `ALWAYS` (3) |
| `4` | `approval_platform` | `approvalPlatform` | `string` (`T: 9`) | scalar | `"desktop"` \| `"ios"` \| `"android"` (defaults to `"desktop"` if empty) |
| `5` | `approved_command` | `approvedCommand` | `string` (`T: 9`) | `optional` | User-edited shell command override when `surface` permits command editing |
| `6` | `session_id` | `sessionId` | `string` (`T: 9`) | `optional` | Conversation session alias (normalized via `normalizeGrokBotSessionId`) |
| `8` | `mcp_elicitation_content` | `mcpElicitationContent` | `string` (`T: 9`) | `optional` | Serialized JSON answer payload when `approval.summaryCopy.kind === "mcp_elicitation"` |
| `9` | `apply_to_group` | `applyToGroup` | `bool` (`T: 8`) | `optional` | `true` when user clicked **Allow all** / **Deny all** in the group pager (`chunk-view-CaJ7FYvq.js`) |
| `10` | `group_request_ids` | `groupRequestIds` | `repeated string` (`T: 9`) | `repeated` | Full list of batched `approval.requestId`s to resolve atomically with `resolution` when `apply_to_group === true` |

#### `aiserver.v1.ResolveGrokBotAutoReviewApprovalResponse`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `dispatched` | `dispatched` | `bool` (`T: 8`) | scalar | `true` when resolved or idempotently settled |
| `2` | `workflow_id` | `workflowId` | `string` (`T: 9`) | `optional` | Optional active turn/workflow identifier |

---

### 2.3 `ResolveGrokBotLocalToolPermission`

#### Enum `aiserver.v1.GrokBotLocalToolPermissionCardResolution`
| Value | Proto Enum Name | Local Name | Client String (`hvn`) | Card Settled `ask.status` |
| :--- | :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_LOCAL_TOOL_PERMISSION_CARD_RESOLUTION_UNSPECIFIED` | `UNSPECIFIED` | — | Invalid (`ConnectCode.InvalidArgument`) |
| `1` | `GROK_BOT_LOCAL_TOOL_PERMISSION_CARD_RESOLUTION_ALLOW_ONCE` | `ALLOW_ONCE` | `"allow-once"` | `"allowed"` |
| `2` | `GROK_BOT_LOCAL_TOOL_PERMISSION_CARD_RESOLUTION_DENY` | `DENY` | `"deny"` | `"denied"` |
| `3` | `GROK_BOT_LOCAL_TOOL_PERMISSION_CARD_RESOLUTION_ALWAYS` | `ALWAYS` | `"always"` | `"always"` |
| `4` | `GROK_BOT_LOCAL_TOOL_PERMISSION_CARD_RESOLUTION_NEVER` | `NEVER` | `"never"` | `"never"` |

*(Companion capability ceiling enum: `aiserver.v1.LocalToolPermissionCeiling` — `0: UNSPECIFIED`, `1: NEVER`, `2: ASK`, `3: ALWAYS`.)*

#### `aiserver.v1.ResolveGrokBotLocalToolPermissionRequest`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent ID |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | scalar | `SandTranscriptEntry.id` containing the `local-tool-permission` card |
| `3` | `request_id` | `requestId` | `string` (`T: 9`) | scalar | `ask.requestId` (64-char hex or UUID) |
| `4` | `resolution` | `resolution` | `enum GrokBotLocalToolPermissionCardResolution` | enum | `ALLOW_ONCE` (1), `DENY` (2), `ALWAYS` (3), or `NEVER` (4) |
| `5` | `session_id` | `sessionId` | `string` (`T: 9`) | `optional` | Conversation session alias |

#### `aiserver.v1.ResolveGrokBotLocalToolPermissionResponse`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `dispatched` | `dispatched` | `bool` (`T: 8`) | scalar | `true` when resolved or idempotently settled |
| `2` | `workflow_id` | `workflowId` | `string` (`T: 9`) | `optional` | Optional turn/workflow identifier |
| `3` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | Set when `entry_id` / `request_id` is missing and unresolvable |

---

### 2.4 `ResolveGrokBotConnectorGrant`

#### Enum `aiserver.v1.GrokBotConnectorGrantResolution`
| Value | Proto Enum Name | Local Name | Client String (`Svn`) | Card Settled `ask.status` & `ask.remembered` |
| :--- | :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_UNSPECIFIED` | `UNSPECIFIED` | — | Invalid (`ConnectCode.InvalidArgument`) |
| `1` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_ALLOWED` | `ALLOWED` | `"allowed"` | `status: "allowed"` (one-turn grant; `remembered` omitted) |
| `2` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_SKIPPED` | `SKIPPED` | `"skipped"` | `status: "skipped"` (denies tool for this turn) |
| `3` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_ALWAYS_THIS_BOT` | `ALWAYS_THIS_BOT` | `"always_this_bot"` | `status: "allowed"`, `remembered: "this_bot"` |
| `4` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_ALWAYS_ALL_TEAM_BOTS` | `ALWAYS_ALL_TEAM_BOTS` | `"always_all_team_bots"` | `status: "allowed"`, `remembered: "all_team_bots"` |
| `5` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_ALLOW_IN_CHANNEL` | `ALLOW_IN_CHANNEL` | `"allow_in_channel"` | `status: "allowed"` (external channel one-turn / channel grant) |
| `6` | `GROK_BOT_CONNECTOR_GRANT_RESOLUTION_ALWAYS_THIS_ROOM` | `ALWAYS_THIS_ROOM` | `"always_this_room"` | `status: "allowed"`, `remembered: "this_room"` |

#### `aiserver.v1.ResolveGrokBotConnectorGrantRequest`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent or room ID (`answerAt.agentId` when `entry.targeted` is set) |
| `2` | `request_id` | `requestId` | `string` (`T: 9`) | scalar | `ask.requestId` |
| `3` | `resolution` | `resolution` | `enum GrokBotConnectorGrantResolution` | enum | Resolution `1..6` |
| `4` | `session_id` | `sessionId` | `string` (`T: 9`) | `optional` | Session alias (`answerAt.sessionId` in group chat) |
| `5` | `entry_id` | `entryId` | `string` (`T: 9`) | `optional` | `SandTranscriptEntry.id` of the `connector-grant` card |

#### `aiserver.v1.ResolveGrokBotConnectorGrantResponse`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `dispatched` | `dispatched` | `bool` (`T: 8`) | scalar | `true` when resolved or idempotently settled |
| `2` | `workflow_id` | `workflowId` | `string` (`T: 9`) | `optional` | Optional turn/workflow identifier |
| `3` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | `{ failureCode: "connector-grant/stale", message: "The connector grant request is stale, expired, or not authorized." }` |

---

### 2.5 `SendGrokBotDraft` and `DiscardGrokBotDraft`

#### `aiserver.v1.SendGrokBotDraftRequest`
*(Note: `oneof draft` spans tags `4`, `5`, `7`, `8`, `11`; non-oneof optional metadata occupies tags `6`, `9`, `10`.)*

| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent ID |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | scalar | `SandTranscriptEntry.id` of the draft card |
| `3` | `session_id` | `sessionId` | `string` (`T: 9`) | scalar | Conversation session alias |
| `4` | `email` | `email` | `GrokBotEmailDraft` | `oneof draft` | Email draft payload (matches `message.type === "email-draft"`) |
| `5` | `slack` | `slack` | `GrokBotSlackDraft` | `oneof draft` | Slack draft payload (matches `message.type === "slack-draft"`) |
| `6` | `shown_signature_html` | `shownSignatureHtml` | `string` (`T: 9`) | `optional` | HTML signature previewed to user on email draft card |
| `7` | `meeting_chat` | `meetingChat` | `GrokBotMeetingChatDraft` | `oneof draft` | Meeting chat draft payload (matches `message.type === "meeting-chat-draft"`) |
| `8` | `imessage` | `imessage` | `GrokBotIMessageDraft` | `oneof draft` | iMessage draft payload (matches `message.type === "imessage-draft"`) |
| `9` | `forward_shown` | `forwardShown` | `bool` (`T: 8`) | `optional` | Whether forwarded thread content was shown on the email card |
| `10` | `x_press_token` | `xPressToken` | `string` (`T: 9`) | `optional` | Server-issued press token for rich-text embedded X post draft (`oneof draft` is unset when `x_press_token` is used!) |
| `11` | `android_sms` | `androidSms` | `GrokBotAndroidSmsDraft` | `oneof draft` | Android SMS draft payload (matches `message.type === "android-sms-draft"`) |

#### Nested Draft Sub-Messages (`SendGrokBotDraftRequest.draft`)

1. **`aiserver.v1.GrokBotEmailDraft`** (and **`aiserver.v1.GrokBotMacMailSend`**):
   - `1: from` (`string`), `2: to` (`repeated string`), `3: cc` (`repeated string`), `4: subject` (`string`), `5: body` (`string`), `6: mac_mail` (`optional GrokBotMacMailSend { 1: machine_id (string), 2: approval_id (string) }`), `7: bcc` (`repeated string`).
2. **`aiserver.v1.GrokBotSlackDraft`**:
   - `1: workspace` (`optional string`), `2: target` (`string`), `3: thread` (`optional string`), `4: body` (`string`).
3. **`aiserver.v1.GrokBotMeetingChatDraft`**:
   - `1: meeting_id` (`string`), `2: meeting_title` (`optional string`), `3: body` (`string`), `4: mark_internal` (`bool`).
4. **`aiserver.v1.GrokBotIMessageDraft`**:
   - `1: to` (`optional string`), `2: chat_id` (`optional string`), `3: recipient_name` (`optional string`), `4: body` (`string`), `5: machine_id` (`string`), `6: approval_id` (`string`), `7: server_approved` (`bool`), `8: sent_externally` (`bool`).
5. **`aiserver.v1.GrokBotAndroidSmsDraft`**:
   - `1: to` (`string`), `2: recipient_name` (`optional string`), `3: body` (`string`), `4: machine_id` (`optional string`).

*(Companion enum `aiserver.v1.GrokBotDraftsCardOutcome`: `0: GROK_BOT_DRAFTS_CARD_OUTCOME_UNSPECIFIED`, `1: GROK_BOT_DRAFTS_CARD_OUTCOME_APPLIED`.)*

#### `aiserver.v1.DiscardGrokBotDraftRequest`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent ID |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | scalar | `SandTranscriptEntry.id` of the draft card |
| `3` | `session_id` | `sessionId` | `string` (`T: 9`) | scalar | Conversation session alias |
| `4` | `x_press_token` | `xPressToken` | `string` (`T: 9`) | `optional` | Optional press token when discarding an embedded X draft card |

#### `aiserver.v1.SendGrokBotDraftResponse` & `aiserver.v1.DiscardGrokBotDraftResponse`
Both responses share the identical field layout:

| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` (`T: 8`) | scalar | `true` when accepted/settled; `false` if already settled, missing verified route, or unrecognized `x_press_token` |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | Optional structured refusal (leave unset when returning `accepted: false` for `x_press_token` fallback) |

---

### 2.6 `SubmitGrokBotSecret` (and Companion Bot-Secret Vault Descriptors)

#### `aiserver.v1.SubmitGrokBotSecretRequest`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` (`T: 9`) | scalar | Target agent ID |
| `2` | `entry_id` | `entryId` | `string` (`T: 9`) | scalar | `SandTranscriptEntry.id` of the `secret-request` card |
| `3` | `value` | `value` | `string` (`T: 9`) | scalar | Raw secret value entered by user (**MUST NEVER** be logged or written to transcript JSON) |
| `4` | `session_id` | `sessionId` | `string` (`T: 9`) | scalar | Conversation session alias |

#### `aiserver.v1.SubmitGrokBotSecretResponse`
| Field No | Proto Name | JSON / TS Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` (`T: 8`) | scalar | `true` when secret was validated, stored, applied, and card marked `secretProvided: true` |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | `{ failureCode: "secret-request/save-refused", message: "<reason>" }` on validation or apply failure |

*(Companion bot-level secret CRUD descriptors in `aiserver-v1-descriptors.ts` sharing the per-bot secret store when `secretRequest.target.kind === "bot-secret"`):*
- `GrokBotSecret { 1: name (string), 2: description (string), 3: created_at_ms (int64), 4: updated_at_ms (int64) }`
- `ListGrokBotSecretsRequest { 1: id (string) }` -> `ListGrokBotSecretsResponse { 1: repeated GrokBotSecret secrets }`
- `PutGrokBotSecretRequest { 1: id (string), 2: name (string), 3: description (string), 4: value (string) }` -> `PutGrokBotSecretResponse { 1: GrokBotSecret secret }`
- `DeleteGrokBotSecretRequest { 1: id (string), 2: name (string) }` -> `DeleteGrokBotSecretResponse {}`

---

## 3. `SandTranscriptEntry` JSON `body` Schemas & `1.17.0` Renderer Invariants

### 3.1 Common Envelope Rules (`GrokBotTranscriptEntry` + `SandTranscriptEntry`)

All five card families are persisted as `GrokBotTranscriptEntry` rows in `ServerTranscriptLedgerDb` (and `SandAgentDb`) with:
- **`entry_kind`**: `"send-message"` (`no: 2`)
- **`entry_id`**: Stable UUID matching JSON `body.id` (`no: 6`)
- **`seq`**: Immutable creation sequence number within `(agent_id, canonical_session_id, generation)` (`no: 1`)
- **`updated_seq`**: Strictly increasing per-stream mutation sequence (`no: 5`); every status transition (`"pending" -> "approved"`, `undefined -> "sending" -> "sent"`, `secretProvided: true`, etc.) **MUST** update the entry in-place via `ledgerDb.appendOrUpdateEntry(...)` (preserving `seq` and `entry_id` while advancing `updated_seq`) so `WatchGrokBotTranscripts` pushes a live `rows` delta frame.
- **`blob_hash`**: **MUST** remain `undefined` (per oversized-body rule in `docs/spec-rpc-and-streaming.md` §3.3).

Verified against `Vr(e)` and `zr(e.targeted, e.message)` in `asar-1.17/dist/renderer/assets/index.eager-common-2-1hVkLBWx.js` (`offset 406700`):
1. Every entry JSON object **MUST** have `id: string` (non-empty), `kind: "send-message"`, `timestampMs: number` (finite `> 0`), and `message: { type: string, ... }`.
2. If `entry.targeted` is present (used in multi-bot rooms / shared sessions to bind who can answer a card and which member bot owns the turn), `zr` strictly requires **all four nested strings** or drops the entire entry:
   ```ts
   interface SandTargetedCardBinding {
     forUser: { authId: string; name: string };
     answerAt: { agentId: string; sessionId: string };
   }
   ```
3. Unread-badge suppression (`entryRaisesUnreadSignal` in `e4c9fc7-core.cjs:441492`): entries with `message.type === "auto-review-approval"` do not increment the passive chat unread badge; instead, pending approvals assert the `"auto-review"` awaiting badge (`Approval needed: <summary>`).

---

### 3.2 `auto-review-approval` Card (`ResolveGrokBotAutoReviewApproval`)

Renderer validator `Pr.get("auto-review-approval")` requires `isObject(entry.message.approval)`.

```ts
export type AutoReviewApprovalStatus =
  | "pending"
  | "approved"
  | "always"
  | "denied"
  | "expired";

export type AutoReviewSurface =
  | "host_shell"
  | "box_shell"
  | "mcp"
  | "computer"
  | "automation_write"
  | "cloud_agent"
  | "subagent_launch"
  | "bot_share"
  | (string & {});

export interface AutoReviewApprovalCardEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  requestId?: string;
  targeted?: SandTargetedCardBinding;
  actionContext?: Record<string, unknown>;
  message: {
    type: "auto-review-approval";
    approval: {
      requestId: string;                 // UUID matched by ResolveGrokBotAutoReviewApprovalRequest.request_id
      surface: AutoReviewSurface;
      summary: string;                   // <= 500 chars (default "Sensitive action")
      summaryCopy?: {                    // Structured UI variant selector (e.g. { kind: "mcp_elicitation", params: ... } | { kind: "phone_call", ... } | { kind: "sensitive_action" })
        kind: string;
        params?: Record<string, unknown>;
      };
      reason: string;                    // <= 500 chars (default "This action requires your approval.")
      reasonCopy?: { kind: string; params?: Record<string, unknown> };
      status: AutoReviewApprovalStatus;  // Initial: "pending"
      command?: string;                  // Optional shell/template command (<= 4000 chars); editable in UI when supported
      proposedRule?: string;             // Optional normalized rule string (<= 500 chars) enabling "Always allow"
      proposedRuleReplaces?: string;
      proposedRuleEvicts?: string;
      actionContext?: Record<string, unknown>;
    };
  };
}
```

---

### 3.3 `local-tool-permission` Card (`ResolveGrokBotLocalToolPermission`)

Renderer validator `Pr.get("local-tool-permission")` requires `isObject(entry.message.ask)`.

```ts
export type LocalToolPermissionCardStatus =
  | "pending"
  | "allowed"   // Settled from resolution ALLOW_ONCE (1)
  | "denied"    // Settled from resolution DENY (2)
  | "always"    // Settled from resolution ALWAYS (3)
  | "never"     // Settled from resolution NEVER (4)
  | "expired";  // Settled on 10-minute TTL, new turn start, or stranded startup sweep

export type SandLocalToolAction =
  | "run-command"
  | "send-input"
  | "read-file"
  | "list-directory"
  | "write-file"
  | "read-ai-tool-setup"
  | "read-messages"
  | "send-imessage"
  | "run-desktop-mcp"
  | "use-app";

export interface LocalToolPermissionCardEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  requestId?: string;
  targeted?: SandTargetedCardBinding;
  message: {
    type: "local-tool-permission";
    ask: {
      requestId: string;                 // 64-char hex / UUID
      action: SandLocalToolAction;
      target: string;                    // Command / path / app bundle / server target (<= 10000 chars)
      status: LocalToolPermissionCardStatus;
      machineId?: string;
      machineLabel?: string;
      targetKind?: string;
      description?: string;
      recipientName?: string;
      workingDirectory?: string;
      desktopMcp?: {
        kind: "connect" | "call_tool" | "read_resource";
        serverName: string;
        toolName?: string;
        scrubbedArgsJson?: string;
        uri?: string;
        transport?: "stdio" | "http";
      };
      standingGrant?:
        | { kind: "unavailable"; reason: "harness-cannot-persist" | string }
        | { kind: "offered"; recipient?: string };
    };
  };
}
```

---

### 3.4 `connector-grant` Card (`ResolveGrokBotConnectorGrant`)

Renderer validator `Pr.get("connector-grant")` requires `isObject(entry.message.ask)`. Verified against `chunk-view-BoYc49RZ.js`:

```ts
export type ConnectorGrantCardStatus =
  | "pending"
  | "allowed"   // Settled from ALLOWED, ALWAYS_THIS_BOT, ALWAYS_ALL_TEAM_BOTS, ALLOW_IN_CHANNEL, ALWAYS_THIS_ROOM
  | "skipped"   // Settled from SKIPPED
  | "expired";  // Settled on TTL, turn interruption, or startup sweep

export type ConnectorGrantRememberedScope =
  | "this_bot"
  | "all_team_bots"
  | "this_room";

export interface ConnectorGrantCardEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  requestId?: string;
  targeted?: SandTargetedCardBinding;
  message: {
    type: "connector-grant";
    ask: {
      requestId: string;
      serverName: string;                // Display label of the MCP connector (required by chunk-view-BoYc49RZ.js)
      serverId?: string;                 // Canonical MCP server identifier
      toolName?: string;                 // Requested MCP tool name
      status: ConnectorGrantCardStatus;  // Initial: "pending"
      standingScope?: "this_bot" | "this_room"; // Controls primary button in group chat ("always_this_bot" vs "always_this_room")
      remembered?: ConnectorGrantRememberedScope; // Populated when settled via ALWAYS_THIS_BOT / ALWAYS_ALL_TEAM_BOTS / ALWAYS_THIS_ROOM
      interrupted?: boolean;             // True if turn was interrupted before user answered
      interruptedBy?: { name: string };  // Optional actor name in shared/group conversations
    };
  };
}
```

---

### 3.5 Outbound Draft Cards & Embedded X Drafts (`SendGrokBotDraft`, `DiscardGrokBotDraft`)

#### 3.5.1 Five Top-Level `send-message` Draft Card Variants
Verified against `is(e)`, `Wh(e)`, `nu(e)`, and `tu(e)` in `asar-1.17/dist/node-agent-coordinator/main.cjs` (`offsets 31900–38900`) and `Jr[2]` in `index.eager-common-2-1hVkLBWx.js`:

```ts
export type DraftSendState =
  | "sending"        // Claimed in-flight send
  | "sent"           // Confirmed sent
  | "draft-created"  // Staged in remote mailbox, finishing send failed (do not auto-resend)
  | "unconfirmed"    // Connector timed out / crashed mid-send (outcome ambiguous)
  | "discarded";     // User clicked Discard

export type SandDraftMessagePayload =
  | {
      type: "email-draft";
      draft: {
        from: string;          // Normalizer Jr[2] defaults missing `from` to ""
        to: string[];
        cc?: string[];
        bcc?: string[];
        subject: string;
        body: string;
      };
    }
  | {
      type: "slack-draft";
      draft: {
        workspace?: string;
        target: string;
        thread?: string;
        body: string;
      };
    }
  | {
      type: "meeting-chat-draft";
      markInternal?: true;     // Validator requires `undefined` or literal `true`
      draft: {
        meetingId: string;
        meetingTitle?: string;
        body: string;
        privateTo?: string;
        recipientName?: string;
        conversation?: Array<{ fromBot: boolean; text: string }>;
      };
    }
  | {
      type: "imessage-draft";
      // Invariant in `is(e)` (node-agent-coordinator/main.cjs:38590):
      // - If `sentExternally === true`: MUST have `serverApproved: true`, `machineId: ""`, `approvalId: ""`, and `draft.chatId === undefined`.
      // - If `sentExternally === undefined`: MUST have non-empty `machineId` and non-empty `approvalId`.
      machineId: string;
      approvalId: string;
      serverApproved?: boolean;
      sentExternally?: true;
      draft:
        | {
            to: string;        // Non-empty; `chatId` MUST be undefined
            recipientName?: string;
            photoUrl?: string;
            photoBase64?: string;
            photoMimeType?: string;
            photoAlt?: string;
            body: string;
          }
        | {
            chatId: string;    // Non-empty; `to`, `recipientName`, and `photo*` MUST be undefined
            body: string;
          };
    }
  | {
      type: "android-sms-draft";
      machineId?: string;      // Non-empty string if present
      draft: {
        to: string;            // Non-empty phone/recipient handle
        recipientName?: string;
        body: string;
      };
    };

export interface DraftCardTranscriptEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  requestId?: string;
  draftSendState?: DraftSendState;       // Undefined while editable/unsent!
  draftRoute?: Record<string, unknown>;  // Internal MCP route metadata (providerIdentifier, mailbox/workspace, threadTs/replyToMessageId)
  draftRouteVerified?: Record<string, unknown>; // Verified account identity snapshot captured at draft creation
  wakeOutcomeUnseen?: boolean;           // True after terminal send/stage wake until next model checkpoint
  widgetSkipped?: boolean;               // Stamped true once discarded/unconfirmed summary is injected into a subsequent turn
  message: SandDraftMessagePayload;
}
```

#### 3.5.2 Rich-Text Embedded `x-draft` (`x_press_token`) Variant
Verified from `chunk-x-draft-card-DFC8gRUF.js` and `main-app.cjs:2061656`:
- X post/reply/DM drafts are rendered inside `entry.kind === "send-message"`, `entry.message.type === "text"`, `entry.message.cards[]` where a card item carries `pressToken?: string` and `state: "draft" | "sent" | "discarded" | "superseded"`.
- Clicking **Post/Send** invokes `SendGrokBotDraft({ agent_id, entry_id, session_id, x_press_token })` **with no `oneof draft` variant set**.
- Clicking **Discard** invokes `DiscardGrokBotDraft({ agent_id, entry_id, session_id, x_press_token })`.
- If `x_press_token` matches a server-registered press-token handler on `(agent_id, entry_id)`, the server executes/discards the card, updates the embedded card `state` (`"sent"` or `"discarded"`), and returns `{ accepted: true }`. If no server-side `x_press_token` handler is registered, the server **MUST** return `{ accepted: false }` (with `refusal: undefined`) so `chunk-x-draft-card-DFC8gRUF.js` seamlessly runs its client-side `useAskAgent` follow-up prompt fallback.

---

### 3.6 `secret-request` Card (`SubmitGrokBotSecret`)

Renderer validator `Pr.get("secret-request")` requires `isObject(entry.message.secretRequest)`. Normalizer `Jr[0]` (`index.eager-common-2-1hVkLBWx.js:410950`) backfills `platform: "box", field: name` if `target.kind === "box-env"` omits them; `OpenGrokBotService` **SHOULD** always emit all four fields on `box-env` targets (`boxEnvSecretTarget(name)` in `e4c9fc7-core.cjs:442276`).

```ts
export type SecretRequestTarget =
  | {
      kind: "box-env";
      name: string;        // Validated env var name (^[A-Z][A-Z0-9_]*$)
      platform: "box";
      field: string;       // Equal to `name`
    }
  | {
      kind: "bot-secret";
      name: string;        // Validated env var name stored on the bot
    }
  | {
      kind: "bot-plugin-variable";
      pluginId: string;
      key: string;
    }
  | {
      kind: "channel-credential";
      platform: string;    // e.g. "discord" | "slack" | "telegram"
      field: string;       // e.g. "token"
    };

export interface SecretRequestCardEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  requestId?: string;
  secretProvided?: boolean;    // Undefined while open; stamped `true` once secret is saved (NEVER contains the secret value!)
  wakeOutcomeUnseen?: boolean; // Stamped `true` upon completion until model step checkpoint
  replyTo?: string;
  message: {
    type: "secret-request";
    reply_to?: string;
    secretRequest: {
      label: string;           // Human-facing secret title (e.g. "STRIPE_API_KEY")
      description?: string;    // Optional helper copy explaining why the secret is needed
      target: SecretRequestTarget;
    };
  };
}
```

#### Mandatory Secret Name & Value Validation Rules (`grok-bot-secrets.ts`, `e4c9fc7-core.cjs:666366`)
For `target.kind === "box-env"` and `target.kind === "bot-secret"`:
1. **Secret Name (`validateGrokBotSecretName`):**
   - Length `1..128` chars, matching `/^[A-Z][A-Z0-9_]*$/`.
   - Must **not** be in `RESERVED_EXACT_NAMES`: `PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `PWD`, `DISPLAY`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`.
   - Must **not** start with `RESERVED_NAME_PREFIXES`: `LD_`, `CURSOR_`, `CLOUD_AGENT_`, `SAND_`.
   - Must **not** match `/CURSOR_SANDBOX/i`.
2. **Secret Value (`validateGrokBotSecretValue`):**
   - `trimmed = request.value.trim()`.
   - Must be non-empty (`trimmed.length >= 1`); for `box-env` / `bot-secret`, `trimmed.length >= 8` (`GROK_BOT_SECRET_VALUE_MIN_LENGTH = 8`) and `Buffer.byteLength(trimmed, "utf8") <= 4096` (`GROK_BOT_SECRET_VALUE_MAX_BYTES = 4096`).
   - Any validation failure returns `{ accepted: false, refusal: { failureCode: "secret-request/save-refused", message: "<specific validation message>" } }` and leaves `entry.secretProvided` unset so the user can retry on the same card.

---

## 4. State Machines, Turn Synchronization, and Security Policies

### 4.1 In-Turn Blocking Approvals (`AutoReview`, `LocalToolPermission`, `ConnectorGrant`)

```mermaid
stateDiagram-v2
    [*] --> Pending: Tool call suspended -> append "send-message" card (status="pending")
    Pending --> ApprovedOrAllowed: Resolve* RPC (APPROVED / ALLOW_ONCE / ALLOWED / ALLOW_IN_CHANNEL)
    Pending --> StandingAllowed: Resolve* RPC (ALWAYS / ALWAYS_THIS_BOT / ALWAYS_ALL_TEAM_BOTS / ALWAYS_THIS_ROOM)
    Pending --> DeniedOrSkipped: Resolve* RPC (DENY / DENIED / NEVER / SKIPPED)
    Pending --> Expired: TTL elapsed / InterruptGrokBotAgentRun / StartFresh / New user turn / Server restart sweep
    ApprovedOrAllowed --> [*]: Update entry in-place (updated_seq++) & resolve awaiting Promise
    StandingAllowed --> [*]: Persist standing rule + update entry in-place (updated_seq++) & resolve Promise
    DeniedOrSkipped --> [*]: Record turn-scoped refusal + update entry in-place (updated_seq++) & resolve Promise
    Expired --> [*]: Update entry in-place (status="expired", updated_seq++) & reject/abort waiter
```

#### Core Behavioral Invariants
1. **Idempotent Re-Submission & Stranded Card Healing:**
   - The controller maintains a bounded LRU set of recently settled `requestId`s (`256` for Auto-Review, `64` for Local-Tool-Permission, `128` for Connector-Grant).
   - If a client retries a `ResolveGrokBot*` RPC for an already-settled `requestId`, the controller returns `{ dispatched: true }` without error.
   - If `requestId` has no live in-memory waiter (e.g., after a process restart or turn crash) **and** the persisted transcript entry still has `status === "pending"`, the controller heals the stranded card in-place to `status: "expired"` (advancing `updated_seq`) and returns `{ dispatched: true }` (matching `AutoReviewService.resolveApproval` at `e4c9fc7-core.cjs:578168` and `resolveLocalToolPermissionAsk` at `e4c9fc7-core.cjs:651412`).
   - Only when `requestId` is neither live, remembered, nor healable on a pending entry does the controller emit `"auto-review/stale"` (`ConnectCode.NotFound`), `"local-tool-permission/stale"` (`refusal`), or `"connector-grant/stale"` (`refusal`).
2. **Batched Group Resolution (`apply_to_group === true` on `ResolveGrokBotAutoReviewApproval`):**
   - Collects target IDs `ids = group_request_ids.length > 0 ? group_request_ids : [request_id]`.
   - Resolves every live or pending card matching `id` in `ids` under `agent_id` with `resolution`, updating each card's `SandTranscriptEntry` in-place with its own strictly increasing `updated_seq`.
3. **Fail-Closed Host-A Isolation for `LocalToolPermission` & `MessagesGrants`:**
   - Per `docs/spec-sandbox-and-local-exec.md`, `OpenGrokBotService` **never** executes commands, file reads, Apple Messages queries, or stdio servers on Host-A or on the user's laptop (`local-exec-daemon` receives idle 0-request stubs, and `HostExtensions.LocalToolPermission` / `HostExtensions.MessagesGrants` default to offline deny stubs in `open-extension-registry.ts`).
   - `ResolveGrokBotLocalToolPermission` is nonetheless implemented in full on the northbound edge so that:
     1. Any `local-tool-permission` card persisted in an imported/replayed SQLite transcript or raised by an explicitly plugged `PendingApprovalCoordinator` transitions cleanly (`ALLOW_ONCE -> "allowed"`, `DENY -> "denied"`, `ALWAYS -> "always"`, `NEVER -> "never"`) with monotonic `updated_seq` broadcasts; and
     2. Resolving a card **never** enables Host-A shell/filesystem access.
4. **Multi-Bot Room Rules:**
   - During a group-room member turn (`groupMemberTurn === true`), `AutoReview` and `LocalToolPermission` set `approvalsResolvable = false` (matching `e4c9fc7-core.cjs:749622`) and fail closed immediately rather than posting owner-only host/shell approval cards into a shared room.
   - `ConnectorGrant` cards **are** supported in rooms using `entry.targeted = { forUser: { authId, name }, answerAt: { agentId: roomOrMemberId, sessionId } }` and `ask.standingScope = "this_room" | "this_bot"`, persisting room-scoped grants when resolved with `ALWAYS_THIS_ROOM` (6).

---

### 4.2 Outbound Draft State Machine (`SendGrokBotDraft`, `DiscardGrokBotDraft`)

```mermaid
stateDiagram-v2
    [*] --> Editable: Draft card appended (draftSendState = undefined)
    Editable --> Sending: SendGrokBotDraft -> atomic claim & persist edited draft + draftSendState="sending" (updated_seq++)
    Editable --> Discarded: DiscardGrokBotDraft -> persist draftSendState="discarded" (updated_seq++)
    Sending --> Sent: Connector send & finishing call succeed -> draftSendState="sent" + hidden wake prompt
    Sending --> DraftCreated: Staging succeeded, finishing send failed -> draftSendState="draft-created" + hidden wake prompt
    Sending --> Unconfirmed: Connector timeout / ambiguous transport error / server crash sweep -> draftSendState="unconfirmed" + hidden wake prompt
    Sending --> Editable: Pre-send route verification failed or needs-auth -> delete draftSendState (keep user edits, updated_seq++)
```

1. **Atomic Claim & Concurrency Guard (`inFlightSends`):**
   - `SendGrokBotDraft` and `DiscardGrokBotDraft` check `entry.kind === "send-message"` and `entry.draftSendState === undefined` (and ensure the `oneof draft` case matches `entry.message.type`: `email <-> "email-draft"`, `slack <-> "slack-draft"`, `meetingChat <-> "meeting-chat-draft"`, `imessage <-> "imessage-draft"`, `androidSms <-> "android-sms-draft"`).
   - If `entry.draftSendState !== undefined` or `(agentId, entryId)` is already in `inFlightSends`, return `{ accepted: false }` immediately (preventing double-sends).
2. **User Edits Persisted Before Dispatch:**
   - Before invoking `DraftSendExecutor`, the controller overwrites `entry.message.draft` with the user-edited fields from `SendGrokBotDraftRequest` (preserving original authored draft in memory for diffing `"as you wrote it"` vs. `"after editing it"` in `buildDraftSentPrompt`) and stamps `draftSendState: "sending"` (`updated_seq++`).
3. **Post-Send Model Wakeup vs. Passive Discard Context:**
   - Terminal `"sent"`, `"draft-created"`, and `"unconfirmed"` transitions stamp `wakeOutcomeUnseen: true` and dispatch the exact `<sent_draft>` hidden wake prompt (`buildDraftSentPrompt`, `e4c9fc7-core.cjs:701164`) via `TurnWakeDispatcher` (starting a hidden turn if idle, or enqueueing into `SteerQueue` if a turn is active).
   - `"discarded"` does **not** wake an idle agent immediately; instead, `draftSendState: "discarded"` remains on the entry and is summarized passively on the next user turn (`collectUnansweredQuestionPrompts` -> `widgetSkipped: true`).
4. **Startup Stranded-Send Sweep (`sweepStrandedCardsOnStartup`):**
   - On server startup, any persisted draft entry with `draftSendState === "sending"` that is not in `inFlightSends` is transitioned to `draftSendState: "unconfirmed"` (`updated_seq++`) so the UI never hangs in an infinite `"Sending..."` spinner and the model is warned not to blind-retry.

---

### 4.3 Secret Submission Lifecycle (`SubmitGrokBotSecret`)

```mermaid
flowchart TD
    A["SubmitGrokBotSecret(agent_id, entry_id, value, session_id)"] --> B{" Principal owns agent & entry is open secret-request (secretProvided !== true)? "}
    B -- "No (already secretProvided === true)" --> B1["Return { accepted: true } (idempotent)"]
    B -- "No (entry missing / wrong kind)" --> B2["Return { accepted: false, refusal: { failureCode: 'secret-request/save-refused', message: 'Secret request card not found.' } }"]
    B -- "Yes" --> C{"Validate trimmed value & target name (grok-bot-secrets.ts)"}
    C -- "Invalid" --> C1["Return { accepted: false, refusal: { failureCode: 'secret-request/save-refused', message } } (card stays open)"]
    C -- "Valid" --> D["Route via SecretTargetRouter (box-env -> SecretsService + RemoteWorkerSandBox.applyEnvironment; bot-secret -> BotSecretVault + worker env; plugin/channel -> scoped store)"]
    D -- "Store/Apply Failed" --> D1["Wake/steer agent with buildSecretSaveFailedAck(secretRequest, reason) & return { accepted: false, refusal: { failureCode: 'secret-request/save-refused', message } }"]
    D -- "Stored & Applied" --> E["Update entry in-place: { ...entry, secretProvided: true, wakeOutcomeUnseen: true } (updated_seq++)"]
    E --> F["Wake/steer agent with buildSecretProvidedAck(secretRequest) & return { accepted: true }"]
```

**Zero-Plaintext Invariants:**
1. `SubmitGrokBotSecretRequest.value` **MUST NEVER** appear in `SandTranscriptEntry`, `ServerTranscriptLedgerDb`, `SandAgentDb`, hidden wake prompts, structured logs, or error messages.
2. When `target.kind === "box-env"` or `"bot-secret"`, the secret is applied to the isolated worker sandbox environment (`SecretsService.setSecret` / `RemoteWorkerSandBox.applyEnvironment`, never `process.env` of Host-A!) and registered with the output redactor so accidental `echo` in sandbox `Shell` output is masked as `[REDACTED]`.

---

## 5. Single-Responsibility Controller Interface (`src/ogbs/edge/approvals-drafts-controller.ts`)

To maintain strict module boundaries in `src/ogbs/edge/` without bloating `grokbot-service-adapter.ts`, all six RPC handlers and their card-settlement / startup-sweep state machines are encapsulated in **`src/ogbs/edge/approvals-drafts-controller.ts`**, exporting **`registerApprovalsDraftsController`**.

### 5.1 Exported TypeScript Signatures

```ts
import type { AnyMessage } from "@bufbuild/protobuf";
import type {
  ConnectHandlerContext,
  ConnectRpcDispatcher,
} from "../proto/connect-framing.ts";
import type {
  LedgerTranscriptEntryRecord,
  ServerTranscriptLedgerDb,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { WatchGrokBotTranscriptsHub } from "../transcript-watch/watch-transcripts-hub.ts";
import type { AuthenticatedPrincipal, PkceAuthController } from "./pkce-auth-controller.ts";

/**
 * Matches `GrokBotServiceAdapter`'s internal `registerUnary` helper so the controller
 * can either mount onto an adapter registrar callback or directly onto a `ConnectRpcDispatcher`.
 */
export type GrokBotUnaryMethodRegistrar = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
) => void;

export type ApprovalsDraftsMountTarget =
  | GrokBotUnaryMethodRegistrar
  | {
      readonly dispatcher: Pick<ConnectRpcDispatcher, "unary">;
      readonly auth: Pick<PkceAuthController, "authenticateRequest">;
    };

export interface ResolvedAutoReviewDecision {
  readonly requestId: string;
  readonly approved: boolean;
  readonly resolution: "approved" | "denied" | "always";
  readonly approvalPlatform: string;
  readonly approvedCommand?: string;
  readonly mcpElicitationContent?: string;
  readonly proposedRule?: string;
  readonly resolvedAtMs: number;
}

export interface ResolvedLocalToolPermissionDecision {
  readonly requestId: string;
  readonly allowed: boolean;
  readonly resolution: "allow-once" | "deny" | "always" | "never";
  readonly settledStatus: "allowed" | "denied" | "always" | "never";
  readonly resolvedAtMs: number;
}

export interface ResolvedConnectorGrantDecision {
  readonly requestId: string;
  readonly allowed: boolean;
  readonly resolution:
    | "allowed"
    | "skipped"
    | "always_this_bot"
    | "always_all_team_bots"
    | "allow_in_channel"
    | "always_this_room";
  readonly settledStatus: "allowed" | "skipped";
  readonly remembered?: "this_bot" | "all_team_bots" | "this_room";
  readonly resolvedAtMs: number;
}

export type DraftExecutionOutcome =
  | { readonly outcome: "sent"; readonly outcomeSummary?: string; readonly workflowId?: string }
  | { readonly outcome: "draft-created"; readonly outcomeSummary: string; readonly errorDetail?: string }
  | { readonly outcome: "unconfirmed"; readonly errorDetail?: string }
  | {
      readonly outcome: "needs-auth";
      readonly serverName: string;
      readonly serverId?: string;
    }
  | { readonly outcome: "failed"; readonly errorMessage: string; readonly refusalCode?: string };

export interface DraftSendExecutor {
  executeDraftSend(args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly entryId: string;
    readonly draftCase: "email" | "slack" | "meetingChat" | "imessage" | "androidSms";
    readonly draftPayload: Record<string, unknown>;
    readonly entryBody: Record<string, unknown>;
    readonly macMail?: { readonly machineId: string; readonly approvalId: string };
    readonly shownSignatureHtml?: string;
    readonly forwardShown?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<DraftExecutionOutcome>;

  /**
   * Optional handler for rich-text embedded `x-draft` cards carrying `x_press_token`.
   * Returning `{ handled: false }` instructs the controller to reply `{ accepted: false }`
   * (no `refusal`) so the `1.17.0` renderer falls back to `useAskAgent`.
   */
  handleXPressToken?(args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly entryId: string;
    readonly xPressToken: string;
    readonly action: "send" | "discard";
  }): Promise<{ readonly handled: boolean }>;
}

export type SecretRouteResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly failureCode?: "secret-request/save-refused" | "secret-request/save-unconfirmed";
      readonly message: string;
    };

export interface SecretTargetRouter {
  routeSecret(args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly entryId: string;
    readonly label: string;
    readonly target:
      | { readonly kind: "box-env"; readonly name: string; readonly platform?: string; readonly field?: string }
      | { readonly kind: "bot-secret"; readonly name: string }
      | { readonly kind: "bot-plugin-variable"; readonly pluginId: string; readonly key: string }
      | { readonly kind: "channel-credential"; readonly platform: string; readonly field: string };
    readonly value: string;
    readonly principal: AuthenticatedPrincipal;
  }): Promise<SecretRouteResult>;
}

export interface TurnWakeDispatcher {
  /**
   * Delivers a hidden system/card-outcome wake prompt (e.g. `buildDraftSentPrompt`,
   * `buildSecretProvidedAck`, `buildSecretSaveFailedAck`) without creating a visible
   * user chat bubble: injects into `SteerQueue` if a turn is currently running on
   * `(agentId, sessionId)`, or starts a background continuation turn if idle.
   */
  dispatchHiddenWakePrompt(args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly hiddenPrompt: string;
    readonly reason:
      | "draft_sent"
      | "draft_staged"
      | "draft_unconfirmed"
      | "secret_provided"
      | "secret_save_failed";
    readonly wakeOutcomeEntryIds?: readonly string[];
  }): Promise<{ readonly workflowId?: string } | void>;
}

export interface TranscriptEntryStorePort {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub?: WatchGrokBotTranscriptsHub;
  /**
   * Optional hook to mirror entry updates into `e4c9fc7` `SandAgentDb`
   * (`session.db.updateTranscriptEntry`) when a host session DB exists for `agentId`.
   */
  mirrorEntryUpdateToHostDb?(args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly entryId: string;
    readonly updatedBody: Record<string, unknown>;
  }): Promise<void> | void;
}

export interface ApprovalsDraftsControllerDeps {
  readonly transcriptStore: TranscriptEntryStorePort;
  /**
   * Verifies that `principal` exists and is authorized to act on `agentId`
   * (throws `ConnectRpcError.notFound` or `ConnectRpcError.permissionDenied` on mismatch).
   */
  readonly assertAgentAccess: (
    agentId: string,
    principal: AuthenticatedPrincipal,
  ) => Promise<void> | void;
  /** Optional delegate to `e4c9fc7` `AutoReviewService.resolveApproval` when bound. */
  readonly hostAutoReviewResolver?: (args: {
    readonly agentId: string;
    readonly sessionId: string;
    readonly requestId: string;
    readonly resolution: "approved" | "denied" | "always";
    readonly approvalPlatform: string;
    readonly approvedCommand?: string;
    readonly mcpElicitationContent?: string;
  }) => Promise<boolean>;
  /** Optional persistence callback when user selects `ALWAYS` on an Auto-Review card with `proposedRule`. */
  readonly persistAutoReviewAlwaysRule?: (args: {
    readonly agentId: string;
    readonly proposedRule: string;
    readonly surface?: string;
  }) => Promise<void> | void;
  /** Optional persistence callback for standing connector grants (`ALWAYS_THIS_BOT`, `ALWAYS_ALL_TEAM_BOTS`, `ALWAYS_THIS_ROOM`). */
  readonly persistConnectorStandingGrant?: (args: {
    readonly agentId: string;
    readonly serverId?: string;
    readonly serverName: string;
    readonly scope: "this_bot" | "all_team_bots" | "this_room";
    readonly principal: AuthenticatedPrincipal;
  }) => Promise<void> | void;
  readonly draftExecutor?: DraftSendExecutor;
  readonly secretRouter: SecretTargetRouter;
  readonly turnWakeDispatcher?: TurnWakeDispatcher;
  readonly now?: () => number;
  readonly defaultApprovalTtlMs?: number;
}

export interface PendingCardRegistrationResult<TDecision> {
  readonly entryRecord: LedgerTranscriptEntryRecord;
  readonly waitForDecision: Promise<TDecision>;
  readonly cancel: (reason?: "interrupted" | "expired") => void;
}

export interface ApprovalsDraftsControllerHandle {
  /** Registers an in-turn Auto-Review card (`status: "pending"`) and awaits user resolution or TTL/abort. */
  requestAutoReviewApproval(args: {
    readonly agentId: string;
    readonly sessionId?: string;
    readonly entryId?: string;
    readonly requestId?: string;
    readonly surface: string;
    readonly summary: string;
    readonly summaryCopy?: { readonly kind: string; readonly params?: Record<string, unknown> };
    readonly reason: string;
    readonly command?: string;
    readonly proposedRule?: string;
    readonly targeted?: {
      readonly forUser: { readonly authId: string; readonly name: string };
      readonly answerAt: { readonly agentId: string; readonly sessionId: string };
    };
    readonly ttlMs?: number;
    readonly signal?: AbortSignal;
  }): PendingCardRegistrationResult<ResolvedAutoReviewDecision>;

  /** Registers an in-turn Connector-Grant ask card (`status: "pending"`) and awaits resolution or TTL/abort. */
  requestConnectorGrant(args: {
    readonly agentId: string;
    readonly sessionId?: string;
    readonly entryId?: string;
    readonly requestId?: string;
    readonly serverName: string;
    readonly serverId?: string;
    readonly toolName?: string;
    readonly standingScope?: "this_bot" | "this_room";
    readonly targeted?: {
      readonly forUser: { readonly authId: string; readonly name: string };
      readonly answerAt: { readonly agentId: string; readonly sessionId: string };
    };
    readonly ttlMs?: number;
    readonly signal?: AbortSignal;
  }): PendingCardRegistrationResult<ResolvedConnectorGrantDecision>;

  /** Registers a Local-Tool-Permission ask card (`status: "pending"`) when an external desktop-MCP ask coordinator is attached. */
  requestLocalToolPermission(args: {
    readonly agentId: string;
    readonly sessionId?: string;
    readonly entryId?: string;
    readonly requestId?: string;
    readonly action: string;
    readonly target: string;
    readonly description?: string;
    readonly machineId?: string;
    readonly machineLabel?: string;
    readonly desktopMcp?: Record<string, unknown>;
    readonly ttlMs?: number;
    readonly signal?: AbortSignal;
  }): PendingCardRegistrationResult<ResolvedLocalToolPermissionDecision>;

  /** Checks whether a standing connector grant has already been approved for `(agentId, serverId | serverName)`. */
  hasStandingConnectorGrant(args: {
    readonly agentId: string;
    readonly serverId?: string;
    readonly serverName: string;
  }): boolean;

  /** Expires all pending approval/permission/grant cards for `(agentId, sessionId)` on turn start, interrupt, or conversation reset. */
  expirePendingForAgent(
    agentId: string,
    options?: { readonly sessionId?: string; readonly interruptedBy?: { readonly name: string } },
  ): number;

  /**
   * Startup / recovery sweep across `agentIds`:
   * - Transitions any persisted `"pending"` `auto-review-approval`, `local-tool-permission`, or `connector-grant` card without a live waiter to `"expired"`.
   * - Transitions any persisted `"sending"` draft card without a live `inFlightSends` claim to `"unconfirmed"`.
   */
  sweepStrandedCards(agentIds: readonly string[]): number;

  /** Releases all in-memory timers and aborts any remaining pending waiters on server shutdown. */
  dispose(): void;
}

/**
 * Mounts the six M5 approval, permission, grant, draft, and secret unary RPC handlers onto
 * `aiserver.v1.GrokBotService` and returns the lifecycle coordination handle.
 */
export declare function registerApprovalsDraftsController(
  target: ApprovalsDraftsMountTarget,
  deps: ApprovalsDraftsControllerDeps,
): ApprovalsDraftsControllerHandle;
```

### 5.2 Method Registration Map (`registerApprovalsDraftsController`)

Calling `registerApprovalsDraftsController(target, deps)` registers exact handlers for:

| Service | Method Name | Request Descriptor | Response Descriptor |
| :--- | :--- | :--- | :--- |
| `aiserver.v1.GrokBotService` | `ResolveGrokBotAutoReviewApproval` | `ResolveGrokBotAutoReviewApprovalRequest` | `ResolveGrokBotAutoReviewApprovalResponse` |
| `aiserver.v1.GrokBotService` | `ResolveGrokBotLocalToolPermission` | `ResolveGrokBotLocalToolPermissionRequest` | `ResolveGrokBotLocalToolPermissionResponse` |
| `aiserver.v1.GrokBotService` | `ResolveGrokBotConnectorGrant` | `ResolveGrokBotConnectorGrantRequest` | `ResolveGrokBotConnectorGrantResponse` |
| `aiserver.v1.GrokBotService` | `SendGrokBotDraft` | `SendGrokBotDraftRequest` | `SendGrokBotDraftResponse` |
| `aiserver.v1.GrokBotService` | `DiscardGrokBotDraft` | `DiscardGrokBotDraftRequest` | `DiscardGrokBotDraftResponse` |
| `aiserver.v1.GrokBotService` | `SubmitGrokBotSecret` | `SubmitGrokBotSecretRequest` | `SubmitGrokBotSecretResponse` |

---

## 6. Verification Checklist for `M5-T1` Implementation

1. **Wire Compatibility:** Binary `application/proto` and `application/connect+proto` encode/decode round-trips succeed against `aiserver-v1-descriptors.ts` for all six RPCs (including skipped tag `7` on `ResolveGrokBotAutoReviewApprovalRequest` and non-contiguous `oneof draft` tags `4, 5, 7, 8, 11` on `SendGrokBotDraftRequest`).
2. **Stale Auto-Review Mapping:** Stale unresolvable `ResolveGrokBotAutoReviewApproval` calls return `ConnectCode.NotFound` (`"The Auto-review request is stale, expired, or not authorized."`) without `x-sand-unimplemented-scope`, matching `main-app.cjs` `za()` -> `failureCode: "auto-review/stale"`.
3. **In-Place `updated_seq` Monotonicity:** Every card resolution, draft send/discard state change, and `secretProvided: true` transition preserves `(seq, entry_id)` and strictly increments `updated_seq` on `WatchGrokBotTranscripts`.
4. **Zero Secret Leakage & Fail-Closed Host-A:** Plaintext secret values from `SubmitGrokBotSecret` never appear in transcript JSON, wake prompts, Host-A `process.env`, or logs, and `ResolveGrokBotLocalToolPermission` never permits execution on Host-A.
5. **X-Draft Fallback Preservation:** Unregistered `x_press_token` calls to `SendGrokBotDraft` / `DiscardGrokBotDraft` return `{ accepted: false }` with `refusal: undefined`.
