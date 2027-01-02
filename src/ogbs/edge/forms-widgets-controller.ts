import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import type { BootedOpenSandHost } from "../host/open-extension-registry.ts";
import { AISERVER_V1_SERVICES_BY_TYPE_NAME } from "../proto/aiserver-v1-descriptors.ts";
import { ConnectRpcError } from "../proto/connect-framing.ts";
import type {
  ConnectHandlerContext,
  ConnectRpcDispatcher,
  ConnectServerStreamHandler,
  ConnectUnaryHandler,
} from "../proto/connect-framing.ts";
import {
  normalizeGrokBotSessionId,
  type LedgerTranscriptEntryRecord,
  type ServerTranscriptLedgerDb,
} from "../transcript-watch/server-transcript-ledger-db.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

// ============================================================================
// Binary-Verified Protobuf Enum Constants & Protocol Invariants
// ============================================================================

export const GROK_BOT_DRAFTS_CARD_OUTCOME_UNSPECIFIED = 0;
export const GROK_BOT_DRAFTS_CARD_OUTCOME_APPLIED = 1;

export const GROK_BOT_USER_FORM_CLIENT_PLATFORM_UNSPECIFIED = 0;
export const GROK_BOT_USER_FORM_CLIENT_PLATFORM_DESKTOP = 1;
export const GROK_BOT_USER_FORM_CLIENT_PLATFORM_IOS = 2;
export const GROK_BOT_USER_FORM_CLIENT_PLATFORM_ANDROID = 3;

export const GROK_BOT_USER_FORM_DISMISS_MODE_UNSPECIFIED = 0;
export const GROK_BOT_USER_FORM_DISMISS_MODE_DISMISSED = 1;
export const GROK_BOT_USER_FORM_DISMISS_MODE_ESCALATED = 2;

export const GROK_BOT_USER_FORM_VAULT_TARGET_UNSPECIFIED = 0;
export const GROK_BOT_USER_FORM_VAULT_TARGET_PERSONAL = 1;
export const GROK_BOT_USER_FORM_VAULT_TARGET_AGENT = 2;

export const FORBIDDEN_HIDDEN_CARD_ID_PREFIX = "phone-call-question:";
export const USER_FORM_REFUSAL_FAILURE_CODE = "user-form/refused";
export const WIDGET_REFUSAL_FAILURE_CODE = "widget/refused";
export const MULTI_SELECT_ANSWER_SEPARATOR = "\n";
export const SAND_WIDGET_ANSWER_MESSAGE_ID_PREFIX = "widget:";

const USER_FORM_MAX_FIELDS = 8;
const USER_FORM_MAX_TITLE_LENGTH = 120;
const USER_FORM_MAX_INSTRUCTION_LENGTH = 400;
const USER_FORM_MAX_FIELD_ID_LENGTH = 64;
const USER_FORM_MAX_LABEL_LENGTH = 120;
const USER_FORM_MAX_SELECT_OPTIONS = 20;
const USER_FORM_MAX_EXTRA_KEY_LENGTH = 255;
const USER_FORM_MAX_REFUSAL_MESSAGE_LENGTH = 200;
const WIDGET_MAX_OPTIONS = 6;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export const REGISTERED_FORMS_WIDGETS_METHODS = [
  "aiserver.v1.GrokBotService/RespondGrokBotWidget",
  "aiserver.v1.GrokBotService/DismissGrokBotWidget",
  "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
  "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
] as const;

// ============================================================================
// Widget Card JSON Schemas (`entry.kind === "send-message"`, `message.type === "widget"`)
// ============================================================================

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
   * otherwise `cR` never transitions the card to `{ kind: "resolved" }` or `{ kind: "dismissed" }`.
   */
  prompt: string;
  /** Optional helper text shown beneath `prompt`. */
  helpText?: string;
  /** 1..6 selectable options (required for single-step widgets; mirrors `steps[0].options` when omitted on multi-step). */
  options: SandWidgetChoiceOption[];
  /** When true, user can select multiple options; submitted `value` joins normalized values with `"\n"`. */
  multiSelect?: boolean;
  /** When true, user can type a custom free-text response instead of picking a preset option. */
  allowCustom?: boolean;
  /**
   * When true, the widget auto-dismisses once a newer non-peer user message or newer answered/dismissed
   * widget appears after it in the same transcript scope.
   */
  dismissOnMoveOn?: boolean;
  /** Optional 1.17.0 multi-step wizard (`steps.length >= 2`). */
  steps?: SandWidgetStep[];
}

export interface SandTranscriptAuthorMeta {
  id: string;
  name: string;
  avatarShape?: string;
  avatarColor?: string;
}

export interface SandWidgetTranscriptEntry {
  id: string;
  kind: "send-message";
  timestampMs: number;
  streaming?: false;
  requestId?: string;
  replyTo?: string;
  /** Present in multi-bot rooms to identify which seated bot emitted the card. */
  author?: SandTranscriptAuthorMeta;
  message: {
    type: "widget";
    widget: SandWidgetPayload;
    reply_to?: string;
  };
  respondedValue?: string;
  respondedValueEchoed?: boolean;
  widgetDismissed?: boolean;
  widgetAnsweredElsewhere?: boolean;
  widgetSkipped?: boolean;
  wakeOutcomeUnseen?: boolean;
}

// ============================================================================
// UserForm Card JSON Schemas (`entry.kind === "send-message"`, `message.type === "user-form"`)
// ============================================================================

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
  /** Control input type. Note: `"password"` and `"otp"` are ALWAYS treated as secret. */
  type: UserFormFieldType;
  /** When true, Submit button stays disabled until non-empty (or `"true"` for checkbox). */
  required?: boolean;
  /** Optional input placeholder. */
  placeholder?: string;
  /** Optional initial prefill value supported by 1.17.0 (`Jt(form)`). */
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
   * CRITICAL: MUST always be a `string` (never `undefined`).
   */
  instruction: string;
  /** Semantic reason (`"auth" | "checkout" | "profile" | "other"`, default `"other"`). */
  reason: UserFormReason;
  /** Claimed destination domain for browser-targeted / secret forms. */
  domain?: string;
  /** Optional allowed domain list in 1.17.0 secure-values cards. */
  domains?: string[];
  /** Verified live browser tab hostname captured during preflight, if any. */
  liveHost?: string;
  /** 1..8 form fields. */
  fields: UserFormField[];
  /** One-shot single-field Enter-submit flag for browser-targeted OTP/code forms. */
  submitAfterFill?: boolean;
  /** 1.17.0 explicit write-only secure-values mode flag (`Ke(form)`). */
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
   * Populated ONLY in Mode A (non-secret, non-secureValues, target-less in-chat forms).
   * MUST NEVER be set in Mode B!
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
  author?: SandTranscriptAuthorMeta;
  formRequestId?: string;
  message: {
    type: "user-form";
    formRequest: UserFormRequestPayload;
    reply_to?: string;
  };
  formResolution?: UserFormResolution;
  formFieldOutcomes?: UserFormFieldOutcome[];
  wakeOutcomeUnseen?: boolean;
  /** Intentionally omitted (`undefined`) so 1.17.0 does not run client-side wake reconciliation retries. */
  formSubmissionEffect?: undefined;
}

// ============================================================================
// Controller Ports & Dependency Injection Interfaces (§5.1)
// ============================================================================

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
  readonly domainMismatch?: {
    readonly liveHost?: string;
    readonly phase?: "prefill" | "mid_fill";
  };
  readonly submit?: {
    readonly attempted: boolean;
    readonly succeeded?: boolean;
  };
}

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

export interface VaultSecretEntry {
  readonly scope: "personal" | "agent";
  readonly ownerUserId: string;
  readonly agentId: string;
  readonly entryId: string;
  readonly formRequestId?: string;
  readonly fieldId: string;
  readonly label: string;
  readonly fieldType: UserFormFieldType;
  readonly value: string;
  readonly originHost?: string;
  readonly updatedAtMs: number;
}

export interface FormsWidgetsVaultPort {
  saveSubmittedFields(entries: ReadonlyArray<VaultSavedEntry>): Promise<void> | void;
  /** Optional write-only secret sink for Mode B credential / `secureValues` fields. */
  saveSecretFields?: (
    entries: ReadonlyArray<VaultSecretEntry>,
  ) =>
    | Promise<Readonly<Record<string, "stored" | "replaced">> | void>
    | Readonly<Record<string, "stored" | "replaced">>
    | void;
}

export interface ContinuationWakeRequest {
  readonly kind:
    | "widget-answer"
    | "user-form-submit"
    | "user-form-dismiss"
    | "user-form-escalate";
  readonly agentId: string;
  readonly sessionId: string;
  readonly entryId: string;
  readonly prompt: string;
  readonly isGroupRoom: boolean;
  readonly appendVisibleUserMessage: boolean;
  readonly replyToId?: string;
  readonly offRecordMessageId?: string;
  readonly addressedMemberAgentId?: string;
}

export interface FormsWidgetsTurnWakePort {
  dispatchWake(req: ContinuationWakeRequest): Promise<void> | void;
}

export interface UserFormCustomValidationContext {
  readonly agentId: string;
  readonly sessionId: string;
  readonly entryId: string;
  readonly form: UserFormRequestPayload;
  readonly values: Readonly<Record<string, string>>;
  readonly principal: AuthenticatedPrincipal;
}

export interface FormsWidgetsControllerDeps {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly authenticateRequest: (req: IncomingMessage) => AuthenticatedPrincipal | null | undefined;
  readonly authorizeAgentAccess: (
    agentId: string,
    principal: AuthenticatedPrincipal,
  ) => Promise<{ readonly isGroupRoom?: boolean } | void> | { readonly isGroupRoom?: boolean } | void;
  readonly host?: BootedOpenSandHost;
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  readonly wakePort?: FormsWidgetsTurnWakePort;
  readonly browserFormFiller?: BrowserFormFillerPort;
  readonly vaultPort?: FormsWidgetsVaultPort;
  readonly validateUserFormSubmission?: (
    ctx: UserFormCustomValidationContext,
  ) =>
    | Promise<{ readonly message: string; readonly failureCode?: string } | undefined>
    | { readonly message: string; readonly failureCode?: string }
    | undefined;
  readonly now?: () => number;
}

export interface FormsWidgetsControllerHandle {
  readonly dispatcher: ConnectRpcDispatcher;
  readonly controller: FormsWidgetsController;
  readonly registeredMethods: readonly [
    "aiserver.v1.GrokBotService/RespondGrokBotWidget",
    "aiserver.v1.GrokBotService/DismissGrokBotWidget",
    "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
    "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
  ];
}

// ============================================================================
// Pure Schema Normalizers & Security Classifiers
// ============================================================================

const VALID_WIDGET_STYLES = new Set<SandWidgetActionStyle>(["default", "primary", "danger"]);
const VALID_USER_FORM_REASONS = new Set<UserFormReason>(["auth", "checkout", "profile", "other"]);
const VALID_USER_FORM_FIELD_TYPES = new Set<UserFormFieldType>([
  "text",
  "email",
  "tel",
  "password",
  "otp",
  "number",
  "date",
  "select",
  "textarea",
  "checkbox",
]);
const VALID_TARGET_KINDS = new Set<UserFormFieldTarget["kind"]>(["ref", "selector", "label"]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function clampRefusalMessage(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return "Submission refused.";
  }
  return trimmed.length <= USER_FORM_MAX_REFUSAL_MESSAGE_LENGTH
    ? trimmed
    : `${trimmed.slice(0, USER_FORM_MAX_REFUSAL_MESSAGE_LENGTH - 3)}...`;
}

/**
 * Validates and trims a card `entryId`, strictly rejecting the `"phone-call-question:"` prefix
 * that causes `Grok Bot 1.17.0`'s coordinator (`Tx` @ `main.cjs:301430`) to hide standard form rows.
 */
export function assertValidCardEntryId(rawEntryId: string): string {
  const trimmed = typeof rawEntryId === "string" ? rawEntryId.trim() : "";
  if (trimmed.length === 0) {
    throw ConnectRpcError.invalidArgument("card entry_id must be a non-empty string");
  }
  if (trimmed.toLowerCase().startsWith(FORBIDDEN_HIDDEN_CARD_ID_PREFIX)) {
    throw ConnectRpcError.invalidArgument(
      `card entry_id must not start with hidden prefix "${FORBIDDEN_HIDDEN_CARD_ID_PREFIX}"`,
    );
  }
  return trimmed;
}

function normalizeWidgetChoiceOptions(
  rawOptions: unknown,
  contextLabel: string,
): SandWidgetChoiceOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw ConnectRpcError.invalidArgument(`${contextLabel} must provide 1..${WIDGET_MAX_OPTIONS} options`);
  }
  if (rawOptions.length > WIDGET_MAX_OPTIONS) {
    throw ConnectRpcError.invalidArgument(
      `${contextLabel} exceeds maximum of ${WIDGET_MAX_OPTIONS} options (got ${rawOptions.length})`,
    );
  }

  return rawOptions.map((item, idx) => {
    if (typeof item === "string") {
      const label = item.trim();
      if (label.length === 0) {
        throw ConnectRpcError.invalidArgument(`${contextLabel}[${idx}] label must be non-empty`);
      }
      return { label, value: label };
    }
    if (!isPlainRecord(item)) {
      throw ConnectRpcError.invalidArgument(`${contextLabel}[${idx}] must be an option object or string`);
    }
    const label = typeof item.label === "string" ? item.label.trim() : "";
    if (label.length === 0) {
      throw ConnectRpcError.invalidArgument(`${contextLabel}[${idx}].label must be a non-empty string`);
    }
    const rawVal = typeof item.value === "string" ? item.value.trim() : "";
    const rawDesc = typeof item.description === "string" ? item.description.trim() : "";
    const rawStyle = typeof item.style === "string" ? (item.style.trim() as SandWidgetActionStyle) : undefined;

    const normalized: SandWidgetChoiceOption = {
      label,
      ...(rawVal.length > 0 ? { value: rawVal } : {}),
      ...(rawDesc.length > 0 ? { description: rawDesc } : {}),
      ...(rawStyle && VALID_WIDGET_STYLES.has(rawStyle) ? { style: rawStyle } : {}),
    };
    return normalized;
  });
}

/**
 * Pure normalizer for `SandWidgetPayload` (`entry.message.widget`).
 * Enforces `Grok Bot 1.17.0` coordinator (`CH`) and renderer (`cR`, `L5`) invariants:
 * - `widget.prompt` is guaranteed to be a non-empty `string` (even on multi-step wizards);
 * - `widget.options` is guaranteed to contain `1..6` valid choices (mirroring `steps[0].options` when omitted on multi-step);
 * - `steps` with length 1 folds cleanly into a single-step widget; `steps.length >= 2` validates every step.
 */
export function normalizeSandWidgetPayload(raw: unknown): SandWidgetPayload {
  if (!isPlainRecord(raw)) {
    throw ConnectRpcError.invalidArgument("widget payload must be a plain object");
  }

  let normalizedSteps: SandWidgetStep[] | undefined;
  let singleFoldedStep: SandWidgetStep | undefined;

  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
      throw ConnectRpcError.invalidArgument("widget.steps must be a non-empty array when provided");
    }
    const parsedSteps: SandWidgetStep[] = raw.steps.map((stepRaw, idx) => {
      if (!isPlainRecord(stepRaw)) {
        throw ConnectRpcError.invalidArgument(`widget.steps[${idx}] must be an object`);
      }
      const stepPrompt = typeof stepRaw.prompt === "string" ? stepRaw.prompt.trim() : "";
      if (stepPrompt.length === 0) {
        throw ConnectRpcError.invalidArgument(`widget.steps[${idx}].prompt must be a non-empty string`);
      }
      const stepHelp = typeof stepRaw.helpText === "string" ? stepRaw.helpText.trim() : "";
      const stepOptions = normalizeWidgetChoiceOptions(stepRaw.options, `widget.steps[${idx}].options`);
      return {
        prompt: stepPrompt,
        ...(stepHelp.length > 0 ? { helpText: stepHelp } : {}),
        options: stepOptions,
        ...(stepRaw.multiSelect === true ? { multiSelect: true } : {}),
        ...(stepRaw.allowCustom === true ? { allowCustom: true } : {}),
      };
    });

    if (parsedSteps.length === 1) {
      singleFoldedStep = parsedSteps[0];
    } else {
      normalizedSteps = parsedSteps;
    }
  }

  const rawPrompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  const effectivePrompt =
    rawPrompt.length > 0
      ? rawPrompt
      : (singleFoldedStep?.prompt ?? normalizedSteps?.[0]?.prompt ?? "");

  if (effectivePrompt.length === 0) {
    throw ConnectRpcError.invalidArgument("widget.prompt must be a non-empty string");
  }

  let effectiveOptions: SandWidgetChoiceOption[];
  if (Array.isArray(raw.options) && raw.options.length > 0) {
    effectiveOptions = normalizeWidgetChoiceOptions(raw.options, "widget.options");
  } else if (singleFoldedStep) {
    effectiveOptions = singleFoldedStep.options;
  } else if (normalizedSteps && normalizedSteps.length >= 2) {
    effectiveOptions = normalizedSteps[0]!.options;
  } else {
    throw ConnectRpcError.invalidArgument("widget.options must contain 1..6 selectable options");
  }

  const rawHelpText =
    typeof raw.helpText === "string" && raw.helpText.trim().length > 0
      ? raw.helpText.trim()
      : singleFoldedStep?.helpText;

  const multiSelect =
    typeof raw.multiSelect === "boolean"
      ? raw.multiSelect
      : singleFoldedStep?.multiSelect;
  const allowCustom =
    typeof raw.allowCustom === "boolean"
      ? raw.allowCustom
      : singleFoldedStep?.allowCustom;

  return {
    prompt: effectivePrompt,
    ...(rawHelpText ? { helpText: rawHelpText } : {}),
    options: effectiveOptions,
    ...(multiSelect === true ? { multiSelect: true } : {}),
    ...(allowCustom === true ? { allowCustom: true } : {}),
    ...(raw.dismissOnMoveOn === true ? { dismissOnMoveOn: true } : {}),
    ...(normalizedSteps ? { steps: normalizedSteps } : {}),
  };
}

function normalizeUserFormFieldType(rawType: unknown): UserFormFieldType {
  if (typeof rawType !== "string") {
    return "text";
  }
  const lowered = rawType.trim().toLowerCase();
  if (VALID_USER_FORM_FIELD_TYPES.has(lowered as UserFormFieldType)) {
    return lowered as UserFormFieldType;
  }
  if (lowered === "boolean" || lowered === "bool") {
    return "checkbox";
  }
  if (lowered === "phone") {
    return "tel";
  }
  if (lowered === "multiline") {
    return "textarea";
  }
  return "text";
}

function normalizeUserFormSelectOptions(
  rawOptions: unknown,
  fieldId: string,
): UserFormFieldOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw ConnectRpcError.invalidArgument(
      `user-form select field "${fieldId}" requires 1..${USER_FORM_MAX_SELECT_OPTIONS} options`,
    );
  }
  if (rawOptions.length > USER_FORM_MAX_SELECT_OPTIONS) {
    throw ConnectRpcError.invalidArgument(
      `user-form select field "${fieldId}" exceeds maximum of ${USER_FORM_MAX_SELECT_OPTIONS} options`,
    );
  }
  return rawOptions.map((opt, idx) => {
    if (typeof opt === "string") {
      const trimmed = opt.trim();
      if (trimmed.length === 0) {
        throw ConnectRpcError.invalidArgument(
          `user-form select field "${fieldId}" option[${idx}] must be non-empty`,
        );
      }
      return { label: trimmed, value: trimmed };
    }
    if (!isPlainRecord(opt)) {
      throw ConnectRpcError.invalidArgument(
        `user-form select field "${fieldId}" option[${idx}] must be a string or { label, value }`,
      );
    }
    const label = typeof opt.label === "string" ? opt.label.trim() : "";
    const value =
      typeof opt.value === "string" && opt.value.length > 0
        ? opt.value
        : label;
    if (label.length === 0 || value.length === 0) {
      throw ConnectRpcError.invalidArgument(
        `user-form select field "${fieldId}" option[${idx}] requires non-empty label and value`,
      );
    }
    return { label, value };
  });
}

/**
 * Pure normalizer for `UserFormRequestPayload` (`entry.message.formRequest`).
 * Handles both native `e4c9fc7` payloads and MCP `RequestUserForm` payloads (`description` -> `instruction`,
 * bare string `options` -> `{ label, value }`, default `reason: "other"`).
 */
export function normalizeUserFormRequestPayload(raw: unknown): UserFormRequestPayload {
  if (!isPlainRecord(raw)) {
    throw ConnectRpcError.invalidArgument("user-form payload must be a plain object");
  }

  const rawTitle = typeof raw.title === "string" ? raw.title.trim() : "";
  if (rawTitle.length === 0) {
    throw ConnectRpcError.invalidArgument("user-form title must be a non-empty string");
  }
  const title = rawTitle.slice(0, USER_FORM_MAX_TITLE_LENGTH);

  const rawInstructionSource =
    typeof raw.instruction === "string"
      ? raw.instruction
      : typeof raw.description === "string"
        ? raw.description
        : "";
  const instruction = rawInstructionSource.trim().slice(0, USER_FORM_MAX_INSTRUCTION_LENGTH);

  const rawReason = typeof raw.reason === "string" ? (raw.reason.trim().toLowerCase() as UserFormReason) : "other";
  const reason: UserFormReason = VALID_USER_FORM_REASONS.has(rawReason) ? rawReason : "other";

  if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
    throw ConnectRpcError.invalidArgument(`user-form fields must contain 1..${USER_FORM_MAX_FIELDS} fields`);
  }
  if (raw.fields.length > USER_FORM_MAX_FIELDS) {
    throw ConnectRpcError.invalidArgument(
      `user-form fields exceeds maximum of ${USER_FORM_MAX_FIELDS} fields (got ${raw.fields.length})`,
    );
  }

  const seenIds = new Set<string>();
  const fields: UserFormField[] = raw.fields.map((fieldRaw, idx) => {
    if (!isPlainRecord(fieldRaw)) {
      throw ConnectRpcError.invalidArgument(`user-form fields[${idx}] must be an object`);
    }
    const id = typeof fieldRaw.id === "string" ? fieldRaw.id.trim() : "";
    if (id.length === 0 || id.length > USER_FORM_MAX_FIELD_ID_LENGTH) {
      throw ConnectRpcError.invalidArgument(
        `user-form fields[${idx}].id must be 1..${USER_FORM_MAX_FIELD_ID_LENGTH} characters`,
      );
    }
    if (seenIds.has(id)) {
      throw ConnectRpcError.invalidArgument(`duplicate user-form field id "${id}"`);
    }
    seenIds.add(id);

    const rawLabel = typeof fieldRaw.label === "string" ? fieldRaw.label.trim() : "";
    if (rawLabel.length === 0) {
      throw ConnectRpcError.invalidArgument(`user-form field "${id}" requires a non-empty label`);
    }
    const label = rawLabel.slice(0, USER_FORM_MAX_LABEL_LENGTH);

    const type = normalizeUserFormFieldType(fieldRaw.type);
    const isSecret = fieldRaw.secret === true || type === "password" || type === "otp";

    let options: UserFormFieldOption[] | undefined;
    if (type === "select") {
      options = normalizeUserFormSelectOptions(fieldRaw.options, id);
    }

    let target: UserFormFieldTarget | undefined;
    if (fieldRaw.target !== undefined && fieldRaw.target !== null) {
      if (!isPlainRecord(fieldRaw.target)) {
        throw ConnectRpcError.invalidArgument(`user-form field "${id}".target must be an object`);
      }
      const targetKind =
        typeof fieldRaw.target.kind === "string"
          ? (fieldRaw.target.kind.trim() as UserFormFieldTarget["kind"])
          : undefined;
      const targetValue =
        typeof fieldRaw.target.value === "string" ? fieldRaw.target.value.trim() : "";
      if (!targetKind || !VALID_TARGET_KINDS.has(targetKind) || targetValue.length === 0) {
        throw ConnectRpcError.invalidArgument(
          `user-form field "${id}".target requires kind ("ref" | "selector" | "label") and non-empty value`,
        );
      }
      target = { kind: targetKind, value: targetValue };
    }

    const placeholder =
      typeof fieldRaw.placeholder === "string" && fieldRaw.placeholder.length > 0
        ? fieldRaw.placeholder
        : undefined;
    const defaultValue =
      typeof fieldRaw.defaultValue === "string" && fieldRaw.defaultValue.length > 0
        ? fieldRaw.defaultValue
        : undefined;
    const extraKey =
      !isSecret && typeof fieldRaw.extraKey === "string" && fieldRaw.extraKey.trim().length > 0
        ? fieldRaw.extraKey.trim().slice(0, USER_FORM_MAX_EXTRA_KEY_LENGTH)
        : undefined;

    return {
      id,
      label,
      type,
      ...(fieldRaw.required === true ? { required: true } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(isSecret ? { secret: true } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(extraKey !== undefined ? { extraKey } : {}),
    };
  });

  const domain =
    typeof raw.domain === "string" && raw.domain.trim().length > 0
      ? raw.domain.trim()
      : undefined;
  const domains = Array.isArray(raw.domains)
    ? raw.domains
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim())
    : undefined;
  const liveHost =
    typeof raw.liveHost === "string" && raw.liveHost.trim().length > 0
      ? raw.liveHost.trim()
      : undefined;

  return {
    title,
    instruction,
    reason,
    ...(domain !== undefined ? { domain } : {}),
    ...(domains && domains.length > 0 ? { domains } : {}),
    ...(liveHost !== undefined ? { liveHost } : {}),
    fields,
    ...(raw.submitAfterFill === true ? { submitAfterFill: true } : {}),
    ...(raw.secureValues === true ? { secureValues: true } : {}),
    ...(typeof raw.saveAvailable === "boolean" ? { saveAvailable: raw.saveAvailable } : {}),
  };
}

/** Alias retained for Wave 2 `AcpSandRunner` alignment (`docs/spec-m5-forms-widgets.md` §4.2). */
export const normalizeIncomingUserFormPayload = normalizeUserFormRequestPayload;

export function isSecretUserFormField(field: UserFormField): boolean {
  return field.secret === true || field.type === "password" || field.type === "otp";
}

export function isInChatNonSecretForm(form: UserFormRequestPayload): boolean {
  return form.secureValues !== true && !form.fields.some(isSecretUserFormField);
}

/**
 * Classifies Mode A (in-chat structured non-secret form with zero DOM targets)
 * vs Mode B (write-only secret / `secureValues` / browser-targeted form).
 */
export function isModeAStructuredUserForm(form: UserFormRequestPayload): boolean {
  return isInChatNonSecretForm(form) && !form.fields.some((f) => f.target != null);
}

// ============================================================================
// Card Transcript Entry Builders & Mountable MCP / Turn Tool Factory
// ============================================================================

export interface CreateSandWidgetEntryInput {
  readonly id?: string;
  readonly widget: unknown;
  readonly timestampMs?: number;
  readonly requestId?: string;
  readonly replyTo?: string;
  readonly author?: SandTranscriptAuthorMeta;
}

export function createSandWidgetTranscriptEntry(
  input: CreateSandWidgetEntryInput,
): SandWidgetTranscriptEntry {
  const widget = normalizeSandWidgetPayload(input.widget);
  const id =
    input.id !== undefined
      ? assertValidCardEntryId(input.id)
      : `entry_widget_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const timestampMs =
    typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
      ? Math.trunc(input.timestampMs)
      : Date.now();
  const replyTo =
    typeof input.replyTo === "string" && input.replyTo.trim().length > 0
      ? input.replyTo.trim()
      : undefined;
  const requestId =
    typeof input.requestId === "string" && input.requestId.trim().length > 0
      ? input.requestId.trim()
      : undefined;

  return {
    id,
    kind: "send-message",
    timestampMs,
    streaming: false,
    ...(requestId ? { requestId } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(input.author ? { author: { ...input.author } } : {}),
    message: {
      type: "widget",
      widget,
      ...(replyTo ? { reply_to: replyTo } : {}),
    },
  };
}

export interface CreateSandUserFormEntryInput {
  readonly id?: string;
  readonly formRequest: unknown;
  readonly formRequestId?: string;
  readonly timestampMs?: number;
  readonly requestId?: string;
  readonly replyTo?: string;
  readonly author?: SandTranscriptAuthorMeta;
}

export function createSandUserFormTranscriptEntry(
  input: CreateSandUserFormEntryInput,
): SandUserFormTranscriptEntry {
  const formRequest = normalizeUserFormRequestPayload(input.formRequest);
  const id =
    input.id !== undefined
      ? assertValidCardEntryId(input.id)
      : `entry_form_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const timestampMs =
    typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
      ? Math.trunc(input.timestampMs)
      : Date.now();
  const formRequestId =
    typeof input.formRequestId === "string" && input.formRequestId.trim().length > 0
      ? input.formRequestId.trim()
      : `form_req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const replyTo =
    typeof input.replyTo === "string" && input.replyTo.trim().length > 0
      ? input.replyTo.trim()
      : undefined;
  const requestId =
    typeof input.requestId === "string" && input.requestId.trim().length > 0
      ? input.requestId.trim()
      : undefined;

  return {
    id,
    kind: "send-message",
    timestampMs,
    streaming: false,
    ...(requestId ? { requestId } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(input.author ? { author: { ...input.author } } : {}),
    formRequestId,
    message: {
      type: "user-form",
      formRequest,
      ...(replyTo ? { reply_to: replyTo } : {}),
    },
  };
}

export interface FormsWidgetsCardToolFactoryDeps {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly host?: BootedOpenSandHost;
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  readonly now?: () => number;
}

export interface FormsWidgetsMcpToolDefinition {
  readonly name: "SendWidget" | "RequestUserForm";
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const FORMS_WIDGETS_MCP_TOOL_DEFINITIONS: readonly FormsWidgetsMcpToolDefinition[] = Object.freeze([
  {
    name: "SendWidget",
    description:
      "Presents an interactive choice widget card (single-select, multi-select, or multi-step wizard) in the Grok Bot conversation.",
    inputSchema: {
      type: "object",
      required: ["prompt", "options"],
      properties: {
        prompt: { type: "string", description: "Non-empty primary question prompt." },
        helpText: { type: "string", description: "Optional helper text below prompt." },
        options: {
          type: "array",
          minItems: 1,
          maxItems: WIDGET_MAX_OPTIONS,
          items: {
            type: "object",
            required: ["label"],
            properties: {
              label: { type: "string" },
              value: { type: "string" },
              description: { type: "string" },
              style: { type: "string", enum: ["default", "primary", "danger"] },
            },
          },
        },
        multiSelect: { type: "boolean" },
        allowCustom: { type: "boolean" },
        dismissOnMoveOn: { type: "boolean" },
        steps: { type: "array" },
      },
    },
  },
  {
    name: "RequestUserForm",
    description:
      "Presents a structured interactive form card (Mode A in-chat structured input or Mode B write-only credential/browser-targeted form) to the user.",
    inputSchema: {
      type: "object",
      required: ["title", "fields"],
      properties: {
        title: { type: "string", maxLength: USER_FORM_MAX_TITLE_LENGTH },
        instruction: { type: "string", maxLength: USER_FORM_MAX_INSTRUCTION_LENGTH },
        description: { type: "string", maxLength: USER_FORM_MAX_INSTRUCTION_LENGTH },
        reason: { type: "string", enum: ["auth", "checkout", "profile", "other"] },
        domain: { type: "string" },
        domains: { type: "array", items: { type: "string" } },
        liveHost: { type: "string" },
        secureValues: { type: "boolean" },
        submitAfterFill: { type: "boolean" },
        saveAvailable: { type: "boolean" },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: USER_FORM_MAX_FIELDS,
          items: {
            type: "object",
            required: ["id", "label"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              type: {
                type: "string",
                enum: [
                  "text",
                  "email",
                  "tel",
                  "password",
                  "otp",
                  "number",
                  "date",
                  "select",
                  "textarea",
                  "checkbox",
                ],
              },
              required: { type: "boolean" },
              placeholder: { type: "string" },
              defaultValue: { type: "string" },
              secret: { type: "boolean" },
              options: { type: "array" },
              target: { type: "object" },
              extraKey: { type: "string" },
            },
          },
        },
      },
    },
  },
]);

async function flushHostPublisherIfPresent(
  host: BootedOpenSandHost | undefined,
  flushOverride: ((agentId: string) => Promise<void>) | undefined,
  agentId: string,
): Promise<void> {
  if (flushOverride) {
    await flushOverride(agentId);
    return;
  }
  if (!host) {
    return;
  }
  const pubExt = (host.extensions as any)?.api?.("transcript-publish");
  if (pubExt && typeof pubExt.flushAgent === "function") {
    for (let attempt = 0; attempt < 12; attempt++) {
      const state = await pubExt.flushAgent(agentId);
      if (state !== "dirty") {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

async function appendEntryToHostAndLedger(params: {
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly host?: BootedOpenSandHost;
  readonly flushAgentPublisher?: (agentId: string) => Promise<void>;
  readonly agentId: string;
  readonly sessionId?: string;
  readonly entryId: string;
  readonly entryKind: string;
  readonly entryBody: Record<string, unknown>;
}): Promise<LedgerTranscriptEntryRecord> {
  const canonicalSessionId = normalizeGrokBotSessionId(params.sessionId);

  if (params.host && canonicalSessionId === "") {
    const tm = params.host.sandHost.transcript as any;
    if (tm?.sessions?.leaseBackgroundSession && tm?.sessionStore?.agentExists?.(params.agentId)) {
      const lease = await tm.sessions.leaseBackgroundSession(params.agentId);
      try {
        const session = lease.session;
        const isActiveOnScreen =
          tm.sessions.activeSession?.id === session.id &&
          tm.sessions.inMemoryTranscriptAgentId === session.id;
        if (isActiveOnScreen && typeof tm.appendEntry === "function") {
          tm.appendEntry(params.entryBody, { deferEmit: false });
        } else if (typeof session?.db?.appendTranscriptEntry === "function") {
          session.db.appendTranscriptEntry(params.entryBody);
          tm.sessionStore?.markSessionActivity?.(session);
        }
      } finally {
        lease?.[Symbol.dispose]?.();
      }
      await flushHostPublisherIfPresent(params.host, params.flushAgentPublisher, params.agentId);
    }
  }

  return params.ledgerDb.appendOrUpdateEntry({
    agentId: params.agentId,
    sessionId: canonicalSessionId,
    entryId: params.entryId,
    entryKind: params.entryKind,
    body: params.entryBody,
  });
}

/**
 * Mountable MCP / Turn Tool Factory for creating and persisting binary-valid
 * `SandWidgetTranscriptEntry` and `SandUserFormTranscriptEntry` cards.
 */
export function createFormsWidgetsCardTools(deps: FormsWidgetsCardToolFactoryDeps) {
  const now = deps.now ?? Date.now;

  const emitWidgetCard = async (params: {
    readonly agentId: string;
    readonly sessionId?: string;
    readonly entryId?: string;
    readonly widget: unknown;
    readonly timestampMs?: number;
    readonly requestId?: string;
    readonly replyTo?: string;
    readonly author?: SandTranscriptAuthorMeta;
  }): Promise<{
    readonly entry: SandWidgetTranscriptEntry;
    readonly record: LedgerTranscriptEntryRecord;
  }> => {
    const agentId = params.agentId.trim();
    if (!agentId) {
      throw ConnectRpcError.invalidArgument("emitWidgetCard requires a non-empty agentId");
    }
    const entry = createSandWidgetTranscriptEntry({
      ...(params.entryId !== undefined ? { id: params.entryId } : {}),
      widget: params.widget,
      timestampMs: params.timestampMs ?? now(),
      ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      ...(params.author !== undefined ? { author: params.author } : {}),
    });
    const record = await appendEntryToHostAndLedger({
      ledgerDb: deps.ledgerDb,
      host: deps.host,
      flushAgentPublisher: deps.flushAgentPublisher,
      agentId,
      sessionId: params.sessionId,
      entryId: entry.id,
      entryKind: "send-message",
      entryBody: entry as unknown as Record<string, unknown>,
    });
    return { entry, record };
  };

  const emitUserFormCard = async (params: {
    readonly agentId: string;
    readonly sessionId?: string;
    readonly entryId?: string;
    readonly formRequest: unknown;
    readonly formRequestId?: string;
    readonly timestampMs?: number;
    readonly requestId?: string;
    readonly replyTo?: string;
    readonly author?: SandTranscriptAuthorMeta;
  }): Promise<{
    readonly entry: SandUserFormTranscriptEntry;
    readonly record: LedgerTranscriptEntryRecord;
  }> => {
    const agentId = params.agentId.trim();
    if (!agentId) {
      throw ConnectRpcError.invalidArgument("emitUserFormCard requires a non-empty agentId");
    }
    const entry = createSandUserFormTranscriptEntry({
      ...(params.entryId !== undefined ? { id: params.entryId } : {}),
      formRequest: params.formRequest,
      ...(params.formRequestId !== undefined ? { formRequestId: params.formRequestId } : {}),
      timestampMs: params.timestampMs ?? now(),
      ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      ...(params.author !== undefined ? { author: params.author } : {}),
    });
    const record = await appendEntryToHostAndLedger({
      ledgerDb: deps.ledgerDb,
      host: deps.host,
      flushAgentPublisher: deps.flushAgentPublisher,
      agentId,
      sessionId: params.sessionId,
      entryId: entry.id,
      entryKind: "send-message",
      entryBody: entry as unknown as Record<string, unknown>,
    });
    return { entry, record };
  };

  const executeMcpTool = async (
    toolName: string,
    rawArgs: unknown,
    context: {
      readonly agentId: string;
      readonly sessionId?: string;
      readonly entryId?: string;
      readonly replyTo?: string;
      readonly author?: SandTranscriptAuthorMeta;
    },
  ): Promise<{
    readonly entryId: string;
    readonly kind: "widget" | "user-form";
    readonly seq: bigint;
    readonly updatedSeq: bigint;
    readonly contentText: string;
  }> => {
    if (toolName === "SendWidget") {
      const payload =
        isPlainRecord(rawArgs) && isPlainRecord(rawArgs.widget) ? rawArgs.widget : rawArgs;
      const { entry, record } = await emitWidgetCard({
        agentId: context.agentId,
        sessionId: context.sessionId,
        ...(context.entryId !== undefined ? { entryId: context.entryId } : {}),
        ...(context.replyTo !== undefined ? { replyTo: context.replyTo } : {}),
        ...(context.author !== undefined ? { author: context.author } : {}),
        widget: payload,
      });
      return {
        entryId: entry.id,
        kind: "widget",
        seq: record.seq,
        updatedSeq: record.updatedSeq,
        contentText: `Displayed widget card "${entry.message.widget.prompt}" (entryId=${entry.id}).`,
      };
    }

    if (
      toolName === "RequestUserForm" ||
      (isPlainRecord(rawArgs) && rawArgs.type === "user-form")
    ) {
      const payload =
        isPlainRecord(rawArgs) && isPlainRecord(rawArgs.formRequest)
          ? rawArgs.formRequest
          : rawArgs;
      const { entry, record } = await emitUserFormCard({
        agentId: context.agentId,
        sessionId: context.sessionId,
        ...(context.entryId !== undefined ? { entryId: context.entryId } : {}),
        ...(context.replyTo !== undefined ? { replyTo: context.replyTo } : {}),
        ...(context.author !== undefined ? { author: context.author } : {}),
        formRequest: payload,
      });
      return {
        entryId: entry.id,
        kind: "user-form",
        seq: record.seq,
        updatedSeq: record.updatedSeq,
        contentText: `Requested user form "${entry.message.formRequest.title}" (entryId=${entry.id}). Wait for the user's response.`,
      };
    }

    if (
      (toolName === "SendMessage" || toolName === "SendToUser") &&
      isPlainRecord(rawArgs) &&
      rawArgs.type === "widget"
    ) {
      const { entry, record } = await emitWidgetCard({
        agentId: context.agentId,
        sessionId: context.sessionId,
        ...(context.entryId !== undefined ? { entryId: context.entryId } : {}),
        ...(typeof rawArgs.reply_to === "string"
          ? { replyTo: rawArgs.reply_to }
          : context.replyTo !== undefined
            ? { replyTo: context.replyTo }
            : {}),
        ...(context.author !== undefined ? { author: context.author } : {}),
        widget: rawArgs.widget,
      });
      return {
        entryId: entry.id,
        kind: "widget",
        seq: record.seq,
        updatedSeq: record.updatedSeq,
        contentText: `Displayed widget card "${entry.message.widget.prompt}" (entryId=${entry.id}).`,
      };
    }

    throw ConnectRpcError.invalidArgument(`Unsupported Forms/Widgets MCP tool: ${toolName}`);
  };

  return {
    mcpToolDefinitions: FORMS_WIDGETS_MCP_TOOL_DEFINITIONS,
    emitWidgetCard,
    emitUserFormCard,
    executeMcpTool,
  };
}

// ============================================================================
// Vault Field Classification & Continuation Wake Prompt Builders
// ============================================================================

const EMAIL_FIELD_PATTERN = /\be-?mail\b/i;
const PHONE_FIELD_PATTERN = /\b(?:phone|mobile|tel(?:ephone)?|cell)\b/i;
const NAME_FIELD_PATTERN =
  /\b(?:full\s*name|first\s*name|last\s*name|given\s*name|family\s*name|middle\s*name|surname|name)\b/i;
const NON_PERSON_NAME_PATTERN = /user\s*name|login|account|screen\s*name|company|business/i;
const ADDRESS_FIELD_PATTERN = /\b(?:address|street|addr)\b/i;
const CREDENTIAL_LIKE_PATTERN =
  /\b(?:pass(?:word|code|phrase)?|secret|token|api[-_\s]?key|otp|2fa|mfa|totp|pin|verification\s*code|auth\s*code)\b/i;
const PAYMENT_LIKE_PATTERN =
  /\b(?:cvv|cvc|csc|card\s*number|credit\s*card|debit\s*card|iban|routing\s*number|account\s*number|expir(?:y|ation))\b/i;
const UNSAVABLE_VAULT_FIELD_TYPES = new Set<UserFormFieldType>([
  "password",
  "otp",
  "select",
  "checkbox",
]);

function normalizeVaultExtraKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, USER_FORM_MAX_EXTRA_KEY_LENGTH)
    .trimEnd();
}

function classifyVaultSavableField(
  field: UserFormField,
): { readonly kind: VaultSavedEntry["kind"]; readonly extraKey?: string } | undefined {
  if (UNSAVABLE_VAULT_FIELD_TYPES.has(field.type) || isSecretUserFormField(field)) {
    return undefined;
  }
  const combined = `${field.id} ${field.label}`;
  if (CREDENTIAL_LIKE_PATTERN.test(combined) || PAYMENT_LIKE_PATTERN.test(combined)) {
    return undefined;
  }
  if (field.type === "email" || EMAIL_FIELD_PATTERN.test(combined)) {
    return { kind: "email" };
  }
  if (field.type === "tel" || PHONE_FIELD_PATTERN.test(combined)) {
    return { kind: "phone" };
  }
  if (NAME_FIELD_PATTERN.test(combined) && !NON_PERSON_NAME_PATTERN.test(combined)) {
    return { kind: "name" };
  }
  if (ADDRESS_FIELD_PATTERN.test(combined)) {
    return { kind: "address" };
  }
  const candidateExtraKey =
    field.extraKey !== undefined &&
    !CREDENTIAL_LIKE_PATTERN.test(field.extraKey) &&
    !PAYMENT_LIKE_PATTERN.test(field.extraKey)
      ? normalizeVaultExtraKey(field.extraKey)
      : normalizeVaultExtraKey(field.label);
  if (candidateExtraKey.length === 0) {
    return undefined;
  }
  return { kind: "extra", extraKey: candidateExtraKey };
}

function summarizeWidgetQuote(widget: Record<string, unknown>): string {
  const prompt =
    typeof widget.prompt === "string" && widget.prompt.trim().length > 0
      ? widget.prompt.replace(/\s+/g, " ").trim()
      : "Question";
  const options = Array.isArray(widget.options) ? widget.options : [];
  const labels = options
    .map((opt) => (isPlainRecord(opt) && typeof opt.label === "string" ? opt.label.trim() : ""))
    .filter((l) => l.length > 0)
    .join(" / ");
  const summary = labels.length > 0 ? `${prompt} \u2014 ${labels}` : prompt;
  return summary.length > 200 ? `${summary.slice(0, 197)}...` : summary;
}

function buildWidgetAnswerNote(targetId: string, quote: string): string {
  const cleanId = targetId.trim();
  const cleanQuote = quote.trim();
  if (cleanId.length === 0 || cleanQuote.length === 0) {
    return "";
  }
  return `[Answering your question ${cleanId}: "${cleanQuote}"]`;
}

function buildModeASubmittedPrompt(
  form: UserFormRequestPayload,
  values: Readonly<Record<string, string>>,
): string {
  const lines = form.fields.map((field) => {
    const raw = values[field.id];
    if (field.type === "checkbox") {
      const state = raw === "true" ? "true" : raw === "false" ? "false" : "(not provided)";
      return `- ${field.label} (${field.id}): ${state}`;
    }
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed.length === 0) {
      return `- ${field.label} (${field.id}): (not provided)`;
    }
    if (field.type === "select" && Array.isArray(field.options)) {
      const matched = field.options.find((o) => o.value === raw || o.value === trimmed);
      if (matched && matched.label !== matched.value) {
        return `- ${field.label} (${field.id}): ${matched.label} (${matched.value})`;
      }
    }
    return `- ${field.label} (${field.id}): ${trimmed}`;
  });
  return `[The user submitted the form "${form.title}":\n${lines.join("\n")}]`;
}

const FILL_FAILED_STATUS_BY_KIND: Readonly<Record<string, string>> = {
  driver_unavailable:
    "FILL FAILED: the host could not reach the box browser (its driver or the browser itself was down), so nothing was written for this field and nothing is known to be wrong with the target",
  target_gone:
    "FILL FAILED: the ref no longer resolves. The page re-rendered or navigated since your snapshot",
  target_missing:
    "FILL FAILED: nothing on the live page matched the target",
  in_unreachable_frame:
    "FILL FAILED: the target sits inside a cross-origin frame the host cannot enter",
  in_closed_shadow:
    "FILL FAILED: the target sits behind a closed shadow root the host cannot reach",
  fill_op_failed:
    "FILL FAILED: the target resolved to a live element but the write errored",
};

function buildSubmitAfterFillLine(
  form: UserFormRequestPayload,
  submit?: { readonly attempted: boolean; readonly succeeded?: boolean },
): string {
  if (form.submitAfterFill !== true) {
    return "The host only processed values; it did NOT click any external submit button and did not navigate.]";
  }
  if (submit?.attempted === true && submit.succeeded === true) {
    return "You asked for submitAfterFill. After filling, the host pressed Enter in the last filled field, so the page may have submitted. Take a fresh page snapshot (never a raw screenshot) to verify.]";
  }
  if (submit?.attempted === true) {
    return "You asked for submitAfterFill, but the Enter-press submit failed after filling. Take a fresh page snapshot and click the site's submit control yourself.]";
  }
  return "You asked for submitAfterFill, but the host did not attempt it because not all targeted one-shot conditions were met.]";
}

/**
 * Mode B status-only continuation prompt (`e4c9fc7` `buildUserFormSubmittedAck` contract).
 * STRICT WRITE-ONLY INVARIANT: Never accepts or interpolates raw `values`!
 */
function buildModeBWriteOnlySubmittedAck(params: {
  readonly form: UserFormRequestPayload;
  readonly outcomes: ReadonlyArray<UserFormFieldOutcome>;
  readonly hasTargets: boolean;
  readonly fillResult?: BrowserFormFillResult;
}): string {
  const { form, outcomes, hasTargets, fillResult } = params;
  const outcomeById = new Map(outcomes.map((o) => [o.id, o]));
  const anyFilled = outcomes.some((o) => o.filled);
  const destinationHost = form.liveHost ?? form.domain;

  const mismatchLines: string[] = [];
  if (fillResult?.domainMismatch != null) {
    const liveHostText =
      fillResult.domainMismatch.liveHost != null
        ? `host ${fillResult.domainMismatch.liveHost}`
        : "host unknown";
    const consentedHost = destinationHost ?? "the destination host shown to the user";
    mismatchLines.push(
      anyFilled
        ? `The host STOPPED filling mid-form: the live page (${liveHostText}) left ${consentedHost}. Remaining values were refused and discarded.`
        : `The host REFUSED to fill: the live page (${liveHostText}) is not ${consentedHost}. NOTHING was written; submitted values were discarded.`,
    );
  }

  const fieldLines = form.fields.map((field) => {
    const outcome = outcomeById.get(field.id);
    const failureKind = fillResult?.fillFailureKinds?.[field.id];
    let status: string;
    if (outcome?.fillFailed === true) {
      status =
        (failureKind !== undefined ? FILL_FAILED_STATUS_BY_KIND[failureKind] : undefined) ??
        "FILL FAILED (the target was gone, unresolvable, or the fill errored)";
    } else if (outcome?.filled === true) {
      status = field.target != null ? "filled into the page" : "stored in write-only vault";
    } else {
      status = field.target != null ? "not filled (no usable browser target)" : "not filled";
    }
    return `- ${field.id} (${field.type}): ${status}`;
  });

  const header = `[The user submitted the form "${form.title}"${destinationHost ? ` for ${destinationHost}` : ""}. ${hasTargets ? "Host fill result:" : "Write-only credential receipt:"}`;
  const writeOnlyFooter =
    "Submitted values are write-only for EVERY field. The host never returns them to you and never logs them. Do NOT take a raw screenshot to inspect a secret field and never ask the user to paste secret values in chat.";

  return [
    header,
    ...mismatchLines,
    ...fieldLines,
    hasTargets
      ? `${writeOnlyFooter}\n${buildSubmitAfterFillLine(form, fillResult?.submit)}`
      : `${writeOnlyFooter}]`,
  ].join("\n");
}

export function buildUserFormDismissedAck(form: Pick<UserFormRequestPayload, "title">): string {
  return `[The user dismissed your form "${form.title}" without submitting it. Treat it as declined: no values were filled, and do not immediately re-issue the same form. Continue the task without it if you can; if the task cannot proceed, send the user a brief message saying what is blocked, then stop and wait for their reply.]`;
}

// ============================================================================
// Default Non-Blocking `SandHost` Wake Adapter
// ============================================================================

function createSandHostTurnWakePort(host: BootedOpenSandHost): FormsWidgetsTurnWakePort {
  return {
    async dispatchWake(req: ContinuationWakeRequest): Promise<void> {
      if (req.kind === "user-form-escalate") {
        return;
      }
      const tm = host.sandHost.transcript as any;
      if (!tm) {
        return;
      }

      if (req.isGroupRoom) {
        if (req.kind === "widget-answer") {
          await tm.sendPrompt(req.prompt, {
            agentId: req.agentId,
            ...(req.replyToId ? { replyToId: req.replyToId } : {}),
            awaitTurn: false,
          });
          return;
        }

        if (
          req.addressedMemberAgentId &&
          typeof tm.sessions?.leaseBackgroundSession === "function" &&
          typeof tm.groupChat?.runGroupTurn === "function"
        ) {
          const lease = await tm.sessions.leaseBackgroundSession(req.agentId);
          try {
            const session = lease.session;
            const epoch = tm.sendPipeline.nextTurnEpoch(session);
            tm.runLifecycle.beginSessionRun(session);
            void tm.runLifecycle
              .enqueueExclusiveRun(
                session.id,
                () =>
                  tm.groupChat.runGroupTurn(session, epoch, {
                    lane: "user",
                    addressed: {
                      memberId: req.addressedMemberAgentId,
                      hiddenPrompt: req.prompt,
                    },
                  }),
                { lane: "user", source: "group" },
              )
              .catch(() => {});
          } finally {
            lease?.[Symbol.dispose]?.();
          }
        }
        return;
      }

      // 1:1 Agent Wake: steer mid-turn runner if active, otherwise `tm.sendPrompt(..., { appendUserMessage: false, awaitTurn: false })`
      const isRunning = Boolean(tm.runLifecycle?.runningAgentIds?.()?.has?.(req.agentId));
      if (isRunning) {
        const liveRunner = tm.runnerRegistry?.runners?.get?.(req.agentId);
        if (liveRunner && typeof liveRunner.steer === "function") {
          const steerRes = liveRunner.steer(req.prompt, {
            messageId: req.offRecordMessageId ?? crypto.randomUUID(),
          });
          if (
            steerRes === true ||
            (typeof steerRes === "object" && steerRes !== null && steerRes.kind === "steered")
          ) {
            return;
          }
        }
      }

      await tm.sendPrompt(req.prompt, {
        agentId: req.agentId,
        ...(req.replyToId ? { replyToId: req.replyToId } : {}),
        appendUserMessage: req.appendVisibleUserMessage,
        ...(req.offRecordMessageId ? { offRecordMessageId: req.offRecordMessageId } : {}),
        awaitTurn: false,
      });
    },
  };
}

// ============================================================================
// Decoded Ledger Row Lookup & Dual-Layer Persistence Helpers
// ============================================================================

interface DecodedActiveLedgerRow {
  readonly seq: bigint;
  readonly updatedSeq: bigint;
  readonly entryId: string;
  readonly entryKind: string;
  readonly body: Record<string, unknown>;
}

function tryDecodeRowBody(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(utf8Decoder.decode(bytes));
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function scanActiveStreamRows(
  ledgerDb: ServerTranscriptLedgerDb,
  agentId: string,
  canonicalSessionId: string,
): DecodedActiveLedgerRow[] {
  const collectedDesc: DecodedActiveLedgerRow[] = [];
  let beforeSeq: bigint | undefined;

  while (true) {
    const page = ledgerDb.listTranscriptEntries({
      agentId,
      sessionId: canonicalSessionId,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      limit: 1000,
    });
    for (const row of page.entries) {
      const body = tryDecodeRowBody(row.body);
      if (body) {
        collectedDesc.push({
          seq: row.seq,
          updatedSeq: row.updatedSeq,
          entryId: row.entryId,
          entryKind: row.entryKind,
          body,
        });
      }
    }
    if (page.nextBeforeSeq === undefined || page.entries.length === 0) {
      break;
    }
    beforeSeq = page.nextBeforeSeq;
  }

  collectedDesc.reverse();
  return collectedDesc;
}

function isHumanUserMessageBody(body: Record<string, unknown>): boolean {
  return (
    body.kind === "message" &&
    body.role === "user" &&
    body.fromAgent == null
  );
}

function isAnsweredOrDismissedWidgetBody(body: Record<string, unknown>): boolean {
  if (body.kind !== "send-message" || !isPlainRecord(body.message) || body.message.type !== "widget") {
    return false;
  }
  return body.respondedValue != null || body.widgetDismissed === true;
}

function hasMoveOnMomentAfterWidget(
  widgetRow: DecodedActiveLedgerRow,
  allRowsAsc: ReadonlyArray<DecodedActiveLedgerRow>,
): boolean {
  const newerRows = allRowsAsc.filter((r) => r.seq > widgetRow.seq);
  if (newerRows.length === 0) {
    return false;
  }

  const widgetReplyTo =
    typeof widgetRow.body.replyTo === "string" && widgetRow.body.replyTo.length > 0
      ? widgetRow.body.replyTo
      : undefined;

  if (widgetReplyTo !== undefined) {
    // Thread-scoped widget: check newer entries within the same thread
    return newerRows.some((r) => {
      const rReply = typeof r.body.replyTo === "string" ? r.body.replyTo : undefined;
      if (rReply !== widgetReplyTo && rReply !== widgetRow.entryId) {
        return false;
      }
      return isHumanUserMessageBody(r.body) || isAnsweredOrDismissedWidgetBody(r.body);
    });
  }

  // Main-surface widget: check newer main-surface entries (or direct replies to this widget)
  return newerRows.some((r) => {
    const rReply =
      typeof r.body.replyTo === "string" && r.body.replyTo.length > 0
        ? r.body.replyTo
        : undefined;
    if (rReply !== undefined && rReply !== widgetRow.entryId) {
      return false;
    }
    return isHumanUserMessageBody(r.body) || isAnsweredOrDismissedWidgetBody(r.body);
  });
}

// ============================================================================
// FormsWidgetsController Implementation
// ============================================================================

export class FormsWidgetsController {
  private readonly deps: FormsWidgetsControllerDeps;
  private readonly inFlightLatches = new Set<string>();
  private readonly defaultHostWakePort: FormsWidgetsTurnWakePort | undefined;

  constructor(deps: FormsWidgetsControllerDeps) {
    this.deps = deps;
    this.defaultHostWakePort = deps.host ? createSandHostTurnWakePort(deps.host) : undefined;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private resolveWakePort(): FormsWidgetsTurnWakePort | undefined {
    return this.deps.wakePort ?? this.defaultHostWakePort;
  }

  private fireWakeNonBlocking(req: ContinuationWakeRequest): void {
    const port = this.resolveWakePort();
    if (!port) {
      return;
    }
    try {
      const maybePromise = port.dispatchWake(req);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => {});
      }
    } catch {
      // Card resolution is already durably committed; swallow wake side-effect errors
    }
  }

  private async authenticateAndAuthorize(
    httpReq: IncomingMessage,
    rawAgentId: unknown,
    rawEntryId: unknown,
  ): Promise<{
    readonly principal: AuthenticatedPrincipal;
    readonly agentId: string;
    readonly entryId: string;
    readonly isGroupRoom: boolean;
  }> {
    const principal = this.deps.authenticateRequest(httpReq);
    if (!principal) {
      throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
    }

    const agentId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
    const entryId = typeof rawEntryId === "string" ? rawEntryId.trim() : "";
    if (agentId.length === 0 || entryId.length === 0) {
      throw ConnectRpcError.invalidArgument("agent_id and entry_id are required");
    }

    const accessResult = await this.deps.authorizeAgentAccess(agentId, principal);
    let isGroupRoom = Boolean(accessResult && accessResult.isGroupRoom === true);

    if (!isGroupRoom && this.deps.host) {
      const tm = this.deps.host.sandHost.transcript as any;
      try {
        if (tm?.sessions?.leaseBackgroundSession && tm?.sessionStore?.agentExists?.(agentId)) {
          const lease = await tm.sessions.leaseBackgroundSession(agentId);
          try {
            if (tm.groupChat?.isGroupSession?.(lease.session) === true) {
              isGroupRoom = true;
            }
          } finally {
            lease?.[Symbol.dispose]?.();
          }
        }
      } catch {
        // Defer to accessResult when agent is standalone in ledgerDb
      }
    }

    return { principal, agentId, entryId, isGroupRoom };
  }

  private async locateTargetEntry(
    agentId: string,
    canonicalSessionId: string,
    entryId: string,
  ): Promise<{
    readonly row: DecodedActiveLedgerRow | undefined;
    readonly allRowsAsc: ReadonlyArray<DecodedActiveLedgerRow>;
  }> {
    let allRowsAsc = scanActiveStreamRows(this.deps.ledgerDb, agentId, canonicalSessionId);
    let row = allRowsAsc.find((r) => r.entryId === entryId);

    if (!row && this.deps.host && canonicalSessionId === "") {
      await flushHostPublisherIfPresent(
        this.deps.host,
        this.deps.flushAgentPublisher,
        agentId,
      );
      allRowsAsc = scanActiveStreamRows(this.deps.ledgerDb, agentId, canonicalSessionId);
      row = allRowsAsc.find((r) => r.entryId === entryId);

      if (!row) {
        const tm = this.deps.host.sandHost.transcript as any;
        if (tm?.sessions?.leaseBackgroundSession && tm?.sessionStore?.agentExists?.(agentId)) {
          const lease = await tm.sessions.leaseBackgroundSession(agentId);
          try {
            const hostEntry = lease.session?.db?.getEntryById?.(entryId);
            if (isPlainRecord(hostEntry) && typeof hostEntry.kind === "string") {
              const seeded = this.deps.ledgerDb.appendOrUpdateEntry({
                agentId,
                sessionId: canonicalSessionId,
                entryId,
                entryKind: hostEntry.kind,
                body: hostEntry,
              });
              allRowsAsc = scanActiveStreamRows(this.deps.ledgerDb, agentId, canonicalSessionId);
              row =
                allRowsAsc.find((r) => r.entryId === entryId) ?? {
                  seq: seeded.seq,
                  updatedSeq: seeded.updatedSeq,
                  entryId,
                  entryKind: seeded.entryKind,
                  body: hostEntry,
                };
            }
          } finally {
            lease?.[Symbol.dispose]?.();
          }
        }
      }
    }

    return { row, allRowsAsc };
  }

  private async persistMutatedCardEntry(params: {
    readonly agentId: string;
    readonly canonicalSessionId: string;
    readonly seq: bigint;
    readonly entryId: string;
    readonly mutator: (current: Record<string, unknown>) => Record<string, unknown>;
    readonly fallbackBase: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    let mutatedBody = params.mutator(params.fallbackBase);

    if (this.deps.host && params.canonicalSessionId === "") {
      const tm = this.deps.host.sandHost.transcript as any;
      if (tm?.sessions?.leaseBackgroundSession && tm?.sessionStore?.agentExists?.(params.agentId)) {
        const lease = await tm.sessions.leaseBackgroundSession(params.agentId);
        try {
          const session = lease.session;
          if (typeof session?.db?.updateTranscriptEntry === "function") {
            const dbUpdated = session.db.updateTranscriptEntry(
              params.entryId,
              (candidate: Record<string, unknown>) => params.mutator(candidate),
            );
            if (isPlainRecord(dbUpdated)) {
              mutatedBody = dbUpdated;
            }
          }
          const isActiveOnScreen =
            tm.sessions.activeSession?.id === params.agentId &&
            tm.sessions.inMemoryTranscriptAgentId === params.agentId;
          if (isActiveOnScreen && typeof tm.updateEntry === "function") {
            const liveUpdated = tm.updateEntry(
              params.entryId,
              (candidate: Record<string, unknown>) => params.mutator(candidate),
            );
            if (isPlainRecord(liveUpdated)) {
              mutatedBody = liveUpdated;
            }
          }
          tm.roster?.emit?.({ type: "updated", entry: mutatedBody }, params.agentId);
        } finally {
          lease?.[Symbol.dispose]?.();
        }
        await flushHostPublisherIfPresent(
          this.deps.host,
          this.deps.flushAgentPublisher,
          params.agentId,
        );
      }
    }

    this.deps.ledgerDb.appendOrUpdateEntry({
      agentId: params.agentId,
      sessionId: params.canonicalSessionId,
      seq: params.seq,
      entryId: params.entryId,
      entryKind: "send-message",
      body: mutatedBody,
    });

    return mutatedBody;
  }

  // --------------------------------------------------------------------------
  // 1. RespondGrokBotWidget
  // --------------------------------------------------------------------------
  public async handleRespondGrokBotWidget(
    req: Record<string, unknown>,
    ctx: ConnectHandlerContext,
  ): Promise<Record<string, unknown>> {
    const { agentId, entryId, isGroupRoom } = await this.authenticateAndAuthorize(
      ctx.req,
      req.agentId,
      req.entryId,
    );
    const canonicalSessionId = normalizeGrokBotSessionId(
      typeof req.sessionId === "string" ? req.sessionId : "",
    );

    const latchKey = `${agentId}\0${canonicalSessionId}\0${entryId}`;
    if (this.inFlightLatches.has(latchKey)) {
      return { accepted: false };
    }
    this.inFlightLatches.add(latchKey);

    try {
      // Microtask yield guarantees deterministic concurrency latch behavior across overlapping requests
      await Promise.resolve();

      const rawValue = typeof req.value === "string" ? req.value : "";
      const trimmedValue = rawValue.trim();
      if (trimmedValue.length === 0) {
        return { accepted: false };
      }

      const { row, allRowsAsc } = await this.locateTargetEntry(
        agentId,
        canonicalSessionId,
        entryId,
      );
      if (!row || row.entryKind !== "send-message" || row.body.kind !== "send-message") {
        return { accepted: false };
      }
      const msg = row.body.message;
      if (!isPlainRecord(msg) || msg.type !== "widget" || !isPlainRecord(msg.widget)) {
        return { accepted: false };
      }
      if (row.body.respondedValue != null || row.body.widgetDismissed === true) {
        return { accepted: false };
      }
      if (msg.widget.dismissOnMoveOn === true && hasMoveOnMomentAfterWidget(row, allRowsAsc)) {
        return { accepted: false };
      }

      const updatedWidgetBody = await this.persistMutatedCardEntry({
        agentId,
        canonicalSessionId,
        seq: row.seq,
        entryId,
        fallbackBase: row.body,
        mutator: (current) => {
          const {
            widgetSkipped: _skipped,
            respondedValueEchoed: _prevEchoed,
            wakeOutcomeUnseen: _prevUnseen,
            ...rest
          } = current;
          if (isGroupRoom) {
            return {
              ...rest,
              respondedValue: trimmedValue,
              respondedValueEchoed: true,
            };
          }
          return {
            ...rest,
            respondedValue: trimmedValue,
            wakeOutcomeUnseen: true,
          };
        },
      });

      if (isGroupRoom) {
        // When `deps.host` uses the default SandHost wake adapter (and canonicalSessionId === ""),
        // `tm.sendPrompt(trimmedValue, { agentId, replyToId: entryId, awaitTurn: false })` appends the
        // room user reply bubble automatically. Otherwise (standalone ledgerDb or custom wakePort),
        // append the visible room user reply bubble with `replyTo` / `replyToId: entryId` directly.
        const usesDefaultHostSendPrompt =
          Boolean(this.deps.host) && !this.deps.wakePort && canonicalSessionId === "";
        if (!usesDefaultHostSendPrompt) {
          const replyEntryId = `entry_room_reply_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
          const roomReplyEntry: Record<string, unknown> = {
            id: replyEntryId,
            kind: "message",
            role: "user",
            content: trimmedValue,
            replyTo: entryId,
            replyToId: entryId,
            isStreaming: false,
            timestampMs: this.now(),
          };
          await appendEntryToHostAndLedger({
            ledgerDb: this.deps.ledgerDb,
            host: this.deps.host,
            flushAgentPublisher: this.deps.flushAgentPublisher,
            agentId,
            sessionId: canonicalSessionId,
            entryId: replyEntryId,
            entryKind: "message",
            entryBody: roomReplyEntry,
          });
        }

        this.fireWakeNonBlocking({
          kind: "widget-answer",
          agentId,
          sessionId: canonicalSessionId,
          entryId,
          prompt: trimmedValue,
          isGroupRoom: true,
          appendVisibleUserMessage: true,
          replyToId: entryId,
        });

        return { accepted: true };
      }

      const widgetPayload = (updatedWidgetBody.message as Record<string, unknown>)
        .widget as Record<string, unknown>;
      const note = buildWidgetAnswerNote(entryId, summarizeWidgetQuote(widgetPayload));
      const fullPrompt = note.length > 0 ? `${note}\n${trimmedValue}` : trimmedValue;
      const replyToId =
        typeof updatedWidgetBody.replyTo === "string" && updatedWidgetBody.replyTo.length > 0
          ? updatedWidgetBody.replyTo
          : undefined;

      this.fireWakeNonBlocking({
        kind: "widget-answer",
        agentId,
        sessionId: canonicalSessionId,
        entryId,
        prompt: fullPrompt,
        isGroupRoom: false,
        appendVisibleUserMessage: false,
        ...(replyToId ? { replyToId } : {}),
        offRecordMessageId: `${SAND_WIDGET_ANSWER_MESSAGE_ID_PREFIX}${entryId}`,
      });

      return { accepted: true };
    } finally {
      this.inFlightLatches.delete(latchKey);
    }
  }

  // --------------------------------------------------------------------------
  // 2. DismissGrokBotWidget
  // --------------------------------------------------------------------------
  public async handleDismissGrokBotWidget(
    req: Record<string, unknown>,
    ctx: ConnectHandlerContext,
  ): Promise<Record<string, unknown>> {
    const { agentId, entryId } = await this.authenticateAndAuthorize(
      ctx.req,
      req.agentId,
      req.entryId,
    );
    const canonicalSessionId = normalizeGrokBotSessionId(
      typeof req.sessionId === "string" ? req.sessionId : "",
    );

    const latchKey = `${agentId}\0${canonicalSessionId}\0${entryId}`;
    if (this.inFlightLatches.has(latchKey)) {
      return { accepted: false };
    }
    this.inFlightLatches.add(latchKey);

    try {
      await Promise.resolve();

      const { row } = await this.locateTargetEntry(agentId, canonicalSessionId, entryId);
      if (!row || row.entryKind !== "send-message" || row.body.kind !== "send-message") {
        return { accepted: false };
      }
      const msg = row.body.message;
      if (!isPlainRecord(msg) || msg.type !== "widget" || !isPlainRecord(msg.widget)) {
        return { accepted: false };
      }
      if (row.body.respondedValue != null || row.body.widgetDismissed === true) {
        return { accepted: false };
      }

      await this.persistMutatedCardEntry({
        agentId,
        canonicalSessionId,
        seq: row.seq,
        entryId,
        fallbackBase: row.body,
        mutator: (current) => {
          const { widgetSkipped: _skipped, ...rest } = current;
          return {
            ...rest,
            widgetDismissed: true,
          };
        },
      });

      // Matching `e4c9fc7` (`L741760`): dismissing a widget does NOT wake an LLM turn.
      return { accepted: true };
    } finally {
      this.inFlightLatches.delete(latchKey);
    }
  }

  // --------------------------------------------------------------------------
  // 3. SubmitGrokBotUserForm
  // --------------------------------------------------------------------------
  public async handleSubmitGrokBotUserForm(
    req: Record<string, unknown>,
    ctx: ConnectHandlerContext,
  ): Promise<Record<string, unknown>> {
    const { principal, agentId, entryId, isGroupRoom } = await this.authenticateAndAuthorize(
      ctx.req,
      req.agentId,
      req.entryId,
    );
    const canonicalSessionId = normalizeGrokBotSessionId(
      typeof req.sessionId === "string" ? req.sessionId : "",
    );

    const latchKey = `${agentId}\0${canonicalSessionId}\0${entryId}`;
    if (this.inFlightLatches.has(latchKey)) {
      return { accepted: false };
    }
    this.inFlightLatches.add(latchKey);

    try {
      await Promise.resolve();

      const rawValuesObj = isPlainRecord(req.values) ? req.values : {};
      const values: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawValuesObj)) {
        if (typeof v === "string") {
          values[k] = v;
        } else if (v !== undefined && v !== null) {
          values[k] = String(v);
        }
      }

      const { row } = await this.locateTargetEntry(agentId, canonicalSessionId, entryId);
      if (!row || row.entryKind !== "send-message" || row.body.kind !== "send-message") {
        return { accepted: false };
      }
      const msg = row.body.message;
      if (!isPlainRecord(msg) || msg.type !== "user-form" || !isPlainRecord(msg.formRequest)) {
        return { accepted: false };
      }

      if (row.body.formResolution != null) {
        // Idempotent client wake-reconciliation safety (§5.2 Step 3)
        if (Object.keys(values).length === 0 && row.body.formResolution === "submitted") {
          return { accepted: true };
        }
        return { accepted: false };
      }

      const form = normalizeUserFormRequestPayload(msg.formRequest);

      // Required-field & select/email validation before any state mutation
      for (const field of form.fields) {
        const rawVal = values[field.id];
        if (field.required === true) {
          if (field.type === "checkbox" && rawVal !== "true") {
            return {
              accepted: false,
              refusal: {
                failureCode: USER_FORM_REFUSAL_FAILURE_CODE,
                message: clampRefusalMessage(`Required field "${field.label}" is missing.`),
              },
            };
          }
          if (field.type !== "checkbox" && (rawVal ?? "").trim().length === 0) {
            return {
              accepted: false,
              refusal: {
                failureCode: USER_FORM_REFUSAL_FAILURE_CODE,
                message: clampRefusalMessage(`Required field "${field.label}" is missing.`),
              },
            };
          }
        }
        if (
          field.type === "select" &&
          Array.isArray(field.options) &&
          field.options.length > 0 &&
          typeof rawVal === "string" &&
          rawVal.trim().length > 0
        ) {
          const validOption = field.options.some(
            (opt) => opt.value === rawVal || opt.value === rawVal.trim(),
          );
          if (!validOption) {
            return {
              accepted: false,
              refusal: {
                failureCode: USER_FORM_REFUSAL_FAILURE_CODE,
                message: clampRefusalMessage(`Invalid option selected for "${field.label}".`),
              },
            };
          }
        }
        if (
          field.type === "email" &&
          typeof rawVal === "string" &&
          rawVal.trim().length > 0 &&
          !rawVal.trim().includes("@")
        ) {
          return {
            accepted: false,
            refusal: {
              failureCode: USER_FORM_REFUSAL_FAILURE_CODE,
              message: clampRefusalMessage(`Field "${field.label}" must be a valid email address.`),
            },
          };
        }
      }

      if (this.deps.validateUserFormSubmission) {
        const customFailure = await this.deps.validateUserFormSubmission({
          agentId,
          sessionId: canonicalSessionId,
          entryId,
          form,
          values,
          principal,
        });
        if (customFailure) {
          return {
            accepted: false,
            refusal: {
              failureCode: customFailure.failureCode ?? USER_FORM_REFUSAL_FAILURE_CODE,
              message: clampRefusalMessage(customFailure.message),
            },
          };
        }
      }

      const authorId =
        isPlainRecord(row.body.author) && typeof row.body.author.id === "string"
          ? row.body.author.id
          : undefined;
      const fillAgentId = isGroupRoom && authorId ? authorId : agentId;
      const originHost = form.liveHost ?? form.domain;
      const saveToVault = req.saveToVault === true;
      const vaultScope: "personal" | "agent" =
        Number(req.vaultTarget ?? 0) === GROK_BOT_USER_FORM_VAULT_TARGET_AGENT
          ? "agent"
          : "personal";
      const ownerUserId = String(principal.sub || principal.authId || principal.userId);
      const nowMs = this.now();

      const modeA = isModeAStructuredUserForm(form);
      let resolution: UserFormResolution;
      let outcomes: UserFormFieldOutcome[];
      let wakePrompt: string;

      if (modeA) {
        // --------------------------------------------------------------------
        // Mode A: Non-secret, target-less structured in-chat form
        // --------------------------------------------------------------------
        outcomes = form.fields.map((field) => {
          const rawVal = values[field.id];
          const filled =
            field.type === "checkbox"
              ? rawVal === "true"
              : typeof rawVal === "string" && rawVal.trim().length > 0;
          return {
            id: field.id,
            filled,
            ...(filled && rawVal !== undefined
              ? { submittedValue: field.type === "checkbox" ? "true" : rawVal }
              : {}),
          };
        });
        resolution = "submitted";
        wakePrompt = buildModeASubmittedPrompt(form, values);
      } else {
        // --------------------------------------------------------------------
        // Mode B: Write-Only Secret / `secureValues` / Browser-Targeted Form
        // STRICT INVARIANT: `submittedValue` MUST NEVER appear on `outcomes`,
        // and plaintext `values` MUST NEVER appear in logs or `wakePrompt`!
        // --------------------------------------------------------------------
        const targetedFields = form.fields.filter((f) => f.target != null);
        let fillResult: BrowserFormFillResult | undefined;

        if (targetedFields.length > 0) {
          if (this.deps.browserFormFiller) {
            const fillInputs: BrowserFormFillFieldInput[] = targetedFields
              .filter((f) => {
                const rawVal = values[f.id];
                return f.type === "checkbox"
                  ? rawVal === "true" || rawVal === "false"
                  : typeof rawVal === "string" && rawVal.length > 0;
              })
              .map((field) => ({
                field,
                value: values[field.id]!,
              }));

            fillResult = await this.deps.browserFormFiller.fill({
              agentId: fillAgentId,
              values: fillInputs,
              ...(originHost !== undefined ? { consentedHost: originHost } : {}),
              submitAfterFill: form.submitAfterFill === true,
            });
          } else {
            const driverFailureKinds: Record<string, string> = {};
            for (const tf of targetedFields) {
              driverFailureKinds[tf.id] = "driver_unavailable";
            }
            fillResult = {
              outcomes: targetedFields.map((tf) => ({
                id: tf.id,
                filled: false,
                fillFailed: true,
              })),
              fillFailureKinds: driverFailureKinds,
            };
          }
        }

        // Write-only secret fields persistence into optional Vault secret sink
        const secretFieldsToStore: VaultSecretEntry[] = [];
        for (const field of form.fields) {
          if (field.target == null || isSecretUserFormField(field) || form.secureValues === true) {
            const rawVal = values[field.id];
            const hasVal =
              field.type === "checkbox"
                ? rawVal === "true"
                : typeof rawVal === "string" && rawVal.trim().length > 0;
            if (hasVal && (isSecretUserFormField(field) || form.secureValues === true)) {
              secretFieldsToStore.push({
                scope: vaultScope,
                ownerUserId,
                agentId: fillAgentId,
                entryId,
                ...(typeof row.body.formRequestId === "string"
                  ? { formRequestId: row.body.formRequestId }
                  : {}),
                fieldId: field.id,
                label: field.label,
                fieldType: field.type,
                value: rawVal!,
                ...(originHost !== undefined ? { originHost } : {}),
                updatedAtMs: nowMs,
              });
            }
          }
        }

        let secretStorageDisposition: Readonly<Record<string, "stored" | "replaced">> | undefined;
        if (secretFieldsToStore.length > 0 && this.deps.vaultPort?.saveSecretFields) {
          const maybeMap = await this.deps.vaultPort.saveSecretFields(secretFieldsToStore);
          if (isPlainRecord(maybeMap)) {
            secretStorageDisposition = maybeMap as Readonly<Record<string, "stored" | "replaced">>;
          }
        }

        const fillOutcomeById = new Map(
          (fillResult?.outcomes ?? []).map((o) => [o.id, o]),
        );

        outcomes = form.fields.map((field) => {
          if (field.target != null) {
            const fo = fillOutcomeById.get(field.id);
            const filled = fo?.filled === true && fillResult?.domainMismatch == null;
            const fillFailed =
              fo?.fillFailed === true ||
              (fillResult?.domainMismatch != null && fo !== undefined);
            // Explicitly construct ONLY `{ id, filled, fillFailed? }` — ZERO `submittedValue`!
            return {
              id: field.id,
              filled,
              ...(fillFailed ? { fillFailed: true } : {}),
            };
          }

          const rawVal = values[field.id];
          const filled =
            field.type === "checkbox"
              ? rawVal === "true"
              : typeof rawVal === "string" && rawVal.trim().length > 0;
          const storageState = secretStorageDisposition?.[field.id] ??
            (filled && form.secureValues === true ? "stored" : undefined);

          // Explicitly construct ONLY `{ id, filled, secureValueStorage? }` — ZERO `submittedValue`!
          return {
            id: field.id,
            filled,
            ...(storageState !== undefined ? { secureValueStorage: storageState } : {}),
          };
        });

        const anyFillFailed =
          outcomes.some((o) => o.fillFailed === true) || fillResult?.domainMismatch != null;
        resolution = anyFillFailed ? "fill_failed" : "submitted";
        wakePrompt = buildModeBWriteOnlySubmittedAck({
          form,
          outcomes,
          hasTargets: targetedFields.length > 0,
          ...(fillResult !== undefined ? { fillResult } : {}),
        });
      }

      await this.persistMutatedCardEntry({
        agentId,
        canonicalSessionId,
        seq: row.seq,
        entryId,
        fallbackBase: row.body,
        mutator: (current) => {
          const { formSubmissionEffect: _omittedEffect, ...rest } = current;
          return {
            ...rest,
            formResolution: resolution,
            formFieldOutcomes: outcomes,
            ...(!isGroupRoom ? { wakeOutcomeUnseen: true } : {}),
          };
        },
      });

      // Persist eligible non-secret fields to Vault when `saveToVault === true && resolution === "submitted"`
      if (resolution === "submitted" && saveToVault && this.deps.vaultPort) {
        const savableEntries: VaultSavedEntry[] = [];
        const outcomeById = new Map(outcomes.map((o) => [o.id, o]));
        for (const field of form.fields) {
          if (form.secureValues === true || isSecretUserFormField(field)) {
            continue;
          }
          const classification = classifyVaultSavableField(field);
          if (!classification) {
            continue;
          }
          const rawVal = values[field.id];
          const trimmedVal = typeof rawVal === "string" ? rawVal.trim() : "";
          const fieldOutcome = outcomeById.get(field.id);
          if (trimmedVal.length === 0 || fieldOutcome?.filled !== true) {
            continue;
          }
          savableEntries.push({
            scope: vaultScope,
            ownerUserId,
            ...(vaultScope === "agent" ? { agentId: fillAgentId } : {}),
            fieldId: field.id,
            label: field.label,
            kind: classification.kind,
            ...(classification.extraKey !== undefined
              ? { extraKey: classification.extraKey }
              : {}),
            value: trimmedVal,
            ...(originHost !== undefined ? { originHost } : {}),
            updatedAtMs: nowMs,
          });
        }

        if (savableEntries.length > 0) {
          await this.deps.vaultPort.saveSubmittedFields(savableEntries);
        }
      }

      this.fireWakeNonBlocking({
        kind: "user-form-submit",
        agentId,
        sessionId: canonicalSessionId,
        entryId,
        prompt: wakePrompt,
        isGroupRoom,
        appendVisibleUserMessage: false,
        offRecordMessageId: `user-form-submit:${entryId}`,
        ...(isGroupRoom && authorId ? { addressedMemberAgentId: authorId } : {}),
      });

      return { accepted: true };
    } finally {
      this.inFlightLatches.delete(latchKey);
    }
  }

  // --------------------------------------------------------------------------
  // 4. DismissGrokBotUserForm
  // --------------------------------------------------------------------------
  public async handleDismissGrokBotUserForm(
    req: Record<string, unknown>,
    ctx: ConnectHandlerContext,
  ): Promise<Record<string, unknown>> {
    const { agentId, entryId, isGroupRoom } = await this.authenticateAndAuthorize(
      ctx.req,
      req.agentId,
      req.entryId,
    );
    const canonicalSessionId = normalizeGrokBotSessionId(
      typeof req.sessionId === "string" ? req.sessionId : "",
    );

    const latchKey = `${agentId}\0${canonicalSessionId}\0${entryId}`;
    if (this.inFlightLatches.has(latchKey)) {
      return { accepted: false };
    }
    this.inFlightLatches.add(latchKey);

    try {
      await Promise.resolve();

      const { row } = await this.locateTargetEntry(agentId, canonicalSessionId, entryId);
      if (!row || row.entryKind !== "send-message" || row.body.kind !== "send-message") {
        return { accepted: false };
      }
      const msg = row.body.message;
      if (!isPlainRecord(msg) || msg.type !== "user-form" || !isPlainRecord(msg.formRequest)) {
        return { accepted: false };
      }
      if (row.body.formResolution != null) {
        return { accepted: false };
      }

      const form = normalizeUserFormRequestPayload(msg.formRequest);
      const rawMode = Number(req.mode ?? GROK_BOT_USER_FORM_DISMISS_MODE_UNSPECIFIED);
      const isEscalated = rawMode === GROK_BOT_USER_FORM_DISMISS_MODE_ESCALATED;
      const resolution: UserFormResolution = isEscalated ? "escalated" : "dismissed";

      const authorId =
        isPlainRecord(row.body.author) && typeof row.body.author.id === "string"
          ? row.body.author.id
          : undefined;

      await this.persistMutatedCardEntry({
        agentId,
        canonicalSessionId,
        seq: row.seq,
        entryId,
        fallbackBase: row.body,
        mutator: (current) => {
          const { formSubmissionEffect: _omittedEffect, ...rest } = current;
          return {
            ...rest,
            formResolution: resolution,
            ...(!isEscalated && !isGroupRoom ? { wakeOutcomeUnseen: true } : {}),
          };
        },
      });

      if (isEscalated) {
        const trimmedInstruction = form.instruction.trim();
        const instruction = trimmedInstruction.length > 0 ? trimmedInstruction : form.title;
        const boxRequestId = `box_req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const handoffEntryId = `entry_box_handoff_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
        const handoffEntry: Record<string, unknown> = {
          id: handoffEntryId,
          kind: "send-message",
          timestampMs: this.now(),
          streaming: false,
          boxRequestId,
          boxInstruction: instruction,
          ...(isPlainRecord(row.body.author) ? { author: row.body.author } : {}),
          message: {
            type: "text",
            content: instruction,
          },
        };

        await appendEntryToHostAndLedger({
          ledgerDb: this.deps.ledgerDb,
          host: this.deps.host,
          flushAgentPublisher: this.deps.flushAgentPublisher,
          agentId,
          sessionId: canonicalSessionId,
          entryId: handoffEntryId,
          entryKind: "send-message",
          entryBody: handoffEntry,
        });

        // Escalation hands control to the user's sandbox desktop and leaves the agent parked (no LLM wake).
        return { accepted: true };
      }

      this.fireWakeNonBlocking({
        kind: "user-form-dismiss",
        agentId,
        sessionId: canonicalSessionId,
        entryId,
        prompt: buildUserFormDismissedAck(form),
        isGroupRoom,
        appendVisibleUserMessage: false,
        offRecordMessageId: `user-form-dismiss:${entryId}`,
        ...(isGroupRoom && authorId ? { addressedMemberAgentId: authorId } : {}),
      });

      return { accepted: true };
    } finally {
      this.inFlightLatches.delete(latchKey);
    }
  }

  // --------------------------------------------------------------------------
  // ConnectRPC Dispatcher Registration
  // --------------------------------------------------------------------------
  public register(dispatcher: MutableConnectRpcDispatcher): FormsWidgetsControllerHandle {
    const grokSvc = AISERVER_V1_SERVICES_BY_TYPE_NAME.get("aiserver.v1.GrokBotService");
    if (!grokSvc) {
      throw new Error("aiserver.v1.GrokBotService descriptor is missing from registry");
    }

    const bindUnary = (
      localMethodKey: string,
      methodName: string,
      fn: (req: Record<string, unknown>, ctx: ConnectHandlerContext) => Promise<Record<string, unknown>>,
    ): void => {
      const desc = grokSvc.methods[localMethodKey];
      if (!desc) {
        throw new Error(`Missing GrokBotService method descriptor for ${methodName}`);
      }
      const fullKey = `aiserver.v1.GrokBotService/${methodName}`;
      dispatcher.implementedReadMethods?.add(fullKey);
      dispatcher.implementedReadMethods?.add(methodName);
      dispatcher.unary[fullKey] = async (reqMsg, ctx) => {
        const out = await fn(reqMsg as unknown as Record<string, unknown>, ctx);
        return new ctx.method.O(out as PartialMessage<AnyMessage>);
      };
    };

    bindUnary("respondGrokBotWidget", "RespondGrokBotWidget", (req, ctx) =>
      this.handleRespondGrokBotWidget(req, ctx),
    );
    bindUnary("dismissGrokBotWidget", "DismissGrokBotWidget", (req, ctx) =>
      this.handleDismissGrokBotWidget(req, ctx),
    );
    bindUnary("submitGrokBotUserForm", "SubmitGrokBotUserForm", (req, ctx) =>
      this.handleSubmitGrokBotUserForm(req, ctx),
    );
    bindUnary("dismissGrokBotUserForm", "DismissGrokBotUserForm", (req, ctx) =>
      this.handleDismissGrokBotUserForm(req, ctx),
    );

    return {
      dispatcher,
      controller: this,
      registeredMethods: REGISTERED_FORMS_WIDGETS_METHODS,
    };
  }
}

/**
 * Zero-conflict modular registration helper for UserForm and Widget ConnectRPC handlers.
 */
export function registerFormsWidgetsController(
  dispatcher: MutableConnectRpcDispatcher,
  deps: FormsWidgetsControllerDeps,
): FormsWidgetsControllerHandle {
  const controller = new FormsWidgetsController(deps);
  return controller.register(dispatcher);
}
