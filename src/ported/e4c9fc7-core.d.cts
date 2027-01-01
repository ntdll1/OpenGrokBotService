/**
 * TypeScript facade declarations for the deterministically patched `sand-host` (`e4c9fc7`)
 * single-closure bundle (`src/ported/e4c9fc7-core.cjs`).
 */

export interface DisposableLike {
  dispose(): void | Promise<void>;
}

export interface SandContext {
  readonly signal?: AbortSignal;
  with?<T>(key: unknown, value: T): SandContext;
  get?<T>(key: unknown): T;
  [key: string]: unknown;
}

export declare function createContext(): SandContext;

// ============================================================================
// 1. Host Extensions & 55-Plugin Boot Graph
// ============================================================================

export declare const HostExtensions: {
  readonly ActionAudit: "action-audit";
  readonly AgentIdentity: "agent-identity";
  readonly Attachments: "attachments";
  readonly Auth: "auth";
  readonly AutoReview: "auto-review";
  readonly Automations: "automations";
  readonly BotTemplateShare: "bot-template-share";
  readonly BoxLifecycle: "box-lifecycle";
  readonly BoxStoreSync: "box-store-sync";
  readonly BoxTimezone: "box-timezone";
  readonly BrowserUa: "browser-ua";
  readonly ChromeCookieImport: "chrome-cookie-import";
  readonly CloudAgents: "cloud-agents";
  readonly CodebaseTelemetry: "codebase-telemetry";
  readonly ContentSearch: "content-search";
  readonly CookieOriginApproval: "cookie-origin-approval";
  readonly CredentialFill: "credential-fill";
  readonly CredentialProvider: "credential-provider";
  readonly CycleUsage: "cycle-usage";
  readonly Email: "email";
  readonly Experiments: "experiments";
  readonly Feedback: "feedback";
  readonly ForeverBox: "forever-box";
  readonly HostUpgrade: "host-upgrade";
  readonly Inference: "inference";
  readonly LocalExec: "local-exec";
  readonly LocalToolPermission: "local-tool-permission";
  readonly ManagedSetup: "managed-setup";
  readonly Mcp: "mcp";
  readonly Memory: "memory";
  readonly MessagesGrants: "messages-grants";
  readonly Notifications: "notifications";
  readonly NotifyBus: "notify-bus";
  readonly Orbit: "orbit";
  readonly PrivacyMode: "privacy-mode";
  readonly RemoteAgentMessaging: "remote-agent-messaging";
  readonly ResumeOwnership: "resume-ownership";
  readonly Secrets: "secrets";
  readonly ServerAgentProxy: "server-agent-proxy";
  readonly Session: "session";
  readonly Settings: "settings";
  readonly SourceMap: "source-map";
  readonly StateBackstop: "state-backstop";
  readonly TeachRecording: "teach-recording";
  readonly TeamAdminPolicy: "team-admin-policy";
  readonly Telemetry: "telemetry";
  readonly Transcript: "transcript";
  readonly TranscriptPublish: "transcript-publish";
  readonly Trays: "trays";
  readonly TurnExecution: "turn-execution";
  readonly UserFormVault: "user-form-vault";
  readonly UserSkillsCache: "user-skills-cache";
  readonly Wallpaper: "wallpaper";
  readonly WebauthnProxy: "webauthn-proxy";
  readonly WorkingStateExport: "working-state-export";
};

export type HostExtensionKey = keyof typeof HostExtensions;
export type HostExtensionId = (typeof HostExtensions)[HostExtensionKey];

export declare const ALL_HOST_EXTENSION_IDS: readonly HostExtensionId[];

export interface SandHostEnvironment {
  inBox: boolean;
  packaged?: boolean;
  cursorDataDir?: string;
  backend?: unknown;
  boxBoot?: { id?: string; startedAtMs?: number };
  boxShellKeepAwakeCapMs?: number;
  boxUpdateWatchIntervalMsRaw?: string | number;
  boxUpdateWatchJitterRatio?: number;
  gatewaySseGzipDisabled?: boolean;
  [key: string]: unknown;
}

export declare function readSandHostEnvironment(env?: NodeJS.ProcessEnv): SandHostEnvironment;

export interface HostExtensionHostContext {
  log(message: string, level?: "info" | "warn" | "error" | "debug"): void;
  environment: SandHostEnvironment;
  events: SandHostEventBus;
  isIdle(): boolean;
  whenBackgroundWorkReady: Promise<void>;
}

export interface HostExtensionStartContext<TDeps = Record<string, any>> {
  deps: TDeps;
  host: HostExtensionHostContext;
  onStop(teardown: () => void | Promise<void>): void;
}

export interface HostExtensionDefinitionOptions<
  TId extends string = HostExtensionId,
  TApi = any,
  TDeps = Record<string, any>,
> {
  id: TId;
  dependencies: readonly string[];
  peers?: readonly string[];
  start(context: HostExtensionStartContext<TDeps>): TApi | Promise<TApi>;
}

export interface HostExtensionDeclaration<TId extends string = string, TApi = any> {
  readonly kind: "host-extension";
  readonly id: TId;
  readonly dependencies: readonly string[];
  readonly peers?: readonly string[];
  start(context: HostExtensionStartContext<any>): TApi | Promise<TApi>;
}

export declare const hostExtensionRegistry: readonly HostExtensionDeclaration[];

export declare function defineHostExtension<
  TId extends string = HostExtensionId,
  TApi = any,
  TDeps = Record<string, any>,
>(options: HostExtensionDefinitionOptions<TId, TApi, TDeps>): HostExtensionDeclaration<TId, TApi>;

export declare function resolveHostExtensionBootOrder(
  extensions: readonly Pick<HostExtensionDeclaration, "id" | "dependencies" | "peers">[],
): string[];

export interface StartHostExtensionsOptions {
  extensions: readonly HostExtensionDeclaration[];
  host: HostExtensionHostContext;
  startTimeoutMs?: number;
  clock?: unknown;
  onStopFailure: (extensionId: string, error: unknown) => void;
}

export interface StartedHostExtensionsResult {
  order: string[];
  apis: Record<string, any>;
  stop(): Promise<void>;
}

export declare function startHostExtensions(
  options: StartHostExtensionsOptions,
): Promise<StartedHostExtensionsResult>;

export interface StartHostPluginRegistryOptions {
  host: HostExtensionHostContext;
  startTimeoutMs?: number;
}

export interface StartedHostPluginRegistry {
  order: string[];
  api<T = any>(id: HostExtensionId | string): T;
  stop(): Promise<void>;
}

export declare function startHostPluginRegistry(
  options: StartHostPluginRegistryOptions,
): Promise<StartedHostPluginRegistry>;

export declare class HostExtensionGraphError extends Error {
  constructor(message: string);
}

export declare class HostExtensionStartError extends Error {
  readonly extensionId?: string;
  constructor(extensionId: string, cause?: unknown);
}

export declare class SandHostEventBus {
  constructor(reportFailure?: (report: unknown) => void);
  emit(event: unknown): void;
  emit(topic: string, payload?: unknown, options?: unknown): Promise<void>;
  on(topic: string, handler: (payload: any) => void | Promise<void>): () => void;
  subscribe(listener: (event: any) => void): () => void;
}

export interface SandHostStartHooks {
  beforeResumeOwnership?: () => void | Promise<void>;
}

export interface SandHostOptions {
  environment: SandHostEnvironment;
  startExtensions?: (options: StartHostPluginRegistryOptions) => Promise<StartedHostPluginRegistry>;
}

export declare class SandHost {
  readonly environment: SandHostEnvironment;
  readonly hostEvents: SandHostEventBus;
  readonly startedAt: number;
  hostExtensions?: StartedHostPluginRegistry;
  rosterBookkeeping?: any;
  runnerComposition?: any;
  readonly transcript: TranscriptManager;
  readonly session: any;
  readonly boxStore: any;
  readonly hostUpgrade: any;
  readonly telemetry: any;

  constructor(options: SandHostOptions);
  start(hooks?: SandHostStartHooks): Promise<void>;
  startWithLifecycle(lifecycle: unknown, hostExtensions: StartedHostPluginRegistry, hooks?: SandHostStartHooks): Promise<void>;
  getApi(): any;
  getHealth(): any;
  subscribe(listener: (event: any) => void, surface?: string): () => void;
  noteDesktopContact(): void;
  prepareForUpgrade(): Promise<unknown>;
  getLocalExecBridge(): any;
  getWebAuthnBridge(): any;
  getCookieOriginApprovalBridge(): any;
  requireHostExtensions(): StartedHostPluginRegistry;
  requireRunnerComposition(): any;
  requireRosterBookkeeping(): any;
  reportProcessCrash(error: unknown, kind: string): void;
  reportHostDiagnostic(diagnostic: unknown): void;
  reportInvariantViolation(report: unknown): void;
  reportPolicyStopped(stop: unknown): void;
  reportGatewayCommandError(report: unknown): void;
  reportGatewayCommandSuccess(report: unknown): void;
  reportBoxReady(): Promise<void>;
  flushTelemetryForFatalExit(): Promise<void>;
  dispose(): Promise<void>;
}

export declare function createHostRunnerComposition(deps: {
  extensions: StartedHostPluginRegistry;
  environment: SandHostEnvironment;
  ctx: SandContext;
  log: (message: string) => void;
  emitGatewayEvent: (event: unknown) => void;
}): any;

export declare function createHostRosterBookkeeping(extensions: StartedHostPluginRegistry): any;

// ============================================================================
// 2. Prompt Builders, Executors, Middlewares & Self-Summary
// ============================================================================

export type PromptRole = "system" | "user" | "assistant" | "tool";

export interface PromptContentPart {
  type: string;
  text?: string;
  data?: Uint8Array | string;
  image?: Uint8Array | string | URL;
  mimeType?: string;
  mediaType?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  providerOptions?: Record<string, any>;
  experimental_content?: PromptContentPart[];
  [key: string]: unknown;
}

export interface PromptMessage {
  id?: string;
  role: PromptRole;
  content: string | PromptContentPart[];
  providerOptions?: Record<string, any>;
  [key: string]: unknown;
}

export interface SandToolSchema {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PromptStreamOptions {
  maxTokens?: number;
  acceptedUnadvertisedToolNames?: string[];
  [key: string]: unknown;
}

export interface PromptStreamChunk {
  type:
    | "text-delta"
    | "reasoning-delta"
    | "tool-call-streaming-start"
    | "tool-call-delta"
    | "tool-call"
    | "finish"
    | "error"
    | (string & {});
  textDelta?: string;
  toolCallId?: string;
  toolName?: string;
  argsTextDelta?: string;
  args?: unknown;
  finishReason?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  response?: {
    id: string;
    timestamp: Date;
    modelId: string;
  };
  error?: unknown;
  [key: string]: unknown;
}

export interface SandPromptStreamResponse {
  id: string;
  timestamp: Date;
  modelId: string;
  messages: PromptMessage[];
  error?: unknown;
}

export interface SandPromptStreamReturn {
  fullStream: AsyncIterable<PromptStreamChunk>;
  response: Promise<SandPromptStreamResponse>;
  usage: Promise<{
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }>;
  extendedUsage: Promise<{
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    maxTokens?: number;
  }>;
  providerMetadata: Promise<Record<string, unknown> | undefined>;
  invocationId: Promise<string>;
}

export declare class BasePromptBuilder {
  protected messages: PromptMessage[];
  constructor(initialMessages?: PromptMessage[] | PromptMessage);
  appendMessages(newMessages: PromptMessage[] | PromptMessage): this;
  getState(): PromptMessage[];
  getMessages(): PromptMessage[];
  clearMessages(): void;
}

export declare class ProtoPromptBuilder extends BasePromptBuilder {
  constructor(initialMessages?: PromptMessage[] | PromptMessage);
  replaceMessage(previous: PromptMessage, next: PromptMessage): boolean;
}

export declare class BasePromptExecutor {
  builder: BasePromptBuilder;
  constructor(builder: BasePromptBuilder);
  appendMessages(messages: PromptMessage[] | PromptMessage): this;
  getState(): PromptMessage[];
  getMessages(): PromptMessage[];
  clearMessages(): void;
  requestMessages(options?: { nativeStepScopedSystemMessages?: boolean }): PromptMessage[];
  stream(
    ctx: SandContext,
    invocationId: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn;
}

export declare class ProtoPromptSession {
  constructor(...args: any[]);
  getExecutor(state?: PromptMessage[]): BasePromptExecutor;
  getModelId(): string;
}

export declare class BaseMiddleware extends BasePromptExecutor {
  innerExecutor: BasePromptExecutor;
  constructor(innerExecutor: BasePromptExecutor);
  appendMessages(messages: PromptMessage[] | PromptMessage): this;
  getState(): PromptMessage[];
  getMessages(): PromptMessage[];
  clearMessages(): void;
  stream(
    ctx: SandContext,
    invocationId: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn;
}

export declare const imageResizingWithContentHashMiddleware: (
  executor: BasePromptExecutor,
) => BaseMiddleware;

export declare class ContinuationInjectorMiddleware extends BaseMiddleware {
  constructor(innerExecutor: BasePromptExecutor);
  stream(
    ctx: SandContext,
    invocationId: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn;
}

export declare class TrailingEmptyAssistantRemovalMiddleware extends BaseMiddleware {
  constructor(innerExecutor: BasePromptExecutor);
  stream(
    ctx: SandContext,
    invocationId: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn;
}

export interface MockPromptToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface MockPromptExecutorOptions {
  response?: string;
  toolCalls?: MockPromptToolCall[];
  streamDelay?: number;
  chunkSize?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    maxTokens?: number;
  };
  simulateError?: Error;
}

export declare class MockPromptExecutor extends BasePromptExecutor {
  constructor(
    options?: () => MockPromptExecutorOptions | undefined,
    initialMessages?: PromptMessage[] | PromptMessage,
  );
  stream(
    ctx: SandContext,
    invocationId?: string,
    tools?: SandToolSchema[],
    options?: PromptStreamOptions,
  ): SandPromptStreamReturn;
}

export declare class OutputTokensLimitExceededError extends Error {
  constructor(message?: string);
}

export declare class InputTokenLimitError extends Error {
  constructor(message?: string);
}

export declare class ProactiveSummarizationThresholdError extends Error {
  constructor(message?: string);
}

export declare class SummarizationHandler {
  constructor(session: unknown, ...args: any[]);
  summarize(...args: any[]): Promise<any>;
  static isTokenLimitError(err: unknown): boolean;
  static isInputOrOutputTokenLimitError(err: unknown): boolean;
}

export declare function createSandSummarizationHandler(
  summarizationSession: unknown,
  options?: { preserveLatestImage?: boolean },
): SummarizationHandler;

export declare function shouldUseSandSelfSummary(modelId: string): boolean;
export declare function sandSelfSummarySupported(modelId: string): boolean;

// ============================================================================
// 3. Sandbox, Remote `:1337`/`:1339` Exec, Resources & Browser Driver
// ============================================================================

export interface BoxTransportEndpoint {
  host: string;
  port?: number;
  authToken?: string;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

export interface EnsureWindowOptions {
  windowOwnerToken?: string;
  [key: string]: unknown;
}

export interface SandBoxWindow {
  windowIndex: number;
  display?: string;
  resourceAccessor?: ExecutorResourceAccessor;
  [key: string]: unknown;
}

export interface ReadyBoxConnection {
  boxId?: string;
  resourceAccessor: ExecutorResourceAccessor;
  [key: string]: unknown;
}

export interface BoxEnvironmentUpdate {
  env?: Record<string, string | undefined>;
  timezone?: string;
  [key: string]: unknown;
}

export interface ExecutorResourceKey<T = any> {
  readonly name?: string;
  readonly __resourceType?: T;
  [key: string]: unknown;
}

export interface ExecutorResourceAccessor {
  get<T = any>(resource: ExecutorResourceKey<T>): T;
  [key: string]: unknown;
}

export declare const readExecutorResource: ExecutorResourceKey<any>;
export declare const writeExecutorResource: ExecutorResourceKey<any>;
export declare const lsExecutorResource: ExecutorResourceKey<any>;
export declare const grepExecutorResource: ExecutorResourceKey<any>;
export declare const shellExecutorResource: ExecutorResourceKey<any>;
export declare const computerUseExecutorResource: ExecutorResourceKey<any>;

export declare function createBoxTransport(endpoint: BoxTransportEndpoint): unknown;
export declare function createBoxRemoteResourceAccessor(
  endpoint: BoxTransportEndpoint,
): ExecutorResourceAccessor;
export declare function uploadFileViaExecDaemon(
  ctx: SandContext,
  accessor: ExecutorResourceAccessor,
  boxPath: string,
  data: Uint8Array,
): Promise<void>;

export declare class BoxRemoteExecManager {
  constructor(endpointOrTransport: unknown, ...args: any[]);
  createExecInstance(...args: any[]): any;
}

export interface LoopbackSandBoxOptions {
  host?: string;
  port?: number;
  authToken?: string;
  telemetry?: unknown;
  protectedBoxPaths?: string[];
  cursorDataDir?: string;
  shellKeepAwakeCapMs?: number;
  [key: string]: unknown;
}

export declare class LoopbackSandBox {
  host: string;
  authToken: string;
  constructor(options?: LoopbackSandBoxOptions);
  setTelemetry(telemetry: unknown): void;
  primaryEndpoint(): BoxTransportEndpoint;
  ensureReady(ctx: SandContext, agentId?: string): Promise<ReadyBoxConnection>;
  ensureWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    options?: EnsureWindowOptions,
  ): Promise<SandBoxWindow>;
  releaseWindow(ctx: SandContext, agentId: string, windowIndex?: number): Promise<void>;
  uploadFile(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
  downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    options?: { maxBytes?: number },
  ): Promise<Buffer>;
  assertFileReadAllowed(resolvedPath: string): Promise<void>;
  listBoundForkWindows(): Promise<number[]>;
  applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  applyEnvironmentToLiveForkWindows(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown>;
  mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor>;
  runState(ctx: SandContext, agentId?: string): Promise<"running" | "hibernated" | "starting" | "absent">;
  hibernate(ctx: SandContext, agentId?: string): Promise<void>;
  isAvailable(): boolean | Promise<boolean>;
  describe(): string;
  getTerminalsFolder(): string;
  getShellKeepAwakeCapMs(): number | undefined;
  maxWindows(): number;
  listBoxes(): unknown[];
  dispose(): void | Promise<void>;
}

export declare class SharedDesktopSandBox<TInner = LoopbackSandBox> {
  readonly inner?: TInner;
  constructor(box: TInner, options?: Record<string, unknown>);
  ensureReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection>;
  ensureAgentReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection>;
  releaseWindow(ctx: SandContext, agentId: string): Promise<void>;
  releaseAgentWindow(ctx: SandContext, agentId: string): Promise<void>;
  uploadFile(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
  downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    options?: { maxBytes?: number },
  ): Promise<Buffer>;
  agentMcpHost(ctx: SandContext, agentId: string): Promise<unknown>;
  applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown>;
  mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor>;
  getAgentWindowIndex(agentId: string): number | undefined;
  getAssignedWindowIndexes(): Map<string, number> | Record<string, number>;
  runState(ctx: SandContext, agentId: string): Promise<"running" | "hibernated" | "starting" | "absent">;
  isPreparing(agentId: string): boolean;
  listBoxes(): unknown[];
}

export declare function applySharedDesktop<TBox>(
  box: TBox,
  options?: Record<string, unknown>,
): SharedDesktopSandBox<TBox>;

export declare class HostBox {
  constructor(inner: unknown);
  subscribe(listener: (status: any) => void): () => void;
  ensureReady(ctx: SandContext, agentId: string): Promise<ReadyBoxConnection>;
  ensureWindow(
    ctx: SandContext,
    agentId: string,
    windowIndex: number,
    options?: EnsureWindowOptions,
  ): Promise<SandBoxWindow>;
  releaseWindow(ctx: SandContext, agentId: string): Promise<void>;
  uploadFile(ctx: SandContext, agentId: string, boxPath: string, data: Uint8Array): Promise<void>;
  downloadFile(
    ctx: SandContext,
    agentId: string,
    boxPath: string,
    options?: { maxBytes?: number },
  ): Promise<Buffer>;
  runState(ctx: SandContext, agentId: string): Promise<string>;
  getStatus(): any;
  ensure(ctx?: SandContext, agentId?: string): Promise<any>;
  applyEnvironment(ctx: SandContext, update: BoxEnvironmentUpdate): Promise<void>;
  loadMcpServers(ctx: SandContext, configJson: string): Promise<unknown>;
  mcpResourceAccessor(ctx: SandContext): Promise<ExecutorResourceAccessor>;
  agentMcpHost(ctx: SandContext, agentId: string): Promise<unknown>;
}

export declare class ForeverBoxService {
  constructor(options: Record<string, unknown>);
  start(): void;
  subscribe(listener: (event: any) => void): () => void;
  setBusy(busy: boolean): void;
  getStatus(): any;
  ensure(ctx?: SandContext, agentId?: string): Promise<any>;
  recreate(ctx?: SandContext, reason?: string): Promise<any>;
  releaseAgent(agentId: string): Promise<void>;
  captureScreenshot(agentId?: string): Promise<Uint8Array | null>;
  dispose(): void;
}

export declare class SandBrowserDriver {
  deps: Record<string, any>;
  uploaded?: Promise<void>;
  windowIndex?: Promise<number>;
  constructor(deps: Record<string, any>);
  resolveWindowIndex(ctx: SandContext): Promise<number>;
  ensureUploaded(ctx: SandContext): Promise<void>;
  call(
    ctx: SandContext,
    op: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal; toolCallId: string; screenshot?: boolean; readOnlyProbe?: boolean },
  ): Promise<any>;
  perform(
    ctx: SandContext,
    op: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal; toolCallId: string; screenshot?: boolean; readOnlyProbe?: boolean },
    observation: unknown,
  ): Promise<any>;
}

export declare function pruneSpillDumps(options: {
  dirs: string[];
  nowMs: number;
  maxAgeMs: number;
  inBox?: boolean;
  log: (message: string) => void;
}): Promise<{ removed: number; freedBytes: number }>;

export declare function startSpillDumpPruneTimer(
  environment: { inBox?: boolean } | undefined,
  onTick: () => Promise<void>,
): { dispose(): void };

// ============================================================================
// 4. SQLite `SandAgentDb`, Sessions, Transcript Publishing & Turn Execution
// ============================================================================

export type SandTranscriptEntry =
  | {
      kind: "message";
      id: string;
      role?: "user" | "assistant" | "system";
      content: string;
      timestampMs?: number;
      clientNonce?: string;
      streaming?: boolean;
      [key: string]: unknown;
    }
  | {
      kind: "send-message";
      id: string;
      message: {
        type: string;
        content?: string;
        [key: string]: unknown;
      };
      timestampMs?: number;
      [key: string]: unknown;
    }
  | {
      kind: "tool-call";
      id: string;
      name: string;
      timestampMs?: number;
      [key: string]: unknown;
    }
  | {
      kind: "notice";
      id: string;
      text: string;
      timestampMs?: number;
      [key: string]: unknown;
    }
  | {
      kind: "user-attachment";
      id: string;
      file_path: string;
      timestampMs?: number;
      [key: string]: unknown;
    }
  | {
      kind: "event";
      id: string;
      event: { type: string; [key: string]: unknown };
      timestampMs?: number;
      [key: string]: unknown;
    }
  | {
      kind: string;
      id: string;
      timestampMs?: number;
      [key: string]: unknown;
    };

export interface SandAgentDbOptions {
  recoverOnCorruption?: boolean;
  onBusyError?: (operation: string, error: Error) => void;
  onFailure?: (failure: { kind: string; operation?: string; error: unknown }) => void;
  [key: string]: unknown;
}

export declare class SandAgentDb {
  readonly dbPath: string;
  readonly resolvedDbPath: string;
  readonly agentDirName: string;
  readonly isOpen: boolean;

  constructor(dbPath: string, options?: SandAgentDbOptions);
  close(options?: { checkpoint?: boolean }): void;
  runWrite(operation: string, writeFn: () => boolean | void | unknown): boolean;
  recoverInPlace(cause: unknown): boolean;

  appendTranscriptEntry(entry: SandTranscriptEntry): "inserted" | "duplicate" | "failed";
  appendTranscriptEntries(entries: SandTranscriptEntry[]): boolean;
  getTranscriptEntries(): SandTranscriptEntry[];
  getTranscriptEntryIds(): Set<string>;
  getTranscriptEntriesAfter(id: string): SandTranscriptEntry[];
  getEntryById(id: string): SandTranscriptEntry | null;
  updateTranscriptEntry(
    id: string,
    update: (existing: SandTranscriptEntry) => SandTranscriptEntry,
    options?: { durable?: boolean },
  ): SandTranscriptEntry | null;
  deleteTranscriptEntry(id: string): boolean;
  clearConversation(): boolean;
  clearTransientState(): void;

  getTranscriptPage(query?: Record<string, unknown>): { entries: SandTranscriptEntry[]; [key: string]: unknown };
  getTranscriptWindow(query?: Record<string, unknown>): { entries: SandTranscriptEntry[]; [key: string]: unknown };
  getTranscriptTail(query?: Record<string, unknown>): { entries: SandTranscriptEntry[]; [key: string]: unknown };

  readMetadata(): Record<string, any>;
  writeMetadata(metadata: Record<string, any>): boolean;
  readKv(key: string): string | null;
  writeKv(key: string, value: string): boolean;
  deleteKv(key: string): boolean;
}

export declare class AgentWorkerPool {
  constructor(options?: Record<string, unknown>);
  clearBlobs?(agentId: string): Promise<void>;
  dispose(): Promise<void>;
  [key: string]: any;
}

export declare class SandAgentSessionStore {
  constructor(options: Record<string, unknown>);
  [key: string]: any;
}

export interface PublisherCommitEntry {
  seq: number;
  updatedSeq: number;
  entryId: string;
  entryKind: string;
  body?: Uint8Array;
  blobHash?: string;
  [key: string]: unknown;
}

export interface PublisherCommitDelete {
  seq: number;
  updatedSeq: number;
  entryId?: string;
}

export interface PublisherCommitBatch {
  agentId: string;
  sessionId?: string;
  generation: number;
  entries: PublisherCommitEntry[];
  deletes: PublisherCommitDelete[];
}

export interface TranscriptEntryPublisherDeps {
  putBlob(blobHash: string, bytes: Uint8Array): Promise<void>;
  commit(batch: PublisherCommitBatch): Promise<{
    committedCount?: number;
    deletedCount?: number;
    rejections?: unknown[];
  }> | {
    committedCount?: number;
    deletedCount?: number;
    rejections?: unknown[];
  };
  [key: string]: unknown;
}

export declare class TranscriptEntryPublisher {
  constructor(deps: TranscriptEntryPublisherDeps);
  flush(mode?: string): Promise<void>;
  dispose(): void;
  [key: string]: any;
}

export interface SandAgentSession {
  readonly agentId: string;
  readonly db: SandAgentDb;
  [key: string]: any;
}

export interface RunnerLifecycleHooks {
  transport?: Record<string, any>;
  [key: string]: any;
}

export type SandRunPromptInput = string | Record<string, unknown>;
export type SandSteerPrompt = string | Record<string, unknown>;

export interface SandRunOptions {
  requestSource?: string;
  hidden?: boolean;
  [key: string]: unknown;
}

export interface SandRunOutcome {
  status?: string;
  [key: string]: unknown;
}

export interface SandAgentRunnerLike {
  run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;
  steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;
  interrupt(reason: string, options?: { supersede?: boolean; report?: string }): boolean;
  interruptAll(reason: string, options?: { supersede?: boolean }): boolean;
  reset(): void;
  getTranscriptPath(): string | undefined;
  wouldRecoverViaPrepend(recentMsgs: unknown, currentMsgId: unknown, msgId: unknown): Promise<boolean>;
  runAutomationAsSubagent(args: {
    subagentAgentId: string;
    runUuid: string;
    prompt: string;
    automationId: string;
    automationName: string;
    [key: string]: unknown;
  }): Promise<SandRunOutcome>;
  getObservedToolCallCount(): number;
  getObservedToolCallNames(): string[];
  hasRunningBackgroundShellWork(): boolean;
  hasRunningSubagents(): boolean;
  hasRunningBackgroundWork(): boolean;
  drainNavigationAudit(timeoutMs?: number): Promise<unknown[]>;
  drainBackgroundSubagents(): Promise<void>;
  drainBackgroundWork(): Promise<void>;
  [key: string]: any;
}

export interface TurnExecutionProvider {
  isInferenceReady(): Promise<boolean>;
  createRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks): SandAgentRunnerLike;
  createGroupMemberRunner(
    session: SandAgentSession,
    hooks: RunnerLifecycleHooks,
    options?: { originRoomId?: string; [key: string]: unknown },
  ): SandAgentRunnerLike;
}

export declare class TurnExecutionRegistry {
  readonly canExecute: boolean;
  readonly isLocalWorkAllowed: boolean;
  setLocalWorkAllowed(allowed: boolean): void;
  bindExecutor(executor: TurnExecutionProvider): void;
  isRunReady(): Promise<boolean>;
  createRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks): SandAgentRunnerLike;
  createGroupMemberRunner(
    session: SandAgentSession,
    hooks: RunnerLifecycleHooks,
    options?: { originRoomId?: string; [key: string]: unknown },
  ): SandAgentRunnerLike;
}

export declare class SandAgentRunner implements SandAgentRunnerLike {
  constructor(...args: any[]);
  run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;
  steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;
  interrupt(reason: string, options?: { supersede?: boolean; report?: string }): boolean;
  interruptAll(reason: string, options?: { supersede?: boolean }): boolean;
  reset(): void;
  getTranscriptPath(): string | undefined;
  wouldRecoverViaPrepend(recentMsgs: unknown, currentMsgId: unknown, msgId: unknown): Promise<boolean>;
  runAutomationAsSubagent(args: any): Promise<SandRunOutcome>;
  getObservedToolCallCount(): number;
  getObservedToolCallNames(): string[];
  hasRunningBackgroundShellWork(): boolean;
  hasRunningSubagents(): boolean;
  hasRunningBackgroundWork(): boolean;
  drainNavigationAudit(timeoutMs?: number): Promise<unknown[]>;
  drainBackgroundSubagents(): Promise<void>;
  drainBackgroundWork(): Promise<void>;
  [key: string]: any;
}

export declare class SandSteerInbox {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class PromptAcceptanceLedger {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class SendPipeline {
  constructor(...args: any[]);
  promptAcceptanceStatus(args: { agentId: string; clientNonce: string }): any;
  [key: string]: any;
}

export declare class SandRunScheduler {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class RunnerRegistry {
  constructor(...args: any[]);
  getRunner(session: SandAgentSession): SandAgentRunnerLike;
  interruptRun(agentId: string, reason: string, report?: string): boolean;
  wireRunnerLifecycle(
    runner: SandAgentRunnerLike,
    session: SandAgentSession,
    conversationId?: string,
    room?: unknown,
  ): void;
  [key: string]: any;
}

export declare class TranscriptManager {
  constructor(...args: any[]);
  listAgents(): Promise<any[]> | any[];
  createAgent(
    profile: Record<string, unknown>,
    origin?: string,
    options?: Record<string, unknown>,
  ): Promise<any>;
  updateAgent(agentId: string, patch: Record<string, unknown>): Promise<any>;
  deleteAgents(agentIds: string[]): Promise<void>;
  setGroupMembers(groupId: string, memberIds: string[]): Promise<void>;
  sendPrompt(prompt: unknown, options?: { clientNonce?: string; [key: string]: unknown }): Promise<any>;
  interruptAgentRun(agentId: string, reason?: string): boolean;
  getAgentAutomations(agentId: string): Promise<any[]>;
  listAllAutomations(): Promise<any[]>;
  setAgentAutomationEnabled(agentId: string, automationId: string, enabled: boolean): Promise<any>;
  deleteAgentAutomation(agentId: string, automationId: string): Promise<any>;
  runAgentAutomationNow(agentId: string, automationId: string): Promise<any>;
  respondToWidget(args: Record<string, unknown>): Promise<any>;
  dismissWidget(args: Record<string, unknown>): Promise<any>;
  submitUserForm(args: Record<string, unknown>): Promise<any>;
  dismissUserForm(args: Record<string, unknown>): Promise<any>;
  submitSecret(args: Record<string, unknown>): Promise<any>;
  sendDraft(args: Record<string, unknown>): Promise<any>;
  discardDraft(args: Record<string, unknown>): Promise<any>;
  reactToMessage(args: Record<string, unknown>): Promise<any>;
  createAttachmentIngestor(session: SandAgentSession): any;
  hasRunningBackgroundShellWork(): boolean;
  [key: string]: any;
}

export declare class GroupChatOrchestrator {
  constructor(...args: any[]);
  run(...args: any[]): Promise<any>;
  runAddressedTurn(...args: any[]): Promise<any>;
  runOneTurn(...args: any[]): Promise<any>;
}

export declare class GroupChatGlue {
  constructor(...args: any[]);
  createGroup(args: Record<string, unknown>): Promise<any>;
  setGroupMembers(groupId: string, memberIds: string[]): Promise<any>;
  postToGroup(args: Record<string, unknown>): Promise<any>;
  postToGroupWithStatus(args: Record<string, unknown>): Promise<any>;
  [key: string]: any;
}

// ============================================================================
// 5. Built-In Domain Services & Optional Native Addon Loader
// ============================================================================

export declare class MemoryService {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class MemorySynthesisService {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class SettingsService {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class AutoReviewService {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class UserFormService {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class WidgetResponses {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare class DraftSends {
  constructor(...args: any[]);
  [key: string]: any;
}

export declare function __ogbsLoadOptionalTreeSitter(name: string): any;

declare global {
  // eslint-disable-next-line no-var
  var __ogbsAutoRunHostMain: boolean | undefined;
  // eslint-disable-next-line no-var
  var __ogbsAllowCustomModelSelfSummary: boolean | undefined;
  // eslint-disable-next-line no-var
  var __ogbsDisableSpillDumpPrune: boolean | undefined;
  // eslint-disable-next-line no-var
  var __ogbsWrapTurnExecutionProvider:
    | ((defaultProvider: TurnExecutionProvider, host: SandHost) => TurnExecutionProvider)
    | undefined;
}
