import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { OpenGrokBotConfig } from "../config.ts";
import {
  AcpProcessSupervisor,
  type AcpProcessSupervisorOptions,
} from "../acp/acp-process-supervisor.ts";
import {
  AcpSandRunner,
  BaseSandRunnerAdapter,
  RoutingTurnExecutionProvider,
  bindAcpSteerDrainToMcpBridge,
  type RoutingTurnExecutionProviderOptions,
} from "../acp/acp-sand-runner.ts";
import {
  AcpSteerCoordinator,
  type AcpSteerCoordinatorOptions,
} from "../acp/acp-steer-coordinator.ts";
import {
  InternalMcpToolBridge,
  type InternalMcpToolBridgeOptions,
} from "../acp/internal-mcp-tool-bridge.ts";
import {
  createOpenForeverBoxExtension,
  type OpenForeverBoxOptions,
} from "../box/remote-worker-sand-box.ts";
import type { WorkerPoolRegistry } from "../box/worker-pool-registry.ts";
import {
  createOpenHostInference,
  isOpenAIInferenceConfigured,
} from "../inference/open-host-inference.ts";
import type {
  BoxEnvironmentUpdate,
  EnsureWindowOptions,
  ExecutorResourceAccessor,
  ExecutorResourceKey,
  HostExtensionDeclaration,
  HostExtensionId,
  HostExtensionStartContext,
  PromptMessage,
  PublisherCommitBatch,
  ReadyBoxConnection,
  SandAgentDb as SandAgentDbType,
  SandBoxWindow,
  SandContext,
  SandHost as SandHostType,
  SandHostEnvironment,
  SandHostStartHooks,
  SandTranscriptEntry,
  StartedHostPluginRegistry,
  TurnExecutionProvider,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";

const localRequire = createRequire(import.meta.url);
const portedCore = localRequire("../../ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const {
  ALL_HOST_EXTENSION_IDS,
  HostExtensions,
  MockPromptExecutor,
  SandAgentDb,
  SandAgentSessionStore,
  SandHost,
  TranscriptEntryPublisher,
  defineHostExtension,
  hostExtensionRegistry,
  readSandHostEnvironment,
  resolveHostExtensionBootOrder,
  startHostExtensions,
} = portedCore;

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

/**
 * 15 unmodified active extensions retained directly from `e4c9fc7`'s `hostExtensionRegistry`.
 */
export const RETAINED_ACTIVE_EXTENSION_IDS = Object.freeze([
  HostExtensions.Session,
  HostExtensions.Transcript,
  HostExtensions.TurnExecution,
  HostExtensions.Memory,
  HostExtensions.ContentSearch,
  HostExtensions.Automations,
  HostExtensions.Attachments,
  HostExtensions.AutoReview,
  HostExtensions.Settings,
  HostExtensions.Secrets,
  HostExtensions.UserFormVault,
  HostExtensions.Mcp,
  HostExtensions.PrivacyMode,
  HostExtensions.Trays,
  HostExtensions.StateBackstop,
] as const satisfies readonly HostExtensionId[]);

/**
 * 3 in-process replaceable active extensions (`inference`, `forever-box`, `transcript-publish`).
 */
export const REPLACED_ACTIVE_EXTENSION_IDS = Object.freeze([
  HostExtensions.Inference,
  HostExtensions.ForeverBox,
  HostExtensions.TranscriptPublish,
] as const satisfies readonly HostExtensionId[]);

/**
 * 37 safe offline local/cloud contract stubs (0 external TCP calls, 0 host `/workspace` or `~/.cursor` scans).
 */
export const OFFLINE_STUB_EXTENSION_IDS = Object.freeze([
  HostExtensions.ActionAudit,
  HostExtensions.AgentIdentity,
  HostExtensions.Auth,
  HostExtensions.BotTemplateShare,
  HostExtensions.BoxLifecycle,
  HostExtensions.BoxStoreSync,
  HostExtensions.BoxTimezone,
  HostExtensions.BrowserUa,
  HostExtensions.ChromeCookieImport,
  HostExtensions.CloudAgents,
  HostExtensions.CodebaseTelemetry,
  HostExtensions.CookieOriginApproval,
  HostExtensions.CredentialFill,
  HostExtensions.CredentialProvider,
  HostExtensions.CycleUsage,
  HostExtensions.Email,
  HostExtensions.Experiments,
  HostExtensions.Feedback,
  HostExtensions.HostUpgrade,
  HostExtensions.LocalExec,
  HostExtensions.LocalToolPermission,
  HostExtensions.ManagedSetup,
  HostExtensions.MessagesGrants,
  HostExtensions.Notifications,
  HostExtensions.NotifyBus,
  HostExtensions.Orbit,
  HostExtensions.RemoteAgentMessaging,
  HostExtensions.ResumeOwnership,
  HostExtensions.ServerAgentProxy,
  HostExtensions.SourceMap,
  HostExtensions.TeachRecording,
  HostExtensions.TeamAdminPolicy,
  HostExtensions.Telemetry,
  HostExtensions.UserSkillsCache,
  HostExtensions.Wallpaper,
  HostExtensions.WebauthnProxy,
  HostExtensions.WorkingStateExport,
] as const satisfies readonly HostExtensionId[]);

export interface TranscriptPublishCommitRejection {
  seq: number;
  currentUpdatedSeq: number;
}

export interface TranscriptPublishCommitResult {
  committedCount: number;
  deletedCount: number;
  rejections: TranscriptPublishCommitRejection[] | never[];
}

export interface TranscriptPublishCommitSink {
  putBlob(blobHash: string, bytes: Uint8Array): Promise<void>;
  commit(batch: PublisherCommitBatch): Promise<TranscriptPublishCommitResult> | TranscriptPublishCommitResult;
}

export interface OpenTranscriptPublishExtensionApi {
  flushAgent(agentId: string): Promise<"drained" | "dirty" | "disarmed">;
  flush(scope?: "all" | "interactive"): Promise<void>;
  sweepAndFlushAll(): Promise<void>;
  readonly publisher: InstanceType<typeof TranscriptEntryPublisher>;
}

export interface OpenHostExtensionOptions {
  commitSink?: TranscriptPublishCommitSink;
  workerPool?: WorkerPoolRegistry;
  foreverBoxOptions?: OpenForeverBoxOptions;
  inferenceExtension?: HostExtensionDeclaration<"inference", any>;
  createInferenceApi?: (context: HostExtensionStartContext<any>) => any | Promise<any>;
  foreverBoxExtension?: HostExtensionDeclaration<"forever-box", any>;
  createForeverBoxApi?: (context: HostExtensionStartContext<any>) => any | Promise<any>;
  transcriptPublishExtension?: HostExtensionDeclaration<"transcript-publish", any>;
  wrapTurnExecutionProvider?: (
    defaultProvider: TurnExecutionProvider,
    host: SandHostType,
  ) => TurnExecutionProvider;
  acpSteerCoordinator?: AcpSteerCoordinator;
  acpSteerOptions?: AcpSteerCoordinatorOptions;
  internalMcpBridge?: InternalMcpToolBridge;
  internalMcpBridgeOptions?: InternalMcpToolBridgeOptions;
  acpSupervisor?: AcpProcessSupervisor;
  acpSupervisorOptions?: Omit<
    Partial<AcpProcessSupervisorOptions>,
    "cursorScratchDir" | "mcpBridge"
  >;
  routingTurnExecutionOptions?: Omit<
    Partial<RoutingTurnExecutionProviderOptions>,
    "config" | "defaultProvider" | "supervisor" | "mcpBridge" | "steerCoordinator"
  >;
  startHooks?: SandHostStartHooks;
  featureGates?: Record<string, boolean>;
  dynamicConfigs?: Record<string, Record<string, unknown>>;
  transcriptPublishDebounceMs?: number;
  log?: (message: string, level?: "info" | "warn" | "error" | "debug") => void;
}

export {
  AcpSandRunner,
  BaseSandRunnerAdapter,
  RoutingTurnExecutionProvider,
  bindAcpSteerDrainToMcpBridge,
};

export interface BootedOpenSandHost {
  sandHost: SandHostType;
  extensions: StartedHostPluginRegistry;
  environment: SandHostEnvironment;
  offlineBackendUrl: string;
  interceptedBackendRpcs: readonly string[];
  acpSteerCoordinator: AcpSteerCoordinator;
  internalMcpBridge: InternalMcpToolBridge;
  acpSupervisor: AcpProcessSupervisor;
  routingTurnExecutionProvider: RoutingTurnExecutionProvider;
  flushTranscriptPublisher(agentId?: string): Promise<void>;
  shutdown(): Promise<void>;
}

// ============================================================================
// Idempotent In-Process `SandAgentDb` & `SandAgentSessionStore` Mutation Tap
// ============================================================================

type TranscriptMutationEvent =
  | { kind: "entries-upserted"; agentId: string; entries: SandTranscriptEntry[] }
  | { kind: "entry-deleted"; agentId: string; entryId: string; seq?: number }
  | { kind: "conversation-cleared"; agentId: string }
  | { kind: "agent-needs-reindex"; agentId: string }
  | { kind: "agent-removed"; agentId: string };

interface ScopedMutationSubscriber {
  agentsRootDir: string;
  listener: (mutation: TranscriptMutationEvent) => void;
}

const mutationSubscribers = new Set<ScopedMutationSubscriber>();
let mutationTapInstalled = false;

function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function dispatchScopedTranscriptMutation(targetPath: string, mutation: TranscriptMutationEvent): void {
  for (const sub of mutationSubscribers) {
    if (!isPathInsideDir(sub.agentsRootDir, targetPath)) {
      continue;
    }
    try {
      sub.listener(mutation);
    } catch {
      // Never disrupt SQLite commit caller on observer error.
    }
  }
}

function ensureTranscriptMutationTapInstalled(): void {
  if (mutationTapInstalled) {
    return;
  }
  mutationTapInstalled = true;

  const dbProto = SandAgentDb.prototype as SandAgentDbType & Record<string, any>;

  const origAppendEntry = dbProto.appendTranscriptEntry;
  dbProto.appendTranscriptEntry = function patchedAppendTranscriptEntry(
    this: SandAgentDbType & Record<string, any>,
    rawEntry: SandTranscriptEntry,
  ) {
    const outcome = origAppendEntry.call(this, rawEntry);
    if (outcome === "inserted" && mutationSubscribers.size > 0) {
      const stored = this.getEntryById(rawEntry.id) ?? rawEntry;
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "entries-upserted",
        agentId: this.agentDirName,
        entries: [stored],
      });
    }
    return outcome;
  };

  const origAppendEntries = dbProto.appendTranscriptEntries;
  dbProto.appendTranscriptEntries = function patchedAppendTranscriptEntries(
    this: SandAgentDbType & Record<string, any>,
    rawEntries: SandTranscriptEntry[],
  ) {
    const committed = origAppendEntries.call(this, rawEntries);
    if (committed && rawEntries.length > 0 && mutationSubscribers.size > 0) {
      const storedEntries = rawEntries.map((entry) => this.getEntryById(entry.id) ?? entry);
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "entries-upserted",
        agentId: this.agentDirName,
        entries: storedEntries,
      });
    }
    return committed;
  };

  const origUpdateEntry = dbProto.updateTranscriptEntry;
  dbProto.updateTranscriptEntry = function patchedUpdateTranscriptEntry(
    this: SandAgentDbType & Record<string, any>,
    id: string,
    update: (existing: SandTranscriptEntry) => SandTranscriptEntry,
    options?: { durable?: boolean },
  ) {
    const updated = origUpdateEntry.call(this, id, update, options);
    if (updated != null && mutationSubscribers.size > 0) {
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "entries-upserted",
        agentId: this.agentDirName,
        entries: [updated],
      });
    }
    return updated;
  };

  const origDeleteEntry = dbProto.deleteTranscriptEntry;
  dbProto.deleteTranscriptEntry = function patchedDeleteTranscriptEntry(
    this: SandAgentDbType & Record<string, any>,
    id: string,
  ) {
    let preDeleteSeq: number | undefined;
    if (mutationSubscribers.size > 0 && !this.isClosed) {
      try {
        const row = this.statements?.getTranscriptEntrySeq?.get(id);
        if (typeof row?.seq === "number") {
          preDeleteSeq = row.seq;
        }
      } catch {
        // Fallback if internal statement shape is unavailable.
      }
    }
    const deleted = origDeleteEntry.call(this, id);
    if (deleted && mutationSubscribers.size > 0) {
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "entry-deleted",
        agentId: this.agentDirName,
        entryId: id,
        ...(preDeleteSeq !== undefined ? { seq: preDeleteSeq } : {}),
      });
    }
    return deleted;
  };

  const origClearConversation = dbProto.clearConversation;
  dbProto.clearConversation = function patchedClearConversation(
    this: SandAgentDbType & Record<string, any>,
  ) {
    const cleared = origClearConversation.call(this);
    if (cleared && mutationSubscribers.size > 0) {
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "conversation-cleared",
        agentId: this.agentDirName,
      });
    }
    return cleared;
  };

  if (typeof dbProto.appendSpendInitiation === "function") {
    const origAppendSpend = dbProto.appendSpendInitiation;
    dbProto.appendSpendInitiation = function patchedAppendSpendInitiation(
      this: SandAgentDbType & Record<string, any>,
      entry: SandTranscriptEntry,
    ) {
      const ok = origAppendSpend.call(this, entry);
      if (ok && mutationSubscribers.size > 0) {
        dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
          kind: "entries-upserted",
          agentId: this.agentDirName,
          entries: [entry],
        });
      }
      return ok;
    };
  }

  const origRecoverInPlace = dbProto.recoverInPlace;
  dbProto.recoverInPlace = function patchedRecoverInPlace(
    this: SandAgentDbType & Record<string, any>,
    cause: unknown,
  ) {
    const recovered = origRecoverInPlace.call(this, cause);
    if (recovered && mutationSubscribers.size > 0) {
      dispatchScopedTranscriptMutation(this.resolvedDbPath ?? this.dbPath, {
        kind: "agent-needs-reindex",
        agentId: this.agentDirName,
      });
    }
    return recovered;
  };

  const storeProto = SandAgentSessionStore.prototype as Record<string, any>;
  if (typeof storeProto.deleteSession === "function") {
    const origDeleteSession = storeProto.deleteSession;
    storeProto.deleteSession = async function patchedDeleteSession(
      this: Record<string, any>,
      agentId: string,
    ) {
      const rootDir = typeof this.rootDir === "string" ? this.rootDir : "";
      await origDeleteSession.call(this, agentId);
      if (rootDir.length > 0 && mutationSubscribers.size > 0) {
        dispatchScopedTranscriptMutation(path.join(rootDir, agentId), {
          kind: "agent-removed",
          agentId,
        });
      }
    };
  }
}

function subscribeOpenTranscriptMutations(
  agentsRootDir: string,
  listener: (mutation: TranscriptMutationEvent) => void,
): () => void {
  ensureTranscriptMutationTapInstalled();
  const sub: ScopedMutationSubscriber = {
    agentsRootDir: path.resolve(agentsRootDir),
    listener,
  };
  mutationSubscribers.add(sub);
  return () => {
    mutationSubscribers.delete(sub);
  };
}

// ============================================================================
// Pluggable Active Extensions (3): `inference`, `forever-box`, `transcript-publish`
// ============================================================================

export function createNoopResourceAccessor(): ExecutorResourceAccessor {
  return {
    get<T = any>(_resource: ExecutorResourceKey<T>): T {
      return undefined as unknown as T;
    },
  };
}

/**
 * M1 offline `inference` null stub implementing the full `inference` extension API & `.port` contract.
 */
export function createNullInferenceStub(config?: Pick<OpenGrokBotConfig, "openaiModel">) {
  const defaultModelId = config?.openaiModel || "null-inference-stub";
  return {
    isReady: async () => false,
    createWebSearch: (_opts?: unknown) => undefined,
    createWebFetch: (_opts?: unknown) => undefined,
    transcribeAudio: async (_request?: unknown) => ({
      text: "",
      transcriptionTimeMs: 0,
    }),
    previewVoice: async (_request?: unknown) => ({
      audioBase64: "",
      mimeType: "audio/mpeg",
    }),
    port: {
      createSession(
        _onRequestId?: (id: string) => void,
        sessionOpts?: { modelId?: string; modelOverride?: string; [key: string]: unknown },
      ) {
        const modelId = sessionOpts?.modelOverride ?? sessionOpts?.modelId ?? defaultModelId;
        return {
          getExecutor: (state?: PromptMessage[]) =>
            new MockPromptExecutor(() => ({ response: "" }), state),
          getModelId: () => modelId,
        };
      },
      resolvePrivacyMode: async () => false,
      getGeminiVideoAttachedMediaUrlProvider: () => undefined,
      allExternalSendConnectors: () => [] as never[],
      externalSendConnectors: () => [] as never[],
      externalSendFirstPartyTools: () => [] as never[],
      recordPostTurnLabeling: (_args?: unknown) => {},
      recordFollowupLabeling: (_args?: unknown) => {},
      generateTitle: async () => "",
    },
  };
}

/**
 * M1/M2 offline `forever-box` null stub implementing all 12+ `forever-box` & `.box` properties/methods.
 */
export function createNullForeverBoxStub(config?: Pick<OpenGrokBotConfig, "cursorScratchDir">) {
  const terminalsDir = config?.cursorScratchDir
    ? path.join(path.resolve(config.cursorScratchDir), "terminals")
    : path.join(process.cwd(), "terminals");
  const noopResourceAccessor = createNoopResourceAccessor();

  const makeBoxStatus = (input?: { id?: string; agentId?: string } | string) => {
    const agentId =
      typeof input === "string"
        ? input
        : typeof input === "object" && input !== null
          ? String(input.id ?? input.agentId ?? "")
          : "";
    return {
      agentId,
      state: "absent" as const,
      vncUrl: null,
      windows: [] as Array<{ windowIndex: number; vncUrl: string }>,
      imageUpdateAvailable: false,
    };
  };

  const box = {
    isAvailable: async () => false,
    runState: async (_ctx?: SandContext, _agentId?: string) => "absent" as const,
    maxWindows: () => 0,
    listBoxes: () => [] as unknown[],
    subscribe: (_listener: (status: any) => void) => () => {},
    ensureReady: async (_ctx?: SandContext, agentId?: string): Promise<ReadyBoxConnection> => ({
      boxId: "forever-box-disabled",
      agentId: agentId ?? "",
      vncUrl: "",
      remoteAccessor: noopResourceAccessor,
      resourceAccessor: noopResourceAccessor,
      terminalsFolder: terminalsDir,
    }),
    ensureAgentReady: async (_ctx?: SandContext, agentId?: string): Promise<ReadyBoxConnection> => ({
      boxId: "forever-box-disabled",
      agentId: agentId ?? "",
      vncUrl: "",
      remoteAccessor: noopResourceAccessor,
      resourceAccessor: noopResourceAccessor,
      terminalsFolder: terminalsDir,
    }),
    ensureWindow: async (
      _ctx: SandContext,
      _agentId: string,
      windowIndex: number,
      _options?: EnsureWindowOptions,
    ): Promise<SandBoxWindow> => ({
      windowIndex,
      display: `:${windowIndex}`,
      vncUrl: "",
      resourceAccessor: noopResourceAccessor,
    }),
    releaseWindow: async (_ctx?: SandContext, _agentId?: string, _windowIndex?: number) => {},
    releaseAgentWindow: async (_ctx?: SandContext, _agentId?: string) => {},
    hibernate: async (_ctx?: SandContext, _agentId?: string) => {},
    uploadFile: async (
      _ctx: SandContext,
      _agentId: string,
      _boxPath: string,
      _data: Uint8Array,
    ) => {},
    downloadFile: async (
      _ctx: SandContext,
      _agentId: string,
      _boxPath: string,
      _options?: { maxBytes?: number },
    ) => Buffer.alloc(0),
    agentMcpHost: async (_ctx?: SandContext, _agentId?: string) => undefined,
    applyEnvironment: async (_ctx: SandContext, _update: BoxEnvironmentUpdate) => {},
    loadMcpServers: async (_ctx: SandContext, _configJson: string) => ({ servers: [] }),
    mcpResourceAccessor: async (_ctx?: SandContext) => noopResourceAccessor,
    isPreparing: (_agentId?: string) => false,
    getAgentWindowIndex: (_agentId: string): number | undefined => undefined,
    getAssignedWindowIndexes: () => new Map<string, number>(),
    getStatus: (input?: { id?: string; agentId?: string }) => makeBoxStatus(input),
    ensure: async (_ctxOrInput?: unknown, agentId?: string) =>
      makeBoxStatus(
        typeof _ctxOrInput === "object" && _ctxOrInput !== null && "id" in _ctxOrInput
          ? (_ctxOrInput as { id?: string })
          : agentId,
      ),
    describe: () => "forever-box-disabled",
    getTerminalsFolder: () => terminalsDir,
    dispose: async () => {},
  };

  return {
    box,
    diskPressureReminder: {
      enroll(_agentIds?: unknown) {},
      forgetAgent(_agentId?: string) {},
      shouldRemind: () => false,
      claim: (_claim?: unknown) => null,
      commit(_claim?: unknown) {},
      release(_claim?: unknown) {},
    },
    subscribeToDiskPressure: (_listener: (level: string | null) => void) => () => {},
    isAutoUpdateEnabled: () => false,
    diskPressureLevel: () => "normal" as const,
    getStatus: async (input?: { id?: string; agentId?: string }) => makeBoxStatus(input),
    ensure: async (input?: unknown, maybeAgentId?: string) =>
      makeBoxStatus(
        typeof input === "object" && input !== null && ("id" in input || "agentId" in input)
          ? (input as { id?: string; agentId?: string })
          : maybeAgentId,
      ),
    recreate: async (_ctxOrInput?: unknown, _reason?: string) => ({
      started: false,
      reason: "forever-box-disabled",
    }),
    update: async (_input?: unknown) => ({
      started: false,
      reason: "forever-box-disabled",
    }),
    autoUpdateNow: async () => ({
      started: false,
      reason: "forever-box-disabled",
    }),
    setMigrating: (_input?: unknown) => {},
    releaseAgent: async (_agentId: string) => {},
    captureScreenshot: async (_agentId?: string): Promise<Uint8Array | null> => null,
    setBusy: (_isBusy: boolean) => {},
    subscribe: (_listener: (payload: any) => void) => () => {},
  };
}

/**
 * In-process `transcript-publish` extension bypassing `box-store-sync.isEnabled` and wiring
 * `TranscriptEntryPublisher` directly to `TranscriptPublishCommitSink` for all local `SandAgentDb` stores
 * (including `harness: "temporal"` agents and multi-bot group rooms).
 */
export function createOpenTranscriptPublishExtension(
  commitSink?: TranscriptPublishCommitSink,
  options?: { scratchDir?: string; debounceMs?: number },
): HostExtensionDeclaration<"transcript-publish", OpenTranscriptPublishExtensionApi> {
  const sink: TranscriptPublishCommitSink = commitSink ?? {
    putBlob: async () => {},
    commit: async (batch) => ({
      committedCount: batch.entries.length,
      deletedCount: batch.deletes.length,
      rejections: [],
    }),
  };
  const debounceMs = Math.max(1, options?.debounceMs ?? 15);

  return defineHostExtension({
    id: HostExtensions.TranscriptPublish,
    dependencies: [HostExtensions.Auth, HostExtensions.BoxStoreSync, HostExtensions.Telemetry],
    start: (context): OpenTranscriptPublishExtensionApi => {
      const scratchRoot = path.resolve(
        options?.scratchDir ??
          context.host.environment.cursorDataDir ??
          process.env.SAND_DATA_ROOT ??
          path.join(process.cwd(), "data", "cursor-scratch"),
      );
      const agentsRootDir = path.join(scratchRoot, "agents");
      const ledgerDir = path.join(scratchRoot, "transcript-publish");
      fs.mkdirSync(agentsRootDir, { recursive: true });
      fs.mkdirSync(ledgerDir, { recursive: true });

      const agentsRootFileUrlPrefix = `${pathToFileURL(agentsRootDir).href.replace(/\/+$/, "")}/`;
      const agentsRootPosixPrefix = `${agentsRootDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
      const rewriteAttachmentUrlsToBoxVisible = (bytes: Uint8Array): Uint8Array => {
        if (!bytes || bytes.byteLength === 0) {
          return bytes;
        }
        const text = Buffer.from(bytes).toString("utf8");
        if (
          (!text.includes("/attachments/") && !text.includes("/assets/")) ||
          (!text.includes(agentsRootFileUrlPrefix) && !text.includes(agentsRootPosixPrefix))
        ) {
          return bytes;
        }
        const rewritten = text
          .replaceAll(agentsRootFileUrlPrefix, "file:///home/box/agent-data/agents/")
          .replaceAll(agentsRootPosixPrefix, "/home/box/agent-data/agents/");
        return rewritten === text ? bytes : new Uint8Array(Buffer.from(rewritten, "utf8"));
      };

      const publisher = new TranscriptEntryPublisher({
        agentsRootDir,
        ledgerDir,
        // Critical: in OpenGrokBotService Host-A mode, ALL local `SandAgentDb` directories
        // (including `"temporal"` agents and group rooms) publish to the authoritative commitSink.
        isTemporalAgent: (_agentId: string) => false,
        putBlob: async (blobHash: string, bytes: Uint8Array) => {
          await sink.putBlob(blobHash, rewriteAttachmentUrlsToBoxVisible(bytes));
        },
        commit: async (batch: PublisherCommitBatch) => {
          const normalizedBatch: PublisherCommitBatch = {
            ...batch,
            entries: batch.entries.map((entry) =>
              entry.body && entry.body.byteLength > 0
                ? { ...entry, body: rewriteAttachmentUrlsToBoxVisible(entry.body) }
                : entry,
            ),
          };
          const result = await sink.commit(normalizedBatch);
          return {
            committedCount: result?.committedCount ?? batch.entries.length,
            deletedCount: result?.deletedCount ?? batch.deletes.length,
            rejections: result?.rejections ?? [],
          };
        },
        report: (level: string, metadata: Record<string, unknown>) => {
          context.deps.telemetry?.logs?.reportTranscriptPublish?.(level, metadata);
        },
      });

      let stopped = false;
      let timer: NodeJS.Timeout | undefined;

      const scheduleFlush = () => {
        if (stopped || timer !== undefined) {
          return;
        }
        timer = setTimeout(() => {
          timer = undefined;
          if (!stopped) {
            void publisher.flush("all");
          }
        }, debounceMs);
        timer.unref?.();
      };

      const unsubscribeMutations = subscribeOpenTranscriptMutations(agentsRootDir, (mutation) => {
        if (stopped) {
          return;
        }
        publisher.applyMutation(mutation);
        scheduleFlush();
      });

      void publisher.sweepAllAgents().then((count: number) => {
        if (!stopped && count > 0) {
          scheduleFlush();
        }
      });

      context.onStop(async () => {
        stopped = true;
        unsubscribeMutations();
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        await publisher.flush("all");
      });

      return {
        publisher,
        flushAgent: async (agentId: string) => {
          if (stopped) {
            return "disarmed";
          }
          const drained = await publisher.flushAgent(agentId);
          return drained ? "drained" : "dirty";
        },
        flush: async (scope: "all" | "interactive" = "all") => {
          if (stopped) {
            return;
          }
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          await publisher.flush(scope);
        },
        sweepAndFlushAll: async () => {
          if (stopped) {
            return;
          }
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          await publisher.sweepAllAgents();
          await publisher.flush("all");
        },
      };
    },
  });
}

// ============================================================================
// 37 Safe Offline Local / Cloud Contract Stubs
// ============================================================================

function buildOfflineLocalJwt(scratchDir: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const subHash = crypto.createHash("sha256").update(scratchDir).digest("hex").slice(0, 16);
  const payload = Buffer.from(
    JSON.stringify({
      sub: `auth0|ogbs-local-${subHash}`,
      iss: "https://ogbs.local/",
      aud: "ogbs-local",
      iat: 1735689600,
      exp: 4102444800,
    }),
  ).toString("base64url");
  return `${header}.${payload}.ogbs-offline-signature`;
}

function createSafeCallableBag<T extends Record<string, any>>(explicit: T): T {
  return new Proxy(explicit, {
    get(target, prop, receiver) {
      if (prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === "symbol" || prop === "then") {
        return undefined;
      }
      return () => undefined;
    },
  });
}

function stampProfileTemporalIfLocalAgent(agentsRootDir: string, agentId: string): void {
  try {
    const agentDir = path.join(agentsRootDir, agentId);
    const groupPath = path.join(agentDir, "group.json");
    if (fs.existsSync(groupPath)) {
      return;
    }
    const profilePath = path.join(agentDir, "profile.json");
    if (!fs.existsSync(profilePath)) {
      return;
    }
    const raw = JSON.parse(fs.readFileSync(profilePath, "utf8")) as Record<string, unknown>;
    let changed = false;
    if (raw.harness == null) {
      raw.harness = "temporal";
      changed = true;
    }
    if (raw.serverId == null) {
      raw.serverId = agentId;
      changed = true;
    }
    if (changed) {
      fs.writeFileSync(profilePath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
    }
  } catch {
    // Non-fatal best-effort metadata stamp.
  }
}

function buildOfflineStubDeclarations(
  config: OpenGrokBotConfig,
  origById: ReadonlyMap<string, HostExtensionDeclaration>,
  options?: OpenHostExtensionOptions,
): Map<HostExtensionId, HostExtensionDeclaration> {
  const scratchDir = path.resolve(config.cursorScratchDir);
  const agentsRootDir = path.join(scratchDir, "agents");
  const terminalsDir = path.join(scratchDir, "terminals");
  const localJwt = buildOfflineLocalJwt(scratchDir);
  const localMachineId = crypto.createHash("sha256").update(`machine:${scratchDir}`).digest("hex");
  const noopResourceAccessor = createNoopResourceAccessor();

  const featureGates: Record<string, boolean> = {
    grok_bot_box_harness_turns_blocked: false,
    sand_notify_bus: false,
    sand_notify_safety_poll: false,
    sand_memory_dreaming: false,
    sand_anonymized_egress_telemetry: false,
    ...(options?.featureGates ?? {}),
  };
  const dynamicConfigs: Record<string, Record<string, unknown>> = {
    ...(options?.dynamicConfigs ?? {}),
  };

  const depsOf = (id: HostExtensionId): readonly string[] => {
    const orig = origById.get(id);
    if (!orig) {
      throw new Error(`Missing original HostExtension declaration for "${id}"`);
    }
    return orig.dependencies;
  };

  const stubs = new Map<HostExtensionId, HostExtensionDeclaration>();
  const register = <TId extends HostExtensionId, TApi>(
    id: TId,
    start: (context: HostExtensionStartContext<any>) => TApi | Promise<TApi>,
  ) => {
    stubs.set(
      id,
      defineHostExtension({
        id,
        dependencies: depsOf(id),
        start,
      }),
    );
  };

  // 1. auth — non-null valid local JWT so TurnExecutionRegistry & settings scope checks succeed offline
  register(HostExtensions.Auth, (context) => {
    context.deps.settings?.setSelectedTeamScopeSource?.(() => "ogbs-local-account");
    return {
      getAccessToken: async (_opts?: unknown) => localJwt,
      getGrokBotToken: async (_opts?: unknown) => localJwt,
      getBestEffortAccessToken: async () => localJwt,
      peekAccessToken: () => localJwt,
      getTeamId: () => undefined,
      getLastRenewalEvent: () => ({ outcome: "renewed" as const, isFirstCredential: true }),
      getMachineId: async () => localMachineId,
      subscribeToRenewal: (_listener: (event: any) => void) => () => {},
      getUserFullName: () => "Local User",
    };
  });

  // 2. experiments — static offline feature gates & dynamic configs (zero Statsig network traffic)
  register(HostExtensions.Experiments, () => {
    const checkGate = (name: string) => Boolean(featureGates[name] ?? false);
    return {
      checkFeatureGate: (name: string, _opts?: unknown) => checkGate(name),
      getFeatureGateProperty: (name: string) => ({
        get: () => checkGate(name),
        subscribe: (_listener: (value: boolean) => void) => () => {},
      }),
      checkGate: (name: string, _opts?: unknown) => checkGate(name),
      getDynamicConfig: (name: string, _opts?: unknown) => ({ ...(dynamicConfigs[name] ?? {}) }),
      flushExposureLog: async () => {},
      subscribe: (_listener: () => void) => () => {},
      pinGateOnAuthenticatedBootstrap: (name: string, pin: (isEnabled: boolean) => void) => {
        pin(checkGate(name));
      },
      hasHydratedStatsigUserId: () => true,
      waitForHydratedStatsigUserId: async (_timeoutMs?: number) => true,
      hasAuthenticatedStatsigBootstrap: () => true,
      offerSendToUserConcise: () => false,
      offerReactionsPromptDedupe: () => false,
      offerUpdateStateSplit: () => false,
      offerSkipSubagentMemoryExtraction: () => false,
      offerVoiceSkill: () => false,
      offerTaskSubagentRoster: () => false,
      getConfiguredDefaultModel: () => config.openaiModel,
      getConfiguredAutomationsModel: () => config.openaiModel,
      getComputerUseModelOverride: () => undefined,
      isSparsePluginClonesEnabled: () => false,
      isBrowserFingerprintSpoofEnabled: () => false,
      isEnableSpoofGpuEnabled: () => false,
      isWebBotAuthSigningEnabled: () => false,
      isWebBotAuthXhrFetchSigningEnabled: () => false,
      isWebBotAuthIframeSigningEnabled: () => false,
    };
  });

  // 3. telemetry — structured local logger without console hijacking or network shipping
  register(HostExtensions.Telemetry, () => {
    const logs = createSafeCallableBag({
      reportHostLog: (level: "info" | "warn" | "error" | "debug", line: string) => {
        options?.log?.(line, level);
      },
      reportBoxBootStageConfirmed: async (_report: unknown) => true,
      dispose: async () => {},
    });
    const brain = createSafeCallableBag({
      reportHostLog: (level: "info" | "warn" | "error" | "debug", line: string) => {
        options?.log?.(line, level);
      },
      reportBoxBootStageConfirmed: async (_report: unknown) => true,
      startTurn: (_start?: unknown) => ({
        noteRetry(_report?: unknown) {},
        setModel(_modelId?: string) {},
        setRequestId(_requestId?: string) {},
        finalize(_outcome?: string, _err?: unknown, _detail?: unknown) {},
      }),
    });
    const analytics = createSafeCallableBag({
      activate: () => {},
      markActive: (_reason?: string) => {},
      trackEvent: (_name: string, _props?: Record<string, unknown>) => {},
      setEgressIpHash: (_hash?: string) => {},
      setHostBundleIdentity: (_identity?: unknown) => {},
      dispose: async () => {},
    });
    const metrics = createSafeCallableBag({
      push: (_metric?: unknown) => {},
      map: () => metrics,
      tokenMinted: () => {},
      tokenRefreshUnauthorized: () => {},
      dispose: async () => {},
    });

    return {
      logs,
      brain,
      analytics,
      metrics,
      createHostLifecycleProgress: (_startedAt?: number) => ({
        complete: (_info?: unknown) => {},
        fail: (_error?: unknown) => {},
        dispose: () => {},
      }),
      setHostBundleIdentity: async (_identity: unknown) => {},
      setHttpProxyName: async (rawName: string | null) => ({
        applied: rawName ?? null,
        persisted: false,
      }),
      egressRoute: () => "direct",
      flushTracing: async () => {},
      flushForFatalExit: async () => {},
      reportMessageSent: (_report: unknown) => {},
    };
  });

  // 4. agent-identity — offline local identity stamper (`harness: "temporal"`, zero cloud RPCs)
  register(HostExtensions.AgentIdentity, (context) => ({
    isWriteEnabled: async () => false,
    getHarnessMigrationCoverage: async () => "complete" as const,
    ensureServerBacked: async (agentId: string) => {
      stampProfileTemporalIfLocalAgent(agentsRootDir, agentId);
      return {
        agentId,
        serverId: agentId,
        harness: "temporal" as const,
      };
    },
    ensureServerRoomMembers: async (agentIds: readonly string[]) =>
      agentIds.map((agentId) => {
        stampProfileTemporalIfLocalAgent(agentsRootDir, agentId);
        return { agentId, serverId: agentId };
      }),
    createRemoteAgentFirst: async (
      fields: Record<string, unknown>,
      createOpts?: { harness?: string; agentId?: string; avatarDataUrl?: string },
    ) => {
      const agentId = createOpts?.agentId ?? crypto.randomUUID();
      return {
        agentId,
        serverId: agentId,
        harness: (createOpts?.harness ?? "temporal") as "temporal" | "box",
        avatarShape: typeof fields.avatarShape === "string" ? fields.avatarShape : "",
        avatarColor: typeof fields.avatarColor === "string" ? fields.avatarColor : "",
      };
    },
    createAgentFromTemplate: async () => {
      throw new Error("Template import is disabled in offline self-hosted mode");
    },
    noteAgentImported: (_agent: unknown) => {},
    rollbackRemoteAgent: (_args: unknown) => {},
    noteAgentMinted: (agentId: string, _createIntent?: string) => {
      stampProfileTemporalIfLocalAgent(agentsRootDir, agentId);
    },
    deleteAgents: async (agentIds: string[]) => {
      const local = await context.deps.transcript.deleteAgents(agentIds);
      return {
        deletedIds: [...agentIds],
        refusedIds: [] as string[],
        failedIds: [] as string[],
        local,
      };
    },
    flushPendingEdits: async () => {},
    reconcileNow: async () => true,
    adoptServerAgent: async (_wire: unknown) => "adopted" as const,
    adoptServerAgentById: async (agentId: string) =>
      context.deps.session.store.agentDirExists(agentId) ? ("local" as const) : ("missing" as const),
    expectLocalEdit: async <T>(_agentId: string, writeFn: () => T | Promise<T>): Promise<T> =>
      await writeFn(),
    clearGeneratedRoomNameStamps: async (_rooms?: unknown) => ({ clearedCount: 0 }),
    reconcileBeforeStartupResume: async (_signal?: AbortSignal) => ({ reconciled: true }),
    reconcileBeforeResume: async (_signal?: AbortSignal) => ({ reconciled: true }),
  }));

  // 5. local-exec — disabled Host-A local exec with valid empty ensureReady() connection & bridge methods
  register(HostExtensions.LocalExec, () => {
    fs.mkdirSync(terminalsDir, { recursive: true });
    const box = {
      isAvailable: async () => false,
      runState: async (_ctx?: SandContext, _agentId?: string) => "absent" as const,
      describe: () => "local-exec-disabled",
      getTerminalsFolder: () => terminalsDir,
      ensureReady: async (_ctx?: SandContext, _agentId?: string) => ({
        remoteAccessor: noopResourceAccessor,
        resourceAccessor: noopResourceAccessor,
        vncUrl: "",
        terminalsFolder: terminalsDir,
      }),
      hibernate: async (_ctx?: SandContext, _agentId?: string) => {},
      listBoxes: async () => [] as unknown[],
      routeFor: (_agentId: string) => undefined,
      uploadFile: async (
        _ctx: SandContext,
        _agentId: string,
        _boxPath: string,
        _data: Uint8Array,
      ) => {},
      downloadFile: async (_ctx: SandContext, _agentId: string, _boxPath: string) =>
        Buffer.alloc(0),
    };
    return {
      box,
      userComputers: {
        list: () => [] as Array<{ id: string; label: string; kind: string }>,
        resolve: (_id?: string, _scope?: unknown) => undefined,
      },
      registerProvider: (_send: unknown) => () => {},
      submitResponses: (_batch: unknown) => {},
      checkLiveComputerForAsk: (_agentId?: string) => false,
      runMessagesOp: async () => ({ ok: false, error: "local-exec-disabled" }),
    };
  });

  // 6. local-tool-permission
  register(HostExtensions.LocalToolPermission, () => ({
    subscribe: (_listener: (event: any) => void) => () => {},
    bindAskSurfaces: (_provider: (agentId: string) => boolean) => {},
    bindLiveComputerCheck: (_provider: (agentId: string) => boolean) => {},
    forgetAgent: (_agentId: string) => {},
    sweepStrandedCards: async (_opts?: unknown) => {},
    resolveAsk: async (_args: unknown) => {},
    getPendingRequestById: (_id: string) => undefined,
    checkPermission: async () => ({ allowed: false, reason: "local-tool-permission-disabled" }),
    requestPermission: async () => ({ status: "denied" as const }),
    beginTurn(_conversationId?: string) {},
    endTurn(_conversationId?: string) {},
    directionEpoch: (_conversationId?: string) => 0,
  }));

  // 7. managed-setup
  register(HostExtensions.ManagedSetup, () => ({
    dispose: () => {},
    skillsCatalog: async () => [] as unknown[],
    ensureManagedSkill: async (_id: string) => null,
    resolveTeamRules: async () => [] as string[],
  }));

  // 8. messages-grants
  register(HostExtensions.MessagesGrants, () => ({
    openRequest: () => undefined,
    subscribe: (_listener: (payload: any) => void) => () => {},
    request: async (_ask: unknown) => ({ kind: "denied" as const }),
    begin: async (_args: unknown) => ({ kind: "settled" as const, via: "resolved" as const }),
    awaitAsk: async (_args: unknown) => ({ kind: "settled" as const, via: "resolved" as const }),
    cancel: async (_requestId: string) => {},
    resolve: (_askId: string) => {},
  }));

  // 9. browser-ua
  register(HostExtensions.BrowserUa, () => ({}));

  // 10. cookie-origin-approval
  register(HostExtensions.CookieOriginApproval, () => ({
    request: async (_args: unknown) => ({ approved: false, origins: [] }),
    beginRequest: async (_args: unknown) => ({ requestId: "offline-cookie-req", status: "denied" }),
    awaitRequest: async (_args: unknown) => ({ approved: false, origins: [] }),
    cancelRequest: async (_args: unknown) => {},
    registerProvider: (_send: unknown) => () => {},
    submitResponses: (_batch: unknown) => {},
  }));

  // 11. chrome-cookie-import
  register(HostExtensions.ChromeCookieImport, () => ({
    inject: async (_cookies: unknown) => ({ imported: 0 }),
  }));

  // 12. box-store-sync — strictly disabled so Host-A `/workspace` & `~/.cursor` are never scanned
  register(HostExtensions.BoxStoreSync, () => ({
    isEnabled: false,
    isV2Enabled: false,
    getStoreId: async () => undefined,
    forgetAgent: async (_agentId: string) => {},
    scheduleStoreDbSnapshot: (_agentId: string) => {},
    getBoxStoreStatus: async () => ({ isEnabled: false, status: "disabled" as const }),
    snapshotBoxStoreNow: async () => ({ status: "disabled" as const }),
    clearBoxStoreNow: async () => ({ status: "disabled" as const }),
    objectStoreProvider: {
      forStore: (_storeId?: string) => ({
        put: async () => {},
        get: async () => null,
        list: async () => [] as string[],
        delete: async () => {},
      }),
    },
  }));

  // 13. user-skills-cache
  register(HostExtensions.UserSkillsCache, () => ({
    notifyChanged: () => {},
    flush: async () => {},
  }));

  // 14. feedback
  register(HostExtensions.Feedback, () => ({
    voteFeedback: async (_args: unknown) => {},
    submitProductFeedback: async (_args: unknown) => {},
  }));

  // 15. action-audit
  register(HostExtensions.ActionAudit, () => ({
    record: (_record: unknown) => {},
  }));

  // 16. wallpaper
  register(HostExtensions.Wallpaper, () => ({
    isEnabled: false,
  }));

  // 17. box-timezone
  register(HostExtensions.BoxTimezone, () => ({
    isEnabled: false,
  }));

  // 18. credential-fill
  register(HostExtensions.CredentialFill, () => ({}));

  // 19. credential-provider
  register(HostExtensions.CredentialProvider, () => ({
    accessForAgentWindow: (_agentId: string) => undefined,
    status: undefined,
    broker: undefined,
    agentToolLease: undefined,
    remoteAgentHolds: {
      acquire: (_agentId?: string) => () => {},
      hasHold: (_agentId?: string) => false,
    },
    requestAutoFill: async (_args: unknown) => ({
      filled: false,
      detail: "credential-provider-disabled",
    }),
    resolveBrowserCredentialTarget: async (_args: unknown) => undefined,
    fillBrowserCredential: async (_args: unknown) => ({
      filled: false,
      detail: "credential-provider-disabled",
    }),
    fillBrowserPasswordStep: async (_args: unknown) => ({
      filled: false,
      detail: "credential-provider-disabled",
      retryable: false,
    }),
    fillBrowserOneTimeCode: async (_args: unknown) => ({
      filled: false,
      detail: "credential-provider-disabled",
    }),
  }));

  // 20. remote-agent-messaging
  register(HostExtensions.RemoteAgentMessaging, () => ({
    isEnabled: () => false,
    sendToRemoteAgent: async (_send: unknown) => ({ delivered: false, target: null }),
    runTemporalMemberTurn: async (_args: unknown) => ({
      outcome: "cancelled" as const,
      messages: [] as unknown[],
    }),
    deliverTemporalMemberTurnResult: (_args: unknown) => "rejected" as const,
    cancelTemporalMemberTurns: (_args: unknown) => {},
    deliverServerRoomMemberTurnResult: async (_args: unknown) => "unreachable" as const,
  }));

  // 21. box-lifecycle
  register(HostExtensions.BoxLifecycle, () => ({
    checkImageUpdateAvailable: async () => false,
    recreateInBox: async (_opts?: unknown) => ({ started: false, reason: "offline" }),
    reportHostState: async (_state: unknown) => {},
  }));

  // 22. codebase-telemetry
  register(HostExtensions.CodebaseTelemetry, () => ({
    flushPendingUploads: async () => {},
    markAgentRequestStarted: (_agentId?: string) => {},
    markAgentRequestEnded: (_agentId?: string) => {},
  }));

  // 23. notify-bus
  register(HostExtensions.NotifyBus, () => ({
    onNotify: (_topic: string, _handler: () => void) => () => {},
    isConnected: () => false,
    isSafetyPollEnabled: () => false,
  }));

  // 24. team-admin-policy
  register(HostExtensions.TeamAdminPolicy, () => ({
    isCloudAgentsDisabled: () => true,
    isAutoReviewEnforced: () => false,
    isAgentEmailAllowed: () => false,
    prefetch: () => {},
    waitForPolicy: async (_timeoutMs?: number) => true,
    invalidate: () => {},
    dispose: () => {},
  }));

  // 25. source-map
  register(HostExtensions.SourceMap, () => ({
    getOrCreate: async (_agentId: string) => ({
      entries: {},
      get: () => undefined,
      set: () => {},
      save: async () => {},
    }),
    read: async (_agentId: string) => null,
  }));

  // 26. host-upgrade
  register(HostExtensions.HostUpgrade, () => ({
    resolveHostBundleIdentityVersion: async (fallback?: string) => fallback ?? "e4c9fc7",
    startSharedUpdateWatch: (_opts?: unknown) => {},
    activateAfterHostIdentityReady: () => {},
    getVersionState: () => ({ hostVersion: "e4c9fc7", hostUpdateAvailable: false }),
    prepareForUpgrade: async () => ({ ready: true }),
    updateHostNow: async () => ({ ok: false, reason: "offline" }),
    readAppliedUpgradeOperation: async () => null,
    retainAppliedUpgradeOperation: async (_operation: unknown) => {},
    releaseAppliedUpgradeOperation: async (_operationId: string) => {},
  }));

  // 27. resume-ownership
  register(HostExtensions.ResumeOwnership, (context) => ({
    resumeAtStartup: async () => {
      context.deps[HostExtensions.TurnExecution]?.setLocalWorkAllowed?.(true);
    },
    prepareForRecreate: async () => {},
    resumeAfterRecreate: async (_args?: unknown) => {},
    getSettledHostWindow: () => null,
    stop: async () => {},
  }));

  // 28. server-agent-proxy
  register(HostExtensions.ServerAgentProxy, () => ({
    bindGatewayEvents: (_emit: (payload: any) => void) => {},
    bindRunStateChanged: (_notify: (agentId: string) => void) => {},
    activityOverlayFor: (_agentId: string) => null,
    noteEventStreamListeners: (_count: number) => {},
    isProxiedAgent: (_agentId: string) => false,
    relayVoiceCallNudge: async () => ({ status: "unavailable" as const }),
    publishVoiceCallReceipt: async (_record: unknown) => {},
    openAgentTail: async () => ({ entries: [] }),
    getAgentTranscriptTail: async () => ({ entries: [] }),
    createRoom: async () => ({ status: "unimplemented" as const }),
    setRoomMembers: async () => ({ status: "unimplemented" as const }),
    setAgentHidden: async () => ({ status: "unimplemented" as const }),
    refreshRoster: () => {},
    dispose: () => {},
  }));

  // 29. teach-recording
  register(HostExtensions.TeachRecording, () => ({
    subscribe: (_listener: (payload: any) => void) => () => {},
    getStatus: () => ({ state: "idle" as const }),
    start: async () => ({ started: false, reason: "teach-recording-disabled" }),
    stop: async () => ({ stopped: false }),
  }));

  // 30. cloud-agents
  register(HostExtensions.CloudAgents, () => ({
    isDisabledByTeamAdmin: () => true,
    launchedIds: new Set<string>(),
    canvasCursorAgentIds: new Set<string>(),
    hiddenCursorAgentCardIds: new Set<string>(),
    updates: {
      subscribe: (_listener: (payload: any) => void) => () => {},
      noteConsumers: (_count: number) => {},
    },
    artifacts: {
      syncPlanned: async () => ({ synced: [] as unknown[] }),
    },
    publishProposals: {
      get: (_id?: string) => undefined,
      resolve: async () => {},
    },
    get: async (_bcId: string) => undefined,
    getInfo: async (_bcId: string) => undefined,
    getConversation: async (_bcId: string) => ({ messages: [] as unknown[] }),
    list: async () => [] as unknown[],
    awaitCompletion: async (_bcId: string, _opts?: unknown) => ({
      status: "cancelled" as const,
      name: "",
      text: "",
    }),
    cancel: async (_bcId: string) => {},
  }));

  // 31. email
  register(HostExtensions.Email, () => {
    const emailApi = {
      listInboxes: async () => [] as unknown[],
      createInbox: async () => {
        throw new Error("Agent email is disabled in offline mode");
      },
      searchThreads: async () => [] as unknown[],
      readThread: async () => null,
      readAttachment: async () => null,
      describeAttachments: async () => [] as unknown[],
      send: async () => {
        throw new Error("Agent email is disabled in offline mode");
      },
    };
    return {
      isEnabled: () => false,
      email: emailApi,
      ...emailApi,
    };
  });

  // 32. cycle-usage
  register(HostExtensions.CycleUsage, () => ({
    getCycleUsage: async () => null,
  }));

  // 33. bot-template-share
  register(HostExtensions.BotTemplateShare, () => ({
    publish: async (_args: unknown) => {
      throw new Error("Bot template sharing is disabled in offline mode");
    },
    getVersion: async (_args: unknown) => {
      throw new Error("Bot template sharing is disabled in offline mode");
    },
    getForSourceAgent: async (_args: unknown) => null,
    getExportPolicy: async () => undefined,
    delete: async (_args: unknown) => {},
    setVisibility: async (_args: unknown) => {},
  }));

  // 34. notifications
  register(HostExtensions.Notifications, () => ({}));

  // 35. orbit
  register(HostExtensions.Orbit, () => ({}));

  // 36. webauthn-proxy
  register(HostExtensions.WebauthnProxy, () => ({
    requestCeremony: async (_ceremony: unknown) => ({ ok: false, reason: "webauthn-disabled" }),
    registerProvider: (_send: unknown) => () => {},
    submitResponses: (_batch: unknown) => {},
    applyEnablement: async (_enabled: boolean) => {},
  }));

  // 37. working-state-export
  register(HostExtensions.WorkingStateExport, () => ({
    exportAgent: async (_agentId: string, _limits?: unknown) => ({
      outcome: "skipped" as const,
      reason: "offline",
    }),
    readClientStateSeed: async () => null,
    scheduleWarm: (_agentId: string) => {},
  }));

  return stubs;
}

// ============================================================================
// Complete 55-Plugin `OpenHostExtensionRegistry` Builder
// ============================================================================

export function createOpenHostExtensionRegistry(
  config: OpenGrokBotConfig,
  options?: OpenHostExtensionOptions,
): readonly HostExtensionDeclaration[] {
  const origById = new Map<string, HostExtensionDeclaration>(
    hostExtensionRegistry.map((decl) => [decl.id, decl]),
  );

  const retainedSet = new Set<string>(RETAINED_ACTIVE_EXTENSION_IDS);
  const stubsById = buildOfflineStubDeclarations(config, origById, options);

  const inferenceDecl: HostExtensionDeclaration =
    options?.inferenceExtension ??
    defineHostExtension({
      id: HostExtensions.Inference,
      dependencies: origById.get(HostExtensions.Inference)!.dependencies,
      start: (context) =>
        options?.createInferenceApi
          ? options.createInferenceApi(context)
          : config.inferenceProvider === "openai-chat" || isOpenAIInferenceConfigured(config)
            ? createOpenHostInference(config)
            : createNullInferenceStub(config),
    });

  const foreverBoxDecl: HostExtensionDeclaration =
    options?.foreverBoxExtension ??
    (options?.createForeverBoxApi
      ? defineHostExtension({
          id: HostExtensions.ForeverBox,
          dependencies: origById.get(HostExtensions.ForeverBox)!.dependencies,
          start: (context) => options.createForeverBoxApi!(context),
        })
      : options?.workerPool?.isEnabled()
        ? createOpenForeverBoxExtension(options.workerPool, options.foreverBoxOptions)
        : defineHostExtension({
            id: HostExtensions.ForeverBox,
            dependencies: origById.get(HostExtensions.ForeverBox)!.dependencies,
            start: () => createNullForeverBoxStub(config),
          }));

  const transcriptPublishDecl: HostExtensionDeclaration =
    options?.transcriptPublishExtension ??
    createOpenTranscriptPublishExtension(options?.commitSink, {
      scratchDir: config.cursorScratchDir,
      debounceMs: options?.transcriptPublishDebounceMs,
    });

  const declarations: HostExtensionDeclaration[] = [];

  for (const orig of hostExtensionRegistry) {
    const id = orig.id as HostExtensionId;
    if (retainedSet.has(id)) {
      declarations.push(orig);
    } else if (id === HostExtensions.Inference) {
      declarations.push(inferenceDecl);
    } else if (id === HostExtensions.ForeverBox) {
      declarations.push(foreverBoxDecl);
    } else if (id === HostExtensions.TranscriptPublish) {
      declarations.push(transcriptPublishDecl);
    } else {
      const stub = stubsById.get(id);
      if (!stub) {
        throw new Error(`OpenHostExtensionRegistry missing declaration for "${id}"`);
      }
      declarations.push(stub);
    }
  }

  if (declarations.length !== ALL_HOST_EXTENSION_IDS.length) {
    throw new Error(
      `OpenHostExtensionRegistry size mismatch: expected ${ALL_HOST_EXTENSION_IDS.length}, got ${declarations.length}`,
    );
  }

  // Eagerly verify topological ordering & absence of missing/cyclic edges.
  resolveHostExtensionBootOrder(declarations);
  return Object.freeze(declarations);
}

// ============================================================================
// Offline Loopback Backend Sink & Strict `SandHostEnvironment` Builder
// ============================================================================

interface OfflineBackendServerHandle {
  url: string;
  interceptedRpcs: string[];
  close(): Promise<void>;
}

async function startOfflineBackendSink(): Promise<OfflineBackendServerHandle> {
  const interceptedRpcs: string[] = [];
  // Connect EndStreamResponse frame: flags=0x02 (end-of-stream), length=2, JSON `{}`
  const connectEndStreamFrame = Buffer.from([0x02, 0x00, 0x00, 0x00, 0x02, 0x7b, 0x7d]);

  for (let attempt = 0; attempt < 8; attempt++) {
    const server = http.createServer((req, res) => {
      interceptedRpcs.push(`${req.method ?? "POST"} ${req.url ?? "/"}`);
      req.resume();
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (contentType.includes("application/connect+")) {
        res.writeHead(200, {
          "content-type": contentType.split(";")[0] || "application/connect+proto",
          "content-length": String(connectEndStreamFrame.byteLength),
        });
        res.end(connectEndStreamFrame);
        return;
      }
      if (contentType.includes("json")) {
        const body = Buffer.from("{}", "utf8");
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
        });
        res.end(body);
        return;
      }
      // Valid empty proto3 binary message (`0` bytes -> all proto3 default fields).
      res.writeHead(200, {
        "content-type": "application/proto",
        "content-length": "0",
      });
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();

    const addr = server.address() as AddressInfo;
    if (RESERVED_HOST_PORTS.has(addr.port)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }

    return {
      url: `http://127.0.0.1:${addr.port}`,
      interceptedRpcs,
      close: async () => {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Failed to bind an unreserved ephemeral loopback port for offline backend sink");
}

export function createOfflineSandHostEnvironment(
  config: OpenGrokBotConfig,
  offlineBackendUrl: string,
): SandHostEnvironment {
  const scratchDir = path.resolve(config.cursorScratchDir);
  const isolatedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: scratchDir,
    TMPDIR: path.join(scratchDir, "tmp"),
    SAND_HOST_IN_BOX: "0",
    SAND_DATA_ROOT: scratchDir,
    CURSOR_DATA_DIR: scratchDir,
    CURSOR_SANDBOX_POLICY_DIR: path.join(scratchDir, "sandbox-policies"),
    SAND_BACKEND_URL: offlineBackendUrl,
    CURSOR_API_BASE_URL: offlineBackendUrl,
    CURSOR_ORIGIN_BACKEND_URL: offlineBackendUrl,
    SAND_DISABLE_TELEMETRY: "1",
    SAND_DISABLE_ANALYTICS: "1",
    SAND_BOX_AUTO_UPDATE: "0",
    SAND_BOX_STORE_PACKS: "0",
    SAND_STATE_S3_BACKSTOP: "0",
    SAND_BOX_LOG_SHIP_DISABLED: "1",
    SAND_SUPERVISOR_DESKTOP_HEALTH_PATH: path.join(scratchDir, "desktop-health.json"),
  };

  const base = readSandHostEnvironment(isolatedEnv);
  return {
    ...base,
    inBox: false,
    sessionBox: false,
    packaged: false,
    cursorDataDir: scratchDir,
    telemetryDisabled: true,
    analyticsOptedOut: true,
    boxAutoUpdateOptedOut: true,
    egressTunnelEnabled: false,
    desktopHealthPath: path.join(scratchDir, "desktop-health.json"),
    backend: {
      backendUrl: offlineBackendUrl,
      originBackendUrl: offlineBackendUrl,
      authClientId: "ogbs-offline-client",
      clientVersion: "1.17.0-ogbs",
      boxNamespace: "ogbs-local",
      clientOS: process.platform,
    },
    boxBoot: {
      id: undefined,
      startedAtMs: Number.NaN,
    },
    boxStore: {
      ...(typeof base.boxStore === "object" && base.boxStore !== null ? base.boxStore : {}),
      syncEnabled: false,
      hibernateHookEnabled: false,
      copyInEnabled: false,
      packBuildEnabled: false,
      stateBackstopEnabled: false,
      logShippingEnabled: false,
    },
    childProcessEnvironment: isolatedEnv,
  };
}

// ============================================================================
// `bootOpenSandHost` Lifecycle Starter & Clean Teardown
// ============================================================================

export async function bootOpenSandHost(
  config: OpenGrokBotConfig,
  options?: OpenHostExtensionOptions,
): Promise<BootedOpenSandHost> {
  const scratchDir = path.resolve(config.cursorScratchDir);
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(path.join(scratchDir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(scratchDir, "tmp"), { recursive: true });
  fs.mkdirSync(path.join(scratchDir, "terminals"), { recursive: true });
  fs.mkdirSync(path.join(scratchDir, "sandbox-policies"), { recursive: true });

  // Snapshot process.env keys that `e4c9fc7`'s `getSandRootDir()` & `getSandboxPolicyDirectory()` read directly.
  const prevEnv = {
    SAND_DATA_ROOT: process.env.SAND_DATA_ROOT,
    SAND_USER_DATA_DIR: process.env.SAND_USER_DATA_DIR,
    CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR,
    CURSOR_SANDBOX_POLICY_DIR: process.env.CURSOR_SANDBOX_POLICY_DIR,
  };
  const restoreEnv = () => {
    for (const [key, prev] of Object.entries(prevEnv)) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  };

  process.env.SAND_DATA_ROOT = scratchDir;
  delete process.env.SAND_USER_DATA_DIR;
  process.env.CURSOR_DATA_DIR = scratchDir;
  process.env.CURSOR_SANDBOX_POLICY_DIR = path.join(scratchDir, "sandbox-policies");
  globalThis.__ogbsDisableSpillDumpPrune = true;

  const offlineSink = await startOfflineBackendSink();
  const environment = createOfflineSandHostEnvironment(config, offlineSink.url);
  const declarations = createOpenHostExtensionRegistry(config, options);

  const sandHost = new SandHost({
    environment,
    startExtensions: async ({ host, startTimeoutMs }) => {
      const started = await startHostExtensions({
        extensions: declarations,
        host: {
          ...host,
          log: (message, level = "info") => {
            if (options?.log) {
              options.log(message, level);
            }
          },
        },
        startTimeoutMs,
        onStopFailure: (extensionId, error) => {
          const msg = error instanceof Error ? error.message : String(error);
          options?.log?.(`host extension "${extensionId}" failed to stop: ${msg}`, "warn");
        },
      });
      return {
        order: started.order,
        api: <T = any>(id: HostExtensionId | string): T => started.apis[id] as T,
        stop: () => started.stop(),
      };
    },
  });

  const acpSteerCoordinator =
    options?.acpSteerCoordinator ?? new AcpSteerCoordinator(options?.acpSteerOptions);
  const internalMcpBridge =
    options?.internalMcpBridge ??
    new InternalMcpToolBridge({
      serverVersion: "0.5.0",
      ...options?.internalMcpBridgeOptions,
    });
  if (!internalMcpBridge.getSteerDrainHandler()) {
    bindAcpSteerDrainToMcpBridge(internalMcpBridge, acpSteerCoordinator);
  }
  const acpSupervisor =
    options?.acpSupervisor ??
    new AcpProcessSupervisor({
      cursorScratchDir: scratchDir,
      dataDir: config.dataDir,
      mcpBridge: internalMcpBridge,
      acpCommand: config.acpCommand,
      acpArgs: config.acpArgs,
      acpSteeringEnabled: config.acpSteeringEnabled,
      acpUseBwrap: config.acpUseBwrap,
      ...options?.acpSupervisorOptions,
    });

  let routingTurnExecutionProvider: RoutingTurnExecutionProvider | undefined;
  const previousWrapProvider = globalThis.__ogbsWrapTurnExecutionProvider;
  const customWrap = options?.wrapTurnExecutionProvider;
  globalThis.__ogbsWrapTurnExecutionProvider = (defaultProvider, targetHost) => {
    if (targetHost !== sandHost) {
      return previousWrapProvider ? previousWrapProvider(defaultProvider, targetHost) : defaultProvider;
    }
    routingTurnExecutionProvider = new RoutingTurnExecutionProvider({
      config,
      defaultProvider,
      supervisor: acpSupervisor,
      mcpBridge: internalMcpBridge,
      steerCoordinator: acpSteerCoordinator,
      host: targetHost,
      ...options?.routingTurnExecutionOptions,
    });
    return customWrap
      ? customWrap(routingTurnExecutionProvider, targetHost)
      : routingTurnExecutionProvider;
  };

  try {
    await sandHost.start(options?.startHooks);
  } catch (err) {
    globalThis.__ogbsWrapTurnExecutionProvider = previousWrapProvider;
    try {
      await acpSupervisor.closeAll();
    } catch {}
    try {
      await internalMcpBridge.close();
    } catch {}
    try {
      await sandHost.dispose();
    } catch {
      // Best-effort cleanup after failed boot.
    }
    await offlineSink.close();
    restoreEnv();
    throw err;
  } finally {
    globalThis.__ogbsWrapTurnExecutionProvider = previousWrapProvider;
  }

  if (!routingTurnExecutionProvider) {
    const fallbackExec = sandHost
      .requireHostExtensions()
      .api<TurnExecutionProvider>(HostExtensions.TurnExecution);
    routingTurnExecutionProvider = new RoutingTurnExecutionProvider({
      config,
      defaultProvider: fallbackExec,
      supervisor: acpSupervisor,
      mcpBridge: internalMcpBridge,
      steerCoordinator: acpSteerCoordinator,
      host: sandHost,
      ...options?.routingTurnExecutionOptions,
    });
  }

  const extensions = sandHost.requireHostExtensions();

  const flushTranscriptPublisher = async (agentId?: string): Promise<void> => {
    const publishApi = extensions.api<OpenTranscriptPublishExtensionApi>(
      HostExtensions.TranscriptPublish,
    );
    if (!publishApi) {
      return;
    }
    if (agentId !== undefined) {
      await publishApi.flushAgent(agentId);
      return;
    }
    await publishApi.flush("all");
  };

  let isShutDown = false;
  const shutdown = async (): Promise<void> => {
    if (isShutDown) {
      return;
    }
    isShutDown = true;

    try {
      await acpSupervisor.closeAll();
    } catch {
      // Ignore ACP supervisor teardown error.
    }
    try {
      await internalMcpBridge.close();
    } catch {
      // Ignore MCP bridge teardown error.
    }

    try {
      await flushTranscriptPublisher();
    } catch {
      // Ignore flush error during teardown.
    }

    const sessionStore = (extensions.api(HostExtensions.Session)?.store ??
      (sandHost.transcript as any)?.sessionStore) as
      | { closeWorkerPool?: () => Promise<void> }
      | undefined;

    try {
      await sandHost.dispose();
    } finally {
      try {
        await sessionStore?.closeWorkerPool?.();
      } catch {
        // Ignore already-closed worker pool.
      }
      await offlineSink.close();
      if (process.env.SAND_DATA_ROOT === scratchDir) {
        restoreEnv();
      }
    }
  };

  return {
    sandHost,
    extensions,
    environment,
    offlineBackendUrl: offlineSink.url,
    interceptedBackendRpcs: offlineSink.interceptedRpcs,
    acpSteerCoordinator,
    internalMcpBridge,
    acpSupervisor,
    routingTurnExecutionProvider,
    flushTranscriptPublisher,
    shutdown,
  };
}
