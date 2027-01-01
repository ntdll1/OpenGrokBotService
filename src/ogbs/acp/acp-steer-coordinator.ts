import crypto from "node:crypto";

export type AcpCliTarget = "claude" | "codex" | "agy" | "cursor";

export type AcpHookEventName =
  | "PreToolUse"
  | "PostToolUse"
  | "PreInvocation"
  | "Stop"
  | "preToolUse"
  | "postToolUse"
  | "stop"
  | "afterAgentThought"
  | "afterAgentResponse";

export type SteerItemStatus = "PENDING" | "LEASED" | "COMMITTED";

export interface QueuedSteerItem {
  readonly steerId: string;
  readonly messageId?: string;
  readonly text: string;
  readonly enqueuedAtMs: number;
  status: SteerItemStatus;
  leasedEpoch: number | null;
  textDelivered: boolean;
}

export interface EnqueueSteerInput {
  readonly steerId?: string;
  readonly messageId?: string;
  readonly text: string;
}

export interface SteerDrainRequest {
  readonly ogbsSessionId: string;
  readonly token?: string;
  readonly authorizationHeader?: string;
  readonly cli: AcpCliTarget;
  readonly event: AcpHookEventName | string;
  readonly toolName?: string;
  readonly rawToolName?: string;
  readonly invocationNum?: number;
}

export type SteerDrainHookOutput = Record<string, unknown>;

export interface SteerDrainHttpResponse {
  readonly statusCode: 200 | 400 | 401;
  readonly body: SteerDrainHookOutput;
}

export interface SessionSteerSnapshot {
  readonly ogbsSessionId: string;
  readonly currentStepEpoch: number;
  readonly hadToolActivitySinceEpoch: boolean;
  readonly items: ReadonlyArray<Readonly<QueuedSteerItem>>;
}

export interface AcpSteerCoordinatorOptions {
  readonly hmacSecret?: string | Buffer;
  readonly isMutatingOrSlowTool?: (toolName: string) => boolean;
  readonly mutatingTools?: ReadonlySet<string> | ReadonlyArray<string>;
  readonly readOnlyFastTools?: ReadonlySet<string> | ReadonlyArray<string>;
  readonly requireTokenOnDrain?: boolean;
  readonly now?: () => number;
}

export const LOCAL_HOST_TOOLS_DISABLED_REASON =
  "Local host tools are disabled. Use the ogbs MCP sandbox tools instead.";

export const SHORT_SAME_EPOCH_SKIP_NOTICE =
  "Skipped due to new user message above. Output a brief text acknowledgement before calling tools.";

export const AGY_PRE_TOOL_SKIP_REASON =
  "Skipped because the user sent a new message; review the incoming user message before proceeding.";

export const AGY_STOP_CONTINUE_REASON =
  "A new user message arrived while finishing the response.";

/**
 * Standard `OpenGrokBotService` `turn-toolset` & `InternalMcpToolBridge` sandbox/session tool names.
 * Shared with Cursor Agent `MCP:<toolName>` hook allowlist generation (`AcpProcessSupervisor`).
 */
export const DEFAULT_OGBS_TURN_TOOLSET_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  "SendMessage",
  "SendToUser",
  "UpdateState",
  "RequestUserForm",
  "RemapUserFormTargets",
  "ReactToMessage",
  "UpdateMemory",
  "RecallMemory",
  "SortMemories",
  "UpdateRoutine",
  "UpdateSkill",
  "ProposeSkills",
  "ProposeCarryOver",
  "UpdateProfile",
  "UpdateAvatar",
  "UpdateAppHome",
  "CreateBotShareJson",
  "SendFeedback",
  "ReadTranscript",
  "ReadAgentActivity",
  "SendToAgent",
  "CreateAgent",
  "UpdateAgent",
  "SetPrimaryBot",
  "ListSections",
  "CreateChannel",
  "UpdateChannel",
  "DisconnectChannel",
  "CreateTask",
  "UpdateTask",
  "ReadTask",
  "WriteDocument",
  "ReadDocument",
  "ListDocuments",
  "WriteDocumentAsset",
  "WriteCanvas",
  "ReadCanvas",
  "Subagent",
  "Task",
  "GetDynamicTools",
  "WakeParent",
  "CheckSubagent",
  "MessageSubagent",
  "StopSubagent",
  "RequestVirtualCard",
  "CheckSubscriptionUsage",
  "Shell",
  "AwaitShell",
  "Read",
  "Write",
  "StrReplace",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "Ls",
  "Delete",
  "CopyToBox",
  "CopyFromBox",
  "DownloadFile",
  "UploadFile",
  "ListMachines",
  "Computer",
  "Screenshot",
  "WebSearch",
  "WebFetch",
  "ListAgentStores",
  "ListAgentStoreEntries",
  "ListAgentStoreFiles",
  "ReadAgentStoreFile",
  "WriteAgentStoreDocument",
  "SetAgentStoreDocumentVisibility",
  "MintAgentStoreToken",
  "browser_navigate",
  "browser_navigate_back",
  "browser_click",
  "browser_hover",
  "browser_type",
  "browser_press_key",
  "browser_fill_form",
  "browser_select_option",
  "browser_drag",
  "browser_drop",
  "browser_file_upload",
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_evaluate",
  "browser_run_code",
  "browser_console_messages",
  "browser_handle_dialog",
  "browser_network_requests",
  "browser_network_request",
  "browser_resize",
  "browser_tabs",
  "browser_wait_for",
  "browser_find",
  "browser_close",
  "BrowserNavigate",
  "BrowserNavigateBack",
  "BrowserClick",
  "BrowserHover",
  "BrowserType",
  "BrowserPressKey",
  "BrowserFillForm",
  "BrowserSelectOption",
  "BrowserDrag",
  "BrowserDrop",
  "BrowserFileUpload",
  "BrowserSnapshot",
  "BrowserScreenshot",
  "BrowserTakeScreenshot",
  "BrowserEvaluate",
  "BrowserRunCode",
  "BrowserConsoleMessages",
  "BrowserHandleDialog",
  "BrowserNetworkRequests",
  "BrowserResize",
  "BrowserTabs",
  "BrowserWaitFor",
  "BrowserFind",
  "BrowserClose",
]);

/**
 * Fast, side-effect-free read-only tools allowed to complete without `PreToolUse` interruption;
 * pending steers are injected on their `PostToolUse` (Claude/Codex/Cursor) or next `PreInvocation` (`agy`).
 */
export const DEFAULT_READONLY_FAST_TOOLS: ReadonlySet<string> = new Set<string>([
  "Read",
  "Glob",
  "Grep",
  "Ls",
  "ReadCanvas",
  "ReadDocument",
  "ListDocuments",
  "ReadTask",
  "ReadTranscript",
  "ReadAgentActivity",
  "ListSections",
  "ListMachines",
  "RecallMemory",
  "GetDynamicTools",
  "CheckSubagent",
  "CheckSubscriptionUsage",
  "ListAgentStores",
  "ListAgentStoreEntries",
  "ListAgentStoreFiles",
  "ReadAgentStoreFile",
]);

/**
 * Explicit mutating, user-visible side-effect, or potentially slow tools interrupted on `PreToolUse`
 * whenever a mid-turn user steer is `PENDING` or `LEASED` in the current `step_epoch`.
 */
export const DEFAULT_MUTATING_OR_SLOW_TOOLS: ReadonlySet<string> = new Set<string>([
  "Shell",
  "AwaitShell",
  "Write",
  "StrReplace",
  "Edit",
  "MultiEdit",
  "Delete",
  "CopyToBox",
  "CopyFromBox",
  "DownloadFile",
  "UploadFile",
  "Computer",
  "Screenshot",
  "WebSearch",
  "WebFetch",
  "SendMessage",
  "SendToUser",
  "RequestUserForm",
  "RemapUserFormTargets",
  "ReactToMessage",
  "UpdateState",
  "UpdateMemory",
  "SortMemories",
  "UpdateRoutine",
  "UpdateSkill",
  "ProposeSkills",
  "ProposeCarryOver",
  "UpdateProfile",
  "UpdateAvatar",
  "UpdateAppHome",
  "CreateBotShareJson",
  "SendFeedback",
  "SendToAgent",
  "CreateAgent",
  "UpdateAgent",
  "SetPrimaryBot",
  "CreateChannel",
  "UpdateChannel",
  "DisconnectChannel",
  "CreateTask",
  "UpdateTask",
  "WriteDocument",
  "WriteDocumentAsset",
  "WriteCanvas",
  "WriteAgentStoreDocument",
  "SetAgentStoreDocumentVisibility",
  "MintAgentStoreToken",
  "Subagent",
  "Task",
  "WakeParent",
  "MessageSubagent",
  "StopSubagent",
  "RequestVirtualCard",
]);

export function normalizeBareMcpToolName(toolName: string | undefined): string {
  if (typeof toolName !== "string") {
    return "";
  }
  const trimmed = toolName.trim();
  if (!trimmed) {
    return "";
  }
  const claudeOrCodex = /^mcp__ogbs__([A-Za-z0-9_]+)$/.exec(trimmed);
  if (claudeOrCodex) {
    return claudeOrCodex[1]!;
  }
  const agy = /^mcp_ogbs_([A-Za-z0-9_]+)$/.exec(trimmed);
  if (agy) {
    return agy[1]!;
  }
  const cursor = /^MCP:([A-Za-z0-9_]+)$/.exec(trimmed);
  if (cursor) {
    return cursor[1]!;
  }
  return trimmed;
}

/**
 * Classifies whether an `ogbs` MCP tool is mutating, side-effecting, or slow (and must therefore be
 * denied early on `PreToolUse` / `preToolUse` when a steer is pending/leased) versus a fast read-only
 * tool that can complete and drain the steer on `PostToolUse` / `postToolUse`.
 *
 * Unknown/unclassified tools default conservatively to `true` (mutating/slow).
 */
export function isMutatingOrSlowTool(
  toolName: string,
  overrides?: {
    readonly mutatingTools?: ReadonlySet<string>;
    readonly readOnlyFastTools?: ReadonlySet<string>;
  },
): boolean {
  const bare = normalizeBareMcpToolName(toolName);
  if (!bare) {
    return true;
  }
  const mutatingSet = overrides?.mutatingTools ?? DEFAULT_MUTATING_OR_SLOW_TOOLS;
  const readOnlySet = overrides?.readOnlyFastTools ?? DEFAULT_READONLY_FAST_TOOLS;

  if (mutatingSet.has(bare) || /^Browser[A-Z0-9_]/.test(bare) || /^browser_[a-z0-9_]/.test(bare)) {
    return true;
  }
  if (readOnlySet.has(bare)) {
    return false;
  }
  // Fail-safe default for any unrecognized dynamic tool: prevent stale side effects
  return true;
}

/**
 * Formats one or more queued mid-turn user steer messages with the standard `sand` steering wrapper
 * (`docs/spec-acp-and-steering.md` §3.3), including the brief text-before-tools acknowledgement rule
 * that guarantees Signal #3 / #4 (`afterAgentResponse` / `agent_message_chunk`) advances `step_epoch`.
 */
export function formatSteerPromptWrapper(texts: string | ReadonlyArray<string>): string {
  const merged = (typeof texts === "string" ? [texts] : texts)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .join("\n\n");

  return [
    "The user sent a message while you were working:",
    "<user_query>",
    merged,
    "</user_query>",
    "If the user is asking for a response, address the user first. Before calling any further tools, emit a brief text acknowledgement addressing the user's new message. After replying, complete any unfinished tasks from previous turns, unless the user's message cancels or replaces them.",
  ].join("\n");
}

interface InternalSessionSteerState {
  readonly ogbsSessionId: string;
  currentStepEpoch: number;
  hadToolActivitySinceEpoch: boolean;
  queue: QueuedSteerItem[];
}

function extractBearerToken(authorizationHeader: string | undefined): string | undefined {
  if (typeof authorizationHeader !== "string") {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match ? match[1]!.trim() : undefined;
}

function buildPreToolDenyOutput(cli: AcpCliTarget, reasonText: string): SteerDrainHookOutput {
  switch (cli) {
    case "claude":
    case "codex":
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reasonText,
        },
      };
    case "agy":
      return {
        decision: "deny",
        reason: reasonText,
      };
    case "cursor":
      return {
        permission: "deny",
        agent_message: reasonText,
      };
  }
}

function buildPostToolSteerOutput(cli: AcpCliTarget, wrapperText: string): SteerDrainHookOutput {
  switch (cli) {
    case "claude":
    case "codex":
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: wrapperText,
        },
      };
    case "cursor":
      return {
        additional_context: wrapperText,
      };
    case "agy":
      // `agy`'s PostToolUse only supports `overwriteResult`; agy injects via `PreInvocation` instead.
      return {};
  }
}

function buildStopSteerOutput(cli: AcpCliTarget, wrapperText?: string): SteerDrainHookOutput {
  switch (cli) {
    case "claude":
    case "codex":
      return {
        decision: "block",
        reason: wrapperText ?? "",
      };
    case "cursor":
      return {
        followup_message: wrapperText ?? "",
      };
    case "agy":
      return {
        decision: "continue",
        reason: AGY_STOP_CONTINUE_REASON,
      };
  }
}

/**
 * Timer-free, `toolUseId`-free 4-signal `step_epoch` mid-turn steering coordinator for ACP CLIs
 * (`claude-agent-acp`, `codex-acp`, `agy acp`, `cursor-agent acp`), implementing `docs/spec-acp-and-steering.md` §3.3 & §4.1–§4.4.
 */
export class AcpSteerCoordinator {
  private readonly hmacSecret: Buffer;
  private readonly customClassifier?: (toolName: string) => boolean;
  private readonly mutatingToolsSet?: ReadonlySet<string>;
  private readonly readOnlyFastToolsSet?: ReadonlySet<string>;
  private readonly requireTokenOnDrain: boolean;
  private readonly nowFn: () => number;
  private readonly sessions = new Map<string, InternalSessionSteerState>();

  public constructor(options?: AcpSteerCoordinatorOptions) {
    if (Buffer.isBuffer(options?.hmacSecret)) {
      this.hmacSecret =
        options.hmacSecret.byteLength > 0 ? Buffer.from(options.hmacSecret) : crypto.randomBytes(32);
    } else if (typeof options?.hmacSecret === "string" && options.hmacSecret.length > 0) {
      this.hmacSecret = Buffer.from(options.hmacSecret, "utf8");
    } else {
      this.hmacSecret = crypto.randomBytes(32);
    }

    this.customClassifier = options?.isMutatingOrSlowTool;
    this.mutatingToolsSet = options?.mutatingTools
      ? options.mutatingTools instanceof Set
        ? (options.mutatingTools as ReadonlySet<string>)
        : new Set(options.mutatingTools)
      : undefined;
    this.readOnlyFastToolsSet = options?.readOnlyFastTools
      ? options.readOnlyFastTools instanceof Set
        ? (options.readOnlyFastTools as ReadonlySet<string>)
        : new Set(options.readOnlyFastTools)
      : undefined;
    this.requireTokenOnDrain = options?.requireTokenOnDrain ?? true;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  /**
   * Mints a deterministic per-session HMAC-SHA256 token baked into `--token <hmac>` in the session's
   * isolated CLI `hooks.json` / `.claude/settings.json`.
   */
  public mintSessionHookToken(ogbsSessionId: string): string {
    const normalizedId = ogbsSessionId.trim();
    if (!normalizedId) {
      throw new Error("mintSessionHookToken requires a non-empty ogbsSessionId");
    }
    return crypto
      .createHmac("sha256", this.hmacSecret)
      .update(`ogbs-acp-hook:${normalizedId}`, "utf8")
      .digest("hex");
  }

  /**
   * Verifies a session hook HMAC token in constant time (`crypto.timingSafeEqual`).
   */
  public verifySessionHookToken(
    ogbsSessionId: string,
    token: string | undefined | null,
  ): boolean {
    const normalizedId = typeof ogbsSessionId === "string" ? ogbsSessionId.trim() : "";
    if (!normalizedId || typeof token !== "string" || token.length === 0) {
      return false;
    }
    const expectedHex = this.mintSessionHookToken(normalizedId);
    const expectedBuf = Buffer.from(expectedHex, "utf8");
    const actualBuf = Buffer.from(token.trim(), "utf8");
    if (expectedBuf.byteLength !== actualBuf.byteLength) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  /**
   * Verifies authentication on an incoming `SteerDrainRequest` (accepting either `req.token` or
   * `Authorization: Bearer <token>`).
   */
  public verifyDrainRequestAuth(req: SteerDrainRequest): boolean {
    const headerToken = extractBearerToken(req.authorizationHeader);
    const bodyToken = typeof req.token === "string" && req.token.trim() ? req.token.trim() : undefined;
    if (headerToken && bodyToken) {
      return (
        this.verifySessionHookToken(req.ogbsSessionId, headerToken) &&
        this.verifySessionHookToken(req.ogbsSessionId, bodyToken)
      );
    }
    return this.verifySessionHookToken(req.ogbsSessionId, bodyToken ?? headerToken);
  }

  /**
   * Classifies whether `toolName` is mutating/slow (`true`) or fast read-only (`false`).
   */
  public isMutatingOrSlowTool(toolName: string): boolean {
    const bare = normalizeBareMcpToolName(toolName);
    if (this.customClassifier) {
      return this.customClassifier(bare);
    }
    return isMutatingOrSlowTool(bare, {
      mutatingTools: this.mutatingToolsSet,
      readOnlyFastTools: this.readOnlyFastToolsSet,
    });
  }

  /**
   * Enqueues a mid-turn user message for `ogbsSessionId` with initial state
   * `{ status: "PENDING", leasedEpoch: null, textDelivered: false }`.
   * Idempotent with respect to duplicate `steerId` (or `messageId` when `steerId` is omitted).
   */
  public enqueueSteer(ogbsSessionId: string, input: EnqueueSteerInput): QueuedSteerItem {
    const normalizedSession = ogbsSessionId.trim();
    if (!normalizedSession) {
      throw new Error("enqueueSteer requires a non-empty ogbsSessionId");
    }
    const text = input.text.trim();
    if (!text) {
      throw new Error("enqueueSteer requires non-empty text");
    }

    const state = this.getOrCreateSessionState(normalizedSession);
    const resolvedSteerId = (input.steerId ?? input.messageId ?? crypto.randomUUID()).trim();

    const existing = state.queue.find(
      (item) =>
        item.steerId === resolvedSteerId ||
        (Boolean(input.messageId) && item.messageId === input.messageId),
    );
    if (existing) {
      return { ...existing };
    }

    const created: QueuedSteerItem = {
      steerId: resolvedSteerId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      text,
      enqueuedAtMs: this.nowFn(),
      status: "PENDING",
      leasedEpoch: null,
      textDelivered: false,
    };
    state.queue.push(created);
    return { ...created };
  }

  /**
   * Signal #2: Called by `M4-T3` when ACP `session/update` delivers a `usage_update` notification
   * (emitted at each new LLM inference round-trip in `claude-agent-acp` and `codex-acp`).
   */
  public onAcpUsageUpdate(ogbsSessionId: string): number {
    const state = this.getOrCreateSessionState(ogbsSessionId.trim());
    return this.advanceStepEpoch(state);
  }

  /**
   * Signal #4: Called by `M4-T3` when ACP `session/update` delivers an `agent_message_chunk` or
   * `agent_thought_chunk`. Advances `step_epoch` strictly on the FIRST assistant/thought chunk
   * following tool activity (`hadToolActivitySinceEpoch === true`).
   */
  public onAcpAssistantOrThoughtChunk(ogbsSessionId: string): {
    readonly advanced: boolean;
    readonly stepEpoch: number;
  } {
    const state = this.getOrCreateSessionState(ogbsSessionId.trim());
    if (!state.hadToolActivitySinceEpoch) {
      return { advanced: false, stepEpoch: state.currentStepEpoch };
    }
    const stepEpoch = this.advanceStepEpoch(state);
    return { advanced: true, stepEpoch };
  }

  /**
   * HTTP-friendly wrapper around `handleDrainRequest` returning `{ statusCode, body }` for
   * one-line binding on `POST /internal/acp-steer/drain`.
   */
  public handleDrainHttpRequest(req: SteerDrainRequest): SteerDrainHttpResponse {
    if (!req || typeof req.ogbsSessionId !== "string" || !req.ogbsSessionId.trim()) {
      return { statusCode: 400, body: { error: "missing_ogbs_session_id" } };
    }
    if (this.requireTokenOnDrain && !this.verifyDrainRequestAuth(req)) {
      return { statusCode: 401, body: { error: "invalid_hook_token" } };
    }
    return {
      statusCode: 200,
      body: this.processAuthenticatedDrain(req),
    };
  }

  /**
   * Processes a `/internal/acp-steer/drain` callback from `bin/ogbs-steer-hook.mjs` and returns the
   * exact per-CLI hook JSON payload.
   */
  public handleDrainRequest(req: SteerDrainRequest): SteerDrainHookOutput {
    if (!req || typeof req.ogbsSessionId !== "string" || !req.ogbsSessionId.trim()) {
      return {};
    }
    if (this.requireTokenOnDrain && !this.verifyDrainRequestAuth(req)) {
      return {};
    }
    return this.processAuthenticatedDrain(req);
  }

  /**
   * Aborts and clears all uncommitted (`PENDING` / `LEASED`) steers for the active turn upon
   * `InterruptGrokBotAgentRun` / ACP `session/cancel` so stale steers never leak into a dead or
   * subsequent turn.
   */
  public cancelTurn(ogbsSessionId: string): number {
    const state = this.sessions.get(ogbsSessionId.trim());
    if (!state) {
      return 0;
    }
    const beforeLen = state.queue.length;
    state.queue = state.queue.filter((item) => item.status === "COMMITTED" && item.textDelivered);
    const cleared = beforeLen - state.queue.length;
    state.hadToolActivitySinceEpoch = false;
    state.currentStepEpoch += 1;
    return cleared;
  }

  /**
   * Completely removes all state for `ogbsSessionId` when an ACP session is closed or reset.
   */
  public clearSession(ogbsSessionId: string): void {
    this.sessions.delete(ogbsSessionId.trim());
  }

  /**
   * Returns `true` if `ogbsSessionId` currently has any uncommitted (`PENDING` or `LEASED`) steer items.
   */
  public hasPendingOrLeasedSteer(ogbsSessionId: string): boolean {
    const state = this.sessions.get(ogbsSessionId.trim());
    if (!state) {
      return false;
    }
    return state.queue.some((item) => item.status !== "COMMITTED" || !item.textDelivered);
  }

  /**
   * Returns a read-only snapshot of `ogbsSessionId`'s current `step_epoch` and queued steer items.
   */
  public getSessionSnapshot(ogbsSessionId: string): SessionSteerSnapshot {
    const normalizedId = ogbsSessionId.trim();
    const state = this.sessions.get(normalizedId);
    if (!state) {
      return {
        ogbsSessionId: normalizedId,
        currentStepEpoch: 0,
        hadToolActivitySinceEpoch: false,
        items: [],
      };
    }
    return {
      ogbsSessionId: state.ogbsSessionId,
      currentStepEpoch: state.currentStepEpoch,
      hadToolActivitySinceEpoch: state.hadToolActivitySinceEpoch,
      items: state.queue.map((item) => ({ ...item })),
    };
  }

  private getOrCreateSessionState(ogbsSessionId: string): InternalSessionSteerState {
    let state = this.sessions.get(ogbsSessionId);
    if (!state) {
      state = {
        ogbsSessionId,
        currentStepEpoch: 0,
        hadToolActivitySinceEpoch: false,
        queue: [],
      };
      this.sessions.set(ogbsSessionId, state);
    }
    return state;
  }

  private advanceStepEpoch(state: InternalSessionSteerState): number {
    state.currentStepEpoch += 1;
    state.hadToolActivitySinceEpoch = false;
    for (const item of state.queue) {
      if (item.status === "LEASED" && item.textDelivered) {
        item.status = "COMMITTED";
      }
    }
    return state.currentStepEpoch;
  }

  private processAuthenticatedDrain(req: SteerDrainRequest): SteerDrainHookOutput {
    const sessionId = req.ogbsSessionId.trim();
    const state = this.getOrCreateSessionState(sessionId);
    const { cli, event } = req;

    // Signal #1 (`agy` `PreInvocation`): advances `step_epoch`, then injects any undelivered steer items.
    if (event === "PreInvocation") {
      this.advanceStepEpoch(state);
      if (cli !== "agy") {
        return {};
      }
      const undelivered = state.queue.filter(
        (item) => item.status !== "COMMITTED" && !item.textDelivered,
      );
      if (undelivered.length === 0) {
        return {};
      }
      const wrapper = formatSteerPromptWrapper(undelivered.map((item) => item.text));
      for (const item of undelivered) {
        item.leasedEpoch ??= state.currentStepEpoch;
        item.textDelivered = true;
        item.status = "COMMITTED";
      }
      return {
        injectSteps: [
          {
            userMessage: wrapper,
          },
        ],
      };
    }

    // Signal #3 (`cursor` `afterAgentThought` / `afterAgentResponse`): advances `step_epoch` and returns `{}`.
    if (event === "afterAgentThought" || event === "afterAgentResponse") {
      this.advanceStepEpoch(state);
      return {};
    }

    // `(B) Pre-Tool Hook` (`PreToolUse` / `preToolUse`)
    if (event === "PreToolUse" || event === "preToolUse") {
      state.hadToolActivitySinceEpoch = true;
      const toolName = req.toolName ?? req.rawToolName ?? "";
      if (!this.isMutatingOrSlowTool(toolName)) {
        // Read-only fast tools proceed without interruption; steers drain on PostToolUse / PreInvocation
        return {};
      }

      if (cli === "agy") {
        const uncommitted = state.queue.filter((item) => item.status !== "COMMITTED");
        if (uncommitted.length === 0) {
          return {};
        }
        let shouldDeny = false;
        for (const item of uncommitted) {
          if (item.status === "PENDING") {
            item.status = "LEASED";
            item.leasedEpoch = state.currentStepEpoch;
            // `textDelivered` intentionally stays `false` on `agy` for `PreInvocation` `injectSteps`
            shouldDeny = true;
          } else if (!item.textDelivered || item.leasedEpoch === state.currentStepEpoch) {
            shouldDeny = true;
          }
        }
        return shouldDeny ? buildPreToolDenyOutput("agy", AGY_PRE_TOOL_SKIP_REASON) : {};
      }

      // `claude` / `codex` / `cursor`:
      // 1) Deliver any newly queued (`!textDelivered`) steers once, leasing them to `currentStepEpoch`.
      const undelivered = state.queue.filter(
        (item) => item.status !== "COMMITTED" && !item.textDelivered,
      );
      if (undelivered.length > 0) {
        const wrapper = formatSteerPromptWrapper(undelivered.map((item) => item.text));
        for (const item of undelivered) {
          item.status = "LEASED";
          item.leasedEpoch = state.currentStepEpoch;
          item.textDelivered = true;
        }
        return buildPreToolDenyOutput(cli, wrapper);
      }

      // 2) Subsequent mutating tool calls within the SAME `leasedEpoch` also return `deny`,
      //    emitting only the short non-duplicating notice without repeating `<user_query>`.
      const hasLeaseInSameEpoch = state.queue.some(
        (item) => item.status === "LEASED" && item.leasedEpoch === state.currentStepEpoch,
      );
      if (hasLeaseInSameEpoch) {
        return buildPreToolDenyOutput(cli, SHORT_SAME_EPOCH_SKIP_NOTICE);
      }

      return {};
    }

    // `(C) Post-Tool Hook` (`PostToolUse` / `postToolUse` on `claude`, `codex`, `cursor`)
    if (event === "PostToolUse" || event === "postToolUse") {
      state.hadToolActivitySinceEpoch = true;
      if (cli === "agy") {
        return {};
      }
      const undelivered = state.queue.filter(
        (item) => item.status !== "COMMITTED" && !item.textDelivered,
      );
      if (undelivered.length === 0) {
        return {};
      }
      const wrapper = formatSteerPromptWrapper(undelivered.map((item) => item.text));
      for (const item of undelivered) {
        item.status = "LEASED";
        item.leasedEpoch = state.currentStepEpoch;
        item.textDelivered = true;
      }
      return buildPostToolSteerOutput(cli, wrapper);
    }

    // `(D) Stop Hook` (`Stop` / `stop`)
    if (event === "Stop" || event === "stop") {
      const undelivered = state.queue.filter(
        (item) => item.status !== "COMMITTED" && !item.textDelivered,
      );
      if (undelivered.length === 0) {
        return {};
      }

      if (cli === "agy") {
        // Keep `textDelivered = false` so the immediately following `PreInvocation` injects `userMessage`
        return buildStopSteerOutput("agy");
      }

      const wrapper = formatSteerPromptWrapper(undelivered.map((item) => item.text));
      for (const item of undelivered) {
        item.leasedEpoch ??= state.currentStepEpoch;
        item.textDelivered = true;
        item.status = "COMMITTED";
      }
      return buildStopSteerOutput(cli, wrapper);
    }

    return {};
  }
}
