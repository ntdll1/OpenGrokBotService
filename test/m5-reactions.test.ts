/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { AnyMessage, PartialMessage } from "@bufbuild/protobuf";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  DEFAULT_QUICK_REACTION_EMOJIS,
  MESSAGE_ADDRESS_EXACT,
  REACTABLE_TRANSCRIPT_ENTRY_KINDS,
  SAND_REACTION_AGENT,
  SAND_REACTION_SELF,
  SAND_REACT_TO_MESSAGE_TOOL_NAME,
  applySingleSlotReactionToggle,
  buildReactionWakePrompt,
  normalizeMessageAddress,
  registerReactionsController,
  type FeedbackReportAuditRecord,
  type ReactionsController,
  type RegisterConnectUnaryMethod,
} from "../src/ogbs/edge/reactions-controller.ts";
import {
  bootOpenGrokBotService,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import {
  ReportAgentFeedbackRequest,
  ReportAgentFeedbackRequest_Sentiment,
  ReportAgentFeedbackRequest_Source,
  ReportAgentFeedbackRequest_Variant,
  lookupEnumType,
  lookupMessageType,
} from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  ConnectRpcError,
  gzipDecompressBytes,
  type ConnectUnaryHandler,
} from "../src/ogbs/proto/connect-framing.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN =
  "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-i6-grokbot-117-reactions.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const ADMIN_PASSWORD = "m5-i6-reactions-offline-secret";
const textDecoder = new TextDecoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function allocateIsolatedDisplay(minDisplay = 176, maxDisplay = 189): number {
  for (let d = minDisplay; d <= maxDisplay; d++) {
    const sock = `/tmp/.X11-unix/X${d}`;
    const lock = `/tmp/.X${d}-lock`;
    if (!fs.existsSync(sock) && !fs.existsSync(lock)) {
      return d;
    }
  }
  throw new Error(
    `No free Xvfb display available in dedicated range :${minDisplay}..:${maxDisplay}`,
  );
}

function encodeConnectFrame(payload: Uint8Array, flags = 0): Uint8Array {
  const out = Buffer.allocUnsafe(5 + payload.byteLength);
  out[0] = flags;
  out.writeUInt32BE(payload.byteLength, 1);
  Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
    out,
    5,
  );
  return new Uint8Array(out);
}

function decodeBase64JsonBody(
  b64OrBytes: string | Uint8Array,
): Record<string, unknown> {
  const raw =
    typeof b64OrBytes === "string"
      ? Buffer.from(b64OrBytes, "base64").toString("utf8")
      : textDecoder.decode(b64OrBytes);
  return JSON.parse(raw) as Record<string, unknown>;
}

async function callConnectJson(
  baseUrl: string,
  rpcPath: string,
  body: Record<string, unknown>,
  bearerToken?: string,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "connect-protocol-version": "1",
  };
  if (bearerToken) {
    headers.authorization = `Bearer ${bearerToken}`;
  }
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    data: text.length > 0 ? JSON.parse(text) : {},
  };
}

async function callUnaryProto(
  baseUrl: string,
  rpcPath: string,
  reqTypeName: string,
  resTypeName: string,
  payload: Record<string, unknown>,
  bearerToken?: string,
  enveloped = false,
): Promise<{ status: number; message?: AnyMessage; errorBody?: any }> {
  const ReqType = lookupMessageType(reqTypeName);
  const ResType = lookupMessageType(resTypeName);
  assert.ok(ReqType, `Missing request descriptor ${reqTypeName}`);
  assert.ok(ResType, `Missing response descriptor ${resTypeName}`);

  const msgBytes = new ReqType(payload as PartialMessage<AnyMessage>).toBinary();
  const wireBytes = enveloped ? encodeConnectFrame(msgBytes, 0) : msgBytes;
  const headers: Record<string, string> = {
    "content-type": enveloped
      ? "application/connect+proto"
      : "application/proto",
    "connect-protocol-version": "1",
  };
  if (bearerToken) {
    headers.authorization = `Bearer ${bearerToken}`;
  }

  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers,
    body: Buffer.from(wireBytes),
  });
  const rawBuf = new Uint8Array(await res.arrayBuffer());

  if (!enveloped) {
    if (res.status !== 200) {
      return {
        status: res.status,
        errorBody: JSON.parse(textDecoder.decode(rawBuf)),
      };
    }
    return {
      status: res.status,
      message: ResType.fromBinary(rawBuf),
    };
  }

  const decoder = new ConnectEnvelopeDecoder();
  const frames = decoder.push(rawBuf);
  for (const frame of frames) {
    const data =
      (frame.flags & CONNECT_FLAG_COMPRESSED) !== 0
        ? await gzipDecompressBytes(frame.data)
        : frame.data;
    if ((frame.flags & CONNECT_FLAG_END_STREAM) !== 0) {
      const endJson = JSON.parse(textDecoder.decode(data));
      if (endJson.error) {
        return { status: res.status, errorBody: endJson.error };
      }
      continue;
    }
    return {
      status: res.status,
      message: ResType.fromBinary(data),
    };
  }
  return { status: res.status, message: new ResType() };
}

interface DecodedWatchFrame {
  readonly caseName: string | undefined;
  readonly raw: any;
}

async function openWatchTranscriptsStream(
  baseUrl: string,
  bearerToken: string,
  requestInit: Record<string, unknown>,
): Promise<{
  frames: DecodedWatchFrame[];
  close: () => Promise<void>;
}> {
  const ReqType = lookupMessageType(
    "aiserver.v1.WatchGrokBotTranscriptsRequest",
  )!;
  const FrameType = lookupMessageType(
    "aiserver.v1.GrokBotTranscriptWatchFrame",
  )!;

  const reqBytes = new ReqType(
    requestInit as PartialMessage<AnyMessage>,
  ).toBinary();
  const ac = new AbortController();
  const res = await fetch(
    `${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
    {
      method: "POST",
      headers: {
        "content-type": "application/connect+proto",
        "connect-protocol-version": "1",
        authorization: `Bearer ${bearerToken}`,
      },
      body: Buffer.from(encodeConnectFrame(reqBytes, 0)),
      signal: ac.signal,
    },
  );
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const frames: DecodedWatchFrame[] = [];
  const decoder = new ConnectEnvelopeDecoder();
  const reader = res.body.getReader();

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const envelopes = decoder.push(value);
        for (const env of envelopes) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) continue;
          const payload =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data)
              : env.data;
          const msg = FrameType.fromBinary(payload) as any;
          frames.push({
            caseName: msg.frame?.case,
            raw: msg.frame?.value,
          });
        }
      }
    } catch {
      // Stream closed via AbortController
    }
  })();

  return {
    frames,
    async close() {
      ac.abort();
      try {
        await reader.cancel();
      } catch {}
      await Promise.race([pump, sleep(250)]);
    },
  };
}

interface CapturedOpenAIRequest {
  body: {
    model: string;
    stream: boolean;
    messages: OpenAIChatRequestMessage[];
    tools?: Array<{
      type: string;
      function: { name: string; parameters: Record<string, unknown> };
    }>;
  };
}

async function startOfflineMockOpenAIServer(
  resolveReplyForUserText: (userText: string) => string,
): Promise<{
  baseUrl: string;
  port: number;
  requests: CapturedOpenAIRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedOpenAIRequest[] = [];

  for (let attempt = 0; attempt < 10; attempt++) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const parsed = (
          rawText.length > 0 ? JSON.parse(rawText) : {}
        ) as CapturedOpenAIRequest["body"];
        const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });

        if (!hasTools) {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-aux-${Date.now()}`,
              model: parsed.model || "gpt-4.1",
              choices: [
                { index: 0, delta: { content: "NONE" }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        requests.push({ body: parsed });
        const msgs = parsed.messages ?? [];
        const lastMsg = msgs[msgs.length - 1];

        if (lastMsg && lastMsg.role === "tool") {
          // Settle turn cleanly with empty assistant content (zero "Turn complete." ghost bubbles!)
          const id = `chatcmpl-stop-${Date.now()}`;
          res.write(
            `data: ${JSON.stringify({
              id,
              model: parsed.model || "gpt-4.1",
              choices: [
                { index: 0, delta: { role: "assistant" }, finish_reason: null },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id,
              model: parsed.model || "gpt-4.1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 42, completion_tokens: 1, total_tokens: 43 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        let latestUserText = "";
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i]?.role === "user") {
            const c = msgs[i]!.content;
            latestUserText = typeof c === "string" ? c : JSON.stringify(c);
            break;
          }
        }

        const replyContent = resolveReplyForUserText(latestUserText);
        const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const argsJson = JSON.stringify({ type: "text", content: replyContent });
        const cmplId = `chatcmpl-${callId}`;

        res.write(
          `data: ${JSON.stringify({
            id: cmplId,
            model: parsed.model || "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: callId,
                      type: "function",
                      function: { name: "SendMessage", arguments: "" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: cmplId,
            model: parsed.model || "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: argsJson } },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: cmplId,
            model: parsed.model || "gpt-4.1",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 36, completion_tokens: 18, total_tokens: 54 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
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
      requests,
      async close() {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Failed to bind offline mock OpenAI server");
}

describe("M5-I6 Message Emoji Reactions, Feedback Voting & Real Grok Bot 1.17.0 Verification", () => {
  let tmpRoot = "";
  let mockOpenAi!: Awaited<ReturnType<typeof startOfflineMockOpenAIServer>>;
  let service!: RunningOpenGrokBotService;
  let reactionsController!: ReactionsController;
  let baseUrl = "";
  let ownerToken = "";
  let otherTenantToken = "";
  let collabRoomToken = "";
  const agentOwnerByAgentId = new Map<string, number>();
  const roomSharedAgents = new Set<string>();
  const capturedAuditSink: FeedbackReportAuditRecord[] = [];
  const externalOutboundUrls: string[] = [];
  let originalFetch: typeof globalThis.fetch;

  before(async () => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : String(input?.url ?? "");
      const parsed = new URL(urlStr);
      if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
        externalOutboundUrls.push(urlStr);
        throw new Error(`Blocked unexpected external request: ${urlStr}`);
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i6-reactions-"));

    mockOpenAi = await startOfflineMockOpenAIServer((userText) => {
      if (userText.includes("Turn 2") || userText.includes("multi-reactor")) {
        return "Multi-reactor tapback pills and the live turn feedback prompt card are active below this reply.";
      }
      return "1.17.0 single-slot emoji tapbacks and WatchGrokBotTranscripts updated_seq live push are verified!";
    });

    const baseCfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      OPENAI_BASE_URL: mockOpenAi.baseUrl,
      OPENAI_API_KEY: "ogbs-m5-offline-key",
      OPENAI_MODEL: "gpt-4.1",
      SANDBOX_ENABLED: "0",
    });

    service = await bootOpenGrokBotService({
      ...baseCfg,
      listenHost: "127.0.0.1",
      listenPort: 0,
      dataDir: path.join(tmpRoot, "data"),
      cursorScratchDir: path.join(tmpRoot, "data", "cursor-scratch"),
      adminLoginPassword: ADMIN_PASSWORD,
      inferenceProvider: "openai-chat",
      openaiBaseUrl: mockOpenAi.baseUrl,
      openaiApiKey: "ogbs-m5-offline-key",
      openaiModel: "gpt-4.1",
      sandboxEnabled: false,
    });

    assert.equal(
      RESERVED_HOST_PORTS.has(service.port),
      false,
      `Service port ${service.port} must avoid reserved host ports`,
    );
    baseUrl = service.listenUrl;

    const dispatcher = (service.httpServer as any).dispatcher as {
      unary: Record<string, ConnectUnaryHandler>;
      implementedReadMethods?: Set<string>;
    };

    const registerUnary: RegisterConnectUnaryMethod = (
      serviceFullName,
      methodName,
      handler,
      options,
    ) => {
      const fullKey = `${serviceFullName}/${methodName}`;
      dispatcher.implementedReadMethods?.add(fullKey);
      dispatcher.implementedReadMethods?.add(methodName);
      dispatcher.unary[fullKey] = async (req, ctx) => {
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
                throw ConnectRpcError.unauthenticated(
                  "Missing or invalid bearer token",
                );
              }
              return p;
            })();
        const out = await handler(req, principal, ctx);
        return new ctx.method.O(out as PartialMessage<AnyMessage>);
      };
    };

    reactionsController = registerReactionsController(registerUnary, {
      ledgerDb: service.ledgerDb,
      watchHub: service.watchHub,
      host: service.host,
      isRoomAgent: (agentId) => roomSharedAgents.has(agentId),
      onFeedbackReport: (rec) => {
        capturedAuditSink.push(rec);
      },
      assertAgentAccess: (agentId, principal) => {
        const ownerUserId = agentOwnerByAgentId.get(agentId) ?? 1;
        if (principal.userId === ownerUserId) {
          return { isOwner: true };
        }
        if (roomSharedAgents.has(agentId)) {
          return { isOwner: false };
        }
        throw ConnectRpcError.permissionDenied(
          `Agent "${agentId}" is owned by another user`,
        );
      },
    });

    const mintTestJwt = (claims: {
      userId: number;
      authId: string;
      email: string;
    }): string => {
      const nowSec = Math.floor(Date.now() / 1000);
      const hdr = Buffer.from(
        JSON.stringify({ alg: "HS256", typ: "JWT" }),
      ).toString("base64url");
      const body = Buffer.from(
        JSON.stringify({
          sub: claims.authId,
          authId: claims.authId,
          userId: claims.userId,
          email: claims.email,
          iat: nowSec,
          exp: nowSec + 3600,
        }),
      ).toString("base64url");
      const sig = crypto
        .createHmac("sha256", service.config.jwtSecret)
        .update(`${hdr}.${body}`, "utf8")
        .digest("base64url");
      return `${hdr}.${body}.${sig}`;
    };

    ownerToken = mintTestJwt({
      userId: 1,
      authId: service.auth.getDefaultOwnerProfile().authId,
      email: service.auth.getDefaultOwnerProfile().email,
    });
    otherTenantToken = mintTestJwt({
      userId: 99,
      authId: "auth0|tenant-99-intruder",
      email: "intruder@tenant99.local",
    });
    collabRoomToken = mintTestJwt({
      userId: 2,
      authId: "auth0|peer-reviewer-user2",
      email: "reviewer@team.local",
    });
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    if (service) {
      await service.shutdown();
    }
    if (mockOpenAi) {
      await mockOpenAi.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. verifies 7-field ReportAgentFeedbackRequest & reaction/feedback binary protobuf round-trips over application/proto and application/connect+proto", async () => {
    assert.deepEqual(DEFAULT_QUICK_REACTION_EMOJIS, ["👍", "👎", "❤️", "😂", "🎉"]);
    assert.deepEqual(REACTABLE_TRANSCRIPT_ENTRY_KINDS, [
      "message",
      "send-message",
      "user-attachment",
    ]);
    assert.equal(SAND_REACTION_SELF, "me");
    assert.equal(SAND_REACTION_AGENT, "agent");
    assert.equal(SAND_REACT_TO_MESSAGE_TOOL_NAME, "ReactToMessage");
    assert.equal(normalizeMessageAddress("  [t0u] "), "t0u");
    assert.equal(MESSAGE_ADDRESS_EXACT.test(normalizeMessageAddress("[t0s0]")), true);

    const pureToggle1 = applySingleSlotReactionToggle(undefined, {
      emoji: "👍",
      by: "me",
    });
    assert.deepEqual(pureToggle1, {
      next: [{ emoji: "👍", by: "me" }],
      added: true,
    });
    const pureToggle2 = applySingleSlotReactionToggle(pureToggle1.next, {
      emoji: "❤️",
      by: "me",
    });
    assert.deepEqual(pureToggle2, {
      next: [{ emoji: "❤️", by: "me" }],
      added: true,
    });
    const pureToggle3 = applySingleSlotReactionToggle(pureToggle2.next, {
      emoji: "❤️",
      by: "me",
    });
    assert.deepEqual(pureToggle3, { next: undefined, added: false });

    const wake = buildReactionWakePrompt({
      entry: {
        id: "t0s0",
        kind: "send-message",
        message: { type: "text", content: "Deployment succeeded cleanly." },
      },
      emoji: "🎉",
    });
    assert.match(
      wake ?? "",
      /^\[The user reacted 🎉 to your message: "Deployment succeeded cleanly\."\./,
    );

    const sentimentEnum = lookupEnumType(
      "aiserver.v1.ReportAgentFeedbackRequest.Sentiment",
    );
    const sourceEnum = lookupEnumType(
      "aiserver.v1.ReportAgentFeedbackRequest.Source",
    );
    const variantEnum = lookupEnumType(
      "aiserver.v1.ReportAgentFeedbackRequest.Variant",
    );
    assert.ok(sentimentEnum && sourceEnum && variantEnum);
    assert.equal(ReportAgentFeedbackRequest_Sentiment.UP, 1);
    assert.equal(ReportAgentFeedbackRequest_Sentiment.DOWN, 2);
    assert.equal(ReportAgentFeedbackRequest_Sentiment.RETRACTED, 3);
    assert.equal(ReportAgentFeedbackRequest_Source.SAND, 3);
    assert.equal(ReportAgentFeedbackRequest_Variant.PROMINENT, 1);

    const reportFields = [...ReportAgentFeedbackRequest.fields.byNumber()];
    assert.deepEqual(
      reportFields.map((f) => [f.no, f.name, f.kind]),
      [
        [1, "request_id", "scalar"],
        [2, "sentiment", "enum"],
        [3, "categories", "scalar"],
        [4, "comment", "scalar"],
        [5, "canonical_model_name", "scalar"],
        [6, "source", "enum"],
        [7, "variant", "enum"],
      ],
    );

    const unauthReport = await callUnaryProto(
      baseUrl,
      "aiserver.v1.AiService/ReportAgentFeedback",
      "aiserver.v1.ReportAgentFeedbackRequest",
      "aiserver.v1.ReportAgentFeedbackResponse",
      { requestId: "req_unauth_01", sentiment: 1 },
      undefined,
      false,
    );
    assert.equal(unauthReport.status, 401);

    const protoReport1 = await callUnaryProto(
      baseUrl,
      "aiserver.v1.AiService/ReportAgentFeedback",
      "aiserver.v1.ReportAgentFeedbackRequest",
      "aiserver.v1.ReportAgentFeedbackResponse",
      {
        requestId: "turn_proto_01",
        sentiment: ReportAgentFeedbackRequest_Sentiment.DOWN,
        categories: ["hallucination", "formatting"],
        comment: "Binary proto wire check",
        canonicalModelName: "grok-3",
        source: ReportAgentFeedbackRequest_Source.SAND,
        variant: ReportAgentFeedbackRequest_Variant.PROMINENT,
      },
      ownerToken,
      false,
    );
    assert.equal(protoReport1.status, 200);

    const connectProtoReport2 = await callUnaryProto(
      baseUrl,
      "aiserver.v1.AiService/ReportAgentFeedback",
      "aiserver.v1.ReportAgentFeedbackRequest",
      "aiserver.v1.ReportAgentFeedbackResponse",
      {
        requestId: "turn_connect_proto_02",
        sentiment: ReportAgentFeedbackRequest_Sentiment.UP,
        categories: ["fast"],
        comment: "Enveloped connect+proto check",
        canonicalModelName: "gpt-4.1",
        source: ReportAgentFeedbackRequest_Source.SAND,
        variant: ReportAgentFeedbackRequest_Variant.INLINE,
      },
      ownerToken,
      true,
    );
    assert.equal(connectProtoReport2.status, 200);

    const stored1 = reactionsController.listFeedbackAuditRecords({
      requestId: "turn_proto_01",
    });
    assert.equal(stored1.length, 1);
    assert.equal(stored1[0]!.sentiment, "DOWN");
    assert.deepEqual(stored1[0]!.categories, ["hallucination", "formatting"]);
    assert.equal(stored1[0]!.comment, "Binary proto wire check");
    assert.equal(stored1[0]!.canonicalModelName, "grok-3");
    assert.equal(stored1[0]!.source, "SAND");
    assert.equal(stored1[0]!.variant, "PROMINENT");

    const stored2 = reactionsController.listFeedbackAuditRecords({
      requestId: "turn_connect_proto_02",
    });
    assert.equal(stored2.length, 1);
    assert.equal(stored2[0]!.sentiment, "UP");
    assert.equal(stored2[0]!.variant, "INLINE");
    assert.ok(capturedAuditSink.length >= 2);
    assert.deepEqual(externalOutboundUrls, []);
  });

  it("2. enforces 1.17.0 single-slot toggle & single-RPC emoji switch, empty-array key deletion, multi-reactor coexistence, and live WatchGrokBotTranscripts updated_seq push", async () => {
    const agentId = "agent_m5_single_slot";
    agentOwnerByAgentId.set(agentId, 1);
    roomSharedAgents.add(agentId);

    const userEntry = service.ledgerDb.appendOrUpdateEntry({
      agentId,
      sessionId: "default",
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        content: "Ship the release notes!",
        timestampMs: 1767139200000,
      },
    });
    const botEntry = service.ledgerDb.appendOrUpdateEntry({
      agentId,
      sessionId: "default",
      entryId: "t0s0",
      entryKind: "send-message",
      body: {
        id: "t0s0",
        kind: "send-message",
        requestId: "req_slot_0",
        streaming: false,
        author: { id: agentId, name: "Release Bot" },
        message: { type: "text", content: "Release notes published." },
        timestampMs: 1767139202000,
      },
    });
    assert.equal(userEntry.seq, 1n);
    assert.equal(botEntry.seq, 2n);

    const watch = await openWatchTranscriptsStream(baseUrl, ownerToken, {
      cursors: [
        {
          agentId,
          sessionId: "default",
          generation: 1,
          afterUpdatedSeq: botEntry.updatedSeq,
        },
      ],
    });

    try {
      await waitFor(
        () => watch.frames.length >= 1,
        5_000,
        25,
        "WatchGrokBotTranscripts initial frame",
      );

      const r1 = await callUnaryProto(
        baseUrl,
        "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
        "aiserver.v1.ReactToGrokBotMessageRequest",
        "aiserver.v1.ReactToGrokBotMessageResponse",
        { agentId, entryId: "t0s0", emoji: "👍", sessionId: "default" },
        ownerToken,
        false,
      );
      assert.equal(r1.status, 200);
      assert.equal((r1.message as any)?.refusal, undefined);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              (f.raw?.entries ?? []).some(
                (e: any) =>
                  e.entryId === "t0s0" &&
                  BigInt(e.updatedSeq) > botEntry.updatedSeq,
              ),
          ),
        5_000,
        25,
        "live WatchGrokBotTranscripts push for 👍",
      );

      const listA = service.ledgerDb.listTranscriptEntries({
        agentId,
        sessionId: "default",
      });
      const rowA = listA.entries.find((e) => e.entryId === "t0s0")!;
      assert.equal(rowA.seq, botEntry.seq);
      assert.ok(rowA.updatedSeq > botEntry.updatedSeq);
      const bodyA = decodeBase64JsonBody(rowA.body);
      assert.deepEqual(bodyA.reactions, [{ emoji: "👍", by: "me" }]);

      const r2 = await callUnaryProto(
        baseUrl,
        "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
        "aiserver.v1.ReactToGrokBotMessageRequest",
        "aiserver.v1.ReactToGrokBotMessageResponse",
        { agentId, entryId: "t0s0", emoji: "❤️", sessionId: "default" },
        ownerToken,
        true,
      );
      assert.equal(r2.status, 200);
      assert.equal((r2.message as any)?.refusal, undefined);

      const rowB = service.ledgerDb
        .listTranscriptEntries({ agentId, sessionId: "default" })
        .entries.find((e) => e.entryId === "t0s0")!;
      assert.equal(rowB.seq, botEntry.seq);
      assert.ok(rowB.updatedSeq > rowA.updatedSeq);
      const bodyB = decodeBase64JsonBody(rowB.body);
      assert.deepEqual(bodyB.reactions, [{ emoji: "❤️", by: "me" }]);

      const r3 = await callUnaryProto(
        baseUrl,
        "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
        "aiserver.v1.ReactToGrokBotMessageRequest",
        "aiserver.v1.ReactToGrokBotMessageResponse",
        { agentId, entryId: "t0s0", emoji: "❤️", sessionId: "default" },
        ownerToken,
        false,
      );
      assert.equal(r3.status, 200);
      const rowC = service.ledgerDb
        .listTranscriptEntries({ agentId, sessionId: "default" })
        .entries.find((e) => e.entryId === "t0s0")!;
      const bodyC = decodeBase64JsonBody(rowC.body);
      assert.equal("reactions" in bodyC, false);

      await callUnaryProto(
        baseUrl,
        "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
        "aiserver.v1.ReactToGrokBotMessageRequest",
        "aiserver.v1.ReactToGrokBotMessageResponse",
        { agentId, entryId: "t0u", emoji: "❤️", sessionId: "default" },
        ownerToken,
        false,
      );
      await callUnaryProto(
        baseUrl,
        "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
        "aiserver.v1.ReactToGrokBotMessageRequest",
        "aiserver.v1.ReactToGrokBotMessageResponse",
        { agentId, entryId: "t0u", emoji: "👍", sessionId: "default" },
        collabRoomToken,
        false,
      );
      const botReact = await reactionsController.applyAgentReaction({
        conversationAgentId: agentId,
        actorAgentId: agentId,
        messageAddress: "[t0u]",
        emoji: "🎉",
        sessionId: "default",
        isGroupRoom: false,
      });
      assert.equal(botReact.ok, true);

      const rowUserMulti = service.ledgerDb
        .listTranscriptEntries({ agentId, sessionId: "default" })
        .entries.find((e) => e.entryId === "t0u")!;
      const bodyUserMulti = decodeBase64JsonBody(rowUserMulti.body);
      assert.deepEqual(bodyUserMulti.reactions, [
        { emoji: "❤️", by: "me" },
        { emoji: "👍", by: "auth0|peer-reviewer-user2" },
        { emoji: "🎉", by: agentId },
      ]);

      const rowsFrames = watch.frames.filter((f) => f.caseName === "rows");
      assert.ok(rowsFrames.length >= 4);
      assert.equal(rowsFrames[0]!.raw.sessionId, "default");
    } finally {
      await watch.close();
    }
  });

  it("3. enforces Agent ReactToMessage MCP tool guardrails (1:1 user-only vs multi-bot room non-self) and cross-tenant RBAC / structured refusals", async () => {
    const soloAgentId = "agent_m5_solo_guard";
    agentOwnerByAgentId.set(soloAgentId, 1);

    service.ledgerDb.appendOrUpdateEntry({
      agentId: soloAgentId,
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        content: "Deploy canary",
        timestampMs: 1767139300000,
      },
    });
    const soloBotRow = service.ledgerDb.appendOrUpdateEntry({
      agentId: soloAgentId,
      entryId: "t0s0",
      entryKind: "send-message",
      body: {
        id: "t0s0",
        kind: "send-message",
        requestId: "req_solo_0",
        streaming: false,
        message: { type: "text", content: "Canary deployed." },
        timestampMs: 1767139301000,
      },
    });

    let endTurnCount = 0;
    const mcpTool = reactionsController.createReactToMessageMcpTool({
      conversationAgentId: soloAgentId,
      actorAgentId: soloAgentId,
      isGroupRoom: false,
      offerEndTurn: true,
      onEndTurnRequested: () => {
        endTurnCount += 1;
      },
    });
    assert.equal(mcpTool.name, "ReactToMessage");

    await service.internalMcpBridge.start();
    const mcpSession = service.internalMcpBridge.registerSession({
      ogbsSessionId: "m5-i6-mcp-react-session",
      agentId: soloAgentId,
      tools: [mcpTool],
    });
    try {
      const callOkRes = await fetch(mcpSession.streamableHttpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...mcpSession.authHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "ReactToMessage",
            arguments: {
              message_address: "[t0u]",
              emoji: "✅",
              end_turn: true,
            },
          },
        }),
      });
      assert.equal(callOkRes.status, 200);
      const callOkJson = (await callOkRes.json()) as any;
      assert.equal(callOkJson.result?.isError ?? false, false);
      assert.match(
        callOkJson.result?.content?.[0]?.text ?? "",
        /Reacted ✅ on t0u\./,
      );
      assert.equal(endTurnCount, 1);

      const callSelfRes = await fetch(mcpSession.streamableHttpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...mcpSession.authHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "ReactToMessage",
            arguments: { message_address: "[t0s0]", emoji: "🎉" },
          },
        }),
      });
      const callSelfJson = (await callSelfRes.json()) as any;
      assert.equal(callSelfJson.result?.isError, true);

      const afterSoloBotRow = service.ledgerDb
        .listTranscriptEntries({ agentId: soloAgentId })
        .entries.find((e) => e.entryId === "t0s0")!;
      assert.equal(afterSoloBotRow.updatedSeq, soloBotRow.updatedSeq);
    } finally {
      service.internalMcpBridge.unregisterSession("m5-i6-mcp-react-session");
    }

    const roomId = "room_m5_multibot";
    agentOwnerByAgentId.set(roomId, 1);
    roomSharedAgents.add(roomId);

    service.ledgerDb.appendOrUpdateEntry({
      agentId: roomId,
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        content: "Review PR #42",
        timestampMs: 1767139310000,
      },
    });
    service.ledgerDb.appendOrUpdateEntry({
      agentId: roomId,
      entryId: "t0s0",
      entryKind: "send-message",
      body: {
        id: "t0s0",
        kind: "send-message",
        requestId: "req_room_a",
        streaming: false,
        author: { id: "bot_a", name: "Coder" },
        message: { type: "text", content: "PR #42 ready." },
        timestampMs: 1767139311000,
      },
    });
    service.ledgerDb.appendOrUpdateEntry({
      agentId: roomId,
      entryId: "t0s1",
      entryKind: "send-message",
      body: {
        id: "t0s1",
        kind: "send-message",
        requestId: "req_room_b",
        streaming: false,
        author: { id: "bot_b", name: "Reviewer" },
        message: { type: "text", content: "LGTM!" },
        timestampMs: 1767139312000,
      },
    });

    const roomUserOk = await reactionsController.applyAgentReaction({
      conversationAgentId: roomId,
      actorAgentId: "bot_b",
      actorDisplayName: "Reviewer",
      messageAddress: "[t0u]",
      emoji: "👍",
      isGroupRoom: true,
    });
    assert.equal(roomUserOk.ok, true);

    const roomPeerOk = await reactionsController.applyAgentReaction({
      conversationAgentId: roomId,
      actorAgentId: "bot_b",
      actorDisplayName: "Reviewer",
      messageAddress: "[t0s0]",
      emoji: "🎉",
      isGroupRoom: true,
    });
    assert.equal(roomPeerOk.ok, true);
    const peerBody = decodeBase64JsonBody(roomPeerOk.record.body);
    assert.deepEqual(peerBody.reactions, [
      { emoji: "🎉", by: "bot_b", name: "Reviewer" },
    ]);

    const roomSelfBlocked = await reactionsController.applyAgentReaction({
      conversationAgentId: roomId,
      actorAgentId: "bot_b",
      actorDisplayName: "Reviewer",
      messageAddress: "[t0s1]",
      emoji: "❤️",
      isGroupRoom: true,
    });
    assert.equal(roomSelfBlocked.ok, false);
    if (!roomSelfBlocked.ok) {
      assert.equal(roomSelfBlocked.reason, "forbidden_target");
    }

    const forbiddenRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: soloAgentId, entryId: "t0u", emoji: "👍" },
      otherTenantToken,
    );
    assert.equal(forbiddenRes.status, 403);
    assert.equal(forbiddenRes.data.code, "permission_denied");

    const invalidArgRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: "", entryId: "t0u", emoji: "👍" },
      ownerToken,
    );
    assert.equal(invalidArgRes.status, 400);

    const badEmojiRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: soloAgentId, entryId: "t0u", emoji: "   " },
      ownerToken,
    );
    assert.equal(badEmojiRes.status, 200);
    assert.equal(badEmojiRes.data.refusal?.failureCode, "invalid_emoji");

    const missingEntryRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: soloAgentId, entryId: "non_existent_entry", emoji: "👍" },
      ownerToken,
    );
    assert.equal(missingEntryRes.status, 200);
    assert.equal(missingEntryRes.data.refusal?.failureCode, "entry_not_found");

    const fbRow = await reactionsController.appendFeedbackPrompt({
      agentId: soloAgentId,
      requestId: "req_solo_0",
    });
    assert.ok(fbRow);

    const nonMessageReactionRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: soloAgentId, entryId: fbRow!.entryId, emoji: "👍" },
      ownerToken,
    );
    assert.equal(nonMessageReactionRes.status, 200);
    assert.equal(
      nonMessageReactionRes.data.refusal?.failureCode,
      "invalid_reaction_target",
    );
  });

  it("4. executes the full 4-action VoteGrokBotFeedback state machine (prompt -> DOWN/improve -> SUBMIT/voted -> REVERT/prompt -> UP/voted) over binary proto", async () => {
    const agentId = "agent_m5_feedback_fsm";
    agentOwnerByAgentId.set(agentId, 1);

    service.ledgerDb.appendOrUpdateEntry({
      agentId,
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        content: "Explain single-slot reconciliation",
        timestampMs: 1767139400000,
      },
    });

    const promptRec = await reactionsController.appendFeedbackPrompt({
      agentId,
      requestId: "turn_fsm_01",
      timestampMs: 1767139405000,
    });
    assert.ok(promptRec);
    assert.equal(promptRec!.entryId, "fb-turn_fsm_01");
    const dupRec = await reactionsController.appendFeedbackPrompt({
      agentId,
      requestId: "turn_fsm_01",
    });
    assert.equal(dupRec!.seq, promptRec!.seq);
    assert.equal(dupRec!.updatedSeq, promptRec!.updatedSeq);

    const readFbBody = () => {
      const row = service.ledgerDb
        .listTranscriptEntries({ agentId })
        .entries.find((e) => e.entryId === "fb-turn_fsm_01")!;
      return { row, body: decodeBase64JsonBody(row.body) };
    };

    assert.equal(readFbBody().body.state, "prompt");
    assert.equal("sentiment" in readFbBody().body, false);

    const downRes = await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      "aiserver.v1.VoteGrokBotFeedbackRequest",
      "aiserver.v1.VoteGrokBotFeedbackResponse",
      { agentId, entryId: "fb-turn_fsm_01", action: 2 },
      ownerToken,
      false,
    );
    assert.equal(downRes.status, 200);
    assert.equal((downRes.message as any)?.refusal, undefined);
    assert.equal(readFbBody().body.state, "improve");
    assert.equal(readFbBody().body.sentiment, "down");

    const submitRes = await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      "aiserver.v1.VoteGrokBotFeedbackRequest",
      "aiserver.v1.VoteGrokBotFeedbackResponse",
      {
        agentId,
        entryId: "fb-turn_fsm_01",
        action: 3,
        categories: ["inaccurate", "incomplete"],
        comment: "Missed edge case on multi-reactor toggle",
      },
      ownerToken,
      true,
    );
    assert.equal(submitRes.status, 200);
    assert.equal(readFbBody().body.state, "voted");
    assert.equal(readFbBody().body.sentiment, "down");

    const revertRes = await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      "aiserver.v1.VoteGrokBotFeedbackRequest",
      "aiserver.v1.VoteGrokBotFeedbackResponse",
      { agentId, entryId: "fb-turn_fsm_01", action: 4 },
      ownerToken,
      false,
    );
    assert.equal(revertRes.status, 200);
    assert.equal(readFbBody().body.state, "prompt");
    assert.equal("sentiment" in readFbBody().body, false);

    const upRes = await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      "aiserver.v1.VoteGrokBotFeedbackRequest",
      "aiserver.v1.VoteGrokBotFeedbackResponse",
      { agentId, entryId: "fb-turn_fsm_01", action: 1 },
      ownerToken,
      true,
    );
    assert.equal(upRes.status, 200);
    assert.equal(readFbBody().body.state, "voted");
    assert.equal(readFbBody().body.sentiment, "up");
    assert.equal(readFbBody().row.seq, promptRec!.seq);
    assert.ok(readFbBody().row.updatedSeq >= promptRec!.updatedSeq + 4n);

    const fsmAudits = reactionsController.listFeedbackAuditRecords({
      agentId,
      requestId: "turn_fsm_01",
    });
    assert.deepEqual(
      fsmAudits.map((a) => a.sentiment),
      ["DOWN", "DOWN", "RETRACTED", "UP"],
    );
    assert.deepEqual(fsmAudits[1]!.categories, ["inaccurate", "incomplete"]);
    assert.equal(
      fsmAudits[1]!.comment,
      "Missed edge case on multi-reactor toggle",
    );

    const badTargetVote = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      { agentId, entryId: "t0u", action: 1 },
      ownerToken,
    );
    assert.equal(badTargetVote.status, 200);
    assert.equal(
      badTargetVote.data.refusal?.failureCode,
      "feedback_target_unavailable",
    );

    const unspecVote = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      { agentId, entryId: "fb-turn_fsm_01", action: 0 },
      ownerToken,
    );
    assert.equal(unspecVote.status, 400);

    const crossTenantVote = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      { agentId, entryId: "fb-turn_fsm_01", action: 1 },
      otherTenantToken,
    );
    assert.equal(crossTenantVote.status, 403);
  });

  it("5. launches real unmodified Grok Bot 1.17.0 on dedicated Xvfb (:176..:189) and captures message bubble Emoji reaction pills + Feedback voting cards screenshot", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const bgNames = [
      "Release Audit Monitor",
      "Protocol Schema Verifier",
      "Latency Watchdog",
      "Incident Triage Helper",
      "Changelog Sync Agent",
    ];
    for (const name of bgNames) {
      const c = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name },
        ownerToken,
      );
      assert.equal(c.status, 200);
      const id = String(c.data.agent?.agentId ?? c.data.agent?.id ?? c.data.agentId ?? "");
      assert.ok(id.length > 0);
      agentOwnerByAgentId.set(id, 1);
      await sleep(15);
    }

    const createPrimary = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Reactions & Feedback Bot" },
      ownerToken,
    );
    assert.equal(createPrimary.status, 200);
    const uiAgentId = String(
      createPrimary.data.agent?.agentId ?? createPrimary.data.agent?.id ?? createPrimary.data.agentId ?? "",
    );
    assert.ok(uiAgentId.length > 0);
    agentOwnerByAgentId.set(uiAgentId, 1);
    roomSharedAgents.add(uiAgentId);

    const nonce1 = crypto.randomUUID();
    const send1 = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: nonce1,
        text: "Verify 1.17.0 single-slot emoji tapbacks (ReactToGrokBotMessage) and turn feedback voting.",
      },
      ownerToken,
    );
    assert.equal(send1.status, 200);

    let turn1UserEntryId = "";
    let turn1BotEntryId = "";
    let turn1RequestId = "";
    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 30 },
          ownerToken,
        );
        const decoded = (list.data.entries ?? []).map((e: any) => ({
          entryId: String(e.entryId),
          body: decodeBase64JsonBody(e.body),
        }));
        const u = decoded.find(
          (d: any) => d.body.kind === "message" && d.body.role === "user",
        );
        const b = decoded.find(
          (d: any) =>
            d.body.kind === "send-message" && d.body.streaming === false,
        );
        if (u && b) {
          turn1UserEntryId = u.entryId;
          turn1BotEntryId = b.entryId;
          turn1RequestId = String(b.body.requestId || "turn1_req");
          return true;
        }
        return false;
      },
      12_000,
      40,
      "Turn 1 settled in ledger",
    );

    const botReactT1 = await reactionsController.applyAgentReaction({
      conversationAgentId: uiAgentId,
      actorAgentId: uiAgentId,
      messageAddress: turn1UserEntryId,
      emoji: "👍",
      isGroupRoom: false,
    });
    assert.equal(botReactT1.ok, true);

    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      "aiserver.v1.ReactToGrokBotMessageRequest",
      "aiserver.v1.ReactToGrokBotMessageResponse",
      { agentId: uiAgentId, entryId: turn1BotEntryId, emoji: "👍" },
      ownerToken,
      false,
    );
    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      "aiserver.v1.ReactToGrokBotMessageRequest",
      "aiserver.v1.ReactToGrokBotMessageResponse",
      { agentId: uiAgentId, entryId: turn1BotEntryId, emoji: "❤️" },
      ownerToken,
      false,
    );

    const fb1 = await reactionsController.appendFeedbackPrompt({
      agentId: uiAgentId,
      requestId: turn1RequestId,
    });
    assert.ok(fb1);
    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      "aiserver.v1.VoteGrokBotFeedbackRequest",
      "aiserver.v1.VoteGrokBotFeedbackResponse",
      { agentId: uiAgentId, entryId: fb1!.entryId, action: 1 },
      ownerToken,
      false,
    );

    const nonce2 = crypto.randomUUID();
    const send2 = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: nonce2,
        text: "Turn 2: render multi-reactor emoji pills alongside a live feedback prompt card.",
      },
      ownerToken,
    );
    assert.equal(send2.status, 200);

    let turn2UserEntryId = "";
    let turn2BotEntryId = "";
    let turn2RequestId = "";
    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 40 },
          ownerToken,
        );
        const decoded = (list.data.entries ?? []).map((e: any) => ({
          entryId: String(e.entryId),
          body: decodeBase64JsonBody(e.body),
        }));
        const users = decoded.filter(
          (d: any) => d.body.kind === "message" && d.body.role === "user",
        );
        const bots = decoded.filter(
          (d: any) =>
            d.body.kind === "send-message" && d.body.streaming === false,
        );
        if (users.length >= 2 && bots.length >= 2) {
          turn2UserEntryId = users[users.length - 1]!.entryId;
          turn2BotEntryId = bots[bots.length - 1]!.entryId;
          turn2RequestId = String(
            bots[bots.length - 1]!.body.requestId || "turn2_req",
          );
          return true;
        }
        return false;
      },
      12_000,
      40,
      "Turn 2 settled in ledger",
    );

    await reactionsController.applyAgentReaction({
      conversationAgentId: uiAgentId,
      actorAgentId: uiAgentId,
      messageAddress: turn2UserEntryId,
      emoji: "🎉",
      isGroupRoom: false,
    });
    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      "aiserver.v1.ReactToGrokBotMessageRequest",
      "aiserver.v1.ReactToGrokBotMessageResponse",
      { agentId: uiAgentId, entryId: turn2UserEntryId, emoji: "🎉" },
      ownerToken,
      false,
    );

    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      "aiserver.v1.ReactToGrokBotMessageRequest",
      "aiserver.v1.ReactToGrokBotMessageResponse",
      { agentId: uiAgentId, entryId: turn2BotEntryId, emoji: "👍" },
      ownerToken,
      false,
    );
    await callUnaryProto(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      "aiserver.v1.ReactToGrokBotMessageRequest",
      "aiserver.v1.ReactToGrokBotMessageResponse",
      { agentId: uiAgentId, entryId: turn2BotEntryId, emoji: "❤️" },
      collabRoomToken,
      false,
    );

    const fb2 = await reactionsController.appendFeedbackPrompt({
      agentId: uiAgentId,
      requestId: turn2RequestId,
    });
    assert.ok(fb2);

    const finalEntriesRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId: uiAgentId, limit: 50 },
      ownerToken,
    );
    const allBodiesJson = JSON.stringify(
      (finalEntriesRes.data.entries ?? []).map((e: any) =>
        decodeBase64JsonBody(e.body),
      ),
    );
    assert.equal(
      allBodiesJson.includes("Turn complete."),
      false,
      "Transcript must contain zero Turn complete ghost bubbles",
    );

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: uiAgentId },
      ownerToken,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(
      setMainRes.data.settings?.pinnedAgents?.agentIds ?? [],
      [],
    );

    const rosterRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      ownerToken,
    );
    assert.equal(rosterRes.status, 200);
    const sortedSidebarIds = [...(rosterRes.data.agents ?? [])]
      .sort(
        (a: any, b: any) =>
          Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0),
      )
      .map((a: any) => String(a.agentId || a.id));
    assert.ok(sortedSidebarIds.length >= 6);
    const uiRowIdx = sortedSidebarIds.indexOf(uiAgentId);
    assert.equal(uiRowIdx, 0, "Reactions & Feedback Bot must sit at row 0");

    const displayNum = allocateIsolatedDisplay(176, 189);
    assert.ok(displayNum >= 176 && displayNum <= 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5i6-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_PATH), { recursive: true });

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
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      xvfb = spawn(
        "/usr/bin/Xvfb",
        [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
        { stdio: "ignore" },
      );

      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        5_000,
        50,
        `Xvfb ${display} socket`,
      );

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

      let grokStderr = "";
      grokProc.stderr?.on("data", (chunk: Buffer) => {
        if (grokStderr.length < 16_000) grokStderr += chunk.toString("utf8");
      });

      let winId = "";
      await waitFor(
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
        180,
        "Grok Bot 1.17.0 X11 window",
      );

      try {
        execFileSync(
          "/usr/bin/xdotool",
          [
            "windowmove",
            winId,
            "0",
            "0",
            "windowsize",
            winId,
            "1440",
            "900",
            "windowfocus",
            winId,
          ],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(1400);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs
          .readFileSync(browserUrlsLog, "utf8")
          .split(/\r?\n/)
          .filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      if (
        !findOpenedLoginUrl() &&
        service.auth.listPendingChallenges().length === 0
      ) {
        const candidateClicks: Array<[number, number]> = [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ];
        for (const [x, y] of candidateClicks) {
          if (
            findOpenedLoginUrl() ||
            service.auth.listPendingChallenges().length > 0
          ) {
            break;
          }
          try {
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", String(x), String(y), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(250);
        }
        if (
          !findOpenedLoginUrl() &&
          service.auth.listPendingChallenges().length === 0
        ) {
          for (const keySeq of [
            ["Return"],
            ["Tab", "Return"],
            ["Tab", "Tab", "Return"],
            ["space"],
          ]) {
            if (
              findOpenedLoginUrl() ||
              service.auth.listPendingChallenges().length > 0
            ) {
              break;
            }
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

      await waitFor(
        () =>
          Boolean(findOpenedLoginUrl()) ||
          service.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 PKCE challenge (${grokStderr.slice(0, 240)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await originalFetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await originalFetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            uuid,
            challenge,
            password: ADMIN_PASSWORD,
            action: "approve",
          }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, ADMIN_PASSWORD);
      }

      await waitFor(
        () => {
          const reqs = service.httpServer
            .getRecordedRequests()
            .slice(recordedOffset);
          const hasPoll200 = reqs.some(
            (r) => r.url.startsWith("/auth/poll") && r.statusCode === 200,
          );
          const hasListAgents = reqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
          return hasPoll200 && hasListAgents;
        },
        15_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          execFileSync(
            "/usr/bin/xdotool",
            [
              "windowmove",
              mainWin,
              "0",
              "0",
              "windowsize",
              mainWin,
              "1440",
              "900",
              "windowfocus",
              mainWin,
            ],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(450);

      // Select row 0 ("Reactions & Feedback Bot") in the left vertical conversation sidebar
      const rowCenterY = 90 + uiRowIdx * 58;
      execFileSync(
        "/usr/bin/xdotool",
        ["mousemove", "110", String(rowCenterY), "click", "1"],
        { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
      );

      await sleep(1800);

      // Push a live real-time WatchGrokBotTranscripts reaction update while Grok Bot 1.17.0 has the conversation open!
      await reactionsController.applyAgentReaction({
        conversationAgentId: uiAgentId,
        actorAgentId: "bot_live_peer",
        actorDisplayName: "Audit Peer",
        messageAddress: turn2BotEntryId,
        emoji: "🎉",
        isGroupRoom: true,
      });

      await sleep(1500);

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
          SCREENSHOT_PATH,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_PATH), true);
      const stat = fs.statSync(SCREENSHOT_PATH);
      assert.ok(
        stat.size > 35 * 1024,
        `Expected real Grok Bot 1.17.0 PNG > 35KB, got ${stat.size} bytes`,
      );

      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Unexpected 5xx responses during Grok Bot 1.17.0 UI run: ${JSON.stringify(unexpected5xx)}`,
      );
      assert.deepEqual(externalOutboundUrls, []);
    } finally {
      if (grokProc?.pid) {
        try {
          process.kill(-grokProc.pid, "SIGKILL");
        } catch {}
        try {
          grokProc.kill("SIGKILL");
        } catch {}
      }
      if (xvfb?.pid) {
        try {
          xvfb.kill("SIGKILL");
        } catch {}
      }
      try {
        fs.rmSync(clientTmp, { recursive: true, force: true });
      } catch {}
    }
  });
});
