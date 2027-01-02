import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  ExecutorResourceAccessor,
  RunnerLifecycleHooks,
  SandAgentRunnerLike,
  SandAgentSession,
  SandContext,
  SandHost as SandHostType,
  SandRunOptions,
  SandRunOutcome,
  SandRunPromptInput,
  SandSteerPrompt,
  TurnExecutionProvider,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import type { OpenGrokBotConfig } from "../config.ts";
import {
  formatSteerPromptWrapper,
  type AcpSteerCoordinator,
} from "./acp-steer-coordinator.ts";
import type {
  AcpCliKind,
  AcpProcessSupervisor,
  AcpPromptContentBlock,
  AcpPromptInput,
  AcpSessionUpdateEvent,
  AcpUsageSnapshot,
} from "./acp-process-supervisor.ts";
import {
  createStandardOgbsTurnTools,
  type BridgeRegistrableTool,
  type InternalMcpToolBridge,
  type McpToolCallFinishEvent,
  type McpToolCallStartEvent,
  type OgbsRequestUserFormEvent,
  type OgbsSendMessageEvent,
  type OgbsUpdateStateEvent,
  type SandboxAdapterTarget,
} from "./internal-mcp-tool-bridge.ts";

const IMAGE_FILE_EXT_RE = /\.(?:webp|png|jpe?g|gif)$/i;
const DEFAULT_CUA_SCREENSHOT_DIMENSIONS = { width: 1920, height: 1200 } as const;

export function parseImageDimensionsFromBytes(
  rawBytes: Uint8Array,
): { width: number; height: number } | undefined {
  const buf = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR chunk
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }

  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunkTag = buf.toString("ascii", 12, 16);
    if (chunkTag === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { width, height };
      }
    } else if (chunkTag === "VP8L" && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) {
        return { width, height };
      }
    } else if (chunkTag === "VP8X") {
      const width = (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)) + 1;
      const height = (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)) + 1;
      if (width > 0 && height > 0) {
        return { width, height };
      }
    }
  }

  // GIF: GIF87a / GIF89a
  if (
    buf.length >= 10 &&
    (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }

  // JPEG: FF D8 ... SOFn
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 <= buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      offset += segLen;
    }
  }

  return undefined;
}

function tryReadLocalImageDimensions(
  candidates: readonly (string | undefined)[],
): { width: number; height: number } | undefined {
  for (const raw of candidates) {
    if (!raw || typeof raw !== "string") continue;
    let localPath = raw;
    if (raw.startsWith("file://")) {
      try {
        localPath = fileURLToPath(raw);
      } catch {
        continue;
      }
    } else if (!path.isAbsolute(raw)) {
      continue;
    }
    try {
      if (!fs.existsSync(localPath)) continue;
      const fd = fs.openSync(localPath, "r");
      try {
        const header = Buffer.alloc(65_536);
        const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
        if (bytesRead > 0) {
          const parsed = parseImageDimensionsFromBytes(header.subarray(0, bytesRead));
          if (parsed) return parsed;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable candidate path
    }
  }
  return undefined;
}

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;
const { ConversationStateStructure, InMemoryBlobStore, createContext } = portedCore as Record<
  string,
  any
>;

export interface WiredRunnerHandlers {
  backgroundSubagent?: (...args: any[]) => unknown;
  backgroundSubagentDispatch?: (...args: any[]) => unknown;
  subagentStall?: (...args: any[]) => unknown;
  computerUseUsage?: (...args: any[]) => unknown;
  subagentEvent?: (...args: any[]) => unknown;
  persistedCheckpoint?: (...args: any[]) => unknown;
  asyncTasksEvent?: (...args: any[]) => unknown;
  backgroundShell?: (...args: any[]) => unknown;
  pendingWakeArmed?: (...args: any[]) => unknown;
  pendingWakeDisarmed?: (...args: any[]) => unknown;
  turnAwait?: (...args: any[]) => unknown;
  firstToken?: (...args: any[]) => unknown;
  sendDispatch?: (...args: any[]) => unknown;
  turnRetry?: (...args: any[]) => unknown;
  toolCallDiagnostic?: (...args: any[]) => unknown;
}

export interface AcpLiveStreamingBubbleHandle {
  entryId: string;
  seq?: bigint;
}

export interface AcpLiveStreamingSink {
  /**
   * Projects a real-time `streaming: true` assistant bubble into `ServerTranscriptLedgerDb` /
   * `WatchGrokBotTranscriptsHub` using the exact deterministic `entryId` (`t0s0`, `t1s0`, ...)
   * that `SandAgentDb` will commit when finalized.
   */
  upsertStreamingText(args: {
    agentId: string;
    sessionId: string;
    streamKey: string;
    content: string;
    timestampMs: number;
    requestId: string;
    session: SandAgentSession;
  }): AcpLiveStreamingBubbleHandle | undefined;

  /**
   * Retracts an uncommitted preview streaming bubble (for example if the turn was deduplicated
   * or suppressed before committing to `SandAgentDb`).
   */
  retractStreamingText?(args: {
    agentId: string;
    sessionId: string;
    streamKey: string;
    handle?: AcpLiveStreamingBubbleHandle;
  }): void;

  /**
   * Projects transient `UpdateState` / tool activity status pills onto `WatchGrokBotTranscripts`.
   */
  updateLiveStatus?(args: {
    agentId: string;
    sessionId: string;
    status: string;
    detail?: string;
  }): void;
}

export interface AcpTurnDiagnostics {
  readonly requestId: string;
  readonly ogbsSessionId: string;
  readonly remoteSessionId?: string;
  readonly isGroupMember: boolean;
  readonly stopReason: string;
  readonly rawAssistantChunks: string;
  readonly rawThoughtChunks: string;
  readonly explicitSendCount: number;
  readonly deduplicatedTrailingAssistantText: boolean;
  readonly suppressedGroupRawText: boolean;
  readonly observedToolCallCount: number;
  readonly observedToolCallNames: readonly string[];
  readonly usage?: AcpUsageSnapshot;
}

export interface AcpAgentRouteConfig {
  readonly provider: "acp";
  readonly cliKind?: AcpCliKind;
  readonly acpCommand?: string;
  readonly acpArgs?: readonly string[];
  readonly acpSteeringEnabled?: boolean;
  readonly extraTools?: readonly BridgeRegistrableTool[];
}

export type AgentExecutionRoute = "openai-chat" | "acp" | AcpAgentRouteConfig;

export interface AcpSandRunnerOptions {
  readonly session: SandAgentSession;
  readonly hooks: RunnerLifecycleHooks;
  readonly supervisor: AcpProcessSupervisor;
  readonly mcpBridge: InternalMcpToolBridge;
  readonly steerCoordinator: AcpSteerCoordinator;
  readonly isGroupMember?: boolean;
  readonly originRoomId?: string;
  readonly roomHost?: string;
  readonly acpSteeringEnabled?: boolean;
  readonly cliKind?: AcpCliKind;
  readonly acpCommand?: string;
  readonly acpArgs?: readonly string[];
  readonly resolveSessionId?: (agentId: string) => string;
  readonly resolveSandboxTarget?: (
    agentId: string,
    session: SandAgentSession,
  ) => SandboxAdapterTarget | undefined;
  readonly liveStreamingSink?: AcpLiveStreamingSink;
  readonly getLiveStreamingSink?: () => AcpLiveStreamingSink | undefined;
  readonly extraTools?: readonly BridgeRegistrableTool[];
}

/**
 * Binds `InternalMcpToolBridge.setSteerDrainHandler` to `AcpSteerCoordinator` in one place:
 * verifies both the per-session HMAC hook token (`AcpSteerCoordinator.verifyDrainRequestAuth`)
 * and `InternalMcpToolBridge.verifySessionHookToken` (when registered) before delegating to
 * `steerCoordinator.handleDrainRequest(req)`.
 */
export function bindAcpSteerDrainToMcpBridge(
  mcpBridge: InternalMcpToolBridge,
  steerCoordinator: AcpSteerCoordinator,
): void {
  mcpBridge.setSteerDrainHandler((req, authHeaderToken) => {
    const candidateToken =
      typeof req.token === "string" && req.token.trim().length > 0
        ? req.token.trim()
        : authHeaderToken;
    const enrichedReq = {
      ...req,
      cli: req.cli,
      ...(authHeaderToken ? { authorizationHeader: `Bearer ${authHeaderToken}` } : {}),
    };
    if (!steerCoordinator.verifyDrainRequestAuth(enrichedReq)) {
      return {};
    }
    if (
      mcpBridge.hasSession(req.ogbsSessionId) &&
      !mcpBridge.verifySessionHookToken(req.ogbsSessionId, candidateToken)
    ) {
      return {};
    }
    return steerCoordinator.handleDrainRequest(enrichedReq);
  });
}

function normalizeWhitespaceForDedupe(text: string): string {
  return text.replace(/\r\n/g, "\n").trim().replace(/[ \t]+/g, " ");
}

function isBareControlSilenceToken(trimmed: string): boolean {
  return trimmed === "NONE" || trimmed === "NO_REPLY" || trimmed === "NO_REPLY.";
}

function isTrivialTrailingSendConfirmation(
  candidateNormalized: string,
  explicitSentNormalized: readonly string[],
): boolean {
  if (explicitSentNormalized.length === 0) {
    return false;
  }
  if (candidateNormalized.length === 0 || isBareControlSilenceToken(candidateNormalized)) {
    return true;
  }
  for (const sent of explicitSentNormalized) {
    if (sent === candidateNormalized) {
      return true;
    }
    // Model repeated the exact body inside quotes or with trailing punctuation
    if (
      sent.length >= 8 &&
      (candidateNormalized === `"${sent}"` ||
        candidateNormalized === `${sent}.` ||
        sent === `${candidateNormalized}.`)
    ) {
      return true;
    }
  }
  return /^(sent|done|delivered|message sent|reply sent|replied)\.?$/i.test(candidateNormalized);
}

function shouldHoldLivePreviewWhileMatchingSend(
  partialRaw: string,
  explicitSentNormalized: readonly string[],
): boolean {
  const trimmed = partialRaw.trim();
  if (trimmed.length === 0) {
    return true;
  }
  // Hold off opening a live bubble while buffer is still a prefix of bare "NONE" / "NO_REPLY"
  if (
    trimmed.length <= 9 &&
    ("NONE".startsWith(trimmed) || "NO_REPLY.".startsWith(trimmed))
  ) {
    return true;
  }
  if (explicitSentNormalized.length === 0) {
    return false;
  }
  const norm = normalizeWhitespaceForDedupe(partialRaw);
  for (const sent of explicitSentNormalized) {
    if (sent.startsWith(norm) || norm === `"${sent}"` || `"${sent}"`.startsWith(norm)) {
      return true;
    }
  }
  for (const ack of ["Sent.", "Done.", "Delivered.", "Message sent.", "Reply sent."]) {
    if (ack.toLowerCase().startsWith(norm.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function normalizeBareToolName(rawName: string | undefined): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) {
    return "unknown";
  }
  if (trimmed.startsWith("mcp__ogbs__")) {
    return trimmed.slice("mcp__ogbs__".length) || trimmed;
  }
  if (trimmed.startsWith("mcp_ogbs_")) {
    return trimmed.slice("mcp_ogbs_".length) || trimmed;
  }
  if (trimmed.startsWith("MCP:")) {
    return trimmed.slice("MCP:".length) || trimmed;
  }
  return trimmed;
}

function extractPromptText(prompt: SandRunPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  if (prompt && typeof prompt === "object") {
    if (typeof (prompt as Record<string, unknown>).prompt === "string") {
      return String((prompt as Record<string, unknown>).prompt);
    }
    if (typeof (prompt as Record<string, unknown>).text === "string") {
      return String((prompt as Record<string, unknown>).text);
    }
  }
  return String(prompt ?? "");
}

function extractSteerText(prompt: SandSteerPrompt): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  if (prompt && typeof prompt === "object") {
    if (typeof prompt.prompt === "string") {
      return prompt.prompt;
    }
    if (typeof prompt.text === "string") {
      return prompt.text;
    }
  }
  return String(prompt ?? "");
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const rec = err as Record<string, unknown>;
  if (rec.intentional === true) {
    return true;
  }
  const name = typeof rec.name === "string" ? rec.name : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  return (
    name === "AbortError" ||
    name === "AcpSessionTerminatedError" ||
    /aborted|cancelled|canceled|interrupted|terminated/i.test(msg)
  );
}

/**
 * Complete drop-in 60+ method `SandAgentRunnerLike` base adapter covering every lifecycle setter,
 * store binding, background wake probe, roster/outline projection, upgrade pause hook, and
 * automation subagent entrypoint invoked across `e4c9fc7-core.cjs` without optional chaining.
 */
export abstract class BaseSandRunnerAdapter implements SandAgentRunnerLike {
  protected handlers: WiredRunnerHandlers = {};
  protected observedToolCallCount = 0;
  protected observedToolCallNames: string[] = [];
  protected pausingForUpgrade = false;

  protected agentStoreRef: unknown;
  protected agentProfileProviderRef: (() => unknown) | undefined;
  protected memoryStoreRef: unknown;
  protected userMemoryRef: unknown;
  protected memorySnapshotStoreRef: unknown;
  protected profilePromptSnapshotStoreRef: unknown;
  protected episodeProgressRef: unknown;
  protected automationStoreRef: unknown;
  protected skillStoreRef: unknown;
  protected channelStoreRef: unknown;
  protected mcpRef: unknown;
  protected mcpManagementRef: unknown;
  protected attachmentIngestorRef: ((sourcePath: string) => Promise<string>) | undefined;
  protected imagePersisterRef: unknown;
  protected mediaBytesPersisterRef: unknown;
  protected agentIdProviderRef: (() => string) | undefined;
  protected lastParentTurnPromptRef: unknown;
  protected activitySnapshotRef: Record<string, unknown> = {};
  protected readonly fallbackConversationState: any =
    typeof ConversationStateStructure === "function" ? new ConversationStateStructure() : {};
  protected readonly fallbackBlobStore: any =
    typeof InMemoryBlobStore === "function" ? new InMemoryBlobStore() : {};
  protected readonly fallbackId = `sand-${crypto.randomUUID()}`;

  // ---------------------------------------------------------------------------
  // 1. 18 Lifecycle & Upgrade Pause Setters (`RunnerRegistry.wireRunnerLifecycle`)
  // ---------------------------------------------------------------------------
  requestPauseForUpgrade(): boolean {
    this.pausingForUpgrade = true;
    return false;
  }

  cancelPauseForUpgrade(): void {
    this.pausingForUpgrade = false;
  }

  isPausingForUpgrade(): boolean {
    return this.pausingForUpgrade;
  }

  setBackgroundSubagentHandler(fn: unknown): void {
    this.handlers.backgroundSubagent = typeof fn === "function" ? (fn as any) : undefined;
  }

  setBackgroundSubagentDispatchHandler(fn: unknown): void {
    this.handlers.backgroundSubagentDispatch = typeof fn === "function" ? (fn as any) : undefined;
  }

  setSubagentStallHandler(fn: unknown): void {
    this.handlers.subagentStall = typeof fn === "function" ? (fn as any) : undefined;
  }

  setComputerUseUsageHandler(fn: unknown): void {
    this.handlers.computerUseUsage = typeof fn === "function" ? (fn as any) : undefined;
  }

  setSubagentEventHandler(fn: unknown): void {
    this.handlers.subagentEvent = typeof fn === "function" ? (fn as any) : undefined;
  }

  setPersistedCheckpointHandler(fn: unknown): void {
    this.handlers.persistedCheckpoint = typeof fn === "function" ? (fn as any) : undefined;
  }

  setAsyncTasksEventHandler(fn: unknown): void {
    this.handlers.asyncTasksEvent = typeof fn === "function" ? (fn as any) : undefined;
  }

  setBackgroundShellHandler(fn: unknown): void {
    this.handlers.backgroundShell = typeof fn === "function" ? (fn as any) : undefined;
  }

  setPendingWakeArmedHandler(fn: unknown): void {
    this.handlers.pendingWakeArmed = typeof fn === "function" ? (fn as any) : undefined;
  }

  setPendingWakeDisarmedHandler(fn: unknown): void {
    this.handlers.pendingWakeDisarmed = typeof fn === "function" ? (fn as any) : undefined;
  }

  setTurnAwaitHandler(fn: unknown): void {
    this.handlers.turnAwait = typeof fn === "function" ? (fn as any) : undefined;
  }

  setFirstTokenHandler(fn: unknown): void {
    this.handlers.firstToken = typeof fn === "function" ? (fn as any) : undefined;
  }

  setSendDispatchHandler(fn: unknown): void {
    this.handlers.sendDispatch = typeof fn === "function" ? (fn as any) : undefined;
  }

  setTurnRetryHandler(fn: unknown): void {
    this.handlers.turnRetry = typeof fn === "function" ? (fn as any) : undefined;
  }

  setToolCallDiagnosticHandler(fn: unknown): void {
    this.handlers.toolCallDiagnostic = typeof fn === "function" ? (fn as any) : undefined;
  }

  // ---------------------------------------------------------------------------
  // 2. 15 Store & Persister Setters (`RunnerRegistry.attachRunner` compatibility)
  // ---------------------------------------------------------------------------
  setAgentStore(store: unknown, profileProvider?: unknown): void {
    this.agentStoreRef = store;
    if (typeof profileProvider === "function") {
      this.agentProfileProviderRef = profileProvider as () => unknown;
    }
  }

  setMemoryStore(store: unknown): void {
    this.memoryStoreRef = store;
  }

  setUserMemory(mem: unknown): void {
    this.userMemoryRef = mem;
  }

  setMemorySnapshotStore(store: unknown): void {
    this.memorySnapshotStoreRef = store;
  }

  setProfilePromptSnapshotStore(store: unknown): void {
    this.profilePromptSnapshotStoreRef = store;
  }

  setEpisodeProgress(store: unknown): void {
    this.episodeProgressRef = store;
  }

  setAutomationStore(store: unknown): void {
    this.automationStoreRef = store;
  }

  setSkillStore(store: unknown): void {
    this.skillStoreRef = store;
  }

  setChannelStore(store: unknown): void {
    this.channelStoreRef = store;
  }

  setMcp(mcp: unknown): void {
    this.mcpRef = mcp;
  }

  setMcpManagement(mcpManagement: unknown): void {
    this.mcpManagementRef = mcpManagement;
  }

  setAttachmentIngestor(fn: unknown): void {
    this.attachmentIngestorRef = typeof fn === "function" ? (fn as any) : undefined;
  }

  setImagePersister(fn: unknown): void {
    this.imagePersisterRef = fn;
  }

  setMediaBytesPersister(fn: unknown): void {
    this.mediaBytesPersisterRef = fn;
  }

  setAgentIdProvider(fn: () => string): void {
    this.agentIdProviderRef = fn;
  }

  // ---------------------------------------------------------------------------
  // 3. Runtime, Wake-Rearm, Roster-Projection & Automation-Run-Path Methods
  // ---------------------------------------------------------------------------
  reset(): void {
    this.observedToolCallCount = 0;
    this.observedToolCallNames = [];
    this.activitySnapshotRef = {};
  }

  getTranscriptPath(): string | undefined {
    return undefined;
  }

  async wouldRecoverViaPrepend(
    _recentMsgs: unknown,
    _currentMsgId: unknown,
    _msgId: unknown,
  ): Promise<boolean> {
    return false;
  }

  getObservedToolCallCount(): number {
    return this.observedToolCallCount;
  }

  getObservedToolCallNames(): string[] {
    return [...this.observedToolCallNames];
  }

  getActivitySnapshot(): Record<string, unknown> {
    return { ...this.activitySnapshotRef };
  }

  hasRunningBackgroundShellWork(): boolean {
    return false;
  }

  hasRunningSubagents(): boolean {
    return false;
  }

  hasRunningBackgroundWork(): boolean {
    return false;
  }

  async drainNavigationAudit(_timeoutMs?: number): Promise<unknown[]> {
    return [];
  }

  async drainBackgroundSubagents(): Promise<void> {}

  async drainBackgroundWork(): Promise<void> {}

  abortBackgroundWork(_reason: string): void {}

  cancelBackgroundShellRewatches(): void {}

  getPendingShellRewatchIds(): string[] {
    return [];
  }

  getPendingCloudAgentWatchBcIds(): string[] {
    return [];
  }

  watchCloudAgent(_bcId: string, _opts?: unknown): void {}

  watchBackgroundShell(_shellId: string, _opts?: unknown): void {}

  hasSubagent(_id: string): boolean {
    return false;
  }

  listSubagents(): unknown[] {
    return [];
  }

  listRunningSubagents(): unknown[] {
    return [];
  }

  getRunningSubagent(_subagentAgentId: string): unknown {
    return undefined;
  }

  steerSubagent(_subagentAgentId: string, _message: string): boolean {
    return false;
  }

  abortSubagent(_subagentAgentId: string): boolean {
    return false;
  }

  listAsyncTasks(): unknown[] {
    return [];
  }

  async getSubagentOutline(_subagentAgentId: string): Promise<unknown[]> {
    return [];
  }

  async getResolvedOutline(): Promise<unknown[]> {
    return [];
  }

  getComputerUseAuditActionCounts(): Record<string, number> {
    return {};
  }

  getComputerUseUsageSnapshot(): Record<string, unknown> {
    return {};
  }

  beginAutoReviewUserMessageEpoch(): void {}

  expireAutoReviewApprovals(): void {}

  resolveAutoReviewApproval(_id: string, _decision: unknown): void {}

  enqueueAutomationCompletion(_completion: unknown): void {}

  getLastParentTurnPrompt(): unknown {
    return this.lastParentTurnPromptRef;
  }

  hasSummarySinceLastParentCall(): boolean {
    return false;
  }

  onSummaryLifecycle(_listener: (...args: any[]) => void): () => void {
    return () => {};
  }

  async compactIdle(_options?: unknown): Promise<void> {}

  noteMcpToolDiscoveryFailed(_error: unknown): void {}

  getConversationState(): any {
    const store = this.agentStoreRef as { getConversationStateStructure?: () => any } | undefined;
    return store?.getConversationStateStructure?.() ?? this.fallbackConversationState;
  }

  getBlobStore(): any {
    const store = this.agentStoreRef as { getBlobStore?: () => any } | undefined;
    return store?.getBlobStore?.() ?? this.fallbackBlobStore;
  }

  getConversationId(): string {
    if (this.agentIdProviderRef) {
      return this.agentIdProviderRef();
    }
    const store = this.agentStoreRef as { getId?: () => string } | undefined;
    return store?.getId?.() ?? this.fallbackId;
  }

  getTranscriptId(): string {
    return this.getConversationId();
  }

  resolveBoxId(): string {
    return this.getConversationId();
  }

  resolveBoxTerminalsFolder(): string | undefined {
    return undefined;
  }

  resolveBoxBrowser(): { display: string; cdpUrl: string } | null {
    return null;
  }

  getRemoteBoxAvailable(): boolean {
    return false;
  }

  interruptAll(reason: string, options?: { supersede?: boolean }): boolean {
    return this.interrupt(reason, options);
  }

  /**
   * Matches `automation-run-path.ts` single-object `{ subagentAgentId, runUuid, prompt, automationId, ... }` signature.
   */
  async runAutomationAsSubagent(args: {
    subagentAgentId: string;
    runUuid: string;
    prompt: string;
    automationId: string;
    automationName: string;
    [key: string]: unknown;
  }): Promise<SandRunOutcome> {
    return await this.run(args.prompt, {
      requestSource: "automation",
      hidden: true,
      automationId: args.automationId,
      subagentAgentId: args.subagentAgentId,
      runUuid: args.runUuid,
    });
  }

  abstract run(prompt: SandRunPromptInput, runOpts?: SandRunOptions): Promise<SandRunOutcome>;
  abstract steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean;
  abstract interrupt(
    reason: string,
    options?: { supersede?: boolean; report?: string },
  ): boolean;
}

interface ActiveAcpTurnState {
  readonly requestId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly ogbsSessionId: string;
  readonly abortController: AbortController;
  readonly isGroupMember: boolean;
  interrupted: boolean;
  interruptReason?: string;
}

/**
 * Full-surface Path B `AcpSandRunner` driving `claude-agent-acp`, `codex-acp`, `agy acp`, or
 * `cursor-agent acp` via `AcpProcessSupervisor`, `InternalMcpToolBridge`, and `AcpSteerCoordinator`.
 */
export class AcpSandRunner extends BaseSandRunnerAdapter {
  private readonly session: SandAgentSession;
  private readonly hooks: RunnerLifecycleHooks;
  private readonly supervisor: AcpProcessSupervisor;
  private readonly mcpBridge: InternalMcpToolBridge;
  private readonly steerCoordinator: AcpSteerCoordinator;
  private readonly isGroupMember: boolean;
  private readonly originRoomId?: string;
  private readonly acpSteeringEnabled: boolean;
  private readonly cliKind?: AcpCliKind;
  private readonly acpCommand?: string;
  private readonly acpArgs?: readonly string[];
  private readonly resolveSessionId?: (agentId: string) => string;
  private readonly resolveSandboxTarget?: (
    agentId: string,
    session: SandAgentSession,
  ) => SandboxAdapterTarget | undefined;
  private readonly staticLiveStreamingSink?: AcpLiveStreamingSink;
  private readonly getLiveStreamingSink?: () => AcpLiveStreamingSink | undefined;
  private readonly extraTools: readonly BridgeRegistrableTool[];

  private readonly ogbsSessionIdBySessionKey = new Map<string, string>();
  private sessionResetGeneration = 0;
  private activeTurn: ActiveAcpTurnState | null = null;
  private lastTurnDiagnostics: AcpTurnDiagnostics | undefined;

  constructor(options: AcpSandRunnerOptions) {
    super();
    this.session = options.session;
    this.hooks = options.hooks;
    this.supervisor = options.supervisor;
    this.mcpBridge = options.mcpBridge;
    this.steerCoordinator = options.steerCoordinator;
    this.isGroupMember = options.isGroupMember === true;
    this.originRoomId = options.originRoomId;
    this.acpSteeringEnabled = options.acpSteeringEnabled !== false;
    this.cliKind = options.cliKind;
    this.acpCommand = options.acpCommand;
    this.acpArgs = options.acpArgs;
    this.resolveSessionId = options.resolveSessionId;
    this.resolveSandboxTarget = options.resolveSandboxTarget;
    this.staticLiveStreamingSink = options.liveStreamingSink;
    this.getLiveStreamingSink = options.getLiveStreamingSink;
    this.extraTools = options.extraTools ?? [];

    const sessionAny = options.session as Record<string, any>;
    this.setAgentStore(sessionAny.agentStore, options.hooks.agentProfileProvider);
    this.setMemoryStore(sessionAny.memory);
    this.setMemorySnapshotStore(sessionAny.db);
    this.setProfilePromptSnapshotStore(sessionAny.db);
    this.setEpisodeProgress(sessionAny.db);
    this.setAutomationStore(sessionAny.automations);
    this.setSkillStore(sessionAny.skills);
    this.setChannelStore(sessionAny.channels);
    if (options.hooks.ingestAttachment) {
      this.setAttachmentIngestor(options.hooks.ingestAttachment);
    }
    if (options.hooks.persistImage) {
      this.setImagePersister(options.hooks.persistImage);
    }
    if (options.hooks.persistMediaBytes) {
      this.setMediaBytesPersister(options.hooks.persistMediaBytes);
    }
    this.setAgentIdProvider(() => String(sessionAny.id ?? sessionAny.agentId ?? ""));

    if (!this.mcpBridge.getSteerDrainHandler()) {
      bindAcpSteerDrainToMcpBridge(this.mcpBridge, this.steerCoordinator);
    }
  }

  public isSteeringSupported(): boolean {
    return this.acpSteeringEnabled;
  }

  public getLastTurnDiagnostics(): AcpTurnDiagnostics | undefined {
    return this.lastTurnDiagnostics;
  }

  public getActiveOgbsSessionId(sessionId?: string): string | undefined {
    const resolvedSessionId = this.normalizeSessionId(sessionId);
    return this.ogbsSessionIdBySessionKey.get(resolvedSessionId);
  }

  private resolveLiveStreamingSink(): AcpLiveStreamingSink | undefined {
    return this.getLiveStreamingSink?.() ?? this.staticLiveStreamingSink;
  }

  private resolveAgentId(): string {
    const sessionAny = this.session as Record<string, any>;
    const raw =
      this.agentIdProviderRef?.() ??
      (typeof sessionAny.id === "string" ? sessionAny.id : undefined) ??
      (typeof sessionAny.agentId === "string" ? sessionAny.agentId : undefined) ??
      "";
    return raw.trim() || this.fallbackId;
  }

  private normalizeSessionId(explicitSessionId?: string): string {
    if (typeof explicitSessionId === "string") {
      const trimmed = explicitSessionId.trim();
      return trimmed === "default" ? "" : trimmed;
    }
    const resolved = this.resolveSessionId?.(this.resolveAgentId()) ?? "";
    const trimmed = resolved.trim();
    return trimmed === "default" ? "" : trimmed;
  }

  private getOrMintOgbsSessionId(agentId: string, sessionId: string): string {
    const existing = this.ogbsSessionIdBySessionKey.get(sessionId);
    if (existing) {
      const liveManaged = this.supervisor.getSession(agentId, sessionId);
      if (liveManaged && liveManaged.ogbsSessionId !== existing) {
        this.ogbsSessionIdBySessionKey.set(sessionId, liveManaged.ogbsSessionId);
        return liveManaged.ogbsSessionId;
      }
      return existing;
    }

    const liveManaged = this.supervisor.getSession(agentId, sessionId);
    if (liveManaged) {
      this.ogbsSessionIdBySessionKey.set(sessionId, liveManaged.ogbsSessionId);
      return liveManaged.ogbsSessionId;
    }

    const safeAgent = agentId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24) || "agent";
    const safeSess = sessionId
      ? sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 16)
      : "default";
    const minted = `ogbs_${safeAgent}_${safeSess}_g${this.sessionResetGeneration}_${crypto
      .randomBytes(6)
      .toString("hex")}`;
    this.ogbsSessionIdBySessionKey.set(sessionId, minted);
    return minted;
  }

  private emitRunLifecycle(event: Record<string, unknown>): void {
    const fn = (this.hooks as Record<string, unknown>).onRunLifecycle;
    if (typeof fn === "function") {
      (fn as (ev: Record<string, unknown>) => void)(event);
    }
  }

  private emitTransportUpdate(update: Record<string, unknown>): unknown {
    const transport = this.hooks.transport as
      | { onUpdate?: (u: Record<string, unknown>) => unknown }
      | undefined;
    if (transport && typeof transport.onUpdate === "function") {
      return transport.onUpdate(update);
    }
    return undefined;
  }

  private buildAcpPromptInput(
    promptText: string,
    runOpts?: SandRunOptions,
  ): AcpPromptInput {
    const selectedImages = Array.isArray(runOpts?.selectedImages)
      ? (runOpts.selectedImages as Array<Record<string, unknown>>)
      : [];
    const attachedPaths = Array.isArray(runOpts?.attachedFilePaths)
      ? (runOpts.attachedFilePaths as unknown[]).filter(
          (p): p is string => typeof p === "string" && p.trim().length > 0,
        )
      : [];

    if (selectedImages.length === 0 && attachedPaths.length === 0) {
      return promptText;
    }

    const blocks: AcpPromptContentBlock[] = [];
    let augmentedText = promptText;
    if (attachedPaths.length > 0) {
      const attachmentNote = attachedPaths
        .map((p) => `[Attached file on sandbox: ${p}]`)
        .join("\n");
      augmentedText = augmentedText.length > 0 ? `${augmentedText}\n\n${attachmentNote}` : attachmentNote;
    }
    if (augmentedText.length > 0) {
      blocks.push({ type: "text", text: augmentedText });
    }
    for (const img of selectedImages) {
      const rawData =
        typeof img?.base64 === "string"
          ? img.base64
          : typeof img?.data === "string"
            ? img.data
            : undefined;
      const mimeType =
        typeof img?.mimeType === "string" && img.mimeType.length > 0
          ? img.mimeType
          : "image/png";
      if (rawData) {
        blocks.push({
          type: "image",
          data: rawData,
          mimeType,
        });
      }
    }
    return blocks.length > 0 ? blocks : promptText;
  }

  override async run(
    prompt: SandRunPromptInput,
    runOpts?: SandRunOptions,
  ): Promise<SandRunOutcome> {
    const agentId = this.resolveAgentId();
    const explicitSess =
      typeof runOpts?.sessionId === "string" ? runOpts.sessionId : undefined;
    const sessionId = this.normalizeSessionId(explicitSess);
    const isGroupTurn = this.isGroupMember || runOpts?.isGroupMemberTurn === true;
    const requestSource =
      typeof runOpts?.requestSource === "string" && runOpts.requestSource.length > 0
        ? runOpts.requestSource
        : "turn";
    const requestId =
      typeof runOpts?.inferenceRequestId === "string" && runOpts.inferenceRequestId.length > 0
        ? runOpts.inferenceRequestId
        : crypto.randomUUID();
    const startedAtMs = Date.now();

    const promptText = extractPromptText(prompt);
    this.lastParentTurnPromptRef = promptText;

    const ogbsSessionId = this.getOrMintOgbsSessionId(agentId, sessionId);
    const abortController = new AbortController();
    const turnState: ActiveAcpTurnState = {
      requestId,
      agentId,
      sessionId,
      ogbsSessionId,
      abortController,
      isGroupMember: isGroupTurn,
      interrupted: false,
    };
    this.activeTurn = turnState;

    const lifecycleIdentity = {
      requestId,
      conversationId: agentId,
      source: requestSource,
      initiator: isGroupTurn ? "group" : requestSource === "automation" ? "automation" : "user",
      ...(runOpts?.lineage !== undefined ? { lineage: runOpts.lineage } : {}),
      ...(this.originRoomId ? { originRoomId: this.originRoomId } : {}),
      isGroupMemberTurn: isGroupTurn,
      startedAtMs,
    };

    let lifecycleEnded = false;
    const finishLifecycle = () => {
      if (lifecycleEnded) {
        return;
      }
      lifecycleEnded = true;
      this.emitRunLifecycle({
        type: "ended",
        ...lifecycleIdentity,
        endedAtMs: Date.now(),
      });
    };

    this.emitRunLifecycle({
      type: "started",
      ...lifecycleIdentity,
    });
    this.emitTransportUpdate({
      type: "request-id",
      requestId,
      source: "acp",
    });

    const resolvedModelLabel = `acp:${this.cliKind ?? this.acpCommand ?? "cli"}`;
    if (typeof runOpts?.onModelResolved === "function") {
      (runOpts.onModelResolved as (m: string) => void)(resolvedModelLabel);
    }
    if (typeof runOpts?.onPersistableRunStarted === "function") {
      (runOpts.onPersistableRunStarted as (id: string) => void)(requestId);
    }

    let sentMessageCount = 0;
    const reacted = false;
    let awaitingUserSelection = false;
    let endTurnRequestedBySend = false;
    let streamOutputProduced = false;
    let firstTokenObserved = false;
    let latestUsage: AcpUsageSnapshot | undefined;
    let lastStopReason = "end_turn";
    let remoteSessionId: string | undefined;

    const explicitSendTextsNormalized: string[] = [];
    const seenToolCallIds = new Set<string>();
    const rawAssistantChunksAll: string[] = [];
    const rawThoughtChunksAll: string[] = [];

    // 1:1 streaming assistant segment state (never committed to public transcript in group turns)
    let segmentIndex = 0;
    let currentStreamKey = `acp_msg_${requestId}_${segmentIndex}`;
    let segmentRawBuf = "";
    let segmentStartedAtMs = Date.now();
    let liveHandle: AcpLiveStreamingBubbleHandle | undefined;
    let hadToolSinceLastAssistantChunk = false;
    let deduplicatedTrailingAssistantText = false;
    let suppressedGroupRawText = false;

    const liveSink = this.resolveLiveStreamingSink();
    const sandCtx: SandContext =
      typeof createContext === "function" ? createContext() : ({} as SandContext);

    const resetSegment = () => {
      segmentIndex += 1;
      currentStreamKey = `acp_msg_${requestId}_${segmentIndex}`;
      segmentRawBuf = "";
      segmentStartedAtMs = Date.now();
      liveHandle = undefined;
      hadToolSinceLastAssistantChunk = false;
    };

    const retractCurrentLiveBubbleIfAny = () => {
      if (liveHandle && liveSink?.retractStreamingText) {
        liveSink.retractStreamingText({
          agentId,
          sessionId,
          streamKey: currentStreamKey,
          handle: liveHandle,
        });
      }
      liveHandle = undefined;
    };

    const commitAssistantTextBubble = (contentToCommit: string, timestampMs: number) => {
      const trimmed = contentToCommit.trim();
      if (!trimmed || isGroupTurn) {
        retractCurrentLiveBubbleIfAny();
        return;
      }
      this.emitTransportUpdate({
        type: "send-message",
        timestampMs,
        ...(runOpts?.ackToken !== undefined ? { ackToken: runOpts.ackToken } : {}),
        message: {
          type: "text",
          content: contentToCommit,
        },
      });
      sentMessageCount += 1;
      this.handlers.sendDispatch?.({
        requestId,
        toolName: "acp_assistant_text",
        timestampMs,
      });
      liveHandle = undefined;
    };

    const noteFirstToken = (kind: "text" | "thinking" | "tool_call") => {
      if (firstTokenObserved) {
        return;
      }
      firstTokenObserved = true;
      this.handlers.firstToken?.({
        requestId,
        chunkType: kind,
        latencyMs: Math.max(0, Date.now() - startedAtMs),
      });
    };

    const recordToolStart = (rawToolCallId: string | undefined, rawToolName: string | undefined, args?: Record<string, unknown>) => {
      const toolCallId = (rawToolCallId && rawToolCallId.trim()) || `tc_${crypto.randomUUID()}`;
      const bareName = normalizeBareToolName(rawToolName);
      noteFirstToken("tool_call");
      hadToolSinceLastAssistantChunk = true;
      if (!seenToolCallIds.has(toolCallId)) {
        seenToolCallIds.add(toolCallId);
        this.observedToolCallCount += 1;
        this.observedToolCallNames.push(bareName);
      }
      this.activitySnapshotRef = {
        kind: "tool_call",
        toolName: bareName,
        toolCallId,
        updatedAtMs: Date.now(),
      };
      this.emitTransportUpdate({
        type: "tool-call",
        id: toolCallId,
        name: bareName,
        status: "pending",
        args: args ?? {},
      });
      return { toolCallId, bareName };
    };

    const recordToolFinish = (
      rawToolCallId: string | undefined,
      rawToolName: string | undefined,
      isError: boolean,
    ) => {
      const toolCallId = (rawToolCallId && rawToolCallId.trim()) || `tc_${crypto.randomUUID()}`;
      const bareName = normalizeBareToolName(rawToolName);
      if (!seenToolCallIds.has(toolCallId)) {
        seenToolCallIds.add(toolCallId);
        this.observedToolCallCount += 1;
        this.observedToolCallNames.push(bareName);
      }
      this.emitTransportUpdate({
        type: "tool-call",
        id: toolCallId,
        name: bareName,
        status: isError ? "failed" : "completed",
      });
      if (isError) {
        this.handlers.toolCallDiagnostic?.({
          kind: "error",
          requestId,
          toolCallId,
          toolName: bareName,
          connector: "ogbs",
          errorClass: "acp_mcp_tool_error",
        });
      }
    };

    // Build per-turn dynamic MCP tools (`SendMessage`, `UpdateState`, `RequestUserForm`, + `:1337` sandbox tools)
    const sandboxTarget = this.resolveSandboxTarget?.(agentId, this.session);
    const turnTools = createStandardOgbsTurnTools({
      includeLegacySendToUserAlias: true,
      ...(sandboxTarget ? { sandbox: sandboxTarget } : {}),
      extraTools: this.extraTools,
      onSendMessage: async (event: OgbsSendMessageEvent) => {
        const textBody = event.content ?? "";
        const normBody = normalizeWhitespaceForDedupe(textBody);
        const deliverTo =
          event.to && (event.to === "dm" || event.to.startsWith("dm:")) ? "dm" : undefined;

        // In 1:1 chats, reconcile any in-flight `agent_message_chunk` buffer before emitting `SendMessage`
        if (!isGroupTurn && segmentRawBuf.trim().length > 0) {
          const normSegment = normalizeWhitespaceForDedupe(segmentRawBuf);
          if (
            normBody.length > 0 &&
            (normSegment === normBody || normBody.startsWith(normSegment))
          ) {
            // Identical text was already streaming via `agent_message_chunk`: let `SendMessage` commit
            // onto the existing predicted `entryId` without creating a second bubble!
            deduplicatedTrailingAssistantText = true;
            segmentRawBuf = "";
            liveHandle = undefined;
          } else if (!isBareControlSilenceToken(normSegment)) {
            // Distinct preamble text preceded an attachment or separate card: commit preamble in order
            commitAssistantTextBubble(segmentRawBuf, segmentStartedAtMs);
            resetSegment();
          } else {
            retractCurrentLiveBubbleIfAny();
            resetSegment();
          }
        }

        const resolvedChannel =
          event.channel ?? (event.to && !deliverTo ? event.to : undefined);

        const ingestor =
          this.attachmentIngestorRef ??
          (typeof this.hooks.ingestAttachment === "function"
            ? (this.hooks.ingestAttachment as (src: string) => Promise<string>)
            : undefined);

        const ingestAndResolveMediaUrl = async (
          rawMediaRef: string,
        ): Promise<{ resolvedUrl: string; sourcePath: string; fileName: string }> => {
          const trimmed = rawMediaRef.trim();
          const isExternalHttpUrl =
            trimmed.startsWith("http://") || trimmed.startsWith("https://");
          if (isExternalHttpUrl) {
            let fileName = "";
            try {
              fileName = path.posix.basename(new URL(trimmed).pathname);
            } catch {
              fileName = path.basename(trimmed);
            }
            return { resolvedUrl: trimmed, sourcePath: trimmed, fileName };
          }
          let sourcePath = trimmed;
          if (trimmed.startsWith("file://")) {
            try {
              sourcePath = fileURLToPath(trimmed);
            } catch {
              sourcePath = trimmed.replace(/^file:\/\//i, "");
            }
          }
          const fileName = path.posix.basename(sourcePath.replace(/\\/g, "/"));
          let resolvedUrl = trimmed;
          if (ingestor) {
            try {
              const ingested = await ingestor(sourcePath);
              if (
                ingested.startsWith("file://") ||
                ingested.startsWith("http://") ||
                ingested.startsWith("https://")
              ) {
                resolvedUrl = ingested;
              } else if (path.isAbsolute(ingested)) {
                resolvedUrl = pathToFileURL(ingested).href;
              } else {
                resolvedUrl = ingested;
              }
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              throw new Error(`Could not save attachment "${trimmed}": ${detail}`);
            }
          } else if (path.isAbsolute(sourcePath)) {
            resolvedUrl = pathToFileURL(sourcePath).href;
          }
          return { resolvedUrl, sourcePath, fileName };
        };

        let resolvedInlineImages:
          | Array<{ url: string; alt?: string; width: number; height: number }>
          | undefined;
        if (event.images && event.images.length > 0) {
          resolvedInlineImages = [];
          for (const img of event.images) {
            if (!img?.url || !img.url.trim()) continue;
            const { resolvedUrl, sourcePath } = await ingestAndResolveMediaUrl(img.url);
            const explicitDims =
              typeof img.width === "number" &&
              img.width > 0 &&
              typeof img.height === "number" &&
              img.height > 0
                ? { width: Math.trunc(img.width), height: Math.trunc(img.height) }
                : typeof event.width === "number" &&
                    event.width > 0 &&
                    typeof event.height === "number" &&
                    event.height > 0
                  ? { width: Math.trunc(event.width), height: Math.trunc(event.height) }
                  : undefined;
            const dims =
              explicitDims ??
              tryReadLocalImageDimensions([resolvedUrl, sourcePath]) ??
              DEFAULT_CUA_SCREENSHOT_DIMENSIONS;
            const effectiveAlt = img.alt ?? event.alt;
            resolvedInlineImages.push({
              url: resolvedUrl,
              ...(effectiveAlt ? { alt: effectiveAlt } : {}),
              width: dims.width,
              height: dims.height,
            });
          }
          if (resolvedInlineImages.length === 0) {
            resolvedInlineImages = undefined;
          }
        }

        // Check group / transport rate limit (`GROUP_MAX_MESSAGES_PER_TURN`) if applicable
        if (
          textBody.trim().length > 0 ||
          resolvedInlineImages !== undefined ||
          !event.attachments ||
          event.attachments.length === 0
        ) {
          const candidateMsg: Record<string, unknown> = {
            type: "text",
            content: textBody,
            ...(resolvedInlineImages ? { images: resolvedInlineImages } : {}),
            ...(event.replyTo ? { reply_to: event.replyTo } : {}),
            ...(resolvedChannel ? { channel: resolvedChannel } : {}),
          };
          const transportAny = this.hooks.transport as
            | {
                sendMessageBlockReason?: (
                  msg: Record<string, unknown>,
                  deliverTo?: string,
                ) => string | undefined;
              }
            | undefined;
          const blockReason = transportAny?.sendMessageBlockReason?.(candidateMsg, deliverTo);
          if (blockReason) {
            return {
              ok: false,
              delivered: false,
              blocked: true,
              reason: blockReason,
            };
          }

          if (textBody.trim().length > 0 || resolvedInlineImages !== undefined) {
            this.emitTransportUpdate({
              type: "send-message",
              timestampMs: event.timestampMs,
              ...(deliverTo ? { deliverTo } : {}),
              ...(runOpts?.ackToken !== undefined ? { ackToken: runOpts.ackToken } : {}),
              message: candidateMsg,
            });
            sentMessageCount += 1;
            streamOutputProduced = true;
            if (normBody.length > 0) {
              explicitSendTextsNormalized.push(normBody);
            }
            this.handlers.sendDispatch?.({
              requestId,
              toolName: "SendMessage",
              timestampMs: event.timestampMs,
            });
          }
        }

        if (event.attachments && event.attachments.length > 0) {
          for (const rawAttPath of event.attachments) {
            if (!rawAttPath || !rawAttPath.trim()) {
              continue;
            }
            const { resolvedUrl, sourcePath, fileName } = await ingestAndResolveMediaUrl(
              rawAttPath,
            );
            const isImageAtt = IMAGE_FILE_EXT_RE.test(fileName || resolvedUrl);
            const explicitDims =
              typeof event.width === "number" &&
              event.width > 0 &&
              typeof event.height === "number" &&
              event.height > 0
                ? { width: Math.trunc(event.width), height: Math.trunc(event.height) }
                : undefined;
            const attDims = isImageAtt
              ? explicitDims ??
                tryReadLocalImageDimensions([resolvedUrl, sourcePath]) ??
                DEFAULT_CUA_SCREENSHOT_DIMENSIONS
              : undefined;

            const attMsg: Record<string, unknown> = {
              type: "attachment",
              url: resolvedUrl,
              ...(fileName ? { file_name: fileName } : {}),
              ...(event.alt ? { alt: event.alt } : {}),
              ...(attDims ? { width: attDims.width, height: attDims.height } : {}),
              ...(event.replyTo ? { reply_to: event.replyTo } : {}),
              ...(resolvedChannel ? { channel: resolvedChannel } : {}),
            };
            this.emitTransportUpdate({
              type: "send-message",
              timestampMs: event.timestampMs,
              ...(deliverTo ? { deliverTo } : {}),
              ...(runOpts?.ackToken !== undefined ? { ackToken: runOpts.ackToken } : {}),
              message: attMsg,
            });
            sentMessageCount += 1;
            streamOutputProduced = true;
          }
        }

        if (event.endTurn === true) {
          endTurnRequestedBySend = true;
        }
        resetSegment();
        return {
          ok: true,
          delivered: true,
          sentMessageCount,
          timestampMs: event.timestampMs,
        };
      },
      onUpdateState: async (event: OgbsUpdateStateEvent) => {
        this.activitySnapshotRef = {
          kind: "status",
          status: event.status,
          ...(event.detail ? { detail: event.detail } : {}),
          updatedAtMs: event.timestampMs,
        };
        liveSink?.updateLiveStatus?.({
          agentId,
          sessionId,
          status: event.status,
          ...(event.detail ? { detail: event.detail } : {}),
        });
        return { ok: true, status: event.status };
      },
      onRequestUserForm: async (event: OgbsRequestUserFormEvent) => {
        if (!isGroupTurn && segmentRawBuf.trim().length > 0) {
          const normSegment = normalizeWhitespaceForDedupe(segmentRawBuf);
          if (!isBareControlSilenceToken(normSegment)) {
            commitAssistantTextBubble(segmentRawBuf, segmentStartedAtMs);
          } else {
            retractCurrentLiveBubbleIfAny();
          }
          resetSegment();
        }
        const formRequestId = `form_${crypto.randomUUID()}`;
        this.emitTransportUpdate({
          type: "send-message",
          timestampMs: event.timestampMs,
          ...(runOpts?.ackToken !== undefined ? { ackToken: runOpts.ackToken } : {}),
          userForm: { requestId: formRequestId },
          message: {
            type: "user-form",
            formRequest: {
              requestId: formRequestId,
              title: event.title,
              ...(event.description ? { description: event.description } : {}),
              fields: event.fields,
            },
          },
        });
        sentMessageCount += 1;
        streamOutputProduced = true;
        awaitingUserSelection = true;
        return {
          ok: true,
          shown: true,
          requestId: formRequestId,
          fieldCount: event.fields.length,
        };
      },
    });

    const handleSessionUpdate = (event: AcpSessionUpdateEvent): void => {
      switch (event.sessionUpdate) {
        case "usage_update": {
          // Signal #2: LLM inference round-trip boundary (`claude-agent-acp` / `codex-acp`)
          this.steerCoordinator.onAcpUsageUpdate(ogbsSessionId);
          if (event.usage) {
            latestUsage = event.usage;
          }
          break;
        }

        case "agent_thought_chunk": {
          const thoughtChunk = event.thoughtDelta ?? "";
          if (thoughtChunk.length > 0) {
            rawThoughtChunksAll.push(thoughtChunk);
            streamOutputProduced = true;
            noteFirstToken("thinking");
          }
          // Signal #4: First assistant or thought chunk after tool activity advances `step_epoch`
          this.steerCoordinator.onAcpAssistantOrThoughtChunk(ogbsSessionId);
          if (thoughtChunk.length > 0) {
            this.emitTransportUpdate({
              type: "thinking-delta",
              text: thoughtChunk,
            });
          }
          break;
        }

        case "agent_message_chunk": {
          const chunk = event.textDelta ?? "";
          // Signal #4: Advances `step_epoch` even in multi-bot group turns where raw chunks stay off-screen
          this.steerCoordinator.onAcpAssistantOrThoughtChunk(ogbsSessionId);
          if (chunk.length === 0) {
            break;
          }

          rawAssistantChunksAll.push(chunk);
          streamOutputProduced = true;
          noteFirstToken("text");

          // Multi-Bot Room (`isGroupMember === true`): `SendMessage` is strictly the sole public channel!
          if (isGroupTurn) {
            suppressedGroupRawText = true;
            break;
          }

          if (turnState.interrupted) {
            break;
          }

          if (segmentRawBuf.length === 0) {
            segmentStartedAtMs = Date.now();
          } else if (
            hadToolSinceLastAssistantChunk &&
            !/\s$/.test(segmentRawBuf) &&
            !/^\s/.test(chunk)
          ) {
            segmentRawBuf += "\n\n";
          }
          hadToolSinceLastAssistantChunk = false;
          segmentRawBuf += chunk;

          this.emitTransportUpdate({
            type: "text-delta",
            text: chunk,
          });

          if (!shouldHoldLivePreviewWhileMatchingSend(segmentRawBuf, explicitSendTextsNormalized)) {
            const updatedHandle = liveSink?.upsertStreamingText({
              agentId,
              sessionId,
              streamKey: currentStreamKey,
              content: segmentRawBuf,
              timestampMs: segmentStartedAtMs,
              requestId,
              session: this.session,
            });
            if (updatedHandle) {
              liveHandle = updatedHandle;
            }
          }
          break;
        }

        case "tool_call": {
          recordToolStart(
            event.toolCallId,
            event.toolName,
            event.raw && typeof event.raw.rawInput === "object" && event.raw.rawInput !== null
              ? (event.raw.rawInput as Record<string, unknown>)
              : undefined,
          );
          break;
        }

        case "tool_call_update": {
          const status = (event.status ?? "").toLowerCase();
          if (status === "failed" || status === "error" || status === "cancelled") {
            recordToolFinish(event.toolCallId, event.toolName, true);
          } else if (status === "completed" || status === "done" || status === "succeeded") {
            recordToolFinish(event.toolCallId, event.toolName, false);
          } else {
            recordToolStart(event.toolCallId, event.toolName);
          }
          break;
        }

        default:
          break;
      }
    };

    const onMcpToolCallStart = (ev: McpToolCallStartEvent) => {
      recordToolStart(ev.toolCallId, ev.toolName, ev.args);
    };

    const onMcpToolCallFinish = (ev: McpToolCallFinishEvent) => {
      recordToolFinish(ev.toolCallId, ev.toolName, ev.isError);
    };

    let aborted = false;

    try {
      // Ensure `InternalMcpToolBridge` is bound before minting endpoints so `drainUrl` and MCP URLs use real port
      if (!this.mcpBridge.isRunning) {
        await this.mcpBridge.start();
      }
      if (!this.mcpBridge.getSteerDrainHandler()) {
        bindAcpSteerDrainToMcpBridge(this.mcpBridge, this.steerCoordinator);
      }

      // Mint deterministic session HMAC hook token from `AcpSteerCoordinator` and mount per-turn MCP tools
      const hookToken = this.steerCoordinator.mintSessionHookToken(ogbsSessionId);
      if (!this.mcpBridge.hasSession(ogbsSessionId)) {
        this.mcpBridge.registerSession({
          ogbsSessionId,
          agentId,
          sessionId,
          hookToken,
          tools: turnTools,
          sandContext: sandCtx,
          onToolCallStart: onMcpToolCallStart,
          onToolCallFinish: onMcpToolCallFinish,
        });
      } else {
        this.mcpBridge.upsertSessionTools(ogbsSessionId, turnTools, {
          agentId,
          sessionId,
          hookToken,
          sandContext: sandCtx,
          onToolCallStart: onMcpToolCallStart,
          onToolCallFinish: onMcpToolCallFinish,
        });
      }

      await this.supervisor.ensureSession({
        agentId,
        sessionId,
        ogbsSessionId,
        tools: turnTools,
        ...(this.cliKind ? { cliKind: this.cliKind } : {}),
        ...(this.acpCommand ? { acpCommand: this.acpCommand } : {}),
        ...(this.acpArgs ? { acpArgs: this.acpArgs } : {}),
        sandContext: sandCtx,
        onMcpToolCallStart,
        onMcpToolCallFinish,
      });

      if (turnState.interrupted || abortController.signal.aborted) {
        aborted = true;
      } else {
        let nextPromptInput: AcpPromptInput | undefined = this.buildAcpPromptInput(
          promptText,
          runOpts,
        );
        let continuationGuard = 0;

        while (nextPromptInput !== undefined && !turnState.interrupted && continuationGuard < 8) {
          continuationGuard += 1;
          const promptRes = await this.supervisor.promptSession({
            agentId,
            sessionId,
            ogbsSessionId,
            tools: turnTools,
            ...(this.cliKind ? { cliKind: this.cliKind } : {}),
            ...(this.acpCommand ? { acpCommand: this.acpCommand } : {}),
            ...(this.acpArgs ? { acpArgs: this.acpArgs } : {}),
            sandContext: sandCtx,
            onMcpToolCallStart,
            onMcpToolCallFinish,
            prompt: nextPromptInput,
            onUpdate: handleSessionUpdate,
            signal: abortController.signal,
          });

          remoteSessionId = promptRes.remoteSessionId;
          lastStopReason = promptRes.stopReason;
          if (promptRes.usage) {
            latestUsage = promptRes.usage;
          }
          if (promptRes.stopReason === "cancelled" || turnState.interrupted) {
            aborted = true;
            break;
          }

          // Fallback if an ACP adapter returned `assistantText` solely in the final RPC result without streaming chunks
          if (
            promptRes.assistantText &&
            promptRes.assistantText.trim().length > 0 &&
            rawAssistantChunksAll.length === 0
          ) {
            handleSessionUpdate({
              sessionUpdate: "agent_message_chunk",
              raw: promptRes.rawResult,
              textDelta: promptRes.assistantText,
            });
          }

          // Zero-drop post-Stop-hook race guard: if a mid-turn `steer(...)` arrived right after the CLI's
          // `Stop` hook returned `{}` and before `session/prompt` resolved, drain and continue seamlessly
          // on the exact same ACP session inside this turn.
          if (!turnState.interrupted && this.acpSteeringEnabled) {
            const snap = this.steerCoordinator.getSessionSnapshot(ogbsSessionId);
            const trailingUndelivered = snap.items.filter(
              (item) => item.status !== "COMMITTED" && !item.textDelivered,
            );
            if (trailingUndelivered.length > 0) {
              this.steerCoordinator.cancelTurn(ogbsSessionId);
              nextPromptInput = formatSteerPromptWrapper(
                trailingUndelivered.map((item) => item.text),
              );
              continue;
            }
          }

          nextPromptInput = undefined;
        }
      }

      // Finalize 1:1 trailing `agent_message_chunk` segment (applying anti-duplicate & "NONE" filtering)
      if (!isGroupTurn && segmentRawBuf.length > 0) {
        const normTrailing = normalizeWhitespaceForDedupe(segmentRawBuf);
        if (turnState.interrupted || aborted) {
          if (normTrailing.length > 0 && !isBareControlSilenceToken(normTrailing)) {
            commitAssistantTextBubble(segmentRawBuf, segmentStartedAtMs);
          } else {
            retractCurrentLiveBubbleIfAny();
          }
        } else if (isTrivialTrailingSendConfirmation(normTrailing, explicitSendTextsNormalized)) {
          if (explicitSendTextsNormalized.length > 0 && normTrailing.length > 0) {
            deduplicatedTrailingAssistantText = true;
          }
          retractCurrentLiveBubbleIfAny();
        } else {
          commitAssistantTextBubble(segmentRawBuf, segmentStartedAtMs);
        }
        resetSegment();
      } else if (isGroupTurn && liveHandle) {
        retractCurrentLiveBubbleIfAny();
      }

      this.emitTransportUpdate({
        type: "turn-ended",
        usage: latestUsage ?? {},
      });
      this.handlers.persistedCheckpoint?.();
    } catch (err) {
      if (turnState.interrupted || abortController.signal.aborted || isAbortLikeError(err)) {
        aborted = true;
        this.steerCoordinator.cancelTurn(ogbsSessionId);
        if (!isGroupTurn && segmentRawBuf.trim().length > 0) {
          const normPartial = normalizeWhitespaceForDedupe(segmentRawBuf);
          if (!isBareControlSilenceToken(normPartial)) {
            commitAssistantTextBubble(segmentRawBuf, segmentStartedAtMs);
          } else {
            retractCurrentLiveBubbleIfAny();
          }
          resetSegment();
        } else {
          retractCurrentLiveBubbleIfAny();
        }
      } else {
        retractCurrentLiveBubbleIfAny();
        finishLifecycle();
        throw err;
      }
    } finally {
      if (this.activeTurn === turnState) {
        this.activeTurn = null;
      }
      finishLifecycle();
    }

    const joinedRawAssistant = rawAssistantChunksAll.join("");
    const joinedRawThought = rawThoughtChunksAll.join("");

    this.lastTurnDiagnostics = {
      requestId,
      ogbsSessionId,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      isGroupMember: isGroupTurn,
      stopReason: aborted ? "cancelled" : lastStopReason,
      rawAssistantChunks: joinedRawAssistant,
      rawThoughtChunks: joinedRawThought,
      explicitSendCount: explicitSendTextsNormalized.length,
      deduplicatedTrailingAssistantText,
      suppressedGroupRawText,
      observedToolCallCount: this.observedToolCallCount,
      observedToolCallNames: [...this.observedToolCallNames],
      ...(latestUsage ? { usage: latestUsage } : {}),
    };

    const outcome: SandRunOutcome = {
      status: aborted ? "cancelled" : "completed",
      text: isGroupTurn ? "" : joinedRawAssistant,
      sentMessageCount,
      reacted,
      aborted,
      pausedForUpgrade: this.pausingForUpgrade,
      awaitingUserSelection,
      streamOutputProduced,
      servedModel: resolvedModelLabel,
      ...(endTurnRequestedBySend ? { completionReason: "send_to_user_end_turn" } : {}),
    };
    return outcome;
  }

  override steer(prompt: SandSteerPrompt, options?: Record<string, unknown>): boolean {
    if (!this.acpSteeringEnabled) {
      return false;
    }
    const active = this.activeTurn;
    if (!active || active.interrupted || active.abortController.signal.aborted) {
      return false;
    }
    const text = extractSteerText(prompt).trim();
    if (text.length === 0) {
      return false;
    }
    const messageId =
      typeof options?.messageId === "string" && options.messageId.trim().length > 0
        ? options.messageId.trim()
        : typeof (prompt as Record<string, unknown>)?.messageId === "string"
          ? String((prompt as Record<string, unknown>).messageId).trim()
          : undefined;
    const steerId =
      typeof options?.steerId === "string" && options.steerId.trim().length > 0
        ? options.steerId.trim()
        : undefined;

    this.steerCoordinator.enqueueSteer(active.ogbsSessionId, {
      text,
      ...(messageId ? { messageId } : {}),
      ...(steerId ? { steerId } : {}),
    });
    return true;
  }

  override interrupt(
    reason: string,
    _options?: { supersede?: boolean; report?: string },
  ): boolean {
    const active = this.activeTurn;
    const agentId = active?.agentId ?? this.resolveAgentId();
    const sessionId = active?.sessionId ?? this.normalizeSessionId();
    const ogbsSessionId = active?.ogbsSessionId ?? this.ogbsSessionIdBySessionKey.get(sessionId);

    if (ogbsSessionId) {
      this.steerCoordinator.cancelTurn(ogbsSessionId);
    }

    if (!active) {
      void this.supervisor.cancelSessionTurn(agentId, sessionId).catch(() => {});
      return false;
    }

    const wasAlreadyInterrupted = active.interrupted;
    active.interrupted = true;
    active.interruptReason = reason;
    if (!active.abortController.signal.aborted) {
      active.abortController.abort(new Error(reason || "user_interrupt"));
    }
    void this.supervisor.cancelSessionTurn(active.agentId, active.sessionId).catch(() => {});
    return !wasAlreadyInterrupted;
  }

  /**
   * Synchronously clears `AcpSteerCoordinator` & `InternalMcpToolBridge` state, rotates session
   * generation, and triggers `AcpProcessSupervisor.resetSession` to destroy the ACP child process
   * and isolated session directory.
   */
  override reset(): void {
    super.reset();
    void this.resetAsync().catch(() => {});
  }

  /**
   * Awaits full ACP child process termination (`SIGTERM` -> `SIGKILL`) and session directory cleanup.
   */
  public async resetAsync(explicitSessionId?: string): Promise<boolean> {
    super.reset();
    const agentId = this.resolveAgentId();
    if (this.activeTurn) {
      this.interrupt("session_reset");
    }

    const targetSessions: Array<{ sessionId: string; ogbsSessionId?: string }> = [];
    if (explicitSessionId !== undefined) {
      const norm = this.normalizeSessionId(explicitSessionId);
      targetSessions.push({
        sessionId: norm,
        ogbsSessionId: this.ogbsSessionIdBySessionKey.get(norm),
      });
      this.ogbsSessionIdBySessionKey.delete(norm);
    } else {
      for (const [sessKey, ogbsId] of this.ogbsSessionIdBySessionKey.entries()) {
        targetSessions.push({ sessionId: sessKey, ogbsSessionId: ogbsId });
      }
      if (targetSessions.length === 0) {
        targetSessions.push({ sessionId: this.normalizeSessionId() });
      }
      this.ogbsSessionIdBySessionKey.clear();
    }

    this.sessionResetGeneration += 1;

    let killedAny = false;
    for (const target of targetSessions) {
      const liveManaged = this.supervisor.getSession(agentId, target.sessionId);
      const ogbsIds = new Set<string>();
      if (target.ogbsSessionId) {
        ogbsIds.add(target.ogbsSessionId);
      }
      if (liveManaged?.ogbsSessionId) {
        ogbsIds.add(liveManaged.ogbsSessionId);
      }
      for (const id of ogbsIds) {
        this.steerCoordinator.clearSession(id);
        this.mcpBridge.unregisterSession(id);
      }
      const killed = await this.supervisor.resetSession(agentId, target.sessionId);
      killedAny = killedAny || killed;
    }

    return killedAny;
  }

  public async killSession(explicitSessionId?: string): Promise<boolean> {
    return await this.resetAsync(explicitSessionId);
  }
}

export interface RoutingTurnExecutionProviderOptions {
  readonly config: OpenGrokBotConfig;
  readonly defaultProvider: TurnExecutionProvider;
  readonly supervisor: AcpProcessSupervisor;
  readonly mcpBridge: InternalMcpToolBridge;
  readonly steerCoordinator: AcpSteerCoordinator;
  readonly host?: SandHostType;
  readonly shouldUseAcp?: (
    session: SandAgentSession,
    context: { isGroupMember: boolean; originRoomId?: string; hooks: RunnerLifecycleHooks },
  ) => boolean | AcpAgentRouteConfig | undefined;
  readonly resolveSessionId?: (agentId: string) => string;
  readonly resolveSandboxTarget?: (
    agentId: string,
    session: SandAgentSession,
  ) => SandboxAdapterTarget | undefined;
  readonly getLiveStreamingSink?: () => AcpLiveStreamingSink | undefined;
  readonly extraTools?: readonly BridgeRegistrableTool[];
}

function parseModelAcpDirective(rawModel: unknown): AcpAgentRouteConfig | "openai-chat" | undefined {
  if (typeof rawModel !== "string") {
    return undefined;
  }
  const trimmed = rawModel.trim();
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("openai:") || lower.startsWith("openai-chat:")) {
    return "openai-chat";
  }
  if (lower === "acp" || lower.startsWith("acp:") || lower.startsWith("acp/")) {
    const suffix = lower.slice(4).trim();
    if (suffix === "claude" || suffix.startsWith("claude-")) {
      return { provider: "acp", cliKind: "claude" };
    }
    if (suffix === "codex" || suffix.startsWith("codex-")) {
      return { provider: "acp", cliKind: "codex" };
    }
    if (suffix === "agy" || suffix.startsWith("agy-") || suffix.startsWith("antigravity")) {
      return { provider: "acp", cliKind: "agy" };
    }
    if (suffix === "cursor" || suffix.startsWith("cursor-") || suffix.startsWith("grok-build")) {
      return { provider: "acp", cliKind: "cursor" };
    }
    return { provider: "acp" };
  }
  if (lower === "claude-agent-acp") {
    return { provider: "acp", cliKind: "claude" };
  }
  if (lower === "codex-acp") {
    return { provider: "acp", cliKind: "codex" };
  }
  if (lower === "agy-acp") {
    return { provider: "acp", cliKind: "agy" };
  }
  if (lower === "cursor-agent-acp") {
    return { provider: "acp", cliKind: "cursor" };
  }
  return undefined;
}

/**
 * Bound ONCE to `TurnExecutionRegistry` inside `SandHost.startWithLifecycle`, satisfying
 * `TurnExecutionRegistry.bindExecutor`'s single-bind invariant while dynamically routing turns
 * between Path A (`SandAgentRunner` + `OpenAIChatPromptExecutor`) and Path B (`AcpSandRunner`).
 */
export class RoutingTurnExecutionProvider implements TurnExecutionProvider {
  public readonly defaultProvider: TurnExecutionProvider;
  public readonly supervisor: AcpProcessSupervisor;
  public readonly mcpBridge: InternalMcpToolBridge;
  public readonly steerCoordinator: AcpSteerCoordinator;

  private readonly config: OpenGrokBotConfig;
  private readonly host?: SandHostType;
  private readonly shouldUseAcpFn?: RoutingTurnExecutionProviderOptions["shouldUseAcp"];
  private resolveSessionIdFn?: (agentId: string) => string;
  private resolveSandboxTargetFn?: (
    agentId: string,
    session: SandAgentSession,
  ) => SandboxAdapterTarget | undefined;
  private liveStreamingSink?: AcpLiveStreamingSink;
  private readonly getLiveStreamingSinkFn?: () => AcpLiveStreamingSink | undefined;
  private readonly extraTools: readonly BridgeRegistrableTool[];
  private readonly agentRoutes = new Map<string, AgentExecutionRoute>();

  constructor(options: RoutingTurnExecutionProviderOptions) {
    this.config = options.config;
    this.defaultProvider = options.defaultProvider;
    this.supervisor = options.supervisor;
    this.mcpBridge = options.mcpBridge;
    this.steerCoordinator = options.steerCoordinator;
    this.host = options.host;
    this.shouldUseAcpFn = options.shouldUseAcp;
    this.resolveSessionIdFn = options.resolveSessionId;
    this.resolveSandboxTargetFn = options.resolveSandboxTarget;
    this.getLiveStreamingSinkFn = options.getLiveStreamingSink;
    this.extraTools = options.extraTools ?? [];

    if (!this.mcpBridge.getSteerDrainHandler()) {
      bindAcpSteerDrainToMcpBridge(this.mcpBridge, this.steerCoordinator);
    }
  }

  public setLiveStreamingSink(sink: AcpLiveStreamingSink | undefined): void {
    this.liveStreamingSink = sink;
  }

  public setSessionIdResolver(fn: ((agentId: string) => string) | undefined): void {
    this.resolveSessionIdFn = fn;
  }

  public setSandboxTargetResolver(
    fn:
      | ((agentId: string, session: SandAgentSession) => SandboxAdapterTarget | undefined)
      | undefined,
  ): void {
    this.resolveSandboxTargetFn = fn;
  }

  public setAgentRoute(agentId: string, route: AgentExecutionRoute | undefined): void {
    const trimmed = agentId.trim();
    if (!trimmed) {
      return;
    }
    if (route === undefined) {
      this.agentRoutes.delete(trimmed);
    } else {
      this.agentRoutes.set(trimmed, route);
    }
  }

  public getAgentRoute(agentId: string): AgentExecutionRoute | undefined {
    return this.agentRoutes.get(agentId.trim());
  }

  public clearAgentRoute(agentId: string): boolean {
    return this.agentRoutes.delete(agentId.trim());
  }

  private hasAnyExplicitAcpAgentRoute(): boolean {
    for (const route of this.agentRoutes.values()) {
      if (route === "acp" || (typeof route === "object" && route.provider === "acp")) {
        return true;
      }
    }
    return false;
  }

  public resolveRouteForSession(
    session: SandAgentSession,
    context: { isGroupMember: boolean; originRoomId?: string; hooks: RunnerLifecycleHooks },
  ): { kind: "openai-chat" } | { kind: "acp"; config: AcpAgentRouteConfig } {
    const sessionAny = session as Record<string, any>;
    const agentId = String(sessionAny?.id ?? sessionAny?.agentId ?? "").trim();

    // 1. Explicit per-agent programmatic route
    if (agentId && this.agentRoutes.has(agentId)) {
      const explicit = this.agentRoutes.get(agentId)!;
      if (explicit === "openai-chat") {
        return { kind: "openai-chat" };
      }
      if (explicit === "acp") {
        return { kind: "acp", config: { provider: "acp" } };
      }
      return { kind: "acp", config: explicit };
    }

    // 2. Custom predicate hook
    if (this.shouldUseAcpFn) {
      const custom = this.shouldUseAcpFn(session, context);
      if (custom === false) {
        return { kind: "openai-chat" };
      }
      if (custom === true) {
        return { kind: "acp", config: { provider: "acp" } };
      }
      if (custom && typeof custom === "object" && custom.provider === "acp") {
        return { kind: "acp", config: custom };
      }
    }

    // 3. Per-agent model / profile directive (`acp:claude`, `acp:codex`, `acp:agy`, `acp:cursor`, `openai:...`)
    const profileFn = context.hooks?.agentProfileProvider;
    const profile = typeof profileFn === "function" ? (profileFn() as Record<string, unknown> | undefined) : undefined;
    const candidateModels: unknown[] = [
      sessionAny?.modelId,
      sessionAny?.model,
      typeof sessionAny?.getModelId === "function" ? sessionAny.getModelId() : undefined,
      profile?.model,
      profile?.modelId,
      profile?.inferenceProvider,
    ];
    for (const candidate of candidateModels) {
      const parsed = parseModelAcpDirective(candidate);
      if (parsed === "openai-chat") {
        return { kind: "openai-chat" };
      }
      if (parsed && parsed.provider === "acp") {
        return { kind: "acp", config: parsed };
      }
    }

    // 4. Global `config.inferenceProvider`
    if (this.config.inferenceProvider === "acp") {
      return { kind: "acp", config: { provider: "acp" } };
    }
    return { kind: "openai-chat" };
  }

  private resolveDefaultSandboxTarget(
    agentId: string,
    session: SandAgentSession,
  ): SandboxAdapterTarget | undefined {
    if (this.resolveSandboxTargetFn) {
      return this.resolveSandboxTargetFn(agentId, session);
    }
    if (!this.config.sandboxEnabled || !this.host) {
      return undefined;
    }
    try {
      const exts = this.host.requireHostExtensions?.();
      const foreverBoxApi = exts?.api?.("forever-box") as
        | {
            routingSandBox?: {
              ensureReady(
                ctx: SandContext,
                id: string,
              ): Promise<{
                resourceAccessor?: ExecutorResourceAccessor;
                remoteAccessor?: ExecutorResourceAccessor;
              }>;
              uploadFile?(
                ctx: SandContext,
                id: string,
                boxPath: string,
                data: Uint8Array,
              ): Promise<void>;
              downloadFile?(
                ctx: SandContext,
                id: string,
                boxPath: string,
                opts?: { maxBytes?: number },
              ): Promise<Buffer>;
            };
            box?: {
              ensureReady(
                ctx: SandContext,
                id: string,
              ): Promise<{
                resourceAccessor?: ExecutorResourceAccessor;
                remoteAccessor?: ExecutorResourceAccessor;
              }>;
            };
          }
        | undefined;
      const box = foreverBoxApi?.routingSandBox ?? foreverBoxApi?.box;
      if (box && typeof box.ensureReady === "function") {
        return {
          agentId,
          box,
        };
      }
    } catch {
      // Fall back to non-sandbox interaction tools
    }
    return undefined;
  }

  private createAcpRunner(
    session: SandAgentSession,
    hooks: RunnerLifecycleHooks,
    routeCfg: AcpAgentRouteConfig,
    groupOpts?: { isGroupMember: boolean; originRoomId?: string; roomHost?: string },
  ): AcpSandRunner {
    const mergedTools: BridgeRegistrableTool[] = [
      ...this.extraTools,
      ...(routeCfg.extraTools ?? []),
    ];
    return new AcpSandRunner({
      session,
      hooks,
      supervisor: this.supervisor,
      mcpBridge: this.mcpBridge,
      steerCoordinator: this.steerCoordinator,
      isGroupMember: groupOpts?.isGroupMember === true,
      originRoomId: groupOpts?.originRoomId,
      roomHost: groupOpts?.roomHost,
      acpSteeringEnabled: routeCfg.acpSteeringEnabled ?? this.config.acpSteeringEnabled,
      cliKind: routeCfg.cliKind,
      acpCommand: routeCfg.acpCommand ?? this.config.acpCommand,
      acpArgs: routeCfg.acpArgs ?? this.config.acpArgs,
      resolveSessionId: this.resolveSessionIdFn,
      resolveSandboxTarget: (agentId, sess) => this.resolveDefaultSandboxTarget(agentId, sess),
      getLiveStreamingSink: () => this.liveStreamingSink ?? this.getLiveStreamingSinkFn?.(),
      extraTools: mergedTools,
    });
  }

  async isInferenceReady(): Promise<boolean> {
    if (this.config.inferenceProvider === "acp" || this.hasAnyExplicitAcpAgentRoute()) {
      return true;
    }
    return await this.defaultProvider.isInferenceReady();
  }

  createRunner(session: SandAgentSession, hooks: RunnerLifecycleHooks): SandAgentRunnerLike {
    const decision = this.resolveRouteForSession(session, {
      isGroupMember: false,
      hooks,
    });
    if (decision.kind === "acp") {
      return this.createAcpRunner(session, hooks, decision.config, {
        isGroupMember: false,
      });
    }
    return this.defaultProvider.createRunner(session, hooks);
  }

  createGroupMemberRunner(
    session: SandAgentSession,
    hooks: RunnerLifecycleHooks,
    options?: { originRoomId?: string; roomHost?: string; [key: string]: unknown },
  ): SandAgentRunnerLike {
    const originRoomId =
      typeof options?.originRoomId === "string" ? options.originRoomId : undefined;
    const roomHost = typeof options?.roomHost === "string" ? options.roomHost : undefined;
    const decision = this.resolveRouteForSession(session, {
      isGroupMember: true,
      originRoomId,
      hooks,
    });
    if (decision.kind === "acp") {
      return this.createAcpRunner(session, hooks, decision.config, {
        isGroupMember: true,
        originRoomId,
        roomHost,
      });
    }
    return this.defaultProvider.createGroupMemberRunner(session, hooks, options);
  }

  /**
   * Deterministic session teardown invoked by `StartFreshGrokBotConversation`,
   * `RollBackGrokBotConversation`, and `DeleteGrokBotAgent` to ensure any active or cached ACP
   * subprocesses, steer queues, and MCP registrations for `agentId` (and optional `sessionId`)
   * are completely destroyed.
   */
  public async resetAgentAcpSessions(
    agentId: string,
    explicitSessionId?: string,
  ): Promise<number> {
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) {
      return 0;
    }
    const normalizedFilter =
      explicitSessionId !== undefined
        ? explicitSessionId.trim() === "default"
          ? ""
          : explicitSessionId.trim()
        : undefined;

    const matching = this.supervisor
      .listActiveSessions()
      .filter(
        (s) =>
          s.agentId === trimmedAgentId &&
          (normalizedFilter === undefined || s.sessionId === normalizedFilter),
      );

    let resetCount = 0;
    for (const managed of matching) {
      this.steerCoordinator.clearSession(managed.ogbsSessionId);
      this.mcpBridge.unregisterSession(managed.ogbsSessionId);
      const killed = await this.supervisor.resetSession(managed.agentId, managed.sessionId);
      if (killed) {
        resetCount += 1;
      }
    }

    if (normalizedFilter !== undefined && matching.length === 0) {
      const killed = await this.supervisor.resetSession(trimmedAgentId, normalizedFilter);
      if (killed) {
        resetCount += 1;
      }
    }
    return resetCount;
  }
}
