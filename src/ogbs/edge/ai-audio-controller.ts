import type { OpenGrokBotConfig } from "../config.ts";
import {
  ConnectCode,
  ConnectRpcError,
  type ConnectHandlerContext,
} from "../proto/connect-framing.ts";
import type { AuthenticatedPrincipal } from "./pkce-auth-controller.ts";

export const DEFAULT_OPENAI_CLOUD_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_STT_MODEL = "whisper-1";
export const DEFAULT_OPENAI_TTS_MODEL = "tts-1";
export const DEFAULT_OPENAI_TTS_VOICE = "alloy";
export const DEFAULT_MAX_AUDIO_BYTES = 16 * 1024 * 1024; // 16 MiB (matches ConnectCodec DEFAULT_READ_MAX_BYTES)
export const DEFAULT_MAX_TTS_TEXT_CHARS = 4096;
export const DEFAULT_STT_TIMEOUT_MS = 60_000;
export const DEFAULT_TTS_TIMEOUT_MS = 30_000;

export const OPENAI_NATIVE_TTS_VOICES: ReadonlySet<string> = new Set<string>([
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
]);

export const SAND_TO_OPENAI_VOICE_MAP: Readonly<Record<string, string>> = Object.freeze({
  // alloy
  atlas: "alloy",
  cosmo: "alloy",
  kepler: "alloy",
  // ash
  sal: "ash",
  rigel: "ash",
  zagan: "ash",
  // ballad
  luna: "ballad",
  liora: "ballad",
  perseus: "ballad",
  // coral
  aurora: "coral",
  carina: "coral",
  iris: "coral",
  // echo
  leo: "echo",
  castor: "echo",
  orion: "echo",
  // fable
  helios: "fable",
  lumen: "fable",
  naksh: "fable",
  // nova
  ara: "nova",
  lux: "nova",
  ursa: "nova",
  // onyx
  rex: "onyx",
  altair: "onyx",
  zenith: "onyx",
  // sage
  celeste: "sage",
  helix: "sage",
  // shimmer
  eve: "shimmer",
  sirius: "shimmer",
});

export const SAND_VOICE_GREETING_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  "how-i-sound": "Hey, this is how I sound on a call.",
  "how-its-going": "Hi, how is it going?",
  "good-to-meet-you": "Hey there, good to meet you.",
  "what-are-we-on": "Hi, what are we working on today?",
  "ready-when-you-are": "Hey, ready when you are.",
});

/**
 * Matches `registerUnary` inside `GrokBotServiceAdapter.createDispatcher()`.
 */
export type RegisterConnectUnaryFn = (
  serviceFullName: string,
  methodName: string,
  handler: (
    req: any,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>,
  options?: { allowUnauthenticated?: boolean },
) => void;

export interface TranscribeAudioInput {
  readonly audio: Uint8Array;
  readonly mimeType?: string;
  readonly language?: string;
}

export interface TranscribeAudioOutput {
  readonly text: string;
  readonly transcriptionTimeMs: bigint;
}

export interface TextToSpeechInput {
  readonly text: string;
  readonly voiceId?: string;
  readonly language?: string;
  readonly speed?: number;
  readonly withTimestamps?: boolean;
  readonly isVoicePreview?: boolean;
}

export interface TextToSpeechOutput {
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly synthesisTimeMs: bigint;
  readonly charStartMs: number[];
  readonly charEndMs: number[];
}

export interface SetGrokBotAgentVoiceInput {
  readonly id: string;
  readonly voiceId?: string;
  readonly voiceSpeed?: number;
  readonly voiceLanguage?: string;
}

export interface AiAudioControllerOptions {
  readonly config: Pick<OpenGrokBotConfig, "openaiBaseUrl" | "openaiApiKey">;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly sttModel?: string;
  readonly ttsModel?: string;
  readonly defaultVoice?: string;
  readonly voiceMap?: Readonly<Record<string, string>>;
  readonly passthroughUnknownVoices?: boolean;
  readonly maxAudioBytes?: number;
  readonly maxTextChars?: number;
  readonly sttTimeoutMs?: number;
  readonly ttsTimeoutMs?: number;
}

export interface RegisterAiAudioControllerParams extends AiAudioControllerOptions {
  readonly registerUnary: RegisterConnectUnaryFn;
  /**
   * Optional companion hook registering `aiserver.v1.GrokBotService/SetGrokBotAgentVoice`
   * when mounting audio + voice configuration standalone or via `GrokBotServiceAdapter`.
   */
  readonly setAgentVoice?: (
    input: SetGrokBotAgentVoiceInput,
    principal: AuthenticatedPrincipal,
    ctx: ConnectHandlerContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface AiAudioController {
  isConfigured(): boolean;
  transcribeAudio(
    input: TranscribeAudioInput,
    options?: { signal?: AbortSignal },
  ): Promise<TranscribeAudioOutput>;
  textToSpeech(
    input: TextToSpeechInput,
    options?: { signal?: AbortSignal },
  ): Promise<TextToSpeechOutput>;
  /**
   * Adapter compatible with `OpenHostInferenceOptions.previewVoice` (`e4c9fc7-core.cjs` coordinator preview).
   */
  previewVoice(
    input: { voiceId: string; greetingId?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ audioBase64: string; mimeType: string }>;
}

/**
 * Detects unconfigured placeholder credentials (e.g. `YOUR_OPENAI_API_KEY`, `sk-placeholder`, `changeme`)
 * so fake/template API keys are never transmitted over outbound HTTP.
 */
export function isPlaceholderAudioApiKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "none" ||
    lower === "null" ||
    lower === "undefined" ||
    lower === "changeme" ||
    lower === "todo" ||
    lower === "[redacted]" ||
    lower.includes("placeholder") ||
    lower.includes("your_api_key") ||
    lower.includes("your-api-key") ||
    lower.includes("your_openai") ||
    lower.includes("your-openai") ||
    lower.includes("your_key") ||
    lower.includes("your-key") ||
    lower.includes("replace-me") ||
    lower.includes("replace_me") ||
    lower.includes("insert-key") ||
    lower.includes("insert_key") ||
    /^sk-(?:x+|\.+|\*+)$/i.test(trimmed) ||
    (trimmed.startsWith("<") && trimmed.endsWith(">")) ||
    (trimmed.startsWith("${") && trimmed.endsWith("}"))
  ) {
    return true;
  }
  return false;
}

export function isAudioUpstreamConfigured(resolved: {
  baseUrl: string;
  apiKey: string;
}): boolean {
  if (isPlaceholderAudioApiKey(resolved.apiKey)) {
    return false;
  }
  if (resolved.apiKey.trim().length > 0) {
    return true;
  }
  const normalizedBase = resolved.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  return normalizedBase.length > 0 && normalizedBase !== DEFAULT_OPENAI_CLOUD_BASE_URL;
}

function matchesAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (bytes.byteLength < offset + expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function sniffAudioMagicMimeAndFilename(
  bytes: Uint8Array,
): { contentType: string; filename: string } | undefined {
  // RIFF....WAVE
  if (bytes.byteLength >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WAVE")) {
    return { contentType: "audio/wav", filename: "audio.wav" };
  }
  // WebM / Matroska EBML header: 1A 45 DF A3
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return { contentType: "audio/webm", filename: "audio.webm" };
  }
  // Ogg / Opus container: "OggS"
  if (bytes.byteLength >= 4 && matchesAscii(bytes, 0, "OggS")) {
    return { contentType: "audio/ogg", filename: "audio.ogg" };
  }
  // FLAC stream marker: "fLaC"
  if (bytes.byteLength >= 4 && matchesAscii(bytes, 0, "fLaC")) {
    return { contentType: "audio/flac", filename: "audio.flac" };
  }
  // ISO BMFF / MP4 / M4A container: [size:4]"ftyp"
  if (bytes.byteLength >= 8 && matchesAscii(bytes, 4, "ftyp")) {
    return { contentType: "audio/mp4", filename: "audio.m4a" };
  }
  // MP3: "ID3" tag header or MPEG ADTS/frame sync (0xFF 0xE0..0xFF with valid MPEG version & layer != 00)
  if (
    (bytes.byteLength >= 3 && matchesAscii(bytes, 0, "ID3")) ||
    (bytes.byteLength >= 2 &&
      bytes[0] === 0xff &&
      (bytes[1]! & 0xe0) === 0xe0 &&
      (bytes[1]! & 0x18) !== 0x08 &&
      (bytes[1]! & 0x06) !== 0x00)
  ) {
    return { contentType: "audio/mpeg", filename: "audio.mp3" };
  }
  return undefined;
}

export function normalizeAudioMimeAndFilename(
  rawMimeType: string | undefined,
  audioBytes: Uint8Array,
): { contentType: string; filename: string } {
  const baseMime = (rawMimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

  switch (baseMime) {
    case "audio/webm":
    case "video/webm":
      return { contentType: "audio/webm", filename: "audio.webm" };
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
    case "audio/vnd.wave":
      return { contentType: "audio/wav", filename: "audio.wav" };
    case "audio/mpeg":
    case "audio/mp3":
    case "audio/mpga":
    case "audio/x-mp3":
      return { contentType: "audio/mpeg", filename: "audio.mp3" };
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
    case "video/mp4":
      return { contentType: "audio/mp4", filename: "audio.m4a" };
    case "audio/ogg":
    case "audio/opus":
    case "audio/oga":
    case "application/ogg":
      return { contentType: "audio/ogg", filename: "audio.ogg" };
    case "audio/flac":
    case "audio/x-flac":
      return { contentType: "audio/flac", filename: "audio.flac" };
    default: {
      const sniffed = sniffAudioMagicMimeAndFilename(audioBytes);
      if (sniffed) {
        return sniffed;
      }
      return { contentType: "audio/webm", filename: "audio.webm" };
    }
  }
}

export function resolveOpenAiTtsVoice(
  rawVoiceId: string | undefined,
  options?: {
    defaultVoice?: string;
    voiceMap?: Readonly<Record<string, string>>;
    passthroughUnknownVoices?: boolean;
  },
): string {
  const fallbackVoice = (options?.defaultVoice ?? DEFAULT_OPENAI_TTS_VOICE).trim() || DEFAULT_OPENAI_TTS_VOICE;
  const trimmed = (rawVoiceId ?? "").trim();
  if (trimmed.length === 0) {
    return fallbackVoice;
  }
  const normalizedId = trimmed.toLowerCase();

  if (options?.voiceMap) {
    const mappedOverride = options.voiceMap[normalizedId] ?? options.voiceMap[trimmed];
    if (typeof mappedOverride === "string" && mappedOverride.trim().length > 0) {
      return mappedOverride.trim();
    }
  }

  if (OPENAI_NATIVE_TTS_VOICES.has(normalizedId)) {
    return normalizedId;
  }

  if (Object.hasOwn(SAND_TO_OPENAI_VOICE_MAP, normalizedId)) {
    return SAND_TO_OPENAI_VOICE_MAP[normalizedId]!;
  }

  if (options?.passthroughUnknownVoices === true) {
    return trimmed;
  }

  return fallbackVoice;
}

function normalizeWhisperLanguageHint(rawLanguage: string | undefined): string | undefined {
  if (typeof rawLanguage !== "string") {
    return undefined;
  }
  const trimmed = rawLanguage.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const primary = (trimmed.split(/[-_]/)[0] ?? "").toLowerCase();
  if (primary === "auto" || !/^[a-z]{2}$/.test(primary)) {
    return undefined;
  }
  return primary;
}

function normalizeTtsResponseMimeType(rawContentType: string | null): string {
  const base = (rawContentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/mp3" || base === "audio/mpga" || base === "audio/x-mp3") {
    return "audio/mpeg";
  }
  if (base.startsWith("audio/") && base.length > "audio/".length) {
    return base;
  }
  return "audio/mpeg";
}

function sanitizeUpstreamText(raw: string, apiKey: string): string {
  let out = raw;
  if (apiKey.length >= 4) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > 240) {
    out = `${out.slice(0, 237)}...`;
  }
  return out;
}

function extractSanitizedErrorDetail(rawBody: string, apiKey: string): string {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return "";
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed?.error === "string") {
      return sanitizeUpstreamText(parsed.error, apiKey);
    }
    if (parsed?.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return sanitizeUpstreamText(parsed.error.message, apiKey);
    }
    if (typeof parsed?.message === "string") {
      return sanitizeUpstreamText(parsed.message, apiKey);
    }
  } catch {
    // Fall back to sanitized raw text snippet
  }
  return sanitizeUpstreamText(trimmed, apiKey);
}

function mapUpstreamHttpStatusToConnectError(
  status: number,
  rawBody: string,
  apiKey: string,
): ConnectRpcError {
  if (status === 401 || status === 403) {
    // Never emit 401 Unauthenticated (invalidates OGBS user session) or 403 PermissionDenied (locks UI as paywall)
    return new ConnectRpcError(
      `Upstream audio provider rejected credentials (HTTP ${status})`,
      ConnectCode.FailedPrecondition,
    );
  }
  if (status === 413) {
    return ConnectRpcError.invalidArgument("Audio payload rejected by upstream provider (HTTP 413)");
  }
  if (status === 400 || status === 422) {
    const detail = extractSanitizedErrorDetail(rawBody, apiKey);
    return ConnectRpcError.invalidArgument(
      detail.length > 0
        ? `Upstream audio provider rejected request: ${detail}`
        : `Upstream audio provider rejected request (HTTP ${status})`,
    );
  }
  if (status === 429) {
    return new ConnectRpcError(
      "Upstream audio provider rate limit exceeded (HTTP 429)",
      ConnectCode.ResourceExhausted,
    );
  }
  const detail = extractSanitizedErrorDetail(rawBody, apiKey);
  return ConnectRpcError.unavailable(
    detail.length > 0
      ? `Upstream audio provider unavailable (HTTP ${status}): ${detail}`
      : `Upstream audio provider unavailable (HTTP ${status})`,
  );
}

async function fetchWithDeadlineAndCancel(params: {
  fetchFn: typeof fetch;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  parentSignal?: AbortSignal;
  apiKey: string;
}): Promise<Response> {
  const { fetchFn, url, init, timeoutMs, parentSignal, apiKey } = params;

  if (parentSignal?.aborted) {
    if (parentSignal.reason instanceof ConnectRpcError) {
      throw parentSignal.reason;
    }
    throw new ConnectRpcError("Audio request canceled by client", ConnectCode.Canceled);
  }

  const ac = new AbortController();
  let timedOut = false;
  let clientAborted = false;

  const onParentAbort = () => {
    clientAborted = true;
    ac.abort(parentSignal?.reason);
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  try {
    return await fetchFn(url, {
      ...init,
      signal: ac.signal,
    });
  } catch (err) {
    if (clientAborted || parentSignal?.aborted) {
      if (parentSignal?.reason instanceof ConnectRpcError) {
        throw parentSignal.reason;
      }
      throw new ConnectRpcError("Audio request canceled by client", ConnectCode.Canceled);
    }
    if (timedOut) {
      throw new ConnectRpcError(
        `Upstream audio request timed out after ${timeoutMs}ms`,
        ConnectCode.DeadlineExceeded,
      );
    }
    if (err instanceof ConnectRpcError) {
      throw err;
    }
    const reason = sanitizeUpstreamText(err instanceof Error ? err.message : String(err), apiKey);
    throw ConnectRpcError.unavailable(
      reason.length > 0
        ? `Upstream audio provider unavailable: ${reason}`
        : "Upstream audio provider unavailable",
    );
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export function createAiAudioController(options: AiAudioControllerOptions): AiAudioController {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const resolveRuntimeSettings = () => {
    const rawBaseUrl =
      options.baseUrl ??
      env.OPENAI_AUDIO_BASE_URL ??
      options.config.openaiBaseUrl ??
      DEFAULT_OPENAI_CLOUD_BASE_URL;
    const baseUrl = rawBaseUrl.trim().replace(/\/+$/, "") || DEFAULT_OPENAI_CLOUD_BASE_URL;

    const rawApiKey =
      options.apiKey ?? env.OPENAI_AUDIO_API_KEY ?? options.config.openaiApiKey ?? "";
    const apiKey = rawApiKey.trim();

    const sttModel =
      (options.sttModel ?? env.OPENAI_STT_MODEL ?? DEFAULT_OPENAI_STT_MODEL).trim() ||
      DEFAULT_OPENAI_STT_MODEL;
    const ttsModel =
      (options.ttsModel ?? env.OPENAI_TTS_MODEL ?? DEFAULT_OPENAI_TTS_MODEL).trim() ||
      DEFAULT_OPENAI_TTS_MODEL;
    const defaultVoice =
      (options.defaultVoice ?? env.OPENAI_TTS_DEFAULT_VOICE ?? DEFAULT_OPENAI_TTS_VOICE).trim() ||
      DEFAULT_OPENAI_TTS_VOICE;
    const passthroughUnknownVoices =
      options.passthroughUnknownVoices ??
      (env.OPENAI_TTS_PASSTHROUGH_VOICE === "true" || env.OPENAI_TTS_PASSTHROUGH_VOICE === "1");

    return {
      baseUrl,
      apiKey,
      sttModel,
      ttsModel,
      defaultVoice,
      passthroughUnknownVoices,
    };
  };

  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TTS_TEXT_CHARS;
  const sttTimeoutMs = options.sttTimeoutMs ?? DEFAULT_STT_TIMEOUT_MS;
  const ttsTimeoutMs = options.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;

  const isConfigured = (): boolean => {
    const { baseUrl, apiKey } = resolveRuntimeSettings();
    return isAudioUpstreamConfigured({ baseUrl, apiKey });
  };

  const transcribeAudio = async (
    input: TranscribeAudioInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<TranscribeAudioOutput> => {
    const audio = input?.audio;
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) {
      throw ConnectRpcError.invalidArgument("TranscribeAudio requires non-empty audio bytes");
    }
    if (audio.byteLength > maxAudioBytes) {
      throw ConnectRpcError.invalidArgument(
        `TranscribeAudio audio exceeds maximum size of ${maxAudioBytes} bytes`,
      );
    }

    const settings = resolveRuntimeSettings();
    if (!isAudioUpstreamConfigured({ baseUrl: settings.baseUrl, apiKey: settings.apiKey })) {
      throw new ConnectRpcError(
        "Audio transcription is unavailable: OPENAI_API_KEY is not configured",
        ConnectCode.FailedPrecondition,
      );
    }

    const { contentType, filename } = normalizeAudioMimeAndFilename(input.mimeType, audio);
    const form = new FormData();
    const audioCopy = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
    form.append("file", new Blob([audioCopy], { type: contentType }), filename);
    form.append("model", settings.sttModel);
    form.append("response_format", "json");

    const normalizedLanguage = normalizeWhisperLanguageHint(input.language);
    if (normalizedLanguage) {
      form.append("language", normalizedLanguage);
    }

    const headers: Record<string, string> = {};
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        if (k.toLowerCase() !== "content-type" && typeof v === "string") {
          headers[k] = v;
        }
      }
    }
    if (settings.apiKey.length > 0) {
      headers.Authorization = `Bearer ${settings.apiKey}`;
    }

    const startedAt = performance.now();
    const res = await fetchWithDeadlineAndCancel({
      fetchFn,
      url: `${settings.baseUrl}/audio/transcriptions`,
      init: {
        method: "POST",
        headers,
        body: form,
      },
      timeoutMs: sttTimeoutMs,
      parentSignal: callOptions?.signal,
      apiKey: settings.apiKey,
    });

    const rawBody = await res.text();
    if (!res.ok) {
      throw mapUpstreamHttpStatusToConnectError(res.status, rawBody, settings.apiKey);
    }

    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const respCt = (res.headers.get("content-type") ?? "").toLowerCase();
    if (respCt.startsWith("text/plain")) {
      return {
        text: rawBody,
        transcriptionTimeMs: BigInt(elapsedMs),
      };
    }

    let parsedText = "";
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody) as { text?: unknown };
        parsedText = typeof parsed?.text === "string" ? parsed.text : "";
      } catch {
        throw ConnectRpcError.unavailable("Upstream STT provider returned malformed JSON response");
      }
    }

    return {
      text: parsedText,
      transcriptionTimeMs: BigInt(elapsedMs),
    };
  };

  const textToSpeech = async (
    input: TextToSpeechInput,
    callOptions?: { signal?: AbortSignal },
  ): Promise<TextToSpeechOutput> => {
    const trimmedText = typeof input?.text === "string" ? input.text.trim() : "";
    if (trimmedText.length === 0) {
      throw ConnectRpcError.invalidArgument("TextToSpeech requires non-empty text");
    }
    if (trimmedText.length > maxTextChars) {
      throw ConnectRpcError.invalidArgument(
        `TextToSpeech text exceeds maximum length of ${maxTextChars} characters`,
      );
    }

    let normalizedSpeed: number | undefined;
    if (input.speed !== undefined) {
      const rounded = Number(input.speed.toFixed(4));
      if (!Number.isFinite(input.speed) || rounded < 0.25 || rounded > 4.0) {
        throw ConnectRpcError.invalidArgument("TextToSpeech speed must be between 0.25 and 4.0");
      }
      normalizedSpeed = rounded;
    }

    const settings = resolveRuntimeSettings();
    if (!isAudioUpstreamConfigured({ baseUrl: settings.baseUrl, apiKey: settings.apiKey })) {
      throw new ConnectRpcError(
        "Speech synthesis is unavailable: OPENAI_API_KEY is not configured",
        ConnectCode.FailedPrecondition,
      );
    }

    const resolvedVoice = resolveOpenAiTtsVoice(input.voiceId, {
      defaultVoice: settings.defaultVoice,
      voiceMap: options.voiceMap,
      passthroughUnknownVoices: settings.passthroughUnknownVoices,
    });

    const payload: Record<string, unknown> = {
      model: settings.ttsModel,
      input: trimmedText,
      voice: resolvedVoice,
      response_format: "mp3",
      ...(normalizedSpeed !== undefined ? { speed: normalizedSpeed } : {}),
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        if (typeof v === "string") {
          headers[k] = v;
        }
      }
    }
    headers["Content-Type"] = "application/json";
    if (settings.apiKey.length > 0) {
      headers.Authorization = `Bearer ${settings.apiKey}`;
    }

    const startedAt = performance.now();
    const res = await fetchWithDeadlineAndCancel({
      fetchFn,
      url: `${settings.baseUrl}/audio/speech`,
      init: {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
      timeoutMs: ttsTimeoutMs,
      parentSignal: callOptions?.signal,
      apiKey: settings.apiKey,
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw mapUpstreamHttpStatusToConnectError(res.status, errBody, settings.apiKey);
    }

    const audioBytes = new Uint8Array(await res.arrayBuffer());
    if (audioBytes.byteLength === 0) {
      throw ConnectRpcError.unavailable("Upstream TTS provider returned an empty audio stream");
    }

    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    const mimeType = normalizeTtsResponseMimeType(res.headers.get("content-type"));

    return {
      audio: audioBytes,
      mimeType,
      synthesisTimeMs: BigInt(elapsedMs),
      charStartMs: [],
      charEndMs: [],
    };
  };

  const previewVoice = async (
    input: { voiceId: string; greetingId?: string },
    callOptions?: { signal?: AbortSignal },
  ): Promise<{ audioBase64: string; mimeType: string }> => {
    const normalizedGreetingId = (input?.greetingId ?? "").trim().toLowerCase();
    const greetingText =
      (normalizedGreetingId.length > 0 && Object.hasOwn(SAND_VOICE_GREETING_TEXTS, normalizedGreetingId)
        ? SAND_VOICE_GREETING_TEXTS[normalizedGreetingId]
        : undefined) ?? SAND_VOICE_GREETING_TEXTS["how-i-sound"]!;

    const out = await textToSpeech(
      {
        text: greetingText,
        voiceId: input?.voiceId,
        isVoicePreview: true,
      },
      callOptions,
    );

    return {
      audioBase64: Buffer.from(
        out.audio.buffer,
        out.audio.byteOffset,
        out.audio.byteLength,
      ).toString("base64"),
      mimeType: out.mimeType,
    };
  };

  return {
    isConfigured,
    transcribeAudio,
    textToSpeech,
    previewVoice,
  };
}

function coerceAudioBytes(rawAudio: unknown): Uint8Array {
  if (rawAudio instanceof Uint8Array) {
    return rawAudio;
  }
  if (typeof rawAudio === "string" && rawAudio.length > 0) {
    return new Uint8Array(Buffer.from(rawAudio, "base64"));
  }
  return new Uint8Array(0);
}

/**
 * Registers `aiserver.v1.AiService/TranscribeAudio` and `aiserver.v1.AiService/TextToSpeech`
 * (plus optional `aiserver.v1.GrokBotService/SetGrokBotAgentVoice` when `params.setAgentVoice` is supplied)
 * onto the ConnectRPC unary dispatcher and returns the underlying `AiAudioController`.
 */
export function registerAiAudioController(
  params: RegisterAiAudioControllerParams,
): AiAudioController {
  const controller = createAiAudioController(params);

  params.registerUnary("aiserver.v1.AiService", "TranscribeAudio", async (req, _principal, ctx) => {
    const out = await controller.transcribeAudio(
      {
        audio: coerceAudioBytes(req?.audio),
        mimeType: typeof req?.mimeType === "string" ? req.mimeType : undefined,
        language: typeof req?.language === "string" ? req.language : undefined,
      },
      { signal: ctx.signal },
    );
    return {
      text: out.text,
      transcriptionTimeMs: out.transcriptionTimeMs,
    };
  });

  params.registerUnary("aiserver.v1.AiService", "TextToSpeech", async (req, _principal, ctx) => {
    const out = await controller.textToSpeech(
      {
        text: typeof req?.text === "string" ? req.text : "",
        voiceId: typeof req?.voiceId === "string" ? req.voiceId : undefined,
        language: typeof req?.language === "string" ? req.language : undefined,
        speed: typeof req?.speed === "number" ? req.speed : undefined,
        withTimestamps: typeof req?.withTimestamps === "boolean" ? req.withTimestamps : undefined,
        isVoicePreview: typeof req?.isVoicePreview === "boolean" ? req.isVoicePreview : undefined,
      },
      { signal: ctx.signal },
    );
    return {
      audio: out.audio,
      mimeType: out.mimeType,
      synthesisTimeMs: out.synthesisTimeMs,
      charStartMs: out.charStartMs,
      charEndMs: out.charEndMs,
    };
  });

  if (params.setAgentVoice) {
    const setAgentVoiceFn = params.setAgentVoice;
    params.registerUnary(
      "aiserver.v1.GrokBotService",
      "SetGrokBotAgentVoice",
      async (req, principal, ctx) => {
        const id = typeof req?.id === "string" ? req.id.trim() : "";
        if (id.length === 0) {
          throw ConnectRpcError.invalidArgument("SetGrokBotAgentVoice requires non-empty agent id");
        }
        let voiceSpeed: number | undefined;
        if (typeof req?.voiceSpeed === "number") {
          const rounded = Number(req.voiceSpeed.toFixed(4));
          if (!Number.isFinite(req.voiceSpeed) || rounded < 0.25 || rounded > 4.0) {
            throw ConnectRpcError.invalidArgument(
              "SetGrokBotAgentVoice voiceSpeed must be between 0.25 and 4.0",
            );
          }
          voiceSpeed = rounded;
        }
        return await setAgentVoiceFn(
          {
            id,
            voiceId: typeof req?.voiceId === "string" ? req.voiceId : undefined,
            voiceSpeed,
            voiceLanguage: typeof req?.voiceLanguage === "string" ? req.voiceLanguage : undefined,
          },
          principal,
          ctx,
        );
      },
    );
  }

  return controller;
}
