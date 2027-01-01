import { createRequire } from "node:module";

import type { OpenGrokBotConfig } from "../config.ts";
import type {
  BasePromptExecutor,
  PromptMessage,
  SandToolSchema,
} from "../../ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../../ported/e4c9fc7-core.cjs";
import { buildWrappedOpenAIExecutor } from "./openai-chat-prompt-executor.ts";

const localRequire = createRequire(import.meta.url);
const { MockPromptExecutor } = localRequire(
  "../../ported/e4c9fc7-core.cjs",
) as typeof PortedCoreNamespace;

export interface OpenHostInferenceSessionOptions {
  modelOverride?: string;
  modelId?: string;
  isSummarizationSession?: boolean;
  [key: string]: unknown;
}

export interface OpenHostInferenceSession {
  getExecutor(state?: PromptMessage[]): BasePromptExecutor;
  getModelId(): string;
}

export interface OpenHostInferenceOptions {
  fetchImpl?: typeof fetch;
  extraHeaders?: Record<string, string>;
  createWebSearch?: (opts?: unknown) => SandToolSchema | undefined;
  createWebFetch?: (opts?: unknown) => SandToolSchema | undefined;
  transcribeAudio?: (request?: unknown) => Promise<{
    text: string;
    transcriptionTimeMs: number;
  }>;
  previewVoice?: (request?: unknown) => Promise<{
    audioBase64: string;
    mimeType: string;
  }>;
  resolvePrivacyMode?: () => Promise<any>;
  generateTitle?: (args?: unknown) => Promise<string>;
}

export interface OpenHostInferenceExtensionApi {
  isReady(): Promise<boolean>;
  createWebSearch(opts?: unknown): SandToolSchema | undefined;
  createWebFetch(opts?: unknown): SandToolSchema | undefined;
  transcribeAudio(request?: unknown): Promise<{
    text: string;
    transcriptionTimeMs: number;
  }>;
  previewVoice(request?: unknown): Promise<{
    audioBase64: string;
    mimeType: string;
  }>;
  port: {
    createSession(
      onRequestId?: (id: string) => void,
      sessionOpts?: OpenHostInferenceSessionOptions,
    ): OpenHostInferenceSession;
    resolvePrivacyMode(): Promise<any>;
    getGeminiVideoAttachedMediaUrlProvider(): undefined;
    allExternalSendConnectors(): never[];
    externalSendConnectors(): never[];
    externalSendFirstPartyTools(): never[];
    recordPostTurnLabeling(args?: unknown): void;
    recordFollowupLabeling(args?: unknown): void;
    generateTitle(args?: unknown): Promise<string>;
  };
}

const DEFAULT_OPENAI_CLOUD_BASE_URL = "https://api.openai.com/v1";

export function isOpenAIInferenceConfigured(
  config: Pick<OpenGrokBotConfig, "openaiApiKey" | "openaiBaseUrl">,
  options?: Pick<OpenHostInferenceOptions, "fetchImpl">,
): boolean {
  if (config.openaiApiKey.trim().length > 0) {
    return true;
  }
  if (options?.fetchImpl !== undefined) {
    return true;
  }
  const normalizedBaseUrl = config.openaiBaseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return normalizedBaseUrl.length > 0 && normalizedBaseUrl !== DEFAULT_OPENAI_CLOUD_BASE_URL;
}

/**
 * Seam 2A (`M2-T1`): OpenAI `/v1/chat/completions` `inference` HostExtension API & `.port` adapter.
 * Satisfies the full `open-extension-registry.ts` `inference` extension surface and `SandAgentRunner` contract.
 */
export function createOpenHostInference(
  config: OpenGrokBotConfig,
  options?: OpenHostInferenceOptions,
): OpenHostInferenceExtensionApi {
  const configuredModelId = config.openaiModel.trim();

  return {
    isReady: async () => isOpenAIInferenceConfigured(config, options),
    createWebSearch: (opts?: unknown) =>
      options?.createWebSearch ? options.createWebSearch(opts) : undefined,
    createWebFetch: (opts?: unknown) =>
      options?.createWebFetch ? options.createWebFetch(opts) : undefined,
    transcribeAudio: async (request?: unknown) =>
      options?.transcribeAudio
        ? await options.transcribeAudio(request)
        : {
            text: "",
            transcriptionTimeMs: 0,
          },
    previewVoice: async (request?: unknown) =>
      options?.previewVoice
        ? await options.previewVoice(request)
        : {
            audioBase64: "",
            mimeType: "audio/mpeg",
          },
    port: {
      createSession(
        onRequestId?: (id: string) => void,
        sessionOpts?: OpenHostInferenceSessionOptions,
      ): OpenHostInferenceSession {
        const override =
          typeof sessionOpts?.modelOverride === "string" && sessionOpts.modelOverride.trim().length > 0
            ? sessionOpts.modelOverride.trim()
            : undefined;
        const fallbackSessionModel =
          typeof sessionOpts?.modelId === "string" && sessionOpts.modelId.trim().length > 0
            ? sessionOpts.modelId.trim()
            : undefined;
        const modelId = override ?? (configuredModelId || fallbackSessionModel || "gpt-4.1");

        return {
          getExecutor(state?: PromptMessage[]): BasePromptExecutor {
            if (!isOpenAIInferenceConfigured(config, options)) {
              return new MockPromptExecutor(() => ({ response: "" }), state);
            }
            return buildWrappedOpenAIExecutor(state, {
              openaiBaseUrl: config.openaiBaseUrl,
              openaiApiKey: config.openaiApiKey,
              openaiModel: modelId,
              maxVisualSteps: config.maxVisualSteps,
              onRequestId,
              fetchImpl: options?.fetchImpl,
              extraHeaders: options?.extraHeaders,
            });
          },
          getModelId: () => modelId,
        };
      },
      resolvePrivacyMode: async () =>
        options?.resolvePrivacyMode
          ? await options.resolvePrivacyMode()
          : isOpenAIInferenceConfigured(config, options),
      getGeminiVideoAttachedMediaUrlProvider: () => undefined,
      allExternalSendConnectors: () => [] as never[],
      externalSendConnectors: () => [] as never[],
      externalSendFirstPartyTools: () => [] as never[],
      recordPostTurnLabeling: (_args?: unknown) => {},
      recordFollowupLabeling: (_args?: unknown) => {},
      generateTitle: async (args?: unknown) =>
        options?.generateTitle ? await options.generateTitle(args) : "",
    },
  };
}
