/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const EXPECTED_PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_STREAMED_CHAT = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.2.0/m2-t3-grokbot-117-streamed-chat.png",
);
const SCREENSHOT_MIDTURN_STEER = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.2.0/m2-t3-grokbot-117-midturn-steer.png",
);
const SCREENSHOT_POST_ROLLBACK = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.2.0/m2-t3-grokbot-117-post-rollback.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

const textDecoder = new TextDecoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
  intervalMs = 30,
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
  assert.ok(tokens.accessToken.length > 20);
  return tokens.accessToken;
}

function decodeBase64JsonBody(b64OrText: unknown): Record<string, unknown> {
  if (typeof b64OrText !== "string" || b64OrText.length === 0) {
    return {};
  }
  const trimmed = b64OrText.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8")) as Record<string, unknown>;
}

interface DecodedWatchEntry {
  seq: bigint;
  updatedSeq: bigint;
  entryId: string;
  entryKind: string;
  bodyJson: Record<string, unknown> | null;
}

interface DecodedWatchFrameRecord {
  receivedAtMs: number;
  caseName: string;
  raw: any;
  entries?: DecodedWatchEntry[];
  deletes?: Array<{ seq: bigint; updatedSeq: bigint; entryId: string }>;
}

async function openWatchTranscriptsStream(
  baseUrl: string,
  token: string,
  requestObj: Record<string, unknown>,
): Promise<{
  frames: DecodedWatchFrameRecord[];
  close(): Promise<void>;
}> {
  const ReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
  const FrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
  const normalizedReq: Record<string, unknown> = {
    ...requestObj,
    ...(Array.isArray(requestObj.cursors)
      ? {
          cursors: requestObj.cursors.map((c: any) => ({
            ...c,
            afterUpdatedSeq:
              typeof c?.afterUpdatedSeq === "bigint" ? c.afterUpdatedSeq : BigInt(c?.afterUpdatedSeq ?? 0),
          })),
        }
      : {}),
  };
  const reqPayload = new ReqType(normalizedReq as any).toBinary();
  const framedReq = Buffer.alloc(5 + reqPayload.byteLength);
  framedReq.writeUInt8(0x00, 0);
  framedReq.writeUInt32BE(reqPayload.byteLength, 1);
  framedReq.set(reqPayload, 5);

  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${token}`,
    },
    body: framedReq,
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const frames: DecodedWatchFrameRecord[] = [];
  const decoder = new ConnectEnvelopeDecoder();
  const reader = res.body.getReader();

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const envs = decoder.push(value);
        for (const env of envs) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) continue;
          const rawBytes =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0 ? await gzipDecompressBytes(env.data) : env.data;
          const decoded = FrameType.fromBinary(rawBytes) as any;
          const caseName = String(decoded?.frame?.case ?? "unknown");
          const val = decoded?.frame?.value;
          let entries: DecodedWatchEntry[] | undefined;
          let deletes: Array<{ seq: bigint; updatedSeq: bigint; entryId: string }> | undefined;
          if (caseName === "rows" && val) {
            entries = (val.entries ?? []).map((e: any) => {
              let bodyJson: Record<string, unknown> | null = null;
              if (e.body instanceof Uint8Array && e.body.byteLength > 0) {
                try {
                  bodyJson = JSON.parse(textDecoder.decode(e.body)) as Record<string, unknown>;
                } catch {
                  bodyJson = null;
                }
              }
              return {
                seq: BigInt(e.seq ?? 0),
                updatedSeq: BigInt(e.updatedSeq ?? 0),
                entryId: String(e.entryId ?? ""),
                entryKind: String(e.entryKind ?? ""),
                bodyJson,
              };
            });
            deletes = (val.deletes ?? []).map((d: any) => ({
              seq: BigInt(d.seq ?? 0),
              updatedSeq: BigInt(d.updatedSeq ?? 0),
              entryId: String(d.entryId ?? ""),
            }));
          }
          frames.push({
            receivedAtMs: Date.now(),
            caseName,
            raw: val,
            ...(entries ? { entries } : {}),
            ...(deletes ? { deletes } : {}),
          });
        }
      }
    } catch {
      // Expected on close
    }
  })();

  await waitFor(
    () =>
      frames.some((f) => f.caseName === "connected") &&
      frames.some((f) => f.caseName === "agentState" && f.raw?.snapshot === true),
    5_000,
    20,
    "WatchGrokBotTranscripts connected + initial snapshot",
  );

  return {
    frames,
    async close() {
      ac.abort();
      try {
        await reader.cancel();
      } catch {}
      await Promise.race([pump, sleep(300)]);
    },
  };
}

interface CapturedOpenAIRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: {
    model: string;
    stream: boolean;
    messages: OpenAIChatRequestMessage[];
    tools?: Array<{
      type: string;
      function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
      };
    }>;
    [key: string]: unknown;
  };
}

type OpenAISseHandler = (
  captured: CapturedOpenAIRequest,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void | Promise<void>;

interface LocalMockOpenAIServer {
  baseUrl: string;
  port: number;
  agentTurnRequests: CapturedOpenAIRequest[];
  handlerErrors: unknown[];
  setAgentTurnHandler(handler: OpenAISseHandler): void;
  close(): Promise<void>;
}

async function startLocalMockOpenAIServer(): Promise<LocalMockOpenAIServer> {
  const agentTurnRequests: CapturedOpenAIRequest[] = [];
  const handlerErrors: unknown[] = [];
  let activeHandler: OpenAISseHandler | undefined;

  for (let attempt = 0; attempt < 10; attempt++) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const parsed = (rawText.length > 0 ? JSON.parse(rawText) : {}) as CapturedOpenAIRequest["body"];
        const captured: CapturedOpenAIRequest = {
          method: req.method ?? "POST",
          url: req.url ?? "/",
          authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          body: parsed,
        };

        const hasAgentTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        if (!hasAgentTools) {
          // Background auxiliary no-tool helper (e.g. memory extraction)
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
          });
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-aux-${Date.now()}`,
              model: parsed.model || "gpt-4.1",
              choices: [{ index: 0, delta: { content: "NONE" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 16, completion_tokens: 1, total_tokens: 17 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        agentTurnRequests.push(captured);
        if (!activeHandler) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No activeHandler configured" } }));
          return;
        }
        void Promise.resolve(activeHandler(captured, req, res)).catch((err) => {
          handlerErrors.push(err);
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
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
      agentTurnRequests,
      handlerErrors,
      setAgentTurnHandler(handler: OpenAISseHandler) {
        handlerErrors.length = 0;
        activeHandler = handler;
      },
      async close() {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Unable to bind unreserved 127.0.0.1:0 port for LocalMockOpenAIServer");
}

async function streamSendMessageSse(
  res: http.ServerResponse,
  options: {
    callId: string;
    content: string;
    reasoning?: string;
    chunks?: number;
    chunkDelayMs?: number;
  },
): Promise<void> {
  const argsJson = JSON.stringify({ type: "text", content: options.content });
  const chunkCount = Math.max(2, options.chunks ?? 6);
  const chunkDelayMs = options.chunkDelayMs ?? 12;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });

  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${options.callId}`,
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            ...(options.reasoning ? { reasoning_content: options.reasoning } : {}),
          },
        },
      ],
    })}\n\n`,
  );

  const stepSize = Math.max(1, Math.ceil(argsJson.length / chunkCount));
  const slices: string[] = [];
  for (let i = 0; i < argsJson.length; i += stepSize) {
    slices.push(argsJson.slice(i, i + stepSize));
  }

  for (let idx = 0; idx < slices.length; idx++) {
    if (res.writableEnded || res.destroyed) return;
    const isFirst = idx === 0;
    const isLast = idx === slices.length - 1;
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
                    arguments: slices[idx],
                  },
                },
              ],
            },
            ...(isLast ? { finish_reason: "tool_calls" } : {}),
          },
        ],
        ...(isLast ? { usage: { prompt_tokens: 380, completion_tokens: 48, total_tokens: 428 } } : {}),
      })}\n\n`,
    );
    if (!isLast && chunkDelayMs > 0) {
      await sleep(chunkDelayMs);
    }
  }

  if (!res.writableEnded && !res.destroyed) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

function writeStopSse(res: http.ServerResponse, text = "Turn complete."): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-stop-${Date.now()}`,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 420, completion_tokens: 5, total_tokens: 425 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("M2-T3: Full-Stack Default createOpenHostInference E2E Chat, Mid-Turn Steer, 3-Tier Rollback & Real Grok Bot 1.17.0 UI", () => {
  const ADMIN_PASSWORD = "m2-t3-e2e-password";
  let tmpRoot: string;
  let mockOpenAI: LocalMockOpenAIServer;
  let service: RunningOpenGrokBotService;
  let baseUrl: string;
  let token: string;

  let streamedChatAgentId = "";
  let midTurnSteerAgentId = "";
  let postRollbackAgentId = "";

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m2-t3-e2e-"));
    mockOpenAI = await startLocalMockOpenAIServer();

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "service-data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockOpenAI.baseUrl,
      OPENAI_API_KEY: "sk-m2-t3-e2e-live",
      OPENAI_MODEL: "gpt-4.1",
    });

    // CRITICAL: Boot with ZERO `inference` overrides — 100% default `open-extension-registry.ts` -> `createOpenHostInference`!
    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: { heartbeatIntervalMs: 350 },
      hostOptions: { transcriptPublishDebounceMs: 12 },
    });

    baseUrl = service.listenUrl;
    token = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
  });

  after(async () => {
    if (service) {
      await service.shutdown();
    }
    if (mockOpenAI) {
      await mockOpenAI.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. boots ready out-of-the-box without inference overrides, aborts live /v1/chat/completions SSE socket on InterruptGrokBotAgentRun, and resets generation on StartFreshGrokBotConversation", async () => {
    const turnExec = service.host.extensions.api(portedCore.HostExtensions.TurnExecution);
    assert.equal(
      await turnExec.isRunReady(),
      true,
      "Default createOpenHostInference must make TurnExecutionRegistry ready without overrides",
    );

    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; version: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, EXPECTED_PKG_VERSION);

    const ensureMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      token,
    );
    assert.equal(ensureMain.status, 200);

    // Seed companion sidebar conversations first so our 3 primary showcase agents sit at rows 1..3
    for (const auxName of ["M2-T3 Nonce Idempotency", "M2-T3 Crash Heal Audit"]) {
      const auxRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: auxName },
        token,
      );
      assert.equal(auxRes.status, 200);
    }

    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Interrupt & Fresh Reset" },
      token,
    );
    assert.equal(createRes.status, 200);
    const agentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      let sseSocketClosed = false;
      let releaseSlowHold: (() => void) | undefined;
      const slowSseStarted = new Promise<void>((resolve) => {
        mockOpenAI.setAgentTurnHandler(async (captured, req, res) => {
          const serialized = JSON.stringify(captured.body.messages);
          if (serialized.includes("SLOW_SSE_INTERRUPT_PROBE_404")) {
            req.on("close", () => {
              sseSocketClosed = true;
              releaseSlowHold?.();
            });
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache",
            });
            const partialArgs = '{"type":"text","content":"Streaming slow response before user interrupt...';
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-slow-int",
                model: "gpt-4.1",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_slow_int_1",
                          type: "function",
                          function: { name: "SendMessage", arguments: partialArgs },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            );
            resolve();
            await new Promise<void>((r) => {
              releaseSlowHold = r;
              setTimeout(r, 5_000);
            });
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
            return;
          }

          // Post-reset fresh turn
          assert.equal(
            serialized.includes("SLOW_SSE_INTERRUPT_PROBE_404"),
            false,
            "StartFreshGrokBotConversation must clear prior history from /v1/chat/completions",
          );
          if (captured.body.messages.at(-1)?.role === "tool") {
            writeStopSse(res);
            return;
          }
          await streamSendMessageSse(res, {
            callId: "call_fresh_after_int",
            content: "Fresh generation=1 conversation active after InterruptGrokBotAgentRun & StartFresh.",
            chunks: 3,
            chunkDelayMs: 5,
          });
        });
      });

      const sendSlow = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `m2_t3_int_${crypto.randomUUID().slice(0, 8)}`,
          text: "Run slow SSE stream SLOW_SSE_INTERRUPT_PROBE_404 so we can interrupt mid-flight.",
        },
        token,
      );
      assert.equal(sendSlow.status, 200);
      await slowSseStarted;

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              (f.entries ?? []).some((e) => e.entryKind === "send-message" && e.bodyJson?.streaming === true),
          ),
        5_000,
        20,
        "partial streaming=true SendMessage bubble before interrupt",
      );

      const intRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/InterruptGrokBotAgentRun",
        { agentId },
        token,
      );
      assert.equal(intRes.status, 200);

      await waitFor(() => sseSocketClosed, 5_000, 20, "upstream /v1/chat/completions SSE socket aborted");
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some((ls: any) => ls.agentId === agentId && ls.isRunning === false),
          ),
        5_000,
        25,
        "agentState isRunning=false after InterruptGrokBotAgentRun",
      );
      const interruptedSettlement = watch.frames
        .filter((f) => f.caseName === "agentState" && !f.raw?.snapshot)
        .flatMap((f) => f.raw?.live ?? [])
        .find((ls: any) => ls.agentId === agentId && ls.isRunning === false)!;
      assert.equal(interruptedSettlement.lastTurnSettlement?.outcome, "cancelled");

      // StartFreshGrokBotConversation -> three-tier full wipe + cleared(newGeneration = 2) broadcast
      const freshRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/StartFreshGrokBotConversation",
        { agentId },
        token,
      );
      assert.equal(freshRes.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) => f.caseName === "cleared" && f.raw?.agentId === agentId && Number(f.raw?.newGeneration) === 2,
          ),
        5_000,
        25,
        "WatchFrame.cleared(newGeneration=2) frame",
      );

      const postClearList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 20 },
        token,
      );
      assert.equal(postClearList.status, 200);
      assert.equal(Number(postClearList.data.generation), 2);
      assert.equal((postClearList.data.entries ?? []).length, 0);

      const freshNonce = `m2_t3_fresh_${crypto.randomUUID().slice(0, 8)}`;
      const sendFresh = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: freshNonce,
          text: "Confirm clean generation=1 prompt context after StartFreshGrokBotConversation.",
        },
        token,
      );
      assert.equal(sendFresh.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === agentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === freshNonce,
              ),
          ),
        8_000,
        25,
        "post-StartFresh turn settled with isRunning=false",
      );

      await waitFor(
        async () => {
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId, limit: 20 },
            token,
          );
          return (list.data.entries ?? []).some((e: any) => {
            const b = decodeBase64JsonBody(e.body);
            return (
              b.kind === "send-message" &&
              b.streaming === false &&
              String((b.message as any)?.content ?? "").includes("Fresh generation=1 conversation active")
            );
          });
        },
        8_000,
        30,
        "post-StartFresh turn settled",
      );
    } finally {
      await watch.close();
    }
  });

  it("2. [Scenario 1] executes 1:1 multi-turn /v1/chat/completions SSE streaming & SendMessage 2-step tool loop with live WatchGrokBotTranscripts deltas", async () => {
    await sleep(30);
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Streamed SSE Chat" },
      token,
    );
    assert.equal(createRes.status, 200);
    streamedChatAgentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId: streamedChatAgentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    const reqStartIdx = mockOpenAI.agentTurnRequests.length;
    let userTurnNumber = 0;

    mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
      assert.equal(captured.authorization, "Bearer sk-m2-t3-e2e-live");
      assert.equal(captured.body.stream, true);
      assert.equal(captured.body.model, "gpt-4.1");
      const sendTool = (captured.body.tools ?? []).find(
        (t) => t.function.name === "SendToUser" || t.function.name === "SendMessage",
      );
      assert.ok(
        sendTool,
        `/v1/chat/completions request must advertise SendToUser/SendMessage tool schema, got ${(captured.body.tools ?? []).map((t) => t.function.name).join(",")}`,
      );

      if (captured.body.messages.at(-1)?.role === "tool") {
        writeStopSse(res);
        return;
      }

      userTurnNumber++;
      if (userTurnNumber === 1) {
        await streamSendMessageSse(res, {
          callId: "call_s1_turn1",
          reasoning: "Explaining default createOpenHostInference -> OpenAIChatPromptExecutor SSE pipeline.",
          content:
            "Turn 1 streamed via /v1/chat/completions SSE: default createOpenHostInference streams SendMessage JSON deltas live into WatchGrokBotTranscripts with monotonic updated_seq.",
          chunks: 7,
          chunkDelayMs: 14,
        });
      } else {
        const serializedHistory = JSON.stringify(captured.body.messages);
        assert.ok(
          serializedHistory.includes("call_s1_turn1") &&
            serializedHistory.includes("Turn 1 streamed via /v1/chat/completions SSE"),
          "Turn 2 /v1/chat/completions request must replay Turn 1 assistant SendMessage tool_call and role='tool' result",
        );
        await streamSendMessageSse(res, {
          callId: "call_s1_turn2",
          reasoning: "Confirming multi-turn history replay and SendMessage tool loop closure.",
          content:
            "Turn 2 confirmed: full PromptMessage[] history and role='tool' round-trip replayed cleanly to /v1/chat/completions and rendered in Grok Bot 1.17.0.",
          chunks: 6,
          chunkDelayMs: 12,
        });
      }
    });

    try {
      const nonce1 = `m2_t3_s1_t1_${crypto.randomUUID().slice(0, 8)}`;
      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: streamedChatAgentId,
          messageId: nonce1,
          text: "How does OpenGrokBotService stream /v1/chat/completions SSE deltas into Grok Bot 1.17.0?",
        },
        token,
      );
      assert.equal(send1.status, 200);

      // Verify duplicate clientNonce idempotency triggers zero extra upstream /v1/chat/completions calls
      const send1Dup = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: streamedChatAgentId,
          messageId: nonce1,
          text: "How does OpenGrokBotService stream /v1/chat/completions SSE deltas into Grok Bot 1.17.0?",
        },
        token,
      );
      assert.equal(send1Dup.status, 200);
      assert.ok(
        send1Dup.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE" || send1Dup.data.delivery === 3,
      );

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              (f.entries ?? []).some(
                (e) =>
                  e.entryKind === "send-message" &&
                  e.bodyJson?.streaming === false &&
                  String((e.bodyJson?.message as any)?.content ?? "").includes("Turn 1 streamed via /v1/chat/completions SSE"),
              ),
          ) &&
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === streamedChatAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === nonce1,
              ),
          ),
        10_000,
        25,
        "Turn 1 final streaming=false send-message frame + isRunning=false settlement",
      );

      // Verify multiple incremental streaming=true frames with strictly monotonic updatedSeq
      const turn1SendUpdates = watch.frames
        .filter((f) => f.caseName === "rows" && f.raw?.agentId === streamedChatAgentId)
        .flatMap((f) => f.entries ?? [])
        .filter((e) => e.entryKind === "send-message");
      const streamingTrueUpdates = turn1SendUpdates.filter((e) => e.bodyJson?.streaming === true);
      assert.ok(
        streamingTrueUpdates.length >= 2,
        `Expected >= 2 live streaming=true SSE delta frames on WatchGrokBotTranscripts, got ${streamingTrueUpdates.length}`,
      );
      for (let i = 1; i < turn1SendUpdates.length; i++) {
        assert.ok(
          turn1SendUpdates[i]!.updatedSeq > turn1SendUpdates[i - 1]!.updatedSeq,
          "SendMessage streaming updates must carry strictly increasing updatedSeq",
        );
      }

      // Turn 2 follow-up
      const nonce2 = `m2_t3_s1_t2_${crypto.randomUUID().slice(0, 8)}`;
      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: streamedChatAgentId,
          messageId: nonce2,
          text: "Confirm Turn 2 replays Turn 1 tool history to /v1/chat/completions and settles cleanly.",
        },
        token,
      );
      assert.equal(send2.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === streamedChatAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === nonce2,
              ),
          ),
        10_000,
        25,
        "Turn 2 full 2-step SandAgentRunner settlement (isRunning=false)",
      );

      await waitFor(
        async () => {
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId: streamedChatAgentId, limit: 20 },
            token,
          );
          return (list.data.entries ?? []).some((e: any) => {
            const b = decodeBase64JsonBody(e.body);
            return (
              b.kind === "send-message" &&
              b.streaming === false &&
              String((b.message as any)?.content ?? "").includes("Turn 2 confirmed: full PromptMessage[] history")
            );
          });
        },
        10_000,
        30,
        "Turn 2 settled in ListGrokBotTranscriptEntries",
      );

      assert.deepEqual(mockOpenAI.handlerErrors, []);
      // 2 user turns x 2 SandAgentRunner steps = 4 agent /v1/chat/completions requests
      const totalAgentReqs = mockOpenAI.agentTurnRequests.length - reqStartIdx;
      assert.equal(totalAgentReqs, 4, `Expected 4 /v1/chat/completions steps across 2 turns, got ${totalAgentReqs}`);

      // Verify zero leaked private assistant text ("Turn complete." / "NONE") in Scenario 1 ledger
      const s1FinalList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: streamedChatAgentId, limit: 50 },
        token,
      );
      assert.equal(s1FinalList.status, 200);
      const s1Bodies = (s1FinalList.data.entries ?? []).map((e: any) => decodeBase64JsonBody(e.body));
      const s1Json = JSON.stringify(s1Bodies);
      assert.equal(s1Json.includes("Turn complete."), false, "Private plain assistant text must never leak into transcript entries");
      assert.equal(s1Json.includes('"NONE"'), false, "Memory extraction 'NONE' must never leak into transcript entries");
      assert.equal(
        s1Bodies.some((b: any) => b.kind === "message" && b.role === "assistant"),
        false,
        "No assistant role='assistant' plain message bubbles may appear in transcript ledger",
      );
    } finally {
      await watch.close();
    }
  });

  it("3. [Scenario 2] injects mid-turn user steer via runner.steer into Step 2 /v1/chat/completions and merges response in the same turn", async () => {
    await sleep(30);
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Mid-Turn Steer" },
      token,
    );
    assert.equal(createRes.status, 200);
    midTurnSteerAgentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    let stepCount = 0;
    let releaseStep1Gate: (() => void) | undefined;
    const step1Gate = new Promise<void>((r) => {
      releaseStep1Gate = r;
    });
    let notifyStep1Started: (() => void) | undefined;
    const step1Started = new Promise<void>((r) => {
      notifyStep1Started = r;
    });
    let sawSteeredPromptInStep2 = false;

    mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
      stepCount++;
      if (stepCount === 1) {
        notifyStep1Started?.();
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        const step1Content =
          "Step 1 in progress: compiling v0.2.0 Milestone 2 integration notes while listening for live steers...";
        const argsJson = JSON.stringify({ type: "text", content: step1Content });
        const half = Math.floor(argsJson.length / 2);

        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-steer-s1",
            model: "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_steer_step1",
                      type: "function",
                      function: { name: "SendMessage", arguments: argsJson.slice(0, half) },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );

        // Wait until the mid-turn steer RPC has been delivered to the active runner
        await Promise.race([step1Gate, sleep(4_000)]);

        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-steer-s1",
            model: "gpt-4.1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: argsJson.slice(half) } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 390, completion_tokens: 36, total_tokens: 426 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (stepCount === 2) {
        const serialized = JSON.stringify(captured.body.messages);
        sawSteeredPromptInStep2 = serialized.includes("STEER_NOTE_INCLUDE_DEFAULT_INFERENCE_AND_ROLLBACK");
        assert.equal(
          sawSteeredPromptInStep2,
          true,
          "Step 2 /v1/chat/completions must include the mid-turn steered user message in the same turn",
        );
        await streamSendMessageSse(res, {
          callId: "call_steer_step2",
          content:
            "Mid-turn steer received in Step 2! Merged v0.2.0 summary now highlights default createOpenHostInference in open-extension-registry.ts and three-tier RollBackGrokBotConversation.",
          chunks: 5,
          chunkDelayMs: 8,
        });
        return;
      }

      writeStopSse(res);
    });

    const steerWatch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId: midTurnSteerAgentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      const sendInitial = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: midTurnSteerAgentId,
          messageId: `m2_t3_s2_init_${crypto.randomUUID().slice(0, 8)}`,
          text: "Draft the v0.2.0 Milestone 2 release architecture summary.",
        },
        token,
      );
      assert.equal(sendInitial.status, 200);

      await step1Started;

      // Dispatch mid-turn steer while Step 1 SSE is actively in flight!
      const steerNonce = `m2_t3_s2_steer_${crypto.randomUUID().slice(0, 8)}`;
      const sendSteer = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: midTurnSteerAgentId,
          messageId: steerNonce,
          text: "Mid-turn steer (STEER_NOTE_INCLUDE_DEFAULT_INFERENCE_AND_ROLLBACK): include zero-override createOpenHostInference and 3-tier rollback!",
        },
        token,
      );
      assert.equal(sendSteer.status, 200);
      assert.equal(sendSteer.data.dispatched, true);
      assert.ok(
        sendSteer.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" || sendSteer.data.delivery === 2,
        `Expected ACCEPTED_TEMPORAL delivery routed to active runner.steer, got ${JSON.stringify(sendSteer.data)}`,
      );

      // Verify steered user message echoed on WatchGrokBotTranscripts while Step 1 is still gated
      await waitFor(
        () =>
          steerWatch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              f.raw?.agentId === midTurnSteerAgentId &&
              (f.entries ?? []).some((e) => e.bodyJson?.clientNonce === steerNonce),
          ),
        4_000,
        20,
        "steered user message echo on WatchGrokBotTranscripts during Step 1",
      );

      releaseStep1Gate?.();

      await waitFor(
        async () => {
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId: midTurnSteerAgentId, limit: 20 },
            token,
          );
          return (list.data.entries ?? []).some((e: any) => {
            const b = decodeBase64JsonBody(e.body);
            return (
              b.kind === "send-message" &&
              b.streaming === false &&
              String((b.message as any)?.content ?? "").includes("Mid-turn steer received in Step 2!")
            );
          });
        },
        10_000,
        30,
        "Merged Step 2 mid-turn steer reply settled",
      );

      await waitFor(
        () =>
          steerWatch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some((ls: any) => ls.agentId === midTurnSteerAgentId && ls.isRunning === false),
          ),
        5_000,
        25,
        "single turn settlement after mid-turn steer",
      );
      const steerSettlements = steerWatch.frames
        .filter((f) => f.caseName === "agentState" && !f.raw?.snapshot)
        .flatMap((f) => (f.raw?.live ?? []).filter((ls: any) => ls.agentId === midTurnSteerAgentId && ls.isRunning === false));
      assert.equal(steerSettlements.length, 1, "Mid-turn steer must complete within the single active turn");

      assert.equal(sawSteeredPromptInStep2, true);
      assert.equal(stepCount, 3, "Expected Step 1 SendMessage -> Step 2 merged SendMessage -> Step 3 stop");

      // Verify stale pre-steer preview bubble `t0s0` was retracted via WatchFrame.rows.deletes
      // and ZERO duplicate Step 1 bubble or leaked private assistant text ("Turn complete." / "NONE") exists
      assert.equal(
        steerWatch.frames.some(
          (f) =>
            f.caseName === "rows" &&
            f.raw?.agentId === midTurnSteerAgentId &&
            (f.deletes ?? []).some((d) => d.entryId === "t0s0"),
        ),
        true,
        "Stale pre-steer streaming preview bubble t0s0 must be deleted via WatchFrame.rows.deletes when Step 1 commits as t1s0",
      );

      const s2FinalList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: midTurnSteerAgentId, limit: 50 },
        token,
      );
      assert.equal(s2FinalList.status, 200);
      const s2Bodies = (s2FinalList.data.entries ?? []).map((e: any) => decodeBase64JsonBody(e.body));
      const s2Json = JSON.stringify(s2Bodies);
      assert.equal(s2Json.includes("Turn complete."), false, "Private plain assistant text must never leak in mid-turn steer");
      assert.equal(s2Json.includes('"NONE"'), false, "Memory extraction 'NONE' must never leak in mid-turn steer");
      const allS2SendMessages = s2Bodies.filter((b: any) => b.kind === "send-message");
      assert.equal(
        allS2SendMessages.length,
        2,
        `Mid-turn steer transcript must have strictly 2 send-message entries (Step 1 t1s0 + Step 2 t1s1), got ${allS2SendMessages.length}: ${JSON.stringify(allS2SendMessages)}`,
      );
      const step1Bubbles = s2Bodies.filter(
        (b: any) =>
          b.kind === "send-message" &&
          String(b.message?.content ?? "").includes("Step 1 in progress: compiling v0.2.0 Milestone 2 integration notes"),
      );
      assert.equal(
        step1Bubbles.length,
        1,
        `Step 1 SendMessage bubble must appear exactly once after mid-turn steer (got ${step1Bubbles.length}: ${JSON.stringify(step1Bubbles)})`,
      );
      assert.equal(step1Bubbles[0]?.id, "t1s0", "Authoritative Step 1 SendMessage after mid-turn steer must carry id t1s0");
    } finally {
      await steerWatch.close();
    }
  });

  it("4. [Scenario 3] executes three-tier RollBackGrokBotConversation rewinding /v1/chat/completions prompt context and erasing rolled-back transcript entries", async () => {
    await sleep(30);
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Post-Rollback Chat" },
      token,
    );
    assert.equal(createRes.status, 200);
    postRollbackAgentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId: postRollbackAgentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    let turnPhase: "turn1" | "turn2-ephemeral" | "turn3-post-rollback" = "turn1";
    let verifiedTurn3CleanHistory = false;

    mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
      if (captured.body.messages.at(-1)?.role === "tool") {
        writeStopSse(res);
        return;
      }

      const serialized = JSON.stringify(captured.body.messages);

      if (turnPhase === "turn1") {
        await streamSendMessageSse(res, {
          callId: "call_rb_t1",
          content:
            "Baseline Checkpoint #1 (M2_BASELINE_ANCHOR_01) saved across SandAgentDb, AgentStore blobs.db, and ServerTranscriptLedgerDb.",
          chunks: 4,
          chunkDelayMs: 6,
        });
        return;
      }

      if (turnPhase === "turn2-ephemeral") {
        await streamSendMessageSse(res, {
          callId: "call_rb_t2_bad",
          content:
            "Experimental detour SECRET_ROLLBACK_TOKEN_7749 — this entire turn must vanish after RollBackGrokBotConversation.",
          chunks: 4,
          chunkDelayMs: 6,
        });
        return;
      }

      // Turn 3 post-rollback: verify /v1/chat/completions context contains Turn 1 anchor and ZERO trace of Turn 2!
      assert.equal(
        serialized.includes("M2_BASELINE_ANCHOR_01"),
        true,
        "Post-rollback /v1/chat/completions history must retain Turn 1 baseline checkpoint",
      );
      assert.equal(
        serialized.includes("SECRET_ROLLBACK_TOKEN_7749"),
        false,
        "Post-rollback /v1/chat/completions history must NOT contain rolled-back Turn 2 token",
      );
      verifiedTurn3CleanHistory = true;

      await streamSendMessageSse(res, {
        callId: "call_rb_t3_clean",
        content:
          "3-tier RollBackGrokBotConversation verified! Upstream /v1/chat/completions context retained Checkpoint #1 with zero trace of the rolled-back turn, and clean continuation is live in Grok Bot 1.17.0.",
        chunks: 5,
        chunkDelayMs: 8,
      });
    });

    try {
      // Turn 1: Baseline checkpoint
      const rbNonce1 = `m2_t3_s3_t1_${crypto.randomUUID().slice(0, 8)}`;
      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: postRollbackAgentId,
          messageId: rbNonce1,
          text: "Establish baseline checkpoint M2_BASELINE_ANCHOR_01 before testing 3-tier rollback.",
        },
        token,
      );
      assert.equal(send1.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === postRollbackAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === rbNonce1,
              ),
          ),
        8_000,
        25,
        "Rollback Scenario Turn 1 full turn settlement",
      );

      // Turn 2: Ephemeral turn that will be rolled back
      turnPhase = "turn2-ephemeral";
      const rbNonce2 = `m2_t3_s3_t2_${crypto.randomUUID().slice(0, 8)}`;
      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: postRollbackAgentId,
          messageId: rbNonce2,
          text: "Run experimental detour SECRET_ROLLBACK_TOKEN_7749 (to be rolled back).",
        },
        token,
      );
      assert.equal(send2.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === postRollbackAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === rbNonce2,
              ),
          ),
        8_000,
        25,
        "Rollback Scenario Turn 2 full turn settlement before rollback",
      );

      // Execute 3-tier RollBackGrokBotConversation
      const rbRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
        { agentId: postRollbackAgentId },
        token,
      );
      assert.equal(rbRes.status, 200);

      await waitFor(
        () => watch.frames.some((f) => f.caseName === "rows" && (f.deletes ?? []).length >= 2),
        5_000,
        25,
        "WatchGrokBotTranscripts delete tombstones emitted on rollback",
      );

      const postRbList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: postRollbackAgentId, limit: 20 },
        token,
      );
      assert.equal(postRbList.status, 200);
      const postRbDecoded = (postRbList.data.entries ?? []).map((e: any) => decodeBase64JsonBody(e.body));
      assert.equal(
        JSON.stringify(postRbDecoded).includes("SECRET_ROLLBACK_TOKEN_7749"),
        false,
        "Rolled-back Turn 2 entries must vanish from ListGrokBotTranscriptEntries",
      );
      assert.equal(
        JSON.stringify(postRbDecoded).includes("M2_BASELINE_ANCHOR_01"),
        true,
        "Turn 1 baseline entries must remain intact after rolling back Turn 2",
      );

      // Turn 3: Clean continuation after rollback
      turnPhase = "turn3-post-rollback";
      const rbNonce3 = `m2_t3_s3_t3_${crypto.randomUUID().slice(0, 8)}`;
      const send3 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: postRollbackAgentId,
          messageId: rbNonce3,
          text: "Turn 2 was rolled back! Verify /v1/chat/completions only sees Checkpoint #1 and continue cleanly.",
        },
        token,
      );
      assert.equal(send3.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === postRollbackAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === rbNonce3,
              ),
          ),
        10_000,
        25,
        "Rollback Scenario Turn 3 full turn settlement",
      );

      await waitFor(
        async () => {
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId: postRollbackAgentId, limit: 20 },
            token,
          );
          return (list.data.entries ?? []).some((e: any) => {
            const b = decodeBase64JsonBody(e.body);
            return (
              b.kind === "send-message" &&
              b.streaming === false &&
              String((b.message as any)?.content ?? "").includes("3-tier RollBackGrokBotConversation verified!")
            );
          });
        },
        10_000,
        30,
        "Rollback Scenario Turn 3 settled",
      );

      assert.equal(verifiedTurn3CleanHistory, true);

      // Verify zero leaked private assistant text ("Turn complete." / "NONE") in Scenario 3 ledger
      const s3FinalList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: postRollbackAgentId, limit: 50 },
        token,
      );
      assert.equal(s3FinalList.status, 200);
      const s3Bodies = (s3FinalList.data.entries ?? []).map((e: any) => decodeBase64JsonBody(e.body));
      const s3Json = JSON.stringify(s3Bodies);
      assert.equal(s3Json.includes("Turn complete."), false, "Private plain assistant text must never leak in post-rollback chat");
      assert.equal(s3Json.includes('"NONE"'), false, "Memory extraction 'NONE' must never leak in post-rollback chat");
    } finally {
      await watch.close();
    }
  });

  it("5. launches unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb and captures all 3 M2-T3 scenario UI screenshots (streamed-chat, midturn-steer, post-rollback)", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`);
    assert.ok(streamedChatAgentId && midTurnSteerAgentId && postRollbackAgentId);

    // Keep pinnedAgents: [] so Grok Bot 1.17.0 renders the standard vertical conversation sidebar list
    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: postRollbackAgentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

    // Verify exact vertical sidebar order (sorted by updatedAtMs descending)
    const rosterRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      token,
    );
    assert.equal(rosterRes.status, 200);
    const sortedSidebarIds = [...(rosterRes.data.agents ?? [])]
      .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
      .map((a: any) => String(a.agentId || a.id));

    assert.ok(
      sortedSidebarIds.length >= 6,
      `Expected >= 6 conversations so Grok Bot 1.17.0 renders the full vertical sidebar, got ${sortedSidebarIds.length}`,
    );
    const postRollbackRowIdx = sortedSidebarIds.indexOf(postRollbackAgentId);
    const midTurnSteerRowIdx = sortedSidebarIds.indexOf(midTurnSteerAgentId);
    const streamedChatRowIdx = sortedSidebarIds.indexOf(streamedChatAgentId);
    assert.equal(postRollbackRowIdx, 0, "M2-T3 Post-Rollback Chat must sit at vertical sidebar row 0");
    assert.equal(midTurnSteerRowIdx, 1, "M2-T3 Mid-Turn Steer must sit at vertical sidebar row 1");
    assert.equal(streamedChatRowIdx, 2, "M2-T3 Streamed SSE Chat must sit at vertical sidebar row 2");

    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m2t3-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_STREAMED_CHAT), { recursive: true });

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
      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5_000, 60, "Xvfb socket");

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
        200,
        "Grok Bot 1.17.0 visible X11 window",
      );

      try {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", winId, "0", "0", "windowsize", winId, "1440", "900", "windowfocus", winId],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(1800);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs.readFileSync(browserUrlsLog, "utf8").split(/\r?\n/).filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
        const candidateClicks: Array<[number, number]> = [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ];
        for (const [x, y] of candidateClicks) {
          if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", String(x), String(y), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(300);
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
            await sleep(350);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 300)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await fetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ uuid, challenge, password: ADMIN_PASSWORD, action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, ADMIN_PASSWORD);
      }

      await waitFor(
        () => {
          const reqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200);
          return hasPoll200 && hasListAgents;
        },
        15_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      // Re-position & focus main window on raw Xvfb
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
            ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(400);

      const selectSidebarRowAndCapture = async (rowIndex: number, outPath: string) => {
        const rowCenterY = 90 + rowIndex * 58;
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", "110", String(rowCenterY), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
        await sleep(1600);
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
            outPath,
          ],
          { stdio: "inherit" },
        );
        assert.equal(fs.existsSync(outPath), true, `Expected screenshot at ${outPath}`);
        const stat = fs.statSync(outPath);
        assert.ok(
          stat.size > 40 * 1024,
          `Expected real Grok Bot 1.17.0 UI screenshot > 40KB for ${path.basename(outPath)}, got ${stat.size} bytes`,
        );
      };

      // Capture all 3 required M2-T3 real Grok Bot 1.17.0 scenario UI screenshots:
      await selectSidebarRowAndCapture(postRollbackRowIdx, SCREENSHOT_POST_ROLLBACK);
      await selectSidebarRowAndCapture(midTurnSteerRowIdx, SCREENSHOT_MIDTURN_STEER);
      await selectSidebarRowAndCapture(streamedChatRowIdx, SCREENSHOT_STREAMED_CHAT);

      // Verify all 3 captured PNGs are distinct frames reflecting each switched conversation
      const hashRollback = crypto.createHash("sha256").update(fs.readFileSync(SCREENSHOT_POST_ROLLBACK)).digest("hex");
      const hashSteer = crypto.createHash("sha256").update(fs.readFileSync(SCREENSHOT_MIDTURN_STEER)).digest("hex");
      const hashStreamed = crypto.createHash("sha256").update(fs.readFileSync(SCREENSHOT_STREAMED_CHAT)).digest("hex");
      assert.notEqual(hashRollback, hashSteer, "Post-rollback and mid-turn steer screenshots must depict distinct conversations");
      assert.notEqual(hashSteer, hashStreamed, "Mid-turn steer and streamed-chat screenshots must depict distinct conversations");
      assert.notEqual(hashRollback, hashStreamed, "Post-rollback and streamed-chat screenshots must depict distinct conversations");

      const unexpectedErrors = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpectedErrors,
        [],
        `Real Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpectedErrors)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      fs.rmSync(clientTmp, { recursive: true, force: true });
    }
  });

  it("6. enforces 1:1 single-avatar vs multi-bot room GrokBotAgent protocol separation, mainAgentId star gate, and ledger-backed sidebar message previews", async () => {
    const statsig = await callConnectJson(baseUrl, "aiserver.v1.AnalyticsService/BootstrapStatsig", {});
    assert.equal(statsig.status, 200);
    const gates = JSON.parse(statsig.data.config);
    assert.equal(
      gates.feature_gates?.sand_grok_main_agent?.value,
      true,
      "BootstrapStatsig must enable sand_grok_main_agent so main bot displays its bottom-right star badge",
    );

    const singleA = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Single Avatar Bot A" },
      token,
    );
    assert.equal(singleA.status, 200);
    const singleAId = String(singleA.data.agent.agentId || singleA.data.agent.id);

    const singleB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2-T3 Single Avatar Bot B" },
      token,
    );
    assert.equal(singleB.status, 200);
    const singleBId = String(singleB.data.agent.agentId || singleB.data.agent.id);

    const roomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "M2-T3 Multi-Bot Room",
        memberAgentIds: [singleAId, singleBId],
      },
      token,
    );
    assert.equal(roomRes.status, 200);
    const roomId = String(roomRes.data.agent.agentId || roomRes.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId: singleAId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        token,
      );
      assert.equal(listRes.status, 200);
      const agentsById = new Map<string, any>(
        (listRes.data.agents ?? []).map((a: any) => [String(a.agentId || a.id), a]),
      );

      for (const id of [singleAId, singleBId]) {
        const bot = agentsById.get(id);
        assert.ok(bot, `Expected 1:1 agent ${id} in ListGrokBotAgents`);
        assert.equal(bot.kind, "GROK_BOT_AGENT_KIND_AGENT", "1:1 bot must use GROK_BOT_AGENT_KIND_AGENT");
        assert.equal(
          bot.viewerAccess,
          "GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT",
          "1:1 bot must use GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT",
        );
        assert.deepEqual(bot.memberAgentIds ?? [], [], "1:1 bot must not carry memberAgentIds");
        assert.deepEqual(bot.people ?? [], [], "1:1 bot must not carry room people stack");
        assert.deepEqual(bot.seatedBots ?? [], [], "1:1 bot must not carry room seatedBots");
        assert.equal(bot.ownerDisplayName, undefined, "Owned 1:1 bot must not fabricate ownerDisplayName");
        assert.equal(bot.avatarVersion, undefined, "Default geometric 1:1 bot must omit avatarVersion");
        assert.equal(bot.sharedWithOthers, false);
      }

      const room = agentsById.get(roomId);
      assert.ok(room, "Expected multi-bot room in ListGrokBotAgents");
      assert.equal(room.kind, "GROK_BOT_AGENT_KIND_ROOM");
      assert.equal(room.viewerAccess, "GROK_BOT_AGENT_VIEWER_ACCESS_GROUP");
      assert.deepEqual(room.memberAgentIds, [singleAId, singleBId]);
      assert.equal((room.seatedBots ?? []).length, 2);
      assert.equal((room.people ?? []).length, 1);
      assert.equal(room.people[0].isViewer, true);

      // Verify sidebar single-line message preview updates on turn settlement, rollback, and startFresh
      let previewTurn = 0;
      mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
        if (captured.body.messages.at(-1)?.role === "tool") {
          writeStopSse(res);
          return;
        }
        previewTurn += 1;
        await streamSendMessageSse(res, {
          callId: `call_preview_${previewTurn}`,
          reasoning: "Emitting preview test reply.",
          content:
            previewTurn === 1
              ? "Preview Turn 1: single avatar sidebar summary active."
              : "Preview Turn 2: temporary turn before rollback.",
          chunks: 3,
          chunkDelayMs: 6,
        });
      });

      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId: singleAId, messageId: "preview-nonce-1", text: "Test sidebar preview 1" },
        token,
      );
      assert.equal(send1.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.client ?? []).some(
                (cs: any) =>
                  cs.agentId === singleAId &&
                  cs.lastMessagePreview === "Preview Turn 1: single avatar sidebar summary active." &&
                  cs.lastEntryPreview?.preview?.case === "text" &&
                  cs.lastEntryPreview?.preview?.value?.text ===
                    "Preview Turn 1: single avatar sidebar summary active.",
              ),
          ),
        8_000,
        25,
        "Turn 1 sidebar message preview clientState broadcast",
      );

      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId: singleAId, messageId: "preview-nonce-2", text: "Test sidebar preview 2" },
        token,
      );
      assert.equal(send2.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.client ?? []).some(
                (cs: any) =>
                  cs.agentId === singleAId &&
                  cs.lastMessagePreview === "Preview Turn 2: temporary turn before rollback.",
              ),
          ),
        8_000,
        25,
        "Turn 2 sidebar message preview clientState broadcast",
      );

      const framesBeforeRollback = watch.frames.length;
      const rbRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
        { agentId: singleAId },
        token,
      );
      assert.equal(rbRes.status, 200);

      await waitFor(
        () =>
          watch.frames.slice(framesBeforeRollback).some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.client ?? []).some(
                (cs: any) =>
                  cs.agentId === singleAId &&
                  cs.lastMessagePreview === "Preview Turn 1: single avatar sidebar summary active.",
              ),
          ),
        5_000,
        25,
        "Post-rollback sidebar message preview rewound to Turn 1",
      );

      const framesBeforeFresh = watch.frames.length;
      const freshRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/StartFreshGrokBotConversation",
        { agentId: singleAId },
        token,
      );
      assert.equal(freshRes.status, 200);

      await waitFor(
        () =>
          watch.frames.slice(framesBeforeFresh).some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.client ?? []).some(
                (cs: any) => cs.agentId === singleAId && !cs.lastMessagePreview,
              ),
          ),
        5_000,
        25,
        "StartFresh sidebar message preview cleared",
      );
    } finally {
      await watch.close();
      for (const id of [roomId, singleAId, singleBId]) {
        await callConnectJson(baseUrl, "aiserver.v1.GrokBotService/DeleteGrokBotAgent", { id }, token).catch(
          () => {},
        );
      }
    }
  });
});
