import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { AcpProcessSupervisor } from "./acp/acp-process-supervisor.ts";
import {
  AcpSandRunner,
  BaseSandRunnerAdapter,
  RoutingTurnExecutionProvider,
  bindAcpSteerDrainToMcpBridge,
} from "./acp/acp-sand-runner.ts";
import { AcpSteerCoordinator } from "./acp/acp-steer-coordinator.ts";
import { InternalMcpToolBridge } from "./acp/internal-mcp-tool-bridge.ts";
import {
  RemoteFileAndStoreBridge,
  type HostAttachmentsServiceLike,
  type IInspectableRemoteFileBox,
  type RemoteFileAndStoreBridgeOptions,
} from "./box/remote-file-and-store-bridge.ts";
import type {
  OpenForeverBoxOptions,
  OpenForeverBoxServiceApi,
  RoutingWorkerSandBox,
} from "./box/remote-worker-sand-box.ts";
import {
  WorkerPoolRegistry,
  type WorkerPoolRegistryOptions,
} from "./box/worker-pool-registry.ts";
import { OGBS_VERSION, loadOpenGrokBotConfig } from "./config.ts";
import type { OpenGrokBotConfig } from "./config.ts";
export { OGBS_VERSION };
import { BoxVncGatewayProxy, HttpEdgeServer } from "./edge/box-vnc-gateway-proxy.ts";
import {
  createAiAudioController,
  isAudioUpstreamConfigured,
  isPlaceholderAudioApiKey,
  registerAiAudioController,
  type AiAudioController,
  type AiAudioControllerOptions,
  type RegisterAiAudioControllerParams,
  type SetGrokBotAgentVoiceInput,
  type TextToSpeechInput,
  type TextToSpeechOutput,
  type TranscribeAudioInput,
  type TranscribeAudioOutput,
} from "./edge/ai-audio-controller.ts";
import {
  ApprovalCardExpiredError,
  IsolatedWriteOnlySecretVault,
  boxEnvSecretTarget,
  buildDraftSentPrompt,
  buildSecretProvidedAck,
  buildSecretSaveFailedAck,
  registerApprovalsDraftsController,
  validateGrokBotSecretName,
  validateGrokBotSecretValue,
  type ApprovalsDraftsControllerDeps,
  type ApprovalsDraftsControllerHandle,
  type ApprovalsDraftsMountTarget,
  type DraftExecutionOutcome,
  type DraftSendExecutor,
  type PendingCardRegistrationResult,
  type ResolvedAutoReviewDecision,
  type ResolvedConnectorGrantDecision,
  type ResolvedLocalToolPermissionDecision,
  type SecretRouteResult,
  type SecretTargetRouter,
  type TurnWakeDispatcher,
} from "./edge/approvals-drafts-controller.ts";
import {
  FormsWidgetsController,
  assertValidCardEntryId,
  createFormsWidgetsCardTools,
  createSandUserFormTranscriptEntry,
  createSandWidgetTranscriptEntry,
  isInChatNonSecretForm,
  isModeAStructuredUserForm,
  isSecretUserFormField,
  registerFormsWidgetsController,
  type BrowserFormFillerPort,
  type ContinuationWakeRequest,
  type FormsWidgetsControllerDeps,
  type FormsWidgetsControllerHandle,
  type FormsWidgetsTurnWakePort,
  type FormsWidgetsVaultPort,
  type SandUserFormTranscriptEntry,
  type SandWidgetTranscriptEntry,
  type UserFormField,
  type UserFormFieldOutcome,
  type UserFormRequestPayload,
  type UserFormResolution,
} from "./edge/forms-widgets-controller.ts";
import {
  buildFtsMatchQuery,
  classifyAttachmentKind,
  extractSearchTerms,
  registerFtsSearchController,
  sanitizeAttachmentSourceUrl,
  signContinuationCursor,
  verifyContinuationCursor,
  type FtsSearchController,
  type FtsSearchControllerDeps,
  type FtsSearchRollBackParams,
  type FtsSearchStartFreshParams,
  type GrokBotTranscriptFileMatchWire,
  type GrokBotTranscriptMessageMatchWire,
  type SearchGrokBotTranscriptsResult,
} from "./edge/fts-search-controller.ts";
import {
  GrokBotServiceAdapter,
  type GrokBotServiceAdapterDeps,
} from "./edge/grokbot-service-adapter.ts";
import {
  GroupRoomsController,
  isRoomRawHostAgent,
  type GroupRoomsControllerDeps,
} from "./edge/group-rooms-controller.ts";
import {
  isMemorableExchange,
  memoryDedupeKey,
  memoryIdFor,
  normalizeMemoryContent,
  registerMemoryController,
  type MemoryControllerDeps,
  type MemoryControllerHandle,
  type RunningSubagentSnapshot,
  type UpdateStateToolActionInput,
} from "./edge/memory-controller.ts";
import { PkceAuthController } from "./edge/pkce-auth-controller.ts";
import type { PkceAuthControllerOptions } from "./edge/pkce-auth-controller.ts";
import {
  DEFAULT_QUICK_REACTION_EMOJIS,
  MESSAGE_ADDRESS_EXACT,
  REACTABLE_TRANSCRIPT_ENTRY_KINDS,
  SAND_REACTION_AGENT,
  SAND_REACTION_SELF,
  SAND_REACT_TO_MESSAGE_TOOL_NAME,
  applySingleSlotReactionToggle,
  buildReactionWakePrompt,
  createReactionsController,
  isUserMessageEntry,
  normalizeMessageAddress,
  registerReactionsController,
  type AppendFeedbackPromptInput,
  type ApplyAgentReactionInput,
  type ApplyAgentReactionResult,
  type BuildReactToMessageMcpToolOptions,
  type FeedbackReportAuditRecord,
  type ReactableTranscriptEntryKind,
  type ReactionsController,
  type ReactionsControllerDeps,
  type SandFeedbackEntryState,
  type SandFeedbackSentiment,
  type SandFeedbackTranscriptEntry,
  type SandMessageReaction,
} from "./edge/reactions-controller.ts";
import {
  AUTOMATION_WAKE_CUE,
  ROUTINES_DB_FILENAME,
  RoutinesController,
  SAND_AUTOMATION_MIN_INTERVAL_MS,
  WATCH_FAMILY_AUTOMATIONS,
  buildRoutineWakePrompt,
  computeNextScheduleRunAtMs,
  createRoutinesController,
  describeScheduleHumanReadable,
  estimateScheduleMinIntervalMs,
  expandCronMacro,
  parseFiveFieldCron,
  parseFixedIntervalMs,
  registerRoutinesController,
  type AutomationRoutineRecord,
  type AutomationRunHistoryEntry,
  type CreateAutomationRoutineInput,
  type ParsedFiveFieldCron,
  type RoutinePurchaseRecord,
  type RoutineTriggerSource,
  type RoutineTurnCallback,
  type RoutineTurnExecutionArgs,
  type RoutineTurnExecutionOutcome,
  type RoutinesControllerDeps,
  type UpdateAutomationRoutinePatch,
  type UpdateStateRoutineAction,
  type UpdateStateRoutineInput,
  type UpdateStateRoutineResult,
} from "./edge/routines-controller.ts";
import { bootOpenSandHost } from "./host/open-extension-registry.ts";
import type { BootedOpenSandHost, OpenHostExtensionOptions } from "./host/open-extension-registry.ts";
import { ConnectCodec } from "./proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "./transcript-watch/server-transcript-ledger-db.ts";
import { WatchGrokBotTranscriptsHub } from "./transcript-watch/watch-transcripts-hub.ts";
import type { WatchGrokBotTranscriptsHubOptions } from "./transcript-watch/watch-transcripts-hub.ts";

export interface BootOpenGrokBotServiceOptions {
  readonly authOptions?: PkceAuthControllerOptions;
  readonly watchOptions?: Omit<WatchGrokBotTranscriptsHubOptions, "ledger">;
  readonly hostOptions?: Omit<OpenHostExtensionOptions, "commitSink">;
  readonly workerPool?: WorkerPoolRegistry;
  readonly workerPoolOptions?: WorkerPoolRegistryOptions;
  readonly foreverBoxOptions?: OpenForeverBoxOptions;
  readonly fileBox?: IInspectableRemoteFileBox;
  readonly fileBridge?: RemoteFileAndStoreBridge;
  readonly fileBridgeOptions?: Omit<Partial<RemoteFileAndStoreBridgeOptions>, "fileBox">;
  readonly userComputerHeartbeatMs?: number;
  readonly maxBotChainHops?: number;
  readonly draftExecutor?: DraftSendExecutor;
  readonly secretRouter?: SecretTargetRouter;
  readonly memorySynthesisDebounceMs?: number;
  readonly routinesSchedulerTickMs?: number;
}

export {
  AUTOMATION_WAKE_CUE,
  AcpProcessSupervisor,
  AcpSandRunner,
  AcpSteerCoordinator,
  ApprovalCardExpiredError,
  BaseSandRunnerAdapter,
  DEFAULT_QUICK_REACTION_EMOJIS,
  FormsWidgetsController,
  GrokBotServiceAdapter,
  GroupRoomsController,
  InternalMcpToolBridge,
  IsolatedWriteOnlySecretVault,
  MESSAGE_ADDRESS_EXACT,
  REACTABLE_TRANSCRIPT_ENTRY_KINDS,
  ROUTINES_DB_FILENAME,
  RoutinesController,
  RoutingTurnExecutionProvider,
  SAND_AUTOMATION_MIN_INTERVAL_MS,
  SAND_REACTION_AGENT,
  SAND_REACTION_SELF,
  SAND_REACT_TO_MESSAGE_TOOL_NAME,
  WATCH_FAMILY_AUTOMATIONS,
  applySingleSlotReactionToggle,
  assertValidCardEntryId,
  bindAcpSteerDrainToMcpBridge,
  boxEnvSecretTarget,
  buildDraftSentPrompt,
  buildFtsMatchQuery,
  buildReactionWakePrompt,
  buildRoutineWakePrompt,
  buildSecretProvidedAck,
  buildSecretSaveFailedAck,
  classifyAttachmentKind,
  computeNextScheduleRunAtMs,
  createAiAudioController,
  createFormsWidgetsCardTools,
  createReactionsController,
  createRoutinesController,
  createSandUserFormTranscriptEntry,
  createSandWidgetTranscriptEntry,
  describeScheduleHumanReadable,
  estimateScheduleMinIntervalMs,
  expandCronMacro,
  extractSearchTerms,
  isAudioUpstreamConfigured,
  isInChatNonSecretForm,
  isMemorableExchange,
  isModeAStructuredUserForm,
  isPlaceholderAudioApiKey,
  isRoomRawHostAgent,
  isSecretUserFormField,
  isUserMessageEntry,
  memoryDedupeKey,
  memoryIdFor,
  normalizeMemoryContent,
  normalizeMessageAddress,
  parseFiveFieldCron,
  parseFixedIntervalMs,
  registerAiAudioController,
  registerApprovalsDraftsController,
  registerFormsWidgetsController,
  registerFtsSearchController,
  registerMemoryController,
  registerReactionsController,
  registerRoutinesController,
  sanitizeAttachmentSourceUrl,
  signContinuationCursor,
  validateGrokBotSecretName,
  validateGrokBotSecretValue,
  verifyContinuationCursor,
  type AiAudioController,
  type AiAudioControllerOptions,
  type AppendFeedbackPromptInput,
  type ApplyAgentReactionInput,
  type ApplyAgentReactionResult,
  type ApprovalsDraftsControllerDeps,
  type ApprovalsDraftsControllerHandle,
  type ApprovalsDraftsMountTarget,
  type AutomationRoutineRecord,
  type AutomationRunHistoryEntry,
  type BrowserFormFillerPort,
  type BuildReactToMessageMcpToolOptions,
  type ContinuationWakeRequest,
  type CreateAutomationRoutineInput,
  type DraftExecutionOutcome,
  type DraftSendExecutor,
  type FeedbackReportAuditRecord,
  type FormsWidgetsControllerDeps,
  type FormsWidgetsControllerHandle,
  type FormsWidgetsTurnWakePort,
  type FormsWidgetsVaultPort,
  type FtsSearchController,
  type FtsSearchControllerDeps,
  type FtsSearchRollBackParams,
  type FtsSearchStartFreshParams,
  type GrokBotServiceAdapterDeps,
  type GrokBotTranscriptFileMatchWire,
  type GrokBotTranscriptMessageMatchWire,
  type GroupRoomsControllerDeps,
  type MemoryControllerDeps,
  type MemoryControllerHandle,
  type ParsedFiveFieldCron,
  type PendingCardRegistrationResult,
  type ReactableTranscriptEntryKind,
  type ReactionsController,
  type ReactionsControllerDeps,
  type RegisterAiAudioControllerParams,
  type ResolvedAutoReviewDecision,
  type ResolvedConnectorGrantDecision,
  type ResolvedLocalToolPermissionDecision,
  type RoutinePurchaseRecord,
  type RoutineTriggerSource,
  type RoutineTurnCallback,
  type RoutineTurnExecutionArgs,
  type RoutineTurnExecutionOutcome,
  type RoutinesControllerDeps,
  type RunningSubagentSnapshot,
  type SandFeedbackEntryState,
  type SandFeedbackSentiment,
  type SandFeedbackTranscriptEntry,
  type SandMessageReaction,
  type SandUserFormTranscriptEntry,
  type SandWidgetTranscriptEntry,
  type SearchGrokBotTranscriptsResult,
  type SecretRouteResult,
  type SecretTargetRouter,
  type SetGrokBotAgentVoiceInput,
  type TextToSpeechInput,
  type TextToSpeechOutput,
  type TranscribeAudioInput,
  type TranscribeAudioOutput,
  type TurnWakeDispatcher,
  type UpdateAutomationRoutinePatch,
  type UpdateStateRoutineAction,
  type UpdateStateRoutineInput,
  type UpdateStateRoutineResult,
  type UpdateStateToolActionInput,
  type UserFormField,
  type UserFormFieldOutcome,
  type UserFormRequestPayload,
  type UserFormResolution,
};

export interface RunningOpenGrokBotService {
  readonly config: OpenGrokBotConfig;
  readonly port: number;
  readonly listenUrl: string;
  readonly auth: PkceAuthController;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly workerPool: WorkerPoolRegistry;
  readonly routingSandBox?: RoutingWorkerSandBox;
  readonly fileBridge?: RemoteFileAndStoreBridge;
  readonly acpSteerCoordinator: AcpSteerCoordinator;
  readonly internalMcpBridge: InternalMcpToolBridge;
  readonly acpSupervisor: AcpProcessSupervisor;
  readonly routingTurnExecutionProvider: RoutingTurnExecutionProvider;
  readonly host: BootedOpenSandHost;
  readonly serviceAdapter: GrokBotServiceAdapter;
  readonly httpServer: HttpEdgeServer;
  shutdown(): Promise<void>;
}

/**
 * Boots the complete `OpenGrokBotService` control-plane runtime:
 * 1. Enforces `inBox = false` and isolated `${dataDir}/cursor-scratch` storage;
 * 2. Initializes `PkceAuthController` (`auth.db`), `ServerTranscriptLedgerDb` (`transcript-ledger.db`),
 *    `WatchGrokBotTranscriptsHub` (bound live to ledger mutations), and `WorkerPoolRegistry`;
 * 3. Boots the 55-extension `SandHost` (`e4c9fc7-core.cjs`) wired directly to `ledgerDb.createPublisherSink()`
 *    and `createOpenForeverBoxExtension(workerPool)` when sandbox workers are enabled;
 * 4. Binds the northbound `HttpEdgeServer` (`ConnectCodec` + `GrokBotServiceAdapter` + `BoxVncGatewayProxy`).
 */
export async function bootOpenGrokBotService(
  inputConfig?: OpenGrokBotConfig,
  options?: BootOpenGrokBotServiceOptions,
): Promise<RunningOpenGrokBotService> {
  const baseConfig = inputConfig ?? loadOpenGrokBotConfig(process.env);
  fs.mkdirSync(baseConfig.dataDir, { recursive: true });
  fs.mkdirSync(baseConfig.cursorScratchDir, { recursive: true });

  // Mutable runtime config object so listenPort=0 automatically updates publicBaseUrl once bound
  const runtimeConfig: OpenGrokBotConfig = { ...baseConfig };

  const auth = new PkceAuthController(runtimeConfig, options?.authOptions);
  const ledgerDb = new ServerTranscriptLedgerDb({ dataDir: runtimeConfig.dataDir });
  const watchHub = new WatchGrokBotTranscriptsHub({
    ...options?.watchOptions,
    ledger: ledgerDb,
  });
  const workerPool =
    options?.workerPool ?? new WorkerPoolRegistry(runtimeConfig, options?.workerPoolOptions);
  runtimeConfig.sandboxEnabled = workerPool.isEnabled();

  let host: BootedOpenSandHost | undefined;
  let serviceAdapter: GrokBotServiceAdapter | undefined;
  let httpServer: HttpEdgeServer | undefined;
  let boxProxy: BoxVncGatewayProxy | undefined;
  let routingSandBox: RoutingWorkerSandBox | undefined;

  try {
    host = await bootOpenSandHost(runtimeConfig, {
      workerPool,
      foreverBoxOptions: options?.foreverBoxOptions,
      ...options?.hostOptions,
      transcriptPublishDebounceMs: options?.hostOptions?.transcriptPublishDebounceMs ?? 15,
      commitSink: {
        putBlob: (blobHash, bytes) => ledgerDb.stagePublisherBlob(blobHash, bytes),
        commit: (batch) => ledgerDb.commitFromPublisher(batch),
      },
    });

    const foreverBoxApi = host.extensions.api<Partial<OpenForeverBoxServiceApi>>("forever-box");
    routingSandBox = foreverBoxApi?.routingSandBox;
    const candidateFileBox: IInspectableRemoteFileBox | undefined =
      options?.fileBox ?? routingSandBox;

    let fileBridge: RemoteFileAndStoreBridge | undefined = options?.fileBridge;
    if (!fileBridge && workerPool.isEnabled() && candidateFileBox) {
      const attachmentsApi = host.extensions.api<HostAttachmentsServiceLike>("attachments");
      fileBridge = new RemoteFileAndStoreBridge({
        fileBox: candidateFileBox,
        config: runtimeConfig,
        attachmentsService: attachmentsApi,
        resolveAgentDir: (agentId: string) => {
          const tm = host?.sandHost.transcript as any;
          if (typeof tm?.sessionStore?.getAgentDir === "function") {
            return tm.sessionStore.getAgentDir(agentId);
          }
          return path.join(runtimeConfig.cursorScratchDir, "agents", agentId);
        },
        resolveAgentOwnerUserId: (agentId: string) => workerPool.getBoundUserForAgent(agentId),
        resolveSkillStore: (agentId: string) => {
          const tm = host?.sandHost.transcript as any;
          const live =
            tm?.sessions?.liveSessions?.get?.(agentId) ??
            (tm?.sessions?.activeSession?.id === agentId ? tm.sessions.activeSession : undefined);
          return live?.skills;
        },
        ...options?.fileBridgeOptions,
      });
    }

    serviceAdapter = new GrokBotServiceAdapter({
      config: runtimeConfig,
      auth,
      host,
      ledgerDb,
      watchHub,
      workerPool,
      fileBox: candidateFileBox,
      fileBridge,
      userComputerHeartbeatMs: options?.userComputerHeartbeatMs,
      maxBotChainHops: options?.maxBotChainHops,
      draftExecutor: options?.draftExecutor,
      secretRouter: options?.secretRouter,
      memorySynthesisDebounceMs: options?.memorySynthesisDebounceMs,
      routinesSchedulerTickMs: options?.routinesSchedulerTickMs,
    });

    const codec = new ConnectCodec();
    boxProxy = new BoxVncGatewayProxy(runtimeConfig, {
      workerPool,
      auth,
      host,
    });
    httpServer = new HttpEdgeServer({
      config: runtimeConfig,
      auth,
      codec,
      boxProxy,
      dispatcher: serviceAdapter.createDispatcher(),
    });

    const boundPort = await httpServer.listen();
    if (baseConfig.listenPort === 0 && !process.env.PUBLIC_BASE_URL) {
      runtimeConfig.listenPort = boundPort;
      runtimeConfig.publicBaseUrl = httpServer.listenUrl;
    }

    let isShutDown = false;
    const shutdown = async (): Promise<void> => {
      if (isShutDown) {
        return;
      }
      isShutDown = true;

      const activeAdapter = serviceAdapter;
      await httpServer?.close();
      boxProxy?.close();
      await activeAdapter?.close();
      await watchHub.close();
      await host?.acpSupervisor.closeAll();
      await host?.internalMcpBridge.close();
      await host?.shutdown();
      await routingSandBox?.close();
      workerPool.close();
      ledgerDb.close();
      auth.close();
    };

    return {
      config: runtimeConfig,
      port: boundPort,
      listenUrl: httpServer.listenUrl,
      auth,
      ledgerDb,
      watchHub,
      workerPool,
      ...(routingSandBox ? { routingSandBox } : {}),
      ...(fileBridge ? { fileBridge } : {}),
      acpSteerCoordinator: host.acpSteerCoordinator,
      internalMcpBridge: host.internalMcpBridge,
      acpSupervisor: host.acpSupervisor,
      routingTurnExecutionProvider: host.routingTurnExecutionProvider,
      host,
      serviceAdapter,
      httpServer,
      shutdown,
    };
  } catch (err) {
    try { await httpServer?.close(); } catch {}
    try { boxProxy?.close(); } catch {}
    try { await serviceAdapter?.close(); } catch {}
    try { await watchHub.close(); } catch {}
    try { await host?.acpSupervisor.closeAll(); } catch {}
    try { await host?.internalMcpBridge.close(); } catch {}
    try { await host?.shutdown(); } catch {}
    try { await routingSandBox?.close(); } catch {}
    try { workerPool.close(); } catch {}
    try { ledgerDb.close(); } catch {}
    try { auth.close(); } catch {}
    throw err;
  }
}

export async function shutdownService(service: RunningOpenGrokBotService): Promise<void> {
  await service.shutdown();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const running = await bootOpenGrokBotService();
  console.log(
    `[OpenGrokBotService] v0.5.1 listening on ${running.listenUrl} (dataDir=${running.config.dataDir})`,
  );

  const onSignal = async (sig: string) => {
    console.log(`[OpenGrokBotService] Received ${sig}, shutting down...`);
    await running.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void onSignal("SIGINT"));
  process.once("SIGTERM", () => void onSignal("SIGTERM"));
}
