import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";

import { loadOpenGrokBotConfig, type OpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  DEFAULT_OPENAI_TTS_VOICE,
  OPENAI_NATIVE_TTS_VOICES,
  SAND_TO_OPENAI_VOICE_MAP,
  SAND_VOICE_GREETING_TEXTS,
  createAiAudioController,
  isAudioUpstreamConfigured,
  isPlaceholderAudioApiKey,
  normalizeAudioMimeAndFilename,
  registerAiAudioController,
  resolveOpenAiTtsVoice,
  type RegisterConnectUnaryFn,
} from "../src/ogbs/edge/ai-audio-controller.ts";
import { HttpEdgeServer } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import {
  PkceAuthController,
  type AuthenticatedPrincipal,
} from "../src/ogbs/edge/pkce-auth-controller.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectCode,
  ConnectCodec,
  ConnectEnvelopeDecoder,
  ConnectRpcError,
  encodeConnectEnvelopeFrame,
  gzipDecompressBytes,
  type ConnectHandlerContext,
  type ConnectRpcDispatcher,
  type ConnectUnaryHandler,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";

const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const WORKTREE_SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-i4-grokbot-117-audio.png",
);
const MAIN_REPO_SCREENSHOT_PATH = path.join(
  MAIN_REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-i4-grokbot-117-audio.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
  intervalMs = 40,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited
    }
  }
}

/**
 * Synthesizes a valid RIFF/WAVE 16-bit signed mono PCM sine-wave chord in pure TypeScript.
 */
function synthesizeSineWavBuffer(options?: {
  sampleRateHz?: number;
  durationMs?: number;
  freqHz?: number;
}): Uint8Array {
  const sampleRate = options?.sampleRateHz ?? 16_000;
  const durationMs = options?.durationMs ?? 450;
  const freqHz = options?.freqHz ?? 440;
  const numSamples = Math.max(64, Math.floor((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(1, 22); // NumChannels = 1
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // ByteRate
  buf.writeUInt16LE(2, 32); // BlockAlign
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.min(1, i / 320, (numSamples - i) / 320);
    const sample =
      envelope *
      (0.6 * Math.sin(2 * Math.PI * freqHz * t) + 0.3 * Math.sin(2 * Math.PI * freqHz * 1.25 * t));
    const pcm16 = Math.max(-32767, Math.min(32767, Math.round(sample * 22_000)));
    buf.writeInt16LE(pcm16, 44 + i * 2);
  }

  return new Uint8Array(buf);
}

/**
 * Synthesizes a genuine playable MPEG-1 Layer III (`audio/mpeg`) sine-wave clip via local `/usr/bin/ffmpeg`
 * (falling back to a valid ID3 + MPEG-1 Layer III silent frame sequence if ffmpeg is absent).
 */
function synthesizePlayableMp3Buffer(durationSec = 2.4, freqHz = 440): Uint8Array {
  if (fs.existsSync("/usr/bin/ffmpeg")) {
    const out = execFileSync(
      "/usr/bin/ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${freqHz}:sample_rate=24000:duration=${durationSec}`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        "-f",
        "mp3",
        "pipe:1",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    return new Uint8Array(out);
  }

  // Fallback: ID3v2 header + 24 valid 128kbps 44.1kHz mono MPEG-1 Layer III frames (417 bytes each)
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = Buffer.alloc(417, 0);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0xc4;
  return new Uint8Array(Buffer.concat([id3, ...Array.from({ length: 24 }, () => frame)]));
}

interface CapturedTranscriptionRequest {
  authorization: string | undefined;
  contentType: string;
  fileName: string;
  fileType: string;
  fileBytes: Uint8Array;
  model: string;
  responseFormat: string;
  language?: string;
}

interface CapturedSpeechRequest {
  authorization: string | undefined;
  contentType: string;
  body: {
    model?: string;
    input?: string;
    voice?: string;
    response_format?: string;
    speed?: number;
  };
}

interface CapturedChatRequest {
  authorization: string | undefined;
  body: {
    model?: string;
    stream?: boolean;
    messages?: Array<{ role: string; content?: unknown; [k: string]: unknown }>;
    tools?: Array<{ type: string; function?: { name?: string } }>;
  };
}

interface LocalMockOpenAIAudioAndChatServer {
  baseUrl: string;
  port: number;
  transcriptionRequests: CapturedTranscriptionRequest[];
  speechRequests: CapturedSpeechRequest[];
  chatRequests: CapturedChatRequest[];
  setTranscriptionResponder(
    fn: (
      captured: CapturedTranscriptionRequest,
      res: http.ServerResponse,
    ) => void | Promise<void>,
  ): void;
  setSpeechResponder(
    fn: (captured: CapturedSpeechRequest, res: http.ServerResponse) => void | Promise<void>,
  ): void;
  setChatResponder(
    fn: (captured: CapturedChatRequest, res: http.ServerResponse) => void | Promise<void>,
  ): void;
  resetCounts(): void;
  close(): Promise<void>;
}

async function startLocalMockOpenAIAudioAndChatServer(): Promise<LocalMockOpenAIAudioAndChatServer> {
  const cachedPlayableMp3 = Buffer.from(synthesizePlayableMp3Buffer(2.5, 440));
  const transcriptionRequests: CapturedTranscriptionRequest[] = [];
  const speechRequests: CapturedSpeechRequest[] = [];
  const chatRequests: CapturedChatRequest[] = [];

  const defaultTranscriptionResponder = (
    captured: CapturedTranscriptionRequest,
    res: http.ServerResponse,
  ) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        text: `Transcribed (${captured.fileName}, ${captured.fileBytes.byteLength}B, lang=${captured.language ?? "auto"})`,
      }),
    );
  };

  const defaultSpeechResponder = (_captured: CapturedSpeechRequest, res: http.ServerResponse) => {
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": cachedPlayableMp3.byteLength,
    });
    res.end(cachedPlayableMp3);
  };

  let transcriptionResponder: (
    captured: CapturedTranscriptionRequest,
    res: http.ServerResponse,
  ) => void | Promise<void> = defaultTranscriptionResponder;
  let speechResponder: (
    captured: CapturedSpeechRequest,
    res: http.ServerResponse,
  ) => void | Promise<void> = defaultSpeechResponder;
  let chatResponder:
    | ((captured: CapturedChatRequest, res: http.ServerResponse) => void | Promise<void>)
    | undefined;

  for (let attempt = 0; attempt < 12; attempt++) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const rawBuf = Buffer.concat(chunks);
          const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
          const authHeader =
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
          const ctHeader =
            typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";

          if (req.method === "POST" && urlPath === "/v1/audio/transcriptions") {
            const syntheticReq = new Request("http://127.0.0.1/v1/audio/transcriptions", {
              method: "POST",
              headers: { "content-type": ctHeader },
              body: rawBuf,
            });
            const formData = await syntheticReq.formData();
            const filePart = formData.get("file");
            assert.ok(filePart instanceof File, "Expected multipart 'file' part to be a File");
            const fileBytes = new Uint8Array(await filePart.arrayBuffer());
            const langVal = formData.get("language");
            const captured: CapturedTranscriptionRequest = {
              authorization: authHeader,
              contentType: ctHeader,
              fileName: filePart.name,
              fileType: filePart.type,
              fileBytes,
              model: String(formData.get("model") ?? ""),
              responseFormat: String(formData.get("response_format") ?? ""),
              ...(typeof langVal === "string" ? { language: langVal } : {}),
            };
            transcriptionRequests.push(captured);
            await transcriptionResponder(captured, res);
            return;
          }

          if (req.method === "POST" && urlPath === "/v1/audio/speech") {
            const body = (rawBuf.length > 0 ? JSON.parse(rawBuf.toString("utf8")) : {}) as CapturedSpeechRequest["body"];
            const captured: CapturedSpeechRequest = {
              authorization: authHeader,
              contentType: ctHeader,
              body,
            };
            speechRequests.push(captured);
            await speechResponder(captured, res);
            return;
          }

          if (req.method === "POST" && urlPath === "/v1/chat/completions") {
            const parsed = (rawBuf.length > 0 ? JSON.parse(rawBuf.toString("utf8")) : {}) as CapturedChatRequest["body"];
            const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
            if (!hasTools) {
              // Background auxiliary memory/title helper
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
              });
              res.write(
                `data: ${JSON.stringify({
                  id: `chatcmpl-aux-${Date.now()}`,
                  model: parsed.model || "gpt-4.1",
                  choices: [{ index: 0, delta: { content: "NONE" }, finish_reason: "stop" }],
                  usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
                })}\n\n`,
              );
              res.write("data: [DONE]\n\n");
              res.end();
              return;
            }
            const captured: CapturedChatRequest = {
              authorization: authHeader,
              body: parsed,
            };
            chatRequests.push(captured);
            if (chatResponder) {
              await chatResponder(captured, res);
              return;
            }
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: `Unhandled mock route ${req.method} ${urlPath}` } }));
        })().catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: { message: String(err) } }));
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    if (RESERVED_HOST_PORTS.has(addr.port)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }

    return {
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      port: addr.port,
      transcriptionRequests,
      speechRequests,
      chatRequests,
      setTranscriptionResponder(fn) {
        transcriptionResponder = fn;
      },
      setSpeechResponder(fn) {
        speechResponder = fn;
      },
      setChatResponder(fn) {
        chatResponder = fn;
      },
      resetCounts() {
        transcriptionRequests.length = 0;
        speechRequests.length = 0;
        chatRequests.length = 0;
        transcriptionResponder = defaultTranscriptionResponder;
        speechResponder = defaultSpeechResponder;
      },
      async close() {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Failed to bind unreserved local port for Mock OpenAI Audio Server");
}

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const getRes = await fetch(
    `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(uuid)}&mode=login&redirectTarget=sand`,
  );
  assert.equal(getRes.status, 200);

  const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid, challenge, password, action: "approve" }),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const tokens = (await pollRes.json()) as { accessToken: string };
  assert.ok(tokens.accessToken && tokens.accessToken.length > 20);
  return tokens.accessToken;
}

async function callConnectJson<T = any>(
  baseUrl: string,
  rpcPath: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

/**
 * Starts a lightweight standalone `HttpEdgeServer` + `PkceAuthController` + `ConnectCodec`
 * mounting `registerAiAudioController` for rapid wire-level protocol tests.
 */
async function startStandaloneAudioEdgeServer(options: {
  openaiBaseUrl: string;
  openaiApiKey: string;
  readMaxBytes?: number;
  maxAudioBytes?: number;
  maxTextChars?: number;
  sttTimeoutMs?: number;
  ttsTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-audio-edge-"));
  const adminPassword = `pw_${crypto.randomUUID().slice(0, 10)}`;
  const cfg: OpenGrokBotConfig = {
    ...loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: tmpDir,
      ADMIN_LOGIN_PASSWORD: adminPassword,
      OPENAI_BASE_URL: options.openaiBaseUrl,
      OPENAI_API_KEY: options.openaiApiKey,
      OPENAI_MODEL: "gpt-4.1",
    }),
  };

  const auth = new PkceAuthController(cfg);
  const codec = new ConnectCodec({
    ...(options.readMaxBytes !== undefined ? { readMaxBytes: options.readMaxBytes } : {}),
  });

  const unary: Record<string, ConnectUnaryHandler> = {};
  const implementedReadMethods = new Set<string>();
  const agentVoices = new Map<
    string,
    { voiceId?: string; voiceSpeed?: number; voiceLanguage?: string }
  >();

  const registerUnary: RegisterConnectUnaryFn = (
    serviceFullName,
    methodName,
    handler,
    regOpts,
  ) => {
    const fullKey = `${serviceFullName}/${methodName}`;
    implementedReadMethods.add(fullKey);
    implementedReadMethods.add(methodName);
    unary[fullKey] = async (req, ctx) => {
      const principal: AuthenticatedPrincipal = regOpts?.allowUnauthenticated
        ? (auth.authenticateRequest(ctx.req) ?? {
            userId: 1,
            authId: auth.getDefaultOwnerProfile().authId,
            email: auth.getDefaultOwnerProfile().email,
            sub: auth.getDefaultOwnerProfile().authId,
          })
        : (() => {
            const p = auth.authenticateRequest(ctx.req);
            if (!p) {
              throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
            }
            return p;
          })();
      const out = await handler(req, principal, ctx);
      return new ctx.method.O(out as PartialMessage<AnyMessage>);
    };
  };

  const controller = registerAiAudioController({
    registerUnary,
    config: cfg,
    fetchImpl: options.fetchImpl,
    maxAudioBytes: options.maxAudioBytes,
    maxTextChars: options.maxTextChars,
    sttTimeoutMs: options.sttTimeoutMs,
    ttsTimeoutMs: options.ttsTimeoutMs,
    setAgentVoice: ({ id, voiceId, voiceSpeed, voiceLanguage }) => {
      const normalizedVoiceId =
        voiceId === undefined ? agentVoices.get(id)?.voiceId : voiceId === "" ? undefined : voiceId;
      const next = {
        ...(normalizedVoiceId !== undefined ? { voiceId: normalizedVoiceId } : {}),
        ...(voiceSpeed !== undefined ? { voiceSpeed } : {}),
        ...(voiceLanguage !== undefined ? { voiceLanguage } : {}),
      };
      agentVoices.set(id, next);
      return {
        agent: {
          agentId: id,
          name: `Agent ${id}`,
          ...next,
        },
      };
    },
  });

  const dispatcher: ConnectRpcDispatcher = {
    unary,
    serverStream: {},
    implementedReadMethods,
    enablePrunedReadOnlyFallback: true,
    authorizeFallback: async (req) => {
      if (!auth.authenticateRequest(req)) {
        throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
      }
    },
  };

  const httpServer = new HttpEdgeServer({
    config: cfg,
    auth,
    codec,
    dispatcher,
  });
  const port = await httpServer.listen();
  cfg.listenPort = port;
  cfg.publicBaseUrl = httpServer.listenUrl;

  const accessToken = await loginModeAPkce(httpServer.listenUrl, adminPassword);

  return {
    baseUrl: httpServer.listenUrl,
    accessToken,
    controller,
    agentVoices,
    async close() {
      await httpServer.close();
      auth.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

/**
 * Mounts `registerAiAudioController` + `SetGrokBotAgentVoice` voice projection onto a booted
 * `RunningOpenGrokBotService` instance without touching `grokbot-service-adapter.ts`.
 */
function mountAudioControllerOnRunningService(service: RunningOpenGrokBotService) {
  const dispatcher = (
    service.httpServer as unknown as { dispatcher: ConnectRpcDispatcher }
  ).dispatcher;
  assert.ok(dispatcher?.unary, "Expected ConnectRpcDispatcher on service.httpServer");
  const mutableUnary = dispatcher.unary as Record<string, ConnectUnaryHandler>;
  const mutableReadMethods = dispatcher.implementedReadMethods as Set<string> | undefined;

  const voiceSettingsByAgent = new Map<
    string,
    { voiceId?: string; voiceSpeed?: number; voiceLanguage?: string }
  >();

  const registerUnary: RegisterConnectUnaryFn = (
    serviceFullName,
    methodName,
    handler,
    options,
  ) => {
    const fullKey = `${serviceFullName}/${methodName}`;
    mutableReadMethods?.add(fullKey);
    mutableReadMethods?.add(methodName);
    mutableUnary[fullKey] = async (req: AnyMessage, ctx: ConnectHandlerContext) => {
      const principal = options?.allowUnauthenticated
        ? (service.auth.authenticateRequest(ctx.req) ?? {
            userId: 1,
            authId: service.auth.getDefaultOwnerProfile().authId,
            email: service.auth.getDefaultOwnerProfile().email,
            sub: service.auth.getDefaultOwnerProfile().authId,
          })
        : (() => {
            const p = service.auth.authenticateRequest(ctx.req);
            if (!p) {
              throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
            }
            return p;
          })();
      const out = await handler(req, principal, ctx);
      return new ctx.method.O(out as PartialMessage<AnyMessage>);
    };
  };

  const applyVoiceProjection = (agentMsg: any): void => {
    if (!agentMsg || typeof agentMsg !== "object") return;
    const aid = String(agentMsg.agentId || agentMsg.id || "");
    const voiceCfg = voiceSettingsByAgent.get(aid);
    if (!voiceCfg) return;
    if (voiceCfg.voiceId !== undefined) agentMsg.voiceId = voiceCfg.voiceId;
    if (voiceCfg.voiceSpeed !== undefined) agentMsg.voiceSpeed = voiceCfg.voiceSpeed;
    if (voiceCfg.voiceLanguage !== undefined) agentMsg.voiceLanguage = voiceCfg.voiceLanguage;
  };

  const origListAgents = mutableUnary["aiserver.v1.GrokBotService/ListGrokBotAgents"];
  if (origListAgents) {
    mutableUnary["aiserver.v1.GrokBotService/ListGrokBotAgents"] = async (req, ctx) => {
      const out = (await origListAgents(req, ctx)) as any;
      if (Array.isArray(out?.agents)) {
        for (const a of out.agents) applyVoiceProjection(a);
      }
      return out;
    };
  }

  const origGetAgent = mutableUnary["aiserver.v1.GrokBotService/GetGrokBotAgent"];
  if (origGetAgent) {
    mutableUnary["aiserver.v1.GrokBotService/GetGrokBotAgent"] = async (req, ctx) => {
      const out = (await origGetAgent(req, ctx)) as any;
      applyVoiceProjection(out?.agent);
      return out;
    };
  }

  const GetAgentReqType = lookupMessageType("aiserver.v1.GetGrokBotAgentRequest")!;

  return registerAiAudioController({
    registerUnary,
    config: service.config,
    setAgentVoice: async ({ id, voiceId, voiceSpeed, voiceLanguage }, _principal, ctx) => {
      const prev = voiceSettingsByAgent.get(id) ?? {};
      const nextVoiceId = voiceId === undefined ? prev.voiceId : voiceId === "" ? undefined : voiceId;
      const next = {
        ...(nextVoiceId !== undefined ? { voiceId: nextVoiceId } : {}),
        ...(voiceSpeed !== undefined
          ? { voiceSpeed }
          : prev.voiceSpeed !== undefined
            ? { voiceSpeed: prev.voiceSpeed }
            : {}),
        ...(voiceLanguage !== undefined
          ? { voiceLanguage }
          : prev.voiceLanguage !== undefined
            ? { voiceLanguage: prev.voiceLanguage }
            : {}),
      };
      voiceSettingsByAgent.set(id, next);

      if (origGetAgent) {
        const fetched = (await origGetAgent(
          new GetAgentReqType({ agentId: id }),
          ctx,
        )) as any;
        if (fetched?.agent) {
          applyVoiceProjection(fetched.agent);
          return { agent: fetched.agent };
        }
      }
      return {
        agent: {
          agentId: id,
          ...next,
        },
      };
    },
  });
}

async function streamVoiceMemoSendMessageSse(
  res: http.ServerResponse,
  options: {
    callId: string;
    content: string;
    voiceMemo: boolean;
  },
): Promise<void> {
  const argsJson = JSON.stringify({
    type: "text",
    content: options.content,
    ...(options.voiceMemo ? { voice_memo: true } : {}),
  });

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
  });

  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${options.callId}`,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant" } }],
    })}\n\n`,
  );

  const mid = Math.max(1, Math.floor(argsJson.length / 2));
  const parts = [argsJson.slice(0, mid), argsJson.slice(mid)];
  for (let i = 0; i < parts.length; i++) {
    const isFirst = i === 0;
    const isLast = i === parts.length - 1;
    res.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${options.callId}`,
        model: "gpt-4.1",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  ...(isFirst ? { id: options.callId, type: "function" } : {}),
                  function: {
                    ...(isFirst ? { name: "SendMessage" } : {}),
                    arguments: parts[i],
                  },
                },
              ],
            },
            ...(isLast ? { finish_reason: "tool_calls" } : {}),
          },
        ],
        ...(isLast ? { usage: { prompt_tokens: 180, completion_tokens: 36, total_tokens: 216 } } : {}),
      })}\n\n`,
    );
    if (!isLast) await sleep(10);
  }

  res.write("data: [DONE]\n\n");
  res.end();
}

function writeCleanStopSse(res: http.ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-stop-${Date.now()}`,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 210, completion_tokens: 1, total_tokens: 211 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

test("M5-I4.1: normalizeAudioMimeAndFilename magic byte sniffing & MIME parameter normalization", () => {
  const wavBytes = synthesizeSineWavBuffer({ durationMs: 60 });
  const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
  const oggBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00]);
  const id3Mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
  const syncMp3Bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
  const flacBytes = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const m4aBytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  const unknownBytes = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);

  // Explicit MIME types with codec parameters
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/webm;codecs=opus", unknownBytes), {
    contentType: "audio/webm",
    filename: "audio.webm",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/x-wav; rate=16000", unknownBytes), {
    contentType: "audio/wav",
    filename: "audio.wav",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/mp3", unknownBytes), {
    contentType: "audio/mpeg",
    filename: "audio.mp3",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/x-m4a", unknownBytes), {
    contentType: "audio/mp4",
    filename: "audio.m4a",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/opus", unknownBytes), {
    contentType: "audio/ogg",
    filename: "audio.ogg",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("audio/x-flac", unknownBytes), {
    contentType: "audio/flac",
    filename: "audio.flac",
  });

  // Magic-byte sniffing when MIME is empty or application/octet-stream
  assert.deepEqual(normalizeAudioMimeAndFilename("", wavBytes), {
    contentType: "audio/wav",
    filename: "audio.wav",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("application/octet-stream", webmBytes), {
    contentType: "audio/webm",
    filename: "audio.webm",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename(undefined, oggBytes), {
    contentType: "audio/ogg",
    filename: "audio.ogg",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("", id3Mp3Bytes), {
    contentType: "audio/mpeg",
    filename: "audio.mp3",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("application/octet-stream", syncMp3Bytes), {
    contentType: "audio/mpeg",
    filename: "audio.mp3",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("", flacBytes), {
    contentType: "audio/flac",
    filename: "audio.flac",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename(undefined, m4aBytes), {
    contentType: "audio/mp4",
    filename: "audio.m4a",
  });
  assert.deepEqual(normalizeAudioMimeAndFilename("application/octet-stream", unknownBytes), {
    contentType: "audio/webm",
    filename: "audio.webm",
  });
});

test("M5-I4.2: resolveOpenAiTtsVoice covers all 28 SAND_VOICES, 11 OpenAI voices, custom map & passthrough", () => {
  const canonicalSandVoices = [
    "altair", "ara", "atlas", "aurora", "carina", "castor", "celeste", "cosmo", "eve", "helios",
    "helix", "iris", "kepler", "leo", "liora", "lumen", "luna", "lux", "naksh", "orion",
    "perseus", "rex", "rigel", "sal", "sirius", "ursa", "zagan", "zenith",
  ];
  assert.equal(Object.keys(SAND_TO_OPENAI_VOICE_MAP).length, 28);
  for (const sandId of canonicalSandVoices) {
    const resolved = resolveOpenAiTtsVoice(sandId.toUpperCase());
    assert.equal(OPENAI_NATIVE_TTS_VOICES.has(resolved), true, `Expected ${sandId} -> valid OpenAI voice, got ${resolved}`);
  }

  assert.equal(resolveOpenAiTtsVoice("ara"), "nova");
  assert.equal(resolveOpenAiTtsVoice("eve"), "shimmer");
  assert.equal(resolveOpenAiTtsVoice("rex"), "onyx");
  assert.equal(resolveOpenAiTtsVoice("atlas"), "alloy");
  assert.equal(resolveOpenAiTtsVoice("verse"), "verse");
  assert.equal(resolveOpenAiTtsVoice(undefined), DEFAULT_OPENAI_TTS_VOICE);
  assert.equal(resolveOpenAiTtsVoice("  ", { defaultVoice: "sage" }), "sage");

  // Custom voiceMap takes precedence over built-in mapping
  assert.equal(
    resolveOpenAiTtsVoice("ara", { voiceMap: { ara: "coral" } }),
    "coral",
  );

  // Unknown custom TTS voices (e.g. Kokoro/Piper)
  assert.equal(
    resolveOpenAiTtsVoice("af_bella", { passthroughUnknownVoices: false, defaultVoice: "alloy" }),
    "alloy",
  );
  assert.equal(
    resolveOpenAiTtsVoice("af_bella", { passthroughUnknownVoices: true }),
    "af_bella",
  );
});

test("M5-I4.3: AiService/TranscribeAudio & AiService/TextToSpeech wire round-trip over application/proto, application/connect+proto & application/json", async () => {
  const mockAudio = await startLocalMockOpenAIAudioAndChatServer();
  const mockApiKey = "ogbs-local-mock-m5-token-77";
  const edge = await startStandaloneAudioEdgeServer({
    openaiBaseUrl: mockAudio.baseUrl,
    openaiApiKey: mockApiKey,
  });

  const TranscribeReq = lookupMessageType("aiserver.v1.TranscribeAudioRequest")!;
  const TranscribeRes = lookupMessageType("aiserver.v1.TranscribeAudioResponse")!;
  const TtsReq = lookupMessageType("aiserver.v1.TextToSpeechRequest")!;
  const TtsRes = lookupMessageType("aiserver.v1.TextToSpeechResponse")!;

  try {
    const wavClip = synthesizeSineWavBuffer({ sampleRateHz: 16_000, durationMs: 320, freqHz: 523.25 });

    // 1. application/proto binary wire round-trip
    const protoSttReqBytes = new TranscribeReq({
      audio: wavClip,
      mimeType: "audio/wav; codecs=1",
      language: "zh-CN",
    }).toBinary();

    const protoSttHttpRes = await fetch(`${edge.baseUrl}/aiserver.v1.AiService/TranscribeAudio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${edge.accessToken}`,
      },
      body: protoSttReqBytes,
    });
    assert.equal(protoSttHttpRes.status, 200);
    assert.equal(protoSttHttpRes.headers.get("content-type"), "application/proto");
    const protoSttDecoded = TranscribeRes.fromBinary(
      new Uint8Array(await protoSttHttpRes.arrayBuffer()),
    ) as any;
    assert.equal(
      protoSttDecoded.text,
      `Transcribed (audio.wav, ${wavClip.byteLength}B, lang=zh)`,
    );
    assert.equal(typeof protoSttDecoded.transcriptionTimeMs, "bigint");
    assert.ok(protoSttDecoded.transcriptionTimeMs >= 0n);

    assert.equal(mockAudio.transcriptionRequests.length, 1);
    const sttCap1 = mockAudio.transcriptionRequests[0]!;
    assert.equal(sttCap1.authorization, `Bearer ${mockApiKey}`);
    assert.ok(sttCap1.contentType.startsWith("multipart/form-data; boundary="));
    assert.equal(sttCap1.fileName, "audio.wav");
    assert.equal(sttCap1.fileType, "audio/wav");
    assert.deepEqual(sttCap1.fileBytes, wavClip);
    assert.equal(sttCap1.model, "whisper-1");
    assert.equal(sttCap1.responseFormat, "json");
    assert.equal(sttCap1.language, "zh");

    const protoTtsReqBytes = new TtsReq({
      text: "  Hello from binary ConnectRPC speech synthesis!  ",
      voiceId: "ara",
      speed: 1.25,
      withTimestamps: true,
    }).toBinary();
    const protoTtsHttpRes = await fetch(`${edge.baseUrl}/aiserver.v1.AiService/TextToSpeech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${edge.accessToken}`,
      },
      body: protoTtsReqBytes,
    });
    assert.equal(protoTtsHttpRes.status, 200);
    const protoTtsDecoded = TtsRes.fromBinary(
      new Uint8Array(await protoTtsHttpRes.arrayBuffer()),
    ) as any;
    assert.equal(protoTtsDecoded.mimeType, "audio/mpeg");
    assert.ok(protoTtsDecoded.audio instanceof Uint8Array && protoTtsDecoded.audio.byteLength > 2000);
    assert.equal(typeof protoTtsDecoded.synthesisTimeMs, "bigint");
    assert.deepEqual(protoTtsDecoded.charStartMs, []);
    assert.deepEqual(protoTtsDecoded.charEndMs, []);

    assert.equal(mockAudio.speechRequests.length, 1);
    assert.deepEqual(mockAudio.speechRequests[0]!.body, {
      model: "tts-1",
      input: "Hello from binary ConnectRPC speech synthesis!",
      voice: "nova",
      response_format: "mp3",
      speed: 1.25,
    });

    // 2. application/connect+proto enveloped wire round-trip (both STT & TTS)
    const oggHeaderClip = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x11, 0x22, 0x33, 0x44]);
    const envSttFrame = encodeConnectEnvelopeFrame(
      0x00,
      new TranscribeReq({
        audio: oggHeaderClip,
        mimeType: "application/octet-stream",
        language: "auto",
      }).toBinary(),
    );
    const envSttRes = await fetch(`${edge.baseUrl}/aiserver.v1.AiService/TranscribeAudio`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${edge.accessToken}`,
      },
      body: envSttFrame,
    });
    assert.equal(envSttRes.status, 200);
    assert.equal(envSttRes.headers.get("content-type"), "application/connect+proto");
    const sttDecoder = new ConnectEnvelopeDecoder();
    const sttFrames = sttDecoder.push(new Uint8Array(await envSttRes.arrayBuffer()));
    assert.equal(sttFrames.length, 2);
    assert.equal(sttFrames[1]!.flags & CONNECT_FLAG_END_STREAM, CONNECT_FLAG_END_STREAM);
    const sttDataBytes =
      (sttFrames[0]!.flags & CONNECT_FLAG_COMPRESSED) !== 0
        ? await gzipDecompressBytes(sttFrames[0]!.data)
        : sttFrames[0]!.data;
    const envSttMsg = TranscribeRes.fromBinary(sttDataBytes) as any;
    assert.equal(envSttMsg.text, `Transcribed (audio.ogg, ${oggHeaderClip.byteLength}B, lang=auto)`);
    assert.equal(mockAudio.transcriptionRequests[1]!.language, undefined);

    const envTtsFrame = encodeConnectEnvelopeFrame(
      0x00,
      new TtsReq({
        text: "Enveloped Connect+Proto TTS check.",
        voiceId: "rex",
        withTimestamps: true,
      }).toBinary(),
    );
    const envTtsRes = await fetch(`${edge.baseUrl}/aiserver.v1.AiService/TextToSpeech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${edge.accessToken}`,
      },
      body: envTtsFrame,
    });
    assert.equal(envTtsRes.status, 200);
    const ttsDecoder = new ConnectEnvelopeDecoder();
    const ttsFrames = ttsDecoder.push(new Uint8Array(await envTtsRes.arrayBuffer()));
    assert.equal(ttsFrames.length, 2);
    const ttsDataBytes =
      (ttsFrames[0]!.flags & CONNECT_FLAG_COMPRESSED) !== 0
        ? await gzipDecompressBytes(ttsFrames[0]!.data)
        : ttsFrames[0]!.data;
    const envTtsMsg = TtsRes.fromBinary(ttsDataBytes) as any;
    assert.equal(envTtsMsg.mimeType, "audio/mpeg");
    assert.ok(envTtsMsg.audio.byteLength > 2000);
    assert.equal(mockAudio.speechRequests[1]!.body.voice, "onyx");
    assert.equal("speed" in mockAudio.speechRequests[1]!.body, false);

    // 3. application/json ProtoJSON wire round-trip (audio/mp3 -> audio/mpeg & audio/wav preservation)
    mockAudio.setSpeechResponder((_cap, res) => {
      res.writeHead(200, { "Content-Type": "audio/mp3; charset=binary" });
      res.end(Buffer.from(wavClip));
    });

    const jsonSttRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      {
        audio: Buffer.from(wavClip).toString("base64"),
        mimeType: "audio/wav",
        language: "en-US",
      },
      edge.accessToken,
    );
    assert.equal(jsonSttRes.status, 200);
    assert.equal(jsonSttRes.data.text, `Transcribed (audio.wav, ${wavClip.byteLength}B, lang=en)`);

    const jsonTtsRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TextToSpeech",
      {
        text: "ProtoJSON TTS test",
        voiceId: "celeste",
        withTimestamps: true,
      },
      edge.accessToken,
    );
    assert.equal(jsonTtsRes.status, 200);
    assert.equal(jsonTtsRes.data.mimeType, "audio/mpeg");
    assert.deepEqual(
      new Uint8Array(Buffer.from(jsonTtsRes.data.audio, "base64")),
      wavClip,
    );
    assert.equal(mockAudio.speechRequests[2]!.body.voice, "sage");
  } finally {
    await edge.close();
    await mockAudio.close();
  }
});

test("M5-I4.4: Northbound 401 auth guard, keyless & placeholder FailedPrecondition (0 outbound requests), and StreamStt 501 Unimplemented", async () => {
  const mockAudio = await startLocalMockOpenAIAudioAndChatServer();
  const wavClip = synthesizeSineWavBuffer({ durationMs: 80 });

  // Part A: Unauthenticated northbound calls rejected with 401 and 0 mock hits
  const authedEdge = await startStandaloneAudioEdgeServer({
    openaiBaseUrl: mockAudio.baseUrl,
    openaiApiKey: "ogbs-valid-local-key-m5",
  });
  try {
    const noTokenStt = await callConnectJson(
      authedEdge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      { audio: Buffer.from(wavClip).toString("base64"), mimeType: "audio/wav" },
    );
    assert.equal(noTokenStt.status, 401);
    assert.equal(noTokenStt.data.code, ConnectCode.Unauthenticated);

    const badTokenTts = await callConnectJson(
      authedEdge.baseUrl,
      "aiserver.v1.AiService/TextToSpeech",
      { text: "Unauthorized request" },
      "invalid.jwt.token",
    );
    assert.equal(badTokenTts.status, 401);
    assert.equal(badTokenTts.data.code, ConnectCode.Unauthenticated);
    assert.equal(mockAudio.transcriptionRequests.length, 0);
    assert.equal(mockAudio.speechRequests.length, 0);

    // Part B: AiService/StreamStt (BiDiStreaming) returns 501 Unimplemented over HTTP/1.1
    const streamSttJsonRes = await fetch(
      `${authedEdge.baseUrl}/aiserver.v1.AiService/StreamStt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${authedEdge.accessToken}`,
        },
        body: JSON.stringify({ config: { language: "en", sampleRateHz: 16000 } }),
      },
    );
    assert.equal(streamSttJsonRes.status, 501);
    const streamSttErr = (await streamSttJsonRes.json()) as { code: string; message: string };
    assert.equal(streamSttErr.code, ConnectCode.Unimplemented);
    assert.match(streamSttErr.message, /BiDiStreaming RPC aiserver\.v1\.AiService\/StreamStt/);

    // Also verify Connect-enveloped application/connect+proto StreamStt probe gets END_STREAM error frame with code=unimplemented
    const SttClientMsg = lookupMessageType("aiserver.v1.SttClientMessage")!;
    const bidiProbeFrame = encodeConnectEnvelopeFrame(
      0x00,
      new SttClientMsg({ config: { language: "en", sampleRateHz: 16000 } }).toBinary(),
    );
    const streamSttEnvRes = await fetch(
      `${authedEdge.baseUrl}/aiserver.v1.AiService/StreamStt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${authedEdge.accessToken}`,
        },
        body: bidiProbeFrame,
      },
    );
    const envFrames = new ConnectEnvelopeDecoder().push(
      new Uint8Array(await streamSttEnvRes.arrayBuffer()),
    );
    assert.equal(envFrames.length, 1);
    assert.equal(envFrames[0]!.flags & CONNECT_FLAG_END_STREAM, CONNECT_FLAG_END_STREAM);
    const endJson = JSON.parse(textDecoder.decode(envFrames[0]!.data)) as {
      error?: { code?: string };
    };
    assert.equal(endJson.error?.code, ConnectCode.Unimplemented);
  } finally {
    await authedEdge.close();
  }

  // Part C: Unconfigured empty key on default https://api.openai.com/v1 -> FailedPrecondition & 0 fetch calls
  let spyFetchCalls = 0;
  const spyFetch: typeof fetch = async () => {
    spyFetchCalls += 1;
    throw new Error("spyFetch must never be called when unconfigured");
  };
  const keylessEdge = await startStandaloneAudioEdgeServer({
    openaiBaseUrl: "https://api.openai.com/v1",
    openaiApiKey: "",
    fetchImpl: spyFetch,
  });
  try {
    assert.equal(keylessEdge.controller.isConfigured(), false);
    const sttRes = await callConnectJson(
      keylessEdge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      { audio: Buffer.from(wavClip).toString("base64"), mimeType: "audio/wav" },
      keylessEdge.accessToken,
    );
    assert.equal(sttRes.status, 400);
    assert.equal(sttRes.data.code, ConnectCode.FailedPrecondition);

    const ttsRes = await callConnectJson(
      keylessEdge.baseUrl,
      "aiserver.v1.AiService/TextToSpeech",
      { text: "Should degrade safely with zero outbound calls." },
      keylessEdge.accessToken,
    );
    assert.equal(ttsRes.status, 400);
    assert.equal(ttsRes.data.code, ConnectCode.FailedPrecondition);
    assert.equal(spyFetchCalls, 0);
  } finally {
    await keylessEdge.close();
  }

  // Part D: Placeholder API keys rejected with FailedPrecondition and 0 local Mock requests
  for (const placeholderKey of [
    "YOUR_OPENAI_API_KEY",
    "sk-placeholder-token",
    "changeme",
    "<OPENAI_API_KEY>",
    "sk-xxxxxxxx",
  ]) {
    assert.equal(isPlaceholderAudioApiKey(placeholderKey), true);
    assert.equal(
      isAudioUpstreamConfigured({ baseUrl: mockAudio.baseUrl, apiKey: placeholderKey }),
      false,
    );
    const phEdge = await startStandaloneAudioEdgeServer({
      openaiBaseUrl: mockAudio.baseUrl,
      openaiApiKey: placeholderKey,
    });
    try {
      const phStt = await callConnectJson(
        phEdge.baseUrl,
        "aiserver.v1.AiService/TranscribeAudio",
        { audio: Buffer.from(wavClip).toString("base64"), mimeType: "audio/wav" },
        phEdge.accessToken,
      );
      assert.equal(phStt.status, 400);
      assert.equal(phStt.data.code, ConnectCode.FailedPrecondition);

      const phTts = await callConnectJson(
        phEdge.baseUrl,
        "aiserver.v1.AiService/TextToSpeech",
        { text: "Never transmit placeholder credentials." },
        phEdge.accessToken,
      );
      assert.equal(phTts.status, 400);
      assert.equal(phTts.data.code, ConnectCode.FailedPrecondition);
      assert.equal(mockAudio.transcriptionRequests.length, 0);
      assert.equal(mockAudio.speechRequests.length, 0);
    } finally {
      await phEdge.close();
    }
  }

  await mockAudio.close();
});

test("M5-I4.5: Input bounds (InvalidArgument / ResourceExhausted) & upstream HTTP 401/403/400/413/429/5xx/timeout/cancel mapping", async () => {
  const mockAudio = await startLocalMockOpenAIAudioAndChatServer();
  const secretKey = "ogbs-upstream-secret-token-9911";
  const edge = await startStandaloneAudioEdgeServer({
    openaiBaseUrl: mockAudio.baseUrl,
    openaiApiKey: secretKey,
    readMaxBytes: 8192,
    maxAudioBytes: 1024,
    maxTextChars: 120,
    sttTimeoutMs: 90,
    ttsTimeoutMs: 90,
  });

  try {
    // 1. Empty audio -> InvalidArgument (0 upstream calls)
    const emptyAudio = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      { audio: "", mimeType: "audio/wav" },
      edge.accessToken,
    );
    assert.equal(emptyAudio.status, 400);
    assert.equal(emptyAudio.data.code, ConnectCode.InvalidArgument);

    // 2. Audio > maxAudioBytes (1500B > 1024B) -> InvalidArgument
    const overControllerMax = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      { audio: Buffer.alloc(1500, 0x55).toString("base64"), mimeType: "audio/webm" },
      edge.accessToken,
    );
    assert.equal(overControllerMax.status, 400);
    assert.equal(overControllerMax.data.code, ConnectCode.InvalidArgument);

    // 3. Raw Connect payload > ConnectCodec readMaxBytes (10KB > 8KB) -> ResourceExhausted (429)
    const overWireMax = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TranscribeAudio",
      { audio: Buffer.alloc(10_000, 0x55).toString("base64"), mimeType: "audio/webm" },
      edge.accessToken,
    );
    assert.equal(overWireMax.status, 429);
    assert.equal(overWireMax.data.code, ConnectCode.ResourceExhausted);

    // 4. Empty text / over-length text / invalid speed -> InvalidArgument
    for (const badTts of [
      { text: "   " },
      { text: "x".repeat(121) },
      { text: "Valid text", speed: 0.1 },
      { text: "Valid text", speed: 4.2 },
    ]) {
      const r = await callConnectJson(
        edge.baseUrl,
        "aiserver.v1.AiService/TextToSpeech",
        badTts,
        edge.accessToken,
      );
      assert.equal(r.status, 400);
      assert.equal(r.data.code, ConnectCode.InvalidArgument);
    }
    assert.equal(mockAudio.transcriptionRequests.length, 0);
    assert.equal(mockAudio.speechRequests.length, 0);

    // 5. Upstream 401 & 403 -> FailedPrecondition (NEVER 401/403 northbound, NEVER leak secretKey)
    for (const upstreamStatus of [401, 403]) {
      mockAudio.setSpeechResponder((_cap, res) => {
        res.writeHead(upstreamStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }));
      });
      const r = await callConnectJson(
        edge.baseUrl,
        "aiserver.v1.AiService/TextToSpeech",
        { text: "Test upstream credential failure" },
        edge.accessToken,
      );
      assert.equal(r.status, 400);
      assert.equal(r.data.code, ConnectCode.FailedPrecondition);
      assert.equal(String(r.data.message).includes(secretKey), false);
    }

    // 6. Upstream 400, 413, 429, 503
    for (const [status, expectedCode, expectedHttp] of [
      [400, ConnectCode.InvalidArgument, 400],
      [413, ConnectCode.InvalidArgument, 400],
      [429, ConnectCode.ResourceExhausted, 429],
      [503, ConnectCode.Unavailable, 503],
    ] as const) {
      mockAudio.setSpeechResponder((_cap, res) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Failure with ${secretKey}` } }));
      });
      const r = await callConnectJson(
        edge.baseUrl,
        "aiserver.v1.AiService/TextToSpeech",
        { text: "Test status mapping" },
        edge.accessToken,
      );
      assert.equal(r.status, expectedHttp);
      assert.equal(r.data.code, expectedCode);
      assert.equal(String(r.data.message).includes(secretKey), false);
    }

    // 7. Upstream timeout -> DeadlineExceeded (408)
    mockAudio.setSpeechResponder(async (_cap, res) => {
      await sleep(260);
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(Buffer.from([0xff, 0xfb, 0x90, 0x64]));
      }
    });
    const timeoutRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.AiService/TextToSpeech",
      { text: "Slow upstream synthesis" },
      edge.accessToken,
    );
    assert.equal(timeoutRes.status, 408);
    assert.equal(timeoutRes.data.code, ConnectCode.DeadlineExceeded);

    // 8. Programmatic client AbortSignal -> Canceled
    const cancelCtrl = new AbortController();
    cancelCtrl.abort();
    await assert.rejects(
      () => edge.controller.textToSpeech({ text: "Aborted before send" }, { signal: cancelCtrl.signal }),
      (err: unknown) =>
        err instanceof ConnectRpcError && err.code === ConnectCode.Canceled,
    );
  } finally {
    await edge.close();
    await mockAudio.close();
  }
});

test("M5-I4.6: previewVoice greeting catalog adapter & SetGrokBotAgentVoice contract", async () => {
  const mockAudio = await startLocalMockOpenAIAudioAndChatServer();
  const edge = await startStandaloneAudioEdgeServer({
    openaiBaseUrl: mockAudio.baseUrl,
    openaiApiKey: "ogbs-preview-test-key",
  });

  try {
    assert.equal(Object.keys(SAND_VOICE_GREETING_TEXTS).length, 5);
    const preview1 = await edge.controller.previewVoice({
      voiceId: "eve",
      greetingId: "good-to-meet-you",
    });
    assert.equal(preview1.mimeType, "audio/mpeg");
    assert.ok(Buffer.from(preview1.audioBase64, "base64").byteLength > 2000);
    assert.equal(mockAudio.speechRequests[0]!.body.input, "Hey there, good to meet you.");
    assert.equal(mockAudio.speechRequests[0]!.body.voice, "shimmer");

    // Unknown greetingId falls back to "how-i-sound"
    await edge.controller.previewVoice({
      voiceId: "atlas",
      greetingId: "non-existent-greeting",
    });
    assert.equal(
      mockAudio.speechRequests[1]!.body.input,
      "Hey, this is how I sound on a call.",
    );
    assert.equal(mockAudio.speechRequests[1]!.body.voice, "alloy");

    // SetGrokBotAgentVoice ConnectRPC persistence & validation
    const setVoiceRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotAgentVoice",
      {
        id: "agent_audio_1",
        voiceId: "ara",
        voiceSpeed: 1.5,
        voiceLanguage: "en",
      },
      edge.accessToken,
    );
    assert.equal(setVoiceRes.status, 200);
    assert.equal(setVoiceRes.data.agent.voiceId, "ara");
    assert.equal(setVoiceRes.data.agent.voiceSpeed, 1.5);
    assert.equal(setVoiceRes.data.agent.voiceLanguage, "en");

    // Resetting voiceId with "" clears voiceId
    const resetVoiceRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotAgentVoice",
      { id: "agent_audio_1", voiceId: "" },
      edge.accessToken,
    );
    assert.equal(resetVoiceRes.status, 200);
    assert.equal(resetVoiceRes.data.agent.voiceId, undefined);

    // Invalid voiceSpeed rejected with InvalidArgument
    const badSpeedRes = await callConnectJson(
      edge.baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotAgentVoice",
      { id: "agent_audio_1", voiceId: "ara", voiceSpeed: 9.0 },
      edge.accessToken,
    );
    assert.equal(badSpeedRes.status, 400);
    assert.equal(badSpeedRes.data.code, ConnectCode.InvalidArgument);
  } finally {
    await edge.close();
    await mockAudio.close();
  }
});

test(
  "M5-I4.7: Real unmodified Grok Bot 1.17.0 desktop E2E voice_memo bubble & STT/TTS verification on isolated Xvfb (:153..:162)",
  { skip: !fs.existsSync(GROK_BOT_BIN) || !fs.existsSync("/usr/bin/Xvfb") },
  async () => {
    const mockServer = await startLocalMockOpenAIAudioAndChatServer();
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i4-e2e-data-"));
    const adminPassword = `m5_audio_${crypto.randomUUID().slice(0, 10)}`;
    const mockApiKey = "ogbs-local-m5-e2e-audio-token";

    // Dedicated exclusive display range :153..:162 per M5-I4 isolation rules
    const displayNum = findFreeDisplay(153, 162);
    assert.ok(displayNum >= 153 && displayNum <= 162, `Display :${displayNum} out of :153..:162 range`);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(path.join(os.tmpdir(), `ogbs-m5i4-client-${displayNum}-`));

    const sttPrompts = [
      "Transcribe my 16 kHz PCM16 voice recording and reply with a spoken voice memo using Sand voice Ara.",
      "Confirm keyless FailedPrecondition safe degradation and HTTP/1.1 StreamStt 501 fallback with a second spoken memo.",
    ];
    let sttCallIndex = 0;
    mockServer.setTranscriptionResponder((_cap, res) => {
      const text = sttPrompts[Math.min(sttCallIndex, sttPrompts.length - 1)]!;
      sttCallIndex += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text }));
    });

    let userTurnNumber = 0;
    mockServer.setChatResponder(async (captured, res) => {
      const lastMsg = captured.body.messages?.at(-1);
      if (lastMsg?.role === "tool") {
        writeCleanStopSse(res);
        return;
      }
      userTurnNumber += 1;
      const spokenReply =
        userTurnNumber === 1
          ? "Voice memo synthesized via AiService/TextToSpeech: your 16 kHz WAV recording transcribed cleanly through Whisper, and Sand voice Ara mapped deterministically to OpenAI Nova."
          : "Second voice memo ready! Missing or placeholder API keys degrade safely with FailedPrecondition and zero outbound calls, while BiDi StreamStt returns HTTP 501 Unimplemented.";
      await streamVoiceMemoSendMessageSse(res, {
        callId: `call_m5_voice_${userTurnNumber}`,
        content: spokenReply,
        voiceMemo: true,
      });
    });

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: tmpDataDir,
      ADMIN_LOGIN_PASSWORD: adminPassword,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockServer.baseUrl,
      OPENAI_API_KEY: mockApiKey,
      OPENAI_MODEL: "gpt-4.1",
    });

    let service: RunningOpenGrokBotService | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      service = await bootOpenGrokBotService(cfg, {
        hostOptions: { transcriptPublishDebounceMs: 15 },
      });
      mountAudioControllerOnRunningService(service);

      const baseUrl = service.listenUrl;
      const token = await loginModeAPkce(baseUrl, adminPassword);

      const ensureMain = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
        {},
        token,
      );
      assert.equal(ensureMain.status, 200);

      for (const companionTitle of [
        "1. TranscribeAudio (16kHz WAV -> Whisper)",
        "2. TextToSpeech (28 Sand Voices -> MP3)",
        "3. Keyless Guard (FailedPrecondition 400)",
        "4. StreamStt Guard (501 Unimplemented)",
      ]) {
        const cRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { name: companionTitle },
          token,
        );
        assert.equal(cRes.status, 200);
        await sleep(15);
      }

      await sleep(25);
      const createPrimary = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "M5-I4 Voice Memo & Audio (STT/TTS)" },
        token,
      );
      assert.equal(createPrimary.status, 200);
      const agentId = String(createPrimary.data.agent.agentId || createPrimary.data.agent.id);

      // Keep pinnedAgents: [] for vertical left conversation sidebar + main bot star badge
      const setMain = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId },
        token,
      );
      assert.equal(setMain.status, 200);
      assert.deepEqual(setMain.data.settings?.pinnedAgents?.agentIds ?? [], []);

      // Configure Sand voice "ara" (-> OpenAI "nova") on main 1:1 bot
      const setVoice = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentVoice",
        { id: agentId, voiceId: "ara", voiceSpeed: 1.0, voiceLanguage: "en" },
        token,
      );
      assert.equal(setVoice.status, 200);
      assert.equal(setVoice.data.agent?.voiceId, "ara");

      // Verify 1:1 bot single-avatar invariants & voiceId projection on ListGrokBotAgents
      const listAgents = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        token,
      );
      assert.equal(listAgents.status, 200);
      const mainAgentProto = (listAgents.data.agents ?? []).find(
        (a: any) => String(a.agentId || a.id) === agentId,
      );
      assert.ok(mainAgentProto, "Expected main agent in ListGrokBotAgents");
      assert.equal(mainAgentProto.kind, "GROK_BOT_AGENT_KIND_AGENT");
      assert.deepEqual(mainAgentProto.memberAgentIds ?? [], []);
      assert.deepEqual(mainAgentProto.seatedBots ?? [], []);
      assert.equal(mainAgentProto.voiceId, "ara");

      // Turn 1: Transcribe real 16kHz sine-wave WAV via AiService/TranscribeAudio, then dispatch SendGrokBotUserMessage
      const TranscribeReq = lookupMessageType("aiserver.v1.TranscribeAudioRequest")!;
      const TranscribeRes = lookupMessageType("aiserver.v1.TranscribeAudioResponse")!;
      const userWav1 = synthesizeSineWavBuffer({ sampleRateHz: 16_000, durationMs: 600, freqHz: 440 });
      const sttHttp1 = await fetch(`${baseUrl}/aiserver.v1.AiService/TranscribeAudio`, {
        method: "POST",
        headers: {
          "Content-Type": "application/proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${token}`,
        },
        body: new TranscribeReq({
          audio: userWav1,
          mimeType: "audio/wav",
          language: "en",
        }).toBinary(),
      });
      assert.equal(sttHttp1.status, 200);
      const sttOut1 = TranscribeRes.fromBinary(new Uint8Array(await sttHttp1.arrayBuffer())) as any;
      assert.equal(sttOut1.text, sttPrompts[0]);

      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `m5_voice_turn1_${crypto.randomUUID().slice(0, 8)}`,
          text: sttOut1.text,
        },
        token,
      );
      assert.equal(send1.status, 200);

      await waitForCondition(
        () => {
          const entries = service!.ledgerDb.listTranscriptEntries({ agentId, limit: 20 }).entries;
          return (
            entries.some((e) => {
              const body = JSON.parse(Buffer.from(e.body).toString("utf8"));
              return (
                body.kind === "send-message" &&
                body.streaming !== true &&
                body.message?.voice_memo === true &&
                String(body.message?.content ?? "").includes("Sand voice Ara mapped deterministically")
              );
            }) && service!.watchHub.getAgentLiveState(agentId)?.isRunning === false
          );
        },
        12_000,
        40,
        "Turn 1 voice_memo ledger settlement",
      );

      // Launch real unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb (:153..:162)
      const browserUrlsLog = path.join(clientTmp, "browser-urls.log");
      const browserHelper = path.join(clientTmp, "capture-browser.sh");
      fs.writeFileSync(
        browserHelper,
        `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const binShimDir = path.join(clientTmp, "bin");
      fs.mkdirSync(binShimDir, { recursive: true });
      fs.writeFileSync(
        path.join(binShimDir, "xdg-open"),
        `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );

      const recordedOffset = service.httpServer.getRecordedRequests().length;
      const speechBeforeDesktop = mockServer.speechRequests.length;

      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitForCondition(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5_000, 50, "Xvfb socket");

      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          `--user-data-dir=${path.join(clientTmp, "u")}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            OPENAI_API_KEY: "",
            TMPDIR: "/tmp",
            PATH: `${binShimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            DISPLAY: display,
            BROWSER: browserHelper,
            XDG_CONFIG_HOME: path.join(clientTmp, "cfg"),
            XDG_DATA_HOME: path.join(clientTmp, "dat"),
            XDG_CACHE_HOME: path.join(clientTmp, "cac"),
            SAND_ISOLATED_DEPLOYMENT: "1",
            SAND_DEV_AUTH_FLOW: "0",
            SAND_BACKEND_URL: baseUrl,
            SAND_CURSOR_WEBSITE_URL: baseUrl,
            SAND_DISABLE_TELEMETRY: "1",
            SAND_DISABLE_ANALYTICS: "1",
          },
        },
      );

      let winId = "";
      await waitForCondition(
        () => {
          try {
            const out = execFileSync(
              "/usr/bin/xdotool",
              ["search", "--onlyvisible", "--name", "."],
              { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
            ).trim();
            const ids = out.split(/\s+/).filter(Boolean);
            if (ids.length > 0) {
              winId = ids[ids.length - 1]!;
              return true;
            }
          } catch {}
          return false;
        },
        15_000,
        200,
        "Grok Bot 1.17.0 X11 window",
      );

      try {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", winId, "0", "0", "windowsize", winId, "1440", "900", "windowfocus", winId],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(1600);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs.readFileSync(browserUrlsLog, "utf8").split(/\r?\n/).filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
        for (const [x, y] of [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ] as const) {
          if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(260);
        }
        if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(280);
          }
        }
      }

      await waitForCondition(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        "PKCE /loginDeepControl challenge",
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const pageRes = await fetch(loginUrl);
        assert.equal(pageRes.status, 200);
        const parsedUrl = new URL(loginUrl);
        const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            uuid: parsedUrl.searchParams.get("uuid"),
            challenge: parsedUrl.searchParams.get("challenge"),
            password: adminPassword,
            action: "approve",
          }),
        });
        assert.equal(approveRes.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, adminPassword);
      }

      await waitForCondition(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          return (
            reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200) &&
            reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200)
          );
        },
        15_000,
        150,
        "Post-login ListGrokBotAgents hydration",
      );

      await sleep(1400);

      // Focus main window and select top sidebar row 0 (our primary main bot)
      try {
        const out = execFileSync("/usr/bin/xdotool", ["search", "--onlyvisible", "--name", "."], {
          env: { ...process.env, DISPLAY: display },
          encoding: "utf8",
        }).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          execFileSync(
            "/usr/bin/xdotool",
            ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
        execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      } catch {}

      await sleep(700);

      // Turn 2: Dispatch live while Grok Bot 1.17.0 is watching WatchGrokBotTranscripts so
      // voiceMemoPlayer.warm() automatically invokes POST /aiserver.v1.AiService/TextToSpeech!
      const userWav2 = synthesizeSineWavBuffer({ sampleRateHz: 16_000, durationMs: 520, freqHz: 587.33 });
      const sttHttp2 = await fetch(`${baseUrl}/aiserver.v1.AiService/TranscribeAudio`, {
        method: "POST",
        headers: {
          "Content-Type": "application/proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${token}`,
        },
        body: new TranscribeReq({
          audio: userWav2,
          mimeType: "audio/wav",
          language: "en",
        }).toBinary(),
      });
      assert.equal(sttHttp2.status, 200);
      const sttOut2 = TranscribeRes.fromBinary(new Uint8Array(await sttHttp2.arrayBuffer())) as any;
      assert.equal(sttOut2.text, sttPrompts[1]);

      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `m5_voice_turn2_${crypto.randomUUID().slice(0, 8)}`,
          text: sttOut2.text,
        },
        token,
      );
      assert.equal(send2.status, 200);

      await waitForCondition(
        () => {
          const entries = service!.ledgerDb.listTranscriptEntries({ agentId, limit: 30 }).entries;
          const voiceMemos = entries.filter((e) => {
            const body = JSON.parse(Buffer.from(e.body).toString("utf8"));
            return body.kind === "send-message" && body.streaming !== true && body.message?.voice_memo === true;
          });
          return voiceMemos.length >= 2 && service!.watchHub.getAgentLiveState(agentId)?.isRunning === false;
        },
        12_000,
        50,
        "Turn 2 live voice_memo settlement",
      );

      // Wait for real Grok Bot 1.17.0 renderer/main to trigger AiService/TextToSpeech warm synthesis
      await waitForCondition(
        () =>
          service!.httpServer
            .getRecordedRequests()
            .slice(recordedOffset)
            .some((r) => r.url.includes("AiService/TextToSpeech") && r.statusCode === 200),
        10_000,
        80,
        "Grok Bot 1.17.0 automatic AiService/TextToSpeech pre-warm synthesis",
      );

      const desktopSpeechCalls = mockServer.speechRequests.slice(speechBeforeDesktop);
      assert.ok(
        desktopSpeechCalls.length >= 1,
        "Expected real Grok Bot 1.17.0 desktop client to trigger /v1/audio/speech via AiService/TextToSpeech",
      );
      assert.equal(
        desktopSpeechCalls.some((c) => c.body.voice === "nova"),
        true,
        "Expected Grok Bot 1.17.0 to pass agent voiceId='ara' mapped to OpenAI voice='nova'",
      );

      // Audit ledger cleanliness: zero "Turn complete." or "NONE" ghost bubbles
      const allBodies = service.ledgerDb
        .listTranscriptEntries({ agentId, limit: 40 })
        .entries.map((e) => JSON.parse(Buffer.from(e.body).toString("utf8")));
      const serializedLedger = JSON.stringify(allBodies);
      assert.equal(serializedLedger.includes("Turn complete."), false);
      assert.equal(serializedLedger.includes('"NONE"'), false);
      assert.equal(
        allBodies.some((b: any) => b.kind === "message" && b.role === "assistant"),
        false,
      );

      await sleep(1600);

      fs.mkdirSync(path.dirname(WORKTREE_SCREENSHOT_PATH), { recursive: true });
      execFileSync(
        "/usr/bin/ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "x11grab",
          "-video_size",
          "1440x900",
          "-i",
          display,
          "-frames:v",
          "1",
          WORKTREE_SCREENSHOT_PATH,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(WORKTREE_SCREENSHOT_PATH), true);
      const pngBytes = fs.readFileSync(WORKTREE_SCREENSHOT_PATH);
      assert.ok(pngBytes.byteLength > 40 * 1024, `Expected screenshot > 40KB, got ${pngBytes.byteLength}`);
      // Verify PNG IHDR dimensions === 1440x900
      assert.equal(pngBytes.readUInt32BE(16), 1440);
      assert.equal(pngBytes.readUInt32BE(20), 900);

      // Mirror screenshot into main repository artifacts directory for orchestrator acceptance
      if (fs.existsSync(MAIN_REPO_ROOT)) {
        fs.mkdirSync(path.dirname(MAIN_REPO_SCREENSHOT_PATH), { recursive: true });
        fs.copyFileSync(WORKTREE_SCREENSHOT_PATH, MAIN_REPO_SCREENSHOT_PATH);
      }

      // Assert zero HTTP 5xx errors during desktop client session
      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500 && !r.url.includes("StreamStt"));
      assert.deepEqual(
        unexpected5xx,
        [],
        `Unexpected 5xx responses during Grok Bot 1.17.0 audio E2E: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      if (service) {
        await service.shutdown().catch(() => {});
      }
      await mockServer.close().catch(() => {});
      await sleep(200);
      fs.rmSync(clientTmp, { recursive: true, force: true });
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  },
);
