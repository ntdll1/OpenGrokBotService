import fs from "node:fs";
import { pathToFileURL } from "node:url";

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
  readonly userComputerHeartbeatMs?: number;
}

export interface RunningOpenGrokBotService {
  readonly config: OpenGrokBotConfig;
  readonly port: number;
  readonly listenUrl: string;
  readonly auth: PkceAuthController;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly host: BootedOpenSandHost;
  readonly serviceAdapter: GrokBotServiceAdapter;
  readonly httpServer: HttpEdgeServer;
  shutdown(): Promise<void>;
}

/**
 * Boots the complete `OpenGrokBotService` control-plane runtime:
 * 1. Enforces `inBox = false` and isolated `${dataDir}/cursor-scratch` storage;
 * 2. Initializes `PkceAuthController` (`auth.db`), `ServerTranscriptLedgerDb` (`transcript-ledger.db`),
 *    and `WatchGrokBotTranscriptsHub` (bound live to ledger mutations);
 * 3. Boots the 55-extension `SandHost` (`e4c9fc7-core.cjs`) wired directly to `ledgerDb.createPublisherSink()`;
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

  let host: BootedOpenSandHost | undefined;
  let httpServer: HttpEdgeServer | undefined;

  try {
    host = await bootOpenSandHost(runtimeConfig, {
      ...options?.hostOptions,
      transcriptPublishDebounceMs: options?.hostOptions?.transcriptPublishDebounceMs ?? 15,
      commitSink: {
        putBlob: (blobHash, bytes) => ledgerDb.stagePublisherBlob(blobHash, bytes),
        commit: (batch) => ledgerDb.commitFromPublisher(batch),
      },
    });

    const serviceAdapter = new GrokBotServiceAdapter({
      config: runtimeConfig,
      auth,
      host,
      ledgerDb,
      watchHub,
      userComputerHeartbeatMs: options?.userComputerHeartbeatMs,
    });

    const codec = new ConnectCodec();
    const boxProxy = new BoxVncGatewayProxy(runtimeConfig);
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
      await watchHub.close();
      await host?.shutdown();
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
      host,
      serviceAdapter,
      httpServer,
      shutdown,
    };
  } catch (err) {
    try { await httpServer?.close(); } catch {}
    try { await watchHub.close(); } catch {}
    try { await host?.shutdown(); } catch {}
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
    `[OpenGrokBotService] v0.1.0 listening on ${running.listenUrl} (dataDir=${running.config.dataDir})`,
  );

  const onSignal = async (sig: string) => {
    console.log(`[OpenGrokBotService] Received ${sig}, shutting down...`);
    await running.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void onSignal("SIGINT"));
  process.once("SIGTERM", () => void onSignal("SIGTERM"));
}
