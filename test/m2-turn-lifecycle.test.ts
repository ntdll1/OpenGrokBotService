import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { createNullInferenceStub } from "../src/ogbs/host/open-extension-registry.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.2.0/m2-t2-grokbot-117-turn-lifecycle.png",
);

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs")) as typeof PortedCoreNamespace;

const { BasePromptExecutor, MockPromptExecutor, ProtoPromptBuilder, SandAgentDb } = portedCore;

const textDecoder = new TextDecoder("utf-8", { fatal: false });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 25,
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

async function callConnectJson<T = any>(
  baseUrl: string,
  rpcPath: string,
  body: Record<string, unknown>,
  token: string,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${token}`,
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

  const postForm = new URLSearchParams({
    challenge,
    uuid,
    password,
    mode: "login",
    redirectTarget: "sand",
  });

  const loginRes = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: postForm.toString(),
  });
  assert.equal(loginRes.status, 200, "Mode-A PKCE login submit must return HTTP 200");

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200, "Mode-A /auth/poll must return HTTP 200");
  const payload = (await pollRes.json()) as { accessToken: string };
  assert.ok(payload.accessToken && payload.accessToken.length > 16, "Must issue valid Bearer accessToken");
  return payload.accessToken;
}

interface DecodedWatchEntry {
  seq: bigint;
  updatedSeq: bigint;
  entryId: string;
  entryKind: string;
  bodyJson: Record<string, unknown> | null;
}

interface DecodedWatchFrameRecord {
  readonly receivedAtMs: number;
  readonly caseName: string;
  readonly raw: any;
  readonly entries?: DecodedWatchEntry[];
  readonly deletes?: Array<{ seq: bigint; updatedSeq: bigint; entryId: string }>;
}

interface LiveWatchClient {
  readonly frames: DecodedWatchFrameRecord[];
  close(): Promise<void>;
}

async function openWatchTranscriptsStream(
  baseUrl: string,
  token: string,
  requestObj: Record<string, unknown> = { includeUnlistedAgents: true },
): Promise<LiveWatchClient> {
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
  const reqMsg = new ReqType(normalizedReq as any);
  const reqPayload = reqMsg.toBinary();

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
  assert.equal(res.status, 200, "WatchGrokBotTranscripts HTTP status must be 200");
  assert.ok(res.body, "WatchGrokBotTranscripts response must carry ReadableStream body");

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
      // Expected on AbortController cancellation
    }
  })();

  await waitFor(
    () =>
      frames.some((f) => f.caseName === "connected") &&
      frames.some((f) => f.caseName === "agentState" && f.raw?.snapshot === true),
    5_000,
    20,
    "WatchGrokBotTranscripts connected + initial snapshot frames",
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

function flattenPromptMessagesToText(messages: readonly any[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (!m) continue;
    const role = String(m.role ?? "");
    if (typeof m.content === "string") {
      parts.push(`[${role}] ${m.content}`);
    } else if (Array.isArray(m.content)) {
      const sub = m.content
        .map((c: any) => {
          if (typeof c === "string") return c;
          if (typeof c?.text === "string") return c.text;
          if (c?.type === "tool-call") return `tool-call:${c.toolName}(${JSON.stringify(c.args)})`;
          if (c?.type === "tool-result") return `tool-result:${JSON.stringify(c.result ?? c.content)}`;
          return JSON.stringify(c);
        })
        .join(" ");
      parts.push(`[${role}] ${sub}`);
    } else {
      parts.push(`[${role}] ${JSON.stringify(m)}`);
    }
  }
  return parts.join("\n");
}

interface ControllableStepScript {
  readonly kind: "send-message-stream" | "finish-empty" | "error" | "hang-until-abort";
  readonly content?: string;
  readonly endTurn?: boolean;
  readonly chunkSize?: number;
  readonly chunkDelayMs?: number;
  readonly beforeStream?: () => Promise<void>;
  readonly afterFirstChunk?: () => Promise<void>;
  readonly errorMessage?: string;
}

interface CapturedInvocationRecord {
  readonly stepIndex: number;
  readonly initialStateSnapshot: any[];
  readonly builderMessagesSnapshot: any[];
  readonly requestMessagesSnapshot: any[];
  readonly flattenedText: string;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("Stream aborted by signal");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error("Stream aborted by signal");
      abortErr.name = "AbortError";
      reject(abortErr);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class ScriptedStreamingPromptExecutor extends (BasePromptExecutor as any) {
  private readonly initialStateSnapshot: any[];
  private readonly nextStepResolver: (inv: CapturedInvocationRecord) => ControllableStepScript;
  private readonly onRequestId?: (id: string) => void;

  constructor(
    initialState: any[] | undefined,
    nextStepResolver: (inv: CapturedInvocationRecord) => ControllableStepScript,
    onRequestId?: (id: string) => void,
  ) {
    super(new ProtoPromptBuilder(initialState));
    this.initialStateSnapshot = Array.isArray(initialState) ? structuredClone(initialState) : [];
    this.nextStepResolver = nextStepResolver;
    this.onRequestId = onRequestId;
  }

  stream(ctx: any, invocationId: string, _tools: unknown, _options: unknown) {
    this.onRequestId?.(`resp_${invocationId}`);
    const rawBuilderMsgs = this.getMessages();
    const reqMsgs = this.requestMessages();
    const flattenedText = flattenPromptMessagesToText(reqMsgs);
    const stepScript = this.nextStepResolver({
      stepIndex: 0,
      initialStateSnapshot: this.initialStateSnapshot,
      builderMessagesSnapshot: rawBuilderMsgs,
      requestMessagesSnapshot: reqMsgs,
      flattenedText,
    });

    const signal: AbortSignal | undefined = ctx?.signal;
    const toolCallId = `tc_${invocationId}_${crypto.randomUUID().slice(0, 8)}`;
    const toolName = "SendToUser";
    const sendArgs = {
      type: "text",
      content: stepScript.content ?? "OK",
      ...(stepScript.endTurn !== false ? { end_turn: true } : {}),
    };

    let resolveResponse!: (val: any) => void;
    let rejectResponse!: (err: unknown) => void;
    const response = new Promise<any>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    // Prevent unhandledRejection when consumer only awaits fullStream
    response.catch(() => {});

    const fullStream = (async function* () {
      try {
        if (stepScript.beforeStream) {
          await stepScript.beforeStream();
        }
        if (signal?.aborted || ctx?.canceled) {
          const abortErr = new Error("Aborted before stream");
          abortErr.name = "AbortError";
          throw abortErr;
        }

        if (stepScript.kind === "error") {
          const err = new Error(stepScript.errorMessage ?? "Simulated upstream inference failure") as Error & {
            code?: number;
            isConversationTooLarge?: boolean;
          };
          err.name = "ConnectError";
          err.code = 7; // PermissionDenied -> immediate NonRetriableError without backoff retries
          err.isConversationTooLarge = true;
          yield { type: "error", error: err };
          throw err;
        }

        if (stepScript.kind === "finish-empty") {
          yield {
            type: "finish",
            finishReason: "stop",
            usage: {
              promptTokens: 16,
              completionTokens: 1,
              totalTokens: 17,
            },
            logprobs: undefined,
            response: {
              id: `resp_${invocationId}`,
              timestamp: new Date(),
              modelId: "ogbs-m2-test-model",
            },
          };
          resolveResponse({
            id: `resp_${invocationId}`,
            timestamp: new Date(),
            modelId: "ogbs-m2-test-model",
            messages: [
              {
                id: `msg_${invocationId}`,
                role: "assistant",
                content: "",
              },
            ],
          });
          return;
        }

        if (stepScript.kind === "hang-until-abort") {
          yield {
            type: "tool-call-streaming-start",
            toolCallId,
            toolName,
          };
          const partialJson = `{"type":"text","content":"Partial streaming before user interrupt...`;
          yield {
            type: "tool-call-delta",
            toolCallId,
            toolName,
            argsTextDelta: partialJson.slice(0, 34),
          };
          await abortableDelay(8, signal);
          yield {
            type: "tool-call-delta",
            toolCallId,
            toolName,
            argsTextDelta: partialJson.slice(34),
          };
          if (stepScript.afterFirstChunk) {
            await stepScript.afterFirstChunk();
          }
          // Block until InterruptGrokBotAgentRun aborts `ctx.signal`
          await abortableDelay(30_000, signal);
        }

        // Normal token-by-token `SendToUser` (`SendMessage`) streaming
        yield {
          type: "tool-call-streaming-start",
          toolCallId,
          toolName,
        };

        const serializedArgs = JSON.stringify(sendArgs);
        const chunkSize = Math.max(1, stepScript.chunkSize ?? 6);
        const delayMs = Math.max(0, stepScript.chunkDelayMs ?? 8);
        let emittedFirst = false;

        for (let offset = 0; offset < serializedArgs.length; offset += chunkSize) {
          if (delayMs > 0) {
            await abortableDelay(delayMs, signal);
          }
          const slice = serializedArgs.slice(offset, offset + chunkSize);
          yield {
            type: "tool-call-delta",
            toolCallId,
            toolName,
            argsTextDelta: slice,
          };
          if (!emittedFirst) {
            emittedFirst = true;
            if (stepScript.afterFirstChunk) {
              await stepScript.afterFirstChunk();
            }
          }
        }

        yield {
          type: "tool-call",
          toolCallId,
          toolName,
          args: sendArgs,
        };

        yield {
          type: "finish",
          finishReason: "stop",
          usage: {
            promptTokens: 32,
            completionTokens: 24,
            totalTokens: 56,
          },
          logprobs: undefined,
          response: {
            id: `resp_${invocationId}`,
            timestamp: new Date(),
            modelId: "ogbs-m2-test-model",
          },
        };

        resolveResponse({
          id: `resp_${invocationId}`,
          timestamp: new Date(),
          modelId: "ogbs-m2-test-model",
          messages: [
            {
              id: `msg_${invocationId}`,
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId,
                  toolName,
                  args: sendArgs,
                },
              ],
            },
          ],
        });
      } catch (err) {
        rejectResponse(err);
        throw err;
      }
    })();

    return {
      fullStream,
      response,
      usage: Promise.resolve({ promptTokens: 32, completionTokens: 24, totalTokens: 56 }),
      extendedUsage: Promise.resolve({
        inputTokens: 32,
        outputTokens: 24,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        reasoningTokens: undefined,
        maxTokens: undefined,
      }),
      providerMetadata: Promise.resolve(undefined),
      invocationId: Promise.resolve(invocationId ?? crypto.randomUUID()),
    };
  }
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

describe("M2-T2: GrokBotServiceAdapter Turn Lifecycle, Idempotency, Token Streaming, Mid-Turn Steer, Interrupt, StartFresh/RollBack & Crash Recovery", () => {
  let tmpRoot: string;
  let service: RunningOpenGrokBotService | undefined;
  let baseUrl = "";
  let token = "";

  const capturedInvocations: CapturedInvocationRecord[] = [];
  let scriptedDeliveryStepsExecuted = 0;
  let scriptQueue: Array<(inv: CapturedInvocationRecord) => ControllableStepScript> = [];
  let defaultScriptFactory: (inv: CapturedInvocationRecord) => ControllableStepScript = () => ({
    kind: "finish-empty",
  });

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m2-t2-"));
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "primary-data"),
      ADMIN_LOGIN_PASSWORD: "m2-t2-test-password",
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: {
        heartbeatIntervalMs: 500,
        liveStateStaleAfterMs: 120_000,
        liveStateRenewalIntervalMs: 30_000,
      },
      hostOptions: {
        transcriptPublishDebounceMs: 10,
        createInferenceApi: () => {
          const baseStub = createNullInferenceStub(cfg);
          return {
            ...baseStub,
            isReady: async () => true,
            port: {
              ...baseStub.port,
              createSession(
                onRequestId?: (id: string) => void,
                sessionOpts?: { modelId?: string; modelOverride?: string; [key: string]: unknown },
              ) {
                const modelId = sessionOpts?.modelOverride ?? sessionOpts?.modelId ?? "ogbs-m2-test-model";
                if (
                  sessionOpts?.isSummarizationSession === true ||
                  sessionOpts?.isSubagent === true ||
                  sessionOpts?.requestSource === "prewarm"
                ) {
                  return {
                    getModelId: () => modelId,
                    getExecutor: (state?: any[]) => new MockPromptExecutor(() => ({ response: "" }), state),
                  };
                }
                return {
                  getModelId: () => modelId,
                  getExecutor: (state?: any[]) =>
                    new ScriptedStreamingPromptExecutor(
                      state,
                      (inv) => {
                        const enriched: CapturedInvocationRecord = {
                          ...inv,
                          stepIndex: capturedInvocations.length,
                        };
                        capturedInvocations.push(enriched);
                        const queuedFn = scriptQueue.shift();
                        if (queuedFn) {
                          scriptedDeliveryStepsExecuted += 1;
                          return queuedFn(enriched);
                        }
                        return defaultScriptFactory(enriched);
                      },
                      onRequestId,
                    ),
                };
              },
            },
          };
        },
      },
    });

    baseUrl = service.listenUrl;
    token = await loginModeAPkce(baseUrl, "m2-t2-test-password");
  });

  after(async () => {
    if (service) {
      await service.shutdown();
      service = undefined;
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. enforces (agentId, messageId) idempotency, clientNonce echo, non-blocking SendGrokBotUserMessage dispatch, and GetGrokBotSendStatus", async () => {
    // Verify EnsureGrokBotDefaultMainAgent pins ONLY the initial default Main Bot, while SetGrokBotMainAgent does NOT auto-pin subsequent bots
    const ensureMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      token,
    );
    assert.equal(ensureMainRes.status, 200);
    const defaultMainId = String(ensureMainRes.data.agentId ?? "");
    assert.ok(defaultMainId.length > 0);
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 Idempotency Bot" },
      token,
    );
    assert.equal(createRes.status, 200);
    const agentId = String(createRes.data.agent.agentId);
    assert.ok(agentId.length > 0);

    const preSetRt = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      token,
    );
    assert.deepEqual(preSetRt.data.settings?.pinnedAgents?.agentIds ?? [], [defaultMainId]);

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(
      setMainRes.data.settings?.pinnedAgents?.agentIds ?? [],
      [],
      "SetGrokBotMainAgent switching away from auto-seeded placeholder Main Bot must not leave stale auto-pin or auto-pin the new bot",
    );

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0", sessionId: "default" }],
      includeUnlistedAgents: true,
    });

    try {
      const messageId = `msg_idem_${crypto.randomUUID().slice(0, 8)}`;

      // Status before sending must be NOT_FOUND (1 / GROK_BOT_SEND_STATUS_NOT_FOUND)
      const preStatus = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/GetGrokBotSendStatus",
        { agentId, messageId },
        token,
      );
      assert.equal(preStatus.status, 200);
      assert.ok(
        preStatus.data.status === "GROK_BOT_SEND_STATUS_NOT_FOUND" || preStatus.data.status === 1,
        `Expected NOT_FOUND before send, got ${JSON.stringify(preStatus.data)}`,
      );

      // Gate the LLM stream so we prove Unary SendGrokBotUserMessage returns immediately without waiting for the LLM
      let releaseModelGate!: () => void;
      const modelGate = new Promise<void>((resolve) => {
        releaseModelGate = resolve;
      });
      let modelStreamEntered = false;

      const stepsBefore = scriptedDeliveryStepsExecuted;
      scriptQueue.push(() => ({
        kind: "send-message-stream",
        content: "Idempotent turn completed cleanly.",
        endTurn: true,
        chunkSize: 10,
        chunkDelayMs: 5,
        beforeStream: async () => {
          modelStreamEntered = true;
          await modelGate;
        },
      }));

      const t0 = Date.now();
      const firstSend = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId,
          text: "Verify clientNonce idempotency & non-blocking unary acceptance",
          sessionId: "default",
        },
        token,
      );
      const elapsedMs = Date.now() - t0;

      assert.equal(firstSend.status, 200);
      assert.equal(firstSend.data.dispatched, true);
      assert.ok(
        firstSend.data.mode === "GROK_BOT_TEMPORAL_HARNESS_MODE_LIVE" || firstSend.data.mode === 3,
      );
      assert.ok(
        firstSend.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" ||
          firstSend.data.delivery === 2,
      );
      assert.ok(elapsedMs < 1500, `Unary SendGrokBotUserMessage must not block on slow LLM (took ${elapsedMs}ms)`);

      // User echo with `clientNonce === messageId` and integer `timestampMs` must already arrive on Watch while LLM is still gated
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              f.raw?.agentId === agentId &&
              f.entries?.some((e) => e.entryKind === "message" && e.bodyJson?.clientNonce === messageId),
          ),
        4_000,
        20,
        "user echo with clientNonce on WatchGrokBotTranscripts",
      );

      const userEchoFrame = watch.frames.find(
        (f) =>
          f.caseName === "rows" &&
          f.raw?.agentId === agentId &&
          f.entries?.some((e) => e.entryKind === "message" && e.bodyJson?.clientNonce === messageId),
      )!;
      assert.equal(userEchoFrame.raw.sessionId, "default", "Must echo subscriber cursor session_id alias");
      const userEchoEntry = userEchoFrame.entries!.find((e) => e.bodyJson?.clientNonce === messageId)!;
      assert.equal(userEchoEntry.bodyJson?.role, "user");
      assert.equal(userEchoEntry.bodyJson?.clientNonce, messageId);
      assert.equal(typeof userEchoEntry.bodyJson?.timestampMs, "number");
      assert.ok(Number.isInteger(userEchoEntry.bodyJson?.timestampMs));

      // Verify GetGrokBotSendStatus returns ACCEPTED + acceptedAtMs + echoEntryId
      const postStatus = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/GetGrokBotSendStatus",
        { agentId, messageId, sessionId: "default" },
        token,
      );
      assert.equal(postStatus.status, 200);
      assert.ok(
        postStatus.data.status === "GROK_BOT_SEND_STATUS_ACCEPTED" || postStatus.data.status === 2,
      );
      assert.equal(postStatus.data.echoEntryId, userEchoEntry.entryId);
      assert.ok(BigInt(postStatus.data.acceptedAtMs) > 0n);

      // Duplicate retry with identical (agentId, messageId) must return DELIVERY_DUPLICATE without adding rows or turns
      const dupSend = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId,
          text: "Verify clientNonce idempotency & non-blocking unary acceptance",
          sessionId: "default",
        },
        token,
      );
      assert.equal(dupSend.status, 200);
      assert.equal(dupSend.data.dispatched, true);
      assert.ok(
        dupSend.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE" || dupSend.data.delivery === 3,
      );

      await waitFor(() => modelStreamEntered, 4_000, 20, "model stream entered before gate release");
      releaseModelGate();

      // Wait for turn settlement (`isRunning === false`)
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some((ls: any) => ls.agentId === agentId && ls.isRunning === false),
          ),
        8_000,
        25,
        "turn settlement agent_state(isRunning=false)",
      );

      // Confirm only 1 executor invocation occurred and only 1 user message exists in ledger
      assert.equal(
        scriptedDeliveryStepsExecuted - stepsBefore,
        1,
        "Duplicate messageId must not trigger a second turn",
      );
      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 20 },
        token,
      );
      assert.equal(listRes.status, 200);
      const userRows = (listRes.data.entries ?? []).filter((e: any) => {
        const parsed = decodeBase64JsonBody(e.body);
        return parsed.kind === "message" && parsed.role === "user";
      });
      assert.equal(userRows.length, 1, "Duplicate messageId must not persist duplicate user entries");
    } finally {
      await watch.close();
    }
  });

  it("2. bridges agent_state(isRunning=true), multi-frame monotonic updated_seq token streaming, streaming=false finalization, agent_state(isRunning=false, lastTurnSettlement), and uncaught turnFailed (Tag 9)", async () => {
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 Streaming & Error Bot" },
      token,
    );
    const agentId = String(createRes.data.agent.agentId);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      const fullReplyText = "Real-time token-by-token streaming over WatchGrokBotTranscripts with monotonic updated_seq!";
      scriptQueue.push(() => ({
        kind: "send-message-stream",
        content: fullReplyText,
        endTurn: true,
        chunkSize: 7,
        chunkDelayMs: 10,
      }));

      const nonce1 = `msg_stream_${crypto.randomUUID().slice(0, 8)}`;
      const sendRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: nonce1, text: "Stream a multi-chunk response" },
        token,
      );
      assert.equal(sendRes.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === agentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === nonce1,
              ),
          ),
        10_000,
        25,
        "streaming turn settled with lastTurnSettlement",
      );

      const runningStates = watch.frames
        .filter((f) => f.caseName === "agentState" && !f.raw?.snapshot)
        .flatMap((f) => (f.raw?.live ?? []).filter((ls: any) => ls.agentId === agentId));

      const firstRunningIdx = watch.frames.findIndex(
        (f) =>
          f.caseName === "agentState" &&
          !f.raw?.snapshot &&
          (f.raw?.live ?? []).some((ls: any) => ls.agentId === agentId && ls.isRunning === true),
      );
      const settledFrameIdx = watch.frames.findIndex(
        (f) =>
          f.caseName === "agentState" &&
          !f.raw?.snapshot &&
          (f.raw?.live ?? []).some(
            (ls: any) => ls.agentId === agentId && ls.isRunning === false && ls.lastTurnSettlement != null,
          ),
      );
      assert.ok(firstRunningIdx >= 0, "Must emit agent_state(isRunning=true)");
      assert.ok(settledFrameIdx > firstRunningIdx, "isRunning=false must arrive after isRunning=true");

      const firstRunningState = runningStates.find((ls: any) => ls.isRunning === true)!;
      const finalSettledState = runningStates.find(
        (ls: any) => ls.isRunning === false && ls.lastTurnSettlement?.clientNonce === nonce1,
      )!;
      assert.equal(BigInt(firstRunningState.staleAfterMs), 120_000n, "Relative staleAfterMs must be 120_000ms");
      assert.ok(
        BigInt(finalSettledState.updatedAtMs) > BigInt(firstRunningState.updatedAtMs),
        "updatedAtMs on agent_state must be strictly monotonic",
      );
      assert.ok(finalSettledState.lastTurnSettlement.turnId.length > 0);
      assert.equal(finalSettledState.lastTurnSettlement.clientNonce, nonce1);
      assert.ok(BigInt(finalSettledState.lastTurnSettlement.settledAtMs) > 0n);

      // Inspect all `send-message` rows frames emitted for `agentId`
      const sendMsgDeliveries = watch.frames
        .map((f, idx) => ({ f, idx }))
        .filter(({ f }) => f.caseName === "rows" && f.raw?.agentId === agentId)
        .flatMap(({ f, idx }) =>
          (f.entries ?? [])
            .filter((e) => e.entryKind === "send-message")
            .map((e) => ({ frameIdx: idx, entry: e })),
        );

      assert.ok(
        sendMsgDeliveries.length >= 4,
        `Expected multiple progressive streaming rows + final row, got ${sendMsgDeliveries.length}`,
      );

      const targetSeq = sendMsgDeliveries[0]!.entry.seq;
      const targetEntryId = sendMsgDeliveries[0]!.entry.entryId;
      assert.ok(targetSeq >= 2n, "Reply seq must follow user echo seq");
      assert.ok(targetEntryId.length > 0);

      let prevUpdatedSeq = 0n;
      let prevTextLen = 0;
      for (let i = 0; i < sendMsgDeliveries.length; i++) {
        const { frameIdx, entry } = sendMsgDeliveries[i]!;
        assert.equal(entry.seq, targetSeq, "In-place streaming updates must keep seq constant");
        assert.equal(entry.entryId, targetEntryId, "In-place streaming updates must keep entryId constant");
        assert.ok(
          entry.updatedSeq > prevUpdatedSeq,
          `updated_seq must strictly increase (${entry.updatedSeq} <= ${prevUpdatedSeq})`,
        );
        prevUpdatedSeq = entry.updatedSeq;
        assert.ok(frameIdx < settledFrameIdx, "All rows frames must flush before isRunning=false settlement");

        const msgContent = String((entry.bodyJson?.message as any)?.content ?? "");
        assert.ok(msgContent.length >= prevTextLen, "Streamed text content must grow monotonically");
        prevTextLen = msgContent.length;

        if (i < sendMsgDeliveries.length - 1) {
          assert.equal(entry.bodyJson?.streaming, true, "Intermediate chunks must carry streaming: true");
        } else {
          assert.equal(entry.bodyJson?.streaming, false, "Final durable entry must carry streaming: false");
          assert.equal(msgContent, fullReplyText, "Final entry must carry complete reply text");
        }
      }

      // Now verify uncaught model error triggers WatchFrame.turnFailed (Tag 9) + guaranteed isRunning=false settlement
      const errorNonce = `msg_err_${crypto.randomUUID().slice(0, 8)}`;
      scriptQueue.push(() => ({
        kind: "error",
        errorMessage: "Simulated upstream provider 502 Bad Gateway",
      }));

      const errSend = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: errorNonce, text: "Trigger uncaught provider error" },
        token,
      );
      assert.equal(errSend.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) => f.caseName === "turnFailed" && f.raw?.agentId === agentId,
          ) &&
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) =>
                  ls.agentId === agentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === errorNonce,
              ),
          ),
        10_000,
        25,
        "turnFailed frame + guaranteed error settlement",
      );

      const turnFailedFrame = watch.frames.find(
        (f) => f.caseName === "turnFailed" && f.raw?.agentId === agentId,
      )!;
      assert.match(String(turnFailedFrame.raw.summary), /502 Bad Gateway/);
      assert.ok((turnFailedFrame.raw.clientNonces ?? []).includes(errorNonce));

      const errorSettledState = watch.frames
        .filter((f) => f.caseName === "agentState")
        .flatMap((f) => f.raw?.live ?? [])
        .find((ls: any) => ls.agentId === agentId && ls.lastTurnSettlement?.clientNonce === errorNonce)!;
      assert.equal(errorSettledState.isRunning, false);
      assert.equal(errorSettledState.lastTurnSettlement.outcome, "error");
    } finally {
      await watch.close();
    }
  });

  it("3. routes mid-turn SendGrokBotUserMessage to runner.steer (turnSteer) and delivers the steered prompt into Step 2 of the same turn", async () => {
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 Mid-Turn Steer Bot" },
      token,
    );
    const agentId = String(createRes.data.agent.agentId);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      let markStep1Running!: () => void;
      const step1Running = new Promise<void>((resolve) => {
        markStep1Running = resolve;
      });
      let releaseStep1!: () => void;
      const step1Gate = new Promise<void>((resolve) => {
        releaseStep1 = resolve;
      });

      let step2Invocation: CapturedInvocationRecord | undefined;

      // Step 1: waits on `step1Gate` while active, then emits an interim `SendToUser` with `endTurn: false`
      // so `SandAgentRunner` advances to Step 2 and consumes `SandSteerInbox`!
      scriptQueue.push(() => ({
        kind: "send-message-stream",
        content: "Step 1: analyzing baseline architecture...",
        endTurn: false,
        chunkSize: 12,
        chunkDelayMs: 4,
        beforeStream: async () => {
          markStep1Running();
          await step1Gate;
        },
      }));

      // Step 2: receives the steered prompt in the SAME turn and replies with `endTurn: true`
      scriptQueue.push((inv) => {
        step2Invocation = inv;
        const hasSteer = inv.flattenedText.includes("STEER_SIGNAL_OMEGA_42");
        return {
          kind: "send-message-stream",
          content: hasSteer
            ? "Step 2: received STEER_SIGNAL_OMEGA_42 mid-turn and switched plans!"
            : "Step 2: MISSING steer!",
          endTurn: true,
          chunkSize: 14,
          chunkDelayMs: 4,
        };
      });

      const nonce1 = `msg_steer_1_${crypto.randomUUID().slice(0, 6)}`;
      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: nonce1, text: "Start baseline analysis" },
        token,
      );
      assert.equal(send1.status, 200);

      // Wait until Step 1 is actively executing inside SandAgentRunner (bounded 5s timeout)
      await Promise.race([
        step1Running,
        sleep(5_000).then(() => {
          throw new Error("Timed out waiting for Step 1 to begin executing");
        }),
      ]);

      // Send 2nd user message MID-TURN -> must route to `runner.steer(...)`!
      const nonce2 = `msg_steer_2_${crypto.randomUUID().slice(0, 6)}`;
      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: nonce2,
          text: "Mid-turn override: apply STEER_SIGNAL_OMEGA_42 right now",
        },
        token,
      );
      assert.equal(send2.status, 200);
      assert.equal(send2.data.dispatched, true);
      assert.ok(
        send2.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED_TEMPORAL" || send2.data.delivery === 2,
      );

      // Confirm 2nd user echo (`clientNonce: nonce2`) was echoed onto Watch while Step 1 is still gated
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              f.raw?.agentId === agentId &&
              f.entries?.some((e) => e.bodyJson?.clientNonce === nonce2),
          ),
        4_000,
        20,
        "steered user message echo on WatchGrokBotTranscripts",
      );

      // Release Step 1 so SandAgentRunner finishes Step 1 and consumes SandSteerInbox in Step 2
      releaseStep1();

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some((ls: any) => ls.agentId === agentId && ls.isRunning === false),
          ),
        10_000,
        25,
        "steered turn completion",
      );

      assert.ok(step2Invocation, "Step 2 must execute within the active turn");
      assert.ok(
        step2Invocation!.flattenedText.includes("STEER_SIGNAL_OMEGA_42"),
        `Step 2 prompt messages must include steered user message, got:\n${step2Invocation!.flattenedText}`,
      );

      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 20 },
        token,
      );
      const bodies = (listRes.data.entries ?? [])
        .map((e: any) => decodeBase64JsonBody(e.body))
        .reverse();
      const sendReplies = bodies
        .filter((b: any) => b.kind === "send-message")
        .map((b: any) => String(b.message?.content ?? ""));
      assert.equal(sendReplies.length, 2, "Both Step 1 and Step 2 SendMessage replies must be persisted");
      assert.match(sendReplies[0]!, /Step 1: analyzing baseline/);
      assert.match(sendReplies[1]!, /received STEER_SIGNAL_OMEGA_42 mid-turn/);

      // Ensure only ONE `isRunning: false` settlement occurred for the entire steered turn
      const settlements = watch.frames
        .filter((f) => f.caseName === "agentState" && !f.raw?.snapshot)
        .flatMap((f) => (f.raw?.live ?? []).filter((ls: any) => ls.agentId === agentId && ls.isRunning === false));
      assert.equal(settlements.length, 1, "Mid-turn steer must complete within the single active turn");
    } finally {
      await watch.close();
    }
  });

  it("4. aborts a slow streaming turn immediately on InterruptGrokBotAgentRun and closes partial streaming entries", async () => {
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 Interrupt Bot" },
      token,
    );
    const agentId = String(createRes.data.agent.agentId);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      let chunkEmitted = false;
      scriptQueue.push(() => ({
        kind: "hang-until-abort",
        afterFirstChunk: async () => {
          chunkEmitted = true;
        },
      }));

      const nonce = `msg_int_${crypto.randomUUID().slice(0, 8)}`;
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: nonce, text: "Run a 30-second job that I will interrupt" },
        token,
      );

      await waitFor(
        () =>
          chunkEmitted &&
          watch.frames.some(
            (f) =>
              f.caseName === "rows" &&
              f.raw?.agentId === agentId &&
              f.entries?.some((e) => e.entryKind === "send-message" && e.bodyJson?.streaming === true),
          ),
        5_000,
        20,
        "partial streaming bubble before interrupt",
      );

      const tInt = Date.now();
      const intRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/InterruptGrokBotAgentRun",
        { agentId, reason: "user_stop_button" },
        token,
      );
      const interruptLatencyMs = Date.now() - tInt;

      assert.equal(intRes.status, 200);
      assert.equal(intRes.data.hadActiveRun, true);
      assert.ok(interruptLatencyMs < 1500, `InterruptGrokBotAgentRun must abort promptly (${interruptLatencyMs}ms)`);

      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some((ls: any) => ls.agentId === agentId && ls.isRunning === false),
          ),
        4_000,
        20,
        "isRunning=false settlement after InterruptGrokBotAgentRun",
      );

      const settled = watch.frames
        .filter((f) => f.caseName === "agentState" && !f.raw?.snapshot)
        .flatMap((f) => f.raw?.live ?? [])
        .find((ls: any) => ls.agentId === agentId && ls.isRunning === false)!;
      assert.equal(settled.lastTurnSettlement?.outcome, "cancelled");

      // Partial streaming bubble must be closed (`streaming: false`) in ledger
      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 10 },
        token,
      );
      for (const e of listRes.data.entries ?? []) {
        const parsed = decodeBase64JsonBody(e.body);
        assert.notEqual(parsed.streaming, true, "No entry may remain streaming: true after interrupt");
        assert.notEqual(parsed.isStreaming, true, "No entry may remain isStreaming: true after interrupt");
      }
    } finally {
      await watch.close();
    }
  });

  it("5. executes three-tier RollBackGrokBotConversation (rewinding SandAgentDb, blobs.db checkpoint & ledger deletes) and StartFreshGrokBotConversation (generation + 1)", async () => {
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 History RollBack & Fresh Bot" },
      token,
    );
    const agentId = String(createRes.data.agent.agentId);

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      // Turn 1: establish persistent fact KEEP_ALPHA_777
      scriptQueue.push(() => ({
        kind: "send-message-stream",
        content: "Confirmed: memorized KEEP_ALPHA_777.",
        endTurn: true,
        chunkSize: 16,
        chunkDelayMs: 3,
      }));
      const t1Nonce = `msg_hist_1_${crypto.randomUUID().slice(0, 6)}`;
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: t1Nonce, text: "Please remember secret token KEEP_ALPHA_777." },
        token,
      );
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) => ls.agentId === agentId && ls.isRunning === false && ls.lastTurnSettlement?.clientNonce === t1Nonce,
              ),
          ),
        8_000,
        25,
        "Turn 1 settled",
      );

      // Turn 2: establish rolled-back fact DROP_BETA_999
      scriptQueue.push(() => ({
        kind: "send-message-stream",
        content: "Confirmed: memorized DROP_BETA_999.",
        endTurn: true,
        chunkSize: 16,
        chunkDelayMs: 3,
      }));
      const t2Nonce = `msg_hist_2_${crypto.randomUUID().slice(0, 6)}`;
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: t2Nonce, text: "Also remember temporary token DROP_BETA_999." },
        token,
      );
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) => ls.agentId === agentId && ls.isRunning === false && ls.lastTurnSettlement?.clientNonce === t2Nonce,
              ),
          ),
        8_000,
        25,
        "Turn 2 settled",
      );

      // Execute `RollBackGrokBotConversation({ agentId })` (1.17.0 parameterless target contract!)
      const rbRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
        { agentId },
        token,
      );
      assert.equal(rbRes.status, 200);

      await waitFor(
        () =>
          watch.frames.some(
            (f) => f.caseName === "rows" && f.raw?.agentId === agentId && (f.deletes?.length ?? 0) >= 2,
          ),
        4_000,
        20,
        "WatchFrame.rows with deletes after RollBackGrokBotConversation",
      );

      const deleteFrames = watch.frames.filter(
        (f) => f.caseName === "rows" && f.raw?.agentId === agentId && (f.deletes?.length ?? 0) > 0,
      );
      assert.equal(deleteFrames.length, 1, "Must emit exactly one authoritative deletes frame");
      const deletes = deleteFrames[0]!.deletes!;
      assert.equal(deletes.length, 2, "Must delete Turn 2 user message + Turn 2 assistant SendMessage");
      assert.ok(deletes[1]!.updatedSeq > deletes[0]!.updatedSeq, "Delete updated_seq must strictly increase");

      // Verify ListGrokBotTranscriptEntries no longer contains DROP_BETA_999
      const afterRbList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 20 },
        token,
      );
      const afterRbTexts = (afterRbList.data.entries ?? []).map((e: any) =>
        JSON.stringify(decodeBase64JsonBody(e.body)),
      );
      assert.ok(afterRbTexts.some((t: string) => t.includes("KEEP_ALPHA_777")));
      assert.ok(!afterRbTexts.some((t: string) => t.includes("DROP_BETA_999")));

      // Immediately send Turn 3 and inspect the history passed to `getExecutor(state)` / `executor.requestMessages()`!
      let turn3Invocation: CapturedInvocationRecord | undefined;
      scriptQueue.push((inv) => {
        turn3Invocation = inv;
        return {
          kind: "send-message-stream",
          content: "Post-rollback audit complete: only KEEP_ALPHA_777 is in memory.",
          endTurn: true,
          chunkSize: 20,
          chunkDelayMs: 3,
        };
      });

      const t3Nonce = `msg_hist_3_${crypto.randomUUID().slice(0, 6)}`;
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: t3Nonce, text: "Which secret tokens do you remember now?" },
        token,
      );
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) => ls.agentId === agentId && ls.isRunning === false && ls.lastTurnSettlement?.clientNonce === t3Nonce,
              ),
          ),
        8_000,
        25,
        "Turn 3 settled after rollback",
      );

      assert.ok(turn3Invocation, "Turn 3 executor must run");
      const turn3InitialText = flattenPromptMessagesToText(turn3Invocation!.initialStateSnapshot);
      const turn3FullText = turn3Invocation!.flattenedText;
      const combinedTurn3History = `${turn3InitialText}\n${turn3FullText}`;

      assert.ok(
        combinedTurn3History.includes("KEEP_ALPHA_777"),
        `Turn 1 history (KEEP_ALPHA_777) must be preserved after rolling back Turn 2:\n${combinedTurn3History}`,
      );
      assert.ok(
        !combinedTurn3History.includes("DROP_BETA_999"),
        `Rolled-back Turn 2 (DROP_BETA_999) MUST NOT appear in model history:\n${combinedTurn3History}`,
      );

      // Now execute `StartFreshGrokBotConversation({ agentId })` -> three-tier full wipe + `cleared(newGeneration = 2)`
      const freshRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/StartFreshGrokBotConversation",
        { agentId },
        token,
      );
      assert.equal(freshRes.status, 200);

      await waitFor(
        () => watch.frames.some((f) => f.caseName === "cleared" && f.raw?.agentId === agentId),
        4_000,
        20,
        "WatchFrame.cleared after StartFreshGrokBotConversation",
      );

      const clearedFrames = watch.frames.filter(
        (f) => f.caseName === "cleared" && f.raw?.agentId === agentId,
      );
      assert.equal(clearedFrames.length, 1, "Must emit exactly one cleared frame");
      assert.equal(Number(clearedFrames[0]!.raw.newGeneration), 2, "Generation must increment by +1 to 2");

      const afterFreshList = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 20 },
        token,
      );
      assert.equal(afterFreshList.data.generation, 2);
      assert.equal(afterFreshList.data.updatedSeqLocked, true);
      assert.equal((afterFreshList.data.entries ?? []).length, 0);

      // Send a fresh turn in generation 2 and prove KEEP_ALPHA_777 is completely gone from model history!
      let postFreshInvocation: CapturedInvocationRecord | undefined;
      scriptQueue.push((inv) => {
        postFreshInvocation = inv;
        return {
          kind: "send-message-stream",
          content: "Brand-new generation 2 conversation started clean.",
          endTurn: true,
          chunkSize: 20,
          chunkDelayMs: 3,
        };
      });

      const t4Nonce = `msg_fresh_1_${crypto.randomUUID().slice(0, 6)}`;
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        { agentId, messageId: t4Nonce, text: "Hello in generation 2!" },
        token,
      );
      await waitFor(
        () =>
          watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              (f.raw?.live ?? []).some(
                (ls: any) => ls.agentId === agentId && ls.isRunning === false && ls.lastTurnSettlement?.clientNonce === t4Nonce,
              ),
          ),
        8_000,
        25,
        "Generation 2 turn settled",
      );

      assert.ok(postFreshInvocation);
      const postFreshCombined = `${flattenPromptMessagesToText(postFreshInvocation!.initialStateSnapshot)}\n${postFreshInvocation!.flattenedText}`;
      assert.ok(
        !postFreshCombined.includes("KEEP_ALPHA_777"),
        `StartFresh must wipe SandAgentDb, RunnerRegistry, and conversation-blobs.db so KEEP_ALPHA_777 is absent:\n${postFreshCombined}`,
      );
    } finally {
      await watch.close();
    }
  });

  it("6. heals stranded streaming=true, isStreaming=true, and pending tool-call entries on startup crash recovery", async () => {
    const crashDataDir = path.join(tmpRoot, "crash-recovery-data");
    const crashScratchDir = path.join(crashDataDir, "cursor-scratch");
    const crashAgentId = "agent_crash_stranded_01";
    const crashAgentDir = path.join(crashScratchDir, "agents", crashAgentId);
    fs.mkdirSync(crashAgentDir, { recursive: true });

    // 1. Seed a SandAgentDb (`store.db`) with stranded `streaming: true` and `isStreaming: true` rows
    const agentDb = new SandAgentDb(path.join(crashAgentDir, "store.db")) as any;
    agentDb.set("agentId", crashAgentId);
    agentDb.appendTranscriptEntry({
      id: "t0u",
      kind: "message",
      role: "user",
      content: "Before power loss",
      isStreaming: false,
      timestampMs: 1767200000000,
    } as any);
    agentDb.appendTranscriptEntry({
      id: "t0s0",
      kind: "send-message",
      streaming: true,
      timestampMs: 1767200001000,
      message: { type: "text", content: "Half-written reply before SIGKILL..." },
    } as any);
    agentDb.close();

    // 2. Seed `ServerTranscriptLedgerDb` (`transcript-ledger.db`) with stranded `streaming: true`,
    //    `isStreaming: true`, and `tool-call(status="pending")` rows
    const preLedger = new ServerTranscriptLedgerDb({ dataDir: crashDataDir });
    const rUser = preLedger.appendOrUpdateEntry({
      agentId: crashAgentId,
      sessionId: "",
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        content: "Before power loss",
        isStreaming: false,
        timestampMs: 1767200000000,
      },
    });
    const rSend = preLedger.appendOrUpdateEntry({
      agentId: crashAgentId,
      sessionId: "",
      entryId: "t0s0",
      entryKind: "send-message",
      body: {
        id: "t0s0",
        kind: "send-message",
        streaming: true,
        timestampMs: 1767200001000,
        message: { type: "text", content: "Half-written reply before SIGKILL..." },
      },
    });
    const rAsst = preLedger.appendOrUpdateEntry({
      agentId: crashAgentId,
      sessionId: "",
      entryId: "t0a0",
      entryKind: "message",
      body: {
        id: "t0a0",
        kind: "message",
        role: "assistant",
        content: "Partial assistant delta...",
        isStreaming: true,
        timestampMs: 1767200001500,
      },
    });
    const rTool = preLedger.appendOrUpdateEntry({
      agentId: crashAgentId,
      sessionId: "",
      entryId: "tc_stranded_1",
      entryKind: "tool-call",
      body: {
        id: "tc_stranded_1",
        kind: "tool-call",
        name: "Shell",
        status: "pending",
        timestampMs: 1767200001800,
      },
    });
    preLedger.close();

    // 3. Boot OpenGrokBotService over `crashDataDir` -> constructor crash scan must heal all stranded entries!
    const crashCfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: crashDataDir,
      ADMIN_LOGIN_PASSWORD: "crash-test-password",
    });

    const recoveredSvc = await bootOpenGrokBotService(crashCfg);
    try {
      const crashToken = await loginModeAPkce(recoveredSvc.listenUrl, "crash-test-password");
      const listRes = await callConnectJson(
        recoveredSvc.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: crashAgentId, limit: 20 },
        crashToken,
      );
      assert.equal(listRes.status, 200);
      const byId = new Map<string, { entry: any; body: Record<string, unknown> }>();
      for (const e of listRes.data.entries ?? []) {
        byId.set(String(e.entryId), { entry: e, body: decodeBase64JsonBody(e.body) });
      }

      const healedSend = byId.get("t0s0")!;
      assert.ok(healedSend);
      assert.equal(healedSend.body.streaming, false, "Stranded send-message streaming: true must heal to false");
      assert.ok(
        BigInt(healedSend.entry.updatedSeq) > rSend.updatedSeq,
        "Healed send-message must advance updated_seq",
      );

      const healedAsst = byId.get("t0a0")!;
      assert.ok(healedAsst);
      assert.equal(healedAsst.body.isStreaming, false, "Stranded assistant isStreaming: true must heal to false");
      assert.ok(
        BigInt(healedAsst.entry.updatedSeq) > rAsst.updatedSeq,
        "Healed assistant message must advance updated_seq",
      );

      const healedTool = byId.get("tc_stranded_1")!;
      assert.ok(healedTool);
      assert.equal(healedTool.body.status, "failed", "Stranded pending tool-call must heal to terminal status");
      assert.ok(
        BigInt(healedTool.entry.updatedSeq) > rTool.updatedSeq,
        "Healed tool-call must advance updated_seq",
      );

      const untouchedUser = byId.get("t0u")!;
      assert.ok(untouchedUser);
      assert.equal(untouchedUser.body.content, "Before power loss");
      assert.equal(untouchedUser.body.isStreaming, false);
      assert.ok(BigInt(untouchedUser.entry.updatedSeq) >= rUser.updatedSeq);
    } finally {
      await recoveredSvc.shutdown();
    }
  });

  it("7. launches unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb, renders real multi-turn streaming & rollback conversation, and captures UI screenshot", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected real Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`);
    assert.ok(service, "Primary OpenGrokBotService must be running");

    // 1. Create a showcase Bot and run live multi-turn streaming + RollBackGrokBotConversation + post-rollback turn
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M2 Lifecycle & Streaming" },
      token,
    );
    assert.equal(createRes.status, 200);
    const uiAgentId = String(createRes.data.agent.agentId);

    // Turn 1: live streamed reply + duplicate clientNonce check
    scriptQueue.push(() => ({
      kind: "send-message-stream",
      content:
        "M2-T2 Turn Lifecycle verified: clientNonce idempotency active (DELIVERY_DUPLICATE on retry), token-by-token streaming delivered with monotonic updated_seq, and streaming=false settled cleanly.",
      endTurn: true,
      chunkSize: 18,
      chunkDelayMs: 4,
    }));
    const uiNonce1 = `msg_ui_t1_${crypto.randomUUID().slice(0, 8)}`;
    const uiSend1 = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: uiNonce1,
        text: "Verify M2-T2 clientNonce idempotency and real-time token streaming over WatchGrokBotTranscripts.",
      },
      token,
    );
    assert.equal(uiSend1.status, 200);
    const uiSend1Dup = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: uiNonce1,
        text: "Verify M2-T2 clientNonce idempotency and real-time token streaming over WatchGrokBotTranscripts.",
      },
      token,
    );
    assert.equal(uiSend1Dup.status, 200);
    assert.ok(
      uiSend1Dup.data.delivery === "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE" || uiSend1Dup.data.delivery === 3,
    );

    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 10 },
          token,
        );
        return (list.data.entries ?? []).some((e: any) => {
          const b = decodeBase64JsonBody(e.body);
          return b.kind === "send-message" && b.streaming === false;
        });
      },
      8_000,
      30,
      "UI Turn 1 settled",
    );

    // Turn 2: temporary turn that will be rewound via RollBackGrokBotConversation
    scriptQueue.push(() => ({
      kind: "send-message-stream",
      content: "Temporary draft reply ROLLED_BACK_DRAFT_999 — should disappear after rollback.",
      endTurn: true,
      chunkSize: 24,
      chunkDelayMs: 3,
    }));
    const uiNonce2 = `msg_ui_t2_${crypto.randomUUID().slice(0, 8)}`;
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: uiNonce2,
        text: "Temporary draft turn ROLLED_BACK_DRAFT_999 (to be rolled back).",
      },
      token,
    );
    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 10 },
          token,
        );
        return (list.data.entries ?? []).some((e: any) =>
          JSON.stringify(decodeBase64JsonBody(e.body)).includes("ROLLED_BACK_DRAFT_999") &&
          decodeBase64JsonBody(e.body).streaming === false,
        );
      },
      8_000,
      30,
      "UI Turn 2 settled before rollback",
    );

    const uiRb = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
      { agentId: uiAgentId },
      token,
    );
    assert.equal(uiRb.status, 200);

    // Turn 3: clean continuation after 3-tier rollback
    scriptQueue.push((inv) => {
      assert.ok(!inv.flattenedText.includes("ROLLED_BACK_DRAFT_999"));
      return {
        kind: "send-message-stream",
        content:
          "3-tier RollBackGrokBotConversation confirmed: draft Turn 2 was cleanly rewound from SandAgentDb, AgentStore checkpoint blobs, and ServerTranscriptLedgerDb. Ready in Grok Bot 1.17.0!",
        endTurn: true,
        chunkSize: 20,
        chunkDelayMs: 4,
      };
    });
    const uiNonce3 = `msg_ui_t3_${crypto.randomUUID().slice(0, 8)}`;
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: uiNonce3,
        text: "Confirm 3-tier RollBackGrokBotConversation rewound store.db, conversation-blobs.db, and Watch deletes.",
      },
      token,
    );
    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 10 },
          token,
        );
        return (list.data.entries ?? []).some((e: any) => {
          const b = decodeBase64JsonBody(e.body);
          return (
            b.kind === "send-message" &&
            b.streaming === false &&
            String((b.message as any)?.content ?? "").includes("Ready in Grok Bot 1.17.0!")
          );
        });
      },
      8_000,
      30,
      "UI Turn 3 settled",
    );

    // Set as default main Bot WITHOUT setting pinnedAgents (keep pinnedAgents: [] for standard vertical conversation list!)
    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: uiAgentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

    // 2. Launch unmodified Grok Bot 1.17.0 desktop app on isolated Xvfb >= :108
    //    NOTE: Use `/tmp` explicitly (not `os.tmpdir()` when harness overrides `TMPDIR` to a deep path)
    //    so Chromium's `process_singleton_posix.cc` AF_UNIX `SingletonSocket` stays well under 108 bytes!
    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-g117-${displayNum}-`);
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

      // 3. Trigger & approve Mode-A PKCE login on raw Xvfb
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
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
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
          body: JSON.stringify({ uuid, challenge, password: "m2-t2-test-password", action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, "m2-t2-test-password");
      }

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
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

      // Re-position & focus window on raw Xvfb without windowactivate, then select the top vertical sidebar conversation ("M2 Lifecycle & Streaming")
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
          await sleep(400);
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", "110", "92", "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(1800);

      // 4. Capture real Grok Bot 1.17.0 desktop UI screenshot via ffmpeg x11grab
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

      assert.equal(fs.existsSync(SCREENSHOT_PATH), true, "Real Grok Bot 1.17.0 screenshot PNG must exist");
      const stat = fs.statSync(SCREENSHOT_PATH);
      assert.ok(
        stat.size > 20 * 1024,
        `Real Grok Bot 1.17.0 screenshot PNG must exceed 20KB (actual=${stat.size} bytes)`,
      );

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
});
