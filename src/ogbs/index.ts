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
import { loadOpenGrokBotConfig } from "./config.ts";
import type { OpenGrokBotConfig } from "./config.ts";
import { BoxVncGatewayProxy, HttpEdgeServer } from "./edge/box-vnc-gateway-proxy.ts";
import { GrokBotServiceAdapter } from "./edge/grokbot-service-adapter.ts";
import { PkceAuthController } from "./edge/pkce-auth-controller.ts";
import type { PkceAuthControllerOptions } from "./edge/pkce-auth-controller.ts";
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
}

export {
  AcpProcessSupervisor,
  AcpSandRunner,
  AcpSteerCoordinator,
  BaseSandRunnerAdapter,
  InternalMcpToolBridge,
  RoutingTurnExecutionProvider,
  bindAcpSteerDrainToMcpBridge,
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

    const serviceAdapter = new GrokBotServiceAdapter({
      config: runtimeConfig,
      auth,
      host,
      ledgerDb,
      watchHub,
      workerPool,
      fileBox: candidateFileBox,
      fileBridge,
      userComputerHeartbeatMs: options?.userComputerHeartbeatMs,
    });

    const codec = new ConnectCodec();
    boxProxy = new BoxVncGatewayProxy(runtimeConfig, {
      workerPool,
      auth,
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

      await httpServer?.close();
      boxProxy?.close();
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
    `[OpenGrokBotService] v0.4.0 listening on ${running.listenUrl} (dataDir=${running.config.dataDir})`,
  );

  const onSignal = async (sig: string) => {
    console.log(`[OpenGrokBotService] Received ${sig}, shutting down...`);
    await running.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void onSignal("SIGINT"));
  process.once("SIGTERM", () => void onSignal("SIGTERM"));
}
