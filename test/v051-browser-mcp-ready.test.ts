import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BinaryReader, BinaryWriter, Value, WireType } from "@bufbuild/protobuf";

import {
  E4C9FC7_BROWSER_DRIVER_BOX_PATH,
  EXEC_PEER_TOKEN_HEADER,
  RemoteWorkerSandBox,
  SAND_BOX_DISPLAY_HEADER,
  SAND_BOX_WINDOW_OWNER_HEADER,
} from "../src/ogbs/box/remote-worker-sand-box.ts";
import {
  WorkerPoolRegistry,
  normalizeWorkerEndpoint,
  type WorkerEndpoint,
} from "../src/ogbs/box/worker-pool-registry.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  BUILTIN_MANAGED_SKILLS,
  GROK_BOT_BUILTIN_SKILL_IDS,
  getManagedSkillFilePath,
  getManagedSkillsDir,
  readManagedSkillsCache,
} from "../src/ogbs/host/managed-builtin-skills.ts";
import { bootOpenSandHost } from "../src/ogbs/host/open-extension-registry.ts";
import {
  createBuiltinWebFetchService,
  createOpenHostInference,
  resolveOpenHostSessionModelId,
} from "../src/ogbs/inference/open-host-inference.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import {
  AgentV1_McpArgs,
  AgentV1_McpResult,
  AgentV1_McpToolDefinition,
} from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 50,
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

async function allocateFreeHighPorts(count: number): Promise<number[]> {
  const chosen: number[] = [];
  const used = new Set<number>();
  for (let attempt = 0; attempt < 400 && chosen.length < count; attempt++) {
    const candidate = 24600 + Math.floor(Math.random() * 5100);
    if (RESERVED_HOST_PORTS.has(candidate) || used.has(candidate)) {
      continue;
    }
    const free = await new Promise<boolean>((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.listen(candidate, "127.0.0.1", () => {
        srv.close(() => resolve(true));
      });
    });
    if (free) {
      used.add(candidate);
      chosen.push(candidate);
    }
  }
  if (chosen.length < count) {
    throw new Error(`Failed to allocate ${count} unreserved high loopback ports`);
  }
  return chosen;
}

function extractMcpResultText(mcpRes: any): string {
  if (!mcpRes || mcpRes?.result?.case !== "success") {
    return JSON.stringify(mcpRes);
  }
  const content: any[] = Array.isArray(mcpRes.result.value?.content)
    ? mcpRes.result.value.content
    : [];
  return content
    .map((item) => {
      if (item?.content?.case === "text") {
        return String(item.content.value?.text ?? "");
      }
      if (typeof item?.text?.text === "string") {
        return item.text.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function writeToolCallSse(
  res: http.ServerResponse,
  toolCallId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
  modelName = "openai/gpt-6.2-sol",
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const frames = [
    {
      id: `chatcmpl-${toolCallId}`,
      object: "chat.completion.chunk",
      model: modelName,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: toolCallId,
                type: "function",
                function: {
                  name: toolName,
                  arguments: JSON.stringify(argsObj),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: `chatcmpl-${toolCallId}`,
      object: "chat.completion.chunk",
      model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
    },
  ];
  for (const f of frames) {
    res.write(`data: ${JSON.stringify(f)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeStopSse(
  res: http.ServerResponse,
  content: string,
  modelName = "openai/gpt-6.2-sol",
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const frames = [
    {
      id: `chatcmpl-${crypto.randomUUID().slice(0, 10)}`,
      object: "chat.completion.chunk",
      model: modelName,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id: `chatcmpl-${crypto.randomUUID().slice(0, 10)}`,
      object: "chat.completion.chunk",
      model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
    },
  ];
  for (const f of frames) {
    res.write(`data: ${JSON.stringify(f)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

async function callConnectJson(
  baseUrl: string,
  rpcPath: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try {
    data = text.length > 0 ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  return { status: res.status, data };
}

async function loginModeAPkce(baseUrl: string, adminPassword: string): Promise<string> {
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
    body: JSON.stringify({
      uuid,
      challenge,
      password: adminPassword,
      action: "approve",
    }),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const pollJson = (await pollRes.json()) as { accessToken: string };
  return pollJson.accessToken;
}

// ============================================================================
// ConnectRPC Wire Helpers for Multi-Worker Mock Sandbox Daemons
// ============================================================================

const EXEC_SERVER_META_FIELDS = new Set<number>([1, 15, 19, 55, 57]);

function wrapConnectFrame(flag: number, payload: Uint8Array): Buffer {
  const buf = Buffer.alloc(5 + payload.byteLength);
  buf[0] = flag;
  buf.writeUInt32BE(payload.byteLength, 1);
  Buffer.from(payload).copy(buf, 5);
  return buf;
}

function wrapExecClientElement(id: number, fieldNo: number, innerBytes: Uint8Array): Buffer {
  const clientMsg = new BinaryWriter();
  clientMsg.tag(1, WireType.Varint).uint32(id);
  clientMsg.tag(fieldNo, WireType.LengthDelimited).bytes(innerBytes);

  const streamEl = new BinaryWriter();
  streamEl.tag(1, WireType.LengthDelimited).bytes(clientMsg.finish());
  return wrapConnectFrame(0x00, streamEl.finish());
}

function decodeExecServerEnvelope(raw: Buffer): {
  id: number;
  caseFieldNo: number;
  payload: Uint8Array;
} {
  const msgLen = raw.readUInt32BE(1);
  const msgBytes = raw.subarray(5, 5 + msgLen);
  const reader = new BinaryReader(msgBytes);
  let id = 0;
  let caseFieldNo = 0;
  let payload: Uint8Array = new Uint8Array(0);
  while (reader.pos < reader.len) {
    const [fieldNo, wireType] = reader.tag();
    if (fieldNo === 1 && wireType === WireType.Varint) {
      id = reader.uint32();
    } else if (!EXEC_SERVER_META_FIELDS.has(fieldNo) && wireType === WireType.LengthDelimited) {
      caseFieldNo = fieldNo;
      payload = reader.bytes();
    } else {
      reader.skip(wireType);
    }
  }
  return { id, caseFieldNo, payload };
}

function decodeShellArgs(bytes: Uint8Array): {
  command: string;
  workingDirectory: string;
  toolCallId: string;
} {
  const r = new BinaryReader(bytes);
  let command = "";
  let workingDirectory = "";
  let toolCallId = "";
  while (r.pos < r.len) {
    const [fieldNo, wireType] = r.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) command = r.string();
    else if (fieldNo === 2 && wireType === WireType.LengthDelimited) workingDirectory = r.string();
    else if (fieldNo === 4 && wireType === WireType.LengthDelimited) toolCallId = r.string();
    else r.skip(wireType);
  }
  return { command, workingDirectory, toolCallId };
}

function encodeShellSuccess(
  command: string,
  workingDirectory: string,
  exitCode: number,
  stdout: string,
  stderr = "",
): Uint8Array {
  const inner = new BinaryWriter();
  inner.tag(1, WireType.LengthDelimited).string(command);
  inner.tag(2, WireType.LengthDelimited).string(workingDirectory);
  inner.tag(3, WireType.Varint).int32(exitCode);
  inner.tag(4, WireType.LengthDelimited).string("");
  inner.tag(5, WireType.LengthDelimited).string(stdout);
  inner.tag(6, WireType.LengthDelimited).string(stderr);

  const res = new BinaryWriter();
  res.tag(1, WireType.LengthDelimited).bytes(inner.finish());
  return res.finish();
}

function decodeReadArgs(bytes: Uint8Array): { path: string } {
  const r = new BinaryReader(bytes);
  let p = "";
  while (r.pos < r.len) {
    const [fieldNo, wireType] = r.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) p = r.string();
    else r.skip(wireType);
  }
  return { path: p };
}

function encodeReadResult(filePath: string, content: Buffer | undefined): Uint8Array {
  const res = new BinaryWriter();
  if (!content) {
    const nf = new BinaryWriter();
    nf.tag(1, WireType.LengthDelimited).string(filePath);
    res.tag(3, WireType.LengthDelimited).bytes(nf.finish());
    return res.finish();
  }
  const ok = new BinaryWriter();
  ok.tag(1, WireType.LengthDelimited).string(filePath);
  ok.tag(2, WireType.LengthDelimited).string(content.toString("utf8"));
  ok.tag(3, WireType.Varint).int32(1);
  ok.tag(4, WireType.Varint).int64(content.byteLength);
  ok.tag(5, WireType.Varint).bool(false);
  ok.tag(7, WireType.LengthDelimited).bytes(content);
  res.tag(1, WireType.LengthDelimited).bytes(ok.finish());
  return res.finish();
}

function encodeLsResult(dirPath: string, fileNames: string[]): Uint8Array {
  const node = new BinaryWriter();
  node.tag(1, WireType.LengthDelimited).string(dirPath);
  for (const name of fileNames) {
    const fileW = new BinaryWriter();
    fileW.tag(1, WireType.LengthDelimited).string(name);
    node.tag(3, WireType.LengthDelimited).bytes(fileW.finish());
  }
  const ok = new BinaryWriter();
  ok.tag(1, WireType.LengthDelimited).bytes(node.finish());
  const res = new BinaryWriter();
  res.tag(1, WireType.LengthDelimited).bytes(ok.finish());
  return res.finish();
}

function decodeLoadMcpServersRequest(bytes: Uint8Array): {
  mcpConfigJson: string;
  removeMissing: boolean;
} {
  const r = new BinaryReader(bytes);
  let mcpConfigJson = "";
  let removeMissing = false;
  while (r.pos < r.len) {
    const [fieldNo, wireType] = r.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) mcpConfigJson = r.string();
    else if (fieldNo === 2 && wireType === WireType.Varint) removeMissing = r.bool();
    else r.skip(wireType);
  }
  return { mcpConfigJson, removeMissing };
}

function decodeMcpStateExecArgs(bytes: Uint8Array): {
  serverIdentifiers: string[];
  kickOnly: boolean;
} {
  const r = new BinaryReader(bytes);
  const serverIdentifiers: string[] = [];
  let kickOnly = false;
  while (r.pos < r.len) {
    const [fieldNo, wireType] = r.tag();
    if (fieldNo === 1 && wireType === WireType.LengthDelimited) {
      serverIdentifiers.push(r.string());
    } else if (fieldNo === 2 && wireType === WireType.Varint) {
      kickOnly = r.bool();
    } else {
      r.skip(wireType);
    }
  }
  return { serverIdentifiers, kickOnly };
}

function encodeMcpStateExecSuccess(
  servers: Array<{
    serverIdentifier: string;
    status: string;
    tools: Array<{
      toolName: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;
  }>,
): Uint8Array {
  const successW = new BinaryWriter();
  for (const srv of servers) {
    const srvW = new BinaryWriter();
    srvW.tag(1, WireType.LengthDelimited).string(srv.serverIdentifier);
    srvW.tag(2, WireType.LengthDelimited).string(srv.serverIdentifier);
    for (const tool of srv.tools) {
      const toolDef = new AgentV1_McpToolDefinition({
        name: `${srv.serverIdentifier}-${tool.toolName}`,
        providerIdentifier: srv.serverIdentifier,
        toolName: tool.toolName,
        description: tool.description,
        inputSchema: Value.fromJson(tool.inputSchema as any) as any,
      });
      srvW.tag(5, WireType.LengthDelimited).bytes(toolDef.toBinary());
    }
    srvW.tag(7, WireType.LengthDelimited).string(srv.status);
    successW.tag(1, WireType.LengthDelimited).bytes(srvW.finish());
  }

  const outer = new BinaryWriter();
  outer.tag(1, WireType.LengthDelimited).bytes(successW.finish());
  return outer.finish();
}

interface MockAsyncPlaywrightWorker {
  worker: WorkerEndpoint;
  loadedConfigs: Array<Record<string, unknown>>;
  executedBrowserCalls: Array<{
    providerIdentifier: string;
    toolName: string;
    args: Record<string, unknown>;
  }>;
  probeDirectories: string[];
  close(): Promise<void>;
}

async function startMockAsyncPlaywrightWorker(opts: {
  workerId: string;
  reconcileDelayMs: number;
}): Promise<MockAsyncPlaywrightWorker> {
  const execToken = `tok-${opts.workerId}`;
  const execPeerToken = `peer-${opts.workerId}`;
  const windowTokens = new Map<number, string>();
  const registeredServers = new Map<string, Record<string, unknown>>();
  const loadedConfigs: Array<Record<string, unknown>> = [];
  const executedBrowserCalls: Array<{
    providerIdentifier: string;
    toolName: string;
    args: Record<string, unknown>;
  }> = [];
  const probeDirectories: string[] = [];
  let driverUploaded = false;

  const handleRequest = (
    surface: "exec-1337" | "router-1339",
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const rawBody = Buffer.concat(chunks);
        if (req.headers.authorization !== `Bearer ${execToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unauthenticated", message: "bad bearer" }));
          return;
        }
        if (req.headers[EXEC_PEER_TOKEN_HEADER] !== execPeerToken) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unauthenticated", message: "bad peer token" }));
          return;
        }
        if (surface === "router-1339") {
          const disp = Number.parseInt(String(req.headers[SAND_BOX_DISPLAY_HEADER] ?? "1"), 10);
          if (disp >= 2) {
            const expected = windowTokens.get(disp);
            if (!expected || req.headers[SAND_BOX_WINDOW_OWNER_HEADER] !== expected) {
              res.writeHead(403, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  code: "permission_denied",
                  message: `sand-window-router: forbidden (display :${disp} owner-token mismatch)`,
                }),
              );
              return;
            }
          }
        }

        const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

        if (
          urlPath === "/agent.v1.ControlService/Ping" ||
          urlPath === "/agent.v1.ControlService/ApplyEnvironment"
        ) {
          res.writeHead(200, { "content-type": "application/proto" });
          res.end(Buffer.alloc(0));
          return;
        }

        if (urlPath === "/agent.v1.ControlService/LoadMcpServers") {
          await sleep(opts.reconcileDelayMs);
          const decoded = decodeLoadMcpServersRequest(rawBody);
          let parsedServers: Record<string, Record<string, unknown>> = {};
          try {
            const parsed = JSON.parse(decoded.mcpConfigJson) as {
              mcpServers?: Record<string, Record<string, unknown>>;
            };
            parsedServers = parsed.mcpServers ?? {};
          } catch {}
          loadedConfigs.push(parsedServers);
          if (decoded.removeMissing) {
            registeredServers.clear();
          }
          for (const [k, v] of Object.entries(parsedServers)) {
            registeredServers.set(k, v);
          }
          const respW = new BinaryWriter();
          for (const name of registeredServers.keys()) {
            respW.tag(1, WireType.LengthDelimited).string(name);
          }
          res.writeHead(200, { "content-type": "application/proto" });
          res.end(Buffer.from(respW.finish()));
          return;
        }

        if (urlPath === "/agent.v1.ExecService/Exec") {
          const env = decodeExecServerEnvelope(rawBody);
          res.writeHead(200, { "content-type": "application/connect+proto" });
          const endTrailer = wrapConnectFrame(0x02, Buffer.from("{}", "utf8"));

          if (env.caseFieldNo === 2) {
            const sh = decodeShellArgs(env.payload);
            let stdout = "";
            if (
              sh.toolCallId === "ogbs-bootstrap-browser-driver" ||
              sh.command.includes("OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER")
            ) {
              driverUploaded = true;
            } else if (sh.command.includes("/usr/local/bin/start-window")) {
              await sleep(opts.reconcileDelayMs);
              const m = sh.command.match(
                /\/usr\/local\/bin\/start-window\s+(\d+)(?:\s+([A-Za-z0-9_-]+))?/,
              );
              if (m) {
                const winIdx = Number.parseInt(m[1]!, 10);
                windowTokens.set(winIdx, m[2] ?? `tok-win-${winIdx}`);
              }
            } else if (sh.toolCallId.startsWith("ogbs-bind-window-token-")) {
              const mWin = sh.toolCallId.match(/^ogbs-bind-window-token-(\d+)$/);
              const mTok = sh.command.match(/printf '%s' '([^']+)'/);
              if (mWin && mTok) {
                windowTokens.set(Number.parseInt(mWin[1]!, 10), mTok[1]!);
              }
            } else if (sh.command.includes("/usr/local/bin/stop-window")) {
              const m = sh.command.match(/\/usr\/local\/bin\/stop-window\s+(\d+)/);
              if (m) {
                windowTokens.delete(Number.parseInt(m[1]!, 10));
              }
            } else if (sh.toolCallId === "sand-window-owner-check") {
              const mDisp = sh.command.match(/\/tmp\/sand-window-tokens\.d\/(\d+)/);
              const mExpected = sh.command.match(/\[ "\$t" = "([^"]+)" \]/);
              const ok =
                mDisp && mExpected
                  ? windowTokens.get(Number.parseInt(mDisp[1]!, 10)) === mExpected[1]
                  : true;
              const bytes = encodeShellSuccess(
                sh.command,
                sh.workingDirectory,
                ok ? 0 : 1,
                "",
                "",
              );
              res.end(Buffer.concat([wrapExecClientElement(env.id, 2, bytes), endTrailer]));
              return;
            } else if (
              sh.toolCallId.startsWith("playwright-mcp-probe-") ||
              sh.command.includes("command -v playwright-mcp")
            ) {
              probeDirectories.push(sh.workingDirectory);
              stdout = "present 1000 22965cc\n";
            }
            const bytes = encodeShellSuccess(sh.command, sh.workingDirectory, 0, stdout, "");
            res.end(Buffer.concat([wrapExecClientElement(env.id, 2, bytes), endTrailer]));
            return;
          }

          if (env.caseFieldNo === 7 || env.caseFieldNo === 29) {
            const resultFieldNo = env.caseFieldNo === 29 ? 29 : 7;
            const rd = decodeReadArgs(env.payload);
            const mTok = rd.path.match(/^\/tmp\/sand-window-tokens\.d\/(\d+)$/);
            let content: Buffer | undefined;
            if (mTok) {
              const tok = windowTokens.get(Number.parseInt(mTok[1]!, 10));
              if (tok) content = Buffer.from(`${tok}\n`, "utf8");
            } else if (rd.path === E4C9FC7_BROWSER_DRIVER_BOX_PATH && driverUploaded) {
              content = Buffer.from("// driver ready\n", "utf8");
            }
            res.end(
              Buffer.concat([
                wrapExecClientElement(env.id, resultFieldNo, encodeReadResult(rd.path, content)),
                endTrailer,
              ]),
            );
            return;
          }

          if (env.caseFieldNo === 8) {
            const names = [...windowTokens.keys()].map(String);
            res.end(
              Buffer.concat([
                wrapExecClientElement(
                  env.id,
                  8,
                  encodeLsResult("/tmp/sand-window-tokens.d", names),
                ),
                endTrailer,
              ]),
            );
            return;
          }

          if (env.caseFieldNo === 36) {
            const stateReq = decodeMcpStateExecArgs(env.payload);
            if (!stateReq.kickOnly) {
              await sleep(opts.reconcileDelayMs);
            }
            const filter =
              stateReq.serverIdentifiers.length > 0
                ? new Set(stateReq.serverIdentifiers)
                : undefined;
            const servers = [...registeredServers.keys()]
              .filter((sid) => !filter || filter.has(sid))
              .map((sid) => ({
                serverIdentifier: sid,
                status: stateReq.kickOnly ? "loading" : "connected",
                tools: stateReq.kickOnly
                  ? []
                  : [
                      {
                        toolName: "browser_navigate",
                        description: "Navigate to a URL",
                        inputSchema: {
                          type: "object",
                          properties: { url: { type: "string" } },
                          required: ["url"],
                        },
                      },
                      {
                        toolName: "browser_snapshot",
                        description: "Capture accessibility snapshot of the current page",
                        inputSchema: { type: "object", properties: {} },
                      },
                      {
                        toolName: "browser_click",
                        description: "Click an element on the page",
                        inputSchema: {
                          type: "object",
                          properties: { element: { type: "string" }, ref: { type: "string" } },
                          required: ["element", "ref"],
                        },
                      },
                    ],
              }));
            res.end(
              Buffer.concat([
                wrapExecClientElement(env.id, 36, encodeMcpStateExecSuccess(servers)),
                endTrailer,
              ]),
            );
            return;
          }

          if (env.caseFieldNo === 11) {
            const mcpArgs = AgentV1_McpArgs.fromBinary(env.payload) as any;
            const providerId = String(
              mcpArgs.providerIdentifier || mcpArgs.serverIdentifier || "",
            );
            const toolName = String(mcpArgs.toolName || "");
            const plainArgs: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(mcpArgs.args ?? {})) {
              plainArgs[k] = typeof (v as any)?.toJson === "function" ? (v as any).toJson() : v;
            }
            executedBrowserCalls.push({
              providerIdentifier: providerId,
              toolName,
              args: plainArgs,
            });

            const mcpRes = !registeredServers.has(providerId)
              ? new AgentV1_McpResult({
                  result: {
                    case: "serverNotFound",
                    value: {
                      name: providerId,
                      availableServers: [...registeredServers.keys()],
                    } as any,
                  },
                })
              : new AgentV1_McpResult({
                  result: {
                    case: "success",
                    value: {
                      isError: false,
                      content: [
                        {
                          content: {
                            case: "text",
                            value: {
                              text: [
                                "### Page",
                                `- Page URL: ${String(plainArgs.url ?? "about:blank")}`,
                                `- Page Title: [${opts.workerId}] Ready Browser Title`,
                                "### Snapshot",
                                `- heading "${opts.workerId} DOM Snapshot Verified" [level=1]`,
                              ].join("\n"),
                            },
                          },
                        },
                      ],
                    } as any,
                  },
                });

            res.end(
              Buffer.concat([
                wrapExecClientElement(env.id, 11, mcpRes.toBinary()),
                endTrailer,
              ]),
            );
            return;
          }

          res.end(endTrailer);
          return;
        }

        res.writeHead(404);
        res.end();
      })();
    });
  };

  const listen = async (
    surface: "exec-1337" | "router-1339",
  ): Promise<{ server: http.Server; port: number }> => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const srv = http.createServer((req, res) => handleRequest(surface, req, res));
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve());
      });
      const port = (srv.address() as AddressInfo).port;
      if (RESERVED_HOST_PORTS.has(port)) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        continue;
      }
      return { server: srv, port };
    }
    throw new Error("Could not bind unreserved loopback port for mock worker");
  };

  const execSrv = await listen("exec-1337");
  const routerSrv = await listen("router-1339");

  const worker = normalizeWorkerEndpoint({
    workerId: opts.workerId,
    host: "127.0.0.1",
    execPort: execSrv.port,
    windowRouterPort: routerSrv.port,
    gatewayPort: 29991,
    vncPort: 26080,
    forkVncPort: 26081,
    execToken,
    execPeerToken,
    gatewayToken: "gw-unused",
    enabled: true,
    healthy: true,
  });

  return {
    worker,
    loadedConfigs,
    executedBrowserCalls,
    probeDirectories,
    close: async () => {
      execSrv.server.closeAllConnections?.();
      routerSrv.server.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolve) => execSrv.server.close(() => resolve())),
        new Promise<void>((resolve) => routerSrv.server.close(() => resolve())),
      ]);
    },
  };
}

// ============================================================================
// Suite 1: 1:1 Official Built-in Managed Skills (`box-desktop`), `Read`, & Parent MCP Parity
// ============================================================================

describe("V051-F5B.1 — Built-in Cursor-managed skills 1:1 readiness, Read(box-desktop), & official Parent Bot MCP parity", () => {
  let tempDir: string;
  let workerAlpha: MockAsyncPlaywrightWorker;
  let workerBeta: MockAsyncPlaywrightWorker;
  let mockOpenAiServer: http.Server | undefined;
  let mockOpenAiPort = 0;
  let openAiDispatcher:
    | ((body: any, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>)
    | undefined;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5b-skills-"));
    workerAlpha = await startMockAsyncPlaywrightWorker({
      workerId: "worker-alpha",
      reconcileDelayMs: 65,
    });
    workerBeta = await startMockAsyncPlaywrightWorker({
      workerId: "worker-beta",
      reconcileDelayMs: 65,
    });

    mockOpenAiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (openAiDispatcher) {
            await openAiDispatcher(parsed, req, res);
            return;
          }
          writeStopSse(res, "NONE");
        })();
      });
    });
    await new Promise<void>((resolve) => mockOpenAiServer!.listen(0, "127.0.0.1", () => resolve()));
    mockOpenAiPort = (mockOpenAiServer.address() as AddressInfo).port;
  });

  after(async () => {
    if (mockOpenAiServer) {
      mockOpenAiServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAiServer!.close(() => resolve()));
    }
    await workerAlpha?.close();
    await workerBeta?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("materializes all 17 GROK_BOT_BUILTIN_SKILL_IDS (led by box-desktop), succeeds on Parent Read across all 3 path roots, keeps GetMcpServerStatus 100% free of ogbs-box:/playwright-w<N>, and isolates multi-worker box Playwright routing", async () => {
    const [listenPort] = await allocateFreeHighPorts(1);
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "data"),
      LISTEN_PORT: String(listenPort),
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockOpenAiPort}/v1`,
      OPENAI_API_KEY: "sk-test-f5b-suite1",
      OPENAI_MODEL: "openai/gpt-6.2-sol",
    });

    const pool = new WorkerPoolRegistry(config, { inMemory: true });
    pool.registerWorker(workerAlpha.worker);
    pool.registerWorker(workerBeta.worker);
    pool.assignWorkerForUser(101, "bot-alpha");
    pool.assignWorkerForUser(202, "bot-beta");

    const booted = await bootOpenSandHost(config, { workerPool: pool });
    try {
      const scratchDir = path.resolve(config.cursorScratchDir);
      const managedDir = getManagedSkillsDir(scratchDir);
      const cache = readManagedSkillsCache(managedDir);
      assert.ok(cache, "managed-skills/cache.json must be materialized on bootOpenSandHost");
      assert.equal(
        cache.skills[0]?.id,
        GROK_BOT_BUILTIN_SKILL_IDS.boxDesktop,
        "box-desktop must be the first builtin managed skill",
      );

      const managedSetup = booted.extensions.api(portedCore.HostExtensions.ManagedSetup) as any;
      for (const builtinId of Object.values(GROK_BOT_BUILTIN_SKILL_IDS)) {
        assert.equal(
          fs.existsSync(getManagedSkillFilePath(managedDir, builtinId)),
          true,
          `Expected materialized SKILL.md for builtin "${builtinId}"`,
        );
        assert.equal(
          await managedSetup.ensureManagedSkill(builtinId),
          true,
          `ensureManagedSkill("${builtinId}") must return true`,
        );
      }
      assert.equal(await managedSetup.ensureManagedSkill("non-existent-skill-xyz"), false);
      assert.ok(BUILTIN_MANAGED_SKILLS.length >= 17);

      // Verify official Parent Bot MCP parity: `getTools`, `createStateExecutor`, `management.listInstalled`,
      // and `listDisplayServers` MUST NOT expose `playwright-w<N>` or `ogbs-box:playwright-w<N>`!
      const mcpApi = booted.extensions.api(portedCore.HostExtensions.Mcp) as any;
      const ctx = portedCore.createContext();

      const alphaParentMcpTools = await mcpApi.mcpForAgent("bot-alpha").getTools(ctx);
      assert.deepEqual(
        alphaParentMcpTools,
        [],
        "Official Parent Bot getTools() must exclude sandbox playwright-w<N> tools",
      );

      const stateRes = await mcpApi
        .mcpForAgent("bot-alpha")
        .createStateExecutor()
        .execute(ctx, { serverIdentifiers: [] });
      assert.equal(stateRes.result.case, "success");
      assert.equal(
        (stateRes.result.value.servers ?? []).length,
        0,
        "Official Parent Bot createStateExecutor() must exclude sandbox playwright-w<N> servers",
      );

      const installed = await mcpApi.management.listInstalled();
      assert.deepEqual(
        installed,
        [],
        "Official management.listInstalled() must return [] when no external connectors are installed",
      );

      const display = await mcpApi.listDisplayServers();
      assert.deepEqual(
        display?.servers ?? [],
        [],
        "Official listDisplayServers() must not leak playwright-w<N> or ogbs-box: connectors",
      );

      // Meanwhile, box-internal Playwright servers for `computerUse` ARE reconciled and isolated per worker!
      const boxServers = await mcpApi.listBoxServers(["playwright-w2"]);
      assert.equal(boxServers.length, 1);
      assert.equal(boxServers[0].serverIdentifier, "playwright-w2");
      assert.equal(boxServers[0].status, "connected");

      const alphaNavRes = await mcpApi.mcpForAgent("bot-alpha").callTool({
        server: "playwright-w2",
        toolName: "browser_navigate",
        arguments: { url: "http://127.0.0.1:18080/alpha" },
      });
      const betaNavRes = await mcpApi.mcpForAgent("bot-beta").callTool({
        server: "playwright-w2",
        toolName: "browser_navigate",
        arguments: { url: "http://127.0.0.1:18080/beta" },
      });
      assert.match(extractMcpResultText(alphaNavRes), /\[worker-alpha\] Ready Browser Title/);
      assert.match(extractMcpResultText(betaNavRes), /\[worker-beta\] Ready Browser Title/);
      assert.equal(workerAlpha.executedBrowserCalls.length, 1);
      assert.equal(workerBeta.executedBrowserCalls.length, 1);

      // Drive a real Parent Bot turn verifying:
      // 1) System prompt contains official `## The box desktop` + `box-desktop` pointer + `<agent_skills>`
      // 2) `Read` succeeds on `<scratchDir>/...`, `/home/box/agent-data/...`, AND `/home/box/sand-data/...`
      // 3) `GetMcpServerStatus` reports official `No MCP servers are installed` (zero `ogbs-box:`)
      const created = await booted.sandHost.transcript.createAgent(
        {
          name: "Suite1OfficialSkillBot",
          description: "Verifies official box-desktop Read and GetMcpServerStatus parity",
        },
        "user",
        {
          harness: "temporal",
          serverId: "srv-suite1-skill-bot",
          isIntroductionSuppressed: true,
          isKickstartRequested: false,
        },
      );
      const botId = created.agent.id;
      pool.bindAgentToUser(botId, 101);

      const scratchSkillPath = getManagedSkillFilePath(managedDir, "box-desktop");
      const agentDataSkillPath = "/home/box/agent-data/managed-skills/skills/box-desktop/SKILL.md";
      const sandDataSkillPath = "/home/box/sand-data/managed-skills/skills/box-desktop/SKILL.md";

      let capturedFirstPromptJson = "";
      const readOutputs: string[] = [];
      let mcpStatusOutput = "";

      const findToolMsg = (messages: any[], callId: string): string | undefined => {
        const found = messages.find((m) => m.role === "tool" && m.tool_call_id === callId);
        return found !== undefined ? String(found.content ?? "") : undefined;
      };

      openAiDispatcher = async (body, _req, res) => {
        const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
        const toolNames = tools.map((t) => String(t?.function?.name ?? ""));
        const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
        const msgJson = JSON.stringify(messages);
        if (toolNames.length === 0 || !msgJson.includes("AUDIT_BOX_DESKTOP_SKILL_NOW")) {
          writeStopSse(res, "NONE");
          return;
        }

        if (!capturedFirstPromptJson) {
          capturedFirstPromptJson = msgJson;
        }

        const outScratch = findToolMsg(messages, "call-s1-read-scratch");
        if (outScratch === undefined) {
          writeToolCallSse(res, "call-s1-read-scratch", "Read", { path: scratchSkillPath });
          return;
        }

        const outAgentData = findToolMsg(messages, "call-s1-read-agent-data");
        if (outAgentData === undefined) {
          writeToolCallSse(res, "call-s1-read-agent-data", "Read", { path: agentDataSkillPath });
          return;
        }

        const outSandData = findToolMsg(messages, "call-s1-read-sand-data");
        if (outSandData === undefined) {
          writeToolCallSse(res, "call-s1-read-sand-data", "Read", { path: sandDataSkillPath });
          return;
        }

        const outMcpStatus = findToolMsg(messages, "call-s1-mcp-status");
        if (outMcpStatus === undefined) {
          writeToolCallSse(res, "call-s1-mcp-status", "GetMcpServerStatus", {});
          return;
        }

        readOutputs.splice(0, readOutputs.length, outScratch, outAgentData, outSandData);
        mcpStatusOutput = outMcpStatus;

        const outSend = findToolMsg(messages, "call-s1-send");
        if (outSend === undefined) {
          const sendTool = toolNames.includes("SendToUser") ? "SendToUser" : "SendMessage";
          writeToolCallSse(res, "call-s1-send", sendTool, {
            type: "text",
            content: "box-desktop skill verified across all 3 paths.",
          });
          return;
        }

        writeStopSse(res, "Done.");
      };

      await booted.sandHost.transcript.sendPrompt(
        "AUDIT_BOX_DESKTOP_SKILL_NOW: check box-desktop skill and MCP status",
        {
          agentId: botId,
          clientNonce: "s1-nonce-1",
          awaitTurn: true,
        },
      );

      assert.match(capturedFirstPromptJson, /## The box desktop/);
      assert.match(
        capturedFirstPromptJson,
        /Read the Cursor-managed `box-desktop` skill first and follow it/,
      );
      assert.match(capturedFirstPromptJson, /managed-skills\/skills\/box-desktop\/SKILL\.md/);
      assert.doesNotMatch(capturedFirstPromptJson, /ogbs-box:/);

      assert.equal(readOutputs.length, 3);
      for (const [idx, out] of readOutputs.entries()) {
        assert.doesNotMatch(
          out,
          /File not found/i,
          `Read path #${idx + 1} must not fail with File not found`,
        );
        assert.match(
          out,
          /# The box desktop/,
          `Read path #${idx + 1} must return full box-desktop SKILL.md body`,
        );
        assert.match(out, /computerUse/);
      }

      assert.doesNotMatch(mcpStatusOutput, /ogbs-box:/);
      assert.doesNotMatch(mcpStatusOutput, /playwright-w\d+/);
      assert.match(
        mcpStatusOutput,
        /No MCP servers are installed|Installed MCP servers:\s*none|namespaces:\s*none/i,
        `Expected official empty connector status on Parent Bot, got: ${mcpStatusOutput}`,
      );
    } finally {
      await booted.shutdown();
      pool.close();
    }
  });
});

// ============================================================================
// Suite 2: Real `universal:sand-box-e4c9fc7` (`SAND_SUPERVISOR_ENABLED=0`) Official Parent -> `Task(computerUse)` -> `browser_*` -> Revival E2E
// ============================================================================

describe("V051-F5B.2 — Real sandbox container (SAND_SUPERVISOR_ENABLED=0) sand-cua mapping + Parent Read(box-desktop) -> Task(computerUse) -> first-class browser_navigate & browser_snapshot -> auto-revive Parent SendToUser E2E", () => {
  const CONTAINER_NAME = `ogbs-v051-f5b-box-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer-${crypto.randomBytes(12).toString("hex")}`;
  const GATEWAY_TOKEN = `gw-${crypto.randomBytes(12).toString("hex")}`;
  const ADMIN_PASSWORD = `pw-${crypto.randomBytes(10).toString("hex")}`;
  const CONFIGURED_MODEL = "openai/gpt-6.2-sol";

  let tempDir: string;
  let containerStarted = false;
  let p1337 = 0;
  let p1339 = 0;
  let p1340 = 0;
  let p6080 = 0;
  let p6081 = 0;
  let pService = 0;
  let mockOpenAiServer: http.Server | undefined;
  let mockOpenAiPort = 0;
  let openAiDispatcher:
    | ((body: any, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>)
    | undefined;
  let service: RunningOpenGrokBotService | undefined;

  const removeContainerSafe = () => {
    if (!containerStarted) {
      return;
    }
    try {
      execFileSync("docker", ["rm", "-f", CONTAINER_NAME], { stdio: "ignore" });
    } catch {}
    containerStarted = false;
  };

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5b-real-"));
    const ports = await allocateFreeHighPorts(6);
    [p1337, p1339, p1340, p6080, p6081, pService] = ports as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    mockOpenAiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (openAiDispatcher) {
            await openAiDispatcher(parsed, req, res);
            return;
          }
          writeStopSse(res, "NONE", CONFIGURED_MODEL);
        })();
      });
    });
    await new Promise<void>((resolve) => {
      mockOpenAiServer!.listen(0, "127.0.0.1", () => resolve());
    });
    mockOpenAiPort = (mockOpenAiServer.address() as AddressInfo).port;

    process.once("exit", removeContainerSafe);
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        CONTAINER_NAME,
        "--shm-size=2g",
        "-p",
        `127.0.0.1:${p1337}:1337`,
        "-p",
        `127.0.0.1:${p1339}:1339`,
        "-p",
        `127.0.0.1:${p1340}:1340`,
        "-p",
        `127.0.0.1:${p6080}:6080`,
        "-p",
        `127.0.0.1:${p6081}:6081`,
        "-e",
        "SAND_BOX_AUTO_UPDATE=0",
        "-e",
        `SAND_GATEWAY_TOKEN=${GATEWAY_TOKEN}`,
        "-e",
        `SAND_EXEC_PEER_TOKEN=${EXEC_PEER_TOKEN}`,
        "-e",
        `EXEC_DAEMON_AUTH_TOKEN=${EXEC_TOKEN}`,
        "-e",
        "SAND_GATEWAY_BIND_HOST=0.0.0.0",
        "-e",
        "SAND_HOST_PORT=1340",
        "-e",
        "SAND_BOX_SCRIPT_SYNC_DISABLED=1",
        "-e",
        "SAND_ISOLATED_DEPLOYMENT=1",
        "-e",
        "SAND_USER_NON_ROOT=1",
        "-e",
        "SAND_SUPERVISOR_ENABLED=0",
        "-e",
        "GROK_BOT_INPLACE_UPDATES=0",
        "-e",
        "SAND_HOST_BUNDLE_S3_BASE_URL=http://127.0.0.254:9",
        "-e",
        "SAND_EGRESS_TUNNEL_ENABLED=0",
        "-e",
        "SAND_DISABLE_TELEMETRY=1",
        SANDBOX_DOCKER_IMAGE,
      ],
      { stdio: "pipe" },
    );
    containerStarted = true;

    await waitFor(
      async () => {
        try {
          const init = {
            method: "POST",
            headers: {
              Authorization: `Bearer ${EXEC_TOKEN}`,
              [EXEC_PEER_TOKEN_HEADER]: EXEC_PEER_TOKEN,
              "Content-Type": "application/proto",
              "Connect-Protocol-Version": "1",
            },
            body: new Uint8Array(0),
          };
          const [r1337, r1339] = await Promise.all([
            fetch(`http://127.0.0.1:${p1337}/agent.v1.ControlService/Ping`, init),
            fetch(`http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`, init),
          ]);
          return r1337.status === 200 && r1339.status === 200;
        } catch {
          return false;
        }
      },
      35_000,
      250,
      "SAND_SUPERVISOR_ENABLED=0 container :1337/:1339 readiness",
    );

    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        [
          "mkdir -p /tmp/ogbs-v051-www",
          `cat >/tmp/ogbs-v051-www/index.html <<'HTML'
<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>OGBS V051-F5B Official CUA Page</title></head>
<body>
  <h1>Official ComputerUse Browser Chain Ready</h1>
  <p id="status">first-class-playwright-tools-online</p>
</body>
</html>
HTML`,
        ].join(" && "),
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      "docker",
      [
        "exec",
        "-d",
        CONTAINER_NAME,
        "python3",
        "-m",
        "http.server",
        "18088",
        "--bind",
        "127.0.0.1",
        "--directory",
        "/tmp/ogbs-v051-www",
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        "for i in $(seq 1 40); do curl -fsS http://127.0.0.1:18088/index.html >/dev/null 2>&1 && break; sleep 0.1; done && curl -fsS http://127.0.0.1:18088/index.html | grep -q 'Official ComputerUse Browser Chain Ready'",
      ],
      { stdio: "pipe" },
    );
  });

  after(async () => {
    try {
      await service?.shutdown();
    } catch {}
    if (mockOpenAiServer) {
      mockOpenAiServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAiServer!.close(() => resolve()));
    }
    removeContainerSafe();
    process.off("exit", removeContainerSafe);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("self-heals container /workspace & playwright-mcp, maps sand-cua -> OPENAI_MODEL, and completes full Parent Read(box-desktop) -> Task(computerUse) -> Child browser_navigate & browser_snapshot -> auto-revive Parent SendToUser loop", async () => {
    const workerEndpoint: WorkerEndpoint = normalizeWorkerEndpoint({
      workerId: "worker-f5b-live",
      host: "127.0.0.1",
      execPort: p1337,
      windowRouterPort: p1339,
      gatewayPort: p1340,
      vncPort: p6080,
      forkVncPort: p6081,
      execToken: EXEC_TOKEN,
      execPeerToken: EXEC_PEER_TOKEN,
      gatewayToken: GATEWAY_TOKEN,
      enabled: true,
      healthy: true,
    });

    // Part A: Verify container `/workspace` + `/usr/local/bin/playwright-mcp` self-heal on `SAND_SUPERVISOR_ENABLED=0`
    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        "rm -rf /workspace && mv -f /usr/local/bin/playwright-mcp /tmp/playwright-mcp.orig.bak",
      ],
      { stdio: "pipe" },
    );

    const probeBox = new RemoteWorkerSandBox(workerEndpoint, {
      cursorDataDir: path.join(tempDir, "probe-cursor-data"),
    });
    try {
      const conn = await probeBox.ensureReady(portedCore.createContext(), "probe-agent");
      const shell = (conn.remoteAccessor as any).get(portedCore.shellExecutorResource);
      const probeCmd =
        'printf \'%s %s %s\\n\' "$(command -v playwright-mcp >/dev/null 2>&1 && echo present || echo missing)" "$(id -u)" "$(cat /etc/sand-box-image-sha 2>/dev/null)"';
      const probeRes = await shell.execute(portedCore.createContext(), {
        command: probeCmd,
        workingDirectory: "/workspace",
        toolCallId: "playwright-mcp-probe-direct-verify",
        timeout: 15_000,
        skipApproval: true,
        parsingResult: {
          parsingFailed: false,
          executableCommands: [{ name: "sh", args: [], fullText: probeCmd }],
          hasRedirects: false,
          hasCommandSubstitution: false,
        },
      });
      assert.equal(probeRes.result.case, "success");
      assert.equal(probeRes.result.value.exitCode, 0);
      assert.match(String(probeRes.result.value.stdout).trim(), /^present \d+ /);
    } finally {
      await probeBox.dispose();
    }

    // Part B: Boot full `OpenGrokBotService` and run full Parent -> `Task(subagent_type="computerUse")` -> Child `browser_*` -> Parent `SendToUser` revival!
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "ogbs-data"),
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: String(pService),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockOpenAiPort}/v1`,
      OPENAI_API_KEY: "sk-test-local-only",
      OPENAI_MODEL: CONFIGURED_MODEL,
      SANDBOX_WORKERS_JSON: JSON.stringify([
        {
          workerId: "worker-f5b-live",
          host: "127.0.0.1",
          execPort: p1337,
          windowRouterPort: p1339,
          gatewayPort: p1340,
          vncPort: p6080,
          forkVncPort: p6081,
          execToken: EXEC_TOKEN,
          execPeerToken: EXEC_PEER_TOKEN,
          gatewayToken: GATEWAY_TOKEN,
          enabled: true,
        },
      ]),
    });

    service = await bootOpenGrokBotService(config);
    const baseUrl = `http://127.0.0.1:${service.port}`;
    const accessToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
    const foreverBox = service.host.extensions.api(
      portedCore.HostExtensions.ForeverBox,
    ) as any;

    const createdBot = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      {
        name: "F5B Official CUA Bot",
        description: "Verifies 1:1 box-desktop + Task(computerUse) + browser_* pipeline",
      },
      accessToken,
    );
    assert.equal(createdBot.status, 200);
    const botAgentId = String(createdBot.data?.agent?.id ?? "");
    assert.ok(botAgentId.length > 0);

    const observedModels = new Set<string>();
    let parentAdvertisedTools: string[] = [];
    let childComputerUseAdvertisedTools: string[] = [];
    let childRequestedModel = "";
    let parentReadSkillResult = "";
    let parentTaskLaunchResult = "";
    let childNavigateResult = "";
    let childSnapshotResult = "";
    let revivedParentDeliveredFinalReply = false;

    const findToolOutputByCallId = (messages: any[], callId: string): string | undefined => {
      const found = messages.find((m) => m.role === "tool" && m.tool_call_id === callId);
      return found !== undefined ? String(found.content ?? "") : undefined;
    };

    openAiDispatcher = async (body, _req, res) => {
      const requestedModel = String(body.model ?? "");
      if (requestedModel.length > 0) {
        observedModels.add(requestedModel);
      }

      const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => String(t?.function?.name ?? ""));
      if (toolNames.length === 0) {
        // Auxiliary background title/memory completion
        writeStopSse(res, "NONE", CONFIGURED_MODEL);
        return;
      }

      const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
      const fullPromptText = JSON.stringify(messages);

      // Distinguish `computerUse` child subagent (has first-class `browser_navigate` + `browser_snapshot`)
      // from Parent Bot!
      const isComputerUseChild =
        toolNames.includes("browser_navigate") && toolNames.includes("browser_snapshot");

      if (isComputerUseChild) {
        childRequestedModel = requestedModel;
        if (childComputerUseAdvertisedTools.length === 0) {
          childComputerUseAdvertisedTools = toolNames;
        }

        const navOut = findToolOutputByCallId(messages, "call-cua-nav-1");
        if (navOut === undefined) {
          writeToolCallSse(
            res,
            "call-cua-nav-1",
            "browser_navigate",
            { url: "http://127.0.0.1:18088/index.html" },
            CONFIGURED_MODEL,
          );
          return;
        }
        childNavigateResult = navOut;

        const snapOut = findToolOutputByCallId(messages, "call-cua-snap-1");
        if (snapOut === undefined) {
          writeToolCallSse(res, "call-cua-snap-1", "browser_snapshot", {}, CONFIGURED_MODEL);
          return;
        }
        childSnapshotResult = snapOut;

        writeStopSse(
          res,
          "Status: completed\nPage title: OGBS V051-F5B Official CUA Page\nMain heading: Official ComputerUse Browser Chain Ready\nStatus badge: first-class-playwright-tools-online",
          CONFIGURED_MODEL,
        );
        return;
      }

      // Parent Bot turn handling (stateless over `messages` so prewarm calls never corrupt step order!)
      if (!fullPromptText.includes("OPEN_CHROME_OUTLOOK_STYLE_TEST_18088")) {
        writeStopSse(res, "NONE", CONFIGURED_MODEL);
        return;
      }

      parentAdvertisedTools = toolNames;
      const taskToolName = toolNames.includes("Subagent") ? "Subagent" : "Task";

      // Once the background `computerUse` subagent finishes, `reviveForSubagentCompletions` wakes Parent Bot
      // with the child's completion report in the conversation messages!
      const hasChildCompletionReport = fullPromptText.includes(
        "Official ComputerUse Browser Chain Ready",
      );

      if (hasChildCompletionReport) {
        const finalSendOut = findToolOutputByCallId(messages, "call-parent-final-send");
        if (finalSendOut === undefined) {
          const sendTool = toolNames.includes("SendToUser") ? "SendToUser" : "SendMessage";
          writeToolCallSse(
            res,
            "call-parent-final-send",
            sendTool,
            {
              type: "text",
              content:
                "Opened in Chrome via computerUse: OGBS V051-F5B Official CUA Page — Heading: Official ComputerUse Browser Chain Ready (first-class-playwright-tools-online).",
            },
            CONFIGURED_MODEL,
          );
          return;
        }
        revivedParentDeliveredFinalReply = true;
        writeStopSse(res, "", CONFIGURED_MODEL);
        return;
      }

      const readOut = findToolOutputByCallId(messages, "call-parent-read-box-desktop");
      if (readOut === undefined) {
        writeToolCallSse(
          res,
          "call-parent-read-box-desktop",
          "Read",
          { path: "/home/box/agent-data/managed-skills/skills/box-desktop/SKILL.md" },
          CONFIGURED_MODEL,
        );
        return;
      }
      parentReadSkillResult = readOut;

      const taskOut = findToolOutputByCallId(messages, "call-parent-task-cua");
      if (taskOut === undefined) {
        writeToolCallSse(
          res,
          "call-parent-task-cua",
          taskToolName,
          {
            subagent_type: "computerUse",
            description: "Open local test page in Chrome and report heading",
            prompt:
              "Open http://127.0.0.1:18088/index.html in the browser, inspect the page, and report the page title, the main h1 heading, and the #status text.",
          },
          CONFIGURED_MODEL,
        );
        return;
      }
      parentTaskLaunchResult = taskOut;

      // End Parent Turn 1 while background `computerUse` subagent runs; `reviveForSubagentCompletions` wakes Parent Turn 2!
      writeStopSse(res, "", CONFIGURED_MODEL);
    };

    try {
      const sendRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: botAgentId,
          messageId: `msg-f5b-${crypto.randomUUID()}`,
          text: "OPEN_CHROME_OUTLOOK_STYLE_TEST_18088: you open http://127.0.0.1:18088/index.html in chrome and tell me the heading",
          sentAtMs: String(Date.now()),
        },
        accessToken,
      );
      assert.equal(sendRes.status, 200);

      await waitFor(
        () => revivedParentDeliveredFinalReply,
        45_000,
        100,
        "Parent Read(box-desktop) -> Task(computerUse) -> Child browser_* -> auto-revive Parent SendToUser completion",
      );

      // 1. Verify virtual model ID `sand-cua` (and `gemini-2.5-flash` / `grok-4.5`) NEVER leaked to OpenRouter/OpenAI!
      assert.equal(childRequestedModel, CONFIGURED_MODEL);
      assert.equal(observedModels.has("sand-cua"), false, "sand-cua must never be sent to OpenAI");
      assert.equal(
        observedModels.has("gemini-2.5-flash"),
        false,
        "gemini-2.5-flash must never be sent to OpenAI",
      );
      assert.deepEqual([...observedModels], [CONFIGURED_MODEL]);

      // 2. Verify Parent Bot exposes official Grok Bot 1.17 parent eager surface (`SendToUser`, `Read`,
      //    `Screenshot`, `GetDynamicTools` — with `Task` & `WebFetch` registered as builtin dynamic tools,
      //    and NEVER directly advertising `browser_navigate`), while `computerUse` Child Subagent advertises
      //    all 18+ first-class `browser_*` tools + `Computer`!
      assert.ok(
        parentAdvertisedTools.includes("Task") ||
          parentAdvertisedTools.includes("Subagent") ||
          parentAdvertisedTools.includes("GetDynamicTools"),
        `Parent Bot must advertise official parent toolset (Task or GetDynamicTools), got: ${parentAdvertisedTools.join(", ")}`,
      );
      assert.ok(
        parentAdvertisedTools.includes("Screenshot"),
        "Parent Bot must advertise read-only Screenshot tool",
      );
      assert.equal(
        parentAdvertisedTools.includes("browser_navigate"),
        false,
        "Parent Bot must NOT directly advertise browser_navigate",
      );

      const childBrowserTools = childComputerUseAdvertisedTools.filter((n) =>
        n.startsWith("browser_"),
      );
      assert.ok(
        childBrowserTools.length >= 18,
        `Expected >= 18 first-class browser_* tools on computerUse subagent, got ${childBrowserTools.length}: ${childBrowserTools.join(", ")}`,
      );
      for (const expectedTool of [
        "browser_navigate",
        "browser_snapshot",
        "browser_find",
        "browser_click",
        "browser_type",
        "browser_fill_form",
        "browser_tabs",
        "browser_take_screenshot",
        "Computer",
      ]) {
        assert.ok(
          childComputerUseAdvertisedTools.includes(expectedTool),
          `computerUse subagent must have first-class "${expectedTool}" tool`,
        );
      }

      // 3. Verify Parent `Read(box-desktop)` succeeded and `Task(computerUse)` launched cleanly!
      assert.match(parentReadSkillResult, /# The box desktop/);
      assert.doesNotMatch(parentReadSkillResult, /File not found/i);
      assert.doesNotMatch(parentTaskLaunchResult, /error/i);

      // 4. Verify `computerUse` subagent drove the real container's fork window (`windowIndex >= 2`, CDP `9222 + windowIndex`)
      const winIdx = foreverBox.box.getAgentWindowIndex(botAgentId);
      assert.ok(
        typeof winIdx === "number" && winIdx >= 2,
        `Expected fork windowIndex >= 2 for ${botAgentId}, got ${String(winIdx)}`,
      );
      const cdpVersionJson = execFileSync(
        "docker",
        ["exec", CONTAINER_NAME, "curl", "-fsS", `http://127.0.0.1:${9222 + winIdx}/json/version`],
        { encoding: "utf8" },
      );
      assert.ok(cdpVersionJson.includes(`127.0.0.1:${9222 + winIdx}`));

      assert.match(childNavigateResult, /OGBS V051-F5B Official CUA Page/);
      const snapFileRef = childSnapshotResult.match(
        /\.playwright-mcp\/page-[A-Za-z0-9_.:-]+\.yml/,
      )?.[0];
      const fullSnapshotContent = childSnapshotResult.includes(
        "Official ComputerUse Browser Chain Ready",
      )
        ? childSnapshotResult
        : snapFileRef
          ? execFileSync("docker", ["exec", CONTAINER_NAME, "cat", `/workspace/${snapFileRef}`], {
              encoding: "utf8",
            })
          : childSnapshotResult;
      assert.match(fullSnapshotContent, /Official ComputerUse Browser Chain Ready/);
      assert.match(fullSnapshotContent, /first-class-playwright-tools-online/);

      // 5. Verify Parent Bot's `SendToUser` bubble was persisted to `SandAgentDb` & published to ledger!
      await service.host.flushTranscriptPublisher(botAgentId);
      const sessionStore = service.host.extensions.api(portedCore.HostExtensions.Session).store;
      await waitFor(
        async () => {
          const entries = await sessionStore.withAgentDb(botAgentId, async (db: any) =>
            db.getTranscriptEntries(),
          );
          return entries.some(
            (e: any) =>
              e.kind === "send-message" &&
              JSON.stringify(e).includes("Official ComputerUse Browser Chain Ready"),
          );
        },
        15_000,
        100,
        "Persisted revived Parent SendToUser transcript entry",
      );
    } finally {
      await foreverBox.releaseAgent(botAgentId);
    }
  });
});

// ============================================================================
// Suite 3: Built-in `WebFetch` (HTML + SSRF Rejection), Virtual Model Aliases & Sandbox-Disabled Fallback
// ============================================================================

describe("V051-F5B.3 — Built-in WebFetch E2E, SSRF protection, virtual model routing, & sandbox-disabled fallback", () => {
  let tempDir: string;
  let mockOpenAiServer: http.Server | undefined;
  let mockOpenAiPort = 0;
  let openAiDispatcher:
    | ((body: any, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>)
    | undefined;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5b-webfetch-"));
    mockOpenAiServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (openAiDispatcher) {
            await openAiDispatcher(parsed, req, res);
            return;
          }
          writeStopSse(res, "NONE");
        })();
      });
    });
    await new Promise<void>((resolve) => mockOpenAiServer!.listen(0, "127.0.0.1", () => resolve()));
    mockOpenAiPort = (mockOpenAiServer.address() as AddressInfo).port;
  });

  after(async () => {
    if (mockOpenAiServer) {
      mockOpenAiServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAiServer!.close(() => resolve()));
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("maps Cursor virtual model aliases (sand-cua, gemini-2.5-flash, grok-4.5, default, auto) to configured OPENAI_MODEL while preserving explicit non-virtual overrides", () => {
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelId: "sand-cua",
        isComputerUseSubagent: true,
      }),
      "openai/gpt-6.2-sol",
    );
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelOverride: "sand-cua",
      }),
      "openai/gpt-6.2-sol",
    );
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelId: "gemini-2.5-flash",
        isSummarizationSession: true,
      }),
      "openai/gpt-6.2-sol",
    );
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelOverride: "grok-4.5",
      }),
      "openai/gpt-6.2-sol",
    );
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelOverride: "default",
      }),
      "openai/gpt-6.2-sol",
    );
    assert.equal(
      resolveOpenHostSessionModelId("openai/gpt-6.2-sol", {
        modelOverride: "anthropic/claude-sonnet-4.5",
      }),
      "anthropic/claude-sonnet-4.5",
    );
  });

  it("fetches public HTML pages cleanly via WebFetch, blocks private/localhost/redirect SSRF, and runs non-blocking with Read(box-desktop) working when sandbox is disabled", async () => {
    const mockPublicFetch: typeof fetch = async (input) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (targetUrl === "https://docs.example.com/ssrf-redirect") {
        return new Response("", {
          status: 302,
          headers: { location: "http://127.0.0.1:1337/internal" },
        });
      }
      if (targetUrl === "https://docs.example.com/guide") {
        return new Response(
          `<!doctype html><html><head><title>Example Guide</title><script>window.secret=1;</script></head><body><h1>Getting Started</h1><p>Welcome to <a href="https://docs.example.com/ref">Reference Docs</a>.</p></body></html>`,
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const webFetchSvc = createBuiltinWebFetchService({
      fetchImpl: mockPublicFetch,
      skipDnsLookup: true,
    });

    // 1. Direct HTML fetch & script stripping
    const okRes = await webFetchSvc(undefined, "https://docs.example.com/guide");
    assert.ok("content" in okRes, `Expected content result, got ${JSON.stringify(okRes)}`);
    assert.match(okRes.content, /Example Guide/);
    assert.match(okRes.content, /# Getting Started/);
    assert.match(okRes.content, /\[Reference Docs\]\(https:\/\/docs\.example\.com\/ref\)/);
    assert.doesNotMatch(okRes.content, /window\.secret/);

    // 2. Direct SSRF rejections (localhost, loopback, RFC1918, cloud metadata, IPv6 loopback, 302 redirect to loopback)
    for (const forbiddenUrl of [
      "http://localhost:8080/admin",
      "http://127.0.0.1:1337/agent.v1.ControlService/Ping",
      "http://10.0.0.5/secret",
      "http://172.16.4.2/internal",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:8080/secret",
      "https://docs.example.com/ssrf-redirect",
      "file:///etc/passwd",
    ]) {
      const blocked = await webFetchSvc(undefined, forbiddenUrl);
      assert.ok(
        "error" in blocked,
        `Expected WebFetch SSRF rejection for "${forbiddenUrl}", got: ${JSON.stringify(blocked)}`,
      );
    }

    // 3. Sandbox-disabled (`foreverBox.isAvailable() === false`) real `SandHost` turn executing BOTH
    //    `WebFetch("https://docs.example.com/guide")` AND `Read(box-desktop)` with zero blocking!
    const [listenPort] = await allocateFreeHighPorts(1);
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "disabled-sandbox-data"),
      LISTEN_PORT: String(listenPort),
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockOpenAiPort}/v1`,
      OPENAI_API_KEY: "sk-test-webfetch-suite3",
      OPENAI_MODEL: "openai/gpt-6.2-sol",
    });

    const booted = await bootOpenSandHost(config, {
      createInferenceApi: () =>
        createOpenHostInference(config, {
          enableBuiltinWebFetch: true,
          webFetchFetchImpl: mockPublicFetch,
        }),
    });

    try {
      const foreverBox = booted.extensions.api(portedCore.HostExtensions.ForeverBox) as any;
      assert.equal(await foreverBox.box.isAvailable(), false);

      const mcpApi = booted.extensions.api(portedCore.HostExtensions.Mcp) as any;
      const t0 = Date.now();
      const emptyTools = await mcpApi
        .mcpForAgent("agent-sandbox-off")
        .getTools(portedCore.createContext());
      assert.deepEqual(emptyTools, []);
      assert.ok(Date.now() - t0 < 1_000, "Disabled sandbox MCP lookup must be non-blocking (<1s)");

      const created = await booted.sandHost.transcript.createAgent(
        {
          name: "Suite3WebFetchBot",
          description: "Verifies WebFetch and offline Read(box-desktop)",
        },
        "user",
        {
          harness: "temporal",
          serverId: "srv-suite3-webfetch-bot",
          isIntroductionSuppressed: true,
          isKickstartRequested: false,
        },
      );
      const botId = created.agent.id;

      let step = 0;
      let webFetchToolOutput = "";
      let offlineSkillReadOutput = "";

      openAiDispatcher = async (body, _req, res) => {
        const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
        const toolNames = tools.map((t) => String(t?.function?.name ?? ""));
        const msgJson = JSON.stringify(body.messages ?? []);
        if (toolNames.length === 0 || !msgJson.includes("SUITE3_WEBFETCH_AND_SKILL_TEST")) {
          writeStopSse(res, "NONE");
          return;
        }

        step += 1;
        const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
        const lastToolOutput = String(toolMsgs[toolMsgs.length - 1]?.content ?? "");

        if (step === 1) {
          writeToolCallSse(res, "call-s3-webfetch", "WebFetch", {
            url: "https://docs.example.com/guide",
          });
          return;
        }
        if (step === 2) {
          webFetchToolOutput = lastToolOutput;
          writeToolCallSse(res, "call-s3-read-skill", "Read", {
            path: "/home/box/agent-data/managed-skills/skills/box-desktop/SKILL.md",
          });
          return;
        }
        if (step === 3) {
          offlineSkillReadOutput = lastToolOutput;
          const sendTool = toolNames.includes("SendToUser") ? "SendToUser" : "SendMessage";
          writeToolCallSse(res, "call-s3-send", sendTool, {
            type: "text",
            content: "WebFetch and offline skill read succeeded.",
          });
          return;
        }
        writeStopSse(res, "Done.");
      };

      await booted.sandHost.transcript.sendPrompt(
        "SUITE3_WEBFETCH_AND_SKILL_TEST: fetch https://docs.example.com/guide and read box-desktop",
        {
          agentId: botId,
          clientNonce: "s3-nonce-1",
          awaitTurn: true,
        },
      );

      assert.match(webFetchToolOutput, /Example Guide/);
      assert.match(webFetchToolOutput, /Getting Started/);
      assert.match(offlineSkillReadOutput, /# The box desktop/);
    } finally {
      await booted.shutdown();
    }
  });
});
