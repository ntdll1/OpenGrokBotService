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
import { bootOpenSandHost } from "../src/ogbs/host/open-extension-registry.ts";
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
  timeoutMs = 25_000,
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

// ============================================================================
// ConnectRPC Wire Helpers for Simulated Async-Latency Multi-Worker Mock Daemons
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

        if (urlPath === "/agent.v1.ControlService/Ping") {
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
            const filter =
              stateReq.serverIdentifiers.length > 0
                ? new Set(stateReq.serverIdentifiers)
                : undefined;
            const servers = [...registeredServers.keys()]
              .filter((sid) => !filter || filter.has(sid))
              .map((sid) => ({
                serverIdentifier: sid,
                // Simulate initial kickOnly returning "loading" so our wrapper must request full sync discovery!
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
        }

        res.writeHead(404);
        res.end();
      })();
    });
  };

  const listenLoopback = async (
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

  const execSrv = await listenLoopback("exec-1337");
  const routerSrv = await listenLoopback("router-1339");

  const worker: WorkerEndpoint = normalizeWorkerEndpoint({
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
// Suite 1: Sandbox Disabled Fast-Fallback (`foreverBox.isAvailable() === false`)
// ============================================================================

describe("V051-F5.1 — Sandbox-disabled fast fallback (foreverBox.isAvailable() === false)", () => {
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5-disabled-"));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns empty MCP tool catalog immediately with zero hang and zero errors when ForeverBox is disabled", async () => {
    const [listenPort] = await allocateFreeHighPorts(1);
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "data"),
      LISTEN_PORT: String(listenPort),
    });

    const booted = await bootOpenSandHost(config);
    try {
      const foreverBox = booted.extensions.api(portedCore.HostExtensions.ForeverBox) as any;
      assert.equal(await foreverBox.box.isAvailable(), false);

      const mcpApi = booted.extensions.api(portedCore.HostExtensions.Mcp) as any;
      const startedAt = Date.now();
      const tools = await mcpApi
        .mcpForAgent("agent-no-sandbox")
        .getTools(portedCore.createContext());
      const elapsedMs = Date.now() - startedAt;

      assert.ok(Array.isArray(tools));
      assert.equal(tools.length, 0);
      assert.ok(
        elapsedMs < 1_000,
        `Expected zero-blocking fallback when sandbox is disabled, took ${elapsedMs}ms`,
      );

      const display = await mcpApi.listDisplayServers();
      assert.ok(Array.isArray(display?.servers));
    } finally {
      await booted.shutdown();
    }
  });
});

// ============================================================================
// Suite 2: First-Turn Zero-Race Reconciliation (80ms+ Async Delay) & Multi-Worker Routing
// ============================================================================

describe("V051-F5.2 — First-turn zero-race Playwright MCP readiness & multi-worker routing", () => {
  let tempDir: string;
  let workerAlpha: MockAsyncPlaywrightWorker;
  let workerBeta: MockAsyncPlaywrightWorker;

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5-race-"));
    workerAlpha = await startMockAsyncPlaywrightWorker({
      workerId: "worker-alpha",
      reconcileDelayMs: 85,
    });
    workerBeta = await startMockAsyncPlaywrightWorker({
      workerId: "worker-beta",
      reconcileDelayMs: 85,
    });
  });

  after(async () => {
    await workerAlpha?.close();
    await workerBeta?.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("awaits 85ms+ async window & reconcileBoxServers on cold Turn 1 and routes playwright-w<N> strictly to each tenant's worker", async () => {
    const [listenPort] = await allocateFreeHighPorts(1);
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "data"),
      LISTEN_PORT: String(listenPort),
    });

    const pool = new WorkerPoolRegistry(config, { inMemory: true });
    pool.registerWorker(workerAlpha.worker);
    pool.registerWorker(workerBeta.worker);

    // Tenant 1 (`bot-alpha`) leased to `worker-alpha`, Tenant 2 (`bot-beta`) leased to `worker-beta`
    const leasedAlpha = pool.assignWorkerForUser(101, "bot-alpha");
    const leasedBeta = pool.assignWorkerForUser(202, "bot-beta");
    assert.equal(leasedAlpha?.workerId, "worker-alpha");
    assert.equal(leasedBeta?.workerId, "worker-beta");

    const booted = await bootOpenSandHost(config, { workerPool: pool });
    try {
      const mcpApi = booted.extensions.api(portedCore.HostExtensions.Mcp) as any;
      const ctx = portedCore.createContext();

      // 1. Concurrent cold-start calls for brand-new `bot-alpha` while 85ms window + LoadMcpServers is in flight!
      const t0 = Date.now();
      const [alphaTools1, alphaTools2] = await Promise.all([
        mcpApi.mcpForAgent("bot-alpha").getTools(ctx),
        mcpApi.mcpForAgent("bot-alpha").getTools(ctx),
      ]);
      const reconcileElapsed = Date.now() - t0;

      assert.ok(
        reconcileElapsed >= 80,
        `getTools must await async window & LoadMcpServers reconciliation (elapsed=${reconcileElapsed}ms)`,
      );
      assert.ok(
        alphaTools1.length >= 3,
        `First-turn getTools must immediately return playwright-w2 tools (got ${alphaTools1.length})`,
      );
      assert.deepEqual(
        alphaTools1.map((t: any) => t.name),
        alphaTools2.map((t: any) => t.name),
        "Concurrent first-turn getTools calls must resolve identically without race",
      );

      const navTool = alphaTools1.find((t: any) => t.toolName === "browser_navigate");
      assert.ok(navTool, "browser_navigate must be present on first-turn getTools");
      assert.equal(navTool.providerIdentifier, "playwright-w2");
      assert.ok(workerAlpha.probeDirectories.includes("/workspace"));

      // 2. Verify createStateExecutor (used live by `GetMcpTools`) also lists `playwright-w2` as connected!
      const stateExec = mcpApi.mcpForAgent("bot-alpha").createStateExecutor();
      const stateRes = await stateExec.execute(ctx, { serverIdentifiers: [] });
      assert.equal(stateRes.result.case, "success");
      const stateServers: any[] = stateRes.result.value.servers;
      const pwStateSrv = stateServers.find((s) => s.serverIdentifier === "playwright-w2");
      assert.ok(pwStateSrv, "createStateExecutor must include playwright-w2 for GetMcpTools");
      assert.equal(pwStateSrv.status, "connected");
      assert.ok(pwStateSrv.tools.some((t: any) => t.toolName === "browser_navigate"));

      // 3. Verify `listBoxServers`, `listDisplayServers`, and `management.listInstalled` all report `playwright-w2` connected!
      const boxServers = await mcpApi.listBoxServers(["playwright-w2"]);
      assert.equal(boxServers.length, 1);
      assert.equal(boxServers[0].serverIdentifier, "playwright-w2");
      assert.equal(boxServers[0].status, "connected");
      assert.ok(boxServers[0].toolCount >= 3);

      const displayServers = await mcpApi.listDisplayServers();
      assert.ok(
        displayServers.servers.some(
          (s: any) => s.serverIdentifier === "playwright-w2" && s.status === "connected",
        ),
      );

      const installedServers = await mcpApi.management.listInstalled();
      assert.ok(
        installedServers.some(
          (s: any) => s.serverIdentifier === "playwright-w2" && s.status === "connected",
        ),
      );

      // 4. Cold-start `bot-beta` on `worker-beta` (ALSO assigned `windowIndex = 2` -> `playwright-w2` on `worker-beta`!)
      const betaTools = await mcpApi.mcpForAgent("bot-beta").getTools(ctx);
      assert.ok(
        betaTools.some(
          (t: any) => t.providerIdentifier === "playwright-w2" && t.toolName === "browser_navigate",
        ),
      );

      // 5. Execute `browser_navigate` for BOTH `bot-alpha` and `bot-beta` and verify zero cross-worker bleed!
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

      const alphaText = extractMcpResultText(alphaNavRes);
      const betaText = extractMcpResultText(betaNavRes);
      assert.match(alphaText, /\[worker-alpha\] Ready Browser Title/);
      assert.match(alphaText, /http:\/\/127\.0\.0\.1:18080\/alpha/);
      assert.match(betaText, /\[worker-beta\] Ready Browser Title/);
      assert.match(betaText, /http:\/\/127\.0\.0\.1:18080\/beta/);

      assert.equal(workerAlpha.executedBrowserCalls.length, 1);
      assert.equal(workerAlpha.executedBrowserCalls[0]!.args.url, "http://127.0.0.1:18080/alpha");
      assert.equal(workerBeta.executedBrowserCalls.length, 1);
      assert.equal(workerBeta.executedBrowserCalls[0]!.args.url, "http://127.0.0.1:18080/beta");
    } finally {
      await booted.shutdown();
      pool.close();
    }
  });
});

// ============================================================================
// Suite 3: Real `universal:sand-box-e4c9fc7` Container (`SAND_SUPERVISOR_ENABLED=0`) E2E
// ============================================================================

function writeToolCallSse(
  res: http.ServerResponse,
  toolCallId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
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
      model: "openai/gpt-6.2-sol",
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
      model: "openai/gpt-6.2-sol",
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

function writeStopSse(res: http.ServerResponse, content: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const frames = [
    {
      id: `chatcmpl-${crypto.randomUUID().slice(0, 10)}`,
      object: "chat.completion.chunk",
      model: "openai/gpt-6.2-sol",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    },
    {
      id: `chatcmpl-${crypto.randomUUID().slice(0, 10)}`,
      object: "chat.completion.chunk",
      model: "openai/gpt-6.2-sol",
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

describe("V051-F5.3 — Real sandbox container (SAND_SUPERVISOR_ENABLED=0) Playwright MCP & openai-chat Turn-1 E2E", () => {
  const CONTAINER_NAME = `ogbs-v051-f5-box-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer-${crypto.randomBytes(12).toString("hex")}`;
  const GATEWAY_TOKEN = `gw-${crypto.randomBytes(12).toString("hex")}`;
  const ADMIN_PASSWORD = `pw-${crypto.randomBytes(10).toString("hex")}`;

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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f5-real-"));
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
          writeStopSse(res, "OK");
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

    // Wait for `:1337` and `:1339` (note: with SAND_SUPERVISOR_ENABLED=0, :1340 sand-host is intentionally off!)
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

    // Start a local HTTP server inside the container on 127.0.0.1:18088 for deterministic offline browser_navigate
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
<head><meta charset="utf-8" /><title>OGBS V051-F5 Sandbox Page</title></head>
<body>
  <h1>Zero Cold Start Playwright Ready</h1>
  <p id="status">cdp-and-mcp-online</p>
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
        "for i in $(seq 1 40); do curl -fsS http://127.0.0.1:18088/index.html >/dev/null 2>&1 && break; sleep 0.1; done && curl -fsS http://127.0.0.1:18088/index.html | grep -q 'OGBS V051-F5 Sandbox Page'",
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

  it("self-heals missing /workspace & /usr/local/bin/playwright-mcp, waits for CDP :9222+windowIndex, and executes first-turn GetMcpTools + browser_navigate end-to-end", async () => {
    const workerEndpoint: WorkerEndpoint = normalizeWorkerEndpoint({
      workerId: "worker-f5-live",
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

    // Part A: Remove `/workspace` and `/usr/local/bin/playwright-mcp` inside the container, then verify
    // `RemoteWorkerSandBox.ensureReady` idempotently recreates `/workspace` and restores `playwright-mcp`
    // so `playwrightMcpProbeCommand("direct")` succeeds!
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
      assert.match(
        String(probeRes.result.value.stdout).trim(),
        /^present \d+ /,
        `Expected playwrightMcpProbeCommand("direct") in /workspace to report present, got: ${probeRes.result.value.stdout}`,
      );

      const verOut = execFileSync(
        "docker",
        ["exec", CONTAINER_NAME, "/usr/local/bin/playwright-mcp", "--version"],
        { encoding: "utf8" },
      ).trim();
      assert.equal(verOut, "Version 0.0.80");
    } finally {
      await probeBox.dispose();
    }

    // Part B: Boot full `OpenGrokBotService` (`INFERENCE_PROVIDER=openai-chat`, `OPENAI_MODEL=openai/gpt-6.2-sol`)
    const config = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tempDir, "ogbs-data"),
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: String(pService),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockOpenAiPort}/v1`,
      OPENAI_API_KEY: "sk-test-local-only",
      OPENAI_MODEL: "openai/gpt-6.2-sol",
      SANDBOX_WORKERS_JSON: JSON.stringify([
        {
          workerId: "worker-f5-live",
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
    const mcpApi = service.host.extensions.api(portedCore.HostExtensions.Mcp) as any;

    // Part B1: Direct cold-start `RoutingWorkerSandBox -> McpHostService` tool listing & `browser_navigate` execution
    const directAgentId = "direct-f5-agent";
    service.workerPool.bindAgentToUser(directAgentId, 1);
    try {
      const directTools = await mcpApi
        .mcpForAgent(directAgentId)
        .getTools(portedCore.createContext());
      const winIdx = foreverBox.box.getAgentWindowIndex(directAgentId);
      assert.ok(
        typeof winIdx === "number" && winIdx >= 2,
        `Expected fork window >= 2 for ${directAgentId}, got ${String(winIdx)}`,
      );
      const expectedServer = `playwright-w${winIdx}`;

      assert.ok(
        directTools.some(
          (t: any) =>
            t.providerIdentifier === expectedServer && t.toolName === "browser_navigate",
        ),
        `Expected ${expectedServer} browser_navigate on cold getTools, got: ${JSON.stringify(directTools.map((t: any) => t.name))}`,
      );

      // Confirm Chrome CDP `9222 + winIdx` is genuinely listening inside the `SAND_SUPERVISOR_ENABLED=0` container!
      const cdpVersionJson = execFileSync(
        "docker",
        [
          "exec",
          CONTAINER_NAME,
          "curl",
          "-fsS",
          `http://127.0.0.1:${9222 + winIdx}/json/version`,
        ],
        { encoding: "utf8" },
      );
      const cdpParsed = JSON.parse(cdpVersionJson) as { Browser?: string; webSocketDebuggerUrl?: string };
      assert.ok(
        typeof cdpParsed.webSocketDebuggerUrl === "string" &&
          cdpParsed.webSocketDebuggerUrl.includes(`127.0.0.1:${9222 + winIdx}`),
        `Expected valid CDP /json/version on port ${9222 + winIdx}, got ${cdpVersionJson}`,
      );

      const navResult = await mcpApi.mcpForAgent(directAgentId).callTool({
        server: expectedServer,
        toolName: "browser_navigate",
        arguments: { url: "http://127.0.0.1:18088/index.html" },
      });
      const navText = extractMcpResultText(navResult);
      assert.match(navText, /OGBS V051-F5 Sandbox Page/);
      const navSnapRef = navText.match(/\.playwright-mcp\/page-[A-Za-z0-9_.:-]+\.yml/)?.[0];
      const navSnapshotBody = navSnapRef
        ? execFileSync("docker", ["exec", CONTAINER_NAME, "cat", `/workspace/${navSnapRef}`], {
            encoding: "utf8",
          })
        : navText;
      assert.match(navSnapshotBody, /Zero Cold Start Playwright Ready/);
      assert.match(navSnapshotBody, /cdp-and-mcp-online/);
    } finally {
      await foreverBox.releaseAgent(directAgentId);
    }

    // Part B2: Brand-new Bot created via `CreateGrokBotAgent`, Turn 1 conversation under `openai-chat` (`openai/gpt-6.2-sol`)
    // calling `GetMcpTools` -> `CallMcpTool(browser_navigate)` -> `SendMessage` with zero `Installed MCP servers: none`!
    const createdBot = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      {
        name: "F5 Browser Bot",
        description: "Verifies Turn-1 Playwright MCP readiness",
      },
      accessToken,
    );
    assert.equal(createdBot.status, 200);
    const botAgentId = String(createdBot.data?.agent?.id ?? "");
    assert.ok(botAgentId.length > 0, "CreateGrokBotAgent must return a non-empty agent.id");

    let turnStep = 0;
    let firstTurnAdvertisedTools: string[] = [];
    let firstTurnUserInfoText = "";
    let getMcpToolsOutputText = "";
    let callMcpToolNavigateOutputText = "";
    let callMcpToolSnapshotOutputText = "";
    let turnCompleted = false;
    let discoveredPlaywrightServer = "";

    openAiDispatcher = async (body, _req, res) => {
      const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => String(t?.function?.name ?? ""));
      if (toolNames.length === 0) {
        writeStopSse(res, "NONE");
        return;
      }

      const serializedMessages = JSON.stringify(body.messages ?? []);
      if (!serializedMessages.includes("http://127.0.0.1:18088/index.html")) {
        writeStopSse(res, "NONE");
        return;
      }

      turnStep += 1;
      const getToolsName = toolNames.includes("GetDynamicTools")
        ? "GetDynamicTools"
        : "GetMcpTools";
      const callToolName = toolNames.includes("CallDynamicTool")
        ? "CallDynamicTool"
        : "CallMcpTool";
      const sendToolName = toolNames.includes("SendMessage") ? "SendMessage" : "SendToUser";

      if (turnStep === 1) {
        firstTurnAdvertisedTools = toolNames;
        firstTurnUserInfoText = serializedMessages;
        writeToolCallSse(res, "call-f5-get-mcp-1", getToolsName, {});
        return;
      }

      if (turnStep === 2) {
        const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
        getMcpToolsOutputText = toolMsgs.map((m: any) => String(m.content ?? "")).join("\n");
        const mSrv = getMcpToolsOutputText.match(/playwright-w\d+/);
        discoveredPlaywrightServer = mSrv?.[0] ?? "playwright-w2";

        const callArgs =
          callToolName === "CallDynamicTool"
            ? {
                namespace: discoveredPlaywrightServer,
                toolName: "browser_navigate",
                arguments: { url: "http://127.0.0.1:18088/index.html" },
              }
            : {
                server: discoveredPlaywrightServer,
                toolName: "browser_navigate",
                arguments: { url: "http://127.0.0.1:18088/index.html" },
              };
        writeToolCallSse(res, "call-f5-nav-1", callToolName, callArgs);
        return;
      }

      if (turnStep === 3) {
        const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
        callMcpToolNavigateOutputText = String(toolMsgs[toolMsgs.length - 1]?.content ?? "");
        const snapArgs =
          callToolName === "CallDynamicTool"
            ? {
                namespace: discoveredPlaywrightServer,
                toolName: "browser_snapshot",
                arguments: {},
              }
            : {
                server: discoveredPlaywrightServer,
                toolName: "browser_snapshot",
                arguments: {},
              };
        writeToolCallSse(res, "call-f5-snap-1", callToolName, snapArgs);
        return;
      }

      if (turnStep === 4) {
        const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
        callMcpToolSnapshotOutputText = String(toolMsgs[toolMsgs.length - 1]?.content ?? "");
        writeToolCallSse(
          res,
          "call-f5-send-1",
          sendToolName,
          sendToolName === "SendToUser"
            ? { type: "text", content: "Page title is: OGBS V051-F5 Sandbox Page" }
            : { message: "Page title is: OGBS V051-F5 Sandbox Page" },
        );
        return;
      }

      turnCompleted = true;
      writeStopSse(res, "Completed.");
    };

    try {
      const sendRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: botAgentId,
          messageId: `msg-f5-${crypto.randomUUID()}`,
          text: "打开浏览器访问 http://127.0.0.1:18088/index.html 并告诉我标题",
          sentAtMs: String(Date.now()),
        },
        accessToken,
      );
      assert.equal(sendRes.status, 200);

      await waitFor(() => turnCompleted, 35_000, 100, "Turn-1 Bot Playwright MCP completion");

      assert.ok(
        firstTurnAdvertisedTools.includes("GetMcpTools") ||
          firstTurnAdvertisedTools.includes("GetDynamicTools"),
        `Expected GetMcpTools/GetDynamicTools in Turn-1 tools: ${firstTurnAdvertisedTools.join(",")}`,
      );
      assert.match(
        firstTurnUserInfoText,
        /playwright-w\d+/,
        "Turn-1 <user_info> MCP catalog must already include playwright-w<windowIndex>",
      );
      assert.doesNotMatch(getMcpToolsOutputText, /Installed MCP servers:\s*none/i);
      assert.match(
        getMcpToolsOutputText,
        /playwright-w\d+/,
        `Turn-1 GetMcpTools output must list playwright-w<N>, got: ${getMcpToolsOutputText}`,
      );
      assert.match(
        getMcpToolsOutputText,
        /browser_navigate/,
        `Turn-1 GetMcpTools output must include browser_navigate, got: ${getMcpToolsOutputText}`,
      );
      assert.match(
        callMcpToolNavigateOutputText,
        /OGBS V051-F5 Sandbox Page/,
        `CallMcpTool(browser_navigate) must return real page title, got: ${callMcpToolNavigateOutputText}`,
      );
      const turnSnapRef = callMcpToolSnapshotOutputText.match(
        /\.playwright-mcp\/page-[A-Za-z0-9_.:-]+\.yml/,
      )?.[0];
      const turnSnapshotBody =
        callMcpToolSnapshotOutputText.includes("Zero Cold Start Playwright Ready")
          ? callMcpToolSnapshotOutputText
          : turnSnapRef
            ? execFileSync("docker", ["exec", CONTAINER_NAME, "cat", `/workspace/${turnSnapRef}`], {
                encoding: "utf8",
              })
            : execFileSync(
                "docker",
                [
                  "exec",
                  CONTAINER_NAME,
                  "bash",
                  "-lc",
                  "cat $(ls -1t /workspace/.playwright-mcp/page-*.yml | head -n 1)",
                ],
                { encoding: "utf8" },
              );
      assert.match(
        turnSnapshotBody,
        /Zero Cold Start Playwright Ready/,
        `CallMcpTool(browser_snapshot) must capture real DOM snapshot heading, got: ${turnSnapshotBody}`,
      );
      assert.match(turnSnapshotBody, /cdp-and-mcp-online/);
    } finally {
      await foreverBox.releaseAgent(botAgentId);
    }
  });
});
