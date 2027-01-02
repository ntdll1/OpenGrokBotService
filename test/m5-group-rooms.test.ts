/// <reference types="node" />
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
import {
  buildMemberMentionHandles,
  extractOrderedRoomMentions,
  isSilentGroupPassContent,
  normalizeRoomDeliverablePost,
  orderRoundSpeakers,
} from "../src/ogbs/edge/group-rooms-controller.ts";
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
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_REL_PATH = "artifacts/screenshots/v0.5.0/m5-t1a-grokbot-117-rooms.png";
const SCREENSHOT_WORKTREE_PATH = path.join(REPO_ROOT, SCREENSHOT_REL_PATH);
const SCREENSHOT_MAIN_REPO_PATH = path.join(MAIN_REPO_ROOT, SCREENSHOT_REL_PATH);

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;
const { BasePromptExecutor, MockPromptExecutor, ProtoPromptBuilder } = portedCore as any;

const textDecoder = new TextDecoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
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

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

function mintHs256TenantToken(
  jwtSecret: string,
  claims: { userId: number; sub: string; email: string },
): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      userId: claims.userId,
      sub: claims.sub,
      auth_id: claims.sub,
      email: claims.email,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${header}.${payload}`, "utf8")
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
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
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  return { status: res.status, data: data as T };
}

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const getLogin = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(getLogin.status, 200);

  const approve = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid, challenge, password, action: "approve" }),
  });
  assert.equal(approve.status, 200);

  const poll = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(poll.status, 200);
  const payload = (await poll.json()) as { accessToken: string };
  assert.ok(payload.accessToken && payload.accessToken.length > 16);
  return payload.accessToken;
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
  readonly receivedAtMs: number;
  readonly caseName: string;
  readonly raw: any;
  readonly entries?: DecodedWatchEntry[];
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
  const reqMsg = new ReqType(requestObj as any);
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
          }
          frames.push({
            receivedAtMs: Date.now(),
            caseName,
            raw: val,
            ...(entries ? { entries } : {}),
          });
        }
      }
    } catch {
      // Expected on stream close
    }
  })();

  await waitFor(
    () =>
      frames.some((f) => f.caseName === "connected") &&
      frames.some((f) => f.caseName === "agentState" && f.raw?.snapshot === true),
    5_000,
    20,
    "WatchGrokBotTranscripts initial snapshot",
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
    }
  }
  return parts.join("\n");
}

function detectSpeakingBotName(flattenedPrompt: string, knownNames: readonly string[]): string {
  for (const name of knownNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(`${escaped}\\. Reply in character with SendToUser`, "i").test(flattenedPrompt) ||
      new RegExp(`You are ${escaped}\\b`, "i").test(flattenedPrompt) ||
      new RegExp(`Your name is ${escaped}\\b`, "i").test(flattenedPrompt)
    ) {
      return name;
    }
  }
  return "unknown";
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface RoomBotScriptStep {
  readonly kind: "send" | "draft-only-no-reply" | "hang-until-abort";
  readonly content?: string;
  readonly onEntered?: () => void;
  readonly onAborted?: () => void;
}

class RoomScriptedPromptExecutor extends (BasePromptExecutor as any) {
  private readonly resolver: (flattenedText: string, reqMsgs: any[]) => RoomBotScriptStep;
  private readonly onRequestId?: (id: string) => void;

  constructor(
    initialState: any[] | undefined,
    resolver: (flattenedText: string, reqMsgs: any[]) => RoomBotScriptStep,
    onRequestId?: (id: string) => void,
  ) {
    super(new ProtoPromptBuilder(initialState));
    this.resolver = resolver;
    this.onRequestId = onRequestId;
  }

  stream(ctx: any, invocationId: string, _tools: unknown, _options: unknown) {
    this.onRequestId?.(`resp_${invocationId}`);
    const reqMsgs = this.requestMessages();
    const flattened = flattenPromptMessagesToText(reqMsgs);
    const step = this.resolver(flattened, reqMsgs);
    const signal: AbortSignal | undefined = ctx?.signal;
    const toolCallId = `tc_${invocationId}_${crypto.randomUUID().slice(0, 8)}`;
    const toolName = "SendToUser";

    let resolveResponse!: (val: any) => void;
    let rejectResponse!: (err: unknown) => void;
    const response = new Promise<any>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    response.catch(() => {});

    const fullStream = (async function* () {
      try {
        step.onEntered?.();
        if (signal?.aborted || ctx?.canceled) {
          const err = new Error("Aborted before stream");
          err.name = "AbortError";
          throw err;
        }

        if (step.kind === "hang-until-abort") {
          try {
            await abortableDelay(30_000, signal);
          } catch (err) {
            step.onAborted?.();
            throw err;
          }
          return;
        }

        if (step.kind === "draft-only-no-reply") {
          const rawDraft = step.content ?? "Internal private scratchpad reasoning... NO_REPLY";
          yield {
            type: "text-delta",
            textDelta: rawDraft,
          };
          yield {
            type: "finish",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 8, totalTokens: 28 },
            logprobs: undefined,
            response: {
              id: `resp_${invocationId}`,
              timestamp: new Date(),
              modelId: "ogbs-m5-room-model",
            },
          };
          resolveResponse({
            id: `resp_${invocationId}`,
            timestamp: new Date(),
            modelId: "ogbs-m5-room-model",
            messages: [{ id: `msg_${invocationId}`, role: "assistant", content: rawDraft }],
          });
          return;
        }

        const sendArgs = {
          type: "text",
          content: step.content ?? "OK",
          end_turn: true,
        };
        const serialized = JSON.stringify(sendArgs);
        yield {
          type: "tool-call-streaming-start",
          toolCallId,
          toolName,
        };
        yield {
          type: "tool-call-delta",
          toolCallId,
          toolName,
          argsTextDelta: serialized,
        };
        yield {
          type: "tool-call",
          toolCallId,
          toolName,
          args: sendArgs,
        };
        yield {
          type: "finish",
          finishReason: "stop",
          usage: { promptTokens: 28, completionTokens: 18, totalTokens: 46 },
          logprobs: undefined,
          response: {
            id: `resp_${invocationId}`,
            timestamp: new Date(),
            modelId: "ogbs-m5-room-model",
          },
        };
        resolveResponse({
          id: `resp_${invocationId}`,
          timestamp: new Date(),
          modelId: "ogbs-m5-room-model",
          messages: [
            {
              id: `msg_${invocationId}`,
              role: "assistant",
              content: [{ type: "tool-call", toolCallId, toolName, args: sendArgs }],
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
      usage: Promise.resolve({ promptTokens: 28, completionTokens: 18, totalTokens: 46 }),
      extendedUsage: Promise.resolve({
        inputTokens: 28,
        outputTokens: 18,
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

const MOCK_ROOM_ACP_CLI_SCRIPT = `#!/usr/bin/env node
const sessions = new Map();

function sendJsonRpc(frame) {
  process.stdout.write(JSON.stringify(frame) + "\\n");
}

function sendSessionUpdate(sessionId, update) {
  sendJsonRpc({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

async function callMcpTool(mcpServer, name, args) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  for (const h of mcpServer.headers || []) {
    if (h && h.name && h.value) headers[h.name] = h.value;
  }
  const res = await fetch(mcpServer.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "mcp_" + Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return await res.json();
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "m5-room-acp-mock", version: "0.5.0" },
          capabilities: { loadSession: true },
        },
      });
    } else if (msg.method === "session/new" || msg.method === "session/load") {
      const sid = msg.params?.sessionId || ("acp_room_" + process.pid + "_" + (sessions.size + 1));
      const mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      const ogbs = mcpServers.find((s) => s && s.name === "ogbs") || mcpServers[0];
      sessions.set(sid, { sessionId: sid, mcpServer: ogbs });
      sendJsonRpc({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    } else if (msg.method === "session/prompt") {
      void (async () => {
        const sid = String(msg.params?.sessionId || "");
        const sess = sessions.get(sid);
        const text = (msg.params?.prompt || []).map((b) => b?.text || "").join("\\n");
        // Always emit internal reasoning chunk that MUST stay silent in Room transcript!
        sendSessionUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ACP_PRIVATE_REASONING_DRAFT NO_REPLY" },
        });
        if (text.includes("ACP_SPEAK_IN_ROOM") && sess?.mcpServer) {
          await callMcpTool(sess.mcpServer, "SendMessage", {
            content: "Path B ACP member bot delivered verified room update via SendMessage!",
            endTurn: true,
          });
        }
        sendJsonRpc({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      })();
    } else if (msg.method === "session/cancel") {
      sendJsonRpc({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`;

async function listDecodedRoomEntries(
  baseUrl: string,
  roomId: string,
  token: string,
): Promise<Array<{ entryId: string; entryKind: string; seq: string; updatedSeq: string; body: any }>> {
  const res = await callConnectJson(
    baseUrl,
    "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
    { agentId: roomId, limit: 100 },
    token,
  );
  assert.equal(res.status, 200);
  const rawEntries: any[] = Array.isArray(res.data.entries) ? res.data.entries : [];
  return rawEntries
    .map((e) => ({
      entryId: String(e.entryId ?? ""),
      entryKind: String(e.entryKind ?? ""),
      seq: String(e.seq ?? "0"),
      updatedSeq: String(e.updatedSeq ?? "0"),
      body: decodeBase64JsonBody(e.body),
    }))
    .sort((a, b) => Number(BigInt(a.seq) - BigInt(b.seq)));
}

describe("M5-T1A: Multi-Bot @mention Group Rooms Orchestration, Preemption, Silence Discipline & Real Grok Bot 1.17.0 UI", () => {
  const ADMIN_PASSWORD = "m5-t1a-rooms-password";
  const JWT_SECRET = "m5-t1a-jwt-secret-key-0123456789abcdef";

  let tmpRoot = "";
  let mockAcpScriptPath = "";
  let service: RunningOpenGrokBotService;
  let baseUrl = "";
  let ownerToken = "";
  let tenantBToken = "";

  let responderHandler: (botName: string, promptText: string) => RoomBotScriptStep = () => ({
    kind: "draft-only-no-reply",
  });
  const invocationLog: Array<{ botName: string; promptSnippet: string }> = [];

  const KNOWN_BOT_NAMES = [
    "ArchitectBot",
    "CoderBot",
    "ReviewerBot",
    "Grok 1v1 Assistant",
    "AcpSpecialistBot",
  ];

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-t1a-"));
    mockAcpScriptPath = path.join(tmpRoot, "mock-room-acp.mjs");
    fs.writeFileSync(mockAcpScriptPath, MOCK_ROOM_ACP_CLI_SCRIPT, {
      encoding: "utf8",
      mode: 0o755,
    });

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      ACP_COMMAND: process.execPath,
      ACP_ARGS: mockAcpScriptPath,
      ACP_STEERING_ENABLED: "true",
      ACP_USE_BWRAP: "false",
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 250,
      watchOptions: {
        heartbeatIntervalMs: 400,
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
                const modelId =
                  sessionOpts?.modelOverride ?? sessionOpts?.modelId ?? "ogbs-m5-room-model";
                if (
                  sessionOpts?.isSummarizationSession === true ||
                  sessionOpts?.isSubagent === true ||
                  sessionOpts?.requestSource === "prewarm"
                ) {
                  return {
                    getModelId: () => modelId,
                    getExecutor: (state?: any[]) =>
                      new MockPromptExecutor(() => ({ response: "" }), state),
                  };
                }
                return {
                  getModelId: () => modelId,
                  getExecutor: (state?: any[]) =>
                    new RoomScriptedPromptExecutor(
                      state,
                      (flattened) => {
                        if (flattened.includes("memory") && flattened.includes("NONE")) {
                          return { kind: "draft-only-no-reply", content: "NONE" };
                        }
                        const botName = detectSpeakingBotName(flattened, KNOWN_BOT_NAMES);
                        invocationLog.push({
                          botName,
                          promptSnippet: flattened.slice(-300),
                        });
                        return responderHandler(botName, flattened);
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
    ownerToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
    tenantBToken = mintHs256TenantToken(JWT_SECRET, {
      userId: 202,
      sub: "auth0|tenant-b-202",
      email: "tenant-b@ogbs.local",
    });
  });

  after(async () => {
    try {
      await service?.shutdown();
    } catch {}
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("0. validates @mention parsing, speaker rotation, and deliverableGroupPost silence helpers", () => {
    const members = [
      { id: "agent-arch-01", name: "ArchitectBot" },
      { id: "agent-code-02", name: "CoderBot" },
      { id: "agent-rev-03", name: "ReviewerBot" },
    ];
    assert.ok(buildMemberMentionHandles(members[0]!).includes("architectbot"));
    assert.ok(buildMemberMentionHandles(members[0]!).includes("agent-arch-01"));

    const m1 = extractOrderedRoomMentions(
      "Hey @ReviewerBot and @ArchitectBot, check @agent-code-02 next!",
      members,
    );
    assert.equal(m1.isEveryone, false);
    assert.deepEqual(m1.memberIds, ["agent-rev-03", "agent-arch-01", "agent-code-02"]);

    const mAll = extractOrderedRoomMentions("Status update @everyone please", members);
    assert.equal(mAll.isEveryone, true);

    assert.equal(isSilentGroupPassContent(""), true);
    assert.equal(isSilentGroupPassContent("(pass)"), true);
    assert.equal(isSilentGroupPassContent("NO_REPLY"), true);
    assert.equal(isSilentGroupPassContent("[NO_REPLY]"), true);
    assert.equal(normalizeRoomDeliverablePost({ type: "text", content: "(pass)" }), undefined);
    assert.equal(normalizeRoomDeliverablePost({ type: "text", content: "NO_REPLY" }), undefined);
    assert.deepEqual(
      normalizeRoomDeliverablePost({ type: "text", content: "(pass) - Actually one crucial note!" }),
      { type: "text", content: "Actually one crucial note!" },
    );
    assert.deepEqual(orderRoundSpeakers(["a", "b", "c"], 1), ["b", "c", "a"]);
  });

  it("1. enforces Multi-Bot Room CRUD, composite seatedBots vs 1:1 single-avatar separation, rosterChanged frames, and 403 cross-tenant RBAC", async () => {
    const watch = await openWatchTranscriptsStream(baseUrl, ownerToken);
    try {
      // Create a 1:1 Bot and 3 Room member Bots
      const soloRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Grok 1v1 Assistant", avatarShape: "hexagon", avatarColor: "blue" },
        ownerToken,
      );
      const archRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "ArchitectBot", avatarShape: "diamond", avatarColor: "purple" },
        ownerToken,
      );
      const codeRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "CoderBot", avatarShape: "circle", avatarColor: "emerald" },
        ownerToken,
      );
      const revRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "ReviewerBot", avatarShape: "square", avatarColor: "amber" },
        ownerToken,
      );
      assert.equal(soloRes.status, 200);
      assert.equal(archRes.status, 200);
      assert.equal(codeRes.status, 200);
      assert.equal(revRes.status, 200);

      const soloId = String(soloRes.data.agent.id);
      const archId = String(archRes.data.agent.id);
      const codeId = String(codeRes.data.agent.id);
      const revId = String(revRes.data.agent.id);

      // Create Room initially with 2 members, then expand to 3 via SetGrokBotRoomMembers
      const createRoomRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        {
          name: "Backend Guild Room",
          description: "Architecture & Code Review Guild",
          memberAgentIds: [archId, codeId],
        },
        ownerToken,
      );
      assert.equal(createRoomRes.status, 200);
      const roomId = String(createRoomRes.data.agent.id);

      const setMembersRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotRoomMembers",
        {
          agentId: roomId,
          memberAgentIds: [archId, codeId, revId],
        },
        ownerToken,
      );
      assert.equal(setMembersRes.status, 200);

      const updateRoomRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotAgent",
        {
          id: roomId,
          name: "Core Platform Room",
          description: "3-Bot Architecture, Implementation & QA Room",
        },
        ownerToken,
      );
      assert.equal(updateRoomRes.status, 200);
      assert.equal(updateRoomRes.data.agent.name, "Core Platform Room");

      // Verify ListGrokBotAgents strictly separates Room composite metadata vs 1:1 single-avatar metadata
      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        ownerToken,
      );
      assert.equal(listRes.status, 200);
      const listedRoom = (listRes.data.agents as any[]).find((a) => a.id === roomId);
      const listedSolo = (listRes.data.agents as any[]).find((a) => a.id === soloId);
      assert.ok(listedRoom, "Room must appear in ListGrokBotAgents");
      assert.ok(listedSolo, "1:1 Bot must appear in ListGrokBotAgents");

      assert.ok(
        listedRoom.kind === "GROK_BOT_AGENT_KIND_ROOM" || listedRoom.kind === 2,
        `Room kind must be GROK_BOT_AGENT_KIND_ROOM (got ${listedRoom.kind})`,
      );
      assert.ok(
        listedRoom.viewerAccess === "GROK_BOT_AGENT_VIEWER_ACCESS_GROUP" ||
          listedRoom.viewerAccess === 2,
      );
      assert.deepEqual(listedRoom.memberAgentIds, [archId, codeId, revId]);
      assert.equal(listedRoom.seatedBots.length, 3);
      assert.deepEqual(
        listedRoom.seatedBots.map((b: any) => ({
          agentId: b.agentId,
          name: b.name,
          avatarShape: b.avatarShape,
          avatarColor: b.avatarColor,
        })),
        [
          { agentId: archId, name: "ArchitectBot", avatarShape: "diamond", avatarColor: "purple" },
          { agentId: codeId, name: "CoderBot", avatarShape: "circle", avatarColor: "emerald" },
          { agentId: revId, name: "ReviewerBot", avatarShape: "square", avatarColor: "amber" },
        ],
      );
      assert.equal(listedRoom.people.length, 1);
      assert.equal(listedRoom.people[0].isViewer, true);

      // 1:1 single-avatar invariant check
      assert.ok(
        listedSolo.kind === "GROK_BOT_AGENT_KIND_AGENT" || listedSolo.kind === 1,
        `1:1 Bot kind must remain GROK_BOT_AGENT_KIND_AGENT (got ${listedSolo.kind})`,
      );
      assert.ok(
        listedSolo.viewerAccess === "GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT" ||
          listedSolo.viewerAccess === 1,
      );
      assert.deepEqual(listedSolo.memberAgentIds ?? [], []);
      assert.deepEqual(listedSolo.seatedBots ?? [], []);
      assert.deepEqual(listedSolo.people ?? [], []);
      assert.equal(listedSolo.avatarShape, "hexagon");
      assert.equal(listedSolo.avatarColor, "blue");

      // Verify WatchGrokBotTranscripts received live rosterChanged events for room create, members change, and rename
      await waitFor(
        () =>
          watch.frames.some(
            (f) => f.caseName === "rosterChanged" && f.raw?.agentId === roomId && f.raw?.kind === 5,
          ) &&
          watch.frames.some(
            (f) => f.caseName === "rosterChanged" && f.raw?.agentId === roomId && f.raw?.kind === 2,
          ),
        5_000,
        25,
        "WatchFrame.rosterChanged for room members & update",
      );

      // Cross-tenant RBAC checks (403 PermissionDenied) & nested room guard (400 InvalidArgument)
      const tenantBBotRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "TenantBPrivateBot" },
        tenantBToken,
      );
      assert.equal(tenantBBotRes.status, 200);
      const tenantBBotId = String(tenantBBotRes.data.agent.id);

      const hijackCreate = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        {
          name: "Cross-Tenant Hijack Room",
          memberAgentIds: [archId, tenantBBotId],
        },
        ownerToken,
      );
      assert.equal(
        hijackCreate.status,
        403,
        "Pulling another tenant's Bot into CreateGrokBotRoom must fail with 403 PermissionDenied",
      );

      const hijackSetMembers = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotRoomMembers",
        {
          agentId: roomId,
          memberAgentIds: [archId, tenantBBotId],
        },
        ownerToken,
      );
      assert.equal(
        hijackSetMembers.status,
        403,
        "Pulling another tenant's Bot via SetGrokBotRoomMembers must fail with 403 PermissionDenied",
      );

      const foreignMutateRoom = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotRoomMembers",
        {
          agentId: roomId,
          memberAgentIds: [tenantBBotId],
        },
        tenantBToken,
      );
      assert.equal(
        foreignMutateRoom.status,
        403,
        "Tenant B modifying Tenant A's Room must fail with 403 PermissionDenied",
      );

      const nestedRoomAttempt = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        {
          name: "Nested Room Attempt",
          memberAgentIds: [roomId],
        },
        ownerToken,
      );
      assert.equal(nestedRoomAttempt.status, 400, "Nested rooms must fail with 400 InvalidArgument");
    } finally {
      await watch.close();
    }
  });

  it("2. routes @BotName and @agentId priority mentions and enforces SendMessage-only deliverableGroupPost silence discipline", async () => {
    const listRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      ownerToken,
    );
    const agents = listRes.data.agents as any[];
    const arch = agents.find((a) => a.name === "ArchitectBot")!;
    const coder = agents.find((a) => a.name === "CoderBot")!;
    const reviewer = agents.find((a) => a.name === "ReviewerBot")!;
    const room = agents.find((a) => a.name === "Core Platform Room")!;

    // 2A. Targeted `@CoderBot` mention -> ONLY CoderBot wakes, 0 bubbles from ArchitectBot & ReviewerBot
    invocationLog.length = 0;
    responderHandler = (botName) => {
      if (botName === "CoderBot") {
        return {
          kind: "send",
          content: "Token-bucket rate limiter implemented with atomic burst refill.",
        };
      }
      return {
        kind: "send",
        content: `UNEXPECTED_WAKE_FROM_${botName}`,
      };
    };

    const sendCoderRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: room.id,
        messageId: `msg_t2_coder_${crypto.randomUUID()}`,
        text: "@CoderBot implement the token-bucket rate limiter.",
      },
      ownerToken,
    );
    assert.equal(sendCoderRes.status, 200);

    await waitFor(
      async () => {
        const entries = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
        return (
          entries.some(
            (e) =>
              e.entryKind === "send-message" &&
              String(e.body?.message?.content ?? "").includes("Token-bucket rate limiter implemented"),
          ) && !service.watchHub.getAgentLiveState(room.id)?.isRunning
        );
      },
      8_000,
      25,
      "@CoderBot targeted room response",
    );

    assert.deepEqual(
      invocationLog.map((i) => i.botName),
      ["CoderBot"],
      "Only @CoderBot should be woken when explicitly @mentioned",
    );
    let entriesAfter2A = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
    const botPosts2A = entriesAfter2A.filter((e) => e.entryKind === "send-message");
    assert.equal(botPosts2A.length, 1);
    assert.deepEqual(botPosts2A[0]!.body.author, { id: coder.id, name: "CoderBot" });

    // 2B. Targeted `@<reviewerAgentId>` mention -> ONLY ReviewerBot wakes
    invocationLog.length = 0;
    responderHandler = (botName) => ({
      kind: "send",
      content:
        botName === "ReviewerBot"
          ? "Security audit passed on rate-limiter sliding window."
          : `UNEXPECTED_${botName}`,
    });

    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: room.id,
        messageId: `msg_t2_revid_${crypto.randomUUID()}`,
        text: `@${reviewer.id} audit the sliding window edge cases.`,
      },
      ownerToken,
    );

    await waitFor(
      async () => {
        const entries = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
        return (
          entries.some(
            (e) =>
              e.entryKind === "send-message" &&
              String(e.body?.message?.content ?? "").includes("Security audit passed"),
          ) && !service.watchHub.getAgentLiveState(room.id)?.isRunning
        );
      },
      8_000,
      25,
      "@agentId targeted ReviewerBot response",
    );

    assert.deepEqual(invocationLog.map((i) => i.botName), ["ReviewerBot"]);
    const entriesAfter2B = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
    const botPosts2B = entriesAfter2B.filter((e) => e.entryKind === "send-message");
    assert.equal(botPosts2B.length, 2);
    assert.deepEqual(botPosts2B[1]!.body.author, { id: reviewer.id, name: "ReviewerBot" });

    // 2C. Broadcast `@everyone` silence discipline:
    //     - ArchitectBot calls SendMessage with public summary
    //     - CoderBot emits raw reasoning draft + "NO_REPLY" WITHOUT calling SendMessage -> 0 bubbles!
    //     - ReviewerBot calls SendMessage("(pass)") -> 0 bubbles!
    invocationLog.length = 0;
    responderHandler = (botName) => {
      if (botName === "ArchitectBot") {
        return {
          kind: "send",
          content: "Architecture status: all M5 room boundaries clean.",
        };
      }
      if (botName === "CoderBot") {
        return {
          kind: "draft-only-no-reply",
          content: "PRIVATE_DRAFT_THOUGHT_DO_NOT_LEAK_777 NO_REPLY",
        };
      }
      return {
        kind: "send",
        content: "(pass)",
      };
    };

    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: room.id,
        messageId: `msg_t2_all_${crypto.randomUUID()}`,
        text: "@everyone share anything essential or stay silent.",
      },
      ownerToken,
    );

    await waitFor(
      async () => {
        const entries = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
        return (
          entries.some((e) =>
            String(e.body?.message?.content ?? "").includes(
              "Architecture status: all M5 room boundaries clean.",
            ),
          ) &&
          invocationLog.length === 3 &&
          !service.watchHub.getAgentLiveState(room.id)?.isRunning
        );
      },
      8_000,
      25,
      "@everyone broadcast turn settled",
    );

    const entriesAfter2C = await listDecodedRoomEntries(baseUrl, room.id, ownerToken);
    const botPosts2C = entriesAfter2C.filter((e) => e.entryKind === "send-message");
    assert.equal(
      botPosts2C.length,
      3,
      "Silent CoderBot (NO_REPLY draft) and ReviewerBot ((pass)) must emit 0 room bubbles",
    );
    assert.deepEqual(botPosts2C[2]!.body.author, { id: arch.id, name: "ArchitectBot" });
    const dumpedJson = JSON.stringify(entriesAfter2C);
    assert.equal(dumpedJson.includes("PRIVATE_DRAFT_THOUGHT_DO_NOT_LEAK_777"), false);
    assert.equal(dumpedJson.includes("NO_REPLY"), false);
    assert.equal(dumpedJson.includes("(pass)"), false);
  });

  it("3. orchestrates multi-bot @mention collaboration relay (@ArchitectBot -> @CoderBot -> @ReviewerBot) and enforces maxBotChainHops anti-loop cap", async () => {
    const listRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      ownerToken,
    );
    const agents = listRes.data.agents as any[];
    const arch = agents.find((a) => a.name === "ArchitectBot")!;
    const coder = agents.find((a) => a.name === "CoderBot")!;
    const reviewer = agents.find((a) => a.name === "ReviewerBot")!;

    const relayRoomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "Relay & Loop-Guard Room",
        memberAgentIds: [arch.id, coder.id, reviewer.id],
      },
      ownerToken,
    );
    assert.equal(relayRoomRes.status, 200);
    const relayRoomId = String(relayRoomRes.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, ownerToken);
    try {
      // 3A. 3-Bot collaborative chain: Human -> @ArchitectBot -> @CoderBot -> @ReviewerBot
      service.serviceAdapter.groupRooms.setMaxBotChainHops(3);
      invocationLog.length = 0;
      responderHandler = (botName) => {
        if (botName === "ArchitectBot") {
          return {
            kind: "send",
            content: "Step 1 [Architect]: Schema finalized. @CoderBot please implement the handler.",
          };
        }
        if (botName === "CoderBot") {
          return {
            kind: "send",
            content: "Step 2 [Coder]: Handler implemented & typed. @ReviewerBot please run verification.",
          };
        }
        return {
          kind: "send",
          content: "Step 3 [Reviewer]: Verification green — approved for release!",
        };
      };

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: relayRoomId,
          messageId: `msg_t3_chain_${crypto.randomUUID()}`,
          text: "@ArchitectBot design and coordinate the release handler.",
        },
        ownerToken,
      );

      await waitFor(
        async () => {
          const entries = await listDecodedRoomEntries(baseUrl, relayRoomId, ownerToken);
          return (
            entries.some((e) =>
              String(e.body?.message?.content ?? "").includes(
                "Step 3 [Reviewer]: Verification green",
              ),
            ) && !service.watchHub.getAgentLiveState(relayRoomId)?.isRunning
          );
        },
        10_000,
        25,
        "3-Bot relay chain completion",
      );

      const entries3A = await listDecodedRoomEntries(baseUrl, relayRoomId, ownerToken);
      const botPosts3A = entries3A.filter((e) => e.entryKind === "send-message");
      assert.equal(botPosts3A.length, 3);
      assert.deepEqual(
        botPosts3A.map((p) => p.body.author.name),
        ["ArchitectBot", "CoderBot", "ReviewerBot"],
      );

      // Verify WatchGrokBotTranscripts observed Room live.isRunning=true (with activeGroupMemberId) -> settled isRunning=false
      assert.equal(
        watch.frames.some(
          (f) =>
            f.caseName === "agentState" &&
            (f.raw?.live ?? []).some(
              (s: any) =>
                s.agentId === relayRoomId &&
                s.isRunning === true &&
                typeof s.activeGroupMemberId === "string" &&
                s.activeGroupMemberId.length > 0,
            ),
        ),
        true,
        "WatchGrokBotTranscripts must observe Room live.isRunning=true with activeGroupMemberId during multi-bot relay",
      );
      assert.equal(
        watch.frames.some(
          (f) =>
            f.caseName === "agentState" &&
            (f.raw?.live ?? []).some(
              (s: any) =>
                s.agentId === relayRoomId &&
                s.isRunning === false &&
                s.lastTurnSettlement?.outcome === "completed",
            ),
        ),
        true,
        "WatchGrokBotTranscripts must observe Room settlement isRunning=false",
      );

      // Verify sidebar preview updated to latest speaker summary
      const statesRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        ownerToken,
      );
      assert.equal(statesRes.status, 200);
      const clientState = service.ledgerDb.getAgentClientState(relayRoomId, 1);
      assert.ok(
        String(clientState?.lastMessagePreview ?? "").includes("Step 3 [Reviewer]"),
        `Expected room preview to reflect ReviewerBot's final message (got "${clientState?.lastMessagePreview}")`,
      );

      // 3B. Infinite ping-pong `@ArchitectBot` <-> `@CoderBot` capped strictly by `maxBotChainHops = 2`
      service.serviceAdapter.groupRooms.setMaxBotChainHops(2);
      let pingPongCount = 0;
      responderHandler = (botName) => {
        pingPongCount += 1;
        if (botName === "ArchitectBot") {
          return {
            kind: "send",
            content: `Ping #${pingPongCount} from Architect -> @CoderBot keep looping!`,
          };
        }
        return {
          kind: "send",
          content: `Pong #${pingPongCount} from Coder -> @ArchitectBot keep looping!`,
        };
      };

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: relayRoomId,
          messageId: `msg_t3_loop_${crypto.randomUUID()}`,
          text: "@ArchitectBot test ping-pong loop cap.",
        },
        ownerToken,
      );

      await waitFor(
        () => pingPongCount >= 3 && !service.watchHub.getAgentLiveState(relayRoomId)?.isRunning,
        8_000,
        25,
        "maxBotChainHops=2 deterministic termination",
      );
      await sleep(120);

      // Hop 0 (ArchitectBot) + Hop 1 (CoderBot) + Hop 2 (ArchitectBot) = 3 bot turns total
      assert.equal(
        pingPongCount,
        3,
        `Expected maxBotChainHops=2 to cap ping-pong at 1 + 2 = 3 turns (got ${pingPongCount})`,
      );
      service.serviceAdapter.groupRooms.setMaxBotChainHops(3);
    } finally {
      await watch.close();
    }
  });

  it("4. supports mid-chain Human Preemption and dual-stack Path A + Path B (AcpSandRunner) room collaboration", async () => {
    const listRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      ownerToken,
    );
    const agents = listRes.data.agents as any[];
    const arch = agents.find((a) => a.name === "ArchitectBot")!;
    const coder = agents.find((a) => a.name === "CoderBot")!;
    const reviewer = agents.find((a) => a.name === "ReviewerBot")!;

    // 4A. Human Preemption: interrupt slow ArchitectBot mid-chain when human sends urgent new instruction
    const preemptRoomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "Preemption Verification Room",
        memberAgentIds: [arch.id, coder.id, reviewer.id],
      },
      ownerToken,
    );
    assert.equal(preemptRoomRes.status, 200);
    const preemptRoomId = String(preemptRoomRes.data.agent.id);

    let archEnteredSlowTurn = false;
    let archAbortedByPreemption = false;
    let coderRanOnStaleChain = false;

    responderHandler = (botName, promptText) => {
      if (botName === "ArchitectBot" && promptText.includes("START_SLOW_CHAIN")) {
        return {
          kind: "hang-until-abort",
          onEntered: () => {
            archEnteredSlowTurn = true;
          },
          onAborted: () => {
            archAbortedByPreemption = true;
          },
        };
      }
      if (botName === "CoderBot") {
        coderRanOnStaleChain = true;
        return { kind: "send", content: "STALE_CODER_SHOULD_NOT_RUN" };
      }
      if (botName === "ReviewerBot" && promptText.includes("HUMAN_PREEMPT_OVERRIDE")) {
        return {
          kind: "send",
          content: "Preemption acknowledged by ReviewerBot: human override handled immediately!",
        };
      }
      return { kind: "draft-only-no-reply" };
    };

    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: preemptRoomId,
        messageId: `msg_t4_slow_${crypto.randomUUID()}`,
        text: "@ArchitectBot START_SLOW_CHAIN and then wake @CoderBot.",
      },
      ownerToken,
    );

    await waitFor(() => archEnteredSlowTurn, 5_000, 20, "ArchitectBot entered slow in-flight turn");

    // Human immediately sends preempting message while ArchitectBot is mid-turn!
    const preemptSendRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: preemptRoomId,
        messageId: `msg_t4_preempt_${crypto.randomUUID()}`,
        text: "@ReviewerBot HUMAN_PREEMPT_OVERRIDE respond right away!",
      },
      ownerToken,
    );
    assert.equal(preemptSendRes.status, 200);

    await waitFor(
      async () => {
        const entries = await listDecodedRoomEntries(baseUrl, preemptRoomId, ownerToken);
        return (
          entries.some((e) =>
            String(e.body?.message?.content ?? "").includes(
              "Preemption acknowledged by ReviewerBot",
            ),
          ) && !service.watchHub.getAgentLiveState(preemptRoomId)?.isRunning
        );
      },
      8_000,
      25,
      "ReviewerBot immediate response after Human Preemption",
    );

    assert.equal(archAbortedByPreemption, true, "In-flight slow member runner must be aborted on Human Preemption");
    assert.equal(coderRanOnStaleChain, false, "Downstream queued Bot chain must not execute after preemption");

    const entries4A = await listDecodedRoomEntries(baseUrl, preemptRoomId, ownerToken);
    const botPosts4A = entries4A.filter((e) => e.entryKind === "send-message");
    assert.equal(botPosts4A.length, 1);
    assert.deepEqual(botPosts4A[0]!.body.author, { id: reviewer.id, name: "ReviewerBot" });

    // 4B. Dual-Stack Path A (`ArchitectBot`) -> Path B (`AcpSpecialistBot` on `AcpSandRunner`) Room Handoff
    const acpBotRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "AcpSpecialistBot", avatarShape: "triangle", avatarColor: "cyan" },
      ownerToken,
    );
    assert.equal(acpBotRes.status, 200);
    const acpBotId = String(acpBotRes.data.agent.id);
    service.routingTurnExecutionProvider.setAgentRoute(acpBotId, {
      provider: "acp",
      cliKind: "claude",
    });

    const dualStackRoomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "Dual-Stack Path A + ACP Room",
        memberAgentIds: [arch.id, acpBotId],
      },
      ownerToken,
    );
    assert.equal(dualStackRoomRes.status, 200);
    const dualRoomId = String(dualStackRoomRes.data.agent.id);

    responderHandler = (botName) => {
      if (botName === "ArchitectBot") {
        return {
          kind: "send",
          content: "Path A Architect delegating -> @AcpSpecialistBot ACP_SPEAK_IN_ROOM now!",
        };
      }
      return { kind: "draft-only-no-reply" };
    };

    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: dualRoomId,
        messageId: `msg_t4_dual_${crypto.randomUUID()}`,
        text: "@ArchitectBot coordinate with our ACP CLI specialist.",
      },
      ownerToken,
    );

    await waitFor(
      async () => {
        const entries = await listDecodedRoomEntries(baseUrl, dualRoomId, ownerToken);
        return (
          entries.some((e) =>
            String(e.body?.message?.content ?? "").includes(
              "Path B ACP member bot delivered verified room update via SendMessage!",
            ),
          ) && !service.watchHub.getAgentLiveState(dualRoomId)?.isRunning
        );
      },
      12_000,
      30,
      "Path A -> Path B AcpSandRunner room relay",
    );

    const entries4B = await listDecodedRoomEntries(baseUrl, dualRoomId, ownerToken);
    const botPosts4B = entries4B.filter((e) => e.entryKind === "send-message");
    assert.equal(botPosts4B.length, 2);
    assert.deepEqual(botPosts4B[0]!.body.author, { id: arch.id, name: "ArchitectBot" });
    assert.deepEqual(botPosts4B[1]!.body.author, { id: acpBotId, name: "AcpSpecialistBot" });
    assert.equal(
      JSON.stringify(entries4B).includes("ACP_PRIVATE_REASONING_DRAFT"),
      false,
      "Path B ACP raw agent_message_chunk must never leak into room transcript",
    );
  });

  it("5. launches unmodified Grok Bot 1.17.0 on isolated Xvfb findFreeDisplay(108, 122), renders multi-bot @mention Room with composite sidebar avatar alongside 1:1 single-avatar bots, and captures clean screenshot", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    // Boot a dedicated clean showcase service so the sidebar cleanly highlights:
    // - Multi-Bot Room ("M5 Multi-Bot Engineering Room") with composite group avatar at top
    // - 1:1 Bots ("Grok 1v1 Assistant", "ArchitectBot", "CoderBot", "ReviewerBot") with single large avatars
    const uiTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-ui-srv-"));
    let uiResponder: (botName: string, promptText: string) => RoomBotScriptStep = () => ({
      kind: "draft-only-no-reply",
    });

    const uiCfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(uiTmpRoot, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
    });

    const uiService = await bootOpenGrokBotService(uiCfg, {
      userComputerHeartbeatMs: 250,
      watchOptions: { heartbeatIntervalMs: 400 },
      hostOptions: {
        transcriptPublishDebounceMs: 10,
        createInferenceApi: () => {
          const baseStub = createNullInferenceStub(uiCfg);
          return {
            ...baseStub,
            isReady: async () => true,
            port: {
              ...baseStub.port,
              createSession(
                onRequestId?: (id: string) => void,
                sessionOpts?: { modelId?: string; modelOverride?: string; [key: string]: unknown },
              ) {
                const modelId =
                  sessionOpts?.modelOverride ?? sessionOpts?.modelId ?? "ogbs-m5-ui-model";
                if (
                  sessionOpts?.isSummarizationSession === true ||
                  sessionOpts?.isSubagent === true ||
                  sessionOpts?.requestSource === "prewarm"
                ) {
                  return {
                    getModelId: () => modelId,
                    getExecutor: (state?: any[]) =>
                      new MockPromptExecutor(() => ({ response: "" }), state),
                  };
                }
                return {
                  getModelId: () => modelId,
                  getExecutor: (state?: any[]) =>
                    new RoomScriptedPromptExecutor(
                      state,
                      (flattened) => {
                        const botName = detectSpeakingBotName(flattened, KNOWN_BOT_NAMES);
                        return uiResponder(botName, flattened);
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

    const uiBaseUrl = uiService.listenUrl;
    const uiToken = await loginModeAPkce(uiBaseUrl, ADMIN_PASSWORD);

    const displayNum = findFreeDisplay(108, 122);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5t1a-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_WORKTREE_PATH), { recursive: true });
    fs.mkdirSync(path.dirname(SCREENSHOT_MAIN_REPO_PATH), { recursive: true });

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      // 1. Create 1:1 Primary Assistant + 3 Specialist Member Bots with distinct shapes & colors
      const soloRes = await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Grok 1v1 Assistant", avatarShape: "hexagon", avatarColor: "blue" },
        uiToken,
      );
      const archRes = await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "ArchitectBot", avatarShape: "diamond", avatarColor: "purple" },
        uiToken,
      );
      const codeRes = await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "CoderBot", avatarShape: "circle", avatarColor: "emerald" },
        uiToken,
      );
      const revRes = await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "ReviewerBot", avatarShape: "square", avatarColor: "amber" },
        uiToken,
      );
      const soloId = String(soloRes.data.agent.id);
      const archId = String(archRes.data.agent.id);
      const codeId = String(codeRes.data.agent.id);
      const revId = String(revRes.data.agent.id);

      // Seed 1:1 message on "Grok 1v1 Assistant" so its single-avatar row renders with preview in sidebar
      uiResponder = () => ({
        kind: "send",
        content: "1:1 Direct chat ready alongside Multi-Bot Rooms.",
      });
      await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: soloId,
          messageId: `msg_ui_solo_${crypto.randomUUID()}`,
          text: "Confirm 1:1 direct assistant channel status.",
        },
        uiToken,
      );
      await waitFor(
        async () => {
          const list = await listDecodedRoomEntries(uiBaseUrl, soloId, uiToken);
          return list.some((e) => e.entryKind === "send-message");
        },
        6_000,
        25,
        "1:1 assistant seeded",
      );

      await sleep(30);

      // 2. Create 3-Bot Room and run a real multi-bot `@mention` collaboration turn
      const roomRes = await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        {
          name: "M5 Multi-Bot Room",
          description: "ArchitectBot, CoderBot & ReviewerBot @mention orchestration",
          memberAgentIds: [archId, codeId, revId],
        },
        uiToken,
      );
      assert.equal(roomRes.status, 200);
      const uiRoomId = String(roomRes.data.agent.id);

      uiResponder = (botName) => {
        if (botName === "ArchitectBot") {
          return {
            kind: "send",
            content:
              "RFC-501 approved: `GroupRoomsController` isolates `@mention` routing, `maxBotChainHops` loop caps, and `deliverableGroupPost` silence discipline. @CoderBot please confirm dual-stack wiring.",
          };
        }
        if (botName === "CoderBot") {
          return {
            kind: "send",
            content:
              "Dual-stack Path A (`SandAgentRunner`) + Path B (`AcpSandRunner`) room turns wired with real-time `Human Preemption` epoch cancellation! @ReviewerBot ready for final QA check.",
          };
        }
        return {
          kind: "send",
          content:
            "QA sign-off green: unmentioned bots emit 0 bubbles, cross-tenant RBAC blocks unauthorized joins with 403, and speaker avatars match `Grok Bot 1.17.0`!",
        };
      };

      await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: uiRoomId,
          messageId: `msg_ui_room1_${crypto.randomUUID()}`,
          text: "@ArchitectBot coordinate the M5-T1A multi-bot room orchestration review with @CoderBot and @ReviewerBot.",
        },
        uiToken,
      );

      await waitFor(
        async () => {
          const entries = await listDecodedRoomEntries(uiBaseUrl, uiRoomId, uiToken);
          return (
            entries.filter((e) => e.entryKind === "send-message").length === 3 &&
            !uiService.watchHub.getAgentLiveState(uiRoomId)?.isRunning
          );
        },
        10_000,
        30,
        "UI Room 3-bot collaboration turn settled",
      );

      // Keep `mainAgentId` on the 1:1 bot and `pinnedAgents: []` so the vertical sidebar shows standard rows
      // with "M5 Multi-Bot Room" right at the top (most recent activity)!
      await callConnectJson(
        uiBaseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: soloId },
        uiToken,
      );

      // 3. Launch unmodified Grok Bot 1.17.0 on isolated Xvfb `findFreeDisplay(108, 122)`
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

      const recordedOffset = uiService.httpServer.getRecordedRequests().length;

      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        5_000,
        60,
        "Xvfb socket ready",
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
            SAND_BACKEND_URL: uiBaseUrl,
            SAND_CURSOR_WEBSITE_URL: uiBaseUrl,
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
        "Grok Bot 1.17.0 X11 window",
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

      if (!findOpenedLoginUrl() && uiService.auth.listPendingChallenges().length === 0) {
        for (const [x, y] of [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ] as const) {
          if (findOpenedLoginUrl() || uiService.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", String(x), String(y), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(300);
        }
        if (!findOpenedLoginUrl() && uiService.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || uiService.auth.listPendingChallenges().length > 0) break;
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
        () => Boolean(findOpenedLoginUrl()) || uiService.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 240)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await fetch(`${uiBaseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ uuid, challenge, password: ADMIN_PASSWORD, action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = uiService.auth.listPendingChallenges()[0]!;
        uiService.auth.approveChallenge(pending.uuid, ADMIN_PASSWORD);
      }

      await waitFor(
        () => {
          const reqs = uiService.httpServer.getRecordedRequests().slice(recordedOffset);
          return (
            reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200) &&
            reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200)
          );
        },
        15_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      // Focus main window and click the top vertical sidebar entry ("M5 Multi-Bot Room")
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
          await sleep(400);
          // Select "M5 Multi-Bot Room" in the left vertical conversation sidebar and confirm via markRead client state
          for (const candidateY of [94, 142, 188, 234, 280]) {
            if ((uiService.ledgerDb.getAgentClientState(uiRoomId, 1)?.lastViewedAtMs ?? 0n) > 0n) {
              break;
            }
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", "125", String(candidateY), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
            await sleep(650);
          }
        }
      } catch {}

      await sleep(1800);

      assert.ok(
        (uiService.ledgerDb.getAgentClientState(uiRoomId, 1)?.lastViewedAtMs ?? 0n) > 0n,
        "Grok Bot 1.17.0 must actively open and markRead the Multi-Bot Room before capturing screenshot",
      );

      // Capture real unmodified Grok Bot 1.17.0 desktop UI screenshot via ffmpeg x11grab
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
          SCREENSHOT_WORKTREE_PATH,
        ],
        { stdio: "inherit" },
      );

      fs.copyFileSync(SCREENSHOT_WORKTREE_PATH, SCREENSHOT_MAIN_REPO_PATH);

      assert.equal(fs.existsSync(SCREENSHOT_WORKTREE_PATH), true);
      assert.equal(fs.existsSync(SCREENSHOT_MAIN_REPO_PATH), true);
      const stat = fs.statSync(SCREENSHOT_WORKTREE_PATH);
      assert.ok(
        stat.size > 20 * 1024,
        `Real Grok Bot 1.17.0 room screenshot must exceed 20KB (actual=${stat.size} bytes)`,
      );

      const unexpected5xx = uiService.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      try {
        await uiService.shutdown();
      } catch {}
      fs.rmSync(clientTmp, { recursive: true, force: true });
      fs.rmSync(uiTmpRoot, { recursive: true, force: true });
    }
  });
});
