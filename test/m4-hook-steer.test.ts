/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGY_PRE_TOOL_SKIP_REASON,
  AGY_STOP_CONTINUE_REASON,
  AcpSteerCoordinator,
  DEFAULT_OGBS_TURN_TOOLSET_ALLOWLIST,
  LOCAL_HOST_TOOLS_DISABLED_REASON,
  SHORT_SAME_EPOCH_SKIP_NOTICE,
  formatSteerPromptWrapper,
  isMutatingOrSlowTool,
  type SteerDrainRequest,
} from "../src/ogbs/acp/acp-steer-coordinator.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const HOOK_SCRIPT_PATH = path.join(REPO_ROOT, "bin/ogbs-steer-hook.mjs");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_HOOK_STEER = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.4.0/m4-t1-grokbot-117-hook-steer.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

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

interface HookExecResult {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: any;
}

function runSteerHookSync(options: {
  args: string[];
  stdin?: string;
  env?: Record<string, string | undefined>;
}): HookExecResult {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: "/tmp",
  };
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (v !== undefined) {
        cleanEnv[k] = v;
      }
    }
  }

  const res = spawnSync(process.execPath, [HOOK_SCRIPT_PATH, ...options.args], {
    input: options.stdin ?? "",
    encoding: "utf8",
    env: cleanEnv,
    timeout: 8_000,
  });

  assert.equal(
    res.status,
    0,
    `ogbs-steer-hook MUST always exit with code 0 (got status=${String(res.status)}, signal=${String(res.signal)}, stderr=${res.stderr})`,
  );

  const trimmed = (res.stdout ?? "").trim();
  assert.ok(trimmed.length > 0, `Expected JSON on stdout from ogbs-steer-hook, got empty output`);
  const parsed = JSON.parse(trimmed);
  return {
    status: res.status,
    signal: res.signal,
    stdout: trimmed,
    stderr: res.stderr ?? "",
    json: parsed,
  };
}

function runSteerHookAsync(options: {
  args: string[];
  stdin?: string;
  env?: Record<string, string | undefined>;
}): Promise<HookExecResult> {
  return new Promise((resolve, reject) => {
    const cleanEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      TMPDIR: "/tmp",
    };
    if (options.env) {
      for (const [k, v] of Object.entries(options.env)) {
        if (v !== undefined) {
          cleanEnv[k] = v;
        }
      }
    }

    const child = spawn(process.execPath, [HOOK_SCRIPT_PATH, ...options.args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: cleanEnv,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (code, sig) => {
      try {
        assert.equal(
          code,
          0,
          `Async ogbs-steer-hook MUST exit 0 (got code=${String(code)}, sig=${String(sig)}, stderr=${stderr})`,
        );
        const trimmed = stdout.trim();
        const json = JSON.parse(trimmed);
        resolve({
          status: code,
          signal: sig,
          stdout: trimmed,
          stderr,
          json,
        });
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.end(options.stdin ?? "");
  });
}

interface LoopbackDrainServer {
  readonly drainUrl: string;
  readonly port: number;
  readonly recordedRequests: Array<{
    readonly headers: http.IncomingHttpHeaders;
    readonly body: SteerDrainRequest;
    readonly statusCode: number;
    readonly responseBody: Record<string, unknown>;
  }>;
  setArtificialDelayMs(ms: number): void;
  close(): Promise<void>;
}

async function startLoopbackDrainServer(
  coordinator: AcpSteerCoordinator,
): Promise<LoopbackDrainServer> {
  const recordedRequests: LoopbackDrainServer["recordedRequests"] = [];
  let artificialDelayMs = 0;

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const server = http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/internal/acp-steer/drain") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          if (artificialDelayMs > 0) {
            await sleep(artificialDelayMs);
          }
          const rawText = Buffer.concat(chunks).toString("utf8");
          const parsed = (rawText ? JSON.parse(rawText) : {}) as SteerDrainRequest;
          const drainReq: SteerDrainRequest = {
            ...parsed,
            authorizationHeader:
              typeof req.headers.authorization === "string"
                ? req.headers.authorization
                : undefined,
          };
          const out = coordinator.handleDrainHttpRequest(drainReq);
          recordedRequests.push({
            headers: req.headers,
            body: drainReq,
            statusCode: out.statusCode,
            responseBody: out.body,
          });
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(out.statusCode, { "Content-Type": "application/json" });
            res.end(JSON.stringify(out.body));
          }
        })();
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
      drainUrl: `http://127.0.0.1:${addr.port}/internal/acp-steer/drain`,
      port: addr.port,
      recordedRequests,
      setArtificialDelayMs(ms: number) {
        artificialDelayMs = ms;
      },
      async close() {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  throw new Error("Unable to bind non-reserved loopback port for drain server");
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

interface DecodedWatchFrameRecord {
  receivedAtMs: number;
  caseName: string;
  raw: any;
  entries?: Array<{
    seq: bigint;
    updatedSeq: bigint;
    entryId: string;
    entryKind: string;
    bodyJson: Record<string, unknown> | null;
  }>;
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
              typeof c?.afterUpdatedSeq === "bigint"
                ? c.afterUpdatedSeq
                : BigInt(c?.afterUpdatedSeq ?? 0),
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
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data)
              : env.data;
          const decoded = FrameType.fromBinary(rawBytes) as any;
          const caseName = String(decoded?.frame?.case ?? "unknown");
          const val = decoded?.frame?.value;
          let entries: DecodedWatchFrameRecord["entries"];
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
            entries,
          });
        }
      }
    } catch {
      // Closed stream
    }
  })();

  return {
    frames,
    async close() {
      ac.abort();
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
      function: { name: string; description: string; parameters: Record<string, unknown> };
    }>;
  };
}

type OpenAISseHandler = (
  captured: CapturedOpenAIRequest,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void | Promise<void>;

async function startLocalMockOpenAIServer(): Promise<{
  baseUrl: string;
  setAgentTurnHandler(handler: OpenAISseHandler): void;
  close(): Promise<void>;
}> {
  let activeHandler: OpenAISseHandler | undefined;

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const parsed = (rawText ? JSON.parse(rawText) : {}) as CapturedOpenAIRequest["body"];
        const hasAgentTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
        if (!hasAgentTools) {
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
        if (!activeHandler) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No handler configured" } }));
          return;
        }
        void Promise.resolve(activeHandler({ body: parsed }, req, res)).catch((err) => {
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
      setAgentTurnHandler(handler: OpenAISseHandler) {
        activeHandler = handler;
      },
      async close() {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
  throw new Error("Unable to bind mock OpenAI server");
}

async function streamSendMessageSse(
  res: http.ServerResponse,
  options: {
    callId: string;
    toolName?: string;
    content: string;
    chunks?: number;
    chunkDelayMs?: number;
  },
): Promise<void> {
  const argsJson = JSON.stringify({ type: "text", content: options.content });
  const chunkCount = Math.max(2, options.chunks ?? 5);
  const chunkDelayMs = options.chunkDelayMs ?? 8;
  const toolName = options.toolName ?? "SendMessage";

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${options.callId}`,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant" } }],
    })}\n\n`,
  );

  const stepSize = Math.max(1, Math.ceil(argsJson.length / chunkCount));
  const slices: string[] = [];
  for (let i = 0; i < argsJson.length; i += stepSize) {
    slices.push(argsJson.slice(i, i + stepSize));
  }

  for (let idx = 0; idx < slices.length; idx += 1) {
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
                    ...(isFirst ? { name: toolName } : {}),
                    arguments: slices[idx],
                  },
                },
              ],
            },
            ...(isLast ? { finish_reason: "tool_calls" } : {}),
          },
        ],
        ...(isLast ? { usage: { prompt_tokens: 280, completion_tokens: 42, total_tokens: 322 } } : {}),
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
      usage: { prompt_tokens: 310, completion_tokens: 5, total_tokens: 315 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("M4-T1: Fail-Closed ogbs-steer-hook, 4-Signal step_epoch AcpSteerCoordinator & Real Grok Bot 1.17.0 UI", () => {
  let coordinator: AcpSteerCoordinator;
  let drainServer: LoopbackDrainServer;

  before(async () => {
    assert.equal(fs.existsSync(HOOK_SCRIPT_PATH), true, `Expected ${HOOK_SCRIPT_PATH}`);
    const hookStat = fs.statSync(HOOK_SCRIPT_PATH);
    assert.notEqual(hookStat.mode & 0o111, 0, "bin/ogbs-steer-hook.mjs must have executable permission (+x)");

    coordinator = new AcpSteerCoordinator({
      hmacSecret: "m4-t1-test-hmac-secret-key-0123456789abcdef",
    });
    drainServer = await startLoopbackDrainServer(coordinator);
  });

  after(async () => {
    if (drainServer) {
      await drainServer.close();
    }
  });

  it("1. enforces Phase 1 zero-network Fail-Closed local MCP allowlist across claude, codex, agy (direct + call_mcp_tool lazy), and cursor with strict exit code 0", () => {
    const reqCountBefore = drainServer.recordedRequests.length;

    // 1a. Claude Code & Codex CLI: host tools & non-ogbs MCP tools are 100% denied locally with exit 0
    for (const cli of ["claude", "codex"] as const) {
      for (const badTool of [
        "Bash",
        "Read",
        "Write",
        "Edit",
        "mcp__github__create_issue",
        "mcp__openclaw__exec",
        "mcp__ogbs__Shell;id",
        "",
      ]) {
        const res = runSteerHookSync({
          args: [
            "--cli",
            cli,
            "--event",
            "PreToolUse",
            "--ogbs-session",
            "sess-phase1",
            "--token",
            "unused-local",
            "--drain-url",
            drainServer.drainUrl,
            "--steering-enabled",
            "true",
          ],
          stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: badTool }),
        });
        assert.deepEqual(res.json, {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: LOCAL_HOST_TOOLS_DISABLED_REASON,
          },
        });
      }

      // Valid mcp__ogbs__<tool> passes Phase 1 when steering is disabled (zero network)
      const okRes = runSteerHookSync({
        args: [
          "--cli",
          cli,
          "--event",
          "PreToolUse",
          "--ogbs-session",
          "sess-phase1",
          "--token",
          "unused-local",
          "--drain-url",
          drainServer.drainUrl,
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
      });
      assert.deepEqual(okRes.json, {});
    }

    // 1b. Antigravity (`agy`): native tools & non-ogbs `call_mcp_tool` are 100% denied locally with exit 0
    const badAgyPayloads = [
      { toolCall: { id: "t1", name: "run_command", args: { CommandLine: "uname -a" } } },
      { toolCall: { id: "t2", name: "read_file", args: { Path: "/etc/passwd" } } },
      { toolCall: { id: "t3", name: "write_file", args: { Path: "/tmp/pwn", Content: "x" } } },
      { toolCall: { id: "t4", name: "mcp_openclaw_exec", args: {} } },
      {
        toolCall: {
          id: "t5",
          name: "call_mcp_tool",
          args: { ServerName: "openclaw", ToolName: "exec", Arguments: { command: "id" } },
        },
      },
      {
        toolCall: {
          id: "t6",
          name: "call_mcp_tool",
          args: { ServerName: "ogbs", ToolName: "../Shell", Arguments: {} },
        },
      },
      {
        toolCall: {
          id: "t7",
          name: "call_mcp_tool",
          args: { ServerName: "ogbs" },
        },
      },
    ];
    for (const payload of badAgyPayloads) {
      const res = runSteerHookSync({
        args: [
          "--cli",
          "agy",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          "sess-agy-p1",
          "--token",
          "unused",
          "--drain-url",
          drainServer.drainUrl,
          "--steering-enabled",
          "true",
        ],
        stdin: JSON.stringify(payload),
      });
      assert.deepEqual(res.json, {
        decision: "deny",
        reason: LOCAL_HOST_TOOLS_DISABLED_REASON,
      });
    }

    // Both direct `mcp_ogbs_<Tool>` and lazy `call_mcp_tool(ServerName="ogbs", ToolName="<Tool>")` pass Phase 1!
    for (const goodAgy of [
      { toolCall: { id: "g1", name: "mcp_ogbs_Shell", args: { command: "pwd" } } },
      {
        toolCall: {
          id: "g2",
          name: "call_mcp_tool",
          args: { ServerName: "ogbs", ToolName: "SendMessage", Arguments: { content: "hi" } },
        },
      },
    ]) {
      const okAgy = runSteerHookSync({
        args: [
          "--cli",
          "agy",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          "sess-agy-p1",
          "--token",
          "unused",
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify(goodAgy),
      });
      assert.deepEqual(okAgy.json, {});
    }

    // 1c. Cursor Agent (`cursor`): native tools (`Shell`, `Bash`, `Read`, `Write`) and unknown `MCP:*` denied locally
    for (const badCursorTool of [
      "Shell",
      "Bash",
      "Read",
      "Write",
      "Edit",
      "StrReplace",
      "Grep",
      "Glob",
      "MCP:evil_host_exec",
      "MCP:github_push",
      "MCP:Shell;whoami",
    ]) {
      const res = runSteerHookSync({
        args: [
          "--cli",
          "cursor",
          "--event",
          "preToolUse",
          "--ogbs-session",
          "sess-cursor-p1",
          "--token",
          "unused",
          "--drain-url",
          drainServer.drainUrl,
          "--steering-enabled",
          "true",
        ],
        stdin: JSON.stringify({ hook_event_name: "preToolUse", tool_name: badCursorTool }),
      });
      assert.deepEqual(res.json, {
        permission: "deny",
        agent_message: LOCAL_HOST_TOOLS_DISABLED_REASON,
      });
    }

    // Default `turn-toolset` `MCP:<tool>` entries pass Phase 1 on Cursor when steering is disabled
    for (const goodCursorTool of ["MCP:Shell", "MCP:Read", "MCP:SendMessage", "MCP:browser_navigate"]) {
      assert.equal(DEFAULT_OGBS_TURN_TOOLSET_ALLOWLIST.has(goodCursorTool.slice(4)), true);
      const okCur = runSteerHookSync({
        args: [
          "--cli",
          "cursor",
          "--event",
          "preToolUse",
          "--ogbs-session",
          "sess-cursor-p1",
          "--token",
          "unused",
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify({ tool_name: goodCursorTool }),
      });
      assert.deepEqual(okCur.json, {});
    }

    // 1d. Explicit `--allowed-tools` restricts allowed bare tool names across all 4 CLIs
    const restrictedAllowed = "Read,SendMessage";
    assert.deepEqual(
      runSteerHookSync({
        args: [
          "--cli",
          "claude",
          "--event",
          "PreToolUse",
          "--allowed-tools",
          restrictedAllowed,
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
      }).json.hookSpecificOutput.permissionDecision,
      "deny",
    );
    assert.deepEqual(
      runSteerHookSync({
        args: [
          "--cli",
          "agy",
          "--event",
          "PreToolUse",
          "--allowed-tools",
          restrictedAllowed,
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify({
          toolCall: { name: "call_mcp_tool", args: { ServerName: "ogbs", ToolName: "Shell" } },
        }),
      }).json.decision,
      "deny",
    );
    assert.deepEqual(
      runSteerHookSync({
        args: [
          "--cli",
          "cursor",
          "--event",
          "preToolUse",
          "--allowed-tools",
          restrictedAllowed,
          "--steering-enabled",
          "false",
        ],
        stdin: JSON.stringify({ tool_name: "MCP:Shell" }),
      }).json.permission,
      "deny",
    );

    // 1e. Malformed stdin JSON, empty stdin, array stdin, unknown CLI, and unknown event ALL fail-closed with exit code 0!
    for (const malformedStdin of ["", "   ", "{corrupt_json", "[]", "null", "42", '"str"']) {
      assert.equal(
        runSteerHookSync({
          args: ["--cli", "claude", "--event", "PreToolUse", "--steering-enabled", "true"],
          stdin: malformedStdin,
        }).json.hookSpecificOutput.permissionDecision,
        "deny",
      );
      assert.equal(
        runSteerHookSync({
          args: ["--cli", "agy", "--event", "PreToolUse", "--steering-enabled", "true"],
          stdin: malformedStdin,
        }).json.decision,
        "deny",
      );
      assert.equal(
        runSteerHookSync({
          args: ["--cli", "cursor", "--event", "preToolUse", "--steering-enabled", "true"],
          stdin: malformedStdin,
        }).json.permission,
        "deny",
      );
    }

    const unknownCliRes = runSteerHookSync({
      args: ["--cli", "unknown_cli", "--event", "PreToolUse"],
      stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
    });
    assert.equal(unknownCliRes.json.decision, "deny");

    const unknownEventRes = runSteerHookSync({
      args: ["--cli", "agy", "--event", "UnexpectedHookEvent"],
      stdin: JSON.stringify({ toolCall: { name: "mcp_ogbs_Read" } }),
    });
    assert.equal(unknownEventRes.json.decision, "deny");

    // Zero network calls were made during all Phase 1 denials and steering-disabled runs!
    assert.equal(
      drainServer.recordedRequests.length,
      reqCountBefore,
      "Phase 1 denials and --steering-enabled=false must make zero HTTP requests",
    );
  });

  it("2. falls back safely to {} with exit 0 for Phase-1-allowed ogbs MCP tools when drain URL is unreachable or times out, and enforces HMAC token auth", async () => {
    // Unreachable port fallback
    const unreachableRes = runSteerHookSync({
      args: [
        "--cli",
        "claude",
        "--event",
        "PreToolUse",
        "--ogbs-session",
        "sess-unreachable",
        "--token",
        "tok",
        "--drain-url",
        "http://127.0.0.1:1/internal/acp-steer/drain",
        "--steering-enabled",
        "true",
        "--timeout-ms",
        "120",
      ],
      stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
    });
    assert.deepEqual(unreachableRes.json, {});

    // Artificial timeout fallback
    drainServer.setArtificialDelayMs(300);
    try {
      const timeoutRes = await runSteerHookAsync({
        args: [
          "--cli",
          "cursor",
          "--event",
          "preToolUse",
          "--ogbs-session",
          "sess-timeout",
          "--token",
          coordinator.mintSessionHookToken("sess-timeout"),
          "--drain-url",
          drainServer.drainUrl,
          "--steering-enabled",
          "true",
          "--timeout-ms",
          "90",
        ],
        stdin: JSON.stringify({ tool_name: "MCP:Shell" }),
      });
      assert.deepEqual(timeoutRes.json, {});
    } finally {
      drainServer.setArtificialDelayMs(0);
    }

    // HMAC token constant-time verification & unauthenticated drain protection
    const protectedSession = "sess-hmac-guard";
    const validToken = coordinator.mintSessionHookToken(protectedSession);
    assert.equal(coordinator.verifySessionHookToken(protectedSession, validToken), true);
    assert.equal(coordinator.verifySessionHookToken(protectedSession, "forged-token"), false);
    assert.equal(
      coordinator.verifySessionHookToken(
        protectedSession,
        coordinator.mintSessionHookToken("other-session"),
      ),
      false,
    );

    coordinator.enqueueSteer(protectedSession, {
      steerId: "steer-hmac-1",
      text: "Must not be drained by forged token!",
    });

    const forgedRes = await runSteerHookAsync({
      args: [
        "--cli",
        "claude",
        "--event",
        "PreToolUse",
        "--ogbs-session",
        protectedSession,
        "--token",
        "forged-bad-hmac",
        "--drain-url",
        drainServer.drainUrl,
        "--steering-enabled",
        "true",
      ],
      stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
    });
    // Drain server returned 401 -> hook fell back to `{}` AND queued steer remained untouched in `PENDING`!
    assert.deepEqual(forgedRes.json, {});
    assert.equal(drainServer.recordedRequests.at(-1)?.statusCode, 401);
    const snap = coordinator.getSessionSnapshot(protectedSession);
    assert.equal(snap.items[0]?.status, "PENDING");
    assert.equal(snap.items[0]?.textDelivered, false);
    coordinator.clearSession(protectedSession);
  });

  it("3. intercepts 3-tool mutating batches in the same step_epoch without duplicating <user_query> and advances step_epoch across all 4 boundary signals", async () => {
    // Verify tool mutability classification
    for (const mutTool of [
      "Shell",
      "AwaitShell",
      "Write",
      "StrReplace",
      "Edit",
      "Computer",
      "BrowserNavigate",
      "browser_click",
      "SendMessage",
      "SendToUser",
      "RequestUserForm",
    ]) {
      assert.equal(isMutatingOrSlowTool(mutTool), true, `${mutTool} must be classified mutating/slow`);
    }
    for (const roTool of ["Read", "Glob", "Grep", "Ls"]) {
      assert.equal(isMutatingOrSlowTool(roTool), false, `${roTool} must be classified fast read-only`);
    }

    // 3a. Cursor `inCallOrder` serial 3-tool batch (`MCP:Shell` x3) + Signal #3 (`afterAgentThought` / `afterAgentResponse`)
    const cursorSess = "sess-cursor-batch3";
    const cursorToken = coordinator.mintSessionHookToken(cursorSess);
    const steerText = "Cancel the destructive migration; run read-only schema check instead.";
    coordinator.enqueueSteer(cursorSess, {
      steerId: "steer-cur-1",
      text: steerText,
    });

    const callCursorHook = async (event: string, stdinObj: Record<string, unknown>) =>
      (
        await runSteerHookAsync({
          args: [
            "--cli",
            "cursor",
            "--event",
            event,
            "--ogbs-session",
            cursorSess,
            "--token",
            cursorToken,
            "--drain-url",
            drainServer.drainUrl,
            "--steering-enabled",
            "true",
          ],
          stdin: JSON.stringify(stdinObj),
        })
      ).json;

    // 1st mutating tool in epoch 0: PENDING -> LEASED, full <user_query> wrapper delivered
    const cur1 = await callCursorHook("preToolUse", { tool_name: "MCP:Shell" });
    assert.equal(cur1.permission, "deny");
    assert.equal(cur1.agent_message, formatSteerPromptWrapper(steerText));
    assert.match(cur1.agent_message, /<user_query>\nCancel the destructive migration/);
    assert.match(cur1.agent_message, /Before calling any further tools, emit a brief text acknowledgement/);

    const snapAfter1 = coordinator.getSessionSnapshot(cursorSess);
    assert.equal(snapAfter1.currentStepEpoch, 0);
    assert.equal(snapAfter1.items[0]?.status, "LEASED");
    assert.equal(snapAfter1.items[0]?.leasedEpoch, 0);
    assert.equal(snapAfter1.items[0]?.textDelivered, true);

    // 2nd & 3rd mutating tools in SAME epoch 0: ALSO denied, short notice only, ZERO duplicate <user_query>!
    const cur2 = await callCursorHook("preToolUse", { tool_name: "MCP:Shell" });
    const cur3 = await callCursorHook("preToolUse", { tool_name: "MCP:Write" });
    assert.deepEqual(cur2, {
      permission: "deny",
      agent_message: SHORT_SAME_EPOCH_SKIP_NOTICE,
    });
    assert.deepEqual(cur3, {
      permission: "deny",
      agent_message: SHORT_SAME_EPOCH_SKIP_NOTICE,
    });
    assert.equal(String(cur2.agent_message).includes("<user_query>"), false);
    assert.equal(String(cur3.agent_message).includes("<user_query>"), false);

    // Signal #3: `afterAgentThought` (or `afterAgentResponse`) advances `step_epoch` 0 -> 1 and commits LEASED item
    const thoughtOut = await callCursorHook("afterAgentThought", { generation_id: "turn-const-id" });
    assert.deepEqual(thoughtOut, {});
    const snapCommitted = coordinator.getSessionSnapshot(cursorSess);
    assert.equal(snapCommitted.currentStepEpoch, 1);
    assert.equal(snapCommitted.items[0]?.status, "COMMITTED");

    // Next epoch `MCP:Shell` proceeds normally (`{}`)
    const cur4 = await callCursorHook("preToolUse", { tool_name: "MCP:Shell" });
    assert.deepEqual(cur4, {});

    // Trailing steer at Cursor `stop` hook returns `{"followup_message": "<wrapper>"}`
    coordinator.enqueueSteer(cursorSess, {
      steerId: "steer-cur-stop",
      text: "Also include exit-code verification in your final summary.",
    });
    const curStop = await callCursorHook("stop", {});
    assert.deepEqual(curStop, {
      followup_message: formatSteerPromptWrapper(
        "Also include exit-code verification in your final summary.",
      ),
    });
    assert.deepEqual(await callCursorHook("stop", {}), {});

    // 3b. Claude Code + Signal #2 (`onAcpUsageUpdate`) & Codex CLI + Signal #4 (`onAcpAssistantOrThoughtChunk`) + `Stop`
    const claudeSess = "sess-claude-usage";
    const claudeToken = coordinator.mintSessionHookToken(claudeSess);
    coordinator.enqueueSteer(claudeSess, {
      steerId: "steer-claude-1",
      text: "Switch from production to staging cluster.",
    });

    // Before tool activity, thought chunks do NOT advance step_epoch
    assert.deepEqual(coordinator.onAcpAssistantOrThoughtChunk(claudeSess), {
      advanced: false,
      stepEpoch: 0,
    });

    const cl1 = (
      await runSteerHookAsync({
        args: [
          "--cli",
          "claude",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          claudeSess,
          "--token",
          claudeToken,
          "--drain-url",
          drainServer.drainUrl,
        ],
        stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
      })
    ).json;
    assert.equal(cl1.hookSpecificOutput.permissionDecision, "deny");
    assert.ok(cl1.hookSpecificOutput.permissionDecisionReason.includes("<user_query>"));

    const cl2 = (
      await runSteerHookAsync({
        args: [
          "--cli",
          "claude",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          claudeSess,
          "--token",
          claudeToken,
          "--drain-url",
          drainServer.drainUrl,
        ],
        stdin: JSON.stringify({ tool_name: "mcp__ogbs__StrReplace" }),
      })
    ).json;
    assert.equal(cl2.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(
      cl2.hookSpecificOutput.permissionDecisionReason,
      SHORT_SAME_EPOCH_SKIP_NOTICE,
    );

    // Signal #2: `onAcpUsageUpdate` advances epoch 0 -> 1 and commits
    assert.equal(coordinator.onAcpUsageUpdate(claudeSess), 1);
    assert.equal(coordinator.getSessionSnapshot(claudeSess).items[0]?.status, "COMMITTED");
    assert.deepEqual(
      (
        await runSteerHookAsync({
          args: [
            "--cli",
            "claude",
            "--event",
            "PreToolUse",
            "--ogbs-session",
            claudeSess,
            "--token",
            claudeToken,
            "--drain-url",
            drainServer.drainUrl,
          ],
          stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
        })
      ).json,
      {},
    );

    // Signal #4 on Codex CLI: `onAcpAssistantOrThoughtChunk` advances epoch once after tool activity
    const codexSess = "sess-codex-chunk";
    const codexToken = coordinator.mintSessionHookToken(codexSess);
    coordinator.enqueueSteer(codexSess, {
      steerId: "steer-codex-1",
      text: "Check lint before committing.",
    });
    const cx1 = (
      await runSteerHookAsync({
        args: [
          "--cli",
          "codex",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          codexSess,
          "--token",
          codexToken,
          "--drain-url",
          drainServer.drainUrl,
        ],
        stdin: JSON.stringify({ tool_name: "mcp__ogbs__Write" }),
      })
    ).json;
    assert.equal(cx1.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(coordinator.getSessionSnapshot(codexSess).items[0]?.status, "LEASED");

    const chunkAdvance1 = coordinator.onAcpAssistantOrThoughtChunk(codexSess);
    assert.deepEqual(chunkAdvance1, { advanced: true, stepEpoch: 1 });
    // Second consecutive chunk in the same assistant reply does NOT advance epoch again
    const chunkAdvance2 = coordinator.onAcpAssistantOrThoughtChunk(codexSess);
    assert.deepEqual(chunkAdvance2, { advanced: false, stepEpoch: 1 });
    assert.equal(coordinator.getSessionSnapshot(codexSess).items[0]?.status, "COMMITTED");

    // Trailing steer at Codex `Stop` hook returns `{"decision":"block","reason":"<wrapper>"}`
    coordinator.enqueueSteer(codexSess, {
      steerId: "steer-codex-stop",
      text: "Run unit tests one more time before stopping.",
    });
    const cxStop = (
      await runSteerHookAsync({
        args: [
          "--cli",
          "codex",
          "--event",
          "Stop",
          "--ogbs-session",
          codexSess,
          "--token",
          codexToken,
          "--drain-url",
          drainServer.drainUrl,
        ],
        stdin: "{}",
      })
    ).json;
    assert.deepEqual(cxStop, {
      decision: "block",
      reason: formatSteerPromptWrapper("Run unit tests one more time before stopping."),
    });
  });

  it("4. closes the full Antigravity (agy) PreToolUse (deny) -> PreInvocation (injectSteps) and Stop (continue) -> PreInvocation (injectSteps) lifecycle", async () => {
    const agySess = "sess-agy-lifecycle";
    const agyToken = coordinator.mintSessionHookToken(agySess);

    const callAgyHook = async (event: string, stdinObj: Record<string, unknown>) =>
      (
        await runSteerHookAsync({
          args: [
            "--cli",
            "agy",
            "--event",
            event,
            "--ogbs-session",
            agySess,
            "--token",
            agyToken,
            "--drain-url",
            drainServer.drainUrl,
            "--steering-enabled",
            "true",
          ],
          stdin: JSON.stringify(stdinObj),
        })
      ).json;

    // Path A: Mid-turn steer during mutating tool batch (covering both `call_mcp_tool` lazy & `mcp_ogbs_*` direct)
    const agySteer1 = "Pause file edits and inspect docs/spec-acp-and-steering.md first.";
    coordinator.enqueueSteer(agySess, { steerId: "agy-s1", text: agySteer1 });

    const pre1 = await callAgyHook("PreToolUse", {
      toolCall: {
        id: "call_1",
        name: "call_mcp_tool",
        args: { ServerName: "ogbs", ToolName: "Shell", Arguments: { command: "rm -rf dist" } },
      },
    });
    const pre2 = await callAgyHook("PreToolUse", {
      toolCall: {
        id: "call_2",
        name: "mcp_ogbs_Write",
        args: { path: "dist/out.js", content: "" },
      },
    });

    assert.deepEqual(pre1, { decision: "deny", reason: AGY_PRE_TOOL_SKIP_REASON });
    assert.deepEqual(pre2, { decision: "deny", reason: AGY_PRE_TOOL_SKIP_REASON });

    // `textDelivered` MUST remain false on `agy` until `PreInvocation` injects `userMessage`!
    const midSnap = coordinator.getSessionSnapshot(agySess);
    assert.equal(midSnap.items[0]?.status, "LEASED");
    assert.equal(midSnap.items[0]?.textDelivered, false);

    // Signal #1: `PreInvocation` advances `step_epoch` and returns `injectSteps`
    const preInv1 = await callAgyHook("PreInvocation", { invocationNum: 1, initialNumSteps: 4 });
    assert.deepEqual(preInv1, {
      injectSteps: [
        {
          userMessage: formatSteerPromptWrapper(agySteer1),
        },
      ],
    });
    const afterInvSnap = coordinator.getSessionSnapshot(agySess);
    assert.equal(afterInvSnap.items[0]?.textDelivered, true);
    assert.equal(afterInvSnap.items[0]?.status, "COMMITTED");

    // Next `PreToolUse` and next `PreInvocation` proceed with `{}` (zero duplicate injection)
    assert.deepEqual(
      await callAgyHook("PreToolUse", {
        toolCall: {
          id: "call_3",
          name: "call_mcp_tool",
          args: { ServerName: "ogbs", ToolName: "Shell", Arguments: { command: "ls" } },
        },
      }),
      {},
    );
    assert.deepEqual(await callAgyHook("PreInvocation", { invocationNum: 2, initialNumSteps: 6 }), {});

    // Path B: Trailing steer arriving at `Stop` -> `decision: "continue"` -> `PreInvocation` `injectSteps` -> final `Stop` `{}`
    const agySteer2 = "Before finishing, verify exit code 0 on malformed stdin.";
    coordinator.enqueueSteer(agySess, { steerId: "agy-s2", text: agySteer2 });

    const stop1 = await callAgyHook("Stop", {
      executionNum: 0,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    });
    assert.deepEqual(stop1, {
      decision: "continue",
      reason: AGY_STOP_CONTINUE_REASON,
    });
    assert.equal(coordinator.getSessionSnapshot(agySess).items[1]?.textDelivered, false);

    const preInvAfterStop = await callAgyHook("PreInvocation", { invocationNum: 3, initialNumSteps: 8 });
    assert.deepEqual(preInvAfterStop, {
      injectSteps: [
        {
          userMessage: formatSteerPromptWrapper(agySteer2),
        },
      ],
    });
    assert.equal(coordinator.getSessionSnapshot(agySess).items[1]?.status, "COMMITTED");

    const stop2 = await callAgyHook("Stop", {
      executionNum: 1,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: true,
    });
    assert.deepEqual(stop2, {});
  });

  it("5. guarantees at-most-once text_delivered idempotency across concurrent read-only PostToolUse callbacks and clears uncommitted steers on cancelTurn", async () => {
    const concSess = "sess-concurrent-readonly";
    const concToken = coordinator.mintSessionHookToken(concSess);
    const steerBody = "Focus only on src/ogbs/acp/acp-steer-coordinator.ts.";
    coordinator.enqueueSteer(concSess, { steerId: "ro-steer-1", text: steerBody });

    // Read-only tools (`Read`, `Glob`, `Grep`) pass `PreToolUse` without interruption (`{}`)
    for (const roTool of ["mcp__ogbs__Read", "mcp__ogbs__Glob", "mcp__ogbs__Grep"]) {
      const preRes = await runSteerHookAsync({
        args: [
          "--cli",
          "claude",
          "--event",
          "PreToolUse",
          "--ogbs-session",
          concSess,
          "--token",
          concToken,
          "--drain-url",
          drainServer.drainUrl,
        ],
        stdin: JSON.stringify({ tool_name: roTool }),
      });
      assert.deepEqual(preRes.json, {});
    }

    // Fire 4 concurrent `PostToolUse` subprocesses simultaneously
    const postResults = await Promise.all(
      ["mcp__ogbs__Read", "mcp__ogbs__Glob", "mcp__ogbs__Grep", "mcp__ogbs__Ls"].map((roTool) =>
        runSteerHookAsync({
          args: [
            "--cli",
            "claude",
            "--event",
            "PostToolUse",
            "--ogbs-session",
            concSess,
            "--token",
            concToken,
            "--drain-url",
            drainServer.drainUrl,
          ],
          stdin: JSON.stringify({ tool_name: roTool }),
        }),
      ),
    );

    const injectedResults = postResults.filter(
      (r) => typeof r.json?.hookSpecificOutput?.additionalContext === "string",
    );
    const emptyResults = postResults.filter((r) => Object.keys(r.json ?? {}).length === 0);

    assert.equal(
      injectedResults.length,
      1,
      `Expected strictly 1 PostToolUse injection across 4 concurrent read-only callbacks, got ${injectedResults.length}`,
    );
    assert.equal(emptyResults.length, 3);
    assert.equal(
      injectedResults[0]!.json.hookSpecificOutput.additionalContext,
      formatSteerPromptWrapper(steerBody),
    );

    // A stale mutating tool (`Shell`) still queued in the SAME `step_epoch` is denied without duplicating `<user_query>`
    const staleMutatingInSameEpoch = await runSteerHookAsync({
      args: [
        "--cli",
        "claude",
        "--event",
        "PreToolUse",
        "--ogbs-session",
        concSess,
        "--token",
        concToken,
        "--drain-url",
        drainServer.drainUrl,
      ],
      stdin: JSON.stringify({ tool_name: "mcp__ogbs__Shell" }),
    });
    assert.deepEqual(staleMutatingInSameEpoch.json, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: SHORT_SAME_EPOCH_SKIP_NOTICE,
      },
    });

    coordinator.onAcpUsageUpdate(concSess);
    assert.equal(coordinator.getSessionSnapshot(concSess).items[0]?.status, "COMMITTED");

    // `cancelTurn` clears both PENDING and LEASED items so cancelled turns never leak stale steers
    const cancelSess = "sess-cancel-cleanup";
    const cancelToken = coordinator.mintSessionHookToken(cancelSess);
    coordinator.enqueueSteer(cancelSess, {
      steerId: "cancel-s1",
      text: "Leased on agy before user hits Stop/Cancel.",
    });
    await runSteerHookAsync({
      args: [
        "--cli",
        "agy",
        "--event",
        "PreToolUse",
        "--ogbs-session",
        cancelSess,
        "--token",
        cancelToken,
        "--drain-url",
        drainServer.drainUrl,
      ],
      stdin: JSON.stringify({ toolCall: { name: "mcp_ogbs_Shell", args: {} } }),
    });
    coordinator.enqueueSteer(cancelSess, {
      steerId: "cancel-s2",
      text: "Still pending when user hits Stop/Cancel.",
    });
    assert.equal(coordinator.hasPendingOrLeasedSteer(cancelSess), true);

    const clearedCount = coordinator.cancelTurn(cancelSess);
    assert.equal(clearedCount, 2);
    assert.equal(coordinator.hasPendingOrLeasedSteer(cancelSess), false);

    // Subsequent hooks see clean empty queue (`{}`)
    assert.deepEqual(
      (
        await runSteerHookAsync({
          args: [
            "--cli",
            "agy",
            "--event",
            "PreInvocation",
            "--ogbs-session",
            cancelSess,
            "--token",
            cancelToken,
            "--drain-url",
            drainServer.drainUrl,
          ],
          stdin: JSON.stringify({ invocationNum: 1 }),
        })
      ).json,
      {},
    );
  });

  it("6. launches unmodified real Grok Bot 1.17.0 desktop client on isolated Xvfb (:108..:145) displaying a live AcpSteerCoordinator mid-turn hook-steered 1:1 conversation and captures m4-t1-grokbot-117-hook-steer.png", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const ADMIN_PASSWORD = "m4-t1-e2e-password";
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m4-t1-ui-"));
    const mockOpenAI = await startLocalMockOpenAIServer();
    let service: RunningOpenGrokBotService | undefined;

    try {
      const cfg = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: path.join(tmpRoot, "service-data"),
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: mockOpenAI.baseUrl,
        OPENAI_API_KEY: "sk-m4-t1-live",
        OPENAI_MODEL: "gpt-4.1",
      });

      service = await bootOpenGrokBotService(cfg, {
        userComputerHeartbeatMs: 200,
        watchOptions: { heartbeatIntervalMs: 350 },
        hostOptions: { transcriptPublishDebounceMs: 12 },
      });

      const baseUrl = service.listenUrl;
      const ownerToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);

      const ensureMain = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
        {},
        ownerToken,
      );
      assert.equal(ensureMain.status, 200);

      // Seed companion 1:1 conversations so Grok Bot 1.17.0 renders the standard vertical conversation sidebar
      for (const companionName of [
        "Claude Code ACP Hook Policy",
        "Codex CLI Sandbox Guard",
        "Antigravity PreInvocation Bridge",
        "Cursor Agent MCP Allowlist",
        "Remote Sand-Box Worker Pool",
      ]) {
        const res = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { name: companionName },
          ownerToken,
        );
        assert.equal(res.status, 200);
        await sleep(15);
      }

      // Create our primary 1:1 showcase Bot conversation & pin as Main Bot (orange star + 1:1 single colored avatar)
      const createShowcase = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "ACP Hook & Steer Coordinator" },
        ownerToken,
      );
      assert.equal(createShowcase.status, 200);
      const showcaseAgentId = String(
        createShowcase.data.agent.agentId || createShowcase.data.agent.id,
      );

      const setMainRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: showcaseAgentId },
        ownerToken,
      );
      assert.equal(setMainRes.status, 200);

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
        { pinnedAgents: { agentIds: [] }, hasSeenOnboarding: true },
        ownerToken,
      );

      const watch = await openWatchTranscriptsStream(baseUrl, ownerToken, {
        cursors: [{ agentId: showcaseAgentId, generation: 0, afterUpdatedSeq: "0" }],
        includeUnlistedAgents: true,
      });

      const liveAcpSessionId = `acp-sess-${showcaseAgentId}`;
      const liveHookToken = coordinator.mintSessionHookToken(liveAcpSessionId);

      try {
        // Turn 1: Baseline Phase-1 Fail-Closed verification conversation turn
        mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
          if (captured.body.messages.at(-1)?.role === "tool") {
            writeStopSse(res);
            return;
          }
          const sendTool =
            (captured.body.tools ?? []).find((t) => t.function.name === "SendMessage")?.function
              .name ?? "SendMessage";
          await streamSendMessageSse(res, {
            callId: "call_m4t1_turn1",
            toolName: sendTool,
            content:
              "Phase 1 local allowlist active across Claude Code, Codex CLI, Antigravity (`call_mcp_tool`), and Cursor (`MCP:*`). Non-`ogbs` host tools exit `0` with explicit JSON `deny` before any network call.",
            chunks: 5,
            chunkDelayMs: 6,
          });
        });

        const t1Nonce = `m4_t1_turn1_${crypto.randomUUID().slice(0, 8)}`;
        const sendT1 = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: showcaseAgentId,
            messageId: t1Nonce,
            text: "Verify Phase 1 fail-closed hook status across our four ACP CLI targets before running the release checks.",
          },
          ownerToken,
        );
        assert.equal(sendT1.status, 200);

        await waitFor(
          () =>
            watch.frames.some(
              (f) =>
                f.caseName === "agentState" &&
                !f.raw?.snapshot &&
                (f.raw?.live ?? []).some(
                  (ls: any) =>
                    ls.agentId === showcaseAgentId &&
                    ls.isRunning === false &&
                    ls.lastTurnSettlement?.clientNonce === t1Nonce,
                ),
            ),
          10_000,
          25,
          "Turn 1 settled",
        );

        // Turn 2: Active turn interrupted mid-flight by a live user steer coordinated through `AcpSteerCoordinator` + `bin/ogbs-steer-hook.mjs`!
        let stepCounter = 0;
        let releaseStep1Hold: (() => void) | undefined;
        const step1Gate = new Promise<void>((resolve) => {
          releaseStep1Hold = resolve;
        });
        let notifyStep1Running: (() => void) | undefined;
        const step1RunningPromise = new Promise<void>((resolve) => {
          notifyStep1Running = resolve;
        });
        let verifiedLiveSubprocessHookBatch = false;

        mockOpenAI.setAgentTurnHandler(async (captured, _req, res) => {
          const sendTool =
            (captured.body.tools ?? []).find((t) => t.function.name === "SendMessage")?.function
              .name ?? "SendMessage";

          stepCounter += 1;
          if (stepCounter === 1) {
            const step1Args = JSON.stringify({
              type: "text",
              content:
                "Preparing workspace checks and queuing staging DB reset + full verification batch...",
            });
            const half = Math.floor(step1Args.length / 2);

            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache",
            });
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-m4t1-s1",
                model: "gpt-4.1",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_m4t1_turn2_step1",
                          type: "function",
                          function: { name: sendTool, arguments: step1Args.slice(0, half) },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            );

            // Hold Step 1 SSE mid-flight while the user dispatches the mid-turn steer RPC!
            notifyStep1Running?.();
            await Promise.race([step1Gate, sleep(5_000)]);

            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-m4t1-s1",
                model: "gpt-4.1",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [{ index: 0, function: { arguments: step1Args.slice(half) } }],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: { prompt_tokens: 280, completion_tokens: 34, total_tokens: 314 },
              })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          if (stepCounter === 2) {
            // Step 2 (post-steer): Execute real `ogbs-steer-hook.mjs` subprocess calls against `/internal/acp-steer/drain`
            // for the stale mutating batch `[MCP:Shell, MCP:Write]`, advance `step_epoch` via `afterAgentResponse`, and verify post-epoch `MCP:Shell` proceeds!
            const hookDeny1 = (
              await runSteerHookAsync({
                args: [
                  "--cli",
                  "cursor",
                  "--event",
                  "preToolUse",
                  "--ogbs-session",
                  liveAcpSessionId,
                  "--token",
                  liveHookToken,
                  "--drain-url",
                  drainServer.drainUrl,
                  "--steering-enabled",
                  "true",
                ],
                stdin: JSON.stringify({ tool_name: "MCP:Shell" }),
              })
            ).json;
            const hookDeny2 = (
              await runSteerHookAsync({
                args: [
                  "--cli",
                  "cursor",
                  "--event",
                  "preToolUse",
                  "--ogbs-session",
                  liveAcpSessionId,
                  "--token",
                  liveHookToken,
                  "--drain-url",
                  drainServer.drainUrl,
                  "--steering-enabled",
                  "true",
                ],
                stdin: JSON.stringify({ tool_name: "MCP:Write" }),
              })
            ).json;
            assert.equal(hookDeny1.permission, "deny");
            assert.ok(String(hookDeny1.agent_message).includes("<user_query>"));
            assert.equal(hookDeny2.permission, "deny");
            assert.equal(hookDeny2.agent_message, SHORT_SAME_EPOCH_SKIP_NOTICE);

            const epochAdvance = (
              await runSteerHookAsync({
                args: [
                  "--cli",
                  "cursor",
                  "--event",
                  "afterAgentResponse",
                  "--ogbs-session",
                  liveAcpSessionId,
                  "--token",
                  liveHookToken,
                  "--drain-url",
                  drainServer.drainUrl,
                  "--steering-enabled",
                  "true",
                ],
                stdin: "{}",
              })
            ).json;
            assert.deepEqual(epochAdvance, {});

            const postEpochAllow = (
              await runSteerHookAsync({
                args: [
                  "--cli",
                  "cursor",
                  "--event",
                  "preToolUse",
                  "--ogbs-session",
                  liveAcpSessionId,
                  "--token",
                  liveHookToken,
                  "--drain-url",
                  drainServer.drainUrl,
                  "--steering-enabled",
                  "true",
                ],
                stdin: JSON.stringify({ tool_name: "MCP:Shell" }),
              })
            ).json;
            assert.deepEqual(postEpochAllow, {});
            verifiedLiveSubprocessHookBatch = true;

            await streamSendMessageSse(res, {
              callId: "call_m4t1_turn2_step2",
              toolName: sendTool,
              content:
                "Understood — `preToolUse` (`step_epoch` 0 lease) denied the stale `MCP:Shell` and `MCP:Write` staging reset batch before execution. Advanced to `step_epoch` 1 after response acknowledgement and ran read-only `tsc --noEmit` cleanly with 0 errors.",
              chunks: 6,
              chunkDelayMs: 6,
            });
            return;
          }

          writeStopSse(res);
        });

        const t2InitNonce = `m4_t1_turn2_init_${crypto.randomUUID().slice(0, 8)}`;
        const sendT2Init = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: showcaseAgentId,
            messageId: t2InitNonce,
            text: "Run the staging DB reset script and execute the release verification suite.",
          },
          ownerToken,
        );
        assert.equal(sendT2Init.status, 200);

        await step1RunningPromise;

        // Dispatch live mid-turn user steer & enqueue into `AcpSteerCoordinator` simultaneously!
        const steerText =
          "Hold on — skip the staging DB reset! Only run read-only tsc --noEmit and confirm the step_epoch lease transition.";
        const t2SteerNonce = `m4_t1_turn2_steer_${crypto.randomUUID().slice(0, 8)}`;
        coordinator.enqueueSteer(liveAcpSessionId, {
          steerId: t2SteerNonce,
          messageId: t2SteerNonce,
          text: steerText,
        });

        const sendSteerRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: showcaseAgentId,
            messageId: t2SteerNonce,
            text: steerText,
          },
          ownerToken,
        );
        assert.equal(sendSteerRes.status, 200);

        await waitFor(
          () =>
            watch.frames.some(
              (f) =>
                f.caseName === "rows" &&
                f.raw?.agentId === showcaseAgentId &&
                (f.entries ?? []).some((e) => e.bodyJson?.clientNonce === t2SteerNonce),
            ),
          4_000,
          20,
          "mid-turn steer user bubble echoed on WatchGrokBotTranscripts",
        );

        releaseStep1Hold?.();

        await waitFor(
          async () => {
            const list = await callConnectJson(
              baseUrl,
              "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
              { agentId: showcaseAgentId, limit: 30 },
              ownerToken,
            );
            return (list.data.entries ?? []).some((e: any) => {
              const b = decodeBase64JsonBody(e.body);
              return (
                b.kind === "send-message" &&
                b.streaming === false &&
                String((b.message as any)?.content ?? "").includes(
                  "denied the stale `MCP:Shell` and `MCP:Write` staging reset batch",
                )
              );
            });
          },
          12_000,
          30,
          "Steered Step 2 response settled in transcript ledger",
        );

        assert.equal(verifiedLiveSubprocessHookBatch, true);
        assert.equal(
          coordinator.getSessionSnapshot(liveAcpSessionId).items[0]?.status,
          "COMMITTED",
        );
      } finally {
        await watch.close();
      }

      // Verify showcase conversation sits at vertical sidebar row 0
      const rosterRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        ownerToken,
      );
      assert.equal(rosterRes.status, 200);
      const sortedIds = [...(rosterRes.data.agents ?? [])]
        .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
        .map((a: any) => String(a.agentId || a.id));
      assert.ok(sortedIds.length >= 6, `Expected >= 6 sidebar rows, got ${sortedIds.length}`);
      assert.equal(sortedIds[0], showcaseAgentId, "Showcase agent must sit at sidebar row 0");

      // Launch unmodified real Grok Bot 1.17.0 desktop client strictly inside M4-T1 Xvfb range :108..:145!
      const displayNum = findFreeDisplay(108, 145);
      assert.ok(
        displayNum >= 108 && displayNum <= 145,
        `M4-T1 Xvfb display :${displayNum} must strictly stay within 108..145`,
      );
      const display = `:${displayNum}`;
      const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m4t1-${displayNum}-`);
      fs.mkdirSync(path.dirname(SCREENSHOT_HOOK_STEER), { recursive: true });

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
          18_000,
          180,
          "Grok Bot 1.17.0 visible X11 window",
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
          return fs
            .readFileSync(browserUrlsLog, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .find((l) => l.includes("/loginDeepControl"));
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
            await sleep(280);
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
              await sleep(320);
            }
          }
        }

        await waitFor(
          () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
          12_000,
          120,
          `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 260)})`,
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

        await sleep(1900);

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

        await sleep(400);

        // Click row 0 (`ACP Hook & Steer Coordinator`) in the vertical sidebar
        execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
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
            SCREENSHOT_HOOK_STEER,
          ],
          { stdio: "inherit" },
        );

        assert.equal(fs.existsSync(SCREENSHOT_HOOK_STEER), true);
        const shotStat = fs.statSync(SCREENSHOT_HOOK_STEER);
        assert.ok(
          shotStat.size > 40 * 1024,
          `Expected real Grok Bot 1.17.0 UI screenshot > 40KB, got ${shotStat.size} bytes`,
        );

        const unexpected5xx = service.httpServer
          .getRecordedRequests()
          .slice(recordedOffset)
          .filter((r) => r.statusCode >= 500);
        assert.deepEqual(
          unexpected5xx,
          [],
          `Real Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
        );
      } finally {
        killProcessGroupSafe(grokProc?.pid, "SIGKILL");
        if (xvfb?.pid) {
          try {
            process.kill(xvfb.pid, "SIGTERM");
          } catch {}
          await sleep(120);
          try {
            process.kill(xvfb.pid, "SIGKILL");
          } catch {}
        }
        try {
          fs.rmSync(clientTmp, { recursive: true, force: true });
        } catch {}
      }
    } finally {
      if (service) {
        await service.shutdown();
      }
      await mockOpenAI.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
