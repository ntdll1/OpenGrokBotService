# Interactive UserForm and Widget Cards Protocol & Controller Specification

This specification provides the binary-verified wire contract, `SandTranscriptEntry` JSON schemas, `Grok Bot 1.17.0` frontend validation rules, continuation-turn wakeup mechanics, and zero-conflict modular controller interface (`src/ogbs/edge/forms-widgets-controller.ts`) for **UserForm** and **Widget** interactive cards in `OpenGrokBotService`.

Every protobuf tag, JSON property, state transition, and error code in this document has been cross-verified against:
1. `src/ogbs/proto/aiserver-v1-descriptors.ts` (extracted from `Grok Bot 1.17.0` `proto.cjs` / `proto-cold.cjs`),
2. Unpacked `Grok Bot 1.17.0` desktop client bundles (`asar-1.17/dist/electron-main/main-app.cjs`, `asar-1.17/dist/node-agent-coordinator/main.cjs`, and `asar-1.17/dist/renderer/assets/*.js`), and
3. Ported host runtime `src/ported/e4c9fc7-core.cjs` (`send-message-shaping.ts`, `sand-widgets.ts`, `widget-answers.ts`, `widget-responses.ts`, `user-form-tool.ts`, `sand-user-form.ts`, `user-form-service.ts`, `user-form-responses.ts`, and `user-form-vault`).

> **Scope Boundary:** This document covers **UserForm** (`SubmitGrokBotUserForm`, `DismissGrokBotUserForm`) and **Widget** (`RespondGrokBotWidget`, `DismissGrokBotWidget`) only. Outbound drafts, secret requests, auto-review/local-tool/connector approvals, emoji reactions, and feedback votes are specified separately.

---

## 1. Runtime Activation & Feature Gates

For `Grok Bot 1.17.0` to render interactive `user-form` and `widget` cards and route user actions directly to `OpenGrokBotService` over ConnectRPC:

1. **Agent & Room Harness Mode:** All managed agents and multi-bot rooms advertise `harness: "temporal"` (`GROK_BOT_AGENT_HARNESS_TEMPORAL`). Verified in `index.eager-platform-1-DcSrUdKo.js` (`offset 1088400–1091200`), when `harnessOf(agentId) === "temporal"`, the client dispatches `RespondGrokBotWidget`, `DismissGrokBotWidget`, `SubmitGrokBotUserForm`, and `DismissGrokBotUserForm` directly to `SAND_BACKEND_URL` (`aiserver.v1.GrokBotService/*`) instead of routing through `:1340` box RPCs.
2. **Required Statsig Feature Gates (`AnalyticsService/BootstrapStatsig`):**
   - `sand_transcript_server_tail`: `true`
   - `sand_user_form`: `true`
   - `sand_widget_v0`: `true` (checked in `electron-main/main-app.cjs` @ `716154`)
3. **Canonical `session_id` Normalization:**
   Consistent with `ServerTranscriptLedgerDb` and `WatchGrokBotTranscriptsHub`, incoming `session_id` values `undefined`, `""`, and `"default"` normalize to canonical `""` in SQLite storage while preserving any non-default side-session ID verbatim.

---

## 2. Protobuf ConnectRPC Wire Contract (`aiserver.v1.GrokBotService`)

All four RPCs are **Unary** methods on `aiserver.v1.GrokBotService` supporting `application/proto`, `application/json`, `application/connect+proto`, and `application/connect+json`.

### 2.1 Shared Refusal & Enum Types

#### `aiserver.v1.GrokBotHarnessRefusal`
| Field No | Proto Name | JSON Name | Type | Presence | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `failure_code` | `failureCode` | `string` | implicit (`""`) | Machine-readable refusal code (e.g., `"user-form/refused"`, `"widget/refused"`) |
| `2` | `message` | `message` | `string` | implicit (`""`) | User-visible refusal explanation (clamped to 200 chars by `or()` in UserForm UI) |

#### `aiserver.v1.GrokBotDraftsCardOutcome`
| Number | Proto Enum Name | `localName` | Meaning |
| :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_DRAFTS_CARD_OUTCOME_UNSPECIFIED` | `UNSPECIFIED` | Standard widget selection (default) |
| `1` | `GROK_BOT_DRAFTS_CARD_OUTCOME_APPLIED` | `APPLIED` | Client applied an inline draft/rule mutation before reporting widget answer |

#### `aiserver.v1.GrokBotUserFormClientPlatform`
| Number | Proto Enum Name | `localName` | Client Source |
| :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_USER_FORM_CLIENT_PLATFORM_UNSPECIFIED` | `UNSPECIFIED` | Unset / unknown |
| `1` | `GROK_BOT_USER_FORM_CLIENT_PLATFORM_DESKTOP` | `DESKTOP` | Electron desktop (`1.17.0`) |
| `2` | `GROK_BOT_USER_FORM_CLIENT_PLATFORM_IOS` | `IOS` | iOS app |
| `3` | `GROK_BOT_USER_FORM_CLIENT_PLATFORM_ANDROID` | `ANDROID` | Android app |

#### `aiserver.v1.GrokBotUserFormDismissMode`
| Number | Proto Enum Name | `localName` | Behavior |
| :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_USER_FORM_DISMISS_MODE_UNSPECIFIED` | `UNSPECIFIED` | Treated identically to `DISMISSED` |
| `1` | `GROK_BOT_USER_FORM_DISMISS_MODE_DISMISSED` | `DISMISSED` | Stamps `formResolution: "dismissed"` and wakes agent with dismissal receipt |
| `2` | `GROK_BOT_USER_FORM_DISMISS_MODE_ESCALATED` | `ESCALATED` | Stamps `formResolution: "escalated"`, opens VNC/box handoff entry, parks agent |

#### `aiserver.v1.GrokBotUserFormVaultTarget`
| Number | Proto Enum Name | `localName` | Scope |
| :--- | :--- | :--- | :--- |
| `0` | `GROK_BOT_USER_FORM_VAULT_TARGET_UNSPECIFIED` | `UNSPECIFIED` | Default (`PERSONAL` when `save_to_vault === true`) |
| `1` | `GROK_BOT_USER_FORM_VAULT_TARGET_PERSONAL` | `PERSONAL` | Authenticated user's personal autofill vault |
| `2` | `GROK_BOT_USER_FORM_VAULT_TARGET_AGENT` | `AGENT` | Scoped to the specific `agent_id` |

---

### 2.2 Widget RPCs

#### `GrokBotService/RespondGrokBotWidget`
- **`RespondGrokBotWidgetRequest` (`aiserver.v1.RespondGrokBotWidgetRequest`):**

| Field No | Proto Name | JSON Name | Type | Presence | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` | implicit | Target 1:1 agent ID or room ID (required, non-empty) |
| `2` | `entry_id` | `entryId` | `string` | implicit | Target `GrokBotTranscriptEntry.entry_id` / `body.id` (required, non-empty) |
| `3` | `value` | `value` | `string` | implicit | Selected option value(s) or custom text; trimmed before validation |
| `4` | `session_id` | `sessionId` | `string` | implicit | Normalized via canonical session helper (`""` / `"default"` -> `""`) |
| `5` | `drafts_outcome` | `draftsOutcome` | `enum GrokBotDraftsCardOutcome` | implicit | Optional (`APPLIED` when client pre-applied a rule/draft card action) |
| `6` | `saved_card_id` | `savedCardId` | `string` | implicit | Optional saved payment/vault card identifier |
| `7` | `machine_id` | `machineId` | `string` | `optional` | Optional originating client machine ID |

- **`RespondGrokBotWidgetResponse` (`aiserver.v1.RespondGrokBotWidgetResponse`):**

| Field No | Proto Name | JSON Name | Type | Presence | Client Handling (`kZ` @ `index.eager-platform-1:1086210`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` | implicit | `true` when stamped & woken; `false` rolls back optimistic UI selection cleanly |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | When present, throws client refusal error and renders inline failure banner |

#### `GrokBotService/DismissGrokBotWidget`
- **`DismissGrokBotWidgetRequest` (`aiserver.v1.DismissGrokBotWidgetRequest`):**

| Field No | Proto Name | JSON Name | Type | Presence | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` | implicit | Target 1:1 agent ID or room ID (required, non-empty) |
| `2` | `entry_id` | `entryId` | `string` | implicit | Target widget entry ID (required, non-empty) |
| `3` | `session_id` | `sessionId` | `string` | implicit | Normalized via canonical session helper |

- **`DismissGrokBotWidgetResponse` (`aiserver.v1.DismissGrokBotWidgetResponse`):**

| Field No | Proto Name | JSON Name | Type | Presence | Client Handling (`kZ`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` | implicit | `true` when `widgetDismissed: true` is stamped; `false` rolls back optimistic dismiss |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | Optional structured refusal |

---

### 2.3 UserForm RPCs

#### `GrokBotService/SubmitGrokBotUserForm`
- **`SubmitGrokBotUserFormRequest` (`aiserver.v1.SubmitGrokBotUserFormRequest`):**

| Field No | Proto Name | JSON Name | Type | Presence | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` | implicit | Target 1:1 agent ID or room ID (required, non-empty) |
| `2` | `entry_id` | `entryId` | `string` | implicit | Target `user-form` entry ID (required, non-empty) |
| `3` | `values` | `values` | `map<string, string>` | map | Keyed by `UserFormField.id`; checkboxes serialize checked state as `"true"` / `"false"` |
| `4` | `session_id` | `sessionId` | `string` | implicit | Normalized via canonical session helper |
| `5` | `platform` | `platform` | `enum GrokBotUserFormClientPlatform` | implicit | Client platform (`DESKTOP`, `IOS`, `ANDROID`, `UNSPECIFIED`) |
| `6` | `save_to_vault` | `saveToVault` | `bool` | implicit | When `true`, persist eligible non-secret fields to vault |
| `7` | `vault_target` | `vaultTarget` | `enum GrokBotUserFormVaultTarget` | implicit | `PERSONAL` (default) or `AGENT` |

- **`SubmitGrokBotUserFormResponse` (`aiserver.v1.SubmitGrokBotUserFormResponse`):**

| Field No | Proto Name | JSON Name | Type | Presence | Client Handling (`main-app.cjs:2054022` & `platform-1:1088460`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` | implicit | **CRITICAL:** `true` = success; `false` (without `refusal`) throws `failure.code = "user-form/stale"`, cleanly transitioning card to muted `"Stale"` state without Sentry error! |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | When set (`failureCode: "user-form/refused"`), throws `failure.code = "user-form/refused"` and displays `refusal.message` inline on the form card |

#### `GrokBotService/DismissGrokBotUserForm`
- **`DismissGrokBotUserFormRequest` (`aiserver.v1.DismissGrokBotUserFormRequest`):**

| Field No | Proto Name | JSON Name | Type | Presence | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `agent_id` | `agentId` | `string` | implicit | Target 1:1 agent ID or room ID (required, non-empty) |
| `2` | `entry_id` | `entryId` | `string` | implicit | Target `user-form` entry ID (required, non-empty) |
| `3` | `mode` | `mode` | `enum GrokBotUserFormDismissMode` | implicit | `DISMISSED` (`1`, or `0` fallback) vs `ESCALATED` (`2`) |
| `4` | `session_id` | `sessionId` | `string` | implicit | Normalized via canonical session helper |
| `5` | `platform` | `platform` | `enum GrokBotUserFormClientPlatform` | implicit | Client platform |

- **`DismissGrokBotUserFormResponse` (`aiserver.v1.DismissGrokBotUserFormResponse`):**

| Field No | Proto Name | JSON Name | Type | Presence | Client Handling |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `1` | `accepted` | `accepted` | `bool` | implicit | `true` = success; `false` (without `refusal`) maps to `"user-form/stale"` |
| `2` | `refusal` | `refusal` | `GrokBotHarnessRefusal` | `optional` | Maps to `"user-form/refused"` inline error banner |

---

## 3. `SandTranscriptEntry` JSON `body` Schemas & `asar-1.17` Frontend Validation Rules

### 3.1 Ledger Envelope & Coordinator Validator Invariants

Both Widget and UserForm cards are stored in `ServerTranscriptLedgerDb` as `GrokBotTranscriptEntry` rows with **`entry_kind = "send-message"`**:

1. **Protobuf Row Fields (`GrokBotTranscriptEntry`):**
   - `seq` (`uint64`): Immutable creation index within `(agent_id, canonical_session_id, generation)`. Preserved across all in-place card state transitions.
   - `entry_kind` (`string`): MUST be `"send-message"`.
   - `entry_id` (`string`): MUST equal JSON `body.id` (e.g., `"t0s0"` or `"entry_..."`).
   - `updated_seq` (`uint64`): MUST strictly increase (`stream.last_updated_seq + 1`) on every state mutation (`respondedValue`, `widgetDismissed`, `widgetSkipped`, `formResolution`, `formFieldOutcomes`) so `WatchGrokBotTranscripts` immediately pushes a `rows` frame to connected desktop clients.
   - `blob_hash`: MUST remain `undefined` (`unset`), even if `body_omitted: true` on `WatchGrokBotTranscripts`.
2. **Coordinator Structural Validator (`CH` & `DH` in `node-agent-coordinator/main.cjs` @ `277050–277900`):**
   - `typeof entry.id === "string" && entry.id.length > 0`
   - `entry.kind === "send-message"`
   - `typeof entry.timestampMs === "number" && Number.isFinite(entry.timestampMs)` (required by `kV(entry)` @ `302050` for timeline visibility!)
   - `entry.message` MUST be a non-null plain object:
     - When `entry.message.type === "widget"`: `CH.get("widget") === ["widget", "object"]` -> `entry.message.widget` MUST be a non-null plain object (`!Array.isArray`).
     - When `entry.message.type === "user-form"`: `CH.get("user-form") === ["formRequest", "object"]` -> `entry.message.formRequest` MUST be a non-null plain object.
   - If `entry.targeted` is present, it MUST satisfy `{ forUser: { authId: string, name: string }, answerAt: { agentId: string, sessionId: string } }`; omit `targeted` for standard 1:1 and room cards.
3. **Hidden-Entry Prefix Trap (`Tx` in `node-agent-coordinator/main.cjs` @ `301430`):**
   - `Tx` hides any `user-form` entry where `entry.message.phoneCallQuestion === undefined && entry.id.startsWith("phone-call-question:")`. Never mint standard `user-form` entry IDs with the `"phone-call-question:"` prefix.
4. **Renderer Memoization Fingerprint (`index.eager-app-2-sXLeiStB.js` @ `642386`):**
   The React timeline row cache key hashes:
   `["sm", e.id, e.message.type, JSON.stringify(e.message), e.respondedValue ?? "", e.respondedValueEchoed === true ? "echoed" : "", e.widgetDismissed === true ? "dismissed" : "", e.secretProvided === true ? "provided" : "", e.formResolution ?? "", JSON.stringify(e.formFieldOutcomes), ..., e.timestampMs ?? "", e.replyTo ?? "", e.author?.id ?? ""]`.
   Mutating `respondedValue`, `respondedValueEchoed`, `widgetDismissed`, `formResolution`, or `formFieldOutcomes` at the **top level** of the `SandTranscriptEntry` JSON `body` (outside `entry.message`) is therefore guaranteed to bust the React row memo cache and re-render the card immediately on `WatchGrokBotTranscripts` update!

---

### 3.2 Widget Card JSON Schema & State Machine (`message.type === "widget"`)

Verified from `e4c9fc7-core.cjs` (`sand-widgets.ts` @ `L695558`, `widget-answers.ts` @ `L664985`, `widget-responses.ts` @ `L741180`) and `asar-1.17` (`chunk-view-BfjYkhVa.js`, `index.eager-platform-0-BxY9CWix.js` `L5`/`B5` @ `L439900`, `index.eager-app-0-CZ7JBCXW.js` `cR` @ `Ku`):

#### TypeScript / JSON Schema
```ts
export type SandWidgetActionStyle = "default" | "primary" | "danger";

export interface SandWidgetChoiceOption {
  /** Button/choice text shown to the user (trimmed, non-empty). */
  label: string;
  /** Value returned in RespondGrokBotWidgetRequest.value when picked; defaults to `label`. */
  value?: string;
  /** Optional secondary description rendered under the option label. */
  description?: string;
  /** Optional button emphasis style ("default" | "primary" | "danger"). */
  style?: SandWidgetActionStyle;
}

export interface SandWidgetStep {
  /** Step question title (trimmed, non-empty). */
  prompt: string;
  /** Optional helper subtitle. */
  helpText?: string;
  /** 1..6 selectable choices for this step. */
  options: SandWidgetChoiceOption[];
  /** Allow toggling multiple options in this step. */
  multiSelect?: boolean;
  /** Show free-text custom answer input in this step. */
  allowCustom?: boolean;
}

export interface SandWidgetPayload {
  /**
   * Primary question prompt.
   * CRITICAL (`cR` @ `index.eager-app-0`): MUST always be a non-empty `string`
   * (even when `steps` is used; set `prompt` to the overall title or `steps[0].prompt`),
   * otherwise `cR` never transitions the card to `{ kind: "resolved" }` or `{ kind: "dismissed" }`!
   */
  prompt: string;
  /** Optional helper text shown beneath `prompt`. */
  helpText?: string;
  /** 1..6 selectable options (required for single-step widgets; for multi-step widgets, mirror `steps[0].options` or provide non-empty array). */
  options: SandWidgetChoiceOption[];
  /** When true, user can select multiple options; submitted `value` joins normalized values with `"\n"`. */
  multiSelect?: boolean;
  /** When true, user can type a custom free-text response instead of picking a preset option. */
  allowCustom?: boolean;
  /**
   * When true, the widget auto-dismisses once a newer non-peer user message or newer answered/dismissed
   * widget appears after it in the same transcript scope. Default false/omitted (stays live).
   */
  dismissOnMoveOn?: boolean;
  /**
   * Optional 1.17.0 multi-step wizard (`L5(widget)` requires `Array.isArray(steps) && steps.length >= 2`
   * where every step has `typeof step.prompt === "string" && Array.isArray(step.options) && step.options.length > 0`).
   */
  steps?: SandWidgetStep[];
}

export interface SandWidgetTranscriptEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  streaming?: false;
  requestId?: string;
  replyTo?: string;
  /** Present in multi-bot rooms to identify which seated bot emitted the card. */
  author?: {
    id: string;
    name: string;
    avatarShape?: string;
    avatarColor?: string;
  };
  message: {
    type: "widget";
    widget: SandWidgetPayload;
    reply_to?: string;
  };

  // --- Lifecycle State Fields (mutated in-place with incremented `updated_seq`) ---
  /** Set when answered via `RespondGrokBotWidget`. Exact trimmed `value` string. */
  respondedValue?: string;
  /**
   * Set to `true` ONLY in multi-bot group rooms when answering the widget also appends
   * a visible user chat bubble to the room. Causes `cR()` to render `{ kind: "question" }`
   * instead of `{ kind: "resolved" }` so the user's answer is not shown twice.
   * MUST be omitted (`undefined`) in 1:1 agent chats!
   */
  respondedValueEchoed?: boolean;
  /** Set to `true` when dismissed via `DismissGrokBotWidget`. */
  widgetDismissed?: boolean;
  /** Optional flag indicating the widget was answered on another linked surface. */
  widgetAnsweredElsewhere?: boolean;
  /** Set to `true` when the user moves on to a subsequent turn without answering. */
  widgetSkipped?: boolean;
  /** Internal turn-checkpoint flag cleared once the continuation turn persists its first step. */
  wakeOutcomeUnseen?: boolean;
}
```

#### Client Answer Encoding Formats (`RespondGrokBotWidgetRequest.value`)
- **Single-select:** `option.value ?? option.label` (or trimmed custom text when `allowCustom === true`).
- **Multi-select (`multiSelect === true`):** Each picked value is normalized via `v.replace(/\s*\n\s*/g, " ").trim()` and joined with `"\n"` (`MULTI_SELECT_ANSWER_SEPARATOR`).
- **Multi-step (`steps.length >= 2`, `B5` in `index.eager-platform-0`):** Each step formats as `[step.prompt.replace(/\s+/g, " ").trim(), ...pickedValues].join("\n")`, and steps are joined with `"\n\n"`.

#### Widget State Transition Rules
1. **Pending (Initial):** `respondedValue === undefined && widgetDismissed !== true && widgetSkipped !== true`. Renderer `cR()` returns `{ kind: "card" }` (interactive option buttons active).
2. **Answered (`RespondGrokBotWidget`):**
   - Preconditions:
     - `value.trim().length > 0` (if empty after trim, return `{ accepted: false }`).
     - Entry exists, `entry.kind === "send-message"`, `entry.message.type === "widget"`, `entry.respondedValue == null`, and `entry.widgetDismissed !== true` (otherwise return `{ accepted: false }`).
     - **`dismissOnMoveOn` check (`e4c9fc7` `L742065`):** If `entry.message.widget.dismissOnMoveOn === true` and a newer human user message (`entry.kind === "message" && entry.role === "user" && entry.fromAgent == null`) or a newer answered/dismissed widget entry already exists at `seq > widgetSeq` in the same `(agent_id, canonical_session_id, generation)` stream, return `{ accepted: false }`.
   - Mutation:
     - **1:1 Agent:** `{ ...entry, respondedValue: trimmedValue, wakeOutcomeUnseen: true }` (remove `widgetSkipped` if present; omit `respondedValueEchoed`). `cR()` transitions to `{ kind: "resolved", prompt, answer: trimmedValue }`.
     - **Multi-Bot Room (`isGroupRoom === true`):** `{ ...entry, respondedValue: trimmedValue, respondedValueEchoed: true }` (remove `widgetSkipped` if present), and dispatch a visible user room message (`replyToId: entryId`) with `trimmedValue`.
3. **Dismissed (`DismissGrokBotWidget`):**
   - Preconditions: Entry exists, `entry.kind === "send-message"`, `entry.message.type === "widget"`, `entry.respondedValue == null`, and `entry.widgetDismissed !== true` (otherwise return `{ accepted: false }`).
   - Mutation: Strip `widgetSkipped` if present and stamp `{ ...rest, widgetDismissed: true }`. `cR()` transitions to `{ kind: "dismissed", prompt }`.
   - **No Immediate Wake:** Matching `e4c9fc7` (`L741760`), dismissing a widget does **not** trigger an LLM continuation turn.

---

### 3.3 UserForm Card JSON Schema & Two-Mode Bifurcation (`message.type === "user-form"`)

Verified from `e4c9fc7-core.cjs` (`user-form-tool.ts` @ `L682153`, `user-form-responses.ts` @ `L705780`) and `asar-1.17` (`chunk-view-CQ9sOumf.js`, `chunk-phone-call-send-card-DofJy-O9.js`, `index.eager-app-1-CWloFoK6.js` @ `1012250`, `index.eager-common-2-1hVkLBWx.js` @ `406452`):

#### TypeScript / JSON Schema
```ts
export type UserFormReason = "auth" | "checkout" | "profile" | "other";

export type UserFormFieldType =
  | "text"
  | "email"
  | "tel"
  | "password"
  | "otp"
  | "number"
  | "date"
  | "select"
  | "textarea"
  | "checkbox";

export interface UserFormFieldOption {
  label: string;
  value: string;
}

export interface UserFormFieldTarget {
  kind: "ref" | "selector" | "label";
  value: string;
}

export interface UserFormField {
  /** Unique field identifier within the form (1..64 chars). */
  id: string;
  /** Human-readable field label (1..120 chars). */
  label: string;
  /** Control input type. Note: `"password"` and `"otp"` are ALWAYS treated as secret! */
  type: UserFormFieldType;
  /** When true, Submit button stays disabled until non-empty (or `"true"` for checkbox). */
  required?: boolean;
  /** Optional input placeholder. */
  placeholder?: string;
  /** Optional initial prefill value supported by 1.17.0 (`Jt(form)` in `common-2`). */
  defaultValue?: string;
  /** Required when `type === "select"` (1..20 `{ label, value }` items). */
  options?: UserFormFieldOption[];
  /** Marks field as masked credential; always true effectively for `password` / `otp`. */
  secret?: boolean;
  /** Optional sandbox browser DOM target for Mode B write-only browser autofill. */
  target?: UserFormFieldTarget;
  /** Optional cross-site vault key (max 255 chars; non-secret fields only). */
  extraKey?: string;
}

export interface UserFormRequestPayload {
  /** Short card title (1..120 chars). */
  title: string;
  /**
   * 1-2 sentence explanation shown as card subtitle (`HX(form)`).
   * CRITICAL: MUST be a `string` (never `undefined`), because `dismissUserForm("escalated")`
   * calls `form.instruction.trim()`!
   */
  instruction: string;
  /** Semantic reason (`"auth" | "checkout" | "profile" | "other"`, default `"other"`). */
  reason: UserFormReason;
  /** Claimed destination domain for browser-targeted / secret forms (e.g. `"acme.com"`). */
  domain?: string;
  /** Optional allowed domain list in 1.17.0 secure-values cards. */
  domains?: string[];
  /** Verified live browser tab hostname captured during preflight, if any. */
  liveHost?: string;
  /** 1..8 form fields. */
  fields: UserFormField[];
  /** One-shot single-field Enter-submit flag for browser-targeted OTP/code forms. */
  submitAfterFill?: boolean;
  /** 1.17.0 explicit write-only secure-values mode flag (`Ke(form)` === `form.secureValues === true`). */
  secureValues?: boolean;
  /** Controls whether the "Save to vault" toggle is offered on login-shaped forms. */
  saveAvailable?: boolean;
}

export type UserFormResolution = "submitted" | "fill_failed" | "dismissed" | "escalated";

export interface UserFormFieldOutcome {
  id: string;
  filled: boolean;
  fillFailed?: boolean;
  /**
   * Populated ONLY in Mode A (non-secret, non-secureValues, target-less in-chat forms)
   * so `chunk-view-CQ9sOumf.js` (`Q(outcome)`) displays the submitted answers inside the
   * collapsed read-only `"Submitted"` card!
   * MUST NEVER be set for secret fields, `secureValues: true`, or browser-targeted fields!
   */
  submittedValue?: string;
  secureValueStorage?: "stored" | "replaced";
}

export interface SandUserFormTranscriptEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  streaming?: false;
  requestId?: string;
  replyTo?: string;
  author?: {
    id: string;
    name: string;
    avatarShape?: string;
    avatarColor?: string;
  };
  /** Stamped at creation time (`stampUserFormEntry`). */
  formRequestId?: string;
  message: {
    type: "user-form";
    formRequest: UserFormRequestPayload;
    reply_to?: string;
  };

  // --- Lifecycle State Fields (mutated in-place with incremented `updated_seq`) ---
  formResolution?: UserFormResolution;
  formFieldOutcomes?: UserFormFieldOutcome[];
  wakeOutcomeUnseen?: boolean;
  /**
   * INTENTIONALLY OMITTED (`undefined`) in `OpenGrokBotService`:
   * In `chunk-view-CQ9sOumf.js` (`offset 13200`), `u?.kind === "settled" && u.wakeDelivery === "pending"`
   * activates a client-side `user-form-wake-reconciliation` retry loop. Leaving `formSubmissionEffect`
   * `undefined` tells the client that wake delivery is handled directly by the server.
   */
  formSubmissionEffect?: undefined;
}
```

#### `Grok Bot 1.17.0` Two-Mode Bifurcation (`VX(form)` @ `index.eager-app-1:1012280`)
In `1.17.0`, the renderer classifies every `UserFormRequestPayload` via:
```ts
const isSecretField = (f: UserFormField): boolean =>
  f.secret === true || f.type === "password" || f.type === "otp";

const isInChatNonSecretForm = (form: UserFormRequestPayload): boolean =>
  form.secureValues !== true && !form.fields.some(isSecretField);
```
1. **Mode A — In-Chat Structured Input Form (`isInChatNonSecretForm(form) === true` and `!form.fields.some(f => f.target != null)`):**
   - **UI Rendering (`J === true` in `chunk-view-CQ9sOumf.js`):** Renders elevated in-chat form card while `formResolution == null`. Once `formResolution: "submitted"` is stamped, renders the collapsible `oi` card (`"Submitted"`) displaying each field's `submittedValue` from `formFieldOutcomes` in disabled read-only controls!
   - **Server Resolution & Continuation Prompt:**
     - `formFieldOutcomes`: For each `field` in `form.fields`, compute `raw = values[field.id]`, `filled = field.type === "checkbox" ? raw === "true" : (raw ?? "").trim().length > 0`, and emit `{ id: field.id, filled, ...(filled && raw !== undefined ? { submittedValue: raw } : {}) }`.
     - `formResolution`: `"submitted"`.
     - **Continuation Prompt:** Delivers the structured answers to the waking agent turn (Path A or Path B) so general non-secret structured forms collected in chat actually reach the model:
       ```text
       [The user submitted the form "<form.title>":
       - <field.label> (<field.id>): <formatted_value_or_(not provided)>
       ...]
       ```
2. **Mode B — Write-Only Secure / Browser-Targeted Form (`!isInChatNonSecretForm(form)` or `form.fields.some(f => f.target != null)`):**
   - **UI Rendering:** When `!isInChatNonSecretForm(form)` (`J === false`), `chunk-view-CQ9sOumf.js` renders the compact `ea` status badge card (`"Submitted"` / `"Fill failed"` / `"Dismissed"` / `"Handed to box"`). Even if `oi` is rendered (targeted non-secret fields), `Q(outcome)` renders masked dots (`"••••••••"`) whenever `filled === true && submittedValue === undefined`.
   - **Strict Write-Only Security Invariant:**
     - `submittedValue` MUST NEVER be populated on `formFieldOutcomes` in Mode B.
     - Submitted `values` MUST NEVER be logged or interpolated into the continuation prompt!
     - Targeted fields are dispatched to `BrowserFormFillerPort.fill(...)` (if configured; otherwise targeted fields yield `{ id: field.id, filled: false, fillFailed: true }` with `driver_unavailable`).
     - `formResolution` is `"fill_failed"` if `anyOutcome.fillFailed === true || fillResult.domainMismatch != null`, else `"submitted"`.
     - **Continuation Prompt:** Uses `e4c9fc7`'s status-only receipt (`buildUserFormSubmittedAck`, `L681980`), reporting only `filled into the page` / `FILL FAILED: <reason>` / `not filled` per field ID.

---

## 4. `e4c9fc7-core.cjs` Services vs. Multi-Tenant Server & `AcpSandRunner` Integration

### 4.1 Audit of Existing `e4c9fc7-core.cjs` Components

| Component | Location in `e4c9fc7-core.cjs` | Exact Signatures | Role & Caveats in `OpenGrokBotService` |
| :--- | :--- | :--- | :--- |
| `WidgetResponses` | `L741180–742107` (`tm.widgetResponses`) | `respondToWidget(entryId, value, agentId)`, `dismissWidget({ entryId, agentId })`, `collectUnansweredQuestionPrompts(session, opts)` | Uses `buildWidgetAnswerNote` (`[Answering your question <id>: "<quote>"]`) + `tm.sendPrompt(..., { appendUserMessage: false, offRecordMessageId: "widget:<entryId>", awaitTurn: false })`. **Caveat:** Calls `tm.sessions.ensureActionTarget(agentId)` (`tm.switchAgent`). |
| `UserFormResponses` | `L705780–706150` (`tm.userFormResponses`) | `submitUserForm({ entryId, values, agentId, platform })`, `dismissUserForm({ entryId, mode, agentId, platform })` | **Two Critical Caveats:** (1) Calls `tm.switchAgent(agentId)`; (2) `await this.wakeFormAuthor(...)` awaits `tm.boxHandoff.resumeWithHiddenPrompt(...)` which blocks until the entire LLM turn finishes AND calls `tm.turnRuntime.runAgentTurn` directly (bypassing `runTurn`!). |
| `UserFormService` | `L683343–683860` (`session` ext) | `start({ agentId, form })`, `fill(agentId, values, consentedHost, submitAfterFill)`, `end(agentId, requestId)` | Note: `sand_browser_driver_default` at `L680849` is `"/* [OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER] */"`. Without an external `BrowserFormFillerPort`, targeted fills return `driver_unavailable`. |
| `UserFormVaultService` | `L744124–744510` (`user-form-vault` ext) | `recordSuccessfulFill({ fields, values, outcomes, filledControls, formDomain? })` | Classifies savable non-secret fields (`"name" \| "email" \| "phone" \| "address" \| "extra"`). Note: `startUserFormVault` (`L744455`) speaks loopback ConnectRPC to `backend` unless backed by a local SQLite/JSON `FormsWidgetsVaultPort`. |

### 4.2 Four Architectural Pitfalls & Mandatory Server-Mode Solutions

1. **Pitfall 1 — Global `activeSession` Race in `ensureActionTarget` (`L694705`):**
   `e4c9fc7` was originally a single-window desktop host where `ensureActionTarget(agentId)` invokes `tm.switchAgent(agentId)`, swapping the global `inMemoryTranscript` singleton. In `OpenGrokBotService`, concurrent requests across multiple agents/users MUST NOT call `tm.switchAgent`.
   - **Solution:** `forms-widgets-controller.ts` mutates entries per-agent using `tm.sessions.leaseBackgroundSession(agentId)` (when `host` is attached) + `session.db.updateTranscriptEntry(entryId, mutator)` (updating the global `inMemoryTranscript` ONLY when `tm.sessions.activeSession?.id === agentId && tm.sessions.inMemoryTranscriptAgentId === agentId`), flushes `TranscriptEntryPublisher`, and ensures `ServerTranscriptLedgerDb.appendOrUpdateEntry(...)` commits the updated JSON `body` with strictly monotonic `updated_seq`. In standalone Wave-1 tests without `SandHost`, it mutates `ServerTranscriptLedgerDb` directly via the same atomic path.

2. **Pitfall 2 — Unary RPC Blocking & Missing `GrokBotAgentLiveState` on `resumeWithHiddenPrompt` (`L700733`):**
   `UserFormResponses.submitUserForm` / `dismissUserForm` `await`s `boxHandoff.resumeWithHiddenPrompt`, which (a) blocks the unary HTTP response for the entire 30–90s LLM turn and (b) invokes `tm.turnRuntime.runAgentTurn` directly, bypassing `GrokBotServiceAdapter`'s `__ogbsRunTurnTapped` hook on `tm.turnRuntime.runTurn` (`grokbot-service-adapter.ts:1648`) that emits `GrokBotAgentLiveState(is_running: true -> false)` and flushes streaming bubbles!
   - **Solution:** Always dispatch continuation wakes **asynchronously (`awaitTurn: false`)** after persisting the card resolution:
     - If an active 1:1 runner is currently mid-turn (`liveRunner?.steer`), deliver the wake prompt via `liveRunner.steer(wakePrompt, { messageId })`.
     - Otherwise, for 1:1 agents (both Path A `OpenAI` and Path B `AcpSandRunner`), call `tm.sendPrompt(wakePrompt, { agentId, ...(replyToId ? { replyToId } : {}), appendUserMessage: false, offRecordMessageId, awaitTurn: false })`! Because `sendPrompt` with `appendUserMessage: false` and `awaitTurn: false` goes through `SendPipeline -> tm.turnRuntime.runTurn`, it returns immediately (< 5 ms), appends **zero** duplicate user bubbles, and triggers the full `__ogbsRunTurnTapped` lifecycle (`agent_state: is_running = true`, streaming token frames, and guaranteed `finally` settlement) for both Path A and Path B!
     - For multi-bot rooms (`isGroupRoom === true`):
       - `RespondGrokBotWidget`: calls `tm.sendPrompt(trimmedValue, { agentId: roomId, replyToId: entryId, awaitTurn: false })` so the user's choice appears as a room reply and triggers `GroupChatOrchestrator`.
       - `SubmitGrokBotUserForm` / `DismissGrokBotUserForm`: dispatches an addressed hidden group turn to `entry.author?.id` (`groupChat.runGroupTurn` with `{ addressed: { memberId: authorId, hiddenPrompt: wakePrompt } }`) without blocking the unary RPC response.

3. **Pitfall 3 — TOCTOU Double-Submit Race:**
   Clicking Submit/Respond twice rapidly before the first mutation commits could wake two duplicate continuation turns.
   - **Solution:** Guard `(agentId, canonicalSessionId, entryId)` with an in-memory `Set<string>` mutex latch (`inFlightEntryKeys`) for the duration of the lookup-and-stamp critical section, returning `{ accepted: false }` immediately on concurrent duplicate attempts.

4. **Pitfall 4 — Path B (`InternalMcpToolBridge` & `AcpSandRunner`) Card Emission Normalization (Wave 2 Alignment Note):**
   Currently in M4 (`internal-mcp-tool-bridge.ts:905,1046` and `acp-sand-runner.ts:1186,1350`):
   - `SendMessage` MCP schema only lists `enum: ["text", "attachment", "card"]` and `AcpSandRunner.onSendMessage` hardcodes `type: "text"`. In Wave 2 integration, `SendMessage` / `SendToUser` MUST accept `type: "widget"` with `widget: SandWidgetPayload` and emit `{ type: "widget", widget }` verbatim onto `send-message`.
   - `RequestUserForm` MCP schema uses `description?: string` and `options?: string[]`, whereas `1.17.0` requires `instruction: string` (non-undefined!), `reason: UserFormReason` (default `"other"`), `fields[i].type` in the 10-literal `UserFormFieldType` union (default `"text"`), and `fields[i].options` as `Array<{ label: string; value: string }>` (normalizing bare `"opt"` strings to `{ label: "opt", value: "opt" }`). Providing a pure helper `normalizeIncomingUserFormPayload(raw)` inside `src/ogbs/edge/forms-widgets-controller.ts` allows both Wave-1 tests and Wave-2 `AcpSandRunner` to share the exact normalization logic with zero duplication.

---

## 5. Zero-Conflict Modular Interface Design (`src/ogbs/edge/forms-widgets-controller.ts`)

To guarantee **zero file conflicts in Wave 1** (neither editing `src/ogbs/edge/grokbot-service-adapter.ts` nor colliding with sibling M5 controllers) and **one-line mounting in Wave 2**, `src/ogbs/edge/forms-widgets-controller.ts` MUST expose the following self-contained TypeScript contract.

### 5.1 Exported TypeScript Signatures

```ts
import type { IncomingMessage } from "node:http";
import type {
  ConnectHandlerContext,
  ConnectRpcDispatcher,
  ConnectServerStreamHandler,
  ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";
import type { ServerTranscriptLedgerDb } from "../transcript-watch/server-transcript-ledger-db.ts";
import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";

/**
 * Mutable view of `ConnectRpcDispatcher` allowing multiple modular M5 controllers
 * to register disjoint RPC methods onto either a bare `{ unary: {} }` test harness
 * in Wave 1 or `GrokBotServiceAdapter.createDispatcher()` in Wave 2.
 */
export interface MutableConnectRpcDispatcher {
  readonly unary: Record<string, ConnectUnaryHandler>;
  readonly serverStream?: Record<string, ConnectServerStreamHandler>;
  readonly implementedReadMethods?: Set<string>;
}

export interface BrowserFormFillFieldInput {
  readonly field: UserFormField;
  readonly value: string;
}

export interface BrowserFormFillResult {
  readonly outcomes: ReadonlyArray<{
    readonly id: string;
    readonly filled: boolean;
    readonly fillFailed?: boolean;
  }>;
  readonly fillFailureKinds?: Readonly<Record<string, string>>;
  readonly domainMismatch?: { readonly liveHost?: string; readonly phase?: "prefill" | "mid_fill" };
  readonly submit?: { readonly attempted: boolean; readonly succeeded?: boolean };
}

/** Optional port for Mode B sandbox browser DOM autofill (decoupled from stripped e4c9fc7 driver). */
export interface BrowserFormFillerPort {
  fill(params: {
    readonly agentId: string;
    readonly values: ReadonlyArray<BrowserFormFillFieldInput>;
    readonly consentedHost?: string;
    readonly submitAfterFill: boolean;
  }): Promise<BrowserFormFillResult>;
}

export interface VaultSavedEntry {
  readonly scope: "personal" | "agent";
  readonly ownerUserId: string;
  readonly agentId?: string;
  readonly fieldId: string;
  readonly label: string;
  readonly kind: "name" | "email" | "phone" | "address" | "extra";
  readonly extraKey?: string;
  readonly value: string;
  readonly originHost?: string;
  readonly updatedAtMs: number;
}

/** Optional port persisting `save_to_vault: true` non-secret fields. */
export interface FormsWidgetsVaultPort {
  saveSubmittedFields(entries: ReadonlyArray<VaultSavedEntry>): Promise<void> | void;
}

export interface ContinuationWakeRequest {
  readonly kind: "widget-answer" | "user-form-submit" | "user-form-dismiss" | "user-form-escalate";
  readonly agentId: string;
  readonly sessionId: string;
  readonly entryId: string;
  readonly prompt: string;
  /** True when `agentId` is a multi-bot room (`GROK_BOT_AGENT_KIND_ROOM`). */
  readonly isGroupRoom: boolean;
  /** For room `widget-answer`, appends a visible user reply bubble; false for hidden wakes. */
  readonly appendVisibleUserMessage: boolean;
  readonly replyToId?: string;
  readonly offRecordMessageId?: string;
  /** For room `user-form-*` wakes, addresses the specific seated bot that authored the form. */
  readonly addressedMemberAgentId?: string;
}

/**
 * Pluggable wake port:
 * - In Wave 1 unit tests, tests can pass a spy/mock `wakePort` OR attach a real `BootedOpenSandHost`.
 * - When omitted and `host` is provided, defaults to the non-blocking `SandHost` wake adapter
 *   (`liveRunner.steer` if running, else `tm.sendPrompt(..., { appendUserMessage, offRecordMessageId, awaitTurn: false })`).
 */
export interface FormsWidgetsTurnWakePort {
  dispatchWake(req: ContinuationWakeRequest): Promise<void> | void;
}

export interface FormsWidgetsControllerDeps {
  /** Ledger DB holding canonical `GrokBotTranscriptEntry` rows (`seq`, `updated_seq`, JSON `body`). */
  readonly ledgerDb: ServerTranscriptLedgerDb;
  /**
   * Request authenticator (`PkceAuthController.authenticateRequest` compatible).
   * Rejects unauthenticated calls with `ConnectRpcError.unauthenticated(...)`.
   */
  readonly authenticateRequest: (req: IncomingMessage) => AuthenticatedPrincipal | undefined;
  /**
   * Multi-tenant agent/room ownership & existence guard.
   * MUST throw `ConnectRpcError.notFound` if `agentId` does not exist, or
   * `ConnectRpcError.permissionDenied` if `principal` does not own `agentId`.
   * May optionally return `{ isGroupRoom?: boolean }`.
   */
  readonly authorizeAgentAccess: (
    agentId: string,
    principal: AuthenticatedPrincipal,
  ) => Promise<{ readonly isGroupRoom?: boolean } | void> | { readonly isGroupRoom?: boolean } | void;
  /** Optional booted `e4c9fc7` `SandHost` for dual-writing `SandAgentDb` and default turn waking. */
  readonly host?: BootedOpenSandHost;
  /** Optional hook invoked after `SandHost` DB writes (e.g. `GrokBotServiceAdapter.flushAgentPublisherDrained`). */
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  /** Optional override wake port (used by standalone tests or custom group-room orchestrators). */
  readonly wakePort?: FormsWidgetsTurnWakePort;
  /** Optional Mode B browser DOM filler port. */
  readonly browserFormFiller?: BrowserFormFillerPort;
  /** Optional vault persistence port for `SubmitGrokBotUserFormRequest.save_to_vault === true`. */
  readonly vaultPort?: FormsWidgetsVaultPort;
  /** Deterministic clock hook for testing (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface FormsWidgetsControllerHandle {
  readonly dispatcher: ConnectRpcDispatcher;
  readonly registeredMethods: readonly [
    "aiserver.v1.GrokBotService/RespondGrokBotWidget",
    "aiserver.v1.GrokBotService/DismissGrokBotWidget",
    "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
    "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
  ];
}

/**
 * Registers the 4 unary UserForm & Widget RPC handlers onto `dispatcher.unary`
 * using descriptors from `AISERVER_V1_SERVICES_BY_TYPE_NAME.get("aiserver.v1.GrokBotService")`.
 */
export function registerFormsWidgetsController(
  dispatcher: MutableConnectRpcDispatcher,
  deps: FormsWidgetsControllerDeps,
): FormsWidgetsControllerHandle;

/** Pure schema normalizers exported for shared use by Wave-1 tests and Wave-2 `AcpSandRunner`. */
export function normalizeSandWidgetPayload(raw: unknown): SandWidgetPayload;
export function normalizeUserFormRequestPayload(raw: unknown): UserFormRequestPayload;
```

---

### 5.2 Step-by-Step Handler Execution Semantics

For every RPC (`RespondGrokBotWidget`, `DismissGrokBotWidget`, `SubmitGrokBotUserForm`, `DismissGrokBotUserForm`):

1. **Authentication & Multi-Tenant RBAC (Fail-Closed):**
   - Extract `principal = deps.authenticateRequest(ctx.req)`. If `!principal`, throw `ConnectRpcError.unauthenticated("missing or invalid Bearer access token")`.
   - Validate `agentId = req.agentId.trim()` and `entryId = req.entryId.trim()`. If either is empty, throw `ConnectRpcError.invalidArgument("agent_id and entry_id are required")`.
   - `const access = await deps.authorizeAgentAccess(agentId, principal)` — enforces strict per-user tenant isolation before reading any row from `ledgerDb` or `SandAgentDb`.
2. **Per-Entry Concurrency Latch:**
   - Normalize `canonicalSessionId = normalizeCanonicalSessionId(req.sessionId)`.
   - Compute `latchKey = `${agentId}\0${canonicalSessionId}\0${entryId}``. If `inFlightLatches.has(latchKey)`, return `{ accepted: false }` immediately. Add `latchKey` inside `try { ... } finally { inFlightLatches.delete(latchKey); }`.
3. **Authoritative Entry Lookup & Validation:**
   - Locate the active (`deleted = 0`) entry matching `entryId` in `(agentId, canonicalSessionId, currentGeneration)` from `ledgerDb` (falling back to `SandAgentDb` via `leaseBackgroundSession(agentId)` if not yet flushed).
   - Verify `entry.kind === "send-message"` and `entry.message.type === "widget"` (or `"user-form"`).
   - Check resolution state:
     - **Widget:** If `entry.respondedValue != null || entry.widgetDismissed === true`, return `{ accepted: false }`. For `RespondGrokBotWidget`, also enforce `value.trim().length > 0` and the `dismissOnMoveOn === true` trailing-activity check (`seq > widgetRow.seq`).
     - **UserForm:** If `entry.formResolution != null`:
       - If `SubmitGrokBotUserForm` has `Object.keys(req.values).length === 0 && entry.formResolution === "submitted"`, return `{ accepted: true }` (idempotent client wake-reconciliation safety).
       - Otherwise return `{ accepted: false }` (client maps cleanly to `"user-form/stale"`).
     - **UserForm Required-Field Validation (`SubmitGrokBotUserForm`):**
       For each `field` in `form.fields` where `field.required === true`:
       - If `field.type === "checkbox"` and `req.values[field.id] !== "true"`, or `field.type !== "checkbox"` and `(req.values[field.id] ?? "").trim().length === 0`, return:
         `{ accepted: false, refusal: { failureCode: "user-form/refused", message: `Required field "${field.label}" is missing.` } }`.
4. **Dual-Layer Atomic Persistence (`SandAgentDb` + `ServerTranscriptLedgerDb`):**
   - If `deps.host` is present, lease the session via `tm.sessions.leaseBackgroundSession(agentId)` (never `tm.switchAgent!`), update `session.db.updateTranscriptEntry(entryId, mutator)`, update in-memory transcript if `activeSession?.id === agentId`, and flush `deps.flushAgentPublisher?.(agentId)`.
   - Commit the updated entry via `deps.ledgerDb.appendOrUpdateEntry({ agentId, sessionId: canonicalSessionId, seq: existingRow.seq, entryId, entryKind: "send-message", body: updatedBody })` so `updated_seq` increments monotonically and `WatchGrokBotTranscriptsHub` broadcasts the mutated `rows` frame immediately before the unary RPC returns.
   - For `DismissGrokBotUserForm` with `mode === ESCALATED`, also append the box-handoff `send-message` entry (`{ id: handoffEntryId, kind: "send-message", timestampMs: now(), boxRequestId, boxInstruction: instruction, message: { type: "text", content: instruction } }`) so the client displays the desktop handoff prompt.
5. **Vault Recording & Asynchronous Continuation Wake:**
   - On `SubmitGrokBotUserForm` when `formResolution === "submitted"` and `req.saveToVault === true`, pass eligible non-secret fields (`!isSecretField(f)`, types outside `password` / `otp` / `checkbox`) to `deps.vaultPort?.saveSubmittedFields(...)` with `scope: req.vaultTarget === GROK_BOT_USER_FORM_VAULT_TARGET_AGENT ? "agent" : "personal"`.
   - Dispatch `wakePort.dispatchWake(...)` non-blockingly (`RespondGrokBotWidget`, `SubmitGrokBotUserForm`, and `DismissGrokBotUserForm(DISMISSED)` wake; `DismissGrokBotWidget` and `DismissGrokBotUserForm(ESCALATED)` do not wake an LLM turn).
   - Return `{ accepted: true }`.

---

### 5.3 Wave 1 Standalone Test & Wave 2 Single-Line Production Mounting

- **Wave 1 Standalone Test (`test/m5-forms-widgets.test.ts` — zero edits to `grokbot-service-adapter.ts`):**
  ```ts
  const dispatcher: MutableConnectRpcDispatcher = { unary: {} };
  registerFormsWidgetsController(dispatcher, {
    ledgerDb,
    authenticateRequest: (req) => auth.authenticateRequest(req),
    authorizeAgentAccess: (agentId, principal) => {
      if (owners.get(agentId) !== principal.sub) {
        throw ConnectRpcError.permissionDenied("cross-tenant access denied");
      }
      return { isGroupRoom: rooms.has(agentId) };
    },
    wakePort: capturedWakesPort,
    vaultPort: inMemoryVaultPort,
  });
  const httpServer = new HttpEdgeServer({ config, auth, codec: new ConnectCodec(), dispatcher });
  ```
- **Wave 2 Production Integration (`src/ogbs/edge/grokbot-service-adapter.ts` inside `createDispatcher()`):**
  ```ts
  registerFormsWidgetsController(
    { unary, serverStream, implementedReadMethods },
    this.buildFormsWidgetsControllerDeps(),
  );
  ```
